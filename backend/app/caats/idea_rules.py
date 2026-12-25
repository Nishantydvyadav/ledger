from __future__ import annotations

import math
import re
from typing import Any

import duckdb

from app.caats.base import BaseRule, RuleFinding, RuleResult


def _safe_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


class GapDetectionRule(BaseRule):
    rule_id = "GAP_DETECTION"
    rule_name = "Sequence Gap Detection"
    score_weight = 0

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        requested_col = str(params.get("gap_sequence_column") or "invoice_no").strip()
        existing_cols = {
            r[1] for r in conn.execute(f"PRAGMA table_info('{table_name}')").fetchall()
        }
        if "gap_seq_raw" in existing_cols and requested_col not in existing_cols:
            col_expr = "gap_seq_raw"
        elif requested_col in existing_cols:
            col_expr = _safe_ident(requested_col)
        elif "invoice_no" in existing_cols:
            col_expr = "invoice_no"
            requested_col = "invoice_no"
        else:
            return RuleResult(
                rule_id=self.rule_id,
                findings=[],
                metadata={"gaps": [], "gap_column": requested_col, "total_missing": 0},
            )

        query = f"""
        WITH extracted AS (
            SELECT
                row_index,
                transaction_id,
                CAST({col_expr} AS VARCHAR) AS raw_key,
                TRY_CAST(REGEXP_EXTRACT(TRIM(CAST({col_expr} AS VARCHAR)), '(\\d+)$', 1) AS BIGINT) AS seq_num
            FROM {table_name}
            WHERE {col_expr} IS NOT NULL AND TRIM(CAST({col_expr} AS VARCHAR)) != ''
        ),
        dedup_seq AS (
            SELECT
                seq_num,
                MIN(row_index) AS first_row_index,
                FIRST(transaction_id ORDER BY row_index) AS first_tx_id,
                FIRST(raw_key ORDER BY row_index) AS sample_key
            FROM extracted
            WHERE seq_num IS NOT NULL
            GROUP BY seq_num
        ),
        ordered AS (
            SELECT
                seq_num,
                first_row_index,
                first_tx_id,
                sample_key,
                LAG(seq_num) OVER (ORDER BY seq_num) AS prev_seq,
                LAG(sample_key) OVER (ORDER BY seq_num) AS prev_key
            FROM dedup_seq
        ),
        gaps AS (
            SELECT
                prev_seq + 1 AS start_gap,
                seq_num - 1 AS end_gap,
                (seq_num - prev_seq - 1) AS missing_count,
                prev_key,
                sample_key AS next_key,
                first_row_index,
                first_tx_id
            FROM ordered
            WHERE prev_seq IS NOT NULL AND (seq_num - prev_seq) > 1
        )
        SELECT
            g.start_gap,
            g.end_gap,
            g.missing_count,
            g.prev_key,
            g.next_key,
            g.first_row_index,
            g.first_tx_id,
            (
                SELECT LIST(s.n ORDER BY s.n)
                FROM generate_series(g.start_gap, LEAST(g.end_gap, g.start_gap + 14)) AS s(n)
            ) AS sample_missing
        FROM gaps g
        ORDER BY g.start_gap
        """
        rows = conn.execute(query).fetchall()
        gaps_meta: list[dict[str, Any]] = []
        findings: list[RuleFinding] = []
        total_missing = 0

        for (
            start_gap,
            end_gap,
            missing_count,
            prev_key,
            next_key,
            first_row_index,
            first_tx_id,
            sample_missing,
        ) in rows:
            mc = int(missing_count)
            total_missing += mc
            gap_obj = {
                "column": requested_col,
                "start_gap": int(start_gap),
                "end_gap": int(end_gap),
                "missing_count": mc,
                "prev_key": prev_key,
                "next_key": next_key,
                "boundary_tx_id": first_tx_id,
                "sample_missing": [int(x) for x in (sample_missing or [])],
            }
            gaps_meta.append(gap_obj)
            evidence = (
                f"Sequence gap in '{requested_col}': {mc:,} missing number(s) from {int(start_gap)} to {int(end_gap)} "
                f"(between '{prev_key}' and '{next_key}')."
            )
            findings.append(
                RuleFinding(
                    row_index=int(first_row_index),
                    rule_id=self.rule_id,
                    rule_name=self.rule_name,
                    points=self.score_weight,
                    evidence=evidence,
                    details=gap_obj,
                )
            )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={
                "gaps": gaps_meta,
                "gap_column": requested_col,
                "gap_range_count": len(gaps_meta),
                "total_missing": total_missing,
            },
        )


