from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.db import Audit, AuditAccess, Notification, User


def notify_user(
    db: Session,
    recipient_user_id: str | None,
    audit_id: str | None,
    notif_type: str,
    title: str,
    message: str,
) -> None:
    if not recipient_user_id:
        return
    db.add(
        Notification(
            recipient_user_id=recipient_user_id,
            audit_id=audit_id,
            type=notif_type,
            title=title[:255],
            message=message,
            is_read=False,
        )
    )


def notify_assigned_clients(
    db: Session,
    audit: Audit,
    notif_type: str,
    title: str,
    message: str,
) -> None:
    client_ids = db.execute(
        select(User.user_id)
        .join(AuditAccess, AuditAccess.user_id == User.user_id)
        .where(
            AuditAccess.audit_id == audit.id,
            User.role == "CLIENT",
            User.is_active.is_(True),
        )
    ).scalars().all()
    for uid in set(client_ids):
        notify_user(db, uid, audit.id, notif_type, title, message)
