import type { DuckDbSession } from "../db/duckdb.js";
import type { BaseRule, RuleExecutionResult, RuleFinding } from "./base.js";

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function safeIdent(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}

export class GapDetectionRule implements BaseRule {
  rule_id = "GAP_DETECTION";
  rule_name = "Sequence Gap Detection";
  score_weight = 0;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const requestedCol = String(params.gap_sequence_column || "invoice_no").trim();
    const info = await conn.queryAll(`PRAGMA table_info('${tableName}')`);
    const existingCols = new Set(info.map((r) => String(r.name)));

    let colExpr = "invoice_no";
    if (existingCols.has("gap_seq_raw") && !existingCols.has(requestedCol)) {
      colExpr = "gap_seq_raw";
    } else if (existingCols.has(requestedCol)) {
      colExpr = safeIdent(requestedCol);
    }

    const gapRows = await conn.queryAll(`
      WITH extracted AS (
        SELECT
          row_index,
          transaction_id,
          CAST(${colExpr} AS VARCHAR) AS raw_key,
          TRY_CAST(REGEXP_EXTRACT(TRIM(CAST(${colExpr} AS VARCHAR)), '(\\d+)$', 1) AS BIGINT) AS seq_num
        FROM ${tableName}
        WHERE ${colExpr} IS NOT NULL
          AND TRIM(CAST(${colExpr} AS VARCHAR)) != ''
      ),
      dedup_seq AS (
        SELECT
          seq_num,
          MIN(row_index) AS anchor_row_index,
          FIRST(transaction_id ORDER BY row_index) AS anchor_tx_id,
          FIRST(raw_key ORDER BY row_index) AS sample_key
        FROM extracted
        WHERE seq_num IS NOT NULL
        GROUP BY seq_num
      ),
      ordered AS (
        SELECT
          seq_num,
          anchor_row_index,
          anchor_tx_id,
          sample_key,
          LAG(seq_num) OVER (ORDER BY seq_num) AS prev_seq,
          LAG(sample_key) OVER (ORDER BY seq_num) AS prev_key
        FROM dedup_seq
      ),
      gaps AS (
        SELECT
          prev_seq + 1 AS start_gap,
          seq_num - 1 AS end_gap,
          seq_num - prev_seq - 1 AS missing_count,
          prev_key,
          sample_key AS next_key,
          anchor_row_index,
          anchor_tx_id
        FROM ordered
        WHERE prev_seq IS NOT NULL AND (seq_num - prev_seq) > 1
      )
      SELECT
        g.start_gap,
        g.end_gap,
        g.missing_count,
        g.prev_key,
        g.next_key,
        g.anchor_row_index,
        g.anchor_tx_id,
        (
          SELECT LIST(s.n ORDER BY s.n)
          FROM generate_series(g.start_gap, LEAST(g.end_gap, g.start_gap + 14)) AS s(n)
        ) AS sample_missing_nums
      FROM gaps g
      ORDER BY g.start_gap
    `);

    const findings: RuleFinding[] = [];
    const gapsMeta: Record<string, any>[] = [];
    let totalMissing = 0;

    for (const r of gapRows) {
      const startGap = num(r.start_gap);
      const endGap = num(r.end_gap);
      const missingCount = num(r.missing_count);
      const prevKey = String(r.prev_key ?? "");
      const nextKey = String(r.next_key ?? "");
      const anchorRow = num(r.anchor_row_index);
      const anchorTx = String(r.anchor_tx_id ?? "");
      const sampleMissing = Array.isArray(r.sample_missing_nums)
        ? r.sample_missing_nums.map(Number)
        : [];
      totalMissing += missingCount;

      gapsMeta.push({
        column: requestedCol,
        start_gap: startGap,
        end_gap: endGap,
        missing_count: missingCount,
        prev_key: prevKey,
        next_key: nextKey,
        anchor_row_index: anchorRow,
        anchor_tx_id: anchorTx,
        sample_missing: sampleMissing,
      });

      const rangeText = startGap === endGap ? `${startGap}` : `${startGap}-${endGap}`;
      findings.push({
        row_index: anchorRow,
        rule_id: this.rule_id,
        rule_name: this.rule_name,
        points: 0,
        evidence:
          `Sequence gap detected on '${requestedCol}': missing ${missingCount} number(s) [${rangeText}] ` +
          `between '${prevKey}' and '${nextKey}'.`,
        details: {
          sequence_column: requestedCol,
          start_gap: startGap,
          end_gap: endGap,
          missing_count: missingCount,
          prev_key: prevKey,
          next_key: nextKey,
          sample_missing: sampleMissing,
        },
      });
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: {
        gaps: gapsMeta,
        gap_column: requestedCol,
        gap_range_count: gapsMeta.length,
        total_missing: totalMissing,
      },
    };
  }
}

