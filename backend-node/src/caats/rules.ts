import type { DuckDbSession } from "../db/duckdb.js";
import type { BaseRule, RuleExecutionResult, RuleFinding } from "./base.js";

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export class DuplicateInvoiceRule implements BaseRule {
  rule_id = "DUPLICATE_INVOICE";
  rule_name = "Duplicate Invoice";
  score_weight = 40;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    _params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const sql = `
      WITH dup_groups AS (
        SELECT
          norm_vendor,
          norm_invoice_no,
          ROUND(amount, 2) AS rounded_amount,
          COUNT(*) AS dup_count,
          LIST(transaction_id ORDER BY row_index) AS tx_ids,
          LIST(invoice_no ORDER BY row_index) AS raw_invoices
        FROM ${tableName}
        WHERE norm_vendor != '' AND norm_invoice_no != ''
        GROUP BY norm_vendor, norm_invoice_no, ROUND(amount, 2)
        HAVING COUNT(*) > 1
      )
      SELECT
        t.row_index,
        t.transaction_id,
        t.vendor_name,
        t.norm_vendor,
        t.invoice_no,
        t.norm_invoice_no,
        t.amount,
        g.dup_count,
        g.tx_ids,
        g.raw_invoices
      FROM ${tableName} t
      INNER JOIN dup_groups g
        ON t.norm_vendor = g.norm_vendor
       AND t.norm_invoice_no = g.norm_invoice_no
       AND ROUND(t.amount, 2) = g.rounded_amount
      ORDER BY t.row_index
    `;
    const rows = await conn.queryAll(sql);
    const findings: RuleFinding[] = rows.map((r) => {
      const idx = num(r.row_index);
      const txId = String(r.transaction_id ?? "");
      const vname = String(r.vendor_name ?? "");
      const nvend = String(r.norm_vendor ?? "");
      const inv = String(r.invoice_no ?? "");
      const ninv = String(r.norm_invoice_no ?? "");
      const amt = num(r.amount);
      const dupCount = num(r.dup_count, 2);
      const txIds = Array.isArray(r.tx_ids) ? r.tx_ids.map(String) : [];
      const rawInvoices = Array.isArray(r.raw_invoices) ? r.raw_invoices.map(String) : [];
      const others = txIds.filter((t) => t !== txId);

      return {
        row_index: idx,
        rule_id: this.rule_id,
        rule_name: this.rule_name,
        points: this.score_weight,
        evidence:
          `Duplicate invoice cluster (${dupCount} records): Vendor '${vname}' (normalized '${nvend}'), ` +
          `Invoice '${inv}' (normalized '${ninv}'), Amount $${amt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. ` +
          `Matching TXs: ${others.slice(0, 5).join(", ") || txIds.join(", ")}.`,
        details: {
          normalized_vendor: nvend,
          normalized_invoice_no: ninv,
          raw_invoice_no: inv,
          rounded_amount: Math.round(amt * 100) / 100,
          cluster_size: dupCount,
          matching_transaction_ids: txIds,
          raw_invoice_variants: rawInvoices,
        },
      };
    });

    return { rule_id: this.rule_id, rule_name: this.rule_name, findings, metadata: {} };
  }
}

export class BenfordLawRule implements BaseRule {
  rule_id = "BENFORD_ANOMALY";
  rule_name = "Benford's Law Deviation";
  score_weight = 0;

  static CHI_SQUARE_CRITICAL_005 = 15.507;
  static MAD_NONCONFORMITY = 0.015;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    _params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const distRows = await conn.queryAll(`
      WITH digits AS (
        SELECT
          TRY_CAST(LEFT(LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'), 1) AS INTEGER) AS first_digit
        FROM ${tableName}
        WHERE ABS(amount) >= 10
      )
      SELECT first_digit, COUNT(*) AS obs_count
      FROM digits
      WHERE first_digit BETWEEN 1 AND 9
      GROUP BY first_digit
      ORDER BY first_digit
    `);

    const counts: Record<number, number> = {};
    for (let d = 1; d <= 9; d++) counts[d] = 0;
    for (const r of distRows) {
      counts[num(r.first_digit)] = num(r.obs_count);
    }
    const totalN = Object.values(counts).reduce((a, b) => a + b, 0);

    const digitsSummary: Record<string, any>[] = [];
    let chiSquare = 0.0;
    let madSum = 0.0;
    const anomalousDigits: number[] = [];

