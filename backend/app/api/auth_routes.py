from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formataddr
import hashlib
import io
import logging
import secrets
import smtplib
from typing import Any

from fastapi import APIRouter, Cookie, Depends, HTTPException, Response, status
from fastapi.security import HTTPAuthorizationCredentials
import pyotp
import qrcode
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import settings
from app.core.rbac import (
    AUTH_COOKIE_NAME,
    bearer_scheme,
    decode_access_token,
    get_current_user,
    require_auditor,
)
from app.models.db import Audit, AuditAccess, PasswordResetToken, User, get_db
from app.models.schemas import (
    AuthTokenResponse,
    ForgotPasswordRequest,
    ForgotPasswordResponse,
    LoginRequest,
    RegisterRequest,
    ResetPasswordRequest,
    ResetPasswordResponse,
    TwoFaDisableRequest,
    TwoFaSetupResponse,
    TwoFaStatusResponse,
    TwoFaVerifyRequest,
    UserProfileResponse,
)
from app.services.auth import (
    create_access_token,
    hash_password,
    log_auth_event,
    verify_password,
)


auth_router = APIRouter(prefix="/api/v1/auth", tags=["Authentication"])


@auth_router.post("/register", response_model=AuthTokenResponse)
def register_account(
    payload: RegisterRequest,
    response: Response,
    db: Session = Depends(get_db),
) -> AuthTokenResponse:
    if payload.role != "AUDITOR":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Client accounts must be created by your Auditor.",
        )

    email_norm = payload.email.strip().lower()
    if "@" not in email_norm:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")

    existing = db.execute(select(User).where(User.email == email_norm)).scalar_one_or_none()
    if existing:
        raise HTTPException(status_code=409, detail="An account with this email already exists.")

    user = User(
        email=email_norm,
        full_name=payload.full_name.strip(),
        password_hash=hash_password(payload.password),
        role="AUDITOR",
        organization_name=payload.organization_name.strip(),
        created_by_auditor_id=None,
        is_active=True,
    )
    db.add(user)
    db.flush()

    log_auth_event(
        db,
        action="AUTH_REGISTER",
        actor_email=user.email,
        details={"user_id": user.user_id, "role": user.role, "organization_name": user.organization_name},
    )
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="An account with this email already exists.") from exc
    db.refresh(user)

    token, expires_in = create_access_token(user)
    response.set_cookie(
        key=AUTH_COOKIE_NAME,
        value=token,
        max_age=expires_in,
        httponly=True,
        secure=settings.is_https_cookie,
        samesite="none" if settings.is_https_cookie else "lax",
        path="/",
    )
    return AuthTokenResponse(
        access_token=token,
        token_type="bearer",
        expires_in=expires_in,
        user=UserProfileResponse.model_validate(user),
    )


@auth_router.post("/login", response_model=AuthTokenResponse)
def login_account(
    payload: LoginRequest,
    response: Response,
    db: Session = Depends(get_db),
) -> AuthTokenResponse:
    email_norm = payload.email.strip().lower()
    user = db.execute(select(User).where(User.email == email_norm)).scalar_one_or_none()
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password.",
        )

    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This account has been deactivated. Please contact your Auditor.",
        )

    if user.role != payload.portal_role:
        expected_portal = "Auditor Portal" if user.role == "AUDITOR" else "Client Portal"
        attempted_portal = "Auditor Portal" if payload.portal_role == "AUDITOR" else "Client Portal"
        log_auth_event(
            db,
            action="AUTH_LOGIN_ROLE_MISMATCH",
            actor_email=user.email,
            details={
                "user_id": user.user_id,
                "stored_role": user.role,
                "portal_role": payload.portal_role,
            },
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                f"Access denied for {attempted_portal}: '{user.email}' is registered with role "
                f"{user.role}. Please switch to the {expected_portal} to sign in."
            ),
        )

    if user.is_2fa_enabled:
        code = (payload.totp_code or "").strip().replace(" ", "")
        if not code:
            return AuthTokenResponse(requires_2fa=True)
        if not user.totp_secret or not pyotp.TOTP(user.totp_secret).verify(code, valid_window=1):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid 2FA verification code.",
            )

    token, expires_in = create_access_token(user)
    response.set_cookie(
        key=AUTH_COOKIE_NAME,
        value=token,
        max_age=expires_in,
        httponly=True,
        secure=settings.is_https_cookie,
        samesite="none" if settings.is_https_cookie else "lax",
        path="/",
    )
    log_auth_event(
        db,
        action="AUTH_LOGIN",
        actor_email=user.email,
        details={
            "user_id": user.user_id,
            "role": user.role,
            "portal_role": payload.portal_role,
            "organization_name": user.organization_name,
        },
    )
    db.commit()
    return AuthTokenResponse(
        access_token=token,
        token_type="bearer",
        expires_in=expires_in,
        user=UserProfileResponse.model_validate(user),
    )


