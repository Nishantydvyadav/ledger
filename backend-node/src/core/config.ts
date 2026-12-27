import dotenv from "dotenv";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BACKEND_NODE_DIR = path.resolve(__dirname, "..", "..");
export const REPO_ROOT_DIR = path.resolve(BACKEND_NODE_DIR, "..");

for (const envPath of [
  path.join(BACKEND_NODE_DIR, ".env"),
  path.join(REPO_ROOT_DIR, ".env"),
]) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }
}

export const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
const TMP_DATA_DIR = path.join(os.tmpdir(), "ledgerpulse_data");
const DEFAULT_DATA_DIR = IS_VERCEL ? TMP_DATA_DIR : path.join(BACKEND_NODE_DIR, "data");

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function sanitizePostgresUrl(rawUrl: string): string {
  let cleaned = rawUrl.trim();
  if (cleaned.startsWith("postgres://")) {
    cleaned = "postgresql://" + cleaned.slice("postgres://".length);
  }
  if (!cleaned.startsWith("postgresql") || !cleaned.includes("://")) {
    return cleaned;
  }
  const schemeSep = cleaned.indexOf("://");
  const scheme = cleaned.slice(0, schemeSep);
  const rest = cleaned.slice(schemeSep + 3);
  const atIdx = rest.lastIndexOf("@");
  if (atIdx === -1) {
    return cleaned;
  }

  let userinfo = rest.slice(0, atIdx);
  const hostAndPath = rest.slice(atIdx + 1);
  const colonIdx = userinfo.indexOf(":");
  if (colonIdx !== -1) {
    const user = userinfo.slice(0, colonIdx);
    const rawPass = userinfo.slice(colonIdx + 1);
    let decoded = rawPass;
    try {
      decoded = decodeURIComponent(rawPass);
    } catch {
      decoded = rawPass;
    }
    const needsEncode = /[@#+,?/: ]/.test(rawPass) || decoded === rawPass;
    const encodedPass = needsEncode ? encodeURIComponent(decoded) : rawPass;
    userinfo = `${user}:${encodedPass}`;
  }

  let result = `${scheme}://${userinfo}@${hostAndPath}`;
  if (
    (hostAndPath.includes("supabase.co") ||
      hostAndPath.includes("supabase.com") ||
      hostAndPath.includes("neon.tech")) &&
    !hostAndPath.includes("sslmode=")
  ) {
    result += result.includes("?") ? "&sslmode=require" : "?sslmode=require";
  }
  return result;
}

function resolveDatabaseUrl(): string {
  const defaultSqlite = `sqlite:///${toPosixPath(path.join(DEFAULT_DATA_DIR, "ledgerpulse.db"))}`;
  let dbUrl = (process.env.DATABASE_URL || "").trim();
  if (!dbUrl) {
    for (const key of ["POSTGRES_URL", "POSTGRES_PRISMA_URL", "NEON_DATABASE_URL"]) {
      const candidate = (process.env[key] || "").trim();
      if (candidate) {
        dbUrl = candidate;
        break;
      }
    }
  }
  if (!dbUrl) {
    dbUrl = defaultSqlite;
  }
  dbUrl = sanitizePostgresUrl(dbUrl);
  if (IS_VERCEL && dbUrl.startsWith("sqlite:///")) {
    const tmpPosix = toPosixPath(TMP_DATA_DIR);
    if (!dbUrl.includes(tmpPosix)) {
      dbUrl = `sqlite:///${toPosixPath(path.join(TMP_DATA_DIR, "ledgerpulse.db"))}`;
    }
  }
  return dbUrl;
}

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val.trim() === "") return fallback;
  return !["0", "false", "no", "off"].includes(val.trim().toLowerCase());
}

function parseCorsOrigins(raw: string | undefined, frontendUrl: string): string[] {
  const origins: string[] = [];
  const rawStr = (raw || "").trim();
  if (rawStr) {
    if (rawStr.startsWith("[")) {
      try {
        const parsed = JSON.parse(rawStr);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const clean = String(item).trim().replace(/\/+$/, "");
            if (clean && !origins.includes(clean)) origins.push(clean);
          }
        }
      } catch {
        // fallback to CSV
      }
    }
    if (origins.length === 0) {
      for (const item of rawStr.split(",")) {
        const clean = item.trim().replace(/\/+$/, "");
        if (clean && !origins.includes(clean)) origins.push(clean);
      }
    }
  } else {
    origins.push("http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:3000");
  }

  for (const extra of [frontendUrl, "http://localhost:5173", "http://127.0.0.1:5173"]) {
    const clean = (extra || "").trim().replace(/\/+$/, "");
    if (clean && !origins.includes(clean)) origins.push(clean);
  }
  return origins;
}

const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:5173").trim();
const resolvedUploadDir = IS_VERCEL
  ? path.join(TMP_DATA_DIR, "uploads")
  : path.resolve(process.env.UPLOAD_DIR || path.join(DEFAULT_DATA_DIR, "uploads"));

export const settings = {
  appName: process.env.APP_NAME || "LedgerPulse",
  appVersion: process.env.APP_VERSION || "1.0.0",
  port: Number(process.env.PORT || 8000),
  isVercel: IS_VERCEL,
  databaseUrl: resolveDatabaseUrl(),
  uploadDir: resolvedUploadDir,
  frontendUrl,
  effectiveCorsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS, frontendUrl),
  env: (process.env.ENV || "development").trim(),
  exposeDevResetLink: parseBool(process.env.EXPOSE_DEV_RESET_LINK, true),
  jwtSecretKey:
    (process.env.JWT_SECRET_KEY || "").trim() ||
    "ledgerpulse-dev-jwt-secret-key-change-in-prod-2026",
  jwtAlgorithm: (process.env.JWT_ALGORITHM || "HS256").trim(),
  jwtExpireMinutes: Number(process.env.JWT_EXPIRE_MINUTES || 720),
  openaiApiKey: (process.env.OPENAI_API_KEY || "").trim() || null,
  openaiBaseUrl: (process.env.OPENAI_BASE_URL || "").trim() || null,
  openaiModel: (process.env.OPENAI_MODEL || "gpt-4o-mini").trim(),
  smtpHost: (process.env.SMTP_HOST || "").trim() || null,
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpUsername: (process.env.SMTP_USERNAME || "").trim() || null,
  smtpUser: (process.env.SMTP_USER || "").trim() || null,
  smtpPassword: (process.env.SMTP_PASSWORD || "").trim() || null,
  smtpFromEmail: (process.env.SMTP_FROM_EMAIL || "").trim() || null,
  smtpFrom: (process.env.SMTP_FROM || "noreply@ledgerpulse.local").trim(),
  smtpFromName: (process.env.SMTP_FROM_NAME || "LedgerPulse Security").trim(),
  smtpUseTls: parseBool(process.env.SMTP_USE_TLS, true),
  get isHttpsCookie(): boolean {
    return this.isVercel || this.frontendUrl.toLowerCase().startsWith("https://");
  },
};

fs.mkdirSync(settings.uploadDir, { recursive: true });
if (settings.databaseUrl.startsWith("sqlite:///")) {
  const dbFile = settings.databaseUrl.slice("sqlite:///".length);
  if (dbFile && dbFile !== ":memory:") {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  }
}
