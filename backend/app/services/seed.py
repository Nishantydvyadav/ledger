from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
import uuid

from sqlalchemy import desc, func, select
from sqlalchemy.orm import Session

from app.models.db import Audit, AuditAccess, AuditLog, Dataset, TransactionFinding, User, engine
from app.models.schemas import AuditConfig, SeedDemoAuditItem
from app.services.analyzer import run_audit_analysis
from app.services.auth import seed_demo_auth_accounts
from app.services.demo_generator import DEMO_AUDIT_PRESETS, generate_preset_demo_csv_bytes
from app.services.ingestion import (
    compute_sha256,
    infer_column_mapping,
    load_dataframe_from_bytes,
    run_preflight_diagnostics,
    save_immutable_file,
)


def ingest_dataset_bytes(
    db: Session,
    audit: Audit,
    dataset_type: str,
    filename: str,
    content: bytes,
    auto_confirm: bool = False,
    actor: str = "Lead Auditor",
) -> Dataset:
    """Persist an immutable source evidence dataset and preflight metadata cleanly."""
    sha256_hex = compute_sha256(content)
    df, encoding = load_dataframe_from_bytes(filename, content)

    dataset_id = str(uuid.uuid4())
    dest_path = save_immutable_file(audit.id, dataset_id, filename, content, sha256_hex)
    inferred = infer_column_mapping(df, dataset_type=dataset_type)
    diagnostics = run_preflight_diagnostics(df, encoding, inferred, dataset_type=dataset_type)
    confirmed_map = {k: v.get("source_column") for k, v in inferred.items()}
    now = datetime.now(timezone.utc)

    ds = Dataset(
        id=dataset_id,
        audit_id=audit.id,
        dataset_type=dataset_type,
        filename=filename,
        file_path=str(dest_path),
        source_file_path=str(dest_path),
        sha256_hash=sha256_hex,
        file_size_bytes=len(content),
        row_count=int(len(df)),
        diagnostics_json=diagnostics,
        inferred_mapping_json=inferred,
        confirmed_mapping_json=confirmed_map,
        mapping_confirmed=auto_confirm,
    )
    db.add(ds)
    audit.summary_json = None
    audit.status = "uploaded"
    audit.updated_at = now
    db.add(
        AuditLog(
            audit_id=audit.id,
            action="DATASET_UPLOADED",
            actor=actor,
            details_json={
                "dataset_id": dataset_id,
                "dataset_type": dataset_type,
                "filename": filename,
                "sha256_hash": sha256_hex,
                "row_count": int(len(df)),
            },
        )
    )
    db.commit()
    db.refresh(ds)
    return ds


