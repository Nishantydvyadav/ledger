export type Severity = 'High' | 'Medium' | 'Low';
export type InvestigationStatus = 'Open' | 'In Review' | 'Escalated' | 'Closed';
export type DatasetType = 'transactions' | 'purchase_orders' | 'grns' | 'vendor_master' | 'employee_master';
export type UserRole = 'AUDITOR' | 'CLIENT';

export interface UserProfile {
  user_id: string;
  email: string;
  full_name: string;
  role: UserRole;
  organization_name: string;
  is_active: boolean;
  is_2fa_enabled?: boolean;
  created_at: string;
}

export interface AuthTokenResponse {
  access_token?: string | null;
  token_type: string;
  expires_in: number;
  user?: UserProfile | null;
  requires_2fa?: boolean;
}

export interface TwoFaSetupResponse {
  secret: string;
  otpauth_uri: string;
  qr_code_data_url: string;
  is_2fa_enabled: boolean;
}

export interface TwoFaStatusResponse {
  is_2fa_enabled: boolean;
  message: string;
}

export interface AuditAccessEntry {
  id: number;
  audit_id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: UserRole;
  organization_name: string;
  access_level: string;
  created_at: string;
}

export interface ClientResponseEntry {
  id: string;
  author_name: string;
  author_email: string;
  author_role: UserRole;
  organization_name: string;
  message: string;
  is_internal?: boolean;
  created_at: string;
}

export interface ClientSharedInquiry {
  id: string;
  audit_id: string;
  transaction_id: string;
  tx_date: string | null;
  amount: number;
  vendor_name: string | null;
  invoice_no: string | null;
  po_reference: string | null;
  investigation_status: string;
  triggered_rules: string[];
  evidence_items: string[];
  client_responses: ClientResponseEntry[];
  updated_at: string;
}

export interface AuditConfig {
  approval_threshold: number;
  split_lower_pct: number;
  split_window_hours: number;
  off_hours_start: number;
  off_hours_end: number;
  flag_weekends: boolean;
  price_variance_tolerance: number;
  gap_sequence_column?: string;
  fuzzy_similarity_threshold?: number;
  fuzzy_same_amount_only?: boolean;
  stratification_bands?: number[];
  aging_as_of_date?: string | null;
  rsf_threshold?: number;
  high_value_percentile?: number;
  rare_pair_max_pct?: number;
  rare_pair_max_count?: number;
  cutoff_days?: number;
  fiscal_year_end_month?: number;
}

export interface BenfordDigit {
  digit: number;
  observed_count: number;
  observed_pct: number;
  expected_pct: number;
  expected_count: number;
  deviation_pct: number;
  z_stat: number;
  is_spike: boolean;
}

export interface BenfordSummary {
  sample_size: number;
  chi_square: number;
  chi_square_critical: number;
  mad: number;
  mad_threshold: number;
  conformity_status: string;
  is_abnormal: boolean;
  anomalous_digits: number[];
  digits: BenfordDigit[];
}

export interface BenfordFirstTwoDigit {
  digits: number;
  observed_count: number;
  observed_pct: number;
  expected_pct: number;
  expected_count: number;
  deviation_pct: number;
  z_stat: number;
  is_spike: boolean;
}

export interface BenfordFirstTwoSummary {
  sample_size: number;
  chi_square: number;
  chi_square_critical: number;
  mad: number;
  is_abnormal: boolean;
  spike_digits: number[];
  digits: BenfordFirstTwoDigit[];
}

export interface GapRange {
  column: string;
  start_gap: number;
  end_gap: number;
  missing_count: number;
  prev_key: string;
  next_key: string;
  boundary_tx_id: string;
  sample_missing: number[];
}

export interface StratificationBand {
  band: string;
  min_val: number;
  max_val: number | null;
  count: number;
  total_value: number;
  pct_of_count: number;
  pct_of_value: number;
}

export interface AgingBucket {
  bucket: string;
  count: number;
  total_value: number;
  pct_of_count: number;
  pct_of_value: number;
}

export interface RsfVendor {
  vendor: string;
  norm_vendor: string;
  max1_tx_id: string;
  max_1: number;
  max2_tx_id: string;
  max_2: number;
  rsf: number;
  tx_count: number;
  vendor_total: number;
  flagged: boolean;
}

export interface FuzzyCluster {
  pair_transactions: string[];
  similarity_score: number;
  vendor_similarity: number;
  invoice_similarity: number;
  vendor_levenshtein: number;
  invoice_levenshtein: number;
  vendors: string[];
  invoices: string[];
  amounts: number[];
}