    for (let d = 1; d <= 9; d++) {
      const obsCount = counts[d];
      const expectedProb = Math.log10(1.0 + 1.0 / d);
      const expectedCount = totalN * expectedProb;
      const obsProb = totalN > 0 ? obsCount / totalN : 0.0;
      let zStat = 0.0;
      if (totalN > 0 && expectedCount > 0) {
        chiSquare += Math.pow(obsCount - expectedCount, 2) / expectedCount;
        const stdErr = Math.sqrt((expectedProb * (1.0 - expectedProb)) / totalN);
        zStat = stdErr > 0 ? (obsProb - expectedProb) / stdErr : 0.0;
      }
      madSum += Math.abs(obsProb - expectedProb);
      const isSpike = totalN >= 50 && zStat > 2.576 && obsProb > expectedProb;
      if (isSpike) anomalousDigits.push(d);

      digitsSummary.push({
        digit: d,
        observed_count: obsCount,
        observed_pct: Math.round(obsProb * 10000) / 100,
        expected_pct: Math.round(expectedProb * 10000) / 100,
        expected_count: Math.round(expectedCount * 10) / 10,
        deviation_pct: Math.round((obsProb - expectedProb) * 10000) / 100,
        z_stat: Math.round(zStat * 100) / 100,
        is_spike: isSpike,
      });
    }

    const mad = totalN > 0 ? madSum / 9.0 : 0.0;
    let conformity = "Insufficient Sample (N < 30)";
    let isAbnormal = false;
    if (totalN >= 30) {
      if (mad <= 0.006) conformity = "Close Conformity";
      else if (mad <= 0.012) {
        conformity = "Acceptable Conformity";
        isAbnormal = chiSquare > BenfordLawRule.CHI_SQUARE_CRITICAL_005;
      } else if (mad <= 0.015) {
        conformity = "Marginal Conformity";
        isAbnormal = chiSquare > BenfordLawRule.CHI_SQUARE_CRITICAL_005;
      } else {
        conformity = "Nonconformity";
        isAbnormal = true;
      }
    }

    const findings: RuleFinding[] = [];
    if (isAbnormal && anomalousDigits.length > 0) {
      const digitsCsv = anomalousDigits.join(",");
      const flaggedRows = await conn.queryAll(`
        WITH row_digits AS (
          SELECT
            row_index,
            amount,
            TRY_CAST(LEFT(LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'), 1) AS INTEGER) AS first_digit
          FROM ${tableName}
          WHERE ABS(amount) >= 10
        )
        SELECT row_index, amount, first_digit
        FROM row_digits
        WHERE first_digit IN (${digitsCsv})
        ORDER BY row_index
      `);

      for (const r of flaggedRows) {
        const fd = num(r.first_digit);
        const digitStats = digitsSummary[fd - 1];
        findings.push({
          row_index: num(r.row_index),
          rule_id: this.rule_id,
          rule_name: this.rule_name,
          points: 0,
          evidence:
            `Population exhibits Benford's Law ${conformity} (Chi2=${chiSquare.toFixed(2)}, MAD=${mad.toFixed(4)}). ` +
            `Leading digit '${fd}' observed at ${digitStats.observed_pct}% vs expected ${digitStats.expected_pct}% (Z=${digitStats.z_stat}).`,
          details: {
            first_digit: fd,
            chi_square: Math.round(chiSquare * 1000) / 1000,
            mad: Math.round(mad * 100000) / 100000,
            conformity_status: conformity,
            digit_z_stat: digitStats.z_stat,
          },
        });
      }
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: {
        benford: {
          sample_size: totalN,
          chi_square: Math.round(chiSquare * 1000) / 1000,
          chi_square_critical: BenfordLawRule.CHI_SQUARE_CRITICAL_005,
          mad: Math.round(mad * 100000) / 100000,
          mad_threshold: BenfordLawRule.MAD_NONCONFORMITY,
          conformity_status: conformity,
          is_abnormal: isAbnormal,
          anomalous_digits: anomalousDigits,
          digits: digitsSummary,
        },
      },
    };
  }
}

export class WeekendOffHoursRule implements BaseRule {
  rule_id = "WEEKEND_OFF_HOURS";
  rule_name = "Weekend / Off-Hours Posting";
  score_weight = 15;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const flagWeekends = Boolean(params.flag_weekends ?? true);
    const offStart = Number(params.off_hours_start ?? 21);
    const offEnd = Number(params.off_hours_end ?? 7);

