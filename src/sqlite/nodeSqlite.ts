/** Node runtime SQLite adapter backed by `node:sqlite`. */

import type { SqliteAdapter, SqlParams, SqlStatement } from "./adapter";

type NodeDatabaseSync = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...args: unknown[]): Record<string, unknown> | undefined;
    all(...args: unknown[]): Record<string, unknown>[];
  };
  close(): void;
  isTransaction?: boolean;
};

/** Create Node-backed SQLite adapter when `node:sqlite` exists. */
export async function createNodeSqliteAdapter(filename: string): Promise<SqliteAdapter> {
  const sqliteModule = (await import("node:sqlite")) as {
    DatabaseSync: new (
      path: string,
      options?: { enableForeignKeyConstraints?: boolean; timeout?: number },
    ) => NodeDatabaseSync;
  };

  const database = new sqliteModule.DatabaseSync(filename, {
    enableForeignKeyConstraints: true,
    timeout: 10_000,
  });

  return {
    filename,
    exec(sql: string): void {
      database.exec(sql);
    },
    prepare(sql: string): SqlStatement {
      const statement = database.prepare(sql);
      return {
        run(params?: SqlParams) {
          const result =
            params === undefined
              ? statement.run()
              : Array.isArray(params)
                ? statement.run(...params)
                : statement.run(params);
          return {
            changes: Number(result.changes),
            lastInsertRowid: result.lastInsertRowid,
          };
        },
        get<T>(params?: SqlParams) {
          return (
            params === undefined
              ? statement.get()
              : Array.isArray(params)
                ? statement.get(...params)
                : statement.get(params)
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
      database.exec("BEGIN");
      try {
        const result = handler();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    close(): void {
      database.close();
    },
  };
}
