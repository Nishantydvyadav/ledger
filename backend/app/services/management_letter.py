from __future__ import annotations

from collections import defaultdict
import json
from typing import Any

from openai import AsyncOpenAI
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.models.db import Audit, ManagementLetter, TransactionFinding


_RULE_KNOWLEDGE_BASE: dict[str, dict[str, str]] = {
    "DUPLICATE_INVOICE": {
        "title": "Duplicate Vendor Invoice Disbursement Risk",
        "risk_impact": "Direct risk of double payment and working capital leakage across identical vendor invoice references.",
        "root_cause": "ERP accounts payable sub-ledger lacks automated duplicate-check blocking on normalized vendor + invoice string (punctuation/leading-zero variations bypassed validation).",
        "recommendation": "Implement normalized invoice-number uniqueness controls in ERP AP posting, require bank-clearing verification before releasing flagged pairs, and recover any confirmed overpayments.",
    },
    "PO_GRN_MISMATCH": {
        "title": "Three-Way Matching & Procurement Control Deficiencies",
        "risk_impact": "Risk of paying for goods not physically received, unapproved unit-price inflation above PO terms, or unauthorized off-contract vendor billing.",
        "root_cause": "AP invoice approval workflows allow posting without enforcing automated 3-way tolerance checks across Purchase Order (PO), Goods Received Note (GRN), and vendor master records.",
        "recommendation": "Enforce hard ERP 3-way matching tolerances (1.0% unit-price variance limit and strict Invoice Qty <= GRN Received Qty) with documented buyer sign-off for any exception override.",
    },
    "SPLIT_TRANSACTION": {
        "title": "Potential Purchase Order Splitting Below Approval Thresholds",
        "risk_impact": "Bypassing executive authorization thresholds weakens preventive expenditure controls and obscures cumulative vendor commitments.",
        "root_cause": "Procurement policy evaluates single-invoice thresholds rather than rolling 48-hour cumulative vendor spend, enabling split requisitions just under the approval cap.",
        "recommendation": "Configure cumulative 48-hour vendor spend aggregation rules in the procurement approval matrix and require retrospective manager sign-off for split clusters.",
    },
    "FUZZY_DUPLICATE": {
        "title": "Near-Duplicate Vendor & Invoice Master Hygiene Gaps",
        "risk_impact": "Elevated likelihood of duplicate payments or split vendor master profiles evading exact-match AP controls.",
        "root_cause": "Vendor onboarding and invoice data-entry allow minor typographical variations (e.g., transposed characters or suffix letters) without similarity screening.",
        "recommendation": "Enable fuzzy-matching controls (Jaro-Winkler / Levenshtein similarity screening) during vendor master creation and AP batch entry.",
    },
    "WEEKEND_POSTING": {
        "title": "Non-Standard Timing & Weekend Journal Postings",
        "risk_impact": "Entries posted outside normal business operating days carry heightened override risk and reduced contemporaneous supervisory review.",
        "root_cause": "Unrestricted ERP posting calendars permit AP and GL posting during weekends without automated supervisory alerts or post-close review.",
        "recommendation": "Restrict non-automated weekend posting privileges to authorized controllers and establish a mandatory monthly review of off-calendar ledger entries.",
    },
    "OFF_HOURS_POSTING": {
        "title": "After-Hours Ledger Posting Activity",
        "risk_impact": "Postings between 21:00 and 07:00 reduce real-time operational oversight and require confirmation of automated batch vs. manual user execution.",
        "root_cause": "ERP role permissions do not distinguish scheduled integration batch jobs from interactive user sessions during off-hours.",
        "recommendation": "Segregate service-account batch postings from interactive user IDs and review manual after-hours entries as part of period-end close.",
    },
    "HIGH_VALUE_OUTLIER": {
        "title": "High-Value Monetary Outliers (> P99 Threshold)",
        "risk_impact": "Single high-value disbursements represent concentrated financial statement misstatement and cash-outflow exposure.",
        "root_cause": "High-value transactions exceeding the 99th population percentile require enhanced secondary treasury dual-authorization prior to settlement.",
        "recommendation": "Require dual executive sign-off and contract milestone verification for disbursements exceeding the P99 materiality benchmark.",
    },
    "RELATIVE_SIZE_FACTOR": {
        "title": "Vendor Transaction Spike (Relative Size Factor > 5.0x)",
        "risk_impact": "A single invoice several multiples above a vendor's next largest historical bill may indicate billing error, scope creep, or anomalous disbursement.",
        "root_cause": "AP review workflows do not benchmark incoming vendor bills against historical vendor size profiles.",
        "recommendation": "Introduce vendor-level variance alerts whenever an invoice exceeds 5x the vendor's second-largest historical transaction.",
    },
    "GAP_DETECTION": {
        "title": "Sequential Document Numbering Gaps",
        "risk_impact": "Missing sequence numbers compromise completeness assertions and may conceal unrecorded liabilities or voided transactions lacking audit trail.",
        "root_cause": "Manual invoice/document numbering overrides or unlogged voided drafts leave unexplained gaps in sequential audit trails.",
        "recommendation": "Enforce sequential auto-numbering with mandatory reason codes for cancelled/voided documents and perform monthly sequence-gap reconciliations.",
    },
    "BENFORD_ANOMALY": {
        "title": "Statistical Digit Distribution Deviation (Benford's Law)",
        "risk_impact": "Abnormal clustering of leading digits indicates non-natural transaction patterning (e.g., threshold structuring or manual estimation).",
        "root_cause": "Concentrated transaction amounts cluster immediately below control limits or repetitive round-number fee arrangements.",
        "recommendation": "Target substantive sampling toward the statistically spiking leading-digit cohorts and inspect underlying vendor contracts.",
    },
}


