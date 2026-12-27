/**
 * Packages treated as server code by name. Most database clients are found by
 * looking inside them (see server-graph.ts); these are the ones that can't be,
 * because they have a browser build or only use builtins that browsers have
 * stand-ins for, plus the common ones.
 *
 * Keep in step with `SERVER_IMPORT_TRIGGERS` in
 * packages/compiler/src/triggers.rs; a test compares the two lists.
 */
export const SERVER_MODULES = [
  "pg", "mysql", "mysql2", "mongoose", "prisma", "@prisma", "sequelize",
  "typeorm", "drizzle-orm", "better-sqlite3", "knex",
  "mongodb", "redis", "ioredis", "postgres", "mssql", "firebase-admin",
  "nodemailer", "jsonwebtoken", "bcrypt", "bcryptjs", "argon2", "stripe",
  "@aws-sdk", "resend", "@neondatabase/serverless", "@planetscale/database",
  "@libsql/client",
  "fs", "path", "os", "child_process", "crypto", "net", "http", "https",
  "stream",
];

/** Whole package names only: `pg/lib/x` matches, `path-to-regexp` does not. */
export function matchesPackage(source: string, names: readonly string[]): boolean {
  return names.some((m) => source === m || source.startsWith(`${m}/`));
}

export function isServerModule(source: string): boolean {
  return source.startsWith("node:") || matchesPackage(source, SERVER_MODULES);
}
