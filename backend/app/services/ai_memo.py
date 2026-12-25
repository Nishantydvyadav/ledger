from __future__ import annotations

import json
from typing import Any

from openai import AsyncOpenAI

from app.config import settings
from app.models.db import Audit, Dataset, TransactionFinding


SYSTEM_PROMPT = """You are a senior external financial auditor drafting an audit inquiry working paper memo under ISA 240 and ISA 330.
STRICT RULES:
1. Rely ONLY on the structured JSON evidence payload provided. Do NOT invent amounts, dates, vendor details, policies, or motivations.
2. Never accuse individuals of fraud or criminal intent; use neutral, objective audit terminology (e.g., 'analytical exception', 'control override indicator', 'requires management explanation and corroborating documentation').
3. Structure the memo with:
   - Subject & Traceability Reference (Transaction ID, Dataset SHA-256, Risk Score & Severity)
   - Factual Summary of Exceptions Triggered (citing exact point weights and deterministic evidence)
   - Three-Way Reconciliation Findings (if present)
   - Recommended Audit Procedures & Management Inquiry Questions (concrete verification steps under ISA 240/330).
"""


def build_evidence_payload(
    audit: Audit,
    finding: TransactionFinding,
    dataset: Dataset | None,
) -> dict[str, Any]:
    return {
        "audit_engagement": {
            "audit_name": audit.name,
            "client_name": audit.client_name,
            "financial_year": audit.financial_year,
        },
        "source_traceability": {
            "dataset_filename": dataset.filename if dataset else "Unknown",
            "sha256_hash": dataset.sha256_hash if dataset else "N/A",
            "row_index": finding.row_index,
        },
        "transaction": {
            "transaction_id": finding.transaction_id,
            "date": finding.tx_date,
            "amount": finding.amount,
            "vendor_id": finding.vendor_id,
            "vendor_name": finding.vendor_name,
            "invoice_no": finding.invoice_no,
            "po_reference": finding.po_reference,
            "grn_reference": finding.grn_reference,
            "unit_price": finding.unit_price,
            "quantity": finding.quantity,
        },
        "risk_assessment": {
            "composite_risk_score": finding.risk_score,
            "severity": finding.severity,
            "triggered_rules": finding.triggered_rules_json,
            "score_breakdown": finding.score_breakdown_json,
        },
        "three_way_match": finding.three_way_match_json,
        "investigation_status": finding.investigation_status,
        "auditor_notes": finding.auditor_notes or "",
    }


def _deterministic_isa240_memo(payload: dict[str, Any]) -> str:
    eng = payload["audit_engagement"]
    trace = payload["source_traceability"]
    tx = payload["transaction"]
    risk = payload["risk_assessment"]
    twm = payload.get("three_way_match")
    breakdown = risk.get("score_breakdown", [])

    formula_parts = [f"+{item['points']} ({item['label']})" for item in breakdown if item.get("points", 0) > 0]
    formula_str = " ".join(formula_parts) if formula_parts else "0 (Informational indicators only)"

    lines = [
        f"MEMORANDUM — AUDIT EXCEPTION INQUIRY (ISA 240 / ISA 330)",
        f"Engagement: {eng['audit_name']} | Client: {eng['client_name']} | Period: {eng['financial_year']}",
        f"Transaction Ref: {tx['transaction_id']} | Vendor: {tx['vendor_name'] or tx['vendor_id'] or 'N/A'} | Amount: ${tx['amount']:,.2f} | Date: {tx['date'] or 'N/A'}",
        f"Cryptographic Traceability: File '{trace['dataset_filename']}' | SHA-256: {trace['sha256_hash'][:16]}... | Row #{trace['row_index']}",
        f"Composite Risk Score: {risk['composite_risk_score']}/100 ({risk['severity']} Risk) — Formula: {formula_str}",
        "",
        "1. OBSERVED ANALYTICAL EXCEPTIONS",
    ]

    if not breakdown:
        lines.append("- No automated CAAT exceptions were triggered for this record.")
    else:
        for idx, item in enumerate(breakdown, 1):
            lines.append(f"   {idx}. [{item['rule_id']}] {item['label']} (+{item['points']} pts): {item['evidence']}")

    if twm and twm.get("discrepancies"):
        lines.append("")
        lines.append("2. THREE-WAY RECONCILIATION DISCREPANCIES (PO / GRN / INVOICE)")
        for disc in twm["discrepancies"]:
            lines.append(f"   - {disc['rule']}: {disc['message']}")

    lines.append("")
    lines.append("3. RECOMMENDED AUDIT PROCEDURES & MANAGEMENT INQUIRY")
    triggered = set(risk.get("triggered_rules", []))
    if "DUPLICATE_INVOICE" in triggered:
        lines.append("   - Obtain vendor statement reconciliation and bank clearing proof to verify whether multiple disbursements occurred for the same underlying obligation.")
    if "SPLIT_TRANSACTION" in triggered:
        lines.append("   - Inspect procurement approval workflow and purchase requisitions for the related vendor cluster to assess potential segregation-of-duties or authorization-limit circumvention.")
    if "PO_GRN_MISMATCH" in triggered:
        lines.append("   - Vouch physical receiving logs, signed delivery dockets, and approved price-variance change orders against the Purchase Order and vendor invoice.")
    if "HIGH_VALUE_OUTLIER" in triggered or "ROUND_NUMBER" in triggered:
        lines.append("   - Inspect underlying contract, executive sign-off, and supporting cost breakdown for this statistically significant value.")
    if "WEEKEND_POSTING" in triggered or "OFF_HOURS_POSTING" in triggered:
        lines.append("   - Review ERP user-session audit logs to confirm authorized personnel posted the entry and evaluate business rationale for non-standard posting timing.")
    if not triggered:
        lines.append("   - Perform standard substantive vouching if selected in statistical sampling.")

    if payload.get("auditor_notes"):
        lines.append("")
        lines.append(f"4. EXISTING AUDITOR WORK NOTES: {payload['auditor_notes']}")

    lines.append("")
    lines.append("Note: This inquiry memo is strictly grounded in deterministic CAAT rule outputs and requires professional auditor judgment before concluding.")
    return "\n".join(lines)


async def generate_evidence_memo(
    audit: Audit,
    finding: TransactionFinding,
    dataset: Dataset | None,
) -> tuple[str, str, dict[str, Any]]:
    payload = build_evidence_payload(audit, finding, dataset)

    if settings.openai_api_key or settings.openai_base_url:
        try:
            client = AsyncOpenAI(
                api_key=settings.openai_api_key or "ollama",
                base_url=settings.openai_base_url,
                timeout=20.0,
            )
            resp = await client.chat.completions.create(
                model=settings.openai_model,
                temperature=0.1,
                messages=[
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {
                        "role": "user",
                        "content": (
                            "Draft a formal audit inquiry memo based solely on this JSON evidence payload:\n\n"
                            + json.dumps(payload, indent=2)
                        ),
                    },
                ],
            )
            memo_text = (resp.choices[0].message.content or "").strip()
            if memo_text:
                return memo_text, settings.openai_model, payload
        except Exception:
            pass

    return _deterministic_isa240_memo(payload), "deterministic-isa240-synthesizer", payload