@auth_router.get("/me", response_model=UserProfileResponse)
def get_me(current_user: User = Depends(get_current_user)) -> User:
    return current_user


@auth_router.post("/logout")
def logout_account(
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    cookie_token: str | None = Cookie(default=None, alias=AUTH_COOKIE_NAME),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    token = credentials.credentials if credentials and credentials.credentials else cookie_token
    if token:
        try:
            claims = decode_access_token(token)
            actor_email = str(claims.get("email") or "unknown")
            log_auth_event(
                db,
                action="AUTH_LOGOUT",
                actor_email=actor_email,
                details={"user_id": claims.get("sub"), "role": claims.get("role")},
            )
            db.commit()
        except HTTPException:
            pass

    response.delete_cookie(
        key=AUTH_COOKIE_NAME,
        path="/",
        secure=settings.is_https_cookie,
        samesite="none" if settings.is_https_cookie else "lax",
    )
    return {"logged_out": True}


@auth_router.get("/users", response_model=list[UserProfileResponse])
def list_users(
    role: str | None = None,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[User]:
    stmt = select(User).order_by(User.created_at.desc())
    if role == "CLIENT":
        stmt = stmt.where(User.role == "CLIENT", User.created_by_auditor_id == auditor.user_id)
    elif role == "AUDITOR":
        stmt = stmt.where(User.role == "AUDITOR", User.user_id == auditor.user_id)
    else:
        stmt = stmt.where(
            (User.user_id == auditor.user_id)
            | ((User.role == "CLIENT") & (User.created_by_auditor_id == auditor.user_id))
        )
    return list(db.execute(stmt).scalars().all())


def _hash_reset_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.strip().encode("utf-8")).hexdigest()


def _deliver_reset_email(to_email: str, reset_url: str, portal_role: str) -> None:
    portal_label = "Auditor Portal" if portal_role == "AUDITOR" else "Client Portal"
    smtp_host = (settings.smtp_host or "").strip()
    if smtp_host:
        smtp_user = (settings.smtp_username or settings.smtp_user or "").strip() or None
        from_addr = (settings.smtp_from_email or settings.smtp_from or smtp_user or "noreply@ledgerpulse.local").strip()
        from_name = (settings.smtp_from_name or "LedgerPulse Security").strip()
        port = int(settings.smtp_port or 587)

        msg = EmailMessage()
        msg["Subject"] = f"LedgerPulse ({portal_label}) — Password Reset Request"
        msg["From"] = formataddr((from_name, from_addr))
        msg["To"] = to_email
        msg.set_content(
            f"You requested a password reset for your LedgerPulse {portal_label} account.\n\n"
            f"Open this link within 15 minutes to choose a new password:\n{reset_url}\n\n"
            f"If you did not request this reset, you can safely ignore this email."
        )
        msg.add_alternative(
            f"""
            <html>
              <body style="font-family:Segoe UI,Arial,sans-serif;color:#0f172a;line-height:1.5;">
                <h2 style="margin-bottom:8px;">LedgerPulse Password Reset ({portal_label})</h2>
                <p>You requested a password reset for your LedgerPulse <strong>{portal_label}</strong> account.</p>
                <p style="margin:20px 0;">
                  <a href="{reset_url}" style="background:#0f172a;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;">
                    Reset Password
                  </a>
                </p>
                <p style="font-size:12px;color:#475569;">This link expires in 15 minutes and can only be used once.</p>
                <p style="font-size:12px;color:#64748b;">Or paste into your browser: {reset_url}</p>
              </body>
            </html>
            """,
            subtype="html",
        )

        if port == 465 and not settings.smtp_use_tls:
            with smtplib.SMTP_SSL(smtp_host, port, timeout=15) as server:
                if smtp_user and settings.smtp_password:
                    server.login(smtp_user, settings.smtp_password)
                server.send_message(msg)
        else:
            with smtplib.SMTP(smtp_host, port, timeout=15) as server:
                server.ehlo()
                if settings.smtp_use_tls:
                    server.starttls()
                    server.ehlo()
                if smtp_user and settings.smtp_password:
                    server.login(smtp_user, settings.smtp_password)
                server.send_message(msg)
        return

    print(f"[LedgerPulse Dev Password Reset] role={portal_role} email={to_email} url={reset_url}")
    logging.getLogger("ledgerpulse").info(
        "Dev password reset generated for %s (%s): %s",
        to_email,
        portal_role,
        reset_url,
    )


@auth_router.post("/forgot-password", response_model=ForgotPasswordResponse)
def forgot_password(
    payload: ForgotPasswordRequest,
    db: Session = Depends(get_db),
) -> ForgotPasswordResponse:
    generic_msg = (
        "If an account exists for this email in the selected portal, "
        "a password reset link has been sent."
    )
    email_norm = payload.email.strip().lower()
    if "@" not in email_norm:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")

    user = db.execute(
        select(User).where(
            User.email == email_norm,
            User.role == payload.portal_role,
        )
    ).scalar_one_or_none()

    if not user or not user.is_active:
        return ForgotPasswordResponse(message=generic_msg, dev_reset_url=None)

    now = datetime.now(timezone.utc)
    # Invalidate any prior unused reset tokens for this user
    db.execute(
        update(PasswordResetToken)
        .where(
            PasswordResetToken.user_id == user.user_id,
            PasswordResetToken.used_at.is_(None),
        )
        .values(used_at=now)
    )

    raw_token = secrets.token_urlsafe(32)
    token_row = PasswordResetToken(
        user_id=user.user_id,
        token_hash=_hash_reset_token(raw_token),
        expires_at=now + timedelta(minutes=15),
        used_at=None,
    )
    db.add(token_row)

    frontend_base = (settings.frontend_url or "http://localhost:5173").rstrip("/")
    reset_url = f"{frontend_base}/reset-password?token={raw_token}&role={payload.portal_role}"
    _deliver_reset_email(user.email, reset_url, payload.portal_role)

    log_auth_event(
        db,
        action="PASSWORD_RESET_REQUESTED",
        actor_email=user.email,
        details={"user_id": user.user_id, "role": user.role, "portal_role": payload.portal_role},
    )
    db.commit()

    is_dev = (settings.env or "development").strip().lower() in {"dev", "development", "local"}
    allow_dev_link = bool(settings.expose_dev_reset_link) and is_dev and not bool((settings.smtp_host or "").strip())
    dev_url = reset_url if allow_dev_link else None
    return ForgotPasswordResponse(message=generic_msg, dev_reset_url=dev_url)


@auth_router.post("/reset-password", response_model=ResetPasswordResponse)
def reset_password(
    payload: ResetPasswordRequest,
    db: Session = Depends(get_db),
) -> ResetPasswordResponse:
    if len(payload.new_password or "") < 8:
        raise HTTPException(
            status_code=400,
            detail="New password must be at least 8 characters.",
        )

    token_hash = _hash_reset_token(payload.token)
    now = datetime.now(timezone.utc)

    row = db.execute(
        select(PasswordResetToken, User)
        .join(User, User.user_id == PasswordResetToken.user_id)
        .where(
            PasswordResetToken.token_hash == token_hash,
            PasswordResetToken.used_at.is_(None),
        )
    ).first()

    if not row:
        raise HTTPException(status_code=400, detail="Reset link is invalid or has expired.")

    token_obj, user = row
    exp = token_obj.expires_at
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=timezone.utc)
    if exp <= now or user.role != payload.portal_role or not user.is_active:
        raise HTTPException(status_code=400, detail="Reset link is invalid or has expired.")

    user.password_hash = hash_password(payload.new_password)
    token_obj.used_at = now

    log_auth_event(
        db,
        action="PASSWORD_RESET_COMPLETED",
        actor_email=user.email,
        details={"user_id": user.user_id, "role": user.role, "portal_role": payload.portal_role},
    )
    db.commit()

    return ResetPasswordResponse(
        message="Password has been reset successfully. You can now sign in.",
        portal_role=payload.portal_role,
    )


