import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { db, parseBoolCol, parseJsonCol, toIsoStr } from "../db/client.js";
import { settings } from "./config.js";
import { verifyAccessToken } from "./jwt.js";

export const AUTH_COOKIE_NAME = "ledgerpulse_access_token";

export interface AuthenticatedUser {
  user_id: string;
  email: string;
  full_name: string;
  role: "AUDITOR" | "CLIENT";
  organization_name: string;
  created_by_auditor_id: string | null;
  is_active: boolean;
  totp_secret: string | null;
  is_2fa_enabled: boolean;
  created_at: string;
}

export interface AuditRecord {
  id: string;
  name: string;
  client_name: string;
  financial_year: string;
  status: string;
  owner_id: string | null;
  shared_with_client: boolean;
  prepared_by: string | null;
  prepared_at: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  partner_approved_by: string | null;
  partner_approved_at: string | null;
  lock_status: "DRAFT" | "IN_REVIEW" | "FINALIZED_LOCKED";
  config_json: Record<string, any>;
  summary_json: Record<string, any> | null;
  created_at: string;
  updated_at: string;
}

export interface DatasetRecord {
  id: string;
  audit_id: string;
  dataset_type: "transactions" | "purchase_orders" | "grns" | "vendor_master" | "employee_master";
  filename: string;
  file_path: string;
  sha256_hash: string;
  file_size_bytes: number;
  row_count: number;
  diagnostics_json: Record<string, any>;
  inferred_mapping_json: Record<string, any>;
  confirmed_mapping_json: Record<string, string | null>;
  mapping_confirmed: boolean;
  parent_dataset_id: string | null;
  extraction_criteria_json: Record<string, any> | null;
  source_file_path: string | null;
  transform_pipeline: Record<string, any>[];
  uploaded_at: string;
}

export class HttpError extends Error {
  status: number;
  headers?: Record<string, string>;
  constructor(status: number, message: string, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export function mapUserRow(row: Record<string, any>): AuthenticatedUser {
  return {
    user_id: String(row.user_id),
    email: String(row.email),
    full_name: String(row.full_name),
    role: String(row.role) === "CLIENT" ? "CLIENT" : "AUDITOR",
    organization_name: String(row.organization_name || "LedgerPulse Assurance"),
    created_by_auditor_id: row.created_by_auditor_id ? String(row.created_by_auditor_id) : null,
    is_active: parseBoolCol(row.is_active),
    totp_secret: row.totp_secret ? String(row.totp_secret) : null,
    is_2fa_enabled: parseBoolCol(row.is_2fa_enabled),
    created_at: toIsoStr(row.created_at) || new Date().toISOString(),
  };
}

export function mapAuditRow(row: Record<string, any>): AuditRecord {
  const lockRaw = String(row.lock_status || "DRAFT");
  const lockStatus =
    lockRaw === "IN_REVIEW" || lockRaw === "FINALIZED_LOCKED" ? lockRaw : "DRAFT";
  return {
    id: String(row.id),
    name: String(row.name),
    client_name: String(row.client_name),
    financial_year: String(row.financial_year || "FY 2025"),
    status: String(row.status || "created"),
    owner_id: row.owner_id ? String(row.owner_id) : null,
    shared_with_client: parseBoolCol(row.shared_with_client),
    prepared_by: row.prepared_by ? String(row.prepared_by) : null,
    prepared_at: toIsoStr(row.prepared_at),
    reviewed_by: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewed_at: toIsoStr(row.reviewed_at),
    partner_approved_by: row.partner_approved_by ? String(row.partner_approved_by) : null,
    partner_approved_at: toIsoStr(row.partner_approved_at),
    lock_status: lockStatus,
    config_json: parseJsonCol(row.config_json, {}),
    summary_json: row.summary_json ? parseJsonCol(row.summary_json, null) : null,
    created_at: toIsoStr(row.created_at) || new Date().toISOString(),
    updated_at: toIsoStr(row.updated_at) || new Date().toISOString(),
  };
}

export function mapDatasetRow(row: Record<string, any>): DatasetRecord {
  return {
    id: String(row.id),
    audit_id: String(row.audit_id),
    dataset_type: row.dataset_type as DatasetRecord["dataset_type"],
    filename: String(row.filename),
    file_path: String(row.file_path),
    sha256_hash: String(row.sha256_hash),
    file_size_bytes: Number(row.file_size_bytes || 0),
    row_count: Number(row.row_count || 0),
    diagnostics_json: parseJsonCol(row.diagnostics_json, {}),
    inferred_mapping_json: parseJsonCol(row.inferred_mapping_json, {}),
    confirmed_mapping_json: parseJsonCol(row.confirmed_mapping_json, {}),
    mapping_confirmed: parseBoolCol(row.mapping_confirmed),
    parent_dataset_id: row.parent_dataset_id ? String(row.parent_dataset_id) : null,
    extraction_criteria_json: row.extraction_criteria_json
      ? parseJsonCol(row.extraction_criteria_json, null)
      : null,
    source_file_path: row.source_file_path ? String(row.source_file_path) : null,
    transform_pipeline: parseJsonCol(row.transform_pipeline, []),
    uploaded_at: toIsoStr(row.uploaded_at) || new Date().toISOString(),
  };
}

export function setAuthCookie(res: Response, token: string, expiresIn: number): void {
  const isHttps = settings.isHttpsCookie;
  res.cookie(AUTH_COOKIE_NAME, token, {
    maxAge: expiresIn * 1000,
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? "none" : "lax",
    path: "/",
  });
}

export function clearAuthCookie(res: Response): void {
  const isHttps = settings.isHttpsCookie;
  res.clearCookie(AUTH_COOKIE_NAME, {
    path: "/",
    secure: isHttps,
    sameSite: isHttps ? "none" : "lax",
  });
}

export function extractRequestToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const raw = authHeader.slice(7).trim();
    if (raw) return raw;
  }
  const cookieToken = req.cookies?.[AUTH_COOKIE_NAME];
  if (typeof cookieToken === "string" && cookieToken.trim()) {
    return cookieToken.trim();
  }
  return null;
}

