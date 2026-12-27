import type { DuckDbSession } from "../db/duckdb.js";
import type { BaseRule, RuleExecutionResult, RuleFinding } from "./base.js";

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export class RareAccountPairRule implements BaseRule {
  rule_id = "RARE_ACCOUNT_PAIR";
  rule_name = "Rare Debit/Credit Account Pairing";
  score_weight = 20;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const schemaRows = await conn.queryAll(`DESCRIBE ${tableName}`);
    const cols = new Set(schemaRows.map((r) => String(r.column_name).toLowerCase()));
    if (!cols.has("debit_account") || !cols.has("credit_account")) {
      return { rule_id: this.rule_id, rule_name: this.rule_name, findings: [], metadata: { rare_pairs: [] } };
    }

    const maxPct = Number(params.rare_pair_max_pct ?? 0.005);
    const maxCount = Math.trunc(Number(params.rare_pair_max_count ?? 2));

    const rarePairs = await conn.queryAll(
      `
      WITH valid_je AS (
        SELECT
          row_index,
          transaction_id,
          TRIM(CAST(debit_account AS VARCHAR)) AS dr_acct,
          TRIM(CAST(credit_account AS VARCHAR)) AS cr_acct,
          ABS(COALESCE(amount, 0.0)) AS abs_amt
        FROM ${tableName}
        WHERE debit_account IS NOT NULL AND TRIM(CAST(debit_account AS VARCHAR)) != ''
          AND credit_account IS NOT NULL AND TRIM(CAST(credit_account AS VARCHAR)) != ''
      ),
      pair_stats AS (
        SELECT
          dr_acct,
          cr_acct,
          COUNT(*) AS pair_count,
          ROUND(SUM(abs_amt), 2) AS total_amount,
          SUM(COUNT(*)) OVER () AS total_entries
        FROM valid_je
        GROUP BY dr_acct, cr_acct
      )
      SELECT
        dr_acct,
        cr_acct,
        pair_count,
        total_entries,
        ROUND((CAST(pair_count AS DOUBLE) / NULLIF(total_entries, 0)) * 100.0, 3) AS pct_of_total,
        total_amount
      FROM pair_stats
      WHERE total_entries >= 5
        AND (
          (CAST(pair_count AS DOUBLE) / NULLIF(total_entries, 0)) < ?
          OR pair_count <= ?
        )
      ORDER BY pair_count ASC, total_amount DESC
      LIMIT 25
    `,
      [maxPct, maxCount]
    );

    if (rarePairs.length === 0) {
      return { rule_id: this.rule_id, rule_name: this.rule_name, findings: [], metadata: { rare_pairs: [] } };
    }

    const rareLookup = new Map<string, Record<string, any>>();
    const rarePairsMeta: Record<string, any>[] = [];
    for (const r of rarePairs) {
      const dr = String(r.dr_acct ?? "");
      const cr = String(r.cr_acct ?? "");
      const cnt = num(r.pair_count);
      const tot = num(r.total_entries);
      const pct = num(r.pct_of_total);
      const amtSum = num(r.total_amount);
      rareLookup.set(`${dr}|||${cr}`, { count: cnt, total: tot, pct, amt_sum: amtSum });
      rarePairsMeta.push({
        debit_account: dr,
        credit_account: cr,
        pair_count: cnt,
        total_entries: tot,
        pct_of_total: pct,
        total_amount: amtSum,
      });
    }

    const rowTuples = await conn.queryAll(`
      SELECT
        row_index,
        TRIM(CAST(debit_account AS VARCHAR)) AS dr_acct,
        TRIM(CAST(credit_account AS VARCHAR)) AS cr_acct,
        amount
      FROM ${tableName}
      WHERE debit_account IS NOT NULL AND credit_account IS NOT NULL
      ORDER BY row_index
    `);

    const findings: RuleFinding[] = [];
    for (const r of rowTuples) {
      const dr = String(r.dr_acct ?? "");
      const cr = String(r.cr_acct ?? "");
      const stat = rareLookup.get(`${dr}|||${cr}`);
      if (!stat) continue;
      findings.push({
        row_index: num(r.row_index),
        rule_id: this.rule_id,
        rule_name: this.rule_name,
        points: this.score_weight,
        evidence:
          `Unusual journal account pairing: Debit '${dr}' -> Credit '${cr}' occurred only ` +
          `${stat.count} time(s) out of ${stat.total} journal entries (${stat.pct.toFixed(2)}%).`,
        details: {
          debit_account: dr,
          credit_account: cr,
          pair_count: stat.count,
          total_entries: stat.total,
          pct_of_total: stat.pct,
        },
      });
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: { rare_pairs: rarePairsMeta },
    };
  }
}

export class PeriodEndCutoffRule implements BaseRule {
  rule_id = "PERIOD_END_CUTOFF";
  rule_name = "Period-End Cut-Off Entry";
  score_weight = 15;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const cutoffDays = Math.max(1, Math.min(31, Math.trunc(Number(params.cutoff_days ?? 3))));
    const fyEndMonth = Math.max(1, Math.min(12, Math.trunc(Number(params.fiscal_year_end_month ?? 12))));

    const schemaRows = await conn.queryAll(`DESCRIBE ${tableName}`);
    const cols = new Set(schemaRows.map((r) => String(r.column_name).toLowerCase()));
    const entryTypeExpr = cols.has("entry_type") ? "COALESCE(CAST(entry_type AS VARCHAR), '')" : "''";