    const offCond =
      offStart >= offEnd
        ? `(EXTRACT('hour' FROM tx_timestamp) >= ${offStart} OR EXTRACT('hour' FROM tx_timestamp) < ${offEnd})`
        : `(EXTRACT('hour' FROM tx_timestamp) >= ${offStart} AND EXTRACT('hour' FROM tx_timestamp) < ${offEnd})`;

    const weekendExpr = flagWeekends ? "EXTRACT('isodow' FROM tx_timestamp) IN (6, 7)" : "FALSE";

    const rows = await conn.queryAll(`
      WITH evaluated AS (
        SELECT
          row_index,
          tx_date_str,
          STRFTIME(tx_timestamp, '%A') AS day_name,
          EXTRACT('isodow' FROM tx_timestamp) AS iso_dow,
          EXTRACT('hour' FROM tx_timestamp) AS post_hour,
          has_time,
          ${weekendExpr} AS is_weekend,
          (has_time AND ${offCond}) AS is_off_hours
        FROM ${tableName}
        WHERE tx_timestamp IS NOT NULL
      )
      SELECT *
      FROM evaluated
      WHERE is_weekend OR is_off_hours
      ORDER BY row_index
    `);

    const findings: RuleFinding[] = [];
    for (const r of rows) {
      const idx = num(r.row_index);
      const txDateStr = String(r.tx_date_str ?? "");
      const dayName = String(r.day_name ?? "");
      const hour = num(r.post_hour);

      if (r.is_weekend) {
        findings.push({
          row_index: idx,
          rule_id: "WEEKEND_POSTING",
          rule_name: "Weekend Posting",
          points: 15,
          evidence: `Transaction posted on ${dayName} (${txDateStr}), outside standard business week.`,
          details: { day_of_week: dayName, timestamp: txDateStr },
        });
      }
      if (r.is_off_hours) {
        findings.push({
          row_index: idx,
          rule_id: "OFF_HOURS_POSTING",
          rule_name: "Off-Hours Posting",
          points: 3,
          evidence: `Transaction posted at hour ${String(hour).padStart(2, "0")}:00 (${txDateStr}), within restricted window (${String(offStart).padStart(2, "0")}:00-${String(offEnd).padStart(2, "0")}:00).`,
          details: { hour, window_start: offStart, window_end: offEnd, timestamp: txDateStr },
        });
      }
    }

    return { rule_id: this.rule_id, rule_name: this.rule_name, findings, metadata: {} };
  }
}

export class SplitTransactionRule implements BaseRule {
  rule_id = "SPLIT_TRANSACTION";
  rule_name = "Potential Split Transaction";
  score_weight = 30;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const threshold = Number(params.approval_threshold ?? 50000.0);
    const lowerPct = Number(params.split_lower_pct ?? 0.9);
    const windowHours = Number(params.split_window_hours ?? 48);
    const lowerBound = threshold * lowerPct;
    const windowSeconds = windowHours * 3600;

    const rows = await conn.queryAll(`
      WITH candidates AS (
        SELECT row_index, transaction_id, norm_vendor, vendor_name, tx_timestamp, tx_date_str, amount
        FROM ${tableName}
        WHERE norm_vendor != ''
          AND tx_timestamp IS NOT NULL
          AND amount > 0
          AND amount < ${threshold}
      ),
      paired AS (
        SELECT
          a.row_index,
          a.transaction_id,
          a.vendor_name,
          a.norm_vendor,
          a.tx_date_str,
          a.amount,
          COUNT(b.row_index) + 1 AS cluster_count,
          a.amount + COALESCE(SUM(b.amount), 0) AS cluster_total,
          LIST(b.transaction_id ORDER BY b.tx_timestamp, b.row_index) AS partner_tx_ids,
          SUM(CASE WHEN b.amount >= ${lowerBound} THEN 1 ELSE 0 END) AS near_threshold_partners
        FROM candidates a
        INNER JOIN candidates b
          ON a.norm_vendor = b.norm_vendor
         AND a.row_index != b.row_index
         AND ABS(EPOCH(a.tx_timestamp) - EPOCH(b.tx_timestamp)) <= ${windowSeconds}
        GROUP BY a.row_index, a.transaction_id, a.vendor_name, a.norm_vendor, a.tx_date_str, a.amount
      )
      SELECT *
      FROM paired
      WHERE (amount >= ${lowerBound} AND near_threshold_partners >= 1)
         OR (cluster_total >= ${threshold} AND cluster_count >= 2)
      ORDER BY row_index
    `);