def _aggregate_control_findings(audit: Audit, findings: list[TransactionFinding]) -> dict[str, Any]:
    high_findings = [f for f in findings if f.severity == "High" or f.risk_score >= 60]
    twm_failures = [f for f in findings if "PO_GRN_MISMATCH" in (f.triggered_rules_json or [])]

    by_rule: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"rule_id": "", "rule_label": "", "count": 0, "exposure": 0.0, "vendors": set(), "samples": []}
    )
    vendor_exposure: dict[str, float] = defaultdict(float)

    for f in high_findings + [x for x in twm_failures if x not in high_findings]:
        vname = f.vendor_name or f.vendor_id or "Unknown Vendor"
        vendor_exposure[vname] += abs(float(f.amount or 0.0))
        for item in f.score_breakdown_json or []:
            rid = str(item.get("rule_id") or "")
            if not rid:
                continue
            bucket = by_rule[rid]
            bucket["rule_id"] = rid
            bucket["rule_label"] = str(item.get("label") or rid)
            bucket["count"] += 1
            bucket["exposure"] += abs(float(f.amount or 0.0))
            bucket["vendors"].add(vname)
            if len(bucket["samples"]) < 3:
                bucket["samples"].append(
                    {
                        "transaction_id": f.transaction_id,
                        "amount": round(float(f.amount or 0.0), 2),
                        "vendor": vname,
                        "evidence": str(item.get("evidence") or "")[:180],
                    }
                )

    summary = audit.summary_json or {}
    # Include population-level control findings (Benford / Gaps) if flagged in summary
    if (summary.get("benford") or {}).get("is_abnormal") and "BENFORD_ANOMALY" not in by_rule:
        b = summary["benford"]
        by_rule["BENFORD_ANOMALY"] = {
            "rule_id": "BENFORD_ANOMALY",
            "rule_label": "Benford's Law First-Digit Deviation",
            "count": int(b.get("sample_size", 0)),
            "exposure": float(summary.get("flagged_amount_exposure", 0.0)),
            "vendors": {"Population-Wide"},
            "samples": [{"conformity": b.get("conformity_status"), "chi_square": b.get("chi_square"), "mad": b.get("mad")}],
        }
    if (summary.get("gap_summary") or {}).get("total_missing", 0) > 0 and "GAP_DETECTION" not in by_rule:
        gs = summary["gap_summary"]
        by_rule["GAP_DETECTION"] = {
            "rule_id": "GAP_DETECTION",
            "rule_label": "Sequential Numbering Gaps",
            "count": int(gs.get("total_missing", 0)),
            "exposure": 0.0,
            "vendors": {"Document Sequence"},
            "samples": [{"missing_count": gs.get("total_missing"), "gap_ranges": gs.get("gap_ranges_count")}],
        }

    grouped_rules = []
    for rid, b in sorted(by_rule.items(), key=lambda kv: kv[1]["exposure"], reverse=True):
        grouped_rules.append(
            {
                "rule_id": rid,
                "rule_label": b["rule_label"],
                "affected_count": b["count"],
                "exposure_amount": round(b["exposure"], 2),
                "vendors": sorted(list(b["vendors"]))[:8],
                "samples": b["samples"],
            }
        )

    top_vendors = [
        {"vendor": k, "exposure_amount": round(v, 2)}
        for k, v in sorted(vendor_exposure.items(), key=lambda kv: kv[1], reverse=True)[:10]
    ]

    return {
        "audit_name": audit.name,
        "client_name": audit.client_name,
        "financial_year": audit.financial_year,
        "total_audited": int(summary.get("total_audited", len(findings))),
        "high_risk_count": len(high_findings),
        "three_way_failure_count": len(twm_failures),
        "flagged_amount_exposure": float(summary.get("flagged_amount_exposure", 0.0)),
        "top_vendors_by_exposure": top_vendors,
        "grouped_findings": grouped_rules,
    }


