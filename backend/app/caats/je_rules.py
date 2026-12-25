from __future__ import annotations

from typing import Any

import duckdb

from app.caats.base import BaseRule, RuleFinding, RuleResult


class RareAccountPairRule(BaseRule):
    rule_id = "RARE_ACCOUNT_PAIR"
    rule_name = "Rare Debit/Credit Account Pairing"
    score_weight = 20

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        cols = {r[0] for r in conn.execute(f"DESCRIBE {table_name}").fetchall()}
        if "debit_account" not in cols or "credit_account" not in cols:
            return RuleResult(rule_id=self.rule_id, findings=[], metadata={"rare_pairs": []})

        max_pct = float(params.get("rare_pair_max_pct", 0.005))
        max_count = int(params.get("rare_pair_max_count", 2))

        pair_sql = f"""
        WITH valid_je AS (
            SELECT
                row_index,
                transaction_id,
                TRIM(debit_account) AS dr_acct,
                TRIM(credit_account) AS cr_acct,
                ABS(amount) AS abs_amt
            FROM {table_name}
            WHERE COALESCE(TRIM(debit_account), '') != ''
              AND COALESCE(TRIM(credit_account), '') != ''
        ),
        pair_stats AS (
            SELECT
                dr_acct,
                cr_acct,
                COUNT(*) AS pair_count,
                SUM(abs_amt) AS total_amount,
                SUM(COUNT(*)) OVER () AS total_entries
            FROM valid_je
            GROUP BY dr_acct, cr_acct
        )
        SELECT
            dr_acct,
            cr_acct,
            pair_count,
            total_entries,
            CAST(pair_count AS DOUBLE) / NULLIF(total_entries, 0) AS pair_pct,
            total_amount
        FROM pair_stats
        WHERE total_entries >= 5
          AND (
              (CAST(pair_count AS DOUBLE) / NULLIF(total_entries, 0)) < ?
              OR pair_count <= ?
          )
        ORDER BY pair_count ASC, total_amount DESC
        LIMIT 25
        """
        rare_pairs_raw = conn.execute(pair_sql, [max_pct, max_count]).fetchall()
        rare_pairs_meta: list[dict[str, Any]] = []
        rare_set: set[tuple[str, str]] = set()
        pair_lookup: dict[tuple[str, str], tuple[int, int, float]] = {}

        for dr, cr, cnt, total_n, pct, tot_amt in rare_pairs_raw:
            pct_val = float(pct or 0.0)
            rare_set.add((str(dr), str(cr)))
            pair_lookup[(str(dr), str(cr))] = (int(cnt), int(total_n), pct_val)
            rare_pairs_meta.append(
                {
                    "debit_account": str(dr),
                    "credit_account": str(cr),
                    "count": int(cnt),
                    "total_entries": int(total_n),
                    "pct": round(pct_val * 100.0, 3),
                    "total_amount": round(float(tot_amt or 0.0), 2),
                }
            )

        findings: list[RuleFinding] = []
        if rare_set:
            rows_sql = f"""
            SELECT row_index, TRIM(debit_account), TRIM(credit_account), amount
            FROM {table_name}
            WHERE COALESCE(TRIM(debit_account), '') != ''
              AND COALESCE(TRIM(credit_account), '') != ''
            ORDER BY row_index
            """
            for r_idx, dr, cr, amt in conn.execute(rows_sql).fetchall():
                key = (str(dr), str(cr))
                if key in pair_lookup:
                    cnt, tot_n, pct_val = pair_lookup[key]
                    findings.append(
                        RuleFinding(
                            row_index=int(r_idx),
                            rule_id=self.rule_id,
                            rule_name=self.rule_name,
                            points=self.score_weight,
                            evidence=(
                                f"Unusual account pairing Debit '{dr}' / Credit '{cr}' occurs only {cnt} time(s) "
                                f"({pct_val * 100.0:.2f}% of {tot_n} journal entries)."
                            ),
                            details={
                                "debit_account": dr,
                                "credit_account": cr,
                                "pair_count": cnt,
                                "pair_pct": round(pct_val * 100.0, 3),
                                "amount": float(amt or 0.0),
                            },
                        )
                    )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={"rare_pairs": rare_pairs_meta},
        )


