/** Schema and store tests verify SQLite migrations, FTS search, and repository transactions. */

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeGraphSchema, isFts5Available } from "../src/graph/schema";
import { GraphStore } from "../src/graph/store";
import { openSqliteAdapter } from "../src/sqlite/adapter";

async function makeDbPath(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return join(root, "graph.db");
}

test("schema initialization is idempotent", async () => {
  const dbPath = await makeDbPath("crg-schema-");
  const adapter = await openSqliteAdapter(dbPath);

  try {
    initializeGraphSchema(adapter);
    initializeGraphSchema(adapter);
    const migrations = adapter
      .prepare("SELECT COUNT(*) AS count FROM migrations")
      .get<{ count: number }>();
    expect(migrations?.count).toBe(1);
  } finally {
    adapter.close();
    await rm(join(dbPath, ".."), { recursive: true, force: true });
  }
});

test("GraphStore uses FTS5 search index when runtime supports it", async () => {
  const dbPath = await makeDbPath("crg-fts-");
  const adapter = await openSqliteAdapter(dbPath);

  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const now = Date.now();
    store.storeFileBatch(
      "src/search.ts",
      [
        {
          kind: "Function",
          name: "findReviewGraphSymbol",
          qualifiedName: "src/search.ts::findReviewGraphSymbol",
          filePath: "src/search.ts",
          lineStart: 1,
          lineEnd: 3,
          language: "ts",
          parentName: null,
          params: "[query: string]",
          returnType: "SearchResult[]",
          isTest: false,
          fileHash: "hash-search",
          extraJson: "{}",
          updatedAt: now,
        },
      ],
      [],
    );

    const results = store.searchNodes("findReview", 10);
    expect(results.map((node) => node.qualifiedName)).toContain(
      "src/search.ts::findReviewGraphSymbol",
    );
    expect(store.getMetadata("fts5_available")).toBe(String(isFts5Available(adapter)));
  } finally {
    adapter.close();
    await rm(join(dbPath, ".."), { recursive: true, force: true });
  }
});

test("GraphStore stores file batches and rolls back on failure", async () => {
  const dbPath = await makeDbPath("crg-store-");
  const adapter = await openSqliteAdapter(dbPath);

  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const now = Date.now();
    store.storeFileBatch(
      "src/a.ts",
      [
        {
          kind: "Function",
          name: "alpha",
          qualifiedName: "src/a.ts::alpha",
          filePath: "src/a.ts",
          lineStart: 1,
          lineEnd: 3,
          language: "ts",
          parentName: null,
          params: "[]",
          returnType: "void",
          isTest: false,
          fileHash: "hash-a",
          extraJson: "{}",
          updatedAt: now,
        },
      ],
      [
        {
          kind: "CALLS",
          sourceQualified: "src/a.ts::alpha",
          targetQualified: "src/b.ts::beta",
          filePath: "src/a.ts",
          line: 2,
          confidence: 1,
          confidenceTier: "EXTRACTED",
          extraJson: "{}",
          updatedAt: now,
        },
      ],
    );

    expect(store.getNodesByFile("src/a.ts")).toHaveLength(1);
    expect(store.getEdgesBySource("src/a.ts::alpha")).toHaveLength(1);

    expect(() => {
      adapter.transaction(() => {
        store.removeFileData("src/a.ts");
        adapter
          .prepare(`
          INSERT INTO nodes (
            kind, name, qualified_name, file_path, line_start, line_end, language,
            parent_name, params, return_type, is_test, file_hash, extra, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
          .run([
            "Function",
            "dup",
            "src/dup.ts::dup",
            "src/dup.ts",
            1,
            1,
            "ts",
            null,
            null,
            null,
            0,
            null,
            "{}",
            now,
          ]);
        adapter
          .prepare(`
          INSERT INTO nodes (
            kind, name, qualified_name, file_path, line_start, line_end, language,
            parent_name, params, return_type, is_test, file_hash, extra, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
          .run([
            "Function",
            "dup2",
            "src/dup.ts::dup",
            "src/dup.ts",
            2,
            2,
            "ts",
            null,
            null,
            null,
            0,
            null,
            "{}",
            now,
          ]);
      });
    }).toThrow();

    expect(store.getNodesByFile("src/a.ts")).toHaveLength(1);
    expect(store.getStats()).toEqual({
      nodeCount: 1,
      edgeCount: 1,
      lastUpdatedAt: now,
    });
  } finally {
    adapter.close();
    await rm(join(dbPath, ".."), { recursive: true, force: true });
  }
});
