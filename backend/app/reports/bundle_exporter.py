from __future__ import annotations

import csv
from datetime import datetime, timezone
import io
import json
from pathlib import Path
from typing import Any
import zipfile

from app.config import settings
from app.models.db import Audit, AuditLog, Dataset, ManagementLetter, TransactionFinding
from app.reports.excel_exporter import generate_excel_working_paper
from app.reports.pdf_exporter import generate_management_letter_pdf, generate_pdf_working_paper


def generate_working_paper_bundle_zip(
    audit: Audit,
    datasets: list[Dataset],
    findings: list[TransactionFinding],
    logs: list[AuditLog],
    integrity_reports: list[dict[str, Any]],
    latest_letter: ManagementLetter | None = None,
) -> bytes:
    """Create a structured 4-folder ZIP working paper bundle with source files & SHA-256 manifest."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        # 01_Working_Papers/
        pdf_bytes = generate_pdf_working_paper(audit, datasets, findings)
        xlsx_bytes = generate_excel_working_paper(
            audit,
            datasets,
            findings,
            logs,
            integrity_reports=integrity_reports,
        )
        zf.writestr("01_Working_Papers/Working_Paper_Summary.pdf", pdf_bytes)
        zf.writestr("01_Working_Papers/Working_Paper_Workbook.xlsx", xlsx_bytes)

        # 02_Management_Letter/
        if latest_letter is not None:
            letter_pdf = generate_management_letter_pdf(audit, latest_letter)
            zf.writestr("02_Management_Letter/Management_Letter.pdf", letter_pdf)
            zf.writestr(
                "02_Management_Letter/Management_Letter.json",
                json.dumps(
                    {
                        "title": latest_letter.title,
                        "executive_summary": latest_letter.executive_summary,
                        "findings": latest_letter.findings_json or [],
                        "edited_markdown": latest_letter.edited_markdown,
                        "model_used": latest_letter.model_used,
                        "created_by": latest_letter.created_by,
                        "updated_at": latest_letter.updated_at.isoformat() if latest_letter.updated_at else None,
                    },
                    indent=2,
                ).encode("utf-8"),
            )
        else:
            zf.writestr(
                "02_Management_Letter/README.txt",
                "No Management Letter has been drafted for this engagement yet.\n".encode("utf-8"),
            )

        # 03_Source_Evidence/
        added_evidence_paths: set[str] = set()
        manifest_files: list[dict[str, Any]] = []
        for ds in datasets:
            p = Path(ds.file_path)
            arc_name = f"03_Source_Evidence/{ds.dataset_type}_{ds.id[:8]}_{Path(ds.filename).name}"
            if p.exists() and p.is_file():
                zf.write(p, arcname=arc_name)
                added_evidence_paths.add(str(p.resolve()))
            manifest_files.append(
                {
                    "dataset_id": ds.id,
                    "filename": ds.filename,
                    "dataset_type": ds.dataset_type,
                    "row_count": ds.row_count,
                    "sha256_hash": ds.sha256_hash,
                    "file_size_bytes": ds.file_size_bytes,
                    "parent_dataset_id": ds.parent_dataset_id,
                    "uploaded_at": ds.uploaded_at.isoformat() if ds.uploaded_at else None,
                }
            )

        # Include any supporting PBC documents stored in audit's upload directory
        audit_dir = settings.upload_dir / audit.id
        if audit_dir.exists() and audit_dir.is_dir():
            for fpath in sorted(audit_dir.iterdir()):
                if fpath.is_file() and str(fpath.resolve()) not in added_evidence_paths:
                    zf.write(fpath, arcname=f"03_Source_Evidence/pbc_{fpath.name}")

        # 04_Audit_Trail/
        manifest = {
            "audit_id": audit.id,
            "audit_name": audit.name,
            "client_name": audit.client_name,
            "financial_year": audit.financial_year,
            "lock_status": getattr(audit, "lock_status", "DRAFT"),
            "prepared_by": getattr(audit, "prepared_by", None),
            "reviewed_by": getattr(audit, "reviewed_by", None),
            "partner_approved_by": getattr(audit, "partner_approved_by", None),
            "bundle_generated_at": datetime.now(timezone.utc).isoformat(),
            "source_files": manifest_files,
        }
        zf.writestr("04_Audit_Trail/SHA256_Manifest.json", json.dumps(manifest, indent=2).encode("utf-8"))

        csv_buf = io.StringIO()
        writer = csv.writer(csv_buf)
        writer.writerow(["id", "created_at", "action", "actor", "transaction_id", "details_json"])
        for lg in logs:
            writer.writerow(
                [
                    lg.id,
                    lg.created_at.isoformat() if lg.created_at else "",
                    lg.action,
                    lg.actor,
                    lg.transaction_id or "",
                    json.dumps(lg.details_json or {}),
                ]
            )
        zf.writestr("04_Audit_Trail/Audit_Log_Trail.csv", csv_buf.getvalue().encode("utf-8"))

    return buf.getvalue()
