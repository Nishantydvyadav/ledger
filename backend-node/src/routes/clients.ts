import crypto from "node:crypto";
import { Router } from "express";
import { hashPassword } from "../core/password.js";
import {
  asyncHandler,
  HttpError,
  mapAuditRow,
  mapUserRow,
  requireAuditor,
  type AuditRecord,
  type AuthenticatedUser,
} from "../core/rbac.js";
import {
  ClientAssignAuditsRequestSchema,
  ClientCreateRequestSchema,
  ClientResetPasswordRequestSchema,
  ClientStatusUpdateRequestSchema,
} from "../core/schemas.js";
import { db } from "../db/client.js";

export const clientRouter = Router();

function generateTempPassword(length = 12): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const targetLen = Math.max(8, length - 3);
  let core = "";
  for (let i = 0; i < targetLen; i++) {
    core += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return `Lp!${core}`;
}

async function getOwnedClient(clientId: string, auditor: AuthenticatedUser): Promise<AuthenticatedUser> {
  const row = await db.queryOne(
    "SELECT * FROM users WHERE user_id = ? AND role = 'CLIENT'",
    [clientId]
  );
  if (!row) {
    throw new HttpError(404, "Client account not found.");
  }
  const client = mapUserRow(row);
  if (client.created_by_auditor_id !== auditor.user_id) {
    throw new HttpError(403, "Access denied. This client account belongs to another Auditor.");
  }
  return client;
}

async function serializeClient(
  client: AuthenticatedUser,
  auditor: AuthenticatedUser,
  temporaryPassword: string | null = null
) {
  const rows = await db.queryAll(
    `SELECT a.id, a.name, a.client_name, a.financial_year, a.status, aa.access_level
     FROM audits a
     JOIN audit_access aa ON aa.audit_id = a.id
     WHERE aa.user_id = ? AND a.owner_id = ?
     ORDER BY a.created_at DESC`,
    [client.user_id, auditor.user_id]
  );
  const assigned = rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    client_name: String(r.client_name),
    financial_year: String(r.financial_year),
    status: String(r.status),
    access_level: String(r.access_level),
  }));
  return {
    user_id: client.user_id,
    email: client.email,
    full_name: client.full_name,
    role: "CLIENT" as const,
    organization_name: client.organization_name,
    created_by_auditor_id: client.created_by_auditor_id,
    is_active: client.is_active,
    created_at: client.created_at,
    assigned_audit_count: assigned.length,
    assigned_audits: assigned,
    temporary_password: temporaryPassword,
  };
}

async function validateOwnedAudits(auditIds: string[], auditor: AuthenticatedUser): Promise<AuditRecord[]> {
  const uniqueIds = Array.from(new Set(auditIds.filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = await db.queryAll(`SELECT * FROM audits WHERE id IN (${placeholders})`, uniqueIds);
  const map = new Map<string, AuditRecord>();
  for (const r of rows) {
    const aud = mapAuditRow(r);
    map.set(aud.id, aud);
  }
  const out: AuditRecord[] = [];
  for (const aid of uniqueIds) {
    const aud = map.get(aid);
    if (!aud) {
      throw new HttpError(404, `Audit engagement '${aid}' not found.`);
    }
    if (aud.owner_id !== auditor.user_id) {
      throw new HttpError(
        403,
        `Cannot assign engagement '${aud.name}': you do not own this engagement.`
      );
    }
    out.push(aud);
  }
  return out;
}

clientRouter.get(
  "",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const auditor = req.user!;
    const rows = await db.queryAll(
      "SELECT * FROM users WHERE role = 'CLIENT' AND created_by_auditor_id = ? ORDER BY created_at DESC",
      [auditor.user_id]
    );
    const items = await Promise.all(rows.map((r) => serializeClient(mapUserRow(r), auditor)));
    res.json(items);
  })
);