def seed_demo_audits_for_auditor(
    db: Session,
    auditor: User,
    count: int = 4,
    attach_demo_client: bool = False,
) -> tuple[list[SeedDemoAuditItem], int, str]:
    """Create up to 4 realistic demo audits owned by `auditor` (idempotent per client+FY)."""
    existing_rows = db.execute(
        select(Audit.client_name, Audit.financial_year).where(Audit.owner_id == auditor.user_id)
    ).all()
    existing_keys = {(str(r[0]), str(r[1])) for r in existing_rows}

    created_items: list[SeedDemoAuditItem] = []
    skipped_count = 0
    created_audits: list[Audit] = []

    for preset in DEMO_AUDIT_PRESETS[:count]:
        client_name = str(preset["client_name"])
        financial_year = str(preset["financial_year"])
        if (client_name, financial_year) in existing_keys:
            skipped_count += 1
            continue

        audit = Audit(
            id=str(uuid.uuid4()),
            name=str(preset["name"]),
            client_name=client_name,
            financial_year=financial_year,
            status="created",
            owner_id=auditor.user_id,
            config_json=AuditConfig().model_dump(),
        )
        db.add(audit)
        db.flush()
        db.add(AuditAccess(audit_id=audit.id, user_id=auditor.user_id, access_level="OWNER"))
        db.add(
            AuditLog(
                audit_id=audit.id,
                action="AUDIT_CREATED",
                actor=auditor.email,
                details_json={
                    "name": audit.name,
                    "client_name": audit.client_name,
                    "financial_year": audit.financial_year,
                    "preset": preset["key"],
                },
            )
        )
        db.commit()

        preset_key = str(preset["key"])
        demo_files = generate_preset_demo_csv_bytes(preset_key)
        ingest_dataset_bytes(
            db, audit, "transactions", f"{preset_key}_transactions.csv", demo_files["transactions.csv"], auto_confirm=True, actor=auditor.email
        )
        ingest_dataset_bytes(
            db, audit, "purchase_orders", f"{preset_key}_purchase_orders.csv", demo_files["purchase_orders.csv"], auto_confirm=True, actor=auditor.email
        )
        ingest_dataset_bytes(
            db, audit, "grns", f"{preset_key}_grns.csv", demo_files["grns.csv"], auto_confirm=True, actor=auditor.email
        )

        summary = run_audit_analysis(db, audit, actor=auditor.email)

        top_finding = db.execute(
            select(TransactionFinding)
            .where(TransactionFinding.audit_id == audit.id)
            .order_by(desc(TransactionFinding.risk_score))
            .limit(1)
        ).scalar_one_or_none()
        if top_finding is not None:
            top_finding.investigation_status = "In Review"
            top_finding.auditor_notes = f"Initial substantive triage opened for {client_name} ({preset_key})."
            db.add(
                AuditLog(
                    audit_id=audit.id,
                    transaction_finding_id=top_finding.id,
                    action="EXCEPTION_TRIAGED",
                    actor=auditor.email,
                    details_json={
                        "transaction_id": top_finding.transaction_id,
                        "status": "In Review",
                        "risk_score": top_finding.risk_score,
                    },
                )
            )
            db.commit()

        existing_keys.add((client_name, financial_year))
        created_audits.append(audit)
        created_items.append(
            SeedDemoAuditItem(
                audit_id=audit.id,
                name=audit.name,
                client_name=audit.client_name,
                financial_year=audit.financial_year,
                row_count=int(summary.get("total_audited", 0)),
                exception_count=int(summary.get("exception_count", 0)),
            )
        )

    if attach_demo_client:
        demo_client = db.execute(
            select(User).where(User.email == "client@meridianglobal.local")
        ).scalar_one_or_none()
        if demo_client is not None:
            has_access = db.execute(
                select(AuditAccess.id).where(AuditAccess.user_id == demo_client.user_id).limit(1)
            ).first()
            if has_access is None:
                candidate_audits = created_audits or list(
                    db.execute(select(Audit).where(Audit.owner_id == auditor.user_id)).scalars().all()
                )
                target = next(
                    (a for a in candidate_audits if "meridian" in a.client_name.lower() or "meridian" in a.name.lower()),
                    candidate_audits[0] if candidate_audits else None,
                )
                if target is not None:
                    db.add(
                        AuditAccess(
                            audit_id=target.id,
                            user_id=demo_client.user_id,
                            access_level="CONTRIBUTOR",
                        )
                    )
                    db.commit()

    if created_items:
        msg = (
            f"Created {len(created_items)} demo audit{'s' if len(created_items) != 1 else ''} "
            "ready to inspect or assign to clients."
        )
    else:
        msg = "All 4 preset demo audits already exist in your workspace."

    return created_items, skipped_count, msg


def seed_database(db: Session, include_demo_audits: bool = True, force_demo_audits: bool = False) -> dict[str, Any]:
    """Ensure demo accounts exist, and optionally populate initial demo engagements if database has none."""
    seed_demo_auth_accounts(db)

    created_audits: list[SeedDemoAuditItem] = []
    skipped_audits = 0

    if include_demo_audits:
        existing_audit_count = int(db.execute(select(func.count(Audit.id))).scalar_one() or 0)
        if existing_audit_count == 0 or force_demo_audits:
            auditor = db.execute(
                select(User).where(User.email == "auditor@ledgerpulse.local")
            ).scalar_one_or_none()
            if auditor is not None:
                created_audits, skipped_audits, _ = seed_demo_audits_for_auditor(
                    db, auditor, count=4, attach_demo_client=True
                )

    users_count = int(db.execute(select(func.count(User.user_id))).scalar_one() or 0)
    audits_count = int(db.execute(select(func.count(Audit.id))).scalar_one() or 0)
    findings_count = int(db.execute(select(func.count(TransactionFinding.id))).scalar_one() or 0)

    return {
        "dialect": engine.dialect.name,
        "users_count": users_count,
        "audits_count": audits_count,
        "findings_count": findings_count,
        "created_demo_audits": len(created_audits),
        "skipped_demo_audits": skipped_audits,
    }
