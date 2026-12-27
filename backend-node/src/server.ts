import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { settings } from "./core/config.js";
import { HttpError } from "./core/rbac.js";
import { db } from "./db/client.js";
import { initDb } from "./db/schema.js";
import { auditsRouter } from "./routes/audits.js";
import { authRouter } from "./routes/auth.js";
import { clientRouter } from "./routes/clients.js";
import { datasetsRouter } from "./routes/datasets.js";
import { governanceRouter } from "./routes/governance.js";
import { transactionsRouter } from "./routes/transactions.js";
import { generateDemoCsvBytes } from "./services/demoGenerator.js";
import { seedDatabase } from "./services/seed.js";

let initPromise: Promise<{ ok: boolean; error: string | null }> | null = null;
let dbReady = false;
let dbInitError: string | null = null;

export async function ensureDbReady(): Promise<{ ok: boolean; error: string | null }> {
  if (dbReady) return { ok: true, error: null };
  if (!initPromise) {
    initPromise = (async () => {
      try {
        await initDb(db);
        await seedDatabase({ includeDemoAudits: true });
        dbReady = true;
        dbInitError = null;
        return { ok: true, error: null };
      } catch (err: any) {
        dbInitError = `${err?.name || "Error"}: ${err?.message || err}`;
        console.error("Database initialization failed:", err);
        initPromise = null;
        return { ok: false, error: dbInitError };
      }
    })();
  }
  return initPromise;
}

export function createApp() {
  const app = express();

  const corsOptions: cors.CorsOptions = {
    origin(origin, callback) {
      if (!origin) {
        callback(null, true);
        return;
      }
      const cleanOrigin = origin.replace(/\/+$/, "");
      if (
        settings.effectiveCorsOrigins.includes("*") ||
        settings.effectiveCorsOrigins.includes(cleanOrigin)
      ) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Accept", "Origin", "X-Requested-With"],
  };

  app.use(cors(corsOptions));
  app.options("*", cors(corsOptions));
  app.use(cookieParser());
  app.use(express.json({ limit: "25mb" }));

  // Cold-start DB guard matching FastAPI _ensure_initialized_middleware
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "OPTIONS" && req.path !== "/" && req.path !== "/api/v1/health") {
      const { ok, error } = await ensureDbReady();
      if (!ok) {
        res.status(503).json({ detail: `Database connection unavailable: ${error}` });
        return;
      }
    }
    next();
  });

  app.get("/", (_req, res) => {
    res.json({
      status: "ok",
      service: `${settings.appName} API`,
      version: settings.appVersion,
      database: db.dialect,
      db_ready: dbReady,
      db_error: dbInitError,
    });
  });

  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/clients", clientRouter);
  app.use("/api/v1", auditsRouter);
  app.use("/api/v1", datasetsRouter);
  app.use("/api/v1", transactionsRouter);
  app.use("/api/v1", governanceRouter);

  // Express error handler formatting all HttpErrors cleanly as {"detail": ...}
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      if (err.headers) {
        for (const [k, v] of Object.entries(err.headers)) {
          res.setHeader(k, v);
        }
      }
      res.status(err.status).json({ detail: err.message });
      return;
    }
    console.error(`Unhandled error on ${req.method} ${req.path}:`, err);
    res.status(500).json({
      detail: `Internal server error (${err?.name || "Error"}): ${err?.message || err}`,
    });
  });

  return app;
}

export const app = createApp();

// Start HTTP server when executed directly (and skip listen() during Vitest / Vercel serverless import)
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("server.ts") || process.argv[1].endsWith("server.js"));

if (isDirectRun && !settings.isVercel) {
  (async () => {
    await ensureDbReady();
    try {
      const sampleDir = path.resolve(settings.uploadDir, "..", "..", "..", "sample_data");
      if (!fs.existsSync(path.join(sampleDir, "transactions.csv"))) {
        fs.mkdirSync(sampleDir, { recursive: true });
        const files = generateDemoCsvBytes();
        for (const [fname, buf] of Object.entries(files)) {
          fs.writeFileSync(path.join(sampleDir, fname), buf);
        }
      }
    } catch {
      // ignore read-only FS
    }
    app.listen(settings.port, "127.0.0.1", () => {
      console.info(
        `LedgerPulse Node.js API listening on http://127.0.0.1:${settings.port} (dialect=${db.dialect})`
      );
    });
  })();
}
