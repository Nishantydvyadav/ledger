import type { DuckDbSession } from "../db/duckdb.js";

export interface RuleFinding {
  row_index: number;
  rule_id: string;
  rule_name: string;
  points: number;
  evidence: string;
  details: Record<string, any>;
}

export interface RuleExecutionResult {
  rule_id: string;
  rule_name: string;
  findings: RuleFinding[];
  metadata: Record<string, any>;
}

export interface BaseRule {
  rule_id: string;
  rule_name: string;
  score_weight: number;
  execute(
    conn: DuckDbSession,
    tableName: string,
    params: Record<string, any>
  ): Promise<RuleExecutionResult>;
}
