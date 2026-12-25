from __future__ import annotations

import io
from pathlib import Path
import sys

from fastapi.testclient import TestClient
from openpyxl import load_workbook

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.main import app


def test_end_to_end_demo_audit_and_exports():
    with TestClient(app) as client:
        # 1. Seed & run demo audit
        resp = client.post("/api/v1/audits/demo")
        assert resp.status_code == 200, resp.text
        audit = resp.json()
        audit_id = audit["id"]
        assert audit["status"] == "completed"
        assert len(audit["datasets"]) == 3
        summary = audit["summary_json"]
        assert summary["total_audited"] > 1200
        assert summary["high_risk_count"] >= 1
        assert summary["three_way_discrepancy_count"] >= 3

        # 2. Query High-Risk transactions
        tx_resp = client.get(f"/api/v1/audits/{audit_id}/transactions", params={"severity": "High"})
        assert tx_resp.status_code == 200
        tx_data = tx_resp.json()
        assert tx_data["total"] == summary["high_risk_count"]
        first_tx = tx_data["items"][0]
        assert first_tx["risk_score"] >= 60
        assert len(first_tx["score_breakdown_json"]) >= 1

        # 3. Update status & notes
        patch_resp = client.patch(
            f"/api/v1/audits/{audit_id}/transactions/{first_tx['id']}",
            json={"investigation_status": "Escalated", "auditor_notes": "Confirmed over-billing with receiving dept."},
        )
        assert patch_resp.status_code == 200
        assert patch_resp.json()["investigation_status"] == "Escalated"

        # 4. Generate evidence-grounded AI memo
        memo_resp = client.post(f"/api/v1/audits/{audit_id}/transactions/{first_tx['id']}/memo")
        assert memo_resp.status_code == 200
        memo_data = memo_resp.json()
        assert first_tx["transaction_id"] in memo_data["memo"]
        assert "ISA 240" in memo_data["memo"]

        # 5. Export PDF Working Paper
        pdf_resp = client.get(f"/api/v1/audits/{audit_id}/export/pdf")
        assert pdf_resp.status_code == 200
        assert pdf_resp.headers["content-type"] == "application/pdf"
        assert pdf_resp.content.startswith(b"%PDF-")

        # 6. Export 4-tab Excel Working Paper
        xlsx_resp = client.get(f"/api/v1/audits/{audit_id}/export/xlsx")
        assert xlsx_resp.status_code == 200
        wb = load_workbook(io.BytesIO(xlsx_resp.content))
        assert wb.sheetnames == [
            "Audit Summary",
            "Three-Way Match Discrepancies",
            "CAAT Exceptions",
            "Audit Log Trail",
        ]
