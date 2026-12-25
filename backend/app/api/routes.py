from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Query, Response, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import Float as SAFloat, Text as SAText, asc, cast, desc, delete, func, literal, or_, select
from sqlalchemy.orm import Session, selectinload

from app.models.db import (
    Audit,
    AuditAccess,
    AuditLog,
    AuditRun,
    Dataset,
    ManagementLetter,
    MaterialityConfig,
    Notification,
    PbcRequest,
    TransactionFinding,
    User,
    get_db,
)
from app.models.schemas import (
    AskLedgerRequest,
    AskLedgerResponse,
    AuditAccessAssignRequest,
    AuditAccessResponse,
    AuditConfig,
    AuditCreate,
    AuditLogResponse,
    AuditResponse,
    AuditRunResponse,
    AuditShareReportsRequest,
    AuditSimulateRequest,
    ClientInquiryCommentRequest,
    ClientSharedInquiryResponse,
    DatasetExtractRequest,
    DatasetFormulaRequest,
    DatasetJoinRequest,
    DatasetPivotRequest,
    DatasetResponse,
    DatasetSampleRequest,
    DatasetTransformRequest,
    ManagementLetterResponse,
    ManagementLetterUpdateRequest,
    MappingConfirmRequest,
    MaterialityConfigResponse,
    MaterialityUpdateRequest,
    MemoResponse,
    MlAnomaliesRequest,
    MlAnomaliesResponse,
    NotificationListResponse,
    NotificationResponse,
    PbcCreateRequest,
    PbcRequestResponse,
    PbcReviewRequest,
    PbcUpdateRequest,
    SeedDemoAuditItem,
    SeedDemosRequest,
    SeedDemosResponse,
    SignOffRequest,
    TransactionFindingResponse,
    TransactionListResponse,
    TransactionUpdateRequest,
    VendorNetworkRequest,
    VendorNetworkResponse,
    YoyCompareRequest,
    YoyCompareResponse,
)
from app.reports import (
    generate_excel_working_paper,
    generate_management_letter_pdf,
    generate_pdf_working_paper,
    generate_working_paper_bundle_zip,
)
from app.services.ai_memo import generate_evidence_memo
from app.services.analyzer import run_audit_analysis
from app.services.ask_ledger import ask_your_ledger
from app.services.management_letter import draft_management_letter
from app.services.ml_anomalies import get_saved_ml_anomalies, run_isolation_forest_anomalies
from app.services.notifications import notify_assigned_clients, notify_user
from app.services.vendor_network import analyze_vendor_network
from app.services.yoy_compare import compare_yoy_periods
from app.services.demo_generator import (
    DEMO_AUDIT_PRESETS,
    generate_demo_csv_bytes,
    generate_preset_demo_csv_bytes,
)
from app.services.governance import (
    build_history_graph,
    execute_direct_extraction,
    execute_statistical_sampling,
)
from app.services.pivot import execute_dataset_pivot, get_dataset_distinct_values
from app.services.power_query import (
    apply_calculated_formula,
    apply_transform_pipeline,
    execute_cross_sheet_join,
)
from app.services.ingestion import (
    _json_safe_value,
    compute_sha256,
    infer_column_mapping,
    load_dataframe_from_bytes,
    load_dataframe_from_path,
    run_preflight_diagnostics,
    save_immutable_file,
)
from app.core.rbac import (
    ensure_audit_unlocked,
    get_current_user,
    require_audit_unlocked,
    require_auditor,
    require_client_or_auditor,
    verify_audit_access,
    verify_dataset_access,
)
from app.services.integrity import compute_dataset_integrity
from app.services.simulator import simulate_audit_thresholds


router = APIRouter(prefix="/api/v1", tags=["LedgerPulse"])


@router.get("/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok", "service": "LedgerPulse CAATs Engine"}


def _serialize_audit_for_user(audit: Audit, user: User) -> AuditResponse:
    resp = AuditResponse.model_validate(audit)
    if user.role == "CLIENT":
        if resp.summary_json:
            resp.summary_json = {
                "total_audited": resp.summary_json.get("total_audited", 0),
                "total_amount_audited": resp.summary_json.get("total_amount_audited", 0.0),
                "last_run_at": resp.summary_json.get("last_run_at"),
            }
        # Only expose primary uploaded files (hide internal extractions/derived workbooks)
        resp.datasets = [d for d in resp.datasets if not d.parent_dataset_id]
    return resp