@auth_router.post("/2fa/setup", response_model=TwoFaSetupResponse)
def setup_2fa(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> TwoFaSetupResponse:
    if current_user.is_2fa_enabled:
        raise HTTPException(status_code=400, detail="Two-Factor Authentication is already enabled on this account.")
    secret = pyotp.random_base32()
    current_user.totp_secret = secret
    db.commit()

    totp = pyotp.TOTP(secret)
    uri = totp.provisioning_uri(name=current_user.email, issuer_name="LedgerPulse")
    img = qrcode.make(uri)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    return TwoFaSetupResponse(
        secret=secret,
        otpauth_uri=uri,
        qr_code_data_url=f"data:image/png;base64,{b64}",
        is_2fa_enabled=False,
    )


@auth_router.post("/2fa/verify-enable", response_model=TwoFaStatusResponse)
def verify_enable_2fa(
    payload: TwoFaVerifyRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> TwoFaStatusResponse:
    if not current_user.totp_secret:
        raise HTTPException(status_code=400, detail="Run 2FA setup first before verifying a code.")
    code = payload.totp_code.strip().replace(" ", "")
    if not pyotp.TOTP(current_user.totp_secret).verify(code, valid_window=1):
        raise HTTPException(status_code=400, detail="Invalid 6-digit verification code. Please try again.")

    current_user.is_2fa_enabled = True
    log_auth_event(
        db,
        action="AUTH_2FA_ENABLED",
        actor_email=current_user.email,
        details={"user_id": current_user.user_id, "role": current_user.role},
    )
    db.commit()
    return TwoFaStatusResponse(is_2fa_enabled=True, message="Two-Factor Authentication is now enabled.")


@auth_router.post("/2fa/disable", response_model=TwoFaStatusResponse)
def disable_2fa(
    payload: TwoFaDisableRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> TwoFaStatusResponse:
    if not current_user.is_2fa_enabled:
        raise HTTPException(status_code=400, detail="Two-Factor Authentication is not currently enabled.")

    verified = False
    if payload.password:
        if not verify_password(payload.password, current_user.password_hash):
            raise HTTPException(status_code=401, detail="Invalid account password.")
        verified = True
    if payload.totp_code:
        code = payload.totp_code.strip().replace(" ", "")
        if not current_user.totp_secret or not pyotp.TOTP(current_user.totp_secret).verify(code, valid_window=1):
            raise HTTPException(status_code=401, detail="Invalid 2FA verification code.")
        verified = True

    if not verified:
        raise HTTPException(status_code=400, detail="Provide your password or a valid 6-digit 2FA code to disable 2FA.")

    current_user.is_2fa_enabled = False
    current_user.totp_secret = None
    log_auth_event(
        db,
        action="AUTH_2FA_DISABLED",
        actor_email=current_user.email,
        details={"user_id": current_user.user_id, "role": current_user.role},
    )
    db.commit()
    return TwoFaStatusResponse(is_2fa_enabled=False, message="Two-Factor Authentication has been disabled.")