def _deterministic_management_letter(agg: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    exec_summary = (
        f"During the substantive CAATs examination of {agg['client_name']} ({agg['audit_name']}, "
        f"{agg['financial_year']}), LedgerPulse analyzed 100% of the ingested population "
        f"({agg['total_audited']:,} transactions). The engagement identified {agg['high_risk_count']} "
        f"High-Risk exceptions and {agg['three_way_failure_count']} Three-Way Match control failures, "
        f"representing ${agg['flagged_amount_exposure']:,.2f} in cumulative flagged exposure. "
        "This Management Letter summarizes key internal control deficiencies under ISA 265 / ISA 240 "
        "and outlines actionable remediation steps for Management."
    )

    sections: list[dict[str, Any]] = []
    for grp in agg["grouped_findings"]:
        rid = grp["rule_id"]
        kb = _RULE_KNOWLEDGE_BASE.get(
            rid,
            {
                "title": grp["rule_label"] or rid,
                "risk_impact": "Elevated financial misstatement and control-override exposure across affected disbursements.",
                "root_cause": "Automated preventive ERP validation controls were either absent or bypassed for the flagged cohort.",
                "recommendation": "Implement preventive system validation and periodic supervisory review over exceptions in this category.",
            },
        )
        vendors_str = ", ".join(grp["vendors"][:4]) or "Multiple Vendors"
        severity = "High" if rid in {"DUPLICATE_INVOICE", "PO_GRN_MISMATCH", "SPLIT_TRANSACTION", "HIGH_VALUE_OUTLIER"} else "Medium"
        observation = (
            f"LedgerPulse identified {grp['affected_count']} instance(s) of {grp['rule_label']} "
            f"totaling ${grp['exposure_amount']:,.2f} in transaction exposure across {vendors_str}."
        )
        sections.append(
            {
                "finding_title": kb["title"],
                "rule_id": rid,
                "severity": severity,
                "exposure_amount": grp["exposure_amount"],
                "affected_count": grp["affected_count"],
                "vendors": grp["vendors"],
                "observation": observation,
                "risk_impact": kb["risk_impact"],
                "root_cause": kb["root_cause"],
                "recommendation": kb["recommendation"],
            }
        )

    if not sections:
        sections.append(
            {
                "finding_title": "No Material High-Risk Control Deficiencies Identified",
                "rule_id": "NONE",
                "severity": "Low",
                "exposure_amount": 0.0,
                "affected_count": 0,
                "vendors": [],
                "observation": "No High-Risk CAAT exceptions or Three-Way Match failures were detected in the tested population.",
                "risk_impact": "Residual control deficiency risk appears low based on automated substantive testing.",
                "root_cause": "Existing preventive and detective controls operated consistently across ingested records.",
                "recommendation": "Maintain existing periodic reconciliations and continuous monitoring.",
            }
        )

    return exec_summary, sections


async def draft_management_letter(
    db: Session,
    audit: Audit,
    actor: str,
) -> ManagementLetter:
    """Aggregate High-Risk & 3-Way Match findings, draft a structured ISA 265 Management Letter, and persist it."""
    findings = list(
        db.execute(select(TransactionFinding).where(TransactionFinding.audit_id == audit.id))
        .scalars()
        .all()
    )
    agg = _aggregate_control_findings(audit, findings)
    exec_summary, sections = _deterministic_management_letter(agg)
    model_used = "deterministic-isa265"

    if settings.openai_api_key or settings.openai_base_url:
        try:
            prompt_payload = json.dumps(agg, indent=2)
            system_msg = (
                "You are an external audit partner drafting a formal Management Letter / Control Deficiency Report (ISA 265).\n"
                "Return strict JSON matching: "
                '{"executive_summary": "...", "findings": [{"finding_title": "...", "rule_id": "...", "severity": "High|Medium|Low", '
                '"exposure_amount": 0.0, "affected_count": 0, "vendors": ["..."], '
                '"observation": "...", "risk_impact": "...", "root_cause": "...", "recommendation": "..."}]}.\n'
                "Ground every figure strictly in the JSON evidence summary provided. Never invent numbers."
            )
            client = AsyncOpenAI(
                api_key=settings.openai_api_key or "ollama",
                base_url=settings.openai_base_url,
                timeout=25.0,
            )
            resp = await client.chat.completions.create(
                model=settings.openai_model,
                temperature=0.1,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": system_msg},
                    {"role": "user", "content": prompt_payload},
                ],
            )
            raw = (resp.choices[0].message.content or "").strip()
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and parsed.get("executive_summary") and isinstance(parsed.get("findings"), list):
                exec_summary = str(parsed["executive_summary"])
                if parsed["findings"]:
                    sections = parsed["findings"]
                model_used = settings.openai_model
        except Exception:
            pass

    letter = ManagementLetter(
        audit_id=audit.id,
        title=f"Management Letter & Control Deficiency Report — {audit.client_name} ({audit.financial_year})",
        executive_summary=exec_summary,
        findings_json=sections,
        model_used=model_used,
        created_by=actor,
    )
    db.add(letter)
    db.commit()
    db.refresh(letter)
    return letter