export interface AuditRunEntry {
  id: string;
  audit_id: string;
  actor: string;
  status: string;
  rules_executed_json: {
    rule_id: string;
    rule_name: string;
    finding_count: number;
    duration_ms: number;
  }[];
  config_snapshot_json: Record<string, unknown>;
  summary_json: Record<string, unknown>;
  executed_at: string;
}

export interface AuditSummary {
  total_audited: number;
  exception_count: number;
  high_risk_count: number;
  medium_risk_count: number;
  low_risk_count: number;
  total_amount_audited: number;
  flagged_amount_exposure: number;
  three_way_discrepancy_count: number;
  rule_counts: Record<string, number>;
  benford: BenfordSummary;
  benford_first_two?: BenfordFirstTwoSummary;
  gaps?: GapRange[];
  gap_summary?: {
    gap_column?: string;
    gap_range_count: number;
    total_missing: number;
  };
  stratification?: StratificationBand[];
  aging?: AgingBucket[];
  aging_as_of_date?: string | null;
  rsf_vendors?: RsfVendor[];
  fuzzy_clusters?: FuzzyCluster[];
  rare_pairs?: RareAccountPair[];
  cutoff_timeline?: CutoffTimelinePoint[];
  p99_threshold: number;
  last_run_at: string | null;
}

export interface RareAccountPair {
  debit_account: string;
  credit_account: string;
  count: number;
  total_entries: number;
  pct: number;
  total_amount: number;
}

export interface CutoffTimelinePoint {
  offset: number;
  label: string;
  count: number;
  total_amount: number;
  in_cutoff_window: boolean;
}

export interface DatasetDiagnostics {
  encoding: string;
  row_count: number;
  column_count: number;
  columns: string[];
  primary_key_column?: string;
  null_primary_keys: number;
  duplicate_rows: number;
  date_formats: string[];
  sample_rows: Record<string, unknown>[];
}

export interface InferredColumn {
  source_column: string | null;
  confidence: number;
}

export interface Dataset {
  id: string;
  audit_id: string;
  dataset_type: DatasetType;
  filename: string;
  sha256_hash: string;
  file_size_bytes: number;
  row_count: number;
  diagnostics_json: DatasetDiagnostics;
  inferred_mapping_json: Record<string, InferredColumn>;
  confirmed_mapping_json: Record<string, string | null>;
  mapping_confirmed: boolean;
  parent_dataset_id?: string | null;
  extraction_criteria_json?: Record<string, unknown> | null;
  transform_pipeline?: TransformStep[];
  uploaded_at: string;
}

export interface Audit {
  id: string;
  name: string;
  client_name: string;
  financial_year: string;
  status: string;
  owner_id?: string | null;
  shared_with_client?: boolean;
  prepared_by?: string | null;
  prepared_at?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  partner_approved_by?: string | null;
  partner_approved_at?: string | null;
  lock_status?: 'DRAFT' | 'IN_REVIEW' | 'FINALIZED_LOCKED';
  config_json: AuditConfig;
  summary_json: AuditSummary | null;
  created_at: string;
  updated_at: string;
  datasets: Dataset[];
}

export interface ScoreBreakdownItem {
  rule_id: string;
  label: string;
  points: number;
  evidence: string;
  details: Record<string, unknown>;
}

export interface ThreeWayMatchDiscrepancy {
  rule: string;
  code: string;
  message: string;
}

export interface ThreeWayMatch {
  status: 'Matched' | 'Discrepancy' | 'Unmatched';
  invoice: {
    invoice_no?: string;
    vendor?: string;
    po_reference?: string;
    grn_reference?: string;
    quantity?: number | null;
    unit_price?: number | null;
    amount?: number | null;
  };
  purchase_order: {
    po_id?: string;
    vendor?: string;
    quantity?: number | null;
    unit_price?: number | null;
    amount?: number | null;
  } | null;
  grn: {
    grn_id?: string;
    vendor?: string;
    quantity_received?: number | null;
  } | null;
  discrepancies: ThreeWayMatchDiscrepancy[];
}

export interface TransactionFinding {
  id: string;
  audit_id: string;
  dataset_id: string;
  row_index: number;
  transaction_id: string;
  tx_date: string | null;
  amount: number;
  vendor_id: string | null;
  vendor_name: string | null;
  invoice_no: string | null;
  po_reference: string | null;
  grn_reference: string | null;
  unit_price: number | null;
  quantity: number | null;
  raw_record_json: Record<string, unknown>;
  risk_score: number;
  severity: Severity;
  triggered_rules_json: string[];
  score_breakdown_json: ScoreBreakdownItem[];
  three_way_match_json: ThreeWayMatch | null;
  investigation_status: InvestigationStatus;
  auditor_notes: string;
  client_responses_json?: ClientResponseEntry[];
  shared_with_client?: boolean;
  ai_memo: string | null;
  ai_memo_model: string | null;
  updated_at: string;
}