export class FuzzyDuplicateRule implements BaseRule {
  rule_id = "FUZZY_DUPLICATE";
  rule_name = "Fuzzy Duplicate Match";
  score_weight = 25;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const threshold = Math.min(Math.max(Number(params.fuzzy_similarity_threshold ?? 0.88), 0.5), 0.99);
    const sameAmountOnly = Boolean(params.fuzzy_same_amount_only ?? false);
    const amtCondition = sameAmountOnly ? "AND ROUND(a.amount, 2) = ROUND(b.amount, 2)" : "";

    const matched = await conn.queryAll(`
      WITH prepped AS (
        SELECT
          row_index,
          transaction_id,
          vendor_name,
          invoice_no,
          norm_vendor,
          norm_invoice_no,
          amount,
          LOWER(TRIM(COALESCE(vendor_name, ''))) AS vend_clean,
          UPPER(TRIM(COALESCE(invoice_no, ''))) AS inv_clean,
          LEFT(LOWER(REGEXP_REPLACE(COALESCE(vendor_name, ''), '[^a-zA-Z0-9]', '', 'g')), 2) AS v_block,
          LEFT(UPPER(REGEXP_REPLACE(COALESCE(invoice_no, ''), '[^a-zA-Z0-9]', '', 'g')), 3) AS i_block
        FROM ${tableName}
        WHERE TRIM(COALESCE(vendor_name, '')) != ''
          AND TRIM(COALESCE(invoice_no, '')) != ''
      ),
      pairs AS (
        SELECT
          a.row_index AS row_a,
          b.row_index AS row_b,
          a.transaction_id AS tx_a,
          b.transaction_id AS tx_b,
          a.vendor_name AS vend_a,
          b.vendor_name AS vend_b,
          a.invoice_no AS inv_a,
          b.invoice_no AS inv_b,
          a.norm_vendor AS nv_a,
          b.norm_vendor AS nv_b,
          a.norm_invoice_no AS ni_a,
          b.norm_invoice_no AS ni_b,
          a.amount AS amt_a,
          b.amount AS amt_b,
          jaro_winkler_similarity(a.vend_clean, b.vend_clean) AS vend_sim,
          jaro_winkler_similarity(a.inv_clean, b.inv_clean) AS inv_sim,
          levenshtein(a.vend_clean, b.vend_clean) AS vend_lev,
          levenshtein(a.inv_clean, b.inv_clean) AS inv_lev
        FROM prepped a
        INNER JOIN prepped b
          ON a.row_index < b.row_index
         AND (a.v_block = b.v_block OR a.i_block = b.i_block)
         ${amtCondition}
        WHERE NOT (
          a.norm_vendor = b.norm_vendor
          AND a.norm_invoice_no = b.norm_invoice_no
          AND ROUND(a.amount, 2) = ROUND(b.amount, 2)
        )
      )
      SELECT
        row_a, row_b, tx_a, tx_b,
        vend_a, vend_b, inv_a, inv_b,
        amt_a, amt_b,
        vend_sim, inv_sim, vend_lev, inv_lev,
        (vend_sim + inv_sim) / 2.0 AS combined_sim
      FROM pairs
      WHERE vend_sim >= ${threshold}
        AND inv_sim >= ${threshold}
        AND (nv_a != nv_b OR (inv_lev <= 2 AND ROUND(amt_a, 2) = ROUND(amt_b, 2)))
      ORDER BY combined_sim DESC, row_a, row_b
      LIMIT 2000
    `);

    const clustersMeta: Record<string, any>[] = [];
    const bestPerRow = new Map<number, RuleFinding>();

