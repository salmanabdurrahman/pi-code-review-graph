/** Status and repo lifecycle commands. */

import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  computeFreshnessState,
  type GraphFreshnessState,
  readIndexingSession,
} from "../graph/maintenance";
import { initializeGraphSchema } from "../graph/schema";
import { GraphStore } from "../graph/store";
import { readRecentMetrics, summarizeMetrics } from "../observability/metrics";
import {
  disableRepoConfig,
  enableRepoConfig,
  loadRepoConfig,
  writeRepoConfig,
} from "../repo/config";
import { identifyRepo } from "../repo/identify";
import { openSqliteAdapter } from "../sqlite/adapter";
import { openSettingsUi } from "../ui/settings";

/** Command execution context exposed to CRG commands by Pi runtime. */
export type CrgNotifyLevel = "info" | "warning" | "error";

export interface CrgCommandContext {
  cwd: string;
  hasUI?: boolean;
  waitForIdle?(): Promise<void>;
  isIdle?(): boolean;
  /** UI helpers used for lightweight status and notification feedback. */
  ui: {
    notify(message: string, level: CrgNotifyLevel): void;
    setStatus?(key: string, value: string | undefined): void;
    setWidget?(key: string, content: string[] | undefined): void;
    editor?(title: string, content: string): void | Promise<void>;
  };
}

/** Register CRG repo commands. */
export function registerRepoCommands(pi: {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: CrgCommandContext): Promise<void>;
    },
  ): void;
}): void {
  pi.registerCommand("crg-enable", {
    description: "Enable code review graph for current repo and initialize storage.",
    handler: async (_args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const configResult = await enableRepoConfig(identity);
      const dbPath = await ensureRepoDatabase(identity.repoRoot);
      const adapter = await openSqliteAdapter(dbPath);
      try {
        initializeGraphSchema(adapter);
      } finally {
        adapter.close();
      }

      ctx.ui.setStatus?.("crg", "crg: enabled");
      ctx.ui.notify(
        [
          "CRG enabled.",
          `repoKey: ${identity.repoKey}`,
          `gitRoot: ${identity.gitRoot}`,
          `configPath: ${configResult.path}`,
          `dbPath: ${dbPath}`,
        ].join("\n"),
        "info",
      );
    },
  });

  pi.registerCommand("crg-disable", {
    description: "Disable code review graph for current repo without deleting DB.",
    handler: async (_args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const configResult = await disableRepoConfig(identity);
      ctx.ui.setStatus?.("crg", "crg: disabled");
      ctx.ui.notify(`CRG disabled. Config kept at ${configResult.path}. DB left intact.`, "info");
    },
  });

  pi.registerCommand("crg-settings", {
    description: "Open code review graph settings UI.",
    handler: async (_args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const loaded = await loadRepoConfig(identity.repoRoot);
      await openSettingsUi(ctx, loaded.config, async (nextConfig) => {
        await writeRepoConfig(identity.repoRoot, nextConfig);
        ctx.ui.notify("CRG settings saved. Run /crg-build if status becomes stale.", "info");
      });
    },
  });

  pi.registerCommand("crg-search-rebuild", {
    description: "Rebuild code review graph FTS search index from stored graph nodes.",
    handler: async (_args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const adapter = await openSqliteAdapter(getDatabasePath(identity.repoRoot));
      try {
        initializeGraphSchema(adapter);
        const store = new GraphStore(adapter);
        store.rebuildSearchIndex();
        ctx.ui.notify(
          `CRG search index rebuilt. fts5Available: ${store.getMetadata("fts5_available") === "true"}`,
          "info",
        );
      } finally {
        adapter.close();
      }
    },
  });

  pi.registerCommand("crg-status", {
    description: "Show code review graph status for current repo.",
    handler: async (args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const loadedConfig = await loadRepoConfig(identity.repoRoot);
      const dbPath = getDatabasePath(identity.repoRoot);
      const hasDatabase = await pathExists(dbPath);
      const details = hasDatabase
        ? await readGraphDetails(dbPath, identity.repoRoot, loadedConfig.config)
        : {
            stats: { nodeCount: 0, edgeCount: 0, lastUpdatedAt: null },
            freshness: undefined,
            indexing: undefined,
            fts5Available: false,
          };
      const statusLabel =
        loadedConfig.exists && loadedConfig.config.enabled
          ? details.freshness?.stale
            ? "stale"
            : "enabled"
          : "disabled";
      ctx.ui.setStatus?.("crg", `crg: ${statusLabel}`);
      const metricsLines = args.includes("--metrics")
        ? summarizeMetrics(await readRecentMetrics(identity.repoRoot, 50))
        : [];
      ctx.ui.notify(
        [
          `crg: ${statusLabel}`,
          `repoKey: ${identity.repoKey}`,
          `gitRoot: ${identity.gitRoot}`,
          `configPath: ${loadedConfig.path}`,
          `dbPath: ${dbPath}`,
          `dbExists: ${hasDatabase}`,
          `nodes: ${details.stats.nodeCount}`,
          `edges: ${details.stats.edgeCount}`,
          `freshness: ${formatFreshness(details.stats.lastUpdatedAt)}`,
          `stale: ${details.freshness?.stale ?? false}`,
          `staleReasons: ${details.freshness?.reasons.join(", ") || "none"}`,
          `indexing: ${details.indexing ? `${details.indexing.status} pid=${details.indexing.pid} mode=${details.indexing.mode}` : "none"}`,
          `fts5Available: ${details.fts5Available}`,
          ...metricsLines,
        ].join("\n"),
        "info",
      );
    },
  });
}

/** Return repo-local graph DB path. */
export function getDatabasePath(repoRoot: string): string {
  return join(repoRoot, ".pi", "code-review-graph", "graph.db");
}

async function ensureRepoDatabase(repoRoot: string): Promise<string> {
  const dbPath = getDatabasePath(repoRoot);
  await mkdir(dirname(dbPath), { recursive: true });
  return dbPath;
}

async function readGraphDetails(
  dbPath: string,
  repoRoot: string,
  config: Awaited<ReturnType<typeof loadRepoConfig>>["config"],
): Promise<{
  stats: { nodeCount: number; edgeCount: number; lastUpdatedAt: number | null };
  freshness: GraphFreshnessState;
  indexing: ReturnType<typeof readIndexingSession>;
  fts5Available: boolean;
}> {
  const adapter = await openSqliteAdapter(dbPath);
  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    return {
      stats: store.getStats(),
      freshness: computeFreshnessState(repoRoot, config, store),
      indexing: readIndexingSession(store),
      fts5Available: store.getMetadata("fts5_available") === "true",
    };
  } finally {
    adapter.close();
  }
}

function formatFreshness(lastUpdatedAt: number | null): string {
  return lastUpdatedAt === null ? "never built" : new Date(lastUpdatedAt).toISOString();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
