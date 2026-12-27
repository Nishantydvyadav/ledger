import { z } from "zod";

export const CANONICAL_FIELDS = [
  "transaction_id",
  "date",
  "amount",
  "vendor_id",
  "vendor_name",
  "invoice_no",
  "po_reference",
  "grn_reference",
  "unit_price",
  "quantity",
] as const;

export const UserRoleSchema = z.enum(["AUDITOR", "CLIENT"]);

export const RegisterRequestSchema = z.object({
  email: z.string().min(1),
  full_name: z.string().min(1).max(200),
  password: z.string().min(6).max(128),
  role: UserRoleSchema.default("AUDITOR"),
  organization_name: z.string().min(1).max(200).default("LedgerPulse Assurance"),
});

export const LoginRequestSchema = z.object({
  email: z.string().min(1),
  password: z.string().min(1).max(128),
  portal_role: UserRoleSchema,
  totp_code: z.string().nullable().optional(),
});

export const TwoFaVerifyRequestSchema = z.object({
  totp_code: z.string().min(6).max(16),
});

export const TwoFaDisableRequestSchema = z.object({
  password: z.string().nullable().optional(),
  totp_code: z.string().nullable().optional(),
});

export const ForgotPasswordRequestSchema = z.object({
  email: z.string().min(1),
  portal_role: UserRoleSchema,
});

export const ResetPasswordRequestSchema = z.object({
  token: z.string().min(10).max(256),
  new_password: z.string().min(8).max(128),
  portal_role: UserRoleSchema,
});

export const ClientCreateRequestSchema = z.object({
  full_name: z.string().min(1).max(200),
  organization_name: z.string().min(1).max(200),
  email: z.string().min(1),
  password: z.string().nullable().optional(),
  audit_ids: z.array(z.string()).default([]),
});

export const ClientAssignAuditsRequestSchema = z.object({
  audit_ids: z.array(z.string()).default([]),
  mode: z.enum(["set", "add", "revoke"]).default("set"),
});

export const ClientResetPasswordRequestSchema = z.object({
  new_password: z.string().nullable().optional(),
});

export const ClientStatusUpdateRequestSchema = z.object({
  is_active: z.boolean(),
});

export const AuditConfigSchema = z.object({
  approval_threshold: z.number().default(50000.0),
  split_lower_pct: z.number().default(0.9),
  split_window_hours: z.number().int().default(48),
  off_hours_start: z.number().int().default(21),
  off_hours_end: z.number().int().default(7),
  flag_weekends: z.boolean().default(true),
  price_variance_tolerance: z.number().default(0.01),
  gap_sequence_column: z.string().default("invoice_no"),
  fuzzy_similarity_threshold: z.number().default(0.88),
  fuzzy_same_amount_only: z.boolean().default(false),
  stratification_bands: z.array(z.number()).default([1000.0, 10000.0, 50000.0, 100000.0]),
  aging_as_of_date: z.string().nullable().optional().default(null),
  rsf_threshold: z.number().default(5.0),
  high_value_percentile: z.number().default(0.99),
  rare_pair_max_pct: z.number().default(0.005),
  rare_pair_max_count: z.number().int().default(2),
  cutoff_days: z.number().int().default(3),
  fiscal_year_end_month: z.number().int().default(12),
});

export type AuditConfig = z.infer<typeof AuditConfigSchema>;

export const AuditCreateSchema = z.object({
  name: z.string().min(1).max(200),
  client_name: z.string().min(1).max(200),
  financial_year: z.string().max(32).default("FY 2025"),
  config: AuditConfigSchema.default({}),
});

export const MappingConfirmRequestSchema = z.object({
  mapping: z.record(z.string(), z.string().nullable()),
});

export const TransactionUpdateRequestSchema = z.object({
  investigation_status: z.enum(["Open", "In Review", "Escalated", "Closed"]).nullable().optional(),
  auditor_notes: z.string().nullable().optional(),
  actor: z.string().default("Lead Auditor"),
});

