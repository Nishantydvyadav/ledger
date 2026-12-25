from __future__ import annotations

import secrets
import string
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.rbac import require_auditor
from app.models.db import Audit, AuditAccess, AuditLog, User, get_db
from app.models.schemas import (
    ClientAssignAuditsRequest,
    ClientAuditAssignmentSummary,
    ClientCreateRequest,
    ClientManagedResponse,
    ClientResetPasswordRequest,
    ClientResetPasswordResponse,
    ClientStatusUpdateRequest,
)
from app.services.auth import hash_password


client_router = APIRouter(prefix="/api/v1/clients", tags=["Client Management"])


def _generate_temp_password(length: int = 12) -> str:
    alphabet = string.ascii_letters + string.digits
    core = "".join(secrets.choice(alphabet) for _ in range(max(8, length - 3)))
    return f"Lp!{core}"


def _get_owned_client(db: Session, client_id: str, auditor: User) -> User:
    client = db.execute(
        select(User).where(User.user_id == client_id, User.role == "CLIENT")
    ).scalar_one_or_none()
    if not client:
        raise HTTPException(status_code=404, detail="Client account not found.")
    if client.created_by_auditor_id != auditor.user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied. This client account belongs to another Auditor.",
        )
    return client


def _serialize_client(
    db: Session,
    client: User,
    auditor: User,
    temporary_password: str | None = None,
) -> ClientManagedResponse:
    rows = db.execute(
        select(Audit, AuditAccess)
        .join(AuditAccess, AuditAccess.audit_id == Audit.id)
        .where(
            AuditAccess.user_id == client.user_id,
            Audit.owner_id == auditor.user_id,
        )
        .order_by(Audit.created_at.desc())
    ).all()
    assigned = [
        ClientAuditAssignmentSummary(
            id=aud.id,
            name=aud.name,
            client_name=aud.client_name,
            financial_year=aud.financial_year,
            status=aud.status,
            access_level=acc.access_level,
        )
        for aud, acc in rows
    ]
    return ClientManagedResponse(
        user_id=client.user_id,
        email=client.email,
        full_name=client.full_name,
        role="CLIENT",
        organization_name=client.organization_name,
        created_by_auditor_id=client.created_by_auditor_id,
        is_active=client.is_active,
        created_at=client.created_at,
        assigned_audit_count=len(assigned),
        assigned_audits=assigned,
        temporary_password=temporary_password,
    )


def _validate_owned_audits(db: Session, audit_ids: list[str], auditor: User) -> list[Audit]:
    unique_ids = list(dict.fromkeys(aid for aid in audit_ids if aid))
    if not unique_ids:
        return []
    audits = list(db.execute(select(Audit).where(Audit.id.in_(unique_ids))).scalars().all())
    found_map = {a.id: a for a in audits}
    for aid in unique_ids:
        aud = found_map.get(aid)
        if not aud:
            raise HTTPException(status_code=404, detail=f"Audit engagement '{aid}' not found.")
        if aud.owner_id != auditor.user_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Cannot assign engagement '{aud.name}': you do not own this engagement.",
            )
    return [found_map[aid] for aid in unique_ids]


