/** Build and incremental update commands for graph indexing. */

import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import {
  acquireIndexingSession,
  backupDatabaseBeforeMigration,
  computeFreshnessState,
  finishIndexingSession,
  persistFreshnessState,
} from "../graph/maintenance";
import { rebuildPackageBoundaryGraph } from "../graph/packages";
import { GRAPH_SCHEMA_VERSION, initializeGraphSchema } from "../graph/schema";
import { GraphStore } from "../graph/store";
import { recordMetric } from "../observability/metrics";
import { createParserRegistry } from "../parser/adapter";
import { loadRepoConfig } from "../repo/config";
import {
  collectChangedRepoFiles,
  collectRepoSourceFiles,
  type RepoSourceFile,
} from "../repo/files";
import { identifyRepo } from "../repo/identify";
import { openSqliteAdapter } from "../sqlite/adapter";
import type { CrgCommandContext } from "./status";
import { getDatabasePath } from "./status";

const MAX_DEPENDENT_REPARSE_FILES = 100;
const UPDATE_DEBOUNCE_MS = 150;
const pendingIncrementalUpdates = new Map<string, Promise<BuildGraphResult>>();

/** Register build and update commands. */
export function registerGraphBuildCommands(pi: {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: CrgCommandContext): Promise<void>;
    },
  ): void;
}): void {
  pi.registerCommand("crg-build", {
    description: "Build or refresh code review graph for current repo.",
    handler: async (_args, ctx) => {
      const result = await buildGraphForContext(ctx, "full");
      ctx.ui.setStatus?.("crg", "crg: enabled");
      ctx.ui.notify(formatBuildResult("CRG build complete.", result), "info");
    },
  });

  pi.registerCommand("crg-update", {
    description: "Incrementally update code review graph for changed files.",
    handler: async (_args, ctx) => {
      const result = await debounceIncrementalUpdate(ctx);
      ctx.ui.setStatus?.("crg", "crg: enabled");
      ctx.ui.notify(formatBuildResult("CRG update complete.", result), "info");
    },
  });
}

/** Build full or incremental graph for current command context. */
export async function buildGraphForContext(
  ctx: CrgCommandContext,
  mode: "full" | "incremental",
): Promise<BuildGraphResult> {
  const identity = await identifyRepo(ctx.cwd);
  const loadedConfig = await loadRepoConfig(identity.repoRoot);
  if (!loadedConfig.config.enabled) {
    throw new Error("CRG disabled for this repo. Run /crg-enable first.");
  }

  const dbPath = getDatabasePath(identity.repoRoot);
  await access(dbPath).catch(() => {
    throw new Error("CRG DB missing. Run /crg-enable first.");
  });

  const adapter = await openSqliteAdapter(dbPath);
  const startedAt = Date.now();
  ctx.ui.setStatus?.("crg", mode === "full" ? "crg: indexing" : "crg: updating");
  ctx.ui.setWidget?.("crg-progress", [
    mode === "full" ? "CRG full build running..." : "CRG incremental update running...",
    `started: ${new Date(startedAt).toISOString()}`,
  ]);

  try {
    if (hasPendingSchemaMigration(adapter)) {
      await backupDatabaseBeforeMigration(dbPath);
    }
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const session = acquireIndexingSession(store, mode);
    const parserRegistry = await createParserRegistry(identity.repoRoot, loadedConfig.config);
    const allCandidateFiles = await collectRepoSourceFiles(identity.repoRoot, loadedConfig.config);
    const allEligibleFiles = allCandidateFiles.filter((file) =>
      parserRegistry.adapters.some((adapter) =>
        adapter.extensions.some((extension) => file.relativePath.endsWith(extension)),
      ),
    );
    const eligibleByPath = new Map(allEligibleFiles.map((file) => [file.relativePath, file]));
    const incrementalPlan =
      mode === "full"
        ? {
            changedPaths: [],
            dependentFilesReparsed: 0,
            targets: allEligibleFiles.map((file) => ({ file, forceParse: false })),
          }
        : await resolveIncrementalTargets(
            identity.repoRoot,
            loadedConfig.config,
            eligibleByPath,
            store,
          );

    incrementalPlan.targets = incrementalPlan.targets.filter((target) =>
      allEligibleFiles.some((file) => file.relativePath === target.file.relativePath),
    );

    const result: BuildGraphResult = {
      mode,
      filesSeen: allCandidateFiles.length,
      filesParsed: 0,
      filesSkipped: 0,
      filesDeleted: 0,
      nodeCount: 0,
      edgeCount: 0,
      durationMs: 0,
      dependentFilesReparsed: 0,
      warnings: parserRegistry.warnings,
    };

    for (const target of incrementalPlan.targets) {
      const currentHash = await computeFileHash(target.file);
      const previous = store.getFileRecord(target.file.relativePath);
      if (!target.forceParse && previous?.fileHash === currentHash) {
        result.filesSkipped += 1;
        continue;
      }

      ctx.ui.setWidget?.("crg-progress", [
        mode === "full" ? "CRG full build running..." : "CRG incremental update running...",
        `file: ${target.file.relativePath}`,
        `parsed: ${result.filesParsed} skipped: ${result.filesSkipped}`,
      ]);
      const parsed = await parserRegistry.parseFile(target.file);
      store.storeFileBatch(target.file.relativePath, parsed.nodes, parsed.edges);
      result.filesParsed += 1;
      result.nodeCount += parsed.nodes.length;
      result.edgeCount += parsed.edges.length;
    }

    if (mode === "full") {
      result.filesDeleted += store.removeFilesNotIn(eligibleByPath.keys()).length;
    }

    await rebuildPackageBoundaryGraph(identity.repoRoot, store);

    if (mode === "incremental") {
      for (const changedPath of incrementalPlan.changedPaths) {
        if (eligibleByPath.has(changedPath)) {
          continue;
        }
        if (!store.getFileRecord(changedPath)) {
          continue;
        }
        store.removeDeletedFileData(changedPath);
        result.filesDeleted += 1;
      }
      result.dependentFilesReparsed = incrementalPlan.dependentFilesReparsed;
    }

    persistFreshnessState(
      store,
      computeFreshnessState(identity.repoRoot, loadedConfig.config, store),
    );
    finishIndexingSession(store, session, "completed");
    result.durationMs = Date.now() - startedAt;
    await recordMetric(identity.repoRoot, {
      operation: mode === "full" ? "build" : "update",
      status: "success",
      durationMs: result.durationMs,
      filesParsed: result.filesParsed,
      filesSkipped: result.filesSkipped,
      nodes: result.nodeCount,
      edges: result.edgeCount,
      truncationCount: 0,
    });
    return result;
  } catch (error) {
    try {
      const store = new GraphStore(adapter);
      const session = store.getMetadata("indexing_session");
      if (session) {
        finishIndexingSession(store, JSON.parse(session), "failed", (error as Error).message);
      }
    } catch {
      // Best-effort recovery marker update must not hide original indexing error.
    }
    await recordMetric(identity.repoRoot, {
      operation: mode === "full" ? "build" : "update",
      status: "error",
      durationMs: Date.now() - startedAt,
      error: (error as Error).message,
    }).catch(() => undefined);
    throw error;
  } finally {
    ctx.ui.setWidget?.("crg-progress", undefined);
    adapter.close();
  }
}

