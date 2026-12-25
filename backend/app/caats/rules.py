from __future__ import annotations

import math
from typing import Any

import duckdb

from app.caats.base import BaseRule, RuleFinding, RuleResult


class DuplicateInvoiceRule(BaseRule):
    rule_id = "DUPLICATE_INVOICE"
    rule_name = "Duplicate Invoice"
    score_weight = 40

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        query = f"""
        WITH dup_groups AS (
            SELECT
                norm_vendor,
                norm_invoice_no,
                ROUND(amount, 2) AS rounded_amount,
                COUNT(*) AS dup_count,
                LIST(transaction_id ORDER BY row_index) AS tx_ids,
                LIST(invoice_no ORDER BY row_index) AS raw_invoices
            FROM {table_name}
            WHERE norm_vendor != '' AND norm_invoice_no != ''
            GROUP BY norm_vendor, norm_invoice_no, ROUND(amount, 2)
            HAVING COUNT(*) > 1
        )
        SELECT
            t.row_index,
            t.transaction_id,
            t.vendor_name,
            t.invoice_no,
            t.norm_vendor,
            t.norm_invoice_no,
            g.rounded_amount,
            g.dup_count,
            g.tx_ids,
            g.raw_invoices
        FROM {table_name} t
        JOIN dup_groups g
          ON t.norm_vendor = g.norm_vendor
         AND t.norm_invoice_no = g.norm_invoice_no
         AND ROUND(t.amount, 2) = g.rounded_amount
        ORDER BY t.row_index
        """
        rows = conn.execute(query).fetchall()
        findings: list[RuleFinding] = []
        for (
            row_index,
            tx_id,
            vendor_name,
            invoice_no,
            norm_vendor,
            norm_inv,
            rounded_amt,
            dup_count,
            tx_ids,
            raw_invoices,
        ) in rows:
            siblings = [tid for tid in tx_ids if tid != tx_id]
            sibling_preview = ", ".join(siblings[:5]) + ("..." if len(siblings) > 5 else "")
            evidence = (
                f"Matched {dup_count}x on normalized key ({norm_vendor} | {norm_inv} | ${rounded_amt:,.2f}). "
                f"Matching transactions: {sibling_preview}."
            )
            findings.append(
                RuleFinding(
                    row_index=int(row_index),
                    rule_id=self.rule_id,
                    rule_name=self.rule_name,
                    points=self.score_weight,
                    evidence=evidence,
                    details={
                        "normalized_vendor": norm_vendor,
                        "normalized_invoice_no": norm_inv,
                        "raw_invoice_no": invoice_no,
                        "rounded_amount": float(rounded_amt),
                        "cluster_size": int(dup_count),
                        "matching_transaction_ids": list(tx_ids),
                        "raw_invoice_variants": list(set(str(x) for x in raw_invoices if x)),
                    },
                )
            )
        return RuleResult(rule_id=self.rule_id, findings=findings)