@router.get("/audits", response_model=list[AuditResponse])
def list_audits(
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> list[AuditResponse]:
    stmt = select(Audit).options(selectinload(Audit.datasets)).order_by(desc(Audit.created_at))
    if current_user.role == "CLIENT":
        stmt = stmt.join(AuditAccess, AuditAccess.audit_id == Audit.id).where(
            AuditAccess.user_id == current_user.user_id
        )
    else:
        stmt = stmt.where(Audit.owner_id == current_user.user_id)
    res = db.execute(stmt)
    return [_serialize_audit_for_user(a, current_user) for a in res.scalars().all()]


@router.post("/audits", response_model=AuditResponse)
def create_audit(
    payload: AuditCreate,
    current_user: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> Audit:
    audit = Audit(
        id=str(uuid.uuid4()),
        name=payload.name,
        client_name=payload.client_name,
        financial_year=payload.financial_year,
        status="created",
        owner_id=current_user.user_id,
        config_json=payload.config.model_dump(),
    )
    db.add(audit)
    db.flush()

    db.add(AuditAccess(audit_id=audit.id, user_id=current_user.user_id, access_level="OWNER"))
    c_lower = audit.client_name.strip().lower()
    if len(c_lower) >= 3:
        for client_u in db.execute(
            select(User).where(
                User.role == "CLIENT",
                User.created_by_auditor_id == current_user.user_id,
                User.is_active.is_(True),
            )
        ).scalars().all():
            org_lower = client_u.organization_name.strip().lower()
            if org_lower and (org_lower in c_lower or c_lower in org_lower):
                db.add(AuditAccess(audit_id=audit.id, user_id=client_u.user_id, access_level="CONTRIBUTOR"))

    db.add(
        AuditLog(
            audit_id=audit.id,
            action="AUDIT_CREATED",
            actor=current_user.email,
            details_json={"name": audit.name, "client_name": audit.client_name, "financial_year": audit.financial_year},
        )
    )
    db.commit()
    res = db.execute(select(Audit).options(selectinload(Audit.datasets)).where(Audit.id == audit.id))
    return res.scalar_one()


@router.post("/audits/seed-demos", response_model=SeedDemosResponse)
def seed_multiple_demo_audits(
    payload: SeedDemosRequest | None = Body(default=None),
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> SeedDemosResponse:
    """Create up to 4 realistic, scenario-diverse demo audits owned exclusively by the current Auditor."""
    requested_count = payload.count if payload is not None else 4
    existing_rows = db.execute(
        select(Audit.client_name, Audit.financial_year).where(Audit.owner_id == auditor.user_id)
    ).all()
    existing_keys = {(str(r[0]), str(r[1])) for r in existing_rows}

    created_items: list[SeedDemoAuditItem] = []
    skipped_count = 0

    for preset in DEMO_AUDIT_PRESETS[:requested_count]:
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
        _ingest_dataset_bytes(
            db, audit, "transactions", f"{preset_key}_transactions.csv", demo_files["transactions.csv"], auto_confirm=True
        )
        _ingest_dataset_bytes(
            db, audit, "purchase_orders", f"{preset_key}_purchase_orders.csv", demo_files["purchase_orders.csv"], auto_confirm=True
        )
        _ingest_dataset_bytes(
            db, audit, "grns", f"{preset_key}_grns.csv", demo_files["grns.csv"], auto_confirm=True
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

    if created_items:
        msg = (
            f"Created {len(created_items)} demo audit{'s' if len(created_items) != 1 else ''} "
            "ready to inspect or assign to clients."
        )
    else:
        msg = "All 4 preset demo audits already exist in your workspace."

    return SeedDemosResponse(created=created_items, skipped_count=skipped_count, message=msg)


@router.get("/audits/{audit_id}", response_model=AuditResponse)
def get_audit(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> AuditResponse:
    audit = verify_audit_access(audit_id, current_user, db, load_datasets=True)
    return _serialize_audit_for_user(audit, current_user)


@router.patch("/audits/{audit_id}/share-reports", response_model=AuditResponse)
def toggle_share_reports_with_client(
    audit_id: str,
    payload: AuditShareReportsRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> Audit:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True, load_datasets=True)
    audit.shared_with_client = bool(payload.shared_with_client)
    audit.updated_at = datetime.now(timezone.utc)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="REPORTS_SHARED_WITH_CLIENT" if audit.shared_with_client else "REPORTS_UNSHARED",
            actor=auditor.email,
            details_json={"shared_with_client": audit.shared_with_client},
        )
    )
    if audit.shared_with_client:
        notify_assigned_clients(
            db,
            audit,
            notif_type="REPORT_SHARED",
            title=f"Working Papers Shared: {audit.name}",
            message=f"{auditor.full_name} shared finalized PDF & Excel working papers with your portal.",
        )
    db.commit()
    db.refresh(audit)
    return audit


@router.patch("/audits/{audit_id}/config", response_model=AuditResponse)
def update_audit_config(
    audit_id: str,
    config: AuditConfig,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> Audit:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True, load_datasets=True)
    audit.config_json = config.model_dump()
    audit.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(audit)
    return audit


@router.delete("/audits/{audit_id}")
def delete_audit(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    db.delete(audit)
    db.commit()
    return {"deleted": True, "id": audit_id}


@router.get("/audits/{audit_id}/access", response_model=list[AuditAccessResponse])
def list_audit_access(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[AuditAccessResponse]:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    rows = db.execute(
        select(AuditAccess, User)
        .join(User, User.user_id == AuditAccess.user_id)
        .where(AuditAccess.audit_id == audit_id)
        .order_by(AuditAccess.created_at)
    ).all()
    return [
        AuditAccessResponse(
            id=acc.id,
            audit_id=acc.audit_id,
            user_id=u.user_id,
            email=u.email,
            full_name=u.full_name,
            role=u.role,  # type: ignore[arg-type]
            organization_name=u.organization_name,
            access_level=acc.access_level,
            created_at=acc.created_at,
        )
        for acc, u in rows
    ]


@router.post("/audits/{audit_id}/access", response_model=AuditAccessResponse)
def grant_audit_access(
    audit_id: str,
    payload: AuditAccessAssignRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> AuditAccessResponse:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    target_user: User | None = None
    if payload.user_id:
        target_user = db.execute(select(User).where(User.user_id == payload.user_id)).scalar_one_or_none()
    elif payload.email:
        target_user = db.execute(select(User).where(User.email == payload.email.strip().lower())).scalar_one_or_none()
    if not target_user:
        raise HTTPException(status_code=404, detail="User not found")
    if target_user.role == "CLIENT" and target_user.created_by_auditor_id != auditor.user_id:
        raise HTTPException(status_code=403, detail="Cannot assign a client account owned by another Auditor.")

    existing = db.execute(
        select(AuditAccess).where(AuditAccess.audit_id == audit_id, AuditAccess.user_id == target_user.user_id)
    ).scalar_one_or_none()
    if existing:
        existing.access_level = payload.access_level
        acc = existing
    else:
        acc = AuditAccess(
            audit_id=audit_id,
            user_id=target_user.user_id,
            access_level=payload.access_level,
        )
        db.add(acc)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="CLIENT_ACCESS_GRANTED",
            actor=auditor.email,
            details_json={"target_user": target_user.email, "role": target_user.role, "access_level": payload.access_level},
        )
    )
    db.commit()
    db.refresh(acc)
    return AuditAccessResponse(
        id=acc.id,
        audit_id=acc.audit_id,
        user_id=target_user.user_id,
        email=target_user.email,
        full_name=target_user.full_name,
        role=target_user.role,  # type: ignore[arg-type]
        organization_name=target_user.organization_name,
        access_level=acc.access_level,
        created_at=acc.created_at,
    )


@router.delete("/audits/{audit_id}/access/{user_id}")
def revoke_audit_access(
    audit_id: str,
    user_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    acc = db.execute(
        select(AuditAccess).where(AuditAccess.audit_id == audit_id, AuditAccess.user_id == user_id)
    ).scalar_one_or_none()
    if not acc:
        raise HTTPException(status_code=404, detail="Access entry not found")
    db.delete(acc)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="CLIENT_ACCESS_REVOKED",
            actor=auditor.email,
            details_json={"revoked_user_id": user_id},
        )
    )
    db.commit()
    return {"revoked": True, "user_id": user_id}


def _ingest_dataset_bytes(
    db: Session,
    audit: Audit,
    dataset_type: str,
    filename: str,
    content: bytes,
    auto_confirm: bool = False,
    replace_dataset_id: str | None = None,
    actor: str = "Lead Auditor",
) -> Dataset:
    sha256_hex = compute_sha256(content)
    try:
        df, encoding = load_dataframe_from_bytes(filename, content)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to parse uploaded file: {exc}") from exc

    target_ds: Dataset | None = None
    if replace_dataset_id:
        target_res = db.execute(
            select(Dataset).where(Dataset.id == replace_dataset_id, Dataset.audit_id == audit.id)
        )
        target_ds = target_res.scalar_one_or_none()
        if not target_ds:
            raise HTTPException(status_code=404, detail="Target dataset to replace was not found")

    dataset_id = target_ds.id if target_ds else str(uuid.uuid4())
    dest_path = save_immutable_file(audit.id, dataset_id, filename, content, sha256_hex)
    inferred = infer_column_mapping(df, dataset_type=dataset_type)
    diagnostics = run_preflight_diagnostics(df, encoding, inferred, dataset_type=dataset_type)
    confirmed_map = {k: v.get("source_column") for k, v in inferred.items()}
    now = datetime.now(timezone.utc)

    if target_ds:
        old_filename = target_ds.filename
        old_sha = target_ds.sha256_hash
        target_ds.dataset_type = dataset_type
        target_ds.filename = filename
        target_ds.file_path = str(dest_path)
        target_ds.source_file_path = str(dest_path)
        target_ds.transform_pipeline = []
        target_ds.sha256_hash = sha256_hex
        target_ds.file_size_bytes = len(content)
        target_ds.row_count = int(len(df))
        target_ds.diagnostics_json = diagnostics
        target_ds.inferred_mapping_json = inferred
        target_ds.confirmed_mapping_json = confirmed_map
        target_ds.mapping_confirmed = auto_confirm
        target_ds.uploaded_at = now
        ds = target_ds
        log_action = "DATASET_REPLACED"
        log_details = {
            "dataset_id": dataset_id,
            "dataset_type": dataset_type,
            "old_filename": old_filename,
            "old_sha256_hash": old_sha,
            "filename": filename,
            "sha256_hash": sha256_hex,
            "row_count": int(len(df)),
        }
    else:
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
        log_action = "DATASET_UPLOADED"
        log_details = {
            "dataset_id": dataset_id,
            "dataset_type": dataset_type,
            "filename": filename,
            "sha256_hash": sha256_hex,
            "row_count": int(len(df)),
        }

    # Invalidate stale findings/summary whenever source evidence changes
    db.execute(delete(TransactionFinding).where(TransactionFinding.audit_id == audit.id))
    audit.summary_json = None
    audit.status = "uploaded"
    audit.updated_at = now

    db.add(
        AuditLog(
            audit_id=audit.id,
            action=log_action,
            actor=actor,
            details_json=log_details,
        )
    )
    db.commit()
    db.refresh(ds)
    return ds


@router.post("/audits/{audit_id}/datasets/upload", response_model=DatasetResponse)
async def upload_dataset(
    audit_id: str,
    file: UploadFile = File(...),
    dataset_type: Literal["transactions", "purchase_orders", "grns", "vendor_master", "employee_master"] = Form("transactions"),
    replace_dataset_id: str | None = Form(None),
    current_user: User = Depends(require_client_or_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> Dataset:
    audit = verify_audit_access(audit_id, current_user, db)

    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    ds = _ingest_dataset_bytes(
        db=db,
        audit=audit,
        dataset_type=dataset_type,
        filename=file.filename or "upload.csv",
        content=content,
        auto_confirm=False,
        replace_dataset_id=replace_dataset_id,
        actor=current_user.email,
    )
    if current_user.role == "CLIENT":
        notify_user(
            db,
            audit.owner_id,
            audit.id,
            notif_type="CLIENT_UPLOAD",
            title=f"Client Uploaded {ds.filename}",
            message=f"{current_user.full_name} ({current_user.organization_name}) uploaded {ds.filename} ({ds.row_count:,} rows).",
        )
        db.commit()
    return ds


@router.delete("/audits/{audit_id}/datasets/{dataset_id}")
def delete_dataset(
    audit_id: str,
    dataset_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    res = db.execute(
        select(Dataset).where(Dataset.id == dataset_id, Dataset.audit_id == audit_id)
    )
    ds = res.scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")

    removed_info = {
        "dataset_id": ds.id,
        "dataset_type": ds.dataset_type,
        "filename": ds.filename,
        "sha256_hash": ds.sha256_hash,
    }
    db.delete(ds)
    db.flush()

    remaining_count = db.execute(
        select(func.count()).select_from(Dataset).where(Dataset.audit_id == audit_id)
    ).scalar_one()

    db.execute(delete(TransactionFinding).where(TransactionFinding.audit_id == audit_id))
    audit.summary_json = None
    audit.status = "uploaded" if int(remaining_count) > 0 else "created"
    audit.updated_at = datetime.now(timezone.utc)

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="DATASET_REMOVED",
            actor="Lead Auditor",
            details_json=removed_info,
        )
    )
    db.commit()
    return {"deleted": True, "id": dataset_id}


@router.post("/audits/{audit_id}/clear-history", response_model=AuditResponse)
def clear_workspace_history(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> Audit:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)

    db.execute(delete(TransactionFinding).where(TransactionFinding.audit_id == audit_id))
    db.execute(delete(Dataset).where(Dataset.audit_id == audit_id))
    db.execute(delete(AuditRun).where(AuditRun.audit_id == audit_id))
    db.execute(delete(AuditLog).where(AuditLog.audit_id == audit_id))

    audit.summary_json = None
    audit.status = "created"
    audit.updated_at = datetime.now(timezone.utc)
    db.add(
        AuditLog(
            audit_id=audit.id,
            action="WORKSPACE_CLEARED",
            actor="Lead Auditor",
            details_json={"audit_id": audit.id, "name": audit.name},
        )
    )
    db.commit()

    refreshed = db.execute(select(Audit).options(selectinload(Audit.datasets)).where(Audit.id == audit_id))
    return refreshed.scalar_one()


@router.get("/audits/{audit_id}/datasets/{dataset_id}/download")
def download_dataset(
    audit_id: str,
    dataset_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> FileResponse:
    verify_audit_access(audit_id, current_user, db)
    res = db.execute(
        select(Dataset).where(Dataset.id == dataset_id, Dataset.audit_id == audit_id)
    )
    ds = res.scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")
    file_path = Path(ds.file_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Source file bytes are no longer present on disk")
    return FileResponse(
        path=str(file_path),
        filename=ds.filename,
        media_type="application/octet-stream",
    )


@router.get("/audits/{audit_id}/datasets/{dataset_id}/preview")
def preview_dataset(
    audit_id: str,
    dataset_id: str,
    search: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=100),
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    verify_audit_access(audit_id, current_user, db)
    res = db.execute(
        select(Dataset).where(Dataset.id == dataset_id, Dataset.audit_id == audit_id)
    )
    ds = res.scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")
    file_path = Path(ds.file_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Source file is no longer present on disk")

    df = load_dataframe_from_path(file_path)
    columns = list(df.columns)
    all_dicts = [
        {k: _json_safe_value(v) for k, v in row.items()}
        for row in df.head(5000).to_dict(orient="records")
    ]

    if search and search.strip():
        needle = search.strip().lower()
        filtered = [
            row
            for row in all_dicts
            if any(needle in str(val).lower() for val in row.values() if val is not None)
        ]
        total_matching = len(filtered)
        start = (page - 1) * page_size
        page_rows = filtered[start : start + page_size]
    else:
        total_matching = ds.row_count
        start = (page - 1) * page_size
        if start < len(all_dicts):
            page_rows = all_dicts[start : start + page_size]
        else:
            sliced = df.iloc[start : start + page_size]
            page_rows = [
                {k: _json_safe_value(v) for k, v in row.items()}
                for row in sliced.to_dict(orient="records")
            ]

    return {
        "dataset": {
            "id": ds.id,
            "filename": ds.filename,
            "dataset_type": ds.dataset_type,
            "row_count": ds.row_count,
            "encoding": (ds.diagnostics_json or {}).get("encoding", "utf-8"),
            "sha256_hash": ds.sha256_hash,
            "uploaded_at": ds.uploaded_at.isoformat(),
            "columns": columns,
        },
        "rows": page_rows,
        "total_matching": total_matching,
        "page": page,
        "page_size": page_size,
    }


@router.get("/audits/{audit_id}/datasets/{dataset_id}/integrity")
def get_dataset_integrity(
    audit_id: str,
    dataset_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    res = db.execute(
        select(Dataset).where(Dataset.id == dataset_id, Dataset.audit_id == audit_id)
    )
    ds = res.scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")
    file_path = Path(ds.file_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Source file is no longer present on disk")
    return compute_dataset_integrity(db, ds)


@router.post("/audits/{audit_id}/datasets/{dataset_id}/confirm-mapping", response_model=DatasetResponse)
def confirm_mapping(
    audit_id: str,
    dataset_id: str,
    payload: MappingConfirmRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> Dataset:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    res = db.execute(
        select(Dataset).where(Dataset.id == dataset_id, Dataset.audit_id == audit_id)
    )
    ds = res.scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found")

    ds.confirmed_mapping_json = payload.mapping
    ds.mapping_confirmed = True

    if audit.status in {"created", "uploaded"}:
        audit.status = "mapped"
    audit.updated_at = datetime.now(timezone.utc)

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="MAPPING_CONFIRMED",
            actor="Lead Auditor",
            details_json={"dataset_id": dataset_id, "dataset_type": ds.dataset_type, "mapping": payload.mapping},
        )
    )
    db.commit()
    db.refresh(ds)
    return ds


@router.post("/audits/{audit_id}/analyze")
def analyze_audit(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    try:
        summary = run_audit_analysis(db, audit, actor=auditor.email)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"audit_id": audit.id, "status": "completed", "summary": summary}


@router.post("/audits/{audit_id}/simulate")
def simulate_audit(
    audit_id: str,
    payload: AuditSimulateRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    try:
        return simulate_audit_thresholds(db, audit, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/audits/demo", response_model=AuditResponse)
def create_and_run_demo_audit(
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> Audit:
    """Create a seeded enterprise audit with realistic CAAT & 3-way match exceptions and run it immediately."""
    audit = Audit(
        id=str(uuid.uuid4()),
        name="FY25 Procurement & AP Substantive Audit (Demo)",
        client_name="Aetherion Manufacturing Corp.",
        financial_year="FY 2025",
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
            actor="System Seed",
            details_json={"name": audit.name, "client_name": audit.client_name},
        )
    )
    db.commit()

    demo_files = generate_demo_csv_bytes(seed=42, base_rows=1200)
    _ingest_dataset_bytes(db, audit, "transactions", "transactions.csv", demo_files["transactions.csv"], auto_confirm=True)
    _ingest_dataset_bytes(db, audit, "purchase_orders", "purchase_orders.csv", demo_files["purchase_orders.csv"], auto_confirm=True)
    _ingest_dataset_bytes(db, audit, "grns", "grns.csv", demo_files["grns.csv"], auto_confirm=True)

    run_audit_analysis(db, audit, actor="System Seed")

    res = db.execute(select(Audit).options(selectinload(Audit.datasets)).where(Audit.id == audit.id))
    return res.scalar_one()


@router.post("/audits/seed-demos", response_model=SeedDemosResponse)
def seed_multiple_demo_audits(
    payload: SeedDemosRequest | None = Body(default=None),
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> SeedDemosResponse:
    """Create up to 4 realistic, scenario-diverse demo audits owned exclusively by the current Auditor."""
    requested_count = payload.count if payload is not None else 4
    existing_rows = db.execute(
        select(Audit.client_name, Audit.financial_year).where(Audit.owner_id == auditor.user_id)
    ).all()
    existing_keys = {(str(r[0]), str(r[1])) for r in existing_rows}

    created_items: list[SeedDemoAuditItem] = []
    skipped_count = 0

    for preset in DEMO_AUDIT_PRESETS[:requested_count]:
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
        _ingest_dataset_bytes(
            db, audit, "transactions", f"{preset_key}_transactions.csv", demo_files["transactions.csv"], auto_confirm=True
        )
        _ingest_dataset_bytes(
            db, audit, "purchase_orders", f"{preset_key}_purchase_orders.csv", demo_files["purchase_orders.csv"], auto_confirm=True
        )
        _ingest_dataset_bytes(
            db, audit, "grns", f"{preset_key}_grns.csv", demo_files["grns.csv"], auto_confirm=True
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

    if created_items:
        msg = (
            f"Created {len(created_items)} demo audit{'s' if len(created_items) != 1 else ''} "
            "ready to inspect or assign to clients."
        )
    else:
        msg = "All 4 preset demo audits already exist in your workspace."

    return SeedDemosResponse(created=created_items, skipped_count=skipped_count, message=msg)


@router.get("/audits/{audit_id}/transactions", response_model=TransactionListResponse)
def list_transactions(
    audit_id: str,
    severity: str | None = Query(default=None),
    rule: str | None = Query(default=None),
    status: str | None = Query(default=None),
    exceptions_only: bool = Query(default=False),
    search: str | None = Query(default=None),
    dataset_id: str | None = Query(default=None),
    field_name: str | None = Query(default=None),
    anomaly_type: Literal["negative", "zero", "blank"] | None = Query(default=None),
    column_filters: str | None = Query(default=None),
    date_from: str | None = Query(default=None),
    date_to: str | None = Query(default=None),
    sort_spec: str | None = Query(default=None),
    sort_by: Literal[
        "risk_score", "amount", "tx_date", "row_index", "transaction_id",
        "vendor_name", "invoice_no", "po_reference", "unit_price", "quantity", "investigation_status",
    ] = Query(default="risk_score"),
    sort_dir: Literal["asc", "desc"] = Query(default="desc"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=500, ge=1, le=5000),
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> TransactionListResponse:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    stmt = select(TransactionFinding).where(TransactionFinding.audit_id == audit_id)

    if dataset_id:
        stmt = stmt.where(TransactionFinding.dataset_id == dataset_id)
    if severity and severity != "All":
        stmt = stmt.where(TransactionFinding.severity == severity)
    if status and status != "All":
        stmt = stmt.where(TransactionFinding.investigation_status == status)
    if exceptions_only:
        stmt = stmt.where(func.json_array_length(TransactionFinding.triggered_rules_json) > 0)
    if rule and rule != "All":
        stmt = stmt.where(TransactionFinding.triggered_rules_json.cast(TransactionFinding.auditor_notes.type).contains(rule))
    if date_from:
        stmt = stmt.where(TransactionFinding.tx_date >= date_from.strip())
    if date_to:
        stmt = stmt.where(TransactionFinding.tx_date <= f"{date_to.strip()}T23:59:59")
    if column_filters:
        try:
            cf_map = json.loads(column_filters)
        except Exception:
            cf_map = {}
        filter_col_map = {
            "transaction_id": TransactionFinding.transaction_id,
            "tx_date": TransactionFinding.tx_date,
            "vendor_name": TransactionFinding.vendor_name,
            "invoice_no": TransactionFinding.invoice_no,
            "po_reference": TransactionFinding.po_reference,
            "grn_reference": TransactionFinding.grn_reference,
            "severity": TransactionFinding.severity,
            "investigation_status": TransactionFinding.investigation_status,
            "amount": cast(TransactionFinding.amount, SAText),
            "risk_score": cast(TransactionFinding.risk_score, SAText),
        }
        if isinstance(cf_map, dict):
            for col_key, vals in cf_map.items():
                if col_key in filter_col_map and isinstance(vals, list) and len(vals) > 0:
                    col_expr = filter_col_map[col_key]
                    include_blank = "(Blank)" in vals
                    clean_vals = [str(v) for v in vals if v != "(Blank)"]
                    conds = []
                    if clean_vals:
                        conds.append(col_expr.in_(clean_vals))
                    if include_blank:
                        conds.append(or_(col_expr.is_(None), col_expr == ""))
                    if conds:
                        stmt = stmt.where(or_(*conds))
    if field_name and anomaly_type:
        escaped_key = field_name.replace('"', '\\"')
        json_path = literal(f'$."{escaped_key}"')
        raw_val = func.json_extract(TransactionFinding.raw_record_json, json_path)
        raw_text = func.trim(cast(raw_val, SAText))
        cleaned_num_text = func.replace(func.replace(raw_text, "$", ""), ",", "")
        if anomaly_type == "blank":
            stmt = stmt.where(or_(raw_val.is_(None), raw_text == ""))
        elif anomaly_type == "negative":
            stmt = stmt.where(
                raw_val.is_not(None),
                raw_text != "",
                cast(cleaned_num_text, SAFloat) < 0,
            )
        elif anomaly_type == "zero":
            stmt = stmt.where(
                raw_val.is_not(None),
                raw_text != "",
                cast(cleaned_num_text, SAFloat) == 0,
            )
    if search:
        like = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(
                TransactionFinding.transaction_id.ilike(like),
                TransactionFinding.vendor_name.ilike(like),
                TransactionFinding.invoice_no.ilike(like),
                TransactionFinding.po_reference.ilike(like),
            )
        )

    count_stmt = select(func.count()).select_from(stmt.subquery())
    total = int(db.execute(count_stmt).scalar_one())

    sort_col_map = {
        "risk_score": TransactionFinding.risk_score,
        "amount": TransactionFinding.amount,
        "tx_date": TransactionFinding.tx_date,
        "row_index": TransactionFinding.row_index,
        "transaction_id": TransactionFinding.transaction_id,
        "vendor_name": TransactionFinding.vendor_name,
        "invoice_no": TransactionFinding.invoice_no,
        "po_reference": TransactionFinding.po_reference,
        "unit_price": TransactionFinding.unit_price,
        "quantity": TransactionFinding.quantity,
        "investigation_status": TransactionFinding.investigation_status,
    }
    order_clauses = []
    if sort_spec:
        for part in sort_spec.split(","):
            part = part.strip()
            if ":" in part:
                s_col, s_dir = part.split(":", 1)
                if s_col in sort_col_map:
                    c_expr = sort_col_map[s_col]
                    order_clauses.append(desc(c_expr) if s_dir == "desc" else asc(c_expr))
    if not order_clauses:
        col = sort_col_map[sort_by]
        order_clauses.append(desc(col) if sort_dir == "desc" else asc(col))
    order_clauses.append(asc(TransactionFinding.row_index))

    stmt = stmt.order_by(*order_clauses).offset((page - 1) * page_size).limit(page_size)
    rows = list(db.execute(stmt).scalars().all())
    return TransactionListResponse(items=rows, total=total, page=page, page_size=page_size)


@router.get("/audits/{audit_id}/transactions-distinct")
def list_transaction_distinct_values(
    audit_id: str,
    column: Literal[
        "transaction_id", "tx_date", "vendor_name", "invoice_no",
        "po_reference", "grn_reference", "severity", "investigation_status",
    ] = Query(...),
    search: str | None = Query(default=None),
    limit: int = Query(default=150, ge=1, le=500),
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[dict[str, Any]]:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    col_map = {
        "transaction_id": TransactionFinding.transaction_id,
        "tx_date": TransactionFinding.tx_date,
        "vendor_name": TransactionFinding.vendor_name,
        "invoice_no": TransactionFinding.invoice_no,
        "po_reference": TransactionFinding.po_reference,
        "grn_reference": TransactionFinding.grn_reference,
        "severity": TransactionFinding.severity,
        "investigation_status": TransactionFinding.investigation_status,
    }
    col_expr = col_map[column]
    stmt = (
        select(col_expr, func.count())
        .where(TransactionFinding.audit_id == audit_id)
        .group_by(col_expr)
        .order_by(desc(func.count()))
        .limit(limit)
    )
    if search and search.strip():
        stmt = stmt.where(col_expr.ilike(f"%{search.strip()}%"))
    rows = db.execute(stmt).all()
    return [
        {"value": str(r[0]) if r[0] not in (None, "") else "(Blank)", "count": int(r[1])}
        for r in rows
    ]


@router.get("/audits/{audit_id}/transactions/{tx_finding_id}", response_model=TransactionFindingResponse)
def get_transaction_detail(
    audit_id: str,
    tx_finding_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> TransactionFinding:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    res = db.execute(
        select(TransactionFinding).where(
            TransactionFinding.id == tx_finding_id,
            TransactionFinding.audit_id == audit_id,
        )
    )
    finding = res.scalar_one_or_none()
    if not finding:
        raise HTTPException(status_code=404, detail="Transaction finding not found")
    return finding


@router.get("/audits/{audit_id}/inquiries", response_model=list[ClientSharedInquiryResponse])
def list_shared_inquiries(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> list[ClientSharedInquiryResponse]:
    verify_audit_access(audit_id, current_user, db)
    rows = (
        db.execute(
            select(TransactionFinding)
            .where(
                TransactionFinding.audit_id == audit_id,
                or_(
                    TransactionFinding.shared_with_client.is_(True),
                    TransactionFinding.investigation_status == "Escalated",
                ),
            )
            .order_by(desc(TransactionFinding.updated_at))
        )
        .scalars()
        .all()
    )
    out: list[ClientSharedInquiryResponse] = []
    for f in rows:
        raw_thread = list(f.client_responses_json or [])
        visible_thread = (
            [entry for entry in raw_thread if not entry.get("is_internal")]
            if current_user.role == "CLIENT"
            else raw_thread
        )
        evidence_items = [
            f"{b.get('label')}: {b.get('evidence')}"
            for b in (f.score_breakdown_json or [])[:3]
            if b.get("evidence")
        ]
        out.append(
            ClientSharedInquiryResponse(
                id=f.id,
                audit_id=f.audit_id,
                transaction_id=f.transaction_id,
                tx_date=f.tx_date,
                amount=f.amount,
                vendor_name=f.vendor_name,
                invoice_no=f.invoice_no,
                po_reference=f.po_reference,
                investigation_status=f.investigation_status,
                triggered_rules=list(f.triggered_rules_json or []),
                evidence_items=evidence_items,
                client_responses=visible_thread,
                updated_at=f.updated_at,
            )
        )
    return out


@router.patch("/audits/{audit_id}/transactions/{tx_finding_id}", response_model=TransactionFindingResponse)
def update_transaction_investigation(
    audit_id: str,
    tx_finding_id: str,
    payload: TransactionUpdateRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> TransactionFinding:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    res = db.execute(
        select(TransactionFinding).where(
            TransactionFinding.id == tx_finding_id,
            TransactionFinding.audit_id == audit_id,
        )
    )
    finding = res.scalar_one_or_none()
    if not finding:
        raise HTTPException(status_code=404, detail="Transaction finding not found")

    changes: dict[str, Any] = {}
    if payload.investigation_status is not None and payload.investigation_status != finding.investigation_status:
        changes["status"] = {"from": finding.investigation_status, "to": payload.investigation_status}
        finding.investigation_status = payload.investigation_status
        if payload.investigation_status == "Escalated":
            finding.shared_with_client = True
    if payload.auditor_notes is not None and payload.auditor_notes != finding.auditor_notes:
        changes["notes_updated"] = True
        finding.auditor_notes = payload.auditor_notes

    finding.updated_at = datetime.now(timezone.utc)
    if changes:
        db.add(
            AuditLog(
                audit_id=audit_id,
                transaction_finding_id=finding.id,
                transaction_id=finding.transaction_id,
                action="INVESTIGATION_UPDATED",
                actor=auditor.email,
                details_json=changes,
            )
        )
    db.commit()
    db.refresh(finding)
    return finding


@router.post("/audits/{audit_id}/transactions/{tx_finding_id}/client-response", response_model=ClientSharedInquiryResponse)
def add_client_inquiry_response(
    audit_id: str,
    tx_finding_id: str,
    payload: ClientInquiryCommentRequest,
    current_user: User = Depends(require_client_or_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> ClientSharedInquiryResponse:
    audit = verify_audit_access(audit_id, current_user, db)
    finding = db.execute(
        select(TransactionFinding).where(
            TransactionFinding.id == tx_finding_id,
            TransactionFinding.audit_id == audit_id,
        )
    ).scalar_one_or_none()
    if not finding:
        raise HTTPException(status_code=404, detail="Transaction finding not found")

    if current_user.role == "CLIENT" and not (
        finding.shared_with_client or finding.investigation_status == "Escalated"
    ):
        raise HTTPException(
            status_code=403,
            detail="This transaction has not been shared by the Auditor for client inquiry.",
        )

    is_internal_entry = bool(payload.is_internal) if current_user.role == "AUDITOR" else False
    if current_user.role == "AUDITOR" and not is_internal_entry:
        finding.shared_with_client = True

    now = datetime.now(timezone.utc)
    existing_thread = list(finding.client_responses_json or [])
    existing_thread.append({
        "id": str(uuid.uuid4()),
        "author_name": current_user.full_name,
        "author_email": current_user.email,
        "author_role": current_user.role,
        "organization_name": current_user.organization_name,
        "message": payload.message.strip(),
        "is_internal": is_internal_entry,
        "created_at": now.isoformat(),
    })
    finding.client_responses_json = existing_thread
    finding.updated_at = now

    db.add(
        AuditLog(
            audit_id=audit_id,
            transaction_finding_id=finding.id,
            transaction_id=finding.transaction_id,
            action="CLIENT_INQUIRY_RESPONSE" if current_user.role == "CLIENT" else "AUDITOR_INQUIRY_REPLY",
            actor=current_user.email,
            details_json={
                "role": current_user.role,
                "is_internal": is_internal_entry,
                "message": payload.message.strip()[:250],
            },
        )
    )
    if current_user.role == "CLIENT":
        notify_user(
            db,
            audit.owner_id,
            audit.id,
            notif_type="CLIENT_INQUIRY_REPLY",
            title=f"Client Reply on {finding.transaction_id}",
            message=f"{current_user.full_name}: {payload.message.strip()[:140]}",
        )
    elif not is_internal_entry:
        notify_assigned_clients(
            db,
            audit,
            notif_type="AUDITOR_INQUIRY",
            title=f"New Auditor Inquiry ({finding.transaction_id})",
            message=f"{current_user.full_name}: {payload.message.strip()[:140]}",
        )
    db.commit()
    db.refresh(finding)

    visible_thread = (
        [e for e in (finding.client_responses_json or []) if not e.get("is_internal")]
        if current_user.role == "CLIENT"
        else list(finding.client_responses_json or [])
    )
    evidence_items = [
        f"{b.get('label')}: {b.get('evidence')}"
        for b in (finding.score_breakdown_json or [])[:3]
        if b.get("evidence")
    ]
    return ClientSharedInquiryResponse(
        id=finding.id,
        audit_id=finding.audit_id,
        transaction_id=finding.transaction_id,
        tx_date=finding.tx_date,
        amount=finding.amount,
        vendor_name=finding.vendor_name,
        invoice_no=finding.invoice_no,
        po_reference=finding.po_reference,
        investigation_status=finding.investigation_status,
        triggered_rules=list(finding.triggered_rules_json or []),
        evidence_items=evidence_items,
        client_responses=visible_thread,
        updated_at=finding.updated_at,
    )


@router.post("/audits/{audit_id}/transactions/{tx_finding_id}/memo", response_model=MemoResponse)
async def draft_ai_memo(
    audit_id: str,
    tx_finding_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> MemoResponse:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)

    finding_res = db.execute(
        select(TransactionFinding).where(
            TransactionFinding.id == tx_finding_id,
            TransactionFinding.audit_id == audit_id,
        )
    )
    finding = finding_res.scalar_one_or_none()
    if not finding:
        raise HTTPException(status_code=404, detail="Transaction finding not found")

    ds_res = db.execute(select(Dataset).where(Dataset.id == finding.dataset_id))
    dataset = ds_res.scalar_one_or_none()

    memo_text, model_used, evidence_payload = await generate_evidence_memo(audit, finding, dataset)
    finding.ai_memo = memo_text
    finding.ai_memo_model = model_used
    finding.updated_at = datetime.now(timezone.utc)

    db.add(
        AuditLog(
            audit_id=audit_id,
            transaction_finding_id=finding.id,
            transaction_id=finding.transaction_id,
            action="AI_MEMO_GENERATED",
            actor="Lead Auditor",
            details_json={"model": model_used},
        )
    )
    db.commit()
    return MemoResponse(
        transaction_id=finding.transaction_id,
        memo=memo_text,
        model=model_used,
        evidence_payload=evidence_payload,
    )


@router.get("/audits/{audit_id}/logs", response_model=list[AuditLogResponse])
def get_audit_logs(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> list[AuditLog]:
    verify_audit_access(audit_id, current_user, db)
    stmt = select(AuditLog).where(AuditLog.audit_id == audit_id).order_by(desc(AuditLog.created_at), desc(AuditLog.id))
    if current_user.role == "CLIENT":
        shared_milestones = {
            "ANALYSIS_EXECUTED",
            "REPORTS_SHARED_WITH_CLIENT",
            "REPORTS_UNSHARED",
            "AUDITOR_INQUIRY_REPLY",
            "CLIENT_INQUIRY_RESPONSE",
            "EXPORT_PDF",
            "EXPORT_XLSX",
        }
        stmt = stmt.where(
            or_(
                AuditLog.actor == current_user.email,
                AuditLog.action.in_(shared_milestones),
            )
        )
    res = db.execute(stmt)
    return list(res.scalars().all())


@router.get("/audits/{audit_id}/runs", response_model=list[AuditRunResponse])
def get_audit_runs(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[AuditRun]:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    res = db.execute(
        select(AuditRun).where(AuditRun.audit_id == audit_id).order_by(desc(AuditRun.executed_at))
    )
    return list(res.scalars().all())


@router.post("/datasets/{dataset_id}/extract")
def extract_dataset(
    dataset_id: str,
    payload: DatasetExtractRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    ds = verify_dataset_access(dataset_id, auditor, db, require_owner=True)
    if not payload.preview_only:
        ensure_audit_unlocked(db.execute(select(Audit).where(Audit.id == ds.audit_id)).scalar_one())
    try:
        return execute_direct_extraction(db, ds, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/sample")
def sample_dataset(
    dataset_id: str,
    payload: DatasetSampleRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    ds = verify_dataset_access(dataset_id, auditor, db, require_owner=True)
    ensure_audit_unlocked(db.execute(select(Audit).where(Audit.id == ds.audit_id)).scalar_one())
    try:
        return execute_statistical_sampling(db, ds, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/audits/{audit_id}/runs/{run_id}/sample-csv")
def download_sample_csv(
    audit_id: str,
    run_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> Response:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    import csv
    import io

    run = db.execute(
        select(AuditRun).where(AuditRun.id == run_id, AuditRun.audit_id == audit_id)
    ).scalar_one_or_none()
    if not run:
        raise HTTPException(status_code=404, detail="Audit run not found")
    sampled_rows = (run.summary_json or {}).get("sampled_rows", [])
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["row_index", "transaction_id", "date", "vendor", "amount", "stratum", "selection_count", "sampling_point"])
    for r in sampled_rows:
        writer.writerow([
            r.get("row_index"),
            r.get("transaction_id"),
            r.get("date"),
            r.get("vendor"),
            r.get("amount"),
            r.get("stratum"),
            r.get("selection_count"),
            r.get("sampling_point"),
        ])
    seed = (run.config_snapshot_json or {}).get("random_seed", "seed")
    method = (run.config_snapshot_json or {}).get("method", "sample")
    return Response(
        content=buf.getvalue().encode("utf-8"),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="LedgerPulse_{method}_sample_seed_{seed}.csv"'},
    )


@router.get("/audits/{audit_id}/history-graph")
def get_history_graph(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    audit = verify_audit_access(audit_id, current_user, db)
    graph = build_history_graph(db, audit)
    if current_user.role == "CLIENT":
        allowed_types = {"upload", "analysis", "export"}
        kept_nodes = [n for n in graph.get("nodes", []) if n.get("node_type") in allowed_types]
        kept_ids = {n.get("id") for n in kept_nodes}
        kept_edges = [
            e for e in graph.get("edges", [])
            if e.get("source") in kept_ids and e.get("target") in kept_ids
        ]
        return {"audit_id": audit.id, "nodes": kept_nodes, "edges": kept_edges}
    return graph


@router.post("/datasets/{dataset_id}/pivot")
def pivot_dataset(
    dataset_id: str,
    payload: DatasetPivotRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    ds = verify_dataset_access(dataset_id, auditor, db, require_owner=True)
    try:
        return execute_dataset_pivot(ds, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/datasets/{dataset_id}/distinct-values")
def dataset_distinct_values(
    dataset_id: str,
    field: str = Query(...),
    limit: int = Query(default=200, ge=1, le=1000),
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[dict[str, Any]]:
    ds = verify_dataset_access(dataset_id, auditor, db, require_owner=True)
    try:
        return get_dataset_distinct_values(ds, field, limit=limit)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/transform")
def transform_dataset(
    dataset_id: str,
    payload: DatasetTransformRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    ds = verify_dataset_access(dataset_id, auditor, db, require_owner=True)
    if not payload.preview_only:
        ensure_audit_unlocked(db.execute(select(Audit).where(Audit.id == ds.audit_id)).scalar_one())
    try:
        return apply_transform_pipeline(db, ds, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Transformation error: {exc}") from exc


@router.post("/datasets/{dataset_id}/formula")
def add_formula_column(
    dataset_id: str,
    payload: DatasetFormulaRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    ds = verify_dataset_access(dataset_id, auditor, db, require_owner=True)
    if not payload.preview_only:
        ensure_audit_unlocked(db.execute(select(Audit).where(Audit.id == ds.audit_id)).scalar_one())
    try:
        return apply_calculated_formula(db, ds, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Formula evaluation error: {exc}") from exc


@router.post("/audits/{audit_id}/datasets/join")
def join_datasets(
    audit_id: str,
    payload: DatasetJoinRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    if not payload.preview_only:
        ensure_audit_unlocked(audit)
    left_ds = db.execute(
        select(Dataset).where(Dataset.id == payload.left_dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    right_ds = db.execute(
        select(Dataset).where(Dataset.id == payload.right_dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    if not left_ds or not right_ds:
        raise HTTPException(status_code=404, detail="One or both source datasets were not found in this audit")
    try:
        return execute_cross_sheet_join(db, audit, left_ds, right_ds, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Join execution error: {exc}") from exc


@router.get("/audits/{audit_id}/export/pdf")
def export_pdf(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> Response:
    audit = verify_audit_access(audit_id, current_user, db, load_datasets=True)
    if current_user.role == "CLIENT" and not audit.shared_with_client:
        raise HTTPException(
            status_code=403,
            detail="Working papers have not been shared with the client by the Lead Auditor.",
        )

    findings_res = db.execute(
        select(TransactionFinding)
        .where(TransactionFinding.audit_id == audit_id)
        .order_by(desc(TransactionFinding.risk_score), desc(TransactionFinding.amount))
    )
    findings = list(findings_res.scalars().all())

    pdf_bytes = generate_pdf_working_paper(audit, list(audit.datasets), findings)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="EXPORT_PDF",
            actor=current_user.email,
            details_json={"bytes": len(pdf_bytes), "role": current_user.role},
        )
    )
    db.commit()

    filename = f"LedgerPulse_WorkingPaper_{audit.financial_year.replace(' ', '_')}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/audits/{audit_id}/export/xlsx")
def export_excel(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> Response:
    audit = verify_audit_access(audit_id, current_user, db, load_datasets=True)
    if current_user.role == "CLIENT" and not audit.shared_with_client:
        raise HTTPException(
            status_code=403,
            detail="Working papers have not been shared with the client by the Lead Auditor.",
        )

    findings_res = db.execute(
        select(TransactionFinding)
        .where(TransactionFinding.audit_id == audit_id)
        .order_by(desc(TransactionFinding.risk_score), asc(TransactionFinding.row_index))
    )
    findings = list(findings_res.scalars().all())

    logs_res = db.execute(
        select(AuditLog).where(AuditLog.audit_id == audit_id).order_by(asc(AuditLog.id))
    )
    logs = list(logs_res.scalars().all())

    integrity_reports: list[dict[str, Any]] = []
    for ds in audit.datasets:
        try:
            if Path(ds.file_path).exists():
                integrity_reports.append(compute_dataset_integrity(db, ds))
        except Exception:
            continue

    xlsx_bytes = generate_excel_working_paper(
        audit,
        list(audit.datasets),
        findings,
        logs,
        integrity_reports=integrity_reports,
    )
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="EXPORT_XLSX",
            actor=current_user.email,
            details_json={"bytes": len(xlsx_bytes), "role": current_user.role},
        )
    )
    db.commit()

    filename = f"LedgerPulse_WorkingPaper_{audit.financial_year.replace(' ', '_')}.xlsx"
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _serialize_management_letter(letter: ManagementLetter) -> ManagementLetterResponse:
    return ManagementLetterResponse(
        id=letter.id,
        audit_id=letter.audit_id,
        title=letter.title,
        executive_summary=letter.executive_summary,
        findings=letter.findings_json or [],
        edited_markdown=letter.edited_markdown,
        model_used=letter.model_used,
        created_by=letter.created_by,
        created_at=letter.created_at,
        updated_at=letter.updated_at,
    )


@router.post("/audits/{audit_id}/ask-ledger", response_model=AskLedgerResponse)
async def ask_ledger_query(
    audit_id: str,
    payload: AskLedgerRequest,
    current_user: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> AskLedgerResponse:
    verify_audit_access(audit_id, current_user, db, require_owner=True)
    ds = db.execute(
        select(Dataset).where(Dataset.id == payload.dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found for this audit.")
    try:
        result = await ask_your_ledger(ds, payload.question)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="ASK_LEDGER_QUERY",
            actor=current_user.email,
            details_json={
                "dataset_id": ds.id,
                "question": payload.question,
                "sql": result["sql"],
                "row_count": result["row_count"],
                "used_llm": result["used_llm"],
            },
        )
    )
    db.commit()
    return AskLedgerResponse(**result)


@router.post("/audits/{audit_id}/management-letter", response_model=ManagementLetterResponse)
async def generate_management_letter_endpoint(
    audit_id: str,
    current_user: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> ManagementLetterResponse:
    audit = verify_audit_access(audit_id, current_user, db, require_owner=True)
    letter = await draft_management_letter(db, audit, actor=current_user.email)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="MANAGEMENT_LETTER_DRAFTED",
            actor=current_user.email,
            details_json={
                "letter_id": letter.id,
                "findings_count": len(letter.findings_json or []),
                "model_used": letter.model_used,
            },
        )
    )
    db.commit()
    return _serialize_management_letter(letter)


@router.get("/audits/{audit_id}/management-letters", response_model=list[ManagementLetterResponse])
def list_management_letters(
    audit_id: str,
    current_user: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> list[ManagementLetterResponse]:
    verify_audit_access(audit_id, current_user, db, require_owner=True)
    letters = list(
        db.execute(
            select(ManagementLetter)
            .where(ManagementLetter.audit_id == audit_id)
            .order_by(desc(ManagementLetter.created_at))
        )
        .scalars()
        .all()
    )
    return [_serialize_management_letter(l) for l in letters]


@router.patch("/audits/{audit_id}/management-letters/{letter_id}", response_model=ManagementLetterResponse)
def update_management_letter(
    audit_id: str,
    letter_id: str,
    payload: ManagementLetterUpdateRequest,
    current_user: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> ManagementLetterResponse:
    verify_audit_access(audit_id, current_user, db, require_owner=True)
    letter = db.execute(
        select(ManagementLetter).where(ManagementLetter.id == letter_id, ManagementLetter.audit_id == audit_id)
    ).scalar_one_or_none()
    if not letter:
        raise HTTPException(status_code=404, detail="Management letter not found.")

    if payload.title is not None:
        letter.title = payload.title.strip()
    if payload.executive_summary is not None:
        letter.executive_summary = payload.executive_summary
    if payload.findings is not None:
        letter.findings_json = [f.model_dump() for f in payload.findings]
    if payload.edited_markdown is not None:
        letter.edited_markdown = payload.edited_markdown
    letter.updated_at = datetime.now(timezone.utc)

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="MANAGEMENT_LETTER_UPDATED",
            actor=current_user.email,
            details_json={"letter_id": letter.id},
        )
    )
    db.commit()
    db.refresh(letter)
    return _serialize_management_letter(letter)


@router.get("/audits/{audit_id}/management-letters/{letter_id}/pdf")
def export_management_letter_pdf(
    audit_id: str,
    letter_id: str,
    current_user: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> Response:
    audit = verify_audit_access(audit_id, current_user, db, require_owner=True)
    letter = db.execute(
        select(ManagementLetter).where(ManagementLetter.id == letter_id, ManagementLetter.audit_id == audit_id)
    ).scalar_one_or_none()
    if not letter:
        raise HTTPException(status_code=404, detail="Management letter not found.")

    pdf_bytes = generate_management_letter_pdf(audit, letter)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="EXPORT_MANAGEMENT_LETTER_PDF",
            actor=current_user.email,
            details_json={"letter_id": letter.id, "bytes": len(pdf_bytes)},
        )
    )
    db.commit()

    filename = f"LedgerPulse_ManagementLetter_{audit.financial_year.replace(' ', '_')}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/audits/{audit_id}/ml-anomalies", response_model=MlAnomaliesResponse)
def run_ml_anomalies_endpoint(
    audit_id: str,
    payload: MlAnomaliesRequest,
    current_user: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> MlAnomaliesResponse:
    audit = verify_audit_access(audit_id, current_user, db, require_owner=True)
    ds = db.execute(
        select(Dataset).where(Dataset.id == payload.dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found for this audit.")
    try:
        res = run_isolation_forest_anomalies(db, audit, ds, contamination=payload.contamination)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="ML_ISOLATION_FOREST_RUN",
            actor=current_user.email,
            details_json={
                "dataset_id": ds.id,
                "contamination": payload.contamination,
                "flagged_count": res["stats"]["flagged_count"],
                "novel_ml_only_count": res["stats"]["novel_ml_only_count"],
            },
        )
    )
    db.commit()
    return MlAnomaliesResponse(**res)


@router.get("/audits/{audit_id}/ml-anomalies", response_model=MlAnomaliesResponse | None)
def get_ml_anomalies_endpoint(
    audit_id: str,
    dataset_id: str = Query(...),
    current_user: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> MlAnomaliesResponse | None:
    verify_audit_access(audit_id, current_user, db, require_owner=True)
    ds = db.execute(
        select(Dataset).where(Dataset.id == dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="Dataset not found for this audit.")
    saved = get_saved_ml_anomalies(db, audit_id, ds)
    return MlAnomaliesResponse(**saved) if saved else None


# ==============================================================================
# Governance Module 1: Partner Sign-Off & Review Hierarchy (Maker-Checker + Lock)
# ==============================================================================


@router.post("/audits/{audit_id}/sign-off", response_model=AuditResponse)
def sign_off_audit(
    audit_id: str,
    payload: SignOffRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> Audit:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True, load_datasets=True)
    now = datetime.now(timezone.utc)
    actor_label = f"{auditor.full_name} ({auditor.email})"

    if payload.stage == "Prepared":
        if audit.prepared_at is not None:
            raise HTTPException(status_code=400, detail="Engagement has already been marked Prepared.")
        audit.prepared_by = actor_label
        audit.prepared_at = now
        audit.lock_status = "IN_REVIEW"
    elif payload.stage == "Reviewed":
        if audit.prepared_at is None:
            raise HTTPException(status_code=400, detail="Engagement must be marked Prepared before Review.")
        if audit.reviewed_at is not None:
            raise HTTPException(status_code=400, detail="Engagement has already been marked Reviewed.")
        audit.reviewed_by = actor_label
        audit.reviewed_at = now
        audit.lock_status = "IN_REVIEW"
    elif payload.stage == "Partner Approved & Locked":
        if audit.prepared_at is None or audit.reviewed_at is None:
            raise HTTPException(
                status_code=400,
                detail="Engagement must complete both Prepared and Reviewed sign-offs before Partner Approval & Lock.",
            )
        audit.partner_approved_by = actor_label
        audit.partner_approved_at = now
        audit.lock_status = "FINALIZED_LOCKED"

    audit.updated_at = now
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="AUDIT_LOCKED" if audit.lock_status == "FINALIZED_LOCKED" else "AUDIT_SIGN_OFF",
            actor=auditor.email,
            details_json={
                "stage": payload.stage,
                "lock_status": audit.lock_status,
                "note": payload.note or "",
            },
        )
    )
    db.commit()
    db.refresh(audit)
    return audit


# ==============================================================================
# Governance Module 2: PBC (Provided By Client) Document Request Tracker
# ==============================================================================


@router.get("/audits/{audit_id}/pbc", response_model=list[PbcRequestResponse])
def list_pbc_requests(
    audit_id: str,
    current_user: User = Depends(require_client_or_auditor),
    db: Session = Depends(get_db),
) -> list[PbcRequest]:
    verify_audit_access(audit_id, current_user, db)
    rows = db.execute(
        select(PbcRequest)
        .where(PbcRequest.audit_id == audit_id)
        .order_by(asc(PbcRequest.due_date), asc(PbcRequest.created_at))
    ).scalars().all()
    return list(rows)


@router.post("/audits/{audit_id}/pbc", response_model=PbcRequestResponse)
def create_pbc_request(
    audit_id: str,
    payload: PbcCreateRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> PbcRequest:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    item = PbcRequest(
        audit_id=audit_id,
        title=payload.title.strip(),
        category=payload.category,
        description=payload.description.strip(),
        due_date=payload.due_date,
        status="PENDING",
        created_by=auditor.email,
    )
    db.add(item)
    db.flush()
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="PBC_CREATED",
            actor=auditor.email,
            details_json={"pbc_id": item.pbc_id, "title": item.title, "category": item.category},
        )
    )
    notify_assigned_clients(
        db,
        audit,
        notif_type="PBC_CREATED",
        title=f"New PBC Request: {item.title}",
        message=(
            f"{auditor.full_name} requested '{item.title}'"
            + (f" (Due {item.due_date})" if item.due_date else "")
        ),
    )
    db.commit()
    db.refresh(item)
    return item


@router.patch("/audits/{audit_id}/pbc/{pbc_id}", response_model=PbcRequestResponse)
def update_pbc_request(
    audit_id: str,
    pbc_id: str,
    payload: PbcUpdateRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> PbcRequest:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    item = db.execute(
        select(PbcRequest).where(PbcRequest.pbc_id == pbc_id, PbcRequest.audit_id == audit_id)
    ).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="PBC request not found")

    if payload.title is not None:
        item.title = payload.title.strip()
    if payload.category is not None:
        item.category = payload.category
    if payload.description is not None:
        item.description = payload.description.strip()
    if payload.due_date is not None:
        item.due_date = payload.due_date
    item.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(item)
    return item


@router.delete("/audits/{audit_id}/pbc/{pbc_id}")
def delete_pbc_request(
    audit_id: str,
    pbc_id: str,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    item = db.execute(
        select(PbcRequest).where(PbcRequest.pbc_id == pbc_id, PbcRequest.audit_id == audit_id)
    ).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="PBC request not found")
    db.delete(item)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="PBC_DELETED",
            actor=auditor.email,
            details_json={"pbc_id": pbc_id, "title": item.title},
        )
    )
    db.commit()
    return {"deleted": True, "pbc_id": pbc_id}


@router.post("/audits/{audit_id}/pbc/{pbc_id}/review", response_model=PbcRequestResponse)
def review_pbc_request(
    audit_id: str,
    pbc_id: str,
    payload: PbcReviewRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> PbcRequest:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True)
    item = db.execute(
        select(PbcRequest).where(PbcRequest.pbc_id == pbc_id, PbcRequest.audit_id == audit_id)
    ).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="PBC request not found")

    item.status = payload.status
    item.auditor_feedback = payload.auditor_feedback.strip()
    item.updated_at = datetime.now(timezone.utc)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="PBC_REVIEWED",
            actor=auditor.email,
            details_json={
                "pbc_id": item.pbc_id,
                "status": item.status,
                "feedback": item.auditor_feedback,
            },
        )
    )
    notify_assigned_clients(
        db,
        audit,
        notif_type="PBC_REJECTED" if item.status == "REJECTED" else "PBC_VERIFIED",
        title=f"PBC {item.status.title()}: {item.title}",
        message=item.auditor_feedback or f"Auditor marked '{item.title}' as {item.status}.",
    )
    db.commit()
    db.refresh(item)
    return item


@router.post("/audits/{audit_id}/pbc/{pbc_id}/upload", response_model=PbcRequestResponse)
async def upload_pbc_evidence(
    audit_id: str,
    pbc_id: str,
    file: UploadFile = File(...),
    client_note: str = Form(""),
    current_user: User = Depends(require_client_or_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> PbcRequest:
    audit = verify_audit_access(audit_id, current_user, db)
    item = db.execute(
        select(PbcRequest).where(PbcRequest.pbc_id == pbc_id, PbcRequest.audit_id == audit_id)
    ).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="PBC request not found")

    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    filename = file.filename or "evidence_upload.csv"
    ext = Path(filename).suffix.lower()

    if item.category in {"transactions", "purchase_orders", "grns"} and ext in {".csv", ".xlsx", ".xls", ".json"}:
        ds = _ingest_dataset_bytes(
            db=db,
            audit=audit,
            dataset_type=item.category,
            filename=filename,
            content=content,
            auto_confirm=False,
            replace_dataset_id=item.linked_dataset_id,
            actor=current_user.email,
        )
        item.linked_dataset_id = ds.id
        item.linked_filename = ds.filename
    else:
        sha_hex = compute_sha256(content)
        file_id = str(uuid.uuid4())
        save_immutable_file(audit.id, file_id, filename, content, sha_hex)
        item.linked_filename = filename

    item.status = "UPLOADED"
    item.client_note = client_note.strip()
    item.updated_at = datetime.now(timezone.utc)
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="PBC_EVIDENCE_UPLOADED",
            actor=current_user.email,
            details_json={
                "pbc_id": item.pbc_id,
                "filename": filename,
                "linked_dataset_id": item.linked_dataset_id,
                "client_note": item.client_note,
            },
        )
    )
    if current_user.role == "CLIENT":
        notify_user(
            db,
            audit.owner_id,
            audit.id,
            notif_type="PBC_UPLOADED",
            title=f"PBC Evidence Uploaded: {item.title}",
            message=f"{current_user.full_name} uploaded {filename} for '{item.title}'.",
        )
    db.commit()
    db.refresh(item)
    return item


# ==============================================================================
# Governance Module 3: Materiality Calculator
# ==============================================================================


def _compute_materiality_thresholds(
    benchmark_amount: float,
    overall_pct: float,
    performance_pct: float,
    trivial_pct: float,
) -> tuple[float, float, float]:
    overall = round(benchmark_amount * (overall_pct / 100.0), 2)
    performance = round(overall * (performance_pct / 100.0), 2)
    trivial = round(overall * (trivial_pct / 100.0), 2)
    return overall, performance, trivial


@router.get("/audits/{audit_id}/materiality", response_model=MaterialityConfigResponse)
def get_materiality_config(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> MaterialityConfigResponse:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    cfg = db.execute(select(MaterialityConfig).where(MaterialityConfig.audit_id == audit_id)).scalar_one_or_none()
    if cfg:
        return MaterialityConfigResponse(
            audit_id=cfg.audit_id,
            benchmark_type=cfg.benchmark_type,  # type: ignore[arg-type]
            benchmark_amount=cfg.benchmark_amount,
            overall_pct=cfg.overall_pct,
            performance_pct=cfg.performance_pct,
            trivial_pct=cfg.trivial_pct,
            overall_materiality=cfg.overall_materiality,
            performance_materiality=cfg.performance_materiality,
            clearly_trivial_threshold=cfg.clearly_trivial_threshold,
            updated_by=cfg.updated_by,
            updated_at=cfg.updated_at,
        )
    overall, perf, triv = _compute_materiality_thresholds(10000000.0, 1.0, 75.0, 5.0)
    return MaterialityConfigResponse(
        audit_id=audit_id,
        benchmark_type="REVENUE",
        benchmark_amount=10000000.0,
        overall_pct=1.0,
        performance_pct=75.0,
        trivial_pct=5.0,
        overall_materiality=overall,
        performance_materiality=perf,
        clearly_trivial_threshold=triv,
        updated_by="System Default",
        updated_at=None,
    )


@router.put("/audits/{audit_id}/materiality", response_model=MaterialityConfigResponse)
def upsert_materiality_config(
    audit_id: str,
    payload: MaterialityUpdateRequest,
    auditor: User = Depends(require_auditor),
    _unlocked: Audit = Depends(require_audit_unlocked),
    db: Session = Depends(get_db),
) -> MaterialityConfigResponse:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    overall, perf, triv = _compute_materiality_thresholds(
        payload.benchmark_amount,
        payload.overall_pct,
        payload.performance_pct,
        payload.trivial_pct,
    )
    now = datetime.now(timezone.utc)
    cfg = db.execute(select(MaterialityConfig).where(MaterialityConfig.audit_id == audit_id)).scalar_one_or_none()
    if not cfg:
        cfg = MaterialityConfig(audit_id=audit_id)
        db.add(cfg)
    cfg.benchmark_type = payload.benchmark_type
    cfg.benchmark_amount = payload.benchmark_amount
    cfg.overall_pct = payload.overall_pct
    cfg.performance_pct = payload.performance_pct
    cfg.trivial_pct = payload.trivial_pct
    cfg.overall_materiality = overall
    cfg.performance_materiality = perf
    cfg.clearly_trivial_threshold = triv
    cfg.updated_by = auditor.email
    cfg.updated_at = now

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="MATERIALITY_UPDATED",
            actor=auditor.email,
            details_json={
                "benchmark_type": payload.benchmark_type,
                "benchmark_amount": payload.benchmark_amount,
                "overall_materiality": overall,
                "performance_materiality": perf,
                "clearly_trivial_threshold": triv,
            },
        )
    )
    db.commit()
    db.refresh(cfg)
    return MaterialityConfigResponse(
        audit_id=cfg.audit_id,
        benchmark_type=cfg.benchmark_type,  # type: ignore[arg-type]
        benchmark_amount=cfg.benchmark_amount,
        overall_pct=cfg.overall_pct,
        performance_pct=cfg.performance_pct,
        trivial_pct=cfg.trivial_pct,
        overall_materiality=cfg.overall_materiality,
        performance_materiality=cfg.performance_materiality,
        clearly_trivial_threshold=cfg.clearly_trivial_threshold,
        updated_by=cfg.updated_by,
        updated_at=cfg.updated_at,
    )


# ==============================================================================
# Financial & Fraud Analytics: Vendor Network Graph & YoY Multi-Period Compare
# ==============================================================================


@router.post("/audits/{audit_id}/vendor-network", response_model=VendorNetworkResponse)
def vendor_network_endpoint(
    audit_id: str,
    payload: VendorNetworkRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> VendorNetworkResponse:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    v_ds = db.execute(
        select(Dataset).where(Dataset.id == payload.vendor_dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    if not v_ds:
        raise HTTPException(status_code=404, detail="Vendor Master dataset not found in this audit.")

    e_ds: Dataset | None = None
    if payload.employee_dataset_id:
        e_ds = db.execute(
            select(Dataset).where(Dataset.id == payload.employee_dataset_id, Dataset.audit_id == audit_id)
        ).scalar_one_or_none()
        if not e_ds:
            raise HTTPException(status_code=404, detail="Employee Master dataset not found in this audit.")

    try:
        res = analyze_vendor_network(v_ds, e_ds)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="VENDOR_NETWORK_ANALYZED",
            actor=auditor.email,
            details_json={
                "vendor_dataset_id": v_ds.id,
                "employee_dataset_id": e_ds.id if e_ds else None,
                "conflict_count": res["conflict_count"],
                "flagged_vendor_count": res["flagged_vendor_count"],
            },
        )
    )
    db.commit()
    return VendorNetworkResponse(**res)


@router.post("/audits/{audit_id}/yoy-compare", response_model=YoyCompareResponse)
def yoy_compare_endpoint(
    audit_id: str,
    payload: YoyCompareRequest,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> YoyCompareResponse:
    verify_audit_access(audit_id, auditor, db, require_owner=True)
    prior_ds = db.execute(
        select(Dataset).where(Dataset.id == payload.prior_dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    curr_ds = db.execute(
        select(Dataset).where(Dataset.id == payload.current_dataset_id, Dataset.audit_id == audit_id)
    ).scalar_one_or_none()
    if not prior_ds or not curr_ds:
        raise HTTPException(status_code=404, detail="Prior or current period dataset was not found in this audit.")

    try:
        res = compare_yoy_periods(prior_ds, curr_ds, group_by=payload.group_by)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    db.add(
        AuditLog(
            audit_id=audit_id,
            action="YOY_COMPARISON_EXECUTED",
            actor=auditor.email,
            details_json={
                "prior_dataset_id": prior_ds.id,
                "current_dataset_id": curr_ds.id,
                "group_by": payload.group_by,
                "entity_count": res["summary"]["entity_count"],
            },
        )
    )
    db.commit()
    return YoyCompareResponse(**res)


# ==============================================================================
# Collaboration & Security Polish: Notifications Center & ZIP Working Paper Bundle
# ==============================================================================


@router.get("/notifications", response_model=NotificationListResponse)
def list_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NotificationListResponse:
    items = list(
        db.execute(
            select(Notification)
            .where(Notification.recipient_user_id == current_user.user_id)
            .order_by(desc(Notification.created_at))
            .limit(40)
        )
        .scalars()
        .all()
    )
    unread = db.execute(
        select(func.count())
        .select_from(Notification)
        .where(Notification.recipient_user_id == current_user.user_id, Notification.is_read.is_(False))
    ).scalar_one()
    return NotificationListResponse(
        items=[NotificationResponse.model_validate(n) for n in items],
        unread_count=int(unread or 0),
    )


@router.patch("/notifications/{notification_id}/read", response_model=NotificationResponse)
def mark_notification_read(
    notification_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NotificationResponse:
    notif = db.execute(
        select(Notification).where(
            Notification.notification_id == notification_id,
            Notification.recipient_user_id == current_user.user_id,
        )
    ).scalar_one_or_none()
    if not notif:
        raise HTTPException(status_code=404, detail="Notification not found")
    notif.is_read = True
    db.commit()
    db.refresh(notif)
    return NotificationResponse.model_validate(notif)


@router.post("/notifications/read-all")
def mark_all_notifications_read(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    from sqlalchemy import update

    res = db.execute(
        update(Notification)
        .where(
            Notification.recipient_user_id == current_user.user_id,
            Notification.is_read.is_(False),
        )
        .values(is_read=True)
    )
    db.commit()
    return {"marked_read": int(res.rowcount or 0)}


@router.get("/audits/{audit_id}/export-bundle")
def export_working_paper_bundle(
    audit_id: str,
    auditor: User = Depends(require_auditor),
    db: Session = Depends(get_db),
) -> Response:
    audit = verify_audit_access(audit_id, auditor, db, require_owner=True, load_datasets=True)
    findings = list(
        db.execute(
            select(TransactionFinding)
            .where(TransactionFinding.audit_id == audit_id)
            .order_by(desc(TransactionFinding.risk_score), asc(TransactionFinding.row_index))
        )
        .scalars()
        .all()
    )
    logs = list(
        db.execute(select(AuditLog).where(AuditLog.audit_id == audit_id).order_by(asc(AuditLog.id)))
        .scalars()
        .all()
    )
    latest_letter = db.execute(
        select(ManagementLetter)
        .where(ManagementLetter.audit_id == audit_id)
        .order_by(desc(ManagementLetter.created_at))
        .limit(1)
    ).scalar_one_or_none()

    integrity_reports: list[dict[str, Any]] = []
    for ds in audit.datasets:
        try:
            if Path(ds.file_path).exists():
                integrity_reports.append(compute_dataset_integrity(db, ds))
        except Exception:
            continue

    zip_bytes = generate_working_paper_bundle_zip(
        audit=audit,
        datasets=list(audit.datasets),
        findings=findings,
        logs=logs,
        integrity_reports=integrity_reports,
        latest_letter=latest_letter,
    )
    db.add(
        AuditLog(
            audit_id=audit_id,
            action="EXPORT_BUNDLE_ZIP",
            actor=auditor.email,
            details_json={"bytes": len(zip_bytes), "datasets_count": len(audit.datasets)},
        )
    )
    db.commit()

    safe_fy = audit.financial_year.replace(" ", "_")
    filename = f"LedgerPulse_WorkingPaperBundle_{safe_fy}.zip"
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