/** Result summary surfaced to status UI and tests. */
export interface BuildGraphResult {
  mode: "full" | "incremental";
  filesSeen: number;
  filesParsed: number;
  filesSkipped: number;
  filesDeleted: number;
  nodeCount: number;
  edgeCount: number;
  durationMs: number;
  dependentFilesReparsed: number;
  warnings: string[];
}

async function resolveIncrementalTargets(
  repoRoot: string,
  config: Awaited<ReturnType<typeof loadRepoConfig>>["config"],
  eligibleByPath: Map<string, RepoSourceFile>,
  store: GraphStore,
): Promise<{
  changedPaths: string[];
  dependentFilesReparsed: number;
  targets: Array<{ file: RepoSourceFile; forceParse: boolean }>;
}> {
  const changedPaths = await collectChangedRepoFiles(repoRoot);
  const targets = new Map<string, { file: RepoSourceFile; forceParse: boolean }>();
  const dependentTargets = new Set<string>();

  for (const changedPath of changedPaths) {
    const changedFile = eligibleByPath.get(changedPath);
    if (changedFile) {
      targets.set(changedFile.relativePath, { file: changedFile, forceParse: true });
    }

    const dependentFiles = store
      .getDependentFiles(changedPath)
      .slice(0, MAX_DEPENDENT_REPARSE_FILES);
    for (const dependentPath of dependentFiles) {
      const dependentFile = eligibleByPath.get(dependentPath);
      if (dependentFile) {
        targets.set(dependentFile.relativePath, { file: dependentFile, forceParse: true });
        if (dependentFile.relativePath !== changedPath) {
          dependentTargets.add(dependentFile.relativePath);
        }
      }
    }
  }

  if (targets.size > 0) {
    return {
      changedPaths,
      dependentFilesReparsed: dependentTargets.size,
      targets: [...targets.values()].sort((left, right) =>
        left.file.relativePath.localeCompare(right.file.relativePath),
      ),
    };
  }

  return {
    changedPaths,
    dependentFilesReparsed: 0,
    targets: (await collectRepoSourceFiles(repoRoot, config)).map((file) => ({
      file,
      forceParse: false,
    })),
  };
}

function formatBuildResult(title: string, result: BuildGraphResult): string {
  const lines = [
    title,
    `mode: ${result.mode}`,
    `filesSeen: ${result.filesSeen}`,
    `filesParsed: ${result.filesParsed}`,
    `filesSkipped: ${result.filesSkipped}`,
    `filesDeleted: ${result.filesDeleted}`,
    `dependentsReparsed: ${result.dependentFilesReparsed}`,
    `nodesWritten: ${result.nodeCount}`,
    `edgesWritten: ${result.edgeCount}`,
    `durationMs: ${result.durationMs}`,
  ];
  if (result.warnings.length > 0) {
    lines.push(`warnings: ${result.warnings.join("; ")}`);
  }
  return lines.join("\n");
}

/** Debounce incremental graph update requests per working directory. */
export async function debounceIncrementalUpdate(ctx: CrgCommandContext): Promise<BuildGraphResult> {
  const key = ctx.cwd;
  const existing = pendingIncrementalUpdates.get(key);
  if (existing) {
    return existing;
  }

  const pending = new Promise<BuildGraphResult>((resolve, reject) => {
    setTimeout(() => {
      buildGraphForContext(ctx, "incremental").then(resolve, reject);
    }, UPDATE_DEBOUNCE_MS);
  }).finally(() => {
    pendingIncrementalUpdates.delete(key);
  });

  pendingIncrementalUpdates.set(key, pending);
  return pending;
}

function hasPendingSchemaMigration(
  adapter: Awaited<ReturnType<typeof openSqliteAdapter>>,
): boolean {
  try {
    const row = adapter
      .prepare("SELECT value FROM metadata WHERE key = ?")
      .get<{ value: string }>(["schema_version"]);
    return Number(row?.value ?? 0) < GRAPH_SCHEMA_VERSION;
  } catch {
    return true;
  }
}

async function computeFileHash(file: RepoSourceFile): Promise<string> {
  const content = await readFile(file.absolutePath);
  return createHash("sha256").update(content).digest("hex");
}
