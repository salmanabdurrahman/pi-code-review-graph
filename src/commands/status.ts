/** Status and repo lifecycle commands for phase 1. */
import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { initializeGraphSchema } from "../graph/schema";
import { GraphStore } from "../graph/store";
import { disableRepoConfig, enableRepoConfig, loadRepoConfig } from "../repo/config";
import { identifyRepo } from "../repo/identify";
import { openSqliteAdapter } from "../sqlite/adapter";

/** Command execution context exposed to CRG commands by Pi runtime. */
export interface CrgCommandContext {
  cwd: string;
  /** UI helpers used for lightweight status and notification feedback. */
  ui: {
    notify(message: string, level: "info" | "error" | "warn" | "success"): void;
    setStatus?(key: string, value: string): void;
  };
}

/** Register phase 1 CRG repo commands. */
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
        "success",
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

  pi.registerCommand("crg-status", {
    description: "Show code review graph status for current repo.",
    handler: async (_args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const loadedConfig = await loadRepoConfig(identity.repoRoot);
      const dbPath = getDatabasePath(identity.repoRoot);
      const hasDatabase = await pathExists(dbPath);
      const stats = hasDatabase
        ? await readGraphStats(dbPath)
        : { nodeCount: 0, edgeCount: 0, lastUpdatedAt: null };
      const statusLabel =
        loadedConfig.exists && loadedConfig.config.enabled ? "enabled" : "disabled";
      ctx.ui.setStatus?.("crg", `crg: ${statusLabel}`);
      ctx.ui.notify(
        [
          `crg: ${statusLabel}`,
          `repoKey: ${identity.repoKey}`,
          `gitRoot: ${identity.gitRoot}`,
          `configPath: ${loadedConfig.path}`,
          `dbPath: ${dbPath}`,
          `dbExists: ${hasDatabase}`,
          `nodes: ${stats.nodeCount}`,
          `edges: ${stats.edgeCount}`,
          `freshness: ${formatFreshness(stats.lastUpdatedAt)}`,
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

async function readGraphStats(
  dbPath: string,
): Promise<{ nodeCount: number; edgeCount: number; lastUpdatedAt: number | null }> {
  const adapter = await openSqliteAdapter(dbPath);
  try {
    initializeGraphSchema(adapter);
    return new GraphStore(adapter).getStats();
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