    for (const r of matched) {
      const rowA = num(r.row_a);
      const rowB = num(r.row_b);
      const txA = String(r.tx_a ?? "");
      const txB = String(r.tx_b ?? "");
      const vendA = String(r.vend_a ?? "");
      const vendB = String(r.vend_b ?? "");
      const invA = String(r.inv_a ?? "");
      const invB = String(r.inv_b ?? "");
      const amtA = num(r.amt_a);
      const amtB = num(r.amt_b);
      const vendSim = num(r.vend_sim);
      const invSim = num(r.inv_sim);
      const vendLev = num(r.vend_lev);
      const invLev = num(r.inv_lev);
      const combinedSim = num(r.combined_sim);

      const clusterEntry = {
        tx_a: txA,
        tx_b: txB,
        vendor_a: vendA,
        vendor_b: vendB,
        invoice_a: invA,
        invoice_b: invB,
        amount_a: Math.round(amtA * 100) / 100,
        amount_b: Math.round(amtB * 100) / 100,
        vendor_similarity: Math.round(vendSim * 10000) / 10000,
        invoice_similarity: Math.round(invSim * 10000) / 10000,
        similarity_score: Math.round(combinedSim * 10000) / 10000,
        vendor_levenshtein: vendLev,
        invoice_levenshtein: invLev,
      };
      clustersMeta.push(clusterEntry);

      const pairs: Array<[number, string, string, string]> = [
        [rowA, txB, vendB, invB],
        [rowB, txA, vendA, invA],
      ];
      for (const [rIdx, partnerTx, partnerVend, partnerInv] of pairs) {
        const prev = bestPerRow.get(rIdx);
        if (!prev || combinedSim > Number(prev.details.similarity_score || 0)) {
          bestPerRow.set(rIdx, {
            row_index: rIdx,
            rule_id: this.rule_id,
            rule_name: this.rule_name,
            points: this.score_weight,
            evidence:
              `Fuzzy duplicate match (${(combinedSim * 100).toFixed(1)}% similarity) with ${partnerTx} ` +
              `('${partnerVend}', Invoice '${partnerInv}'; Vendor Jaro-Winkler=${vendSim.toFixed(3)}, ` +
              `Invoice Jaro-Winkler=${invSim.toFixed(3)}, Levenshtein=${vendLev}/${invLev}).`,
            details: clusterEntry,
          });
        }
      }
    }

    const findings = Array.from(bestPerRow.values()).sort((a, b) => a.row_index - b.row_index);
    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: {
        fuzzy_clusters: clustersMeta.slice(0, 200),
        similarity_threshold: threshold,
        same_amount_only: sameAmountOnly,
        match_count: clustersMeta.length,
      },
    };
  }
}

export class StratificationAgingRule implements BaseRule {
  rule_id = "STRATIFICATION_AGING";
  rule_name = "Stratification & Aging Analysis";
  score_weight = 0;

  private formatBandLabel(low: number, high: number | null): string {
    const fmtNum = (v: number): string => {
      if (v >= 1000 && v % 1000 === 0) return `$${Math.trunc(v / 1000)}k`;
      return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
    };
    if (high === null) return `${fmtNum(low)}+`;
    return `${fmtNum(low)}–${fmtNum(high)}`;
  }

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const rawBands = Array.isArray(params.stratification_bands)
      ? params.stratification_bands
      : [1000.0, 10000.0, 50000.0, 100000.0];
    const cutoffs = Array.from(
      new Set(rawBands.map(Number).filter((b) => Number.isFinite(b) && b > 0))
    ).sort((a, b) => a - b);
    const activeCutoffs = cutoffs.length > 0 ? cutoffs : [1000.0, 10000.0, 50000.0, 100000.0];

    const bounds: Array<[number, number, number | null, string]> = [];
    let prev = 0.0;
    activeCutoffs.forEach((hi, i) => {
      bounds.push([i, prev, hi, this.formatBandLabel(prev, hi)]);
      prev = hi;
    });
    bounds.push([activeCutoffs.length, prev, null, this.formatBandLabel(prev, null)]);

    const orderCases = bounds
      .map(([idx, , hi]) =>
        hi === null ? `ELSE ${idx}` : `WHEN abs_amt < ${hi} THEN ${idx}`
      )
      .join(" ");

    const stratRows = await conn.queryAll(`
      WITH base AS (
        SELECT ABS(COALESCE(amount, 0.0)) AS abs_amt
        FROM ${tableName}
      ),
      totals AS (
        SELECT COUNT(*) AS total_cnt, COALESCE(SUM(abs_amt), 0.0) AS total_val FROM base
      ),
      bucketed AS (
        SELECT
          CASE ${orderCases} END AS stratum_order,
          COUNT(*) AS cnt,
          COALESCE(SUM(abs_amt), 0.0) AS val
        FROM base
        GROUP BY 1
      )
      SELECT
        b.stratum_order,
        b.cnt,
        b.val,
        t.total_cnt,
        t.total_val
      FROM bucketed b CROSS JOIN totals t
      ORDER BY b.stratum_order
    `);