class BenfordLawRule(BaseRule):
    rule_id = "BENFORD_ANOMALY"
    rule_name = "Benford's Law Deviation"
    score_weight = 0

    CHI_SQUARE_CRITICAL_005 = 15.507  # df = 8, alpha = 0.05
    MAD_NONCONFORMITY = 0.015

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
                ABS(amount) AS abs_amt,
                TRY_CAST(
                    LEFT(
                        LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'),
                        1
                    ) AS INTEGER
                ) AS first_digit
            FROM {table_name}
            WHERE ABS(amount) >= 10
        )
        SELECT
            first_digit,
            COUNT(*) AS obs_count
        FROM valid_amounts
        WHERE first_digit BETWEEN 1 AND 9
        GROUP BY first_digit
        ORDER BY first_digit
        """
        digit_counts = {d: 0 for d in range(1, 10)}
        for digit, cnt in conn.execute(query).fetchall():
            digit_counts[int(digit)] = int(cnt)

        total_n = sum(digit_counts.values())
        digits_data: list[dict[str, Any]] = []
        chi_square = 0.0
        mad_sum = 0.0
        anomalous_digits: set[int] = set()

        for d in range(1, 10):
            expected_prob = math.log10(1.0 + 1.0 / d)
            obs_count = digit_counts[d]
            obs_prob = (obs_count / total_n) if total_n > 0 else 0.0
            expected_count = expected_prob * total_n

            if expected_count > 0:
                chi_square += ((obs_count - expected_count) ** 2) / expected_count
                denom = math.sqrt((expected_prob * (1.0 - expected_prob)) / total_n)
                z_stat = (obs_prob - expected_prob) / denom if denom > 0 else 0.0
            else:
                z_stat = 0.0

            mad_sum += abs(obs_prob - expected_prob)
            if total_n >= 50 and z_stat > 2.576 and obs_prob > expected_prob:
                anomalous_digits.add(d)

            digits_data.append(
                {
                    "digit": d,
                    "observed_count": obs_count,
                    "observed_pct": round(obs_prob * 100.0, 2),
                    "expected_pct": round(expected_prob * 100.0, 2),
                    "expected_count": round(expected_count, 1),
                    "deviation_pct": round((obs_prob - expected_prob) * 100.0, 2),
                    "z_stat": round(z_stat, 2),
                    "is_spike": d in anomalous_digits,
                }
            )

        mad = (mad_sum / 9.0) if total_n > 0 else 0.0
        if total_n < 30:
            conformity = "Insufficient Sample (N < 30)"
            is_abnormal = False
        elif mad <= 0.006:
            conformity = "Close Conformity"
            is_abnormal = False
        elif mad <= 0.012:
            conformity = "Acceptable Conformity"
            is_abnormal = chi_square > self.CHI_SQUARE_CRITICAL_005
        elif mad <= self.MAD_NONCONFORMITY:
            conformity = "Marginal Conformity"
            is_abnormal = chi_square > self.CHI_SQUARE_CRITICAL_005
        else:
            conformity = "Nonconformity"
            is_abnormal = True

        benford_summary = {
            "sample_size": total_n,
            "chi_square": round(chi_square, 2),
            "chi_square_critical": self.CHI_SQUARE_CRITICAL_005,
            "mad": round(mad, 4),
            "mad_threshold": self.MAD_NONCONFORMITY,
            "conformity_status": conformity,
            "is_abnormal": is_abnormal,
            "anomalous_digits": sorted(anomalous_digits),
            "digits": digits_data,
        }

        findings: list[RuleFinding] = []
        if is_abnormal and anomalous_digits:
            digits_csv = ",".join(str(d) for d in sorted(anomalous_digits))
            row_query = f"""
            SELECT
                row_index,
                amount,
                TRY_CAST(
                    LEFT(
                        LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'),
                        1
                    ) AS INTEGER
                ) AS first_digit
            FROM {table_name}
            WHERE ABS(amount) >= 10
              AND TRY_CAST(
                    LEFT(
                        LTRIM(REPLACE(PRINTF('%.6f', ABS(amount)), '.', ''), '0'),
                        1
                    ) AS INTEGER
                ) IN ({digits_csv})
            ORDER BY row_index
            """
            digit_lookup = {item["digit"]: item for item in digits_data}
            for row_index, amt, digit in conn.execute(row_query).fetchall():
                d_info = digit_lookup[int(digit)]
                evidence = (
                    f"Population fails Benford's Law (Chi-Sq={chi_square:.2f} > 15.51, MAD={mad:.4f}). "
                    f"Leading digit '{digit}' occurs at {d_info['observed_pct']}% vs expected {d_info['expected_pct']}% "
                    f"(z={d_info['z_stat']})."
                )
                findings.append(
                    RuleFinding(
                        row_index=int(row_index),
                        rule_id=self.rule_id,
                        rule_name=self.rule_name,
                        points=self.score_weight,
                        evidence=evidence,
                        details={
                            "leading_digit": int(digit),
                            "observed_pct": d_info["observed_pct"],
                            "expected_pct": d_info["expected_pct"],
                            "chi_square": round(chi_square, 2),
                            "mad": round(mad, 4),
                        },
                    )
                )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={"benford": benford_summary},
        )


class WeekendOffHoursRule(BaseRule):
    rule_id = "WEEKEND_OFF_HOURS"
    rule_name = "Weekend / Off-Hours Posting"
    score_weight = 15

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        flag_weekends = bool(params.get("flag_weekends", True))
        off_start = int(params.get("off_hours_start", 21))
        off_end = int(params.get("off_hours_end", 7))

        if off_start >= off_end:
            off_condition = f"(EXTRACT('hour' FROM tx_timestamp) >= {off_start} OR EXTRACT('hour' FROM tx_timestamp) < {off_end})"
        else:
            off_condition = f"(EXTRACT('hour' FROM tx_timestamp) >= {off_start} AND EXTRACT('hour' FROM tx_timestamp) < {off_end})"

        query = f"""
        SELECT
            row_index,
            tx_timestamp,
            STRFTIME(tx_timestamp, '%A') AS day_name,
            EXTRACT('isodow' FROM tx_timestamp) AS iso_dow,
            EXTRACT('hour' FROM tx_timestamp) AS tx_hour,
            has_time,
            CASE WHEN {str(flag_weekends).upper()} AND EXTRACT('isodow' FROM tx_timestamp) IN (6, 7) THEN TRUE ELSE FALSE END AS is_weekend,
            CASE WHEN has_time AND {off_condition} THEN TRUE ELSE FALSE END AS is_off_hours
        FROM {table_name}
        WHERE tx_timestamp IS NOT NULL
          AND (
              ({str(flag_weekends).upper()} AND EXTRACT('isodow' FROM tx_timestamp) IN (6, 7))
              OR (has_time AND {off_condition})
          )
        ORDER BY row_index
        """
        findings: list[RuleFinding] = []
        for row_index, ts, day_name, iso_dow, tx_hour, has_time, is_weekend, is_off_hours in conn.execute(query).fetchall():
            ts_str = str(ts)
            if is_weekend:
                findings.append(
                    RuleFinding(
                        row_index=int(row_index),
                        rule_id="WEEKEND_POSTING",
                        rule_name="Weekend Posting",
                        points=15,
                        evidence=f"Transaction posted on {day_name} ({ts_str}), outside standard Monday–Friday business days.",
                        details={"day_name": day_name, "iso_dow": int(iso_dow), "timestamp": ts_str},
                    )
                )
            if is_off_hours:
                findings.append(
                    RuleFinding(
                        row_index=int(row_index),
                        rule_id="OFF_HOURS_POSTING",
                        rule_name="Off-Hours Posting",
                        points=3,
                        evidence=(
                            f"Transaction posted at hour {int(tx_hour):02d}:00 ({ts_str}), "
                            f"within restricted off-hours window ({off_start:02d}:00–{off_end:02d}:00)."
                        ),
                        details={
                            "hour": int(tx_hour),
                            "off_hours_window": f"{off_start:02d}:00-{off_end:02d}:00",
                            "timestamp": ts_str,
                        },
                    )
                )
        return RuleResult(rule_id=self.rule_id, findings=findings)


class SplitTransactionRule(BaseRule):
    rule_id = "SPLIT_TRANSACTION"
    rule_name = "Potential Split Transaction"
    score_weight = 30

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        threshold = float(params.get("approval_threshold", 50000.0))
        lower_pct = float(params.get("split_lower_pct", 0.90))
        window_hours = int(params.get("split_window_hours", 48))
        lower_bound = threshold * lower_pct
        window_seconds = window_hours * 3600

        query = f"""
        WITH candidates AS (
            SELECT
                row_index,
                transaction_id,
                norm_vendor,
                vendor_name,
                tx_timestamp,
                amount
            FROM {table_name}
            WHERE norm_vendor != ''
              AND tx_timestamp IS NOT NULL
              AND amount > 0
              AND amount < {threshold}
        ),
        paired AS (
            SELECT
                a.row_index,
                a.transaction_id,
                a.norm_vendor,
                a.vendor_name,
                a.amount,
                a.tx_timestamp,
                COUNT(b.row_index) + 1 AS cluster_count,
                a.amount + COALESCE(SUM(b.amount), 0) AS cluster_total,
                LIST(b.transaction_id ORDER BY b.tx_timestamp, b.row_index) AS partner_tx_ids,
                SUM(CASE WHEN b.amount >= {lower_bound} THEN 1 ELSE 0 END) AS near_threshold_partners
            FROM candidates a
            JOIN candidates b
              ON a.norm_vendor = b.norm_vendor
             AND a.row_index != b.row_index
             AND ABS(EPOCH(a.tx_timestamp) - EPOCH(b.tx_timestamp)) <= {window_seconds}
            GROUP BY
                a.row_index,
                a.transaction_id,
                a.norm_vendor,
                a.vendor_name,
                a.amount,
                a.tx_timestamp
        )
        SELECT
            row_index,
            transaction_id,
            norm_vendor,
            vendor_name,
            amount,
            tx_timestamp,
            cluster_count,
            cluster_total,
            partner_tx_ids,
            near_threshold_partners
        FROM paired
        WHERE (amount >= {lower_bound} AND near_threshold_partners >= 1)
           OR (cluster_total >= {threshold} AND cluster_count >= 2)
        ORDER BY row_index
        """
        findings: list[RuleFinding] = []
        for (
            row_index,
            tx_id,
            norm_vendor,
            vendor_name,
            amount,
            ts,
            cluster_count,
            cluster_total,
            partner_tx_ids,
            near_partners,
        ) in conn.execute(query).fetchall():
            partners = list(partner_tx_ids or [])
            partner_preview = ", ".join(partners[:5]) + ("..." if len(partners) > 5 else "")
            evidence = (
                f"{int(cluster_count)} payments to '{vendor_name or norm_vendor}' within {window_hours}h "
                f"totaling ${float(cluster_total):,.2f} (threshold: ${threshold:,.2f}; "
                f"near-threshold band: ${lower_bound:,.2f}–${threshold:,.2f}). "
                f"Related transactions: {partner_preview}."
            )
            findings.append(
                RuleFinding(
                    row_index=int(row_index),
                    rule_id=self.rule_id,
                    rule_name=self.rule_name,
                    points=self.score_weight,
                    evidence=evidence,
                    details={
                        "vendor": vendor_name or norm_vendor,
                        "cluster_count": int(cluster_count),
                        "cluster_total": round(float(cluster_total), 2),
                        "approval_threshold": threshold,
                        "lower_bound": round(lower_bound, 2),
                        "window_hours": window_hours,
                        "partner_transaction_ids": partners,
                    },
                )
            )
        return RuleResult(rule_id=self.rule_id, findings=findings)


class HighValueRoundNumberRule(BaseRule):
    rule_id = "HIGH_VALUE_ROUND"
    rule_name = "High-Value Outlier & Round Number"
    score_weight = 20

    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        raw_pct = float(params.get("high_value_percentile", 0.99))
        q_pct = raw_pct / 100.0 if raw_pct > 1.0 else raw_pct
        q_pct = min(0.9999, max(0.50, q_pct))
        pct_label = round(q_pct * 100.0, 2)
        pct_display = f"P{int(pct_label) if float(pct_label).is_integer() else pct_label}"

        stats_row = conn.execute(
            f"SELECT COUNT(*), QUANTILE_CONT(ABS(amount), {q_pct}) FROM {table_name} WHERE amount IS NOT NULL"
        ).fetchone()
        total_rows = int(stats_row[0]) if stats_row else 0
        p99 = float(stats_row[1]) if stats_row and stats_row[1] is not None else 0.0

        findings: list[RuleFinding] = []
        if total_rows >= 10 and p99 > 0:
            hv_query = f"""
            SELECT row_index, amount
            FROM {table_name}
            WHERE ABS(amount) >= {p99}
            ORDER BY row_index
            """
            for row_index, amount in conn.execute(hv_query).fetchall():
                ratio = abs(float(amount)) / p99 if p99 > 0 else 1.0
                findings.append(
                    RuleFinding(
                        row_index=int(row_index),
                        rule_id="HIGH_VALUE_OUTLIER",
                        rule_name=f"High-Value Outlier ({pct_display})",
                        points=20,
                        evidence=(
                            f"Amount ${float(amount):,.2f} exceeds or meets the {pct_label:g}th percentile "
                            f"threshold ({pct_display} = ${p99:,.2f}, {ratio:.2f}x {pct_display})."
                        ),
                        details={"amount": float(amount), "p99_threshold": round(p99, 2), "p99_ratio": round(ratio, 2), "percentile": pct_label},
                    )
                )

        round_query = f"""
        SELECT row_index, amount
        FROM {table_name}
        WHERE ABS(amount) >= 1000
          AND (
              ABS(amount - ROUND(amount, 0)) < 0.0001
              AND (CAST(ROUND(ABS(amount), 0) AS BIGINT) % 1000 = 0 OR CAST(ROUND(ABS(amount), 0) AS BIGINT) % 500 = 0)
          )
        ORDER BY row_index
        """
        for row_index, amount in conn.execute(round_query).fetchall():
            int_amt = int(round(abs(float(amount))))
            unit = "thousand" if int_amt % 1000 == 0 else "500-unit"
            findings.append(
                RuleFinding(
                    row_index=int(row_index),
                    rule_id="ROUND_NUMBER",
                    rule_name="Exact Round-Number Amount",
                    points=0,
                    evidence=f"Transaction amount ${float(amount):,.2f} is an exact {unit} round figure.",
                    details={"amount": float(amount), "round_unit": unit},
                )
            )

        return RuleResult(
            rule_id=self.rule_id,
            findings=findings,
            metadata={"p99_threshold": round(p99, 2)},
        )


def get_default_rules() -> list[BaseRule]:
    from app.caats.idea_rules import (
        BenfordFirstTwoRule,
        FuzzyDuplicateRule,
        GapDetectionRule,
        RelativeSizeFactorRule,
        StratificationAgingRule,
    )

    from app.caats.je_rules import PeriodEndCutoffRule, RareAccountPairRule

    return [
        DuplicateInvoiceRule(),
        BenfordLawRule(),
        BenfordFirstTwoRule(),
        WeekendOffHoursRule(),
        SplitTransactionRule(),
        HighValueRoundNumberRule(),
        GapDetectionRule(),
        FuzzyDuplicateRule(),
        StratificationAgingRule(),
        RelativeSizeFactorRule(),
        RareAccountPairRule(),
        PeriodEndCutoffRule(),
    ]