@client_router.get("", response_model=list[ClientManagedResponse])
def list_clients(
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[ClientManagedResponse]:
    clients = list(
        db.execute(
            select(User)
            .where(User.role == "CLIENT", User.created_by_auditor_id == auditor.user_id)
            .order_by(User.created_at.desc())
        )
        .scalars()
        .all()
    )
    return [_serialize_client(db, c, auditor) for c in clients]


@client_router.post("", response_model=ClientManagedResponse)
def create_client(
    payload: ClientCreateRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> ClientManagedResponse:
    email_norm = payload.email.strip().lower()
    if "@" not in email_norm:
        raise HTTPException(status_code=400, detail="Please enter a valid client email address.")

    existing = db.execute(select(User).where(User.email == email_norm)).scalar_one_or_none()
    if existing:
        raise HTTPException(status_code=409, detail="An account with this email already exists.")

    plain_password = (payload.password or "").strip()
    if plain_password and len(plain_password) < 6:
        raise HTTPException(status_code=400, detail="Client password must be at least 6 characters.")
    if not plain_password:
        plain_password = _generate_temp_password()

    owned_audits = _validate_owned_audits(db, payload.audit_ids, auditor)

    client = User(
        email=email_norm,
        full_name=payload.full_name.strip(),
        password_hash=hash_password(plain_password),
        role="CLIENT",
        organization_name=payload.organization_name.strip(),
        created_by_auditor_id=auditor.user_id,
        is_active=True,
    )
    db.add(client)
    db.flush()

    for aud in owned_audits:
        db.add(
            AuditAccess(
                audit_id=aud.id,
                user_id=client.user_id,
                access_level="CONTRIBUTOR",
            )
        )

    db.add(
        AuditLog(
            audit_id=owned_audits[0].id if owned_audits else None,
            action="CREATE_CLIENT",
            actor=auditor.email,
            details_json={
                "actor_id": auditor.user_id,
                "client_user_id": client.user_id,
                "client_email": client.email,
                "organization_name": client.organization_name,
                "assigned_audit_ids": [a.id for a in owned_audits],
            },
        )
    )
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="An account with this email already exists.") from exc
    db.refresh(client)
    return _serialize_client(db, client, auditor, temporary_password=plain_password)


@client_router.post("/{client_id}/assign-audits", response_model=ClientManagedResponse)
def assign_client_audits(
    client_id: str,
    payload: ClientAssignAuditsRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> ClientManagedResponse:
    client = _get_owned_client(db, client_id, auditor)
    target_audits = _validate_owned_audits(db, payload.audit_ids, auditor)
    target_ids = {a.id for a in target_audits}

    owned_audit_ids = set(
        db.execute(select(Audit.id).where(Audit.owner_id == auditor.user_id)).scalars().all()
    )
    existing_rows = list(
        db.execute(
            select(AuditAccess).where(
                AuditAccess.user_id == client.user_id,
                AuditAccess.audit_id.in_(owned_audit_ids) if owned_audit_ids else False,
            )
        )
        .scalars()
        .all()
    )
    existing_by_audit = {row.audit_id: row for row in existing_rows}

    if payload.mode == "set":
        for aid, acc in existing_by_audit.items():
            if aid not in target_ids:
                db.delete(acc)
        for aid in target_ids:
            if aid not in existing_by_audit:
                db.add(AuditAccess(audit_id=aid, user_id=client.user_id, access_level="CONTRIBUTOR"))
    elif payload.mode == "add":
        for aid in target_ids:
            if aid not in existing_by_audit:
                db.add(AuditAccess(audit_id=aid, user_id=client.user_id, access_level="CONTRIBUTOR"))
    elif payload.mode == "revoke":
        for aid in target_ids:
            if aid in existing_by_audit:
                db.delete(existing_by_audit[aid])

    db.add(
        AuditLog(
            audit_id=next(iter(target_ids), None),
            action="CLIENT_ACCESS_UPDATED",
            actor=auditor.email,
            details_json={
                "actor_id": auditor.user_id,
                "client_user_id": client.user_id,
                "client_email": client.email,
                "mode": payload.mode,
                "audit_ids": list(target_ids),
            },
        )
    )
    db.commit()
    return _serialize_client(db, client, auditor)


@client_router.post("/{client_id}/reset-password", response_model=ClientResetPasswordResponse)
def reset_client_password(
    client_id: str,
    payload: ClientResetPasswordRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> ClientResetPasswordResponse:
    client = _get_owned_client(db, client_id, auditor)
    new_pw = (payload.new_password or "").strip()
    if new_pw and len(new_pw) < 6:
        raise HTTPException(status_code=400, detail="New password must be at least 6 characters.")
    if not new_pw:
        new_pw = _generate_temp_password()

    client.password_hash = hash_password(new_pw)
    db.add(
        AuditLog(
            audit_id=None,
            action="CLIENT_PASSWORD_RESET",
            actor=auditor.email,
            details_json={
                "actor_id": auditor.user_id,
                "client_user_id": client.user_id,
                "client_email": client.email,
            },
        )
    )
    db.commit()
    return ClientResetPasswordResponse(
        user_id=client.user_id,
        email=client.email,
        temporary_password=new_pw,
    )


@client_router.patch("/{client_id}/status", response_model=ClientManagedResponse)
def update_client_status(
    client_id: str,
    payload: ClientStatusUpdateRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> ClientManagedResponse:
    client = _get_owned_client(db, client_id, auditor)
    client.is_active = bool(payload.is_active)
    db.add(
        AuditLog(
            audit_id=None,
            action="CLIENT_STATUS_CHANGED",
            actor=auditor.email,
            details_json={
                "actor_id": auditor.user_id,
                "client_user_id": client.user_id,
                "client_email": client.email,
                "is_active": client.is_active,
            },
        )
    )
    db.commit()
    db.refresh(client)
    return _serialize_client(db, client, auditor)
