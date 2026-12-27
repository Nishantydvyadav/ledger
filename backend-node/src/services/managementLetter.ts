import { randomUUID } from "node:crypto";
import { OpenAI } from "openai";
import { settings } from "../core/config.js";
import type { AuditRecord } from "../core/rbac.js";
import { db, parseJsonCol, toIsoStr } from "../db/client.js";

const RULE_KNOWLEDGE_BASE: Record<string, { title: string; risk_impact: string; root_cause: string; recommendation: string }> = {
  DUPLICATE_INVOICE: {
    title: "Duplicate Vendor Invoice Disbursement Risk",
    risk_impact: "Direct risk of double payment and working capital leakage across identical vendor invoice references.",
    root_cause: "ERP accounts payable sub-ledger lacks automated duplicate-check blocking on normalized vendor + invoice string (punctuation/leading-zero variations bypassed validation).",
    recommendation: "Implement normalized invoice-number uniqueness controls in ERP AP posting, require bank-clearing verification before releasing flagged pairs, and recover any confirmed overpayments.",
  },
  PO_GRN_MISMATCH: {
    title: "Three-Way Matching & Procurement Control Deficiencies",
    risk_impact: "Risk of paying for goods not physically received, unapproved unit-price inflation above PO terms, or unauthorized off-contract vendor billing.",
    root_cause: "AP invoice approval workflows allow posting without enforcing automated 3-way tolerance checks across Purchase Order (PO), Goods Received Note (GRN), and vendor master records.",
    recommendation: "Enforce hard ERP 3-way matching tolerances (1.0% unit-price variance limit and strict Invoice Qty <= GRN Received Qty) with documented buyer sign-off for any exception override.",
  },
  SPLIT_TRANSACTION: {
    title: "Potential Purchase Order Splitting Below Approval Thresholds",
    risk_impact: "Bypassing executive authorization thresholds weakens preventive expenditure controls and obscures cumulative vendor commitments.",
    root_cause: "Procurement policy evaluates single-invoice thresholds rather than rolling 48-hour cumulative vendor spend, enabling split requisitions just under the approval cap.",
    recommendation: "Configure cumulative 48-hour vendor spend aggregation rules in the procurement approval matrix and require retrospective manager sign-off for split clusters.",
  },
  FUZZY_DUPLICATE: {
    title: "Near-Duplicate Vendor & Invoice Master Hygiene Gaps",
    risk_impact: "Elevated likelihood of duplicate payments or split vendor master profiles evading exact-match AP controls.",
    root_cause: "Vendor onboarding and invoice data-entry allow minor typographical variations (e.g., transposed characters or suffix letters) without similarity screening.",
    recommendation: "Enable fuzzy-matching controls (Jaro-Winkler / Levenshtein similarity screening) during vendor master creation and AP batch entry.",
  },
  WEEKEND_POSTING: {
    title: "Non-Standard Timing & Weekend Journal Postings",
    risk_impact: "Entries posted outside normal business operating days carry heightened override risk and reduced contemporaneous supervisory review.",
    root_cause: "Unrestricted ERP posting calendars permit AP and GL posting during weekends without automated supervisory alerts or post-close review.",
    recommendation: "Restrict non-automated weekend posting privileges to authorized controllers and establish a mandatory monthly review of off-calendar ledger entries.",
  },
  OFF_HOURS_POSTING: {
    title: "After-Hours Ledger Posting Activity",
    risk_impact: "Postings between 21:00 and 07:00 reduce real-time operational oversight and require confirmation of automated batch vs. manual user execution.",
    root_cause: "ERP role permissions do not distinguish scheduled integration batch jobs from interactive user sessions during off-hours.",
    recommendation: "Segregate service-account batch postings from interactive user IDs and review manual after-hours entries as part of period-end close.",
  },
  HIGH_VALUE_OUTLIER: {
    title: "High-Value Monetary Outliers (> P99 Threshold)",
    risk_impact: "Single high-value disbursements represent concentrated financial statement misstatement and cash-outflow exposure.",
    root_cause: "High-value transactions exceeding the 99th population percentile require enhanced secondary treasury dual-authorization prior to settlement.",
    recommendation: "Require dual executive sign-off and contract milestone verification for disbursements exceeding the P99 materiality benchmark.",
  },
  RELATIVE_SIZE_FACTOR: {
    title: "Vendor Transaction Spike (Relative Size Factor > 5.0x)",
    risk_impact: "A single invoice several multiples above a vendor's next largest historical bill may indicate billing error, scope creep, or anomalous disbursement.",
    root_cause: "AP review workflows do not benchmark incoming vendor bills against historical vendor size profiles.",
    recommendation: "Introduce vendor-level variance alerts whenever an invoice exceeds 5x the vendor's second-largest historical transaction.",
  },
  GAP_DETECTION: {
    title: "Sequential Document Numbering Gaps",
    risk_impact: "Missing sequence numbers compromise completeness assertions and may conceal unrecorded liabilities or voided transactions lacking audit trail.",
    root_cause: "Manual invoice/document numbering overrides or unlogged voided drafts leave unexplained gaps in sequential audit trails.",
    recommendation: "Enforce sequential auto-numbering with mandatory reason codes for cancelled/voided documents and perform monthly sequence-gap reconciliations.",
  },
  BENFORD_ANOMALY: {
    title: "Statistical Digit Distribution Deviation (Benford's Law)",
    risk_impact: "Abnormal clustering of leading digits indicates non-natural transaction patterning (e.g., threshold structuring or manual estimation).",
    root_cause: "Concentrated transaction amounts cluster immediately below control limits or repetitive round-number fee arrangements.",
    recommendation: "Target substantive sampling toward the statistically spiking leading-digit cohorts and inspect underlying vendor contracts.",
  },
};

