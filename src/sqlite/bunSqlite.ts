/** Bun runtime SQLite adapter backed by `bun:sqlite`. */

import { Database } from "bun:sqlite";
import type { SqliteAdapter, SqlParams, SqlStatement } from "./adapter";

/** Create Bun-backed SQLite adapter with strict named parameter handling. */
export function createBunSqliteAdapter(filename: string): SqliteAdapter {
  const database = new Database(filename, { create: true, strict: true });

  return {
    filename,
    exec(sql: string): void {
      database.exec(sql);
    },
    prepare(sql: string): SqlStatement {
      const statement = database.prepare(sql);
      return {
        run(params?: SqlParams) {
          return params === undefined
            ? statement.run()
            : Array.isArray(params)
              ? statement.run(...params)
              : statement.run(params);
        },
        get<T>(params?: SqlParams) {
          return (
            params === undefined
              ? (statement.get() ?? undefined)
              : Array.isArray(params)
                ? (statement.get(...params) ?? undefined)
                : (statement.get(params) ?? undefined)
          ) as T | undefined;
        },
        all<T>(params?: SqlParams) {
          return (
            params === undefined
              ? statement.all()
              : Array.isArray(params)
                ? statement.all(...params)
                : statement.all(params)
          ) as T[];
        },
      };
    },
    transaction<T>(handler: () => T): T {
      return database.transaction(handler)();
    },
    close(): void {
      database.close(false);
    },
  };
}