    const findings: RuleFinding[] = rows.map((r) => {
      const idx = num(r.row_index);
      const txId = String(r.transaction_id ?? "");
      const vname = String(r.vendor_name ?? "");
      const amt = num(r.amount);
      const clusterCount = num(r.cluster_count, 2);
      const clusterTotal = num(r.cluster_total);
      const partnerIds = Array.isArray(r.partner_tx_ids) ? r.partner_tx_ids.map(String) : [];

      return {
        row_index: idx,
        rule_id: this.rule_id,
        rule_name: this.rule_name,
        points: this.score_weight,
        evidence:
          `Potential threshold-splitting detected for vendor '${vname}': ${clusterCount} payments within ${windowHours}h ` +
          `totaling $${clusterTotal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
          `(exceeding $${threshold.toLocaleString("en-US", { maximumFractionDigits: 0 })} approval limit). ` +
          `Current TX: $${amt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}; Partners: ${partnerIds.slice(0, 5).join(", ")}.`,
        details: {
          vendor_name: vname,
          approval_threshold: threshold,
          lower_bound: lowerBound,
          window_hours: windowHours,
          cluster_count: clusterCount,
          cluster_total: Math.round(clusterTotal * 100) / 100,
          partner_transaction_ids: [txId, ...partnerIds],
        },
      };
    });

    return { rule_id: this.rule_id, rule_name: this.rule_name, findings, metadata: {} };
  }
}

export class HighValueRoundNumberRule implements BaseRule {
  rule_id = "HIGH_VALUE_ROUND";
  rule_name = "High-Value Outlier & Round Number";
  score_weight = 20;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    let qPct = Number(params.high_value_percentile ?? 0.99);
    if (qPct > 1.0) qPct /= 100.0;
    qPct = Math.min(Math.max(qPct, 0.5), 0.9999);
    const pctDisplay = `P${Math.round(qPct * 100)}`;

    const statsRow = await conn.queryOne(`
      SELECT COUNT(*) AS cnt, QUANTILE_CONT(ABS(amount), ${qPct}) AS p99
      FROM ${tableName}
      WHERE amount IS NOT NULL
    `);
    const totalRows = num(statsRow?.cnt);
    const p99 = statsRow?.p99 !== null && statsRow?.p99 !== undefined ? num(statsRow.p99) : 0.0;

    const findings: RuleFinding[] = [];
    if (totalRows >= 10 && p99 > 0) {
      const hvRows = await conn.queryAll(`
        SELECT row_index, amount
        FROM ${tableName}
        WHERE ABS(amount) >= ${p99}
        ORDER BY row_index
      `);
      for (const r of hvRows) {
        const amt = num(r.amount);
        findings.push({
          row_index: num(r.row_index),
          rule_id: "HIGH_VALUE_OUTLIER",
          rule_name: `High-Value Outlier (${pctDisplay})`,
          points: 20,
          evidence:
            `Transaction amount $${Math.abs(amt).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
            `meets or exceeds the population ${pctDisplay} threshold ($${p99.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`,
          details: { percentile_threshold: Math.round(p99 * 100) / 100, percentile: qPct, amount: amt },
        });
      }
    }

    const roundRows = await conn.queryAll(`
      SELECT row_index, amount
      FROM ${tableName}
      WHERE ABS(amount) >= 1000
        AND (
          ABS(amount - ROUND(amount, 0)) < 0.0001
          AND (
            CAST(ROUND(ABS(amount), 0) AS BIGINT) % 1000 = 0
            OR CAST(ROUND(ABS(amount), 0) AS BIGINT) % 500 = 0
          )
        )
      ORDER BY row_index
    `);
    for (const r of roundRows) {
      const amt = num(r.amount);
      findings.push({
        row_index: num(r.row_index),
        rule_id: "ROUND_NUMBER",
        rule_name: "Exact Round-Number Amount",
        points: 0,
        evidence: `Amount $${amt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is an exact multiple of 500/1000 (>= $1,000), a common indicator of manual estimates.`,
        details: { amount: amt },
      });
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: { p99_threshold: Math.round(p99 * 100) / 100 },
    };
  }
}
