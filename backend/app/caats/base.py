from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

import duckdb


@dataclass
class RuleFinding:
    row_index: int
    rule_id: str
    rule_name: str
    points: int
    evidence: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass
class RuleResult:
    rule_id: str
    findings: list[RuleFinding] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


class BaseRule(ABC):
    """Uniform interface for vectorized DuckDB CAAT analytical rules."""

    rule_id: str = ""
    rule_name: str = ""
    score_weight: int = 0

    @abstractmethod
    def execute(
        self,
        conn: duckdb.DuckDBPyConnection,
        table_name: str,
        params: dict[str, Any],
    ) -> RuleResult:
        """Execute rule against normalized DuckDB table and return deterministic findings."""
        raise NotImplementedError