class FuzzyDuplicateRule(BaseRule):
    rule_id = "FUZZY_DUPLICATE"
    rule_name = "Fuzzy Duplicate Match"
    score_weight = 25

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        threshold = float(params.get("fuzzy_similarity_threshold", 0.88))
        same_amount_only = bool(params.get("fuzzy_same_amount_only", False))

        amount_cond = "AND ROUND(a.amount, 2) = ROUND(b.amount, 2)" if same_amount_only else ""
        query = f"""
        WITH prepped AS (
            SELECT
                row_index,
                transaction_id,
                LOWER(TRIM(COALESCE(vendor_name, ''))) AS vend_clean,
                UPPER(TRIM(COALESCE(invoice_no, ''))) AS inv_clean,
                norm_vendor,
                norm_invoice_no,
                amount,
                LEFT(LOWER(REGEXP_REPLACE(COALESCE(vendor_name, ''), '[^a-zA-Z0-9]', '', 'g')), 2) AS v_block,
                LEFT(UPPER(REGEXP_REPLACE(COALESCE(invoice_no, ''), '[^a-zA-Z0-9]', '', 'g')), 3) AS i_block
            FROM {table_name}
            WHERE TRIM(COALESCE(vendor_name, '')) != ''
              AND TRIM(COALESCE(invoice_no, '')) != ''
        ),
        pairs AS (
            SELECT
                a.row_index AS row_a,
                b.row_index AS row_b,
                a.transaction_id AS tx_a,
                b.transaction_id AS tx_b,
                a.vend_clean AS vend_a,
                b.vend_clean AS vend_b,
                a.inv_clean AS inv_a,
                b.inv_clean AS inv_b,
                a.norm_vendor AS nv_a,
                b.norm_vendor AS nv_b,
                a.amount AS amt_a,
                b.amount AS amt_b,
                jaro_winkler_similarity(a.vend_clean, b.vend_clean) AS vend_sim,
                jaro_winkler_similarity(a.inv_clean, b.inv_clean) AS inv_sim,
                levenshtein(a.vend_clean, b.vend_clean) AS vend_lev,
                levenshtein(a.inv_clean, b.inv_clean) AS inv_lev
            FROM prepped a
            JOIN prepped b
              ON a.row_index < b.row_index
             AND (a.v_block = b.v_block OR a.i_block = b.i_block)
             {amount_cond}
            WHERE NOT (
                a.norm_vendor = b.norm_vendor
                AND a.norm_invoice_no = b.norm_invoice_no
                AND ROUND(a.amount, 2) = ROUND(b.amount, 2)
            )
        )
        SELECT
            row_a,
            row_b,
            tx_a,
            tx_b,
            vend_a,
            vend_b,
            inv_a,
            inv_b,
            amt_a,
            amt_b,
            vend_sim,
            inv_sim,
            (vend_sim + inv_sim) / 2.0 AS combined_sim,
            vend_lev,
            inv_lev
        FROM pairs
        WHERE vend_sim >= {threshold}
          AND inv_sim >= {threshold}
          AND (
              nv_a != nv_b
              OR (
                  inv_lev <= 2
                  AND ROUND(amt_a, 2) = ROUND(amt_b, 2)
              )
          )
        ORDER BY combined_sim DESC, row_a, row_b
        LIMIT 2000
        """
        pair_rows = conn.execute(query).fetchall()
        matches_by_row: dict[int, list[dict[str, Any]]] = {}
        clusters_meta: list[dict[str, Any]] = []

        for (
            row_a,
            row_b,
            tx_a,
            tx_b,
            vend_a,
            vend_b,
            inv_a,
            inv_b,
            amt_a,
            amt_b,
            vend_sim,
            inv_sim,
            combined_sim,
            vend_lev,
            inv_lev,
        ) in pair_rows:
            pair_info = {
                "pair_transactions": [tx_a, tx_b],
                "similarity_score": round(float(combined_sim), 4),
                "vendor_similarity": round(float(vend_sim), 4),
                "invoice_similarity": round(float(inv_sim), 4),
                "vendor_levenshtein": int(vend_lev),
                "invoice_levenshtein": int(inv_lev),
                "vendors": [vend_a, vend_b],
                "invoices": [inv_a, inv_b],
                "amounts": [float(amt_a), float(amt_b)],
            }
            clusters_meta.append(pair_info)
            matches_by_row.setdefault(int(row_a), []).append({"partner": tx_b, **pair_info})
            matches_by_row.setdefault(int(row_b), []).append({"partner": tx_a, **pair_info})

        findings: list[RuleFinding] = []
        for row_idx, match_list in sorted(matches_by_row.items()):
            best = max(match_list, key=lambda m: m["similarity_score"])
            partners = ", ".join(m["partner"] for m in match_list[:4])
            evidence = (
                f"Fuzzy match with {partners} (similarity={best['similarity_score'] * 100:.1f}%, "
                f"vendor JW={best['vendor_similarity']:.3f} / lev={best['vendor_levenshtein']}, "
                f"invoice JW={best['invoice_similarity']:.3f} / lev={best['invoice_levenshtein']})."
            )
            findings.append(
                RuleFinding(
                    row_index=row_idx,
                    rule_id=self.rule_id,
                    rule_name=self.rule_name,
                    points=self.score_weight,
                    evidence=evidence,
                    details={
                        "similarity_score": best["similarity_score"],
                        "threshold": threshold,
                        "same_amount_only": same_amount_only,
                        "matches": match_list[:5],
                    },
                )
            )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={
                "fuzzy_clusters": clusters_meta[:200],
                "similarity_threshold": threshold,
                "same_amount_only": same_amount_only,
                "match_count": len(clusters_meta),
            },
        )