    const byIdx = new Map<number, Record<string, any>>();
    for (const r of stratRows) byIdx.set(num(r.stratum_order), r);
    const totPop = await conn.queryOne(
      `SELECT COUNT(*) AS c, COALESCE(SUM(ABS(COALESCE(amount, 0.0))), 0.0) AS v FROM ${tableName}`
    );
    const popCnt = num(totPop?.c);
    const popVal = num(totPop?.v);

    const stratificationMeta = bounds.map(([idx, lo, hi, label]) => {
      const r = byIdx.get(idx);
      const cnt = r ? num(r.cnt) : 0;
      const val = r ? num(r.val) : 0.0;
      const pctCount = popCnt > 0 ? Math.round((cnt / popCnt) * 10000) / 100 : 0.0;
      const pctValue = popVal > 0 ? Math.round((val / popVal) * 10000) / 100 : 0.0;
      return {
        band: label,
        min_val: lo,
        max_val: hi,
        count: cnt,
        total_value: Math.round(val * 100) / 100,
        pct_of_count: pctCount,
        pct_of_value: pctValue,
      };
    });

    const asOfRaw = params.aging_as_of_date;
    let asOfSql = "(SELECT COALESCE(MAX(CAST(tx_timestamp AS DATE)), CURRENT_DATE) FROM " + tableName + ")";
    let asOfDisplay: string;
    if (asOfRaw && String(asOfRaw).trim()) {
      const cleanDate = String(asOfRaw)
        .trim()
        .replace(/[^0-9-]/g, "")
        .slice(0, 10);
      asOfSql = `TRY_CAST('${cleanDate}' AS DATE)`;
      asOfDisplay = cleanDate;
    } else {
      const row = await conn.queryOne(
        `SELECT CAST(COALESCE(MAX(CAST(tx_timestamp AS DATE)), CURRENT_DATE) AS VARCHAR) AS d FROM ${tableName}`
      );
      asOfDisplay = row?.d ? String(row.d) : new Date().toISOString().slice(0, 10);
    }

    const agingRows = await conn.queryAll(`
      WITH base AS (
        SELECT
          ABS(COALESCE(amount, 0.0)) AS abs_amt,
          DATE_DIFF('day', CAST(tx_timestamp AS DATE), ${asOfSql}) AS age_days,
          tx_timestamp IS NULL AS missing_dt
        FROM ${tableName}
      ),
      bucketed AS (
        SELECT
          CASE
            WHEN missing_dt THEN 5
            WHEN age_days < 0 THEN 4
            WHEN age_days <= 30 THEN 0
            WHEN age_days <= 60 THEN 1
            WHEN age_days <= 90 THEN 2
            ELSE 3
          END AS bucket_order,
          COUNT(*) AS cnt,
          COALESCE(SUM(abs_amt), 0.0) AS val
        FROM base
        GROUP BY 1
      )
      SELECT bucket_order, cnt, val
      FROM bucketed
      ORDER BY bucket_order
    `);

    const bucketLabels: Record<number, string> = {
      0: "0–30 Days",
      1: "31–60 Days",
      2: "61–90 Days",
      3: "90+ Days",
      4: "Future Dated",
      5: "Unparsed Date",
    };
    const agingByIdx = new Map<number, { cnt: number; val: number }>();
    for (const r of agingRows) {
      agingByIdx.set(num(r.bucket_order), { cnt: num(r.cnt), val: num(r.val) });
    }

    const agingMeta: Record<string, any>[] = [];
    for (const idx of [0, 1, 2, 3, 4, 5]) {
      const entry = agingByIdx.get(idx);
      const cnt = entry?.cnt ?? 0;
      const val = entry?.val ?? 0.0;
      if (idx >= 4 && cnt === 0) continue;
      agingMeta.push({
        bucket: bucketLabels[idx],
        count: cnt,
        total_value: Math.round(val * 100) / 100,
        pct_of_count: popCnt > 0 ? Math.round((cnt / popCnt) * 10000) / 100 : 0.0,
        pct_of_value: popVal > 0 ? Math.round((val / popVal) * 10000) / 100 : 0.0,
      });
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings: [],
      metadata: {
        stratification: stratificationMeta,
        aging: agingMeta,
        aging_as_of_date: asOfDisplay,
      },
    };
  }
}

