import crypto from "node:crypto";
import { Router } from "express";
import { authenticator } from "otplib";
import QRCode from "qrcode";
import { settings } from "../core/config.js";
import { createAccessToken } from "../core/jwt.js";
import { hashPassword, verifyPassword } from "../core/password.js";
import {
  asyncHandler,
  AUTH_COOKIE_NAME,
  clearAuthCookie,
  getCurrentUser,
  HttpError,
  mapUserRow,
  requireAuditor,
  setAuthCookie,
  type AuthenticatedUser,
} from "../core/rbac.js";
import {
  ForgotPasswordRequestSchema,
  LoginRequestSchema,
  RegisterRequestSchema,
  ResetPasswordRequestSchema,
  TwoFaDisableRequestSchema,
  TwoFaVerifyRequestSchema,
} from "../core/schemas.js";
import { db } from "../db/client.js";
import { verifyAccessToken } from "../core/jwt.js";
import { logAuthEvent } from "../services/auth.js";
import { deliverResetEmail } from "../services/email.js";

export const authRouter = Router();

function serializeUserProfile(u: AuthenticatedUser) {
  return {
    user_id: u.user_id,
    email: u.email,
    full_name: u.full_name,
    role: u.role,
    organization_name: u.organization_name,
    created_by_auditor_id: u.created_by_auditor_id,
    is_active: u.is_active,
    is_2fa_enabled: u.is_2fa_enabled,
    created_at: u.created_at,
  };
}

function hashResetToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function verifyTotpWithWindow(secret: string, code: string): boolean {
  const prevWindow = authenticator.options.window;
  try {
    authenticator.options = { window: 1 };
    return authenticator.check(code, secret);
  } finally {
    if (prevWindow === undefined) {
      authenticator.resetOptions();
    } else {
      authenticator.options = { window: prevWindow };
    }
  }
}

authRouter.post(
  "/register",
  asyncHandler(async (req, res) => {
    const parsed = RegisterRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid registration payload.");
    }
    const payload = parsed.data;
    if (payload.role !== "AUDITOR") {
      throw new HttpError(403, "Client accounts must be created by your Auditor.");
    }
    const emailNorm = payload.email.trim().toLowerCase();
    if (!emailNorm.includes("@")) {
      throw new HttpError(400, "Please enter a valid email address.");
    }
    const existing = await db.queryOne("SELECT user_id FROM users WHERE email = ?", [emailNorm]);
    if (existing) {
      throw new HttpError(409, "An account with this email already exists.");
    }

    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = hashPassword(payload.password);

    await db.execute(
      `INSERT INTO users (user_id, email, full_name, password_hash, role, organization_name, created_by_auditor_id, is_active, is_2fa_enabled, created_at)
       VALUES (?, ?, ?, ?, 'AUDITOR', ?, NULL, ?, ?, ?)`,
      [
        userId,
        emailNorm,
        payload.full_name.trim(),
        passwordHash,
        payload.organization_name.trim(),
        true,
        false,
        now,
      ]
    );
    await logAuthEvent({
      action: "AUTH_REGISTER",
      actorEmail: emailNorm,
      details: {
        user_id: userId,
        role: "AUDITOR",
        organization_name: payload.organization_name.trim(),
      },
    });

    const userRow = await db.queryOne("SELECT * FROM users WHERE user_id = ?", [userId]);
    const user = mapUserRow(userRow!);
    const { token, expiresIn } = createAccessToken(user);
    setAuthCookie(res, token, expiresIn);

    res.json({
      access_token: token,
      token_type: "bearer",
      expires_in: expiresIn,
      user: serializeUserProfile(user),
      requires_2fa: false,
    });
  })
);

authRouter.post(
  "/login",
  asyncHandler(async (req, res) => {
    const parsed = LoginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid login payload.");
    }
    const payload = parsed.data;
    const emailNorm = payload.email.trim().toLowerCase();
    const userRow = await db.queryOne("SELECT * FROM users WHERE email = ?", [emailNorm]);
    if (!userRow || !verifyPassword(payload.password, String(userRow.password_hash || ""))) {
      throw new HttpError(401, "Invalid email or password.");
    }
    const user = mapUserRow(userRow);

    if (!user.is_active) {
      throw new HttpError(403, "This account has been deactivated. Please contact your Auditor.");
    }

    if (user.role !== payload.portal_role) {
      const expectedPortal = user.role === "AUDITOR" ? "Auditor Portal" : "Client Portal";
      const attemptedPortal = payload.portal_role === "AUDITOR" ? "Auditor Portal" : "Client Portal";
      await logAuthEvent({
        action: "AUTH_LOGIN_ROLE_MISMATCH",
        actorEmail: user.email,
        details: {
          user_id: user.user_id,
          stored_role: user.role,
          portal_role: payload.portal_role,
        },
      });
      throw new HttpError(
        403,
        `Access denied for ${attemptedPortal}: '${user.email}' is registered with role ${user.role}. Please switch to the ${expectedPortal} to sign in.`
      );
    }

    if (user.is_2fa_enabled) {
      const code = (payload.totp_code || "").trim().replace(/\s+/g, "");
      if (!code) {
        res.json({
          access_token: null,
          token_type: "bearer",
          expires_in: 0,
          user: null,
          requires_2fa: true,
        });
        return;
      }
      if (!user.totp_secret || !verifyTotpWithWindow(user.totp_secret, code)) {
        throw new HttpError(401, "Invalid 2FA verification code.");
      }
    }

    const { token, expiresIn } = createAccessToken(user);
    setAuthCookie(res, token, expiresIn);
    await logAuthEvent({
      action: "AUTH_LOGIN",
      actorEmail: user.email,
      details: {
        user_id: user.user_id,
        role: user.role,
        portal_role: payload.portal_role,
        organization_name: user.organization_name,
      },
    });

    res.json({
      access_token: token,
      token_type: "bearer",
      expires_in: expiresIn,
      user: serializeUserProfile(user),
      requires_2fa: false,
    });
  })
);

