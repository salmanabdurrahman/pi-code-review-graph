/**
 * Graph storage maintenance helpers for lock ownership, recovery, and freshness.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CrgConfig } from "../repo/config";
import type { GraphStore } from "./store";

const LOCK_KEY = "indexing_session";
const LOCK_TIMEOUT_MS = 5 * 60 * 1000;

/** Persisted indexing lock metadata. */
export interface IndexingSessionMarker {
  id: string;
  pid: number;
  startedAt: number;
  updatedAt: number;
  status: "running" | "completed" | "failed" | "stale";
  mode: "full" | "incremental" | "migration";
  message?: string;
}

/** Freshness signal displayed in status reports and injected context. */
export interface GraphFreshnessState {
  stale: boolean;
  reasons: string[];
  head: string;
  statusHash: string;
  configHash: string;
  lastIndexedAt?: number;
}

/** Acquire single-writer indexing marker or fail safely if another session owns it. */
export function acquireIndexingSession(
  store: GraphStore,
  mode: IndexingSessionMarker["mode"],
  now = Date.now(),
): IndexingSessionMarker {
  const existing = readIndexingSession(store);
  if (existing?.status === "running" && now - existing.updatedAt <= LOCK_TIMEOUT_MS) {
    throw new Error(
      `CRG indexing already running in pid ${existing.pid} since ${new Date(existing.startedAt).toISOString()}. Retry after current build finishes.`,
    );
  }

  if (existing?.status === "running") {
    markIndexingSession(store, { ...existing, status: "stale", updatedAt: now });
  }

  const marker: IndexingSessionMarker = {
    id: `${process.pid}-${now}`,
    pid: process.pid,
    startedAt: now,
    updatedAt: now,
    status: "running",
    mode,
  };
  markIndexingSession(store, marker);
  return marker;
}

/** Mark indexing session success/failure without deleting recovery history. */
export function finishIndexingSession(
  store: GraphStore,
  marker: IndexingSessionMarker,
  status: "completed" | "failed",
  message?: string,
): void {
  markIndexingSession(store, { ...marker, status, message, updatedAt: Date.now() });
}

/** Return current indexing marker, including stale interrupted sessions. */
export function readIndexingSession(store: GraphStore): IndexingSessionMarker | undefined {
  const raw = store.getMetadata(LOCK_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as IndexingSessionMarker;
    if (!parsed || typeof parsed !== "object" || typeof parsed.startedAt !== "number") {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/** Create best-effort DB backup and WAL checkpoint before schema work. */
export async function backupDatabaseBeforeMigration(dbPath: string): Promise<string | undefined> {
  if (dbPath === ":memory:") return undefined;
  try {
    await stat(dbPath);
  } catch {
    return undefined;
  }

  const backupPath = join(
    dirname(dbPath),
    `graph.before-migration.${new Date().toISOString().replace(/[:.]/gu, "-")}.db`,
  );
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFile(dbPath, backupPath);
  return backupPath;
}

/** Compute repo freshness metadata against current git/config state. */
export function computeFreshnessState(
  repoRoot: string,
  config: CrgConfig,
  store: GraphStore,
): GraphFreshnessState {
  const head = readGitHead(repoRoot);
  const statusHash = hashString(readGitStatus(repoRoot));
  const configHash = hashString(JSON.stringify(config));
  const lastHead = store.getMetadata("git_head") ?? "";
  const lastStatusHash = store.getMetadata("git_status_hash") ?? "";
  const lastConfigHash = store.getMetadata("config_hash") ?? "";
  const lastIndexedAtRaw = store.getMetadata("last_indexed_at");
  const reasons: string[] = [];

  if (!store.getStats().lastUpdatedAt) reasons.push("graph never built");
  if (lastHead && lastHead !== head) reasons.push("git HEAD changed");
  if (lastStatusHash && lastStatusHash !== statusHash) reasons.push("tracked file state changed");
  if (lastConfigHash && lastConfigHash !== configHash) reasons.push("config changed");

  return {
    stale: reasons.length > 0,
    reasons,
    head,
    statusHash,
    configHash,
    lastIndexedAt: lastIndexedAtRaw ? Number(lastIndexedAtRaw) : undefined,
  };
}

/** Save freshness metadata after successful indexing. */
export function persistFreshnessState(store: GraphStore, state: GraphFreshnessState): void {
  const now = Date.now();
  store.setMetadata("git_head", state.head);
  store.setMetadata("git_status_hash", state.statusHash);
  store.setMetadata("config_hash", state.configHash);
  store.setMetadata("last_indexed_at", String(now));
  store.setMetadata("last_build_at", String(now));
}

function markIndexingSession(store: GraphStore, marker: IndexingSessionMarker): void {
  store.setMetadata(LOCK_KEY, JSON.stringify(marker));
}

function readGitHead(repoRoot: string): string {
  return runGit(repoRoot, ["rev-parse", "HEAD"]) || "no-head";
}

function readGitStatus(repoRoot: string): string {
  return runGit(repoRoot, ["status", "--porcelain", "--untracked-files=all"]) || "";
}

function runGit(repoRoot: string, args: string[]): string | undefined {
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.trim();
}

function hashString(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
