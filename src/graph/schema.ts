/**
 * SQLite schema and migration bootstrap for graph storage.
 */
import type { SqliteAdapter } from "../sqlite/adapter";

/** Current schema version for phase 1 graph storage. */
export const GRAPH_SCHEMA_VERSION = 1;

const CREATE_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
`;

const CREATE_METADATA_SQL = `
CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const MIGRATIONS: Array<{ version: number; name: string; statements: string[] }> = [
  {
    version: 1,
    name: "initial_graph_schema",
    statements: [
      `CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        qualified_name TEXT NOT NULL UNIQUE,
        file_path TEXT NOT NULL,
        line_start INTEGER,
        line_end INTEGER,
        language TEXT,
        parent_name TEXT,
        params TEXT,
        return_type TEXT,
        is_test INTEGER DEFAULT 0,
        file_hash TEXT,
        extra TEXT DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        source_qualified TEXT NOT NULL,
        target_qualified TEXT NOT NULL,
        file_path TEXT NOT NULL,
        line INTEGER DEFAULT 0,
        confidence REAL DEFAULT 1.0,
        confidence_tier TEXT DEFAULT 'EXTRACTED',
        extra TEXT DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );`,
      CREATE_METADATA_SQL,
      `CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);`,
      `CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind);`,
      `CREATE INDEX IF NOT EXISTS idx_nodes_qn ON nodes(qualified_name);`,
      `CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_qualified);`,
      `CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_qualified);`,
      `CREATE INDEX IF NOT EXISTS idx_edges_kind ON edges(kind);`,
      `CREATE INDEX IF NOT EXISTS idx_edges_source_kind ON edges(source_qualified, kind);`,
      `CREATE INDEX IF NOT EXISTS idx_edges_target_kind ON edges(target_qualified, kind);`,
    ],
  },
];

/** Initialize schema, pragmas, and migration metadata idempotently. */
export function initializeGraphSchema(database: SqliteAdapter): void {
  enablePragmas(database);
  database.exec(CREATE_MIGRATIONS_TABLE_SQL);

  const appliedVersions = new Set(
    database
      .prepare("SELECT version FROM migrations ORDER BY version ASC")
      .all<{ version: number }>()
      .map((row) => row.version),
  );

  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }

    database.transaction(() => {
      for (const statement of migration.statements) {
        database.exec(statement);
      }
      database
        .prepare("INSERT INTO migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run([migration.version, migration.name, Date.now()]);
      database
        .prepare(
          "INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(["schema_version", String(migration.version)]);
    });
  }
}

function enablePragmas(database: SqliteAdapter): void {
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec("PRAGMA busy_timeout = 10000;");
}