export class RelativeSizeFactorRule implements BaseRule {
  rule_id = "RELATIVE_SIZE_FACTOR";
  rule_name = "Relative Size Factor (RSF)";
  score_weight = 20;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const threshold = Math.max(1.1, Number(params.rsf_threshold ?? 5.0));

    const rsfRows = await conn.queryAll(`
      WITH ranked AS (
        SELECT
          row_index,
          transaction_id,
          norm_vendor,
          vendor_name,
          ABS(amount) AS abs_amt,
          ROW_NUMBER() OVER (
            PARTITION BY norm_vendor
            ORDER BY ABS(amount) DESC, row_index ASC
          ) AS rn,
          COUNT(*) OVER (PARTITION BY norm_vendor) AS tx_count,
          SUM(ABS(amount)) OVER (PARTITION BY norm_vendor) AS vendor_total
        FROM ${tableName}
        WHERE norm_vendor != '' AND ABS(amount) > 0
      ),
      top2 AS (
        SELECT
          norm_vendor,
          FIRST(vendor_name ORDER BY rn) AS vendor_name,
          MAX(tx_count) AS tx_count,
          MAX(vendor_total) AS vendor_total,
          MAX(CASE WHEN rn = 1 THEN abs_amt END) AS max_1,
          MAX(CASE WHEN rn = 2 THEN abs_amt END) AS max_2,
          MAX(CASE WHEN rn = 1 THEN row_index END) AS max1_row_index,
          MAX(CASE WHEN rn = 1 THEN transaction_id END) AS max1_tx_id,
          MAX(CASE WHEN rn = 2 THEN transaction_id END) AS max2_tx_id
        FROM ranked
        WHERE rn <= 2
        GROUP BY norm_vendor
      )
      SELECT
        norm_vendor,
        vendor_name,
        tx_count,
        vendor_total,
        max_1,
        max_2,
        max1_row_index,
        max1_tx_id,
        max2_tx_id,
        max_1 / max_2 AS rsf
      FROM top2
      WHERE max_2 IS NOT NULL AND max_2 > 0
      ORDER BY rsf DESC
    `);

    const findings: RuleFinding[] = [];
    const rsfVendors: Record<string, any>[] = [];

    for (const r of rsfRows) {
      const rsfRounded = Math.round(num(r.rsf) * 100) / 100;
      const flagged = rsfRounded >= threshold;
      const vname = String(r.vendor_name ?? "");
      const max1 = Math.round(num(r.max_1) * 100) / 100;
      const max2 = Math.round(num(r.max_2) * 100) / 100;
      const max1Row = num(r.max1_row_index);
      const max1Tx = String(r.max1_tx_id ?? "");
      const max2Tx = String(r.max2_tx_id ?? "");

      rsfVendors.push({
        vendor_name: vname,
        norm_vendor: String(r.norm_vendor ?? ""),
        tx_count: num(r.tx_count),
        vendor_total: Math.round(num(r.vendor_total) * 100) / 100,
        max_1: max1,
        max_2: max2,
        rsf: rsfRounded,
        flagged,
        max_1_tx_id: max1Tx,
        max_2_tx_id: max2Tx,
      });

      if (flagged) {
        findings.push({
          row_index: max1Row,
          rule_id: this.rule_id,
          rule_name: this.rule_name,
          points: this.score_weight,
          evidence:
            `Relative Size Factor (RSF) of ${rsfRounded.toFixed(2)}x exceeds ${threshold.toFixed(1)}x threshold for vendor '${vname}': ` +
            `largest transaction (${max1Tx}: $${max1.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) vs ` +
            `second-largest (${max2Tx}: $${max2.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`,
          details: {
            vendor_name: vname,
            rsf: rsfRounded,
            threshold,
            max_1: max1,
            max_2: max2,
            max_1_tx_id: max1Tx,
            max_2_tx_id: max2Tx,
          },
        });
      }
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: {
        rsf_vendors: rsfVendors.slice(0, 50),
        rsf_threshold: threshold,
        flagged_vendor_count: findings.length,
      },
    };
  }
}