authRouter.get(
  "/me",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    res.json(serializeUserProfile(req.user!));
  })
);

authRouter.post(
  "/logout",
  asyncHandler(async (req, res) => {
    let actorEmail = "anonymous";
    const authHeader = req.headers.authorization;
    const rawToken =
      authHeader && authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : typeof req.cookies?.[AUTH_COOKIE_NAME] === "string"
        ? req.cookies[AUTH_COOKIE_NAME]
        : null;
    if (rawToken) {
      try {
        const claims = verifyAccessToken(rawToken);
        if (claims?.email) actorEmail = claims.email;
      } catch {
        // ignore invalid token on logout
      }
    }
    await logAuthEvent({
      action: "AUTH_LOGOUT",
      actorEmail,
      details: { event: "logout" },
    });
    clearAuthCookie(res);
    res.json({ logged_out: true });
  })
);

authRouter.get(
  "/users",
  requireAuditor,
  asyncHandler(async (req, res) => {
    const roleFilter = typeof req.query.role === "string" ? req.query.role.toUpperCase() : null;
    const auditor = req.user!;
    let rows: Record<string, any>[];
    if (roleFilter === "AUDITOR") {
      rows = await db.queryAll("SELECT * FROM users WHERE user_id = ? ORDER BY created_at ASC", [
        auditor.user_id,
      ]);
    } else if (roleFilter === "CLIENT") {
      rows = await db.queryAll(
        "SELECT * FROM users WHERE role = 'CLIENT' AND created_by_auditor_id = ? ORDER BY created_at ASC",
        [auditor.user_id]
      );
    } else {
      rows = await db.queryAll(
        "SELECT * FROM users WHERE user_id = ? OR created_by_auditor_id = ? ORDER BY created_at ASC",
        [auditor.user_id, auditor.user_id]
      );
    }
    res.json(rows.map((r) => serializeUserProfile(mapUserRow(r))));
  })
);

