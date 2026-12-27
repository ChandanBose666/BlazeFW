/// Identifies what environment a module requires.
#[derive(Debug, Clone, PartialEq)]
pub enum Trigger {
    /// Requires browser APIs — must run on the client.
    Client(String),
    /// Requires server-only APIs — must run on the server.
    Server(String),
}

/// Browser globals that indicate a module is client-only.
pub const CLIENT_TRIGGERS: &[&str] = &[
    "window",
    "document",
    "localStorage",
    "sessionStorage",
    "navigator",
    "location",
];

/// Server-only indicators: environment access and database package imports.
pub const SERVER_ENV_TRIGGERS: &[&str] = &["process"];

/// Database/server-only packages that must never run in the browser. Matched by
/// whole package name, so `path` does not match `path-to-regexp`.
pub const SERVER_IMPORT_TRIGGERS: &[&str] = &[
    "pg",
    "mysql",
    "mysql2",
    "mongoose",
    "prisma",
    "@prisma",
    "sequelize",
    "typeorm",
    "drizzle-orm",
    "better-sqlite3",
    "knex",
    "mongodb",
    "redis",
    "ioredis",
    "postgres",
    "mssql",
    "firebase-admin",
    "nodemailer",
    "jsonwebtoken",
    "bcrypt",
    "bcryptjs",
    "argon2",
    "stripe",
    "@aws-sdk",
    "resend",
    "@neondatabase/serverless",
    "@planetscale/database",
    "@libsql/client",
    "fs",
    "path",
    "os",
    "child_process",
    "crypto",
    "net",
    "http",
    "https",
    "stream",
];

/// Is `src` (an import specifier) a module that only exists on the server?
/// Any `node:` import counts. Otherwise the package name has to match exactly,
/// with or without a subpath (`mysql2/promise`, `fs/promises`).
pub fn is_server_module(src: &str) -> bool {
    if src.starts_with("node:") {
        return true;
    }
    SERVER_IMPORT_TRIGGERS.iter().any(|t| {
        src.strip_prefix(t)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}
