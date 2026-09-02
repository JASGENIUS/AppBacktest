/**
 * Direct database access — the independent oracle.
 *
 * Every other check in this tool ultimately asks the application whether the
 * application is right. `http` checks are the strongest of those and they are
 * still a conversation with the thing under test: an app that writes the wrong
 * row and then reads it back reports success twice, and the check agrees.
 *
 * A `db` check steps outside that loop entirely. It asks the database what is
 * actually stored, using a connection the application does not control and
 * cannot influence.
 *
 * THE SAFETY PROPERTY, AND HOW IT IS ENFORCED
 *
 * AppBacktest must never write to a user's database. That is enforced in three
 * independent layers, deliberately, because a promise in a README is not a
 * safety property:
 *
 *   1. The ENGINE refuses. SQLite is opened readOnly, Postgres runs every
 *      query inside BEGIN TRANSACTION READ ONLY. A write is rejected by the
 *      database itself, not by us.
 *   2. The STATEMENT is gated. Only a single SELECT or WITH…SELECT survives
 *      `assertReadOnly`. This is defence in depth and, more usefully, it is
 *      where a person gets told clearly what they did wrong.
 *   3. The CREDENTIAL is the user's to limit. The docs ask for a read-only
 *      role, which is the only layer we cannot implement ourselves.
 *
 * Layer 1 is the guarantee. Layer 2 is the error message. If they ever
 * disagree, layer 1 wins and that is the point of having it.
 */

import type { DatabaseConfig } from "../core/types";

export type DbRow = Record<string, unknown>;

export interface DbHandle {
  readonly kind: "postgres" | "sqlite";
  /** Runs a single read-only statement. Throws if it is not read-only. */
  query(sql: string, params: readonly unknown[]): Promise<DbRow[]>;
  close(): Promise<void>;
}

/**
 * Statements that are never read-only, matched as whole words.
 *
 * `WITH x AS (INSERT … RETURNING …) SELECT …` is a real and legal Postgres
 * statement that writes, which is exactly why this scans the whole string
 * rather than only the leading keyword.
 */
const FORBIDDEN = [
  "insert", "update", "delete", "drop", "alter", "create", "truncate",
  "merge", "upsert", "replace", "grant", "revoke", "vacuum", "reindex",
  "attach", "detach", "pragma", "copy", "call", "execute", "prepare",
  "commit", "rollback", "savepoint", "begin", "set", "lock", "notify",
  "listen", "cluster", "analyze", "refresh", "comment", "import", "load",
];

/**
 * Remove comments and literals so the keyword scan cannot be fooled by them.
 *
 * Without this, `select 'insert'` is rejected and `select 1 --` hides a
 * second statement — both wrong in opposite directions.
 */
function stripNoise(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i];
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote) {
          // Doubled quote is an escaped quote, not the end of the literal.
          if (sql[i + 1] === quote) i += 2;
          else { i += 1; break; }
        } else i += 1;
      }
      out += " ";
    } else {
      out += sql[i];
      i += 1;
    }
  }
  return out;
}

export class NotReadOnlyError extends Error {}

/**
 * Throws unless `sql` is a single read-only statement.
 *
 * Deliberately strict. A rejected safe query costs somebody one rewrite; an
 * accepted unsafe one costs them their data, and this tool runs unattended
 * against applications people care about.
 */
export function assertReadOnly(sql: string): void {
  const bare = stripNoise(sql).trim();
  if (bare.length === 0) throw new NotReadOnlyError("the query is empty");

  // One statement only. A trailing semicolon is fine; a second statement is not.
  const withoutTrailing = bare.replace(/;\s*$/, "");
  if (withoutTrailing.includes(";")) {
    throw new NotReadOnlyError(
      "only a single statement is allowed — remove the ';' and everything after it",
    );
  }

  if (!/^\s*(select|with|table|values|explain\s+select)\b/i.test(withoutTrailing)) {
    const first = withoutTrailing.split(/\s+/)[0] ?? "";
    throw new NotReadOnlyError(
      `a db check must be a SELECT — this starts with "${first}". ` +
        "AppBacktest never writes to your database.",
    );
  }

  for (const word of FORBIDDEN) {
    if (new RegExp(`\\b${word}\\b`, "i").test(withoutTrailing)) {
      throw new NotReadOnlyError(
        `"${word}" is not allowed in a db check — this query would or could write. ` +
          "AppBacktest never writes to your database.",
      );
    }
  }
}