clientRouter.post(
  "",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = ClientCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid client payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const emailNorm = payload.email.trim().toLowerCase();
    if (!emailNorm.includes("@")) {
      throw new HttpError(400, "Please enter a valid client email address.");
    }

    const existing = await db.queryOne("SELECT user_id FROM users WHERE email = ?", [emailNorm]);
    if (existing) {
      throw new HttpError(409, "An account with this email already exists.");
    }

    let plainPassword = (payload.password || "").trim();
    if (plainPassword && plainPassword.length < 6) {
      throw new HttpError(400, "Client password must be at least 6 characters.");
    }
    if (!plainPassword) {
      plainPassword = generateTempPassword();
    }

    const ownedAudits = await validateOwnedAudits(payload.audit_ids, auditor);
    const clientId = crypto.randomUUID();
    const now = new Date().toISOString();

    await db.execute(
      `INSERT INTO users (user_id, email, full_name, password_hash, role, organization_name, created_by_auditor_id, is_active, is_2fa_enabled, created_at)
       VALUES (?, ?, ?, ?, 'CLIENT', ?, ?, ?, ?, ?)`,
      [
        clientId,
        emailNorm,
        payload.full_name.trim(),
        hashPassword(plainPassword),
        payload.organization_name.trim(),
        auditor.user_id,
        true,
        false,
        now,
      ]
    );

    for (const aud of ownedAudits) {
      await db.execute(
        `INSERT INTO audit_access (audit_id, user_id, access_level, created_at)
         VALUES (?, ?, 'CONTRIBUTOR', ?)`,
        [aud.id, clientId, now]
      );
    }

    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'CREATE_CLIENT', ?, ?, ?)`,
      [
        ownedAudits[0]?.id ?? null,
        auditor.email,
        JSON.stringify({
          actor_id: auditor.user_id,
          client_user_id: clientId,
          client_email: emailNorm,
          organization_name: payload.organization_name.trim(),
          assigned_audit_ids: ownedAudits.map((a) => a.id),
        }),
        now,
      ]
    );

    const row = await db.queryOne("SELECT * FROM users WHERE user_id = ?", [clientId]);
    res.json(await serializeClient(mapUserRow(row!), auditor, plainPassword));
  })
);

clientRouter.post(
  "/:clientId/assign-audits",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = ClientAssignAuditsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid assignment payload.");
    }
    const payload = parsed.data;
    const auditor = req.user!;
    const client = await getOwnedClient(String(req.params.clientId), auditor);
    const targetAudits = await validateOwnedAudits(payload.audit_ids, auditor);
    const targetIds = new Set(targetAudits.map((a) => a.id));

    const ownedRows = await db.queryAll<{ id: string }>(
      "SELECT id FROM audits WHERE owner_id = ?",
      [auditor.user_id]
    );
    const ownedIds = ownedRows.map((r) => r.id);
    const existingSet = new Set<string>();
    if (ownedIds.length > 0) {
      const ph = ownedIds.map(() => "?").join(", ");
      const existingAcc = await db.queryAll<{ audit_id: string }>(
        `SELECT audit_id FROM audit_access WHERE user_id = ? AND audit_id IN (${ph})`,
        [client.user_id, ...ownedIds]
      );
      for (const r of existingAcc) existingSet.add(r.audit_id);
    }

    const now = new Date().toISOString();
    if (payload.mode === "set") {
      for (const aid of existingSet) {
        if (!targetIds.has(aid)) {
          await db.execute("DELETE FROM audit_access WHERE audit_id = ? AND user_id = ?", [
            aid,
            client.user_id,
          ]);
        }
      }
      for (const aid of targetIds) {
        if (!existingSet.has(aid)) {
          await db.execute(
            "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, 'CONTRIBUTOR', ?)",
            [aid, client.user_id, now]
          );
        }
      }
    } else if (payload.mode === "add") {
      for (const aid of targetIds) {
        if (!existingSet.has(aid)) {
          await db.execute(
            "INSERT INTO audit_access (audit_id, user_id, access_level, created_at) VALUES (?, ?, 'CONTRIBUTOR', ?)",
            [aid, client.user_id, now]
          );
        }
      }
    } else if (payload.mode === "revoke") {
      for (const aid of targetIds) {
        if (existingSet.has(aid)) {
          await db.execute("DELETE FROM audit_access WHERE audit_id = ? AND user_id = ?", [
            aid,
            client.user_id,
          ]);
        }
      }
    }

    const firstTarget = targetIds.values().next().value ?? null;
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (?, 'CLIENT_ACCESS_UPDATED', ?, ?, ?)`,
      [
        firstTarget,
        auditor.email,
        JSON.stringify({
          actor_id: auditor.user_id,
          client_user_id: client.user_id,
          client_email: client.email,
          mode: payload.mode,
          audit_ids: Array.from(targetIds),
        }),
        now,
      ]
    );

    res.json(await serializeClient(client, auditor));
  })
);

clientRouter.post(
  "/:clientId/reset-password",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = ClientResetPasswordRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid payload.");
    }
    const auditor = req.user!;
    const client = await getOwnedClient(String(req.params.clientId), auditor);
    let newPw = (parsed.data.new_password || "").trim();
    if (newPw && newPw.length < 6) {
      throw new HttpError(400, "New password must be at least 6 characters.");
    }
    if (!newPw) {
      newPw = generateTempPassword();
    }

    await db.execute("UPDATE users SET password_hash = ? WHERE user_id = ?", [
      hashPassword(newPw),
      client.user_id,
    ]);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (NULL, 'CLIENT_PASSWORD_RESET', ?, ?, ?)`,
      [
        auditor.email,
        JSON.stringify({
          actor_id: auditor.user_id,
          client_user_id: client.user_id,
          client_email: client.email,
        }),
        new Date().toISOString(),
      ]
    );

    res.json({
      user_id: client.user_id,
      email: client.email,
      temporary_password: newPw,
    });
  })
);

clientRouter.patch(
  "/:clientId/status",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const parsed = ClientStatusUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid status payload.");
    }
    const auditor = req.user!;
    const client = await getOwnedClient(String(req.params.clientId), auditor);
    const active = Boolean(parsed.data.is_active);
    await db.execute("UPDATE users SET is_active = ? WHERE user_id = ?", [
      active,
      client.user_id,
    ]);
    await db.execute(
      `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
       VALUES (NULL, 'CLIENT_STATUS_CHANGED', ?, ?, ?)`,
      [
        auditor.email,
        JSON.stringify({
          actor_id: auditor.user_id,
          client_user_id: client.user_id,
          client_email: client.email,
          is_active: active,
        }),
        new Date().toISOString(),
      ]
    );
    const updated = { ...client, is_active: active };
    res.json(await serializeClient(updated, auditor));
  })
);
