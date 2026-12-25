from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import bcrypt
import jwt
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.core.rbac import (
    AUTH_COOKIE_NAME,
    bearer_scheme,
    decode_access_token,
    get_current_user,
    get_jwt_secret,
    require_auditor,
    require_client_or_auditor,
    require_role,
    verify_audit_access,
    verify_dataset_access,
)
from app.models.db import Audit, AuditAccess, AuditLog, Dataset, User


def _password_bytes(plain_password: str) -> bytes:
    # Bcrypt enforces a 72-byte input limit; truncate UTF-8 cleanly to avoid ValueError on bcrypt >= 4.1
    return (plain_password or "").encode("utf-8")[:72]


def hash_password(plain_password: str) -> str:
    hashed = bcrypt.hashpw(_password_bytes(plain_password), bcrypt.gensalt(rounds=12))
    return hashed.decode("utf-8")


def verify_password(plain_password: str, password_hash: str) -> bool:
    try:
        if not password_hash:
            return False
        return bcrypt.checkpw(_password_bytes(plain_password), password_hash.encode("utf-8"))
    except Exception:
        return False


def create_access_token(user: User) -> tuple[str, int]:
    expires_seconds = int(settings.jwt_expire_minutes or 720) * 60
    now = datetime.now(timezone.utc)
    payload = {
        "sub": user.user_id,
        "email": user.email,
        "role": user.role,
        "org": user.organization_name,
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(seconds=expires_seconds)).timestamp()),
    }
    token = jwt.encode(payload, get_jwt_secret(), algorithm=settings.jwt_algorithm or "HS256")
    return token, expires_seconds


def ensure_audit_access(
    db: Session,
    audit_id: str,
    user: User,
    load_datasets: bool = False,
) -> Audit:
    return verify_audit_access(audit_id, user, db, require_owner=False, load_datasets=load_datasets)


def ensure_dataset_access(
    db: Session,
    dataset_id: str,
    user: User,
) -> Dataset:
    return verify_dataset_access(dataset_id, user, db, require_owner=False)


def log_auth_event(
    db: Session,
    action: str,
    actor_email: str,
    details: dict[str, Any],
    audit_id: str | None = None,
) -> None:
    db.add(
        AuditLog(
            audit_id=audit_id,
            action=action,
            actor=actor_email,
            details_json=details,
        )
    )


def seed_demo_auth_accounts(db: Session) -> None:
    """Create ready-to-test Auditor & Client demo accounts and ensure the demo Client has an assigned engagement."""
    auditor_email = "auditor@ledgerpulse.local"
    client_email = "client@meridianglobal.local"

    auditor = db.execute(select(User).where(User.email == auditor_email)).scalar_one_or_none()
    if not auditor:
        auditor = User(
            email=auditor_email,
            full_name="Elena Vance, CPA",
            password_hash=hash_password("Auditor@123"),
            role="AUDITOR",
            organization_name="LedgerPulse Assurance LLP",
            is_active=True,
        )
        db.add(auditor)

    client_user = db.execute(select(User).where(User.email == client_email)).scalar_one_or_none()
    client_created = False
    if not client_user:
        client_user = User(
            email=client_email,
            full_name="Marcus Sterling",
            password_hash=hash_password("Client@123"),
            role="CLIENT",
            organization_name="Meridian Global Holdings",
            created_by_auditor_id=auditor.user_id,
            is_active=True,
        )
        db.add(client_user)
        client_created = True
    elif not client_user.created_by_auditor_id:
        client_user.created_by_auditor_id = auditor.user_id

    db.flush()

    # Backfill owner_id on any legacy/unowned audits so the demo auditor owns them cleanly
    all_audits = list(db.execute(select(Audit)).scalars().all())
    for aud in all_audits:
        if not aud.owner_id:
            owner_acc = db.execute(
                select(AuditAccess).where(
                    AuditAccess.audit_id == aud.id,
                    AuditAccess.access_level == "OWNER",
                )
            ).scalars().first()
            aud.owner_id = owner_acc.user_id if owner_acc else auditor.user_id

    # Ensure demo client is linked to Meridian / demo engagement owned by demo auditor if they have 0 assignments
    existing_access = db.execute(
        select(AuditAccess).where(AuditAccess.user_id == client_user.user_id)
    ).scalars().first()

    if not existing_access:
        owned_audits = [a for a in all_audits if a.owner_id == auditor.user_id]
        meridian_audit = next(
            (a for a in owned_audits if "meridian" in a.client_name.lower() or "meridian" in a.name.lower()),
            None,
        )
        if meridian_audit:
            db.add(
                AuditAccess(
                    audit_id=meridian_audit.id,
                    user_id=client_user.user_id,
                    access_level="CONTRIBUTOR",
                )
            )
        elif client_created and owned_audits:
            db.add(
                AuditAccess(
                    audit_id=owned_audits[0].id,
                    user_id=client_user.user_id,
                    access_level="CONTRIBUTOR",
                )
            )

    db.commit()