export const AuditSimulateRequestSchema = z.object({
  split_threshold: z.number().nullable().optional(),
  approval_threshold: z.number().nullable().optional(),
  split_lower_pct: z.number().nullable().optional(),
  split_window_hours: z.number().int().nullable().optional(),
  price_tolerance_pct: z.number().nullable().optional(),
  price_variance_tolerance: z.number().nullable().optional(),
  high_value_percentile: z.number().nullable().optional(),
  rsf_threshold: z.number().nullable().optional(),
  fuzzy_similarity_threshold: z.number().nullable().optional(),
  off_hours_start: z.number().int().nullable().optional(),
  off_hours_end: z.number().int().nullable().optional(),
  flag_weekends: z.boolean().nullable().optional(),
});

export const AuditAccessAssignRequestSchema = z.object({
  user_id: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  access_level: z.enum(["OWNER", "CONTRIBUTOR", "VIEWER"]).default("CONTRIBUTOR"),
});

export const ClientInquiryCommentRequestSchema = z.object({
  message: z.string().min(1),
  is_internal: z.boolean().default(false),
});

export const AuditShareReportsRequestSchema = z.object({
  shared_with_client: z.boolean(),
});

export const SeedDemosRequestSchema = z.object({
  count: z.number().int().min(1).max(4).default(4),
});

export const ExtractConditionSchema = z.object({
  kind: z.literal("condition").default("condition"),
  field: z.string().min(1),
  operator: z.enum([
    "=",
    "!=",
    ">",
    "<",
    ">=",
    "<=",
    "CONTAINS",
    "IN",
    "BETWEEN",
    "IS_NULL",
  ]),
  value: z.any().optional(),
  value_end: z.any().optional(),
});

export type ExtractGroupType = {
  kind: "group";
  logic: "AND" | "OR";
  children: Array<ExtractGroupType | z.infer<typeof ExtractConditionSchema>>;
};

export const ExtractGroupSchema: z.ZodType<ExtractGroupType, z.ZodTypeDef, any> = z.lazy(() =>
  z.object({
    kind: z.literal("group").default("group"),
    logic: z.enum(["AND", "OR"]).default("AND"),
    children: z.array(z.union([ExtractGroupSchema, ExtractConditionSchema])).default([]),
  })
);

export const DatasetExtractRequestSchema = z.object({
  name: z.string().default("Extracted Subset"),
  criteria: ExtractGroupSchema,
  preview_only: z.boolean().default(false),
});

export const DatasetSampleRequestSchema = z.object({
  method: z.enum(["random", "stratified", "mus"]),
  sample_size: z.number().int().min(1).max(10000).default(30),
  per_stratum_count: z.number().int().min(1).max(1000).default(10),
  stratification_bands: z.array(z.number()).default([1000.0, 10000.0, 50000.0, 100000.0]),
  random_seed: z.number().int().nullable().optional(),
  confidence_level: z.number().default(95.0),
  tolerable_misstatement: z.number().nullable().optional(),
  actor: z.string().default("Lead Auditor"),
});

export const PivotValueSpecSchema = z.object({
  field: z.string().min(1),
  agg: z.enum(["SUM", "COUNT", "AVG", "MIN", "MAX", "COUNT_DISTINCT"]).default("SUM"),
  alias: z.string().nullable().optional(),
});

export const PivotFilterSpecSchema = z.object({
  field: z.string().min(1),
  values: z.array(z.string()).default([]),
});

export const DatasetPivotRequestSchema = z.object({
  rows: z.array(z.string()).default([]),
  columns: z.array(z.string()).default([]),
  values: z.array(PivotValueSpecSchema).default([]),
  filters: z.array(PivotFilterSpecSchema).default([]),
  limit: z.number().int().min(1).max(5000).default(500),
});

export const TransformStepSchema = z.object({
  type: z.enum([
    "TRIM",
    "UPPERCASE",
    "LOWERCASE",
    "REMOVE_DUPLICATES",
    "FILL_DOWN",
    "REPLACE_VALUE",
    "CHANGE_TYPE",
    "DROP_COLUMN",
    "RENAME_COLUMN",
    "SPLIT_COLUMN",
  ]),
  column: z.string().nullable().optional(),
  columns: z.array(z.string()).default([]),
  old_value: z.string().nullable().optional(),
  new_value: z.string().nullable().optional(),
  use_regex: z.boolean().default(false),
  target_type: z.enum(["string", "number", "integer", "date"]).nullable().optional(),
  new_name: z.string().nullable().optional(),
  delimiter: z.string().nullable().optional(),
  max_parts: z.number().int().min(2).max(12).default(4),
  part_prefix: z.string().nullable().optional(),
});