/** Which engine a connection string names. */
export function dialectOf(url: string): "postgres" | "sqlite" {
  if (/^postgres(ql)?:\/\//i.test(url)) return "postgres";
  if (/^sqlite:/i.test(url) || /^file:/i.test(url) || /\.(db|sqlite3?)$/i.test(url)) {
    return "sqlite";
  }
  throw new Error(
    `cannot tell what kind of database "${url.slice(0, 24)}…" is — ` +
      "expected a postgres:// URL or a path to a .sqlite/.db file",
  );
}

/**
 * Resolve the connection string from the environment.
 *
 * A connection string is a credential, so it is never read from the config
 * file: the config is committed and shared, and a password in it is a password
 * in the repository forever.
 */
export function resolveConnection(config: DatabaseConfig, env: NodeJS.ProcessEnv): string {
  const value = env[config.urlEnv];
  if (!value || value.trim().length === 0) {
    throw new Error(
      `db checks are configured but ${config.urlEnv} is not set. ` +
        "Put the connection string in .env — never in appbacktest.yaml.",
    );
  }
  return value.trim();
}

export async function openDatabase(url: string): Promise<DbHandle> {
  return dialectOf(url) === "sqlite" ? openSqlite(url) : openPostgres(url);
}

function sqlitePath(url: string): string {
  if (/^sqlite:/i.test(url)) return url.replace(/^sqlite:(\/\/)?/i, "");
  if (/^file:/i.test(url)) return url.replace(/^file:(\/\/)?/i, "");
  return url;
}

let sqliteNoticeSilenced = false;

/**
 * Node prints "SQLite is an experimental feature" on first use. That is a
 * notice about OUR implementation choice printed into the middle of somebody
 * else's test output, so it is filtered — and ONLY it, by exact message, so
 * every other warning still gets through.
 */
function silenceSqliteExperimentalNotice(): void {
  if (sqliteNoticeSilenced) return;
  sqliteNoticeSilenced = true;
  const original = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : (warning?.message ?? "");
    if (/SQLite is an experimental feature/i.test(text)) return;
    return (original as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

async function openSqlite(url: string): Promise<DbHandle> {
  silenceSqliteExperimentalNotice();
  // Built into Node 22, so SQLite costs no dependency at all.
  const { DatabaseSync } = await import("node:sqlite");
  const path = sqlitePath(url);
  // readOnly is the guarantee: sqlite itself answers a write with
  // "attempt to write a readonly database", whatever we do wrong above it.
  const db = new DatabaseSync(path, { readOnly: true });

  return {
    kind: "sqlite",
    async query(sql, params) {
      assertReadOnly(sql);
      const stmt = db.prepare(sql);
      return stmt.all(...(params as never[])) as DbRow[];
    },
    async close() {
      db.close();
    },
  };
}

/**
 * The slice of `pg` this uses. Declared structurally because `pg` is an
 * OPTIONAL dependency — importing its types would make the build require a
 * package that people using SQLite, or no database, never install.
 */
interface PgClient {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  end(): Promise<void>;
}
interface PgModule {
  Client: new (opts: { connectionString: string }) => PgClient;
}

async function openPostgres(url: string): Promise<DbHandle> {
  let pg: PgModule;
  try {
    // The specifier is a variable on purpose: a literal makes TypeScript
    // resolve 'pg' at build time, which would turn an OPTIONAL dependency into
    // a required one for everybody.
    const specifier = "pg";
    const mod = (await import(specifier)) as unknown as {
      default?: PgModule;
      Client?: PgModule["Client"];
    };
    pg = (mod.default ?? mod) as PgModule;
  } catch {
    throw new Error(
      "Postgres db checks need the 'pg' package: npm install pg. " +
        "It is an optional dependency so that people using SQLite, or no database at all, do not pay for it.",
    );
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();

  return {
    kind: "postgres",
    async query(sql, params) {
      assertReadOnly(sql);
      // The server enforces it. Inside a READ ONLY transaction Postgres
      // rejects any write with error 25006, regardless of what got past the
      // gate above — including a write hidden in a function call.
      await client.query("BEGIN TRANSACTION READ ONLY");
      try {
        const res = await client.query(sql, params as unknown[]);
        return res.rows as DbRow[];
      } finally {
        await client.query("ROLLBACK");
      }
    },
    async close() {
      await client.end();
    },
  };
}