class StratificationAgingRule(BaseRule):
    rule_id = "STRATIFICATION_AGING"
    rule_name = "Stratification & Aging Analysis"
    score_weight = 0

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        raw_bands = params.get("stratification_bands") or [1000.0, 10000.0, 50000.0, 100000.0]
        cutoffs = sorted({float(x) for x in raw_bands if float(x) > 0})
        if not cutoffs:
            cutoffs = [1000.0, 10000.0, 50000.0, 100000.0]

        def _fmt_k(v: float) -> str:
            if v >= 1000 and v % 1000 == 0:
                return f"${int(v // 1000)}k"
            return f"${v:,.0f}"

        case_parts: list[str] = []
        band_meta: list[tuple[int, str, float, float | None]] = []
        prev = 0.0
        for idx, c in enumerate(cutoffs):
            label = f"{_fmt_k(prev)}–{_fmt_k(c)}"
            cond = f"ABS(amount) < {c}" if idx == 0 else f"ABS(amount) >= {prev} AND ABS(amount) < {c}"
            case_parts.append(f"WHEN {cond} THEN {idx}")
            band_meta.append((idx, label, prev, c))
            prev = c

        last_idx = len(cutoffs)
        last_label = f"{_fmt_k(prev)}+"
        case_parts.append(f"ELSE {last_idx}")
        band_meta.append((last_idx, last_label, prev, None))

        strat_sql = f"""
        WITH banded AS (
            SELECT
                CASE {' '.join(case_parts)} END AS band_idx,
                ABS(amount) AS abs_amt
            FROM {table_name}
        ),
        totals AS (
            SELECT COUNT(*) AS tot_cnt, COALESCE(SUM(abs_amt), 0.0) AS tot_val FROM banded
        )
        SELECT
            b.band_idx,
            COUNT(*) AS cnt,
            COALESCE(SUM(b.abs_amt), 0.0) AS val,
            t.tot_cnt,
            t.tot_val
        FROM banded b, totals t
        GROUP BY b.band_idx, t.tot_cnt, t.tot_val
        ORDER BY b.band_idx
        """
        strat_rows = {int(r[0]): r for r in conn.execute(strat_sql).fetchall()}
        tot_cnt = max(1, sum(int(r[1]) for r in strat_rows.values()))
        tot_val = sum(float(r[2]) for r in strat_rows.values())

        stratification: list[dict[str, Any]] = []
        for idx, label, min_v, max_v in band_meta:
            r = strat_rows.get(idx)
            cnt = int(r[1]) if r else 0
            val = round(float(r[2]), 2) if r else 0.0
            stratification.append(
                {
                    "band": label,
                    "min_val": min_v,
                    "max_val": max_v,
                    "count": cnt,
                    "total_value": val,
                    "pct_of_count": round((cnt / tot_cnt) * 100.0, 2) if tot_cnt else 0.0,
                    "pct_of_value": round((val / tot_val) * 100.0, 2) if tot_val > 0 else 0.0,
                }
            )

        # Date Aging
        as_of = params.get("aging_as_of_date")
        if not as_of:
            max_dt_row = conn.execute(f"SELECT MAX(CAST(tx_timestamp AS DATE)) FROM {table_name}").fetchone()
            as_of = str(max_dt_row[0]) if max_dt_row and max_dt_row[0] is not None else "CURRENT_DATE"
            as_of_sql = f"CAST('{as_of}' AS DATE)" if as_of != "CURRENT_DATE" else "CURRENT_DATE"
            as_of_display = as_of
        else:
            as_of_clean = re.sub(r"[^0-9-]", "", str(as_of))[:10]
            as_of_sql = f"TRY_CAST('{as_of_clean}' AS DATE)"
            as_of_display = as_of_clean

        aging_sql = f"""
        WITH aged AS (
            SELECT
                CASE
                    WHEN tx_timestamp IS NULL THEN 5
                    WHEN DATE_DIFF('day', CAST(tx_timestamp AS DATE), {as_of_sql}) < 0 THEN 4
                    WHEN DATE_DIFF('day', CAST(tx_timestamp AS DATE), {as_of_sql}) <= 30 THEN 0
                    WHEN DATE_DIFF('day', CAST(tx_timestamp AS DATE), {as_of_sql}) <= 60 THEN 1
                    WHEN DATE_DIFF('day', CAST(tx_timestamp AS DATE), {as_of_sql}) <= 90 THEN 2
                    ELSE 3
                END AS bucket_idx,
                ABS(amount) AS abs_amt
            FROM {table_name}
        )
        SELECT
            bucket_idx,
            COUNT(*) AS cnt,
            COALESCE(SUM(abs_amt), 0.0) AS val
        FROM aged
        GROUP BY bucket_idx
        ORDER BY bucket_idx
        """
        aging_rows = {int(r[0]): r for r in conn.execute(aging_sql).fetchall()}
        aging_buckets = [
            (0, "0–30 Days"),
            (1, "31–60 Days"),
            (2, "61–90 Days"),
            (3, "90+ Days"),
            (4, "Future Dated"),
            (5, "Unparsed Date"),
        ]
        aging_tot_cnt = max(1, sum(int(r[1]) for r in aging_rows.values()))
        aging_tot_val = sum(float(r[2]) for r in aging_rows.values())

        aging: list[dict[str, Any]] = []
        for b_idx, b_label in aging_buckets:
            r = aging_rows.get(b_idx)
            cnt = int(r[1]) if r else 0
            val = round(float(r[2]), 2) if r else 0.0
            if b_idx in (4, 5) and cnt == 0:
                continue
            aging.append(
                {
                    "bucket": b_label,
                    "count": cnt,
                    "total_value": val,
                    "pct_of_count": round((cnt / aging_tot_cnt) * 100.0, 2) if aging_tot_cnt else 0.0,
                    "pct_of_value": round((val / aging_tot_val) * 100.0, 2) if aging_tot_val > 0 else 0.0,
                }
            )

        return RuleResult(
            rule_id=self.rule_id,
            findings=[],
            metadata={
                "stratification": stratification,
                "aging": aging,
                "aging_as_of_date": as_of_display,
            },
        )