export async function authenticateRequest(req: Request): Promise<AuthenticatedUser> {
  const token = extractRequestToken(req);
  if (!token) {
    throw new HttpError(401, "Authentication required. Please sign in.", {
      "WWW-Authenticate": "Bearer",
    });
  }

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new HttpError(401, "Authentication token has expired. Please sign in again.", {
        "WWW-Authenticate": "Bearer",
      });
    }
    throw new HttpError(401, "Invalid authentication token.", {
      "WWW-Authenticate": "Bearer",
    });
  }

  if (!payload?.sub) {
    throw new HttpError(401, "Malformed authentication token.", {
      "WWW-Authenticate": "Bearer",
    });
  }

  const row = await db.queryOne("SELECT * FROM users WHERE user_id = ?", [payload.sub]);
  if (!row) {
    throw new HttpError(401, "User account no longer exists.");
  }
  const user = mapUserRow(row);
  if (!user.is_active) {
    throw new HttpError(403, "Account is disabled. Please contact your Auditor.");
  }
  return user;
}

export function requireRole(...allowedRoles: ("AUDITOR" | "CLIENT")[]) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = await authenticateRequest(req);
      if (!allowedRoles.includes(user.role)) {
        throw new HttpError(403, "Insufficient role permissions");
      }
      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export const getCurrentUser = requireRole("AUDITOR", "CLIENT");
export const requireAuditor = requireRole("AUDITOR");
export const requireClientOrAuditor = requireRole("AUDITOR", "CLIENT");

export async function verifyAuditAccess(
  auditId: string,
  user: AuthenticatedUser,
  options: { requireOwner?: boolean } = {}
): Promise<AuditRecord> {
  const row = await db.queryOne("SELECT * FROM audits WHERE id = ?", [auditId]);
  if (!row) {
    throw new HttpError(404, "Audit engagement not found");
  }
  const audit = mapAuditRow(row);

  if (user.role === "AUDITOR") {
    if (audit.owner_id !== user.user_id) {
      throw new HttpError(403, "Access denied. This engagement is owned by another Auditor.");
    }
    return audit;
  }

  if (options.requireOwner) {
    throw new HttpError(403, "Insufficient role permissions");
  }

  const access = await db.queryOne(
    "SELECT id FROM audit_access WHERE audit_id = ? AND user_id = ?",
    [audit.id, user.user_id]
  );
  if (!access) {
    throw new HttpError(403, "Access denied. This engagement is not assigned to your client account.");
  }
  return audit;
}

export async function verifyDatasetAccess(
  datasetId: string,
  user: AuthenticatedUser,
  options: { requireOwner?: boolean } = {}
): Promise<{ dataset: DatasetRecord; audit: AuditRecord }> {
  const dsRow = await db.queryOne("SELECT * FROM datasets WHERE id = ?", [datasetId]);
  if (!dsRow) {
    throw new HttpError(404, "Dataset not found");
  }
  const dataset = mapDatasetRow(dsRow);
  const audit = await verifyAuditAccess(dataset.audit_id, user, options);
  return { dataset, audit };
}

export function ensureAuditUnlocked(audit: AuditRecord): AuditRecord {
  if (audit.lock_status === "FINALIZED_LOCKED") {
    throw new HttpError(423, "Engagement is Finalized & Locked. Modifications are prohibited.");
  }
  return audit;
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
