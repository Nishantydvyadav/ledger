import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { settings } from "../core/config.js";

const require = createRequire(import.meta.url);

export type DbDialect = "sqlite" | "postgresql";

export interface QueryExecutor {
  dialect: DbDialect;
  queryAll<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]>;
  queryOne<T = Record<string, any>>(sql: string, params?: any[]): Promise<T | null>;
  execute(sql: string, params?: any[]): Promise<{ rowCount: number }>;
}

export interface DbClient extends QueryExecutor {
  transaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function convertPlaceholdersToPg(sql: string): string {
  let out = "";
  let idx = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
    } else if (ch === "?" && !inSingle && !inDouble) {
      out += `$${idx++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function normalizeParam(val: unknown): unknown {
  if (val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "boolean") return val;
  if (val !== null && typeof val === "object" && !Buffer.isBuffer(val)) {
    return JSON.stringify(val);
  }
  return val;
}

function normalizeSqliteParam(val: unknown): unknown {
  if (val === undefined || val === null) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "object" && !Buffer.isBuffer(val)) {
    return JSON.stringify(val);
  }
  return val;
}

export function createDbClient(databaseUrl: string): DbClient {
  const isSqlite = databaseUrl.startsWith("sqlite:");
  if (isSqlite) {
    const filePath = databaseUrl.replace(/^sqlite:\/\/\//, "");
    if (filePath !== ":memory:") {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    const BetterSqlite3 = require("better-sqlite3") as typeof import("better-sqlite3");
    const sqlite = new BetterSqlite3(filePath);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");

    const exec: DbClient = {
      dialect: "sqlite",
      async queryAll<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T[]> {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...params.map(normalizeSqliteParam));
        return rows as T[];
      },
      async queryOne<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T | null> {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...params.map(normalizeSqliteParam));
        return (row as T | undefined) ?? null;
      },
      async execute(sql: string, params: any[] = []): Promise<{ rowCount: number }> {
        const cleaned = sql.trim();
        if (/^(CREATE|ALTER|DROP|PRAGMA)\b/i.test(cleaned) && params.length === 0) {
          sqlite.exec(cleaned);
          return { rowCount: 0 };
        }
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...params.map(normalizeSqliteParam));
        return { rowCount: info.changes };
      },
      async transaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
        sqlite.exec("BEGIN");
        try {
          const res = await fn(exec);
          sqlite.exec("COMMIT");
          return res;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      },
      async close(): Promise<void> {
        sqlite.close();
      },
    };
    return exec;
  }

  const rawPgUrl = databaseUrl.replace(/^postgresql\+[a-z0-9_]+:\/\//i, "postgresql://");
  let pgUrl = rawPgUrl;
  let needsSsl =
    rawPgUrl.includes("sslmode=require") ||
    rawPgUrl.includes("supabase.co") ||
    rawPgUrl.includes("supabase.com") ||
    rawPgUrl.includes("neon.tech");
  try {
    const parsed = new URL(rawPgUrl);
    const sslMode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
    if (sslMode === "disable") {
      needsSsl = false;
    } else if (sslMode) {
      needsSsl = true;
    }
    parsed.searchParams.delete("sslmode");
    pgUrl = parsed.toString();
  } catch {
    // keep rawPgUrl if URL parser rejects custom format
  }

  const pool = new Pool({
    connectionString: pgUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  });

  function makeExecutor(runner: Pool | PoolClient): QueryExecutor {
    return {
      dialect: "postgresql",
      async queryAll<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T[]> {
        const res = await runner.query(convertPlaceholdersToPg(sql), params.map(normalizeParam));
        return res.rows as T[];
      },
      async queryOne<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T | null> {
        const res = await runner.query(convertPlaceholdersToPg(sql), params.map(normalizeParam));
        return (res.rows[0] as T | undefined) ?? null;
      },
      async execute(sql: string, params: any[] = []): Promise<{ rowCount: number }> {
        const res = await runner.query(convertPlaceholdersToPg(sql), params.map(normalizeParam));
        return { rowCount: res.rowCount ?? 0 };
      },
    };
  }

  const rootExec = makeExecutor(pool);
  return {
    ...rootExec,
    async transaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      const txExec = makeExecutor(client);
      try {
        await client.query("BEGIN");
        const res = await fn(txExec);
        await client.query("COMMIT");
        return res;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export const db: DbClient = createDbClient(settings.databaseUrl);

export function parseJsonCol<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined || val === "") return fallback;
  if (typeof val === "string") {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return val as T;
}

export function parseBoolCol(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") return ["1", "true", "t", "yes"].includes(val.toLowerCase());
  return false;
}

export function toIsoStr(val: unknown): string | null {
  if (val === null || val === undefined || val === "") return null;
  if (val instanceof Date) return val.toISOString();
  const s = String(val);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}
