import { randomUUID } from "node:crypto";
import { db } from "../db/client.js";
import { hashPassword } from "../core/password.js";

export async function logAuthEvent(params: {
  action: string;
  actorEmail: string;
  details: Record<string, any>;
  auditId?: string | null;
}): Promise<void> {
  await db.execute(
    `INSERT INTO audit_logs (audit_id, action, actor, details_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      params.auditId ?? null,
      params.action,
      params.actorEmail,
      JSON.stringify(params.details),
      new Date().toISOString(),
    ]
  );
}

export async function seedDemoAuthAccounts(): Promise<void> {
  const auditorEmail = "auditor@ledgerpulse.local";
  const clientEmail = "client@meridianglobal.local";
  const now = new Date().toISOString();

  let auditor = await db.queryOne<{ user_id: string }>(
    "SELECT user_id FROM users WHERE email = ?",
    [auditorEmail]
  );
  if (!auditor) {
    const audId = randomUUID();
    await db.execute(
      `INSERT INTO users (user_id, email, full_name, password_hash, role, organization_name, is_active, is_2fa_enabled, created_at)
       VALUES (?, ?, ?, ?, 'AUDITOR', ?, ?, ?, ?)`,
      [
        audId,
        auditorEmail,
        "Elena Vance, CPA",
        hashPassword("Auditor@123"),
        "LedgerPulse Assurance LLP",
        true,
        false,
        now,
      ]
    );
    auditor = { user_id: audId };
  }

  let clientRow = await db.queryOne<{ user_id: string; created_by_auditor_id: string | null }>(
    "SELECT user_id, created_by_auditor_id FROM users WHERE email = ?",
    [clientEmail]
  );
  let clientCreated = false;
  if (!clientRow) {
    const cliId = randomUUID();
    await db.execute(
      `INSERT INTO users (user_id, email, full_name, password_hash, role, organization_name, created_by_auditor_id, is_active, is_2fa_enabled, created_at)
       VALUES (?, ?, ?, ?, 'CLIENT', ?, ?, ?, ?, ?)`,
      [
        cliId,
        clientEmail,
        "Marcus Sterling",
        hashPassword("Client@123"),
        "Meridian Global Holdings",
        auditor.user_id,
        true,
        false,
        now,
      ]
    );
    clientRow = { user_id: cliId, created_by_auditor_id: auditor.user_id };
    clientCreated = true;
  } else if (!clientRow.created_by_auditor_id) {
    await db.execute(
      "UPDATE users SET created_by_auditor_id = ? WHERE user_id = ?",
      [auditor.user_id, clientRow.user_id]
    );
  }

  // Backfill owner_id on legacy/unowned audits
  const allAudits = await db.queryAll<{ id: string; name: string; client_name: string; owner_id: string | null }>(
    "SELECT id, name, client_name, owner_id FROM audits"
  );
  for (const aud of allAudits) {
    if (!aud.owner_id) {
      const ownerAcc = await db.queryOne<{ user_id: string }>(
        "SELECT user_id FROM audit_access WHERE audit_id = ? AND access_level = 'OWNER'",
        [aud.id]
      );
      const ownerId = ownerAcc ? ownerAcc.user_id : auditor.user_id;
      await db.execute("UPDATE audits SET owner_id = ? WHERE id = ?", [ownerId, aud.id]);
      aud.owner_id = ownerId;
    }
  }

  const existingAccess = await db.queryOne(
    "SELECT id FROM audit_access WHERE user_id = ?",
    [clientRow.user_id]
  );
  if (!existingAccess) {
    const owned = allAudits.filter((a) => a.owner_id === auditor!.user_id);
    const meridian = owned.find(
      (a) =>
        a.client_name.toLowerCase().includes("meridian") ||
        a.name.toLowerCase().includes("meridian")
    );
    const target = meridian || (clientCreated && owned.length > 0 ? owned[0] : null);
    if (target) {
      await db.execute(
        `INSERT INTO audit_access (audit_id, user_id, access_level, created_at)
         VALUES (?, ?, 'CONTRIBUTOR', ?)`,
        [target.id, clientRow.user_id, now]
      );
    }
  }
}