authRouter.post(
  "/forgot-password",
  asyncHandler(async (req, res) => {
    const parsed = ForgotPasswordRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid request payload.");
    }
    const payload = parsed.data;
    const emailNorm = payload.email.trim().toLowerCase();
    if (!emailNorm.includes("@")) {
      throw new HttpError(400, "Please enter a valid email address.");
    }

    const genericMessage =
      "If an account exists for this email in the selected portal, a password reset link has been sent.";

    const userRow = await db.queryOne(
      "SELECT * FROM users WHERE email = ? AND role = ? AND is_active = ?",
      [emailNorm, payload.portal_role, true]
    );
    if (!userRow) {
      res.json({ message: genericMessage, dev_reset_url: null });
      return;
    }
    const user = mapUserRow(userRow);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

    await db.execute(
      "UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL",
      [nowIso, user.user_id]
    );

    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = hashResetToken(rawToken);
    await db.execute(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
       VALUES (?, ?, ?, ?, NULL, ?)`,
      [crypto.randomUUID(), user.user_id, tokenHash, expiresIso, nowIso]
    );

    const baseFrontend = (settings.frontendUrl || "http://localhost:5173").replace(/\/+$/, "");
    const resetUrl = `${baseFrontend}/reset-password?token=${encodeURIComponent(rawToken)}&role=${encodeURIComponent(
      payload.portal_role
    )}`;

    const emailSent = await deliverResetEmail({
      recipientEmail: user.email,
      fullName: user.full_name,
      portalRole: payload.portal_role,
      resetUrl,
    });

    await logAuthEvent({
      action: "PASSWORD_RESET_REQUESTED",
      actorEmail: user.email,
      details: {
        user_id: user.user_id,
        portal_role: payload.portal_role,
        delivery_channel: emailSent ? "smtp" : "dev_log",
      },
    });

    const devUrl =
      settings.exposeDevResetLink && settings.env.toLowerCase() !== "production" && !emailSent
        ? resetUrl
        : null;

    res.json({ message: genericMessage, dev_reset_url: devUrl });
  })
);

authRouter.post(
  "/reset-password",
  asyncHandler(async (req, res) => {
    const parsed = ResetPasswordRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid reset payload.");
    }
    const payload = parsed.data;
    if (payload.new_password.length < 8) {
      throw new HttpError(400, "New password must be at least 8 characters.");
    }

    const tokenHash = hashResetToken(payload.token.trim());
    const nowIso = new Date().toISOString();
    const tokenRow = await db.queryOne<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM password_reset_tokens
       WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
      [tokenHash, nowIso]
    );
    if (!tokenRow) {
      throw new HttpError(400, "Reset link is invalid or has expired.");
    }

    const userRow = await db.queryOne("SELECT * FROM users WHERE user_id = ?", [tokenRow.user_id]);
    if (!userRow) {
      throw new HttpError(400, "Reset link is invalid or has expired.");
    }
    const user = mapUserRow(userRow);
    if (!user.is_active || user.role !== payload.portal_role) {
      throw new HttpError(400, "Reset link is invalid or has expired.");
    }

    await db.execute("UPDATE users SET password_hash = ? WHERE user_id = ?", [
      hashPassword(payload.new_password),
      user.user_id,
    ]);
    await db.execute(
      "UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL",
      [nowIso, user.user_id]
    );

    await logAuthEvent({
      action: "PASSWORD_RESET_COMPLETED",
      actorEmail: user.email,
      details: { user_id: user.user_id, portal_role: payload.portal_role },
    });

    res.json({
      message: "Password has been reset successfully. You can now sign in.",
      portal_role: payload.portal_role,
    });
  })
);

authRouter.post(
  "/2fa/setup",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const currentUser = req.user!;
    if (currentUser.is_2fa_enabled) {
      throw new HttpError(400, "Two-Factor Authentication is already enabled on this account.");
    }
    const secret = authenticator.generateSecret();
    await db.execute("UPDATE users SET totp_secret = ? WHERE user_id = ?", [
      secret,
      currentUser.user_id,
    ]);
    const otpauthUri = authenticator.keyuri(currentUser.email, "LedgerPulse", secret);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, { width: 220, margin: 1 });
    res.json({
      secret,
      otpauth_uri: otpauthUri,
      qr_code_data_url: qrCodeDataUrl,
      is_2fa_enabled: false,
    });
  })
);

authRouter.post(
  "/2fa/verify-enable",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const parsed = TwoFaVerifyRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid 2FA code.");
    }
    const currentUser = req.user!;
    if (!currentUser.totp_secret) {
      throw new HttpError(400, "Run 2FA setup first before verifying a code.");
    }
    const code = parsed.data.totp_code.trim().replace(/\s+/g, "");
    if (!verifyTotpWithWindow(currentUser.totp_secret, code)) {
      throw new HttpError(400, "Invalid 6-digit verification code. Please try again.");
    }
    await db.execute("UPDATE users SET is_2fa_enabled = ? WHERE user_id = ?", [
      true,
      currentUser.user_id,
    ]);
    await logAuthEvent({
      action: "AUTH_2FA_ENABLED",
      actorEmail: currentUser.email,
      details: { user_id: currentUser.user_id, role: currentUser.role },
    });
    res.json({
      is_2fa_enabled: true,
      message: "Two-Factor Authentication is now enabled.",
    });
  })
);

authRouter.post(
  "/2fa/disable",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const parsed = TwoFaDisableRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(422, parsed.error.issues[0]?.message || "Invalid payload.");
    }
    const currentUser = req.user!;
    if (!currentUser.is_2fa_enabled) {
      throw new HttpError(400, "Two-Factor Authentication is not currently enabled.");
    }
    const userRow = await db.queryOne<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE user_id = ?",
      [currentUser.user_id]
    );
    const { password, totp_code } = parsed.data;

    let authorized = false;
    if (password) {
      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        throw new HttpError(401, "Invalid account password.");
      }
      authorized = true;
    }
    if (totp_code) {
      const code = totp_code.trim().replace(/\s+/g, "");
      if (!currentUser.totp_secret || !verifyTotpWithWindow(currentUser.totp_secret, code)) {
        throw new HttpError(401, "Invalid 2FA verification code.");
      }
      authorized = true;
    }
    if (!authorized) {
      throw new HttpError(400, "Provide your password or a valid 6-digit 2FA code to disable 2FA.");
    }

    await db.execute(
      "UPDATE users SET is_2fa_enabled = ?, totp_secret = NULL WHERE user_id = ?",
      [false, currentUser.user_id]
    );
    await logAuthEvent({
      action: "AUTH_2FA_DISABLED",
      actorEmail: currentUser.email,
      details: { user_id: currentUser.user_id, role: currentUser.role },
    });
    res.json({
      is_2fa_enabled: false,
      message: "Two-Factor Authentication has been disabled.",
    });
  })
);