class RelativeSizeFactorRule(BaseRule):
    rule_id = "RELATIVE_SIZE_FACTOR"
    rule_name = "Relative Size Factor (RSF)"
    score_weight = 20

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        threshold = float(params.get("rsf_threshold", 5.0))

        query = f"""
        WITH ranked AS (
            SELECT
                row_index,
                transaction_id,
                norm_vendor,
                COALESCE(NULLIF(vendor_name, ''), norm_vendor) AS display_vendor,
                ABS(amount) AS abs_amt,
                ROW_NUMBER() OVER (
                    PARTITION BY norm_vendor
                    ORDER BY ABS(amount) DESC, row_index ASC
                ) AS rn,
                COUNT(*) OVER (PARTITION BY norm_vendor) AS tx_count,
                SUM(ABS(amount)) OVER (PARTITION BY norm_vendor) AS vendor_total
            FROM {table_name}
            WHERE norm_vendor != '' AND ABS(amount) > 0
        ),
        top2 AS (
            SELECT
                norm_vendor,
                MAX(display_vendor) AS vendor_name,
                MAX(CASE WHEN rn = 1 THEN row_index END) AS max1_row_index,
                MAX(CASE WHEN rn = 1 THEN transaction_id END) AS max1_tx_id,
                MAX(CASE WHEN rn = 1 THEN abs_amt END) AS max_1,
                MAX(CASE WHEN rn = 2 THEN abs_amt END) AS max_2,
                MAX(CASE WHEN rn = 2 THEN transaction_id END) AS max2_tx_id,
                MAX(tx_count) AS tx_count,
                MAX(vendor_total) AS vendor_total
            FROM ranked
            WHERE rn <= 2
            GROUP BY norm_vendor
        )
        SELECT
            norm_vendor,
            vendor_name,
            max1_row_index,
            max1_tx_id,
            max_1,
            max_2,
            max2_tx_id,
            tx_count,
            vendor_total,
            CASE
                WHEN max_2 IS NOT NULL AND max_2 > 0 THEN max_1 / max_2
                ELSE NULL
            END AS rsf
        FROM top2
        WHERE max_2 IS NOT NULL AND max_2 > 0
        ORDER BY rsf DESC
        """
        rows = conn.execute(query).fetchall()
        findings: list[RuleFinding] = []
        rsf_vendors: list[dict[str, Any]] = []

        for (
            norm_vendor,
            vendor_name,
            max1_row_index,
            max1_tx_id,
            max_1,
            max_2,
            max2_tx_id,
            tx_count,
            vendor_total,
            rsf,
        ) in rows:
            rsf_val = round(float(rsf), 2)
            flagged = rsf_val >= threshold
            item = {
                "vendor": vendor_name,
                "norm_vendor": norm_vendor,
                "max1_tx_id": max1_tx_id,
                "max_1": round(float(max_1), 2),
                "max2_tx_id": max2_tx_id,
                "max_2": round(float(max_2), 2),
                "rsf": rsf_val,
                "tx_count": int(tx_count),
                "vendor_total": round(float(vendor_total), 2),
                "flagged": flagged,
            }
            if len(rsf_vendors) < 50:
                rsf_vendors.append(item)

            if flagged:
                evidence = (
                    f"Vendor '{vendor_name}' largest transaction ${float(max_1):,.2f} is {rsf_val:.2f}x "
                    f"its second-largest ${float(max_2):,.2f} ({max2_tx_id}), exceeding RSF threshold {threshold:.1f}x."
                )
                findings.append(
                    RuleFinding(
                        row_index=int(max1_row_index),
                        rule_id=self.rule_id,
                        rule_name=self.rule_name,
                        points=self.score_weight,
                        evidence=evidence,
                        details=item,
                    )
                )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={
                "rsf_vendors": rsf_vendors,
                "rsf_threshold": threshold,
                "flagged_vendor_count": len(findings),
            },
        )