export interface ManagementLetterRecord {
  id: string;
  audit_id: string;
  title: string;
  executive_summary: string;
  findings: Record<string, any>[];
  edited_markdown: string | null;
  model_used: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export function mapManagementLetterRow(row: Record<string, any>): ManagementLetterRecord {
  return {
    id: String(row.id),
    audit_id: String(row.audit_id),
    title: String(row.title),
    executive_summary: String(row.executive_summary || ""),
    findings: parseJsonCol<Record<string, any>[]>(row.findings_json, []),
    edited_markdown: row.edited_markdown ? String(row.edited_markdown) : null,
    model_used: String(row.model_used || "deterministic-isa265"),
    created_by: String(row.created_by || "Lead Auditor"),
    created_at: toIsoStr(row.created_at) || new Date().toISOString(),
    updated_at: toIsoStr(row.updated_at) || new Date().toISOString(),
  };
}

function aggregateControlFindings(audit: AuditRecord, findings: Record<string, any>[]) {
  const highFindings = findings.filter(
    (f) => String(f.severity) === "High" || Number(f.risk_score || 0) >= 60
  );
  const twmFailures = findings.filter((f) => {
    const rules = parseJsonCol<string[]>(f.triggered_rules_json, []);
    return rules.includes("PO_GRN_MISMATCH");
  });

  const combined = [...highFindings];
  const seenIds = new Set(highFindings.map((f) => f.id));
  for (const x of twmFailures) {
    if (!seenIds.has(x.id)) combined.push(x);
  }

  const byRule = new Map<
    string,
    { rule_id: string; rule_label: string; count: number; exposure: number; vendors: Set<string>; samples: any[] }
  >();
  const vendorExposure = new Map<string, number>();

  for (const f of combined) {
    const vname = String(f.vendor_name || f.vendor_id || "Unknown Vendor");
    const amt = Math.abs(Number(f.amount || 0));
    vendorExposure.set(vname, (vendorExposure.get(vname) || 0) + amt);
    const breakdown = parseJsonCol<Array<Record<string, any>>>(f.score_breakdown_json, []);
    for (const item of breakdown) {
      const rid = String(item.rule_id || "");
      if (!rid) continue;
      if (!byRule.has(rid)) {
        byRule.set(rid, {
          rule_id: rid,
          rule_label: String(item.label || rid),
          count: 0,
          exposure: 0.0,
          vendors: new Set<string>(),
          samples: [],
        });
      }
      const b = byRule.get(rid)!;
      b.count++;
      b.exposure += amt;
      b.vendors.add(vname);
      if (b.samples.length < 3) {
        b.samples.push({
          transaction_id: f.transaction_id,
          amount: Math.round(amt * 100) / 100,
          vendor: vname,
          evidence: String(item.evidence || "").slice(0, 180),
        });
      }
    }
  }

  const summary = audit.summary_json || {};
  if (summary.benford?.is_abnormal && !byRule.has("BENFORD_ANOMALY")) {
    const b = summary.benford;
    byRule.set("BENFORD_ANOMALY", {
      rule_id: "BENFORD_ANOMALY",
      rule_label: "Benford's Law First-Digit Deviation",
      count: Number(b.sample_size || 0),
      exposure: Number(summary.flagged_amount_exposure || 0),
      vendors: new Set(["Population-Wide"]),
      samples: [{ conformity: b.conformity_status, chi_square: b.chi_square, mad: b.mad }],
    });
  }
  if ((summary.gap_summary?.total_missing || 0) > 0 && !byRule.has("GAP_DETECTION")) {
    const gs = summary.gap_summary;
    byRule.set("GAP_DETECTION", {
      rule_id: "GAP_DETECTION",
      rule_label: "Sequential Numbering Gaps",
      count: Number(gs.total_missing || 0),
      exposure: 0.0,
      vendors: new Set(["Document Sequence"]),
      samples: [{ missing_count: gs.total_missing, gap_ranges: gs.gap_range_count }],
    });
  }

  const groupedFindings = Array.from(byRule.values())
    .sort((a, b) => b.exposure - a.exposure)
    .map((b) => ({
      rule_id: b.rule_id,
      rule_label: b.rule_label,
      affected_count: b.count,
      exposure_amount: Math.round(b.exposure * 100) / 100,
      vendors: Array.from(b.vendors).sort().slice(0, 8),
      samples: b.samples,
    }));

  const topVendors = Array.from(vendorExposure.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([vendor, exp]) => ({ vendor, exposure_amount: Math.round(exp * 100) / 100 }));

  return {
    audit_name: audit.name,
    client_name: audit.client_name,
    financial_year: audit.financial_year,
    total_audited: Number(summary.total_audited ?? findings.length),
    high_risk_count: highFindings.length,
    three_way_failure_count: twmFailures.length,
    flagged_amount_exposure: Number(summary.flagged_amount_exposure ?? 0),
    top_vendors_by_exposure: topVendors,
    grouped_findings: groupedFindings,
  };
}

function deterministicManagementLetter(agg: ReturnType<typeof aggregateControlFindings>) {
  const expFmt = agg.flagged_amount_exposure.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const execSummary =
    `During the substantive CAATs examination of ${agg.client_name} (${agg.audit_name}, ` +
    `${agg.financial_year}), LedgerPulse analyzed 100% of the ingested population ` +
    `(${agg.total_audited.toLocaleString("en-US")} transactions). The engagement identified ${agg.high_risk_count} ` +
    `High-Risk exceptions and ${agg.three_way_failure_count} Three-Way Match control failures, ` +
    `representing $${expFmt} in cumulative flagged exposure. ` +
    `This Management Letter summarizes key internal control deficiencies under ISA 265 / ISA 240 ` +
    `and outlines actionable remediation steps for Management.`;

  const sections: Record<string, any>[] = [];
  for (const grp of agg.grouped_findings) {
    const rid = grp.rule_id;
    const kb = RULE_KNOWLEDGE_BASE[rid] || {
      title: grp.rule_label || rid,
      risk_impact: "Elevated financial misstatement and control-override exposure across affected disbursements.",
      root_cause: "Automated preventive ERP validation controls were either absent or bypassed for the flagged cohort.",
      recommendation: "Implement preventive system validation and periodic supervisory review over exceptions in this category.",
    };
    const vendorsStr = grp.vendors.slice(0, 4).join(", ") || "Multiple Vendors";
    const severity = ["DUPLICATE_INVOICE", "PO_GRN_MISMATCH", "SPLIT_TRANSACTION", "HIGH_VALUE_OUTLIER"].includes(rid)
      ? "High"
      : "Medium";
    const grpExp = grp.exposure_amount.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const observation =
      `LedgerPulse identified ${grp.affected_count} instance(s) of ${grp.rule_label} ` +
      `totaling $${grpExp} in transaction exposure across ${vendorsStr}.`;

    sections.push({
      finding_id: `${rid}-${sections.length + 1}`,
      rule_id: rid,
      title: kb.title,
      finding_title: kb.title,
      severity,
      affected_count: grp.affected_count,
      exposure_amount: grp.exposure_amount,
      top_vendors: grp.vendors,
      vendors: grp.vendors,
      observation,
      risk_impact: kb.risk_impact,
      root_cause: kb.root_cause,
      recommendation: kb.recommendation,
    });
  }

  if (sections.length === 0) {
    sections.push({
      finding_id: "NONE-1",
      rule_id: "NONE",
      title: "No Material High-Risk Control Deficiencies Identified",
      finding_title: "No Material High-Risk Control Deficiencies Identified",
      severity: "Low",
      affected_count: 0,
      exposure_amount: 0.0,
      top_vendors: [],
      vendors: [],
      observation: "No High-Risk CAAT exceptions or Three-Way Match failures were detected in the tested population.",
      risk_impact: "Residual control deficiency risk appears low based on automated substantive testing.",
      root_cause: "Existing preventive and detective controls operated consistently across ingested records.",
      recommendation: "Maintain existing periodic reconciliations and continuous monitoring.",
    });
  }

  return { execSummary, sections };
}

export async function draftManagementLetter(
  audit: AuditRecord,
  actor: string
): Promise<ManagementLetterRecord> {
  const findings = await db.queryAll("SELECT * FROM transaction_findings WHERE audit_id = ?", [
    audit.id,
  ]);
  const agg = aggregateControlFindings(audit, findings);
  let { execSummary, sections } = deterministicManagementLetter(agg);
  let modelUsed = "deterministic-isa265";

  if (settings.openaiApiKey || settings.openaiBaseUrl) {
    try {
      const client = new OpenAI({
        apiKey: settings.openaiApiKey || "ollama",
        baseURL: settings.openaiBaseUrl || undefined,
        timeout: 25_000,
      });
      const systemMsg =
        "You are an external audit partner drafting a formal Management Letter / Control Deficiency Report (ISA 265).\n" +
        'Return strict JSON matching: {"executive_summary": "...", "findings": [{"finding_title": "...", "rule_id": "...", "severity": "High|Medium|Low", ' +
        '"exposure_amount": 0.0, "affected_count": 0, "vendors": ["..."], "observation": "...", "risk_impact": "...", "root_cause": "...", "recommendation": "..."}]}.\n' +
        "Ground every figure strictly in the JSON evidence summary provided. Never invent numbers.";
      const resp = await client.chat.completions.create({
        model: settings.openaiModel,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemMsg },
          { role: "user", content: JSON.stringify(agg, null, 2) },
        ],
      });
      const raw = (resp.choices[0]?.message?.content || "").trim();
      const parsed = JSON.parse(raw);
      if (parsed?.executive_summary && Array.isArray(parsed.findings)) {
        execSummary = String(parsed.executive_summary);
        if (parsed.findings.length > 0) sections = parsed.findings;
        modelUsed = settings.openaiModel;
      }
    } catch {
      // Fallback
    }
  }

  const id = randomUUID();
  const nowIso = new Date().toISOString();
  const title = `Management Letter & Control Deficiency Report — ${audit.client_name} (${audit.financial_year})`;
  await db.execute(
    `INSERT INTO management_letters (id, audit_id, title, executive_summary, findings_json, edited_markdown, model_used, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    [id, audit.id, title, execSummary, sections, modelUsed, actor, nowIso, nowIso]
  );

  const row = await db.queryOne("SELECT * FROM management_letters WHERE id = ?", [id]);
  return mapManagementLetterRow(row!);
}
