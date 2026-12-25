from __future__ import annotations

from typing import Any, Callable

from fastapi import Cookie, Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import jwt
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.config import settings
from app.models.db import Audit, AuditAccess, Dataset, User, get_db


bearer_scheme = HTTPBearer(auto_error=False)
AUTH_COOKIE_NAME = "ledgerpulse_access_token"
_FALLBACK_JWT_SECRET = "ledgerpulse-dev-jwt-secret-key-change-in-prod-2026"


def get_jwt_secret() -> str:
    val = (settings.jwt_secret_key or "").strip()
    return val if val else _FALLBACK_JWT_SECRET


def decode_access_token(token: str) -> dict[str, Any]:
    try:
        return jwt.decode(token, get_jwt_secret(), algorithms=[settings.jwt_algorithm or "HS256"])
    except jwt.ExpiredSignatureError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication token has expired. Please sign in again.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    except jwt.PyJWTError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication token.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    cookie_token: str | None = Cookie(default=None, alias=AUTH_COOKIE_NAME),
    db: Session = Depends(get_db),
) -> User:
    token = credentials.credentials if credentials and credentials.credentials else cookie_token
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please sign in.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    payload = decode_access_token(token)
    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Malformed authentication token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user = db.execute(select(User).where(User.user_id == user_id)).scalar_one_or_none()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account no longer exists.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is disabled. Please contact your Auditor.",
        )
    return user


def require_role(*allowed_roles: str) -> Callable[[User], User]:
    allowed = set(allowed_roles)

    def _dependency(current_user: User = Depends(get_current_user)) -> User:
        if current_user.role not in allowed:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Insufficient role permissions",
            )
        return current_user

    return _dependency


require_auditor = require_role("AUDITOR")
require_client_or_auditor = require_role("AUDITOR", "CLIENT")


def verify_audit_access(
    audit_id: str,
    current_user: User,
    db: Session,
    require_owner: bool = False,
    load_datasets: bool = False,
) -> Audit:
    stmt = select(Audit).where(Audit.id == audit_id)
    if load_datasets:
        stmt = stmt.options(selectinload(Audit.datasets))
    audit = db.execute(stmt).scalar_one_or_none()
    if not audit:
        raise HTTPException(status_code=404, detail="Audit engagement not found")

    if current_user.role == "AUDITOR":
        if audit.owner_id != current_user.user_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied. This engagement is owned by another Auditor.",
            )
        return audit

    if require_owner:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Insufficient role permissions",
        )

    access = db.execute(
        select(AuditAccess).where(
            AuditAccess.audit_id == audit_id,
            AuditAccess.user_id == current_user.user_id,
        )
    ).scalar_one_or_none()
    if not access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied. This engagement is not assigned to your client account.",
        )
    return audit


def verify_dataset_access(
    dataset_id: str,
    current_user: User,
    db: Session,
    require_owner: bool = False,
) -> Dataset:
    ds = db.execute(select(Dataset).where(Dataset.id == dataset_id)).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")
    verify_audit_access(ds.audit_id, current_user, db, require_owner=require_owner)
    return ds


def ensure_audit_unlocked(audit: Audit) -> Audit:
    if getattr(audit, "lock_status", "DRAFT") == "FINALIZED_LOCKED":
        raise HTTPException(
            status_code=status.HTTP_423_LOCKED,
            detail="Engagement is Finalized & Locked. Modifications are prohibited.",
        )
    return audit


def require_audit_unlocked(
    audit_id: str,
    db: Session = Depends(get_db),
) -> Audit:
    audit = db.execute(select(Audit).where(Audit.id == audit_id)).scalar_one_or_none()
    if not audit:
        raise HTTPException(status_code=404, detail="Audit engagement not found")
    return ensure_audit_unlocked(audit)


def require_dataset_audit_unlocked(
    dataset_id: str,
    db: Session = Depends(get_db),
) -> Dataset:
    ds = db.execute(select(Dataset).where(Dataset.id == dataset_id)).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")
    require_audit_unlocked(ds.audit_id, db)
    return ds