export interface TransactionListResponse {
  items: TransactionFinding[];
  total: number;
  page: number;
  page_size: number;
}

export interface AuditLogEntry {
  id: number;
  audit_id: string;
  transaction_finding_id: string | null;
  transaction_id: string | null;
  action: string;
  actor: string;
  details_json: Record<string, unknown>;
  created_at: string;
}

export interface ControlTotals {
  record_count: number;
  net_amount: number;
  absolute_amount: number;
  debit_total: number;
  credit_total: number;
  null_key_count: number;
  amount_column: string | null;
  primary_key_column: string | null;
}

export interface FieldStatistic {
  column_name: string;
  canonical_field: string | null;
  field_type: 'numeric' | 'date';
  min: number | string | null;
  max: number | string | null;
  avg: number | null;
  sum: number | null;
  std_dev: number | null;
  zero_count: number;
  negative_count: number;
  null_count: number;
  unique_count: number;
  earliest_date: string | null;
  latest_date: string | null;
}

export interface DatasetIntegrityResponse {
  dataset_id: string;
  filename: string;
  dataset_type: DatasetType;
  file_hash_sha256: string;
  cached: boolean;
  control_totals: ControlTotals;
  field_statistics: FieldStatistic[];
}

export type ExtractOperator =
  | '='
  | '!='
  | '>'
  | '<'
  | '>='
  | '<='
  | 'CONTAINS'
  | 'IN'
  | 'BETWEEN'
  | 'IS_NULL';

export interface ExtractCondition {
  kind: 'condition';
  field: string;
  operator: ExtractOperator;
  value?: string;
  value_end?: string;
}

export interface ExtractGroup {
  kind: 'group';
  logic: 'AND' | 'OR';
  children: Array<ExtractGroup | ExtractCondition>;
}

export interface SampleRowPreview {
  row_index: number;
  transaction_id: string;
  date?: string | null;
  vendor?: string | null;
  amount: number;
  stratum?: string | null;
  selection_count: number;
  sampling_point?: number | null;
}

export interface SampleResult {
  run_id: string;
  audit_id: string;
  dataset_id: string;
  method: 'random' | 'stratified' | 'mus';
  random_seed: number;
  confidence_level: number;
  sampling_interval: number | null;
  sample_count: number;
  total_population: number;
  sampled_value: number;
  total_value: number;
  coverage_pct: number;
  strata_summary: {
    stratum: string;
    population_count: number;
    sampled_count: number;
    sampled_value: number;
  }[];
  transaction_ids: string[];
  sampled_rows: SampleRowPreview[];
  executed_at: string;
}

export interface HistoryNode {
  id: string;
  node_type: 'upload' | 'cleaning' | 'extraction' | 'caat_run' | 'sampling' | 'export';
  title: string;
  subtitle: string;
  sha256_hash: string | null;
  timestamp: string;
  actor: string;
  row_count: number | null;
  metadata: Record<string, unknown>;
}

export interface HistoryEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface HistoryGraphResponse {
  audit_id: string;
  audit_name: string;
  nodes: HistoryNode[];
  edges: HistoryEdge[];
}

export type PivotAgg = 'SUM' | 'COUNT' | 'AVG' | 'MIN' | 'MAX' | 'COUNT_DISTINCT';

export interface PivotValueSpec {
  field: string;
  agg: PivotAgg;
  label?: string;
}

export interface PivotResponse {
  dataset_id: string;
  row_fields: string[];
  column_fields: string[];
  pivot_columns: string[];
  rows: Record<string, unknown>[];
  column_totals: Record<string, number | string | null>;
  total_source_rows: number;
  duration_ms: number;
}

export interface DistinctValueItem {
  value: string;
  count: number;
}

export interface SortSpecItem {
  id: string;
  desc: boolean;
}

export type ConditionalFormatType = 'threshold' | 'color_scale' | 'data_bars';

export interface ConditionalFormatRule {
  id: string;
  column: 'amount' | 'risk_score' | 'unit_price' | 'quantity';
  type: ConditionalFormatType;
  operator?: '>' | '<' | '>=' | '<=';
  threshold?: number;
  color?: 'red' | 'amber' | 'emerald' | 'sky';
}

