/** Graph maintenance tests cover lock recovery, freshness metadata, and DB backup behavior. */

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireIndexingSession,
  backupDatabaseBeforeMigration,
  computeFreshnessState,
  finishIndexingSession,
  persistFreshnessState,
} from "../src/graph/maintenance";
import { initializeGraphSchema } from "../src/graph/schema";
import { GraphStore } from "../src/graph/store";
import { DEFAULT_CONFIG } from "../src/repo/config";
import { openSqliteAdapter } from "../src/sqlite/adapter";

test("indexing session lock blocks concurrent running owner and recovers stale marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "crg-maintenance-"));
  const adapter = await openSqliteAdapter(join(root, "graph.db"));

  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const first = acquireIndexingSession(store, "full", 1_000);
    expect(() => acquireIndexingSession(store, "incremental", 2_000)).toThrow(
      "CRG indexing already running",
    );

    const recovered = acquireIndexingSession(store, "incremental", 1_000 + 10 * 60 * 1000);
    expect(recovered.status).toBe("running");
    finishIndexingSession(store, recovered, "completed");
    expect(store.getMetadata("indexing_session")).toContain("completed");
    expect(first.status).toBe("running");
  } finally {
    adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("freshness metadata reports config drift and can be persisted", async () => {
  const root = await mkdtemp(join(tmpdir(), "crg-freshness-"));
  const adapter = await openSqliteAdapter(join(root, "graph.db"));

  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const initial = computeFreshnessState(root, DEFAULT_CONFIG, store);
    expect(initial.stale).toBe(true);
    expect(initial.reasons).toContain("graph never built");

    const now = Date.now();
    store.storeFileBatch(
      "src/a.ts",
      [
        {
          kind: "File",
          name: "src/a.ts",
          qualifiedName: "src/a.ts",
          filePath: "src/a.ts",
          lineStart: 1,
          lineEnd: 1,
          language: "ts",
          parentName: null,
          params: null,
          returnType: null,
          isTest: false,
          fileHash: "hash-a",
          extraJson: "{}",
          updatedAt: now,
        },
      ],
      [],
    );

    persistFreshnessState(store, computeFreshnessState(root, DEFAULT_CONFIG, store));
    expect(computeFreshnessState(root, DEFAULT_CONFIG, store).stale).toBe(false);
    expect(
      computeFreshnessState(root, { ...DEFAULT_CONFIG, maxImpactDepth: 3 }, store).reasons,
    ).toContain("config changed");
  } finally {
    adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("backup before migration copies existing database file", async () => {
  const root = await mkdtemp(join(tmpdir(), "crg-backup-"));
  const dbPath = join(root, "graph.db");
  const adapter = await openSqliteAdapter(dbPath);

  try {
    initializeGraphSchema(adapter);
  } finally {
    adapter.close();
  }

  try {
    const backupPath = await backupDatabaseBeforeMigration(dbPath);
    expect(backupPath).toBeString();
    expect(backupPath).toContain("graph.before-migration");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
