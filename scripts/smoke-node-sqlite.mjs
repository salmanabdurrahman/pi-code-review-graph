/**
 * Smoke-check Node runtime SQLite support required by Pi Node execution.
 *
 * This script intentionally uses only official `node:sqlite` APIs so it can run
 * without TypeScript loaders or Bun. It verifies the API surface used by the
 * package adapter: DatabaseSync construction with busy timeout, prepared
 * statements, transactions, rollback, WAL pragma, and clean close.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "crg-node-sqlite-"));
const dbPath = join(root, "graph.db");
const db = new DatabaseSync(dbPath, {
  enableForeignKeyConstraints: true,
  timeout: 10_000,
});

try {
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE nodes (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE) STRICT");

  const insert = db.prepare("INSERT INTO nodes (name) VALUES (?)");
  const count = db.prepare("SELECT COUNT(*) AS count FROM nodes");

  db.exec("BEGIN");
  try {
    insert.run("alpha");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  db.exec("BEGIN");
  try {
    insert.run("beta");
    insert.run("alpha");
    db.exec("COMMIT");
  } catch {
    db.exec("ROLLBACK");
  }

  const row = count.get();
  if (row?.count !== 1) {
    throw new Error(`Node SQLite rollback smoke failed: expected count=1, got ${row?.count}`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      runtime: "node",
      node: process.version,
      sqlite: "node:sqlite",
      dbPath,
    }),
  );
} finally {
  db.close();
  await rm(root, { recursive: true, force: true });
}
