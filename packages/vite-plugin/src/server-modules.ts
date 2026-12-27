/**
 * Packages that only work on a server. Keep in step with
 * `SERVER_IMPORT_TRIGGERS` in packages/compiler/src/triggers.rs; a test compares
 * the two lists.
 */
export const SERVER_MODULES = [
  "pg", "mysql", "mysql2", "mongoose", "prisma", "@prisma", "sequelize",
  "typeorm", "drizzle-orm", "better-sqlite3", "knex", "fs", "path", "os",
  "child_process", "crypto", "net", "http", "https", "stream",
];

/** Whole package names only: `pg/lib/x` matches, `path-to-regexp` does not. */
export function isServerModule(source: string): boolean {
  return (
    source.startsWith("node:") ||
    SERVER_MODULES.some((m) => source === m || source.startsWith(`${m}/`))
  );
}