export type TransformStepType =
  | 'TRIM'
  | 'UPPERCASE'
  | 'LOWERCASE'
  | 'REMOVE_DUPLICATES'
  | 'FILL_DOWN'
  | 'REPLACE_VALUE'
  | 'CHANGE_TYPE'
  | 'DROP_COLUMN'
  | 'RENAME_COLUMN'
  | 'SPLIT_COLUMN'
  | 'ADD_FORMULA';

export interface TransformStep {
  type: TransformStepType;
  column?: string | null;
  columns?: string[] | null;
  new_name?: string | null;
  find_value?: string | null;
  replace_value?: string | null;
  match_case?: boolean;
  target_type?: 'VARCHAR' | 'DOUBLE' | 'BIGINT' | 'DATE' | null;
  delimiter?: string | null;
  regex?: string | null;
  into_prefix?: string | null;
  max_parts?: number;
  column_name?: string | null;
  expression?: string | null;
}

export interface TransformPreviewResponse {
  preview_only: boolean;
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  transform_pipeline: TransformStep[];
  dataset?: Dataset;
}

export interface JoinKeyPair {
  left_col: string;
  right_col: string;
}

export interface JoinResponse {
  preview_only: boolean;
  columns: string[];
  rows?: Record<string, unknown>[];
  total_rows: number;
  matched_rows: number;
  unmatched_left_rows: number;
  unmatched_right_rows: number;
  dataset?: Dataset;
}

export interface AuditSimulateRequest {
  split_threshold?: number;
  split_lower_pct?: number;
  split_window_hours?: number;
  price_tolerance_pct?: number;
  high_value_percentile?: number;
  rsf_threshold?: number;
  fuzzy_similarity_threshold?: number;
  off_hours_start?: number;
  off_hours_end?: number;
  flag_weekends?: boolean;
}

export interface SimulationMetrics {
  total_audited: number;
  exception_count: number;
  high_risk_count: number;
  medium_risk_count: number;
  low_risk_count: number;
  total_amount_audited: number;
  flagged_amount_exposure: number;
  high_risk_exposure: number;
  three_way_discrepancy_count: number;
  rsf_flagged_vendors: number;
  p_threshold_value: number;
  rule_counts: Record<string, number>;
}

export interface AuditSimulateResponse {
  audit_id: string;
  preview_only: boolean;
  committed_unchanged: boolean;
  duration_ms: number;
  baseline_params: {
    split_threshold: number;
    price_tolerance_pct: number;
    high_value_percentile: number;
    rsf_threshold: number;
  };
  simulated_params: {
    split_threshold: number;
    price_tolerance_pct: number;
    high_value_percentile: number;
    rsf_threshold: number;
  };
  baseline: SimulationMetrics;
  simulated: SimulationMetrics;
  deltas: {
    exception_delta: number;
    exception_delta_pct: number;
    high_risk_count_delta: number;
    flagged_exposure_delta: number;
    high_risk_exposure_delta: number;
    three_way_delta: number;
    rsf_vendor_delta: number;
  };
}

export interface ClientAuditAssignmentSummary {
  id: string;
  name: string;
  client_name: string;
  financial_year: string;
  status: string;
  access_level: string;
}

export interface ClientManagedAccount {
  user_id: string;
  email: string;
  full_name: string;
  role: UserRole;
  organization_name: string;
  created_by_auditor_id?: string | null;
  is_active: boolean;
  created_at: string;
  assigned_audit_count: number;
  assigned_audits: ClientAuditAssignmentSummary[];
  temporary_password?: string | null;
}

export interface ClientResetPasswordResponse {
  user_id: string;
  email: string;
  temporary_password: string;
}

export interface SeedDemoAuditItem {
  audit_id: string;
  name: string;
  client_name: string;
  financial_year: string;
  row_count: number;
  exception_count: number;
}

export interface SeedDemosResponse {
  created: SeedDemoAuditItem[];
  skipped_count: number;
  message: string;
}

export interface AskLedgerResponse {
  question: string;
  sql: string;
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  used_llm: boolean;
  model: string;
}

export interface ManagementLetterFindingSection {
  finding_title: string;
  rule_id: string;
  severity: string;
  exposure_amount: number;
  affected_count: number;
  vendors: string[];
  observation: string;
  risk_impact: string;
  root_cause: string;
  recommendation: string;
}

