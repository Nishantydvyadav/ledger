import nodemailer from "nodemailer";
import { settings } from "../core/config.js";

export async function deliverResetEmail(params: {
  recipientEmail: string;
  fullName: string;
  portalRole: "AUDITOR" | "CLIENT";
  resetUrl: string;
}): Promise<boolean> {
  const portalLabel = params.portalRole === "AUDITOR" ? "Auditor Portal" : "Client Portal";

  if (settings.smtpHost) {
    const smtpUser = settings.smtpUsername || settings.smtpUser;
    const fromEmail = settings.smtpFromEmail || settings.smtpFrom || smtpUser || "noreply@ledgerpulse.local";
    const fromHeader = settings.smtpFromName ? `${settings.smtpFromName} <${fromEmail}>` : fromEmail;

    const textBody = [
      `Hello ${params.fullName},`,
      "",
      `We received a request to reset your LedgerPulse ${portalLabel} password.`,
      "Click the link below within 15 minutes to set a new password:",
      params.resetUrl,
      "",
      "If you did not request this, you can safely ignore this message.",
    ].join("\n");

    const htmlBody = `<html><body style="font-family:Arial,sans-serif;color:#0f172a;line-height:1.5;">
      <div style="max-width:520px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:10px;">
        <h2 style="margin:0 0 12px;color:#0f172a;">LedgerPulse Password Reset</h2>
        <p>Hello ${params.fullName},</p>
        <p>We received a request to reset your <strong>${portalLabel}</strong> password. This link expires in <strong>15 minutes</strong>.</p>
        <p style="margin:24px 0;">
          <a href="${params.resetUrl}" style="background:#0f172a;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;">Reset Password</a>
        </p>
        <p style="font-size:12px;color:#64748b;">Or copy this link: ${params.resetUrl}</p>
        <p style="font-size:12px;color:#64748b;">If you did not request a reset, you can safely ignore this email.</p>
      </div>
    </body></html>`;

    const secure = settings.smtpPort === 465 && !settings.smtpUseTls;
    const transporter = nodemailer.createTransport({
      host: settings.smtpHost,
      port: settings.smtpPort,
      secure,
      requireTLS: settings.smtpUseTls && !secure,
      auth:
        smtpUser && settings.smtpPassword
          ? { user: smtpUser, pass: settings.smtpPassword }
          : undefined,
      connectionTimeout: 15_000,
    });

    await transporter.sendMail({
      from: fromHeader,
      to: params.recipientEmail,
      subject: `Reset your LedgerPulse ${portalLabel} password`,
      text: textBody,
      html: htmlBody,
    });
    return true;
  }

  console.info(
    `[LedgerPulse Dev Password Reset] role=${params.portalRole} email=${params.recipientEmail} url=${params.resetUrl}`
  );
  return false;
}
