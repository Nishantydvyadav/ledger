import { randomUUID } from "node:crypto";
import { db, toIsoStr, parseBoolCol } from "../db/client.js";

export interface NotificationPayload {
  notification_id: string;
  recipient_user_id: string;
  audit_id: string | null;
  type: string;
  title: string;
  message: string;
  is_read: boolean;
  created_at: string;
}

export function mapNotificationRow(row: Record<string, any>): NotificationPayload {
  return {
    notification_id: String(row.notification_id),
    recipient_user_id: String(row.recipient_user_id),
    audit_id: row.audit_id ? String(row.audit_id) : null,
    type: String(row.type || "INFO"),
    title: String(row.title),
    message: String(row.message || ""),
    is_read: parseBoolCol(row.is_read),
    created_at: toIsoStr(row.created_at) || new Date().toISOString(),
  };
}

export async function notifyUser(params: {
  recipientUserId: string | null | undefined;
  notifType: string;
  title: string;
  message: string;
  auditId?: string | null;
}): Promise<NotificationPayload | null> {
  if (!params.recipientUserId) return null;
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO notifications (notification_id, recipient_user_id, audit_id, type, title, message, is_read, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.recipientUserId,
      params.auditId ?? null,
      params.notifType,
      params.title.slice(0, 255),
      params.message,
      false,
      now,
    ]
  );
  return {
    notification_id: id,
    recipient_user_id: params.recipientUserId,
    audit_id: params.auditId ?? null,
    type: params.notifType,
    title: params.title.slice(0, 255),
    message: params.message,
    is_read: false,
    created_at: now,
  };
}

export async function notifyAssignedClients(params: {
  auditId: string;
  notifType: string;
  title: string;
  message: string;
}): Promise<number> {
  const rows = await db.queryAll<{ user_id: string }>(
    `SELECT u.user_id
     FROM audit_access aa
     JOIN users u ON aa.user_id = u.user_id
     WHERE aa.audit_id = ? AND u.role = 'CLIENT' AND u.is_active = ?`,
    [params.auditId, true]
  );
  let count = 0;
  for (const r of rows) {
    await notifyUser({
      recipientUserId: r.user_id,
      notifType: params.notifType,
      title: params.title,
      message: params.message,
      auditId: params.auditId,
    });
    count++;
  }
  return count;
}