class BenfordFirstTwoRule(BaseRule):
    rule_id = "BENFORD_FIRST_TWO"
    rule_name = "Benford's Law First-Two Digits"
    score_weight = 0

    CHI_SQUARE_CRITICAL_005 = 112.02  # df = 89, alpha = 0.05
    Z_CRITICAL_001 = 2.576

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        query = f"""
        WITH valid_amounts AS (
            SELECT
                row_index,
                TRY_CAST(
                    LEFT(
                        LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'),
                        2
                    ) AS INTEGER
                ) AS two_digits
            FROM {table_name}
            WHERE ABS(amount) >= 10
        )
        SELECT two_digits, COUNT(*) AS obs_count
        FROM valid_amounts
        WHERE two_digits BETWEEN 10 AND 99
        GROUP BY two_digits
        ORDER BY two_digits
        """
        counts = {d: 0 for d in range(10, 100)}
        for d, cnt in conn.execute(query).fetchall():
            counts[int(d)] = int(cnt)

        total_n = sum(counts.values())
        digits_data: list[dict[str, Any]] = []
        chi_square = 0.0
        mad_sum = 0.0
        spike_digits: set[int] = set()

        for d in range(10, 100):
            expected_prob = math.log10(1.0 + 1.0 / d)
            obs_count = counts[d]
            obs_prob = (obs_count / total_n) if total_n > 0 else 0.0
            expected_count = expected_prob * total_n

            if expected_count > 0:
                chi_square += ((obs_count - expected_count) ** 2) / expected_count
                denom = math.sqrt((expected_prob * (1.0 - expected_prob)) / total_n)
                z_stat = (obs_prob - expected_prob) / denom if denom > 0 else 0.0
            else:
                z_stat = 0.0

            mad_sum += abs(obs_prob - expected_prob)
            is_spike = total_n >= 100 and obs_count >= 5 and z_stat > self.Z_CRITICAL_001 and obs_prob > expected_prob
            if is_spike:
                spike_digits.add(d)

            digits_data.append(
                {
                    "digits": d,
                    "observed_count": obs_count,
                    "observed_pct": round(obs_prob * 100.0, 3),
                    "expected_pct": round(expected_prob * 100.0, 3),
                    "expected_count": round(expected_count, 2),
                    "deviation_pct": round((obs_prob - expected_prob) * 100.0, 3),
                    "z_stat": round(z_stat, 2),
                    "is_spike": is_spike,
                }
            )

        mad = (mad_sum / 90.0) if total_n > 0 else 0.0
        is_abnormal = total_n >= 100 and (chi_square > self.CHI_SQUARE_CRITICAL_005 or mad > 0.0022 or len(spike_digits) > 0)

        findings: list[RuleFinding] = []
        if spike_digits:
            digits_csv = ",".join(str(d) for d in sorted(spike_digits))
            row_query = f"""
            SELECT
                row_index,
                amount,
                TRY_CAST(
                    LEFT(
                        LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'),
                        2
                    ) AS INTEGER
                ) AS two_digits
            FROM {table_name}
            WHERE ABS(amount) >= 10
              AND TRY_CAST(
                    LEFT(
                        LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'),
                        2
                    ) AS INTEGER
                ) IN ({digits_csv})
            ORDER BY row_index
            """
            lookup = {item["digits"]: item for item in digits_data}
            for row_index, amt, d in conn.execute(row_query).fetchall():
                d_info = lookup[int(d)]
                evidence = (
                    f"Leading two digits '{int(d)}' show a statistically significant Benford spike: "
                    f"{d_info['observed_pct']:.2f}% observed vs {d_info['expected_pct']:.2f}% expected "
                    f"(Z={d_info['z_stat']}, count={d_info['observed_count']})."
                )
                findings.append(
                    RuleFinding(
                        row_index=int(row_index),
                        rule_id=self.rule_id,
                        rule_name=self.rule_name,
                        points=self.score_weight,
                        evidence=evidence,
                        details={
                            "two_digits": int(d),
                            "observed_pct": d_info["observed_pct"],
                            "expected_pct": d_info["expected_pct"],
                            "z_stat": d_info["z_stat"],
                        },
                    )
                )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={
                "benford_first_two": {
                    "sample_size": total_n,
                    "chi_square": round(chi_square, 2),
                    "chi_square_critical": self.CHI_SQUARE_CRITICAL_005,
                    "mad": round(mad, 5),
                    "is_abnormal": is_abnormal,
                    "spike_digits": sorted(spike_digits),
                    "digits": digits_data,
                }
            },
        )