export class BenfordFirstTwoRule implements BaseRule {
  rule_id = "BENFORD_FIRST_TWO";
  rule_name = "Benford's Law First-Two Digits";
  score_weight = 0;

  static CHI_SQUARE_CRITICAL_005 = 112.02;
  static Z_CRITICAL_001 = 2.576;

  async execute(
    conn: DuckDbSession,
    tableName: string,
    _params: Record<string, any>
  ): Promise<RuleExecutionResult> {
    const distRows = await conn.queryAll(`
      WITH two_d AS (
        SELECT
          TRY_CAST(LEFT(LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'), 2) AS INTEGER) AS two_digits
        FROM ${tableName}
        WHERE ABS(amount) >= 10
      )
      SELECT two_digits, COUNT(*) AS obs_count
      FROM two_d
      WHERE two_digits BETWEEN 10 AND 99
      GROUP BY two_digits
      ORDER BY two_digits
    `);

    const counts: Record<number, number> = {};
    for (let d = 10; d <= 99; d++) counts[d] = 0;
    for (const r of distRows) counts[num(r.two_digits)] = num(r.obs_count);
    const totalN = Object.values(counts).reduce((a, b) => a + b, 0);

    const digitsSummary: Record<string, any>[] = [];
    let chiSquare = 0.0;
    let madSum = 0.0;
    const spikeDigits: number[] = [];

    for (let d = 10; d <= 99; d++) {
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
      const isSpike =
        totalN >= 100 && obsCount >= 5 && zStat > BenfordFirstTwoRule.Z_CRITICAL_001 && obsProb > expectedProb;
      if (isSpike) spikeDigits.push(d);

      digitsSummary.push({
        digits: String(d),
        observed_count: obsCount,
        observed_pct: Math.round(obsProb * 100000) / 1000,
        expected_pct: Math.round(expectedProb * 100000) / 1000,
        expected_count: Math.round(expectedCount * 100) / 100,
        deviation_pct: Math.round((obsProb - expectedProb) * 100000) / 1000,
        z_stat: Math.round(zStat * 100) / 100,
        is_spike: isSpike,
      });
    }

    const mad = totalN > 0 ? madSum / 90.0 : 0.0;
    const isAbnormal =
      totalN >= 100 &&
      (chiSquare > BenfordFirstTwoRule.CHI_SQUARE_CRITICAL_005 || mad > 0.0022 || spikeDigits.length > 0);

    const findings: RuleFinding[] = [];
    if (spikeDigits.length > 0) {
      const digitsCsv = spikeDigits.join(",");
      const flaggedRows = await conn.queryAll(`
        WITH row_two AS (
          SELECT
            row_index,
            amount,
            TRY_CAST(LEFT(LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'), 2) AS INTEGER) AS two_digits
          FROM ${tableName}
          WHERE ABS(amount) >= 10
        )
        SELECT row_index, amount, two_digits
        FROM row_two
        WHERE two_digits IN (${digitsCsv})
        ORDER BY row_index
      `);

      for (const r of flaggedRows) {
        const td = num(r.two_digits);
        const st = digitsSummary[td - 10];
        findings.push({
          row_index: num(r.row_index),
          rule_id: this.rule_id,
          rule_name: this.rule_name,
          points: 0,
          evidence:
            `First-two-digit Benford spike on prefix '${td}': observed ${st.observed_pct.toFixed(2)}% ` +
            `vs expected ${st.expected_pct.toFixed(2)}% (Z=${st.z_stat.toFixed(2)}, Chi2=${chiSquare.toFixed(2)}).`,
          details: {
            two_digits: td,
            observed_pct: st.observed_pct,
            expected_pct: st.expected_pct,
            z_stat: st.z_stat,
            chi_square: Math.round(chiSquare * 1000) / 1000,
          },
        });
      }
    }

    return {
      rule_id: this.rule_id,
      rule_name: this.rule_name,
      findings,
      metadata: {
        benford_first_two: {
          sample_size: totalN,
          chi_square: Math.round(chiSquare * 1000) / 1000,
          chi_square_critical: BenfordFirstTwoRule.CHI_SQUARE_CRITICAL_005,
          mad: Math.round(mad * 1000000) / 1000000,
          is_abnormal: isAbnormal,
          spike_digits: spikeDigits,
          digits: digitsSummary,
        },
      },
    };
  }
}