    const hvRow = await conn.queryOne(`
      SELECT COALESCE(PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY ABS(amount)), 5000.0) AS p75
      FROM ${tableName}
    `);
    const hvCutoff = Math.max(5000.0, num(hvRow?.p75, 5000.0));

    const flagged = await conn.queryAll(`
      WITH dated AS (
        SELECT
          row_index,
          transaction_id,
          CAST(tx_timestamp AS DATE) AS tx_d,
          tx_date_str,
          amount,
          ${entryTypeExpr} AS entry_t,
          LAST_DAY(MAKE_DATE(EXTRACT('year' FROM tx_timestamp)::INT, ${fyEndMonth}, 1)) AS same_yr_end,
          LAST_DAY(MAKE_DATE((EXTRACT('year' FROM tx_timestamp) - 1)::INT, ${fyEndMonth}, 1)) AS prev_yr_end
        FROM ${tableName}
        WHERE tx_timestamp IS NOT NULL
      ),
      offsets AS (
        SELECT
          row_index,
          transaction_id,
          tx_d,
          tx_date_str,
          amount,
          entry_t,
          DATE_DIFF('day', tx_d, same_yr_end) AS days_before_end,
          DATE_DIFF('day', prev_yr_end, tx_d) AS days_after_prev_end,
          CASE
            WHEN DATE_DIFF('day', tx_d, same_yr_end) BETWEEN 0 AND ${cutoffDays - 1}
              THEN -DATE_DIFF('day', tx_d, same_yr_end)
            WHEN DATE_DIFF('day', prev_yr_end, tx_d) BETWEEN 1 AND ${cutoffDays}
              THEN DATE_DIFF('day', prev_yr_end, tx_d)
            ELSE NULL
          END AS cutoff_offset_days,
          (
            LOWER(entry_t) LIKE '%manual%'
            OR LOWER(entry_t) LIKE '%adj%'
            OR LOWER(entry_t) LIKE '%je%'
          ) AS is_manual
        FROM dated
      )
      SELECT row_index, tx_date_str, amount, entry_t, cutoff_offset_days, is_manual
      FROM offsets
      WHERE cutoff_offset_days IS NOT NULL
        AND (is_manual OR ABS(amount) >= ${hvCutoff})
      ORDER BY row_index
    `);

    const timelineRows = await conn.queryAll(`
      WITH dated AS (
        SELECT
          CAST(tx_timestamp AS DATE) AS tx_d,
          ABS(COALESCE(amount, 0.0)) AS abs_amt,
          LAST_DAY(MAKE_DATE(EXTRACT('year' FROM tx_timestamp)::INT, ${fyEndMonth}, 1)) AS same_yr_end,
          LAST_DAY(MAKE_DATE((EXTRACT('year' FROM tx_timestamp) - 1)::INT, ${fyEndMonth}, 1)) AS prev_yr_end
        FROM ${tableName}
        WHERE tx_timestamp IS NOT NULL
      ),
      offsets AS (
        SELECT
          CASE
            WHEN DATE_DIFF('day', tx_d, same_yr_end) BETWEEN 0 AND 7
              THEN -DATE_DIFF('day', tx_d, same_yr_end)
            WHEN DATE_DIFF('day', prev_yr_end, tx_d) BETWEEN 1 AND 5
              THEN DATE_DIFF('day', prev_yr_end, tx_d)
            ELSE NULL
          END AS offset_day,
          abs_amt
        FROM dated
      )
      SELECT offset_day, COUNT(*) AS entry_count, ROUND(SUM(abs_amt), 2) AS total_amount
      FROM offsets
      WHERE offset_day IS NOT NULL
      GROUP BY offset_day
      ORDER BY offset_day
    `);

    const timelineMap = new Map<number, { count: number; amount: number }>();
    for (const r of timelineRows) {
      timelineMap.set(num(r.offset_day), { count: num(r.entry_count), amount: num(r.total_amount) });
    }
    const timelineMeta: Record<string, any>[] = [];
    for (let off = -7; off <= 5; off++) {
      const bucket = timelineMap.get(off) || { count: 0, amount: 0.0 };
      const label = off === 0 ? "FY End (Day 0)" : `${off > 0 ? "+" : ""}${off}d`;
      const inWindow = -cutoffDays + 1 <= off && off <= cutoffDays;
      timelineMeta.push({
        offset_day: off,
        label,
        count: bucket.count,
        total_amount: bucket.amount,
        in_cutoff_window: inWindow,
      });
    }

    const findings: RuleFinding[] = flagged.map((r) => {
      const offsetDays = num(r.cutoff_offset_days);
      const amt = num(r.amount);
      const entryT = String(r.entry_t || "High-Value Entry");
      const txDateStr = String(r.tx_date_str ?? "");
      const phase =
        offsetDays <= 0
          ? `${Math.abs(offsetDays)} day(s) before fiscal period-end`
          : `${offsetDays} day(s) after new period start`;

      return {
        row_index: num(r.row_index),
        rule_id: this.rule_id,
        rule_name: this.rule_name,
        points: this.score_weight,
        evidence:
          `Period-end cut-off risk (${phase} on ${txDateStr}): '${entryT}' entry for ` +
          `$${Math.abs(amt).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
          `within +/-${cutoffDays}-day closing window.`,
        details: {
          cutoff_offset_days: offsetDays,
          cutoff_window_days: cutoffDays,
          fiscal_year_end_month: fyEndMonth,
          entry_type: entryT,
          amount: amt,
          high_value_threshold: Math.round(hvCutoff * 100) / 100,
        },
      };
    });

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: { cutoff_timeline: timelineMeta },
    };
  }
}
