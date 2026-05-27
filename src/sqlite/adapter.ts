/**
 * Runtime-agnostic SQLite adapter contract.
 *
 * Graph storage must work in Pi Node and Pi Bun runtimes. This layer exposes a
 * tiny synchronous subset shared by `node:sqlite` and `bun:sqlite`.
 */

export type SqlValue = null | string | number | bigint | Uint8Array;
export type SqlParams = Record<string, SqlValue> | SqlValue[];
export type SqlRow = Record<string, unknown>;

/** Prepared statement contract shared by Bun and Node adapters. */
export interface SqlStatement {
  run(params?: SqlParams): { changes: number; lastInsertRowid: number | bigint };
  get<T extends SqlRow = SqlRow>(params?: SqlParams): T | undefined;
  all<T extends SqlRow = SqlRow>(params?: SqlParams): T[];
}

/** Minimal synchronous SQLite connection used by graph storage. */
export interface SqliteAdapter {
  readonly filename: string;
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  transaction<T>(handler: () => T): T;
  close(): void;
}

/** Open runtime-supported SQLite adapter or throw actionable error. */
export async function openSqliteAdapter(filename: string): Promise<SqliteAdapter> {
  if (typeof Bun !== "undefined") {
    const { createBunSqliteAdapter } = await import("./bunSqlite");
    return createBunSqliteAdapter(filename);
  }

  try {
    const { createNodeSqliteAdapter } = await import("./nodeSqlite");
    return await createNodeSqliteAdapter(filename);
  } catch (error) {
    throw new Error(
      `SQLite runtime unsupported. Need Bun with bun:sqlite or Node >=22 with node:sqlite. ${(error as Error).message}`,
    );
  }
}