export interface ManagementLetter {
  id: string;
  audit_id: string;
  title: string;
  executive_summary: string;
  findings: ManagementLetterFindingSection[];
  edited_markdown?: string | null;
  model_used: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface MlFeatureContribution {
  feature: string;
  label: string;
  value: number;
  population_mean: number;
  z_score: number;
  direction: 'high' | 'low';
}

export interface MlAnomalySignal {
  id: string;
  audit_id: string;
  dataset_id: string;
  row_index: number;
  transaction_id: string;
  tx_date: string | null;
  vendor_name: string | null;
  amount: number;
  anomaly_score: number;
  raw_decision_score: number;
  is_deterministic_exception: boolean;
  deterministic_rules: string[];
  features: Record<string, unknown>;
  feature_contributions: MlFeatureContribution[];
  explanation: string;
  contamination: number;
}

export interface MlScatterPoint {
  row_index: number;
  transaction_id: string;
  vendor_name: string | null;
  amount: number;
  anomaly_score: number;
  is_ml_outlier: boolean;
  is_deterministic_exception: boolean;
}

export interface MlAnomaliesResponse {
  dataset_id: string;
  stats: {
    total_rows: number;
    flagged_count: number;
    novel_ml_only_count: number;
    overlap_caat_count: number;
    contamination: number;
    features_used: string[];
  };
  signals: MlAnomalySignal[];
  scatter_points: MlScatterPoint[];
}

export type SignOffStage = 'Prepared' | 'Reviewed' | 'Partner Approved & Locked';
export type PbcCategory = 'transactions' | 'purchase_orders' | 'grns' | 'supporting_doc';
export type PbcStatus = 'PENDING' | 'UPLOADED' | 'VERIFIED' | 'REJECTED';
export type MaterialityBenchmark = 'REVENUE' | 'TOTAL_ASSETS' | 'NET_PROFIT';

export interface PbcRequestItem {
  pbc_id: string;
  audit_id: string;
  title: string;
  category: PbcCategory;
  description: string;
  due_date?: string | null;
  status: PbcStatus;
  linked_dataset_id?: string | null;
  linked_filename?: string | null;
  client_note: string;
  auditor_feedback: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface MaterialityConfig {
  audit_id: string;
  benchmark_type: MaterialityBenchmark;
  benchmark_amount: number;
  overall_pct: number;
  performance_pct: number;
  trivial_pct: number;
  overall_materiality: number;
  performance_materiality: number;
  clearly_trivial_threshold: number;
  updated_by: string;
  updated_at?: string | null;
}

export interface VendorNetworkNode {
  id: string;
  label: string;
  type: 'VENDOR' | 'EMPLOYEE' | 'BANK' | 'TAX_ID' | 'ADDRESS' | 'PHONE' | 'EMAIL';
  flagged: boolean;
}

export interface VendorNetworkEdge {
  source: string;
  target: string;
  relation: string;
}

export interface VendorConflictCluster {
  cluster_id: string;
  shared_type: string;
  shared_value: string;
  risk_level: 'HIGH' | 'MEDIUM';
  reason: string;
  entities: {
    entity_type: 'VENDOR' | 'EMPLOYEE';
    entity_id: string;
    entity_name: string;
  }[];
}

export interface VendorNetworkResponse {
  vendor_count: number;
  employee_count: number;
  conflict_count: number;
  flagged_vendor_count: number;
  flagged_employee_count: number;
  nodes: VendorNetworkNode[];
  edges: VendorNetworkEdge[];
  clusters: VendorConflictCluster[];
}

export type YoyClassification = 'SPIKE' | 'DROP' | 'NEW_VENDOR' | 'MISSING_RECURRING' | 'STABLE';

export interface YoyVarianceRow {
  norm_key: string;
  entity_name: string;
  prior_count: number;
  current_count: number;
  prior_total: number;
  current_total: number;
  abs_variance: number;
  pct_variance: number | null;
  classification: YoyClassification;
}

export interface YoyCompareResponse {
  group_by: 'vendor_name' | 'gl_account';
  prior_dataset_name: string;
  current_dataset_name: string;
  summary: {
    prior_grand_total: number;
    current_grand_total: number;
    net_variance: number;
    net_pct_variance: number | null;
    entity_count: number;
    new_vendors_count: number;
    missing_recurring_count: number;
    spikes_count: number;
    drops_count: number;
  };
  top_10_chart: YoyVarianceRow[];
  rows: YoyVarianceRow[];
}

export interface NotificationItem {
  notification_id: string;
  recipient_user_id: string;
  audit_id: string | null;
  type: string;
  title: string;
  message: string;
  is_read: boolean;
  created_at: string;
}

export interface NotificationListResponse {
  items: NotificationItem[];
  unread_count: number;
}