class PeriodEndCutoffRule(BaseRule):
    rule_id = "PERIOD_END_CUTOFF"
    rule_name = "Period-End Cut-Off Entry"
    score_weight = 15

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        cols = {r[0] for r in conn.execute(f"DESCRIBE {table_name}").fetchall()}
        has_entry_type = "entry_type" in cols
        cutoff_days = max(1, min(31, int(params.get("cutoff_days", 3))))
        fy_end_month = max(1, min(12, int(params.get("fiscal_year_end_month", 12))))

        entry_expr = "COALESCE(TRIM(entry_type), '')" if has_entry_type else "''"

        # Determine high-value threshold (P75 or $5,000 minimum) so non-manual high-value cutoff postings are caught cleanly
        hv_row = conn.execute(
            f"SELECT COALESCE(PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY ABS(amount)), 5000.0) FROM {table_name}"
        ).fetchone()
        hv_cutoff = max(5000.0, float(hv_row[0] or 5000.0)) if hv_row else 5000.0

        # Period-end anchor: last day of fiscal_year_end_month in each tx's year (plus new period start right after)
        query = f"""
        WITH dated AS (
            SELECT
                row_index,
                transaction_id,
                amount,
                CAST(tx_timestamp AS DATE) AS tx_d,
                {entry_expr} AS entry_t,
                LAST_DAY(MAKE_DATE(EXTRACT('year' FROM tx_timestamp)::INT, {fy_end_month}, 1)) AS same_yr_end,
                LAST_DAY(MAKE_DATE((EXTRACT('year' FROM tx_timestamp) - 1)::INT, {fy_end_month}, 1)) AS prev_yr_end
            FROM {table_name}
            WHERE tx_timestamp IS NOT NULL
        ),
        windows AS (
            SELECT
                row_index,
                transaction_id,
                amount,
                tx_d,
                entry_t,
                DATE_DIFF('day', tx_d, same_yr_end) AS days_before_end,
                DATE_DIFF('day', prev_yr_end, tx_d) AS days_after_prev_end
            FROM dated
        ),
        flagged_base AS (
            SELECT
                row_index,
                transaction_id,
                amount,
                tx_d,
                entry_t,
                CASE
                    WHEN days_before_end BETWEEN 0 AND {cutoff_days - 1} THEN -days_before_end
                    WHEN days_after_prev_end BETWEEN 1 AND {cutoff_days} THEN days_after_prev_end
                    ELSE NULL
                END AS cutoff_offset_days,
                (
                    LOWER(entry_t) LIKE '%manual%'
                    OR LOWER(entry_t) LIKE '%adj%'
                    OR LOWER(entry_t) LIKE '%je%'
                ) AS is_manual
            FROM windows
        )
        SELECT
            row_index,
            transaction_id,
            amount,
            CAST(tx_d AS VARCHAR) AS tx_date_s,
            entry_t,
            cutoff_offset_days,
            is_manual
        FROM flagged_base
        WHERE cutoff_offset_days IS NOT NULL
          AND (is_manual OR ABS(amount) >= {hv_cutoff})
        ORDER BY row_index
        """
        findings: list[RuleFinding] = []
        for r_idx, tx_id, amt, tx_d_s, entry_t, offset_days, is_manual in conn.execute(query).fetchall():
            off = int(offset_days)
            pos_desc = "on period-end close date" if off == 0 else (
                f"{abs(off)} day(s) before period-end" if off < 0 else f"{off} day(s) into new period"
            )
            tag = f"Manual/Adjusting entry ({entry_t})" if is_manual and entry_t else "High-value cutoff entry"
            findings.append(
                RuleFinding(
                    row_index=int(r_idx),
                    rule_id=self.rule_id,
                    rule_name=self.rule_name,
                    points=self.score_weight,
                    evidence=(
                        f"{tag} posted {pos_desc} ({tx_d_s}) for ${float(amt or 0.0):,.2f}, "
                        f"within ±{cutoff_days}-day cut-off window."
                    ),
                    details={
                        "tx_date": tx_d_s,
                        "offset_days": off,
                        "is_manual": bool(is_manual),
                        "entry_type": entry_t or None,
                        "cutoff_days": cutoff_days,
                    },
                )
            )

        # Build timeline histogram around fiscal year-end (-7d to +5d)
        timeline_sql = f"""
        WITH dated AS (
            SELECT
                amount,
                CAST(tx_timestamp AS DATE) AS tx_d,
                LAST_DAY(MAKE_DATE(EXTRACT('year' FROM tx_timestamp)::INT, {fy_end_month}, 1)) AS same_yr_end,
                LAST_DAY(MAKE_DATE((EXTRACT('year' FROM tx_timestamp) - 1)::INT, {fy_end_month}, 1)) AS prev_yr_end
            FROM {table_name}
            WHERE tx_timestamp IS NOT NULL
        ),
        offsets AS (
            SELECT
                amount,
                CASE
                    WHEN DATE_DIFF('day', tx_d, same_yr_end) BETWEEN 0 AND 7 THEN -DATE_DIFF('day', tx_d, same_yr_end)
                    WHEN DATE_DIFF('day', prev_yr_end, tx_d) BETWEEN 1 AND 5 THEN DATE_DIFF('day', prev_yr_end, tx_d)
                    ELSE NULL
                END AS day_offset
            FROM dated
        )
        SELECT
            day_offset,
            COUNT(*) AS tx_count,
            ROUND(SUM(ABS(amount)), 2) AS total_amount
        FROM offsets
        WHERE day_offset IS NOT NULL
        GROUP BY day_offset
        ORDER BY day_offset
        """
        timeline_map = {int(r[0]): {"count": int(r[1]), "total_amount": float(r[2] or 0.0)} for r in conn.execute(timeline_sql).fetchall()}
        timeline_meta: list[dict[str, Any]] = []
        for off in range(-7, 6):
            label = "Period End" if off == 0 else (f"YE {off}d" if off < 0 else f"New +{off}d")
            info = timeline_map.get(off, {"count": 0, "total_amount": 0.0})
            in_window = (-cutoff_days + 1) <= off <= cutoff_days
            timeline_meta.append(
                {
                    "offset": off,
                    "label": label,
                    "count": info["count"],
                    "total_amount": info["total_amount"],
                    "in_cutoff_window": in_window,
                }
            )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={"cutoff_timeline": timeline_meta},
        )