export const DatasetTransformRequestSchema = z.object({
  steps: z.array(TransformStepSchema).default([]),
  preview_only: z.boolean().default(false),
});

export const DatasetFormulaRequestSchema = z.object({
  column_name: z.string().min(1).max(64),
  expression: z.string().min(1).max(600),
  preview_only: z.boolean().default(false),
});

export const JoinKeyPairSchema = z.object({
  left: z.string().min(1),
  right: z.string().min(1),
});

export const DatasetJoinRequestSchema = z.object({
  left_dataset_id: z.string().min(1),
  right_dataset_id: z.string().min(1),
  join_type: z.enum(["LEFT", "INNER", "RIGHT", "FULL OUTER"]).default("LEFT"),
  join_keys: z.array(JoinKeyPairSchema).min(1),
  fuzzy_normalize: z.boolean().default(false),
  left_columns: z.array(z.string()).default([]),
  right_columns: z.array(z.string()).default([]),
  output_name: z.string().default("Joined_Dataset"),
  preview_only: z.boolean().default(false),
});

export const AskLedgerRequestSchema = z.object({
  question: z.string().min(2).max(1000),
  dataset_id: z.string().min(1),
});

export const ManagementLetterFindingSectionSchema = z.object({
  finding_id: z.string(),
  rule_id: z.string(),
  title: z.string(),
  severity: z.enum(["High", "Medium", "Low"]).default("High"),
  affected_count: z.number().int().default(0),
  exposure_amount: z.number().default(0.0),
  top_vendors: z.array(z.string()).default([]),
  observation: z.string(),
  risk_impact: z.string(),
  root_cause: z.string(),
  recommendation: z.string(),
});

export const ManagementLetterUpdateRequestSchema = z.object({
  title: z.string().nullable().optional(),
  executive_summary: z.string().nullable().optional(),
  findings: z.array(ManagementLetterFindingSectionSchema).nullable().optional(),
  edited_markdown: z.string().nullable().optional(),
});

export const MlAnomaliesRequestSchema = z.object({
  dataset_id: z.string().min(1),
  contamination: z.number().min(0.005).max(0.25).default(0.02),
});

export const SignOffRequestSchema = z.object({
  stage: z.enum(["Prepared", "Reviewed", "Partner Approved & Locked"]),
  note: z.string().nullable().optional(),
});

export const PbcCreateRequestSchema = z.object({
  title: z.string().min(1).max(255),
  category: z.enum(["transactions", "purchase_orders", "grns", "supporting_doc"]).default("transactions"),
  description: z.string().default(""),
  due_date: z.string().nullable().optional(),
});

export const PbcUpdateRequestSchema = z.object({
  title: z.string().nullable().optional(),
  category: z.enum(["transactions", "purchase_orders", "grns", "supporting_doc"]).nullable().optional(),
  description: z.string().nullable().optional(),
  due_date: z.string().nullable().optional(),
});

export const PbcReviewRequestSchema = z.object({
  status: z.enum(["VERIFIED", "REJECTED"]),
  auditor_feedback: z.string().default(""),
});

export const MaterialityUpdateRequestSchema = z.object({
  benchmark_type: z.enum(["REVENUE", "TOTAL_ASSETS", "NET_PROFIT"]).default("REVENUE"),
  benchmark_amount: z.number().gt(0),
  overall_pct: z.number().gt(0).max(100.0),
  performance_pct: z.number().gt(0).max(100.0).default(75.0),
  trivial_pct: z.number().gt(0).max(100.0).default(5.0),
});

export const VendorNetworkRequestSchema = z.object({
  vendor_dataset_id: z.string().min(1),
  employee_dataset_id: z.string().nullable().optional(),
});

export const YoyCompareRequestSchema = z.object({
  prior_dataset_id: z.string().min(1),
  current_dataset_id: z.string().min(1),
  group_by: z.enum(["vendor_name", "gl_account"]).default("vendor_name"),
});
