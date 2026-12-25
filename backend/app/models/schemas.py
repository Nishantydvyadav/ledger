from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field


CANONICAL_FIELDS: list[str] = [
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
]


class AuditConfig(BaseModel):
    approval_threshold: float = Field(default=50000.0, gt=0)
    split_lower_pct: float = Field(default=0.90, gt=0, lt=1.0)
    split_window_hours: int = Field(default=48, ge=1, le=720)
    off_hours_start: int = Field(default=21, ge=0, le=23)
    off_hours_end: int = Field(default=7, ge=0, le=23)
    flag_weekends: bool = True
    price_variance_tolerance: float = Field(default=0.01, ge=0.0, le=1.0)
    # CaseWare IDEA 10 analytical parameters
    gap_sequence_column: str = Field(default="invoice_no", min_length=1, max_length=128)
    fuzzy_similarity_threshold: float = Field(default=0.88, ge=0.5, le=1.0)
    fuzzy_same_amount_only: bool = False
    stratification_bands: list[float] = Field(default_factory=lambda: [1000.0, 10000.0, 50000.0, 100000.0])
    aging_as_of_date: str | None = None
    rsf_threshold: float = Field(default=5.0, gt=1.0)
    high_value_percentile: float = Field(default=0.99, ge=0.5, le=0.9999)
    # Journal Entry testing parameters
    rare_pair_max_pct: float = Field(default=0.005, gt=0.0, le=0.25)
    rare_pair_max_count: int = Field(default=2, ge=1, le=50)
    cutoff_days: int = Field(default=3, ge=1, le=31)
    fiscal_year_end_month: int = Field(default=12, ge=1, le=12)


class AuditCreate(BaseModel):
    name: str = Field(min_length=2, max_length=200)
    client_name: str = Field(min_length=2, max_length=200)
    financial_year: str = Field(default="FY 2025", min_length=2, max_length=32)
    config: AuditConfig = Field(default_factory=AuditConfig)


class AuditSummaryResponse(BaseModel):
    total_audited: int = 0
    exception_count: int = 0
    high_risk_count: int = 0
    medium_risk_count: int = 0
    low_risk_count: int = 0
    total_amount_audited: float = 0.0
    flagged_amount_exposure: float = 0.0
    three_way_discrepancy_count: int = 0
    rule_counts: dict[str, int] = Field(default_factory=dict)
    benford: dict[str, Any] = Field(default_factory=dict)
    p99_threshold: float = 0.0
    last_run_at: str | None = None


class DatasetDiagnostics(BaseModel):
    encoding: str
    row_count: int
    column_count: int
    columns: list[str]
    null_primary_keys: int
    duplicate_rows: int
    date_formats: list[str]
    sample_rows: list[dict[str, Any]]


class InferredColumnMapping(BaseModel):
    source_column: str | None = None
    confidence: float = 0.0


class DatasetResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    audit_id: str
    dataset_type: Literal["transactions", "purchase_orders", "grns", "vendor_master", "employee_master"]
    filename: str
    sha256_hash: str
    file_size_bytes: int
    row_count: int
    diagnostics_json: dict[str, Any]
    inferred_mapping_json: dict[str, Any]
    confirmed_mapping_json: dict[str, str | None]
    mapping_confirmed: bool
    parent_dataset_id: str | None = None
    extraction_criteria_json: dict[str, Any] | None = None
    transform_pipeline: list[dict[str, Any]] = Field(default_factory=list)
    uploaded_at: datetime


class ExtractCondition(BaseModel):
    field: str = Field(min_length=1, max_length=128)
    operator: Literal["=", "!=", ">", "<", ">=", "<=", "CONTAINS", "IN", "BETWEEN", "IS_NULL"]
    value: Any = None
    value_end: Any = None


class ExtractGroup(BaseModel):
    logic: Literal["AND", "OR"] = "AND"
    children: list["ExtractGroup | ExtractCondition"] = Field(default_factory=list)


ExtractGroup.model_rebuild()


class DatasetExtractRequest(BaseModel):
    name: str = Field(default="Extracted Subset", min_length=1, max_length=200)
    criteria: ExtractGroup
    preview_only: bool = False


class DatasetSampleRequest(BaseModel):
    method: Literal["random", "stratified", "mus"]
    sample_size: int = Field(default=30, ge=1, le=50000)
    per_stratum_count: int = Field(default=10, ge=1, le=5000)
    stratification_bands: list[float] = Field(default_factory=lambda: [1000.0, 10000.0, 50000.0, 100000.0])
    random_seed: int | None = None
    confidence_level: float = Field(default=95.0, ge=50.0, le=99.9)
    tolerable_misstatement: float | None = None
    actor: str = "Lead Auditor"


class PivotValueSpec(BaseModel):
    field: str = Field(min_length=1, max_length=128)
    agg: Literal["SUM", "COUNT", "AVG", "MIN", "MAX", "COUNT_DISTINCT"] = "SUM"
    label: str | None = None


class PivotFilterSpec(BaseModel):
    field: str = Field(min_length=1, max_length=128)
    values: list[str] = Field(default_factory=list)


class DatasetPivotRequest(BaseModel):
    rows: list[str] = Field(default_factory=list)
    columns: list[str] = Field(default_factory=list)
    values: list[PivotValueSpec] = Field(default_factory=list)
    filters: list[PivotFilterSpec] = Field(default_factory=list)
    limit: int = Field(default=500, ge=1, le=5000)


class TransformStep(BaseModel):
    type: Literal[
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
        "ADD_FORMULA",
    ]
    column: str | None = None
    columns: list[str] | None = None
    new_name: str | None = None
    find_value: str | None = None
    replace_value: str | None = None
    match_case: bool = False
    target_type: Literal["VARCHAR", "DOUBLE", "BIGINT", "DATE"] | None = None
    delimiter: str | None = None
    regex: str | None = None
    into_prefix: str | None = None
    max_parts: int = Field(default=4, ge=2, le=12)
    column_name: str | None = None
    expression: str | None = None


class DatasetTransformRequest(BaseModel):
    steps: list[TransformStep] = Field(default_factory=list)
    preview_only: bool = False


class DatasetFormulaRequest(BaseModel):
    column_name: str = Field(min_length=1, max_length=128)
    expression: str = Field(min_length=1, max_length=2000)
    preview_only: bool = False


class JoinKeyPair(BaseModel):
    left_col: str = Field(min_length=1, max_length=128)
    right_col: str = Field(min_length=1, max_length=128)


class DatasetJoinRequest(BaseModel):
    left_dataset_id: str
    right_dataset_id: str
    join_type: Literal["LEFT", "INNER", "RIGHT", "FULL OUTER"] = "LEFT"
    join_keys: list[JoinKeyPair] = Field(min_length=1)
    fuzzy_normalize: bool = False
    left_columns: list[str] = Field(default_factory=list)
    right_columns: list[str] = Field(default_factory=list)
    output_name: str = Field(default="Joined_Dataset", min_length=1, max_length=200)
    preview_only: bool = False


class MappingConfirmRequest(BaseModel):
    mapping: dict[str, str | None]


class AuditResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    client_name: str
    financial_year: str
    status: str
    owner_id: str | None = None
    shared_with_client: bool = False
    prepared_by: str | None = None
    prepared_at: datetime | None = None
    reviewed_by: str | None = None
    reviewed_at: datetime | None = None
    partner_approved_by: str | None = None
    partner_approved_at: datetime | None = None
    lock_status: Literal["DRAFT", "IN_REVIEW", "FINALIZED_LOCKED"] = "DRAFT"
    config_json: dict[str, Any]
    summary_json: dict[str, Any] | None = None
    created_at: datetime
    updated_at: datetime
    datasets: list[DatasetResponse] = Field(default_factory=list)


class ScoreBreakdownItem(BaseModel):
    rule_id: str
    label: str
    points: int
    evidence: str
    details: dict[str, Any] = Field(default_factory=dict)


class TransactionFindingResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    audit_id: str
    dataset_id: str
    row_index: int
    transaction_id: str
    tx_date: str | None
    amount: float
    vendor_id: str | None
    vendor_name: str | None
    invoice_no: str | None
    po_reference: str | None
    grn_reference: str | None
    unit_price: float | None
    quantity: float | None
    raw_record_json: dict[str, Any]
    risk_score: int
    severity: Literal["High", "Medium", "Low"]
    triggered_rules_json: list[str]
    score_breakdown_json: list[dict[str, Any]]
    three_way_match_json: dict[str, Any] | None = None
    investigation_status: Literal["Open", "In Review", "Escalated", "Closed"]
    auditor_notes: str
    client_responses_json: list[dict[str, Any]] = Field(default_factory=list)
    shared_with_client: bool = False
    ai_memo: str | None = None
    ai_memo_model: str | None = None
    updated_at: datetime


class TransactionListResponse(BaseModel):
    items: list[TransactionFindingResponse]
    total: int
    page: int
    page_size: int


class TransactionUpdateRequest(BaseModel):
    investigation_status: Literal["Open", "In Review", "Escalated", "Closed"] | None = None
    auditor_notes: str | None = None
    actor: str = "Lead Auditor"


class MemoResponse(BaseModel):
    transaction_id: str
    memo: str
    model: str
    evidence_payload: dict[str, Any]


class AuditLogResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    audit_id: str | None = None
    transaction_finding_id: str | None
    transaction_id: str | None
    action: str
    actor: str
    details_json: dict[str, Any]
    created_at: datetime


class AuditRunResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    audit_id: str
    actor: str
    status: str
    rules_executed_json: list[dict[str, Any]]
    config_snapshot_json: dict[str, Any]
    summary_json: dict[str, Any]
    executed_at: datetime


class AuditSimulateRequest(BaseModel):
    split_threshold: float | None = Field(default=None, gt=0)
    approval_threshold: float | None = Field(default=None, gt=0)
    split_lower_pct: float | None = Field(default=None, gt=0, lt=1.0)
    split_window_hours: int | None = Field(default=None, ge=1, le=720)
    price_tolerance_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    price_variance_tolerance: float | None = Field(default=None, ge=0.0, le=1.0)
    high_value_percentile: float | None = Field(default=None, ge=0.5, le=99.99)
    rsf_threshold: float | None = Field(default=None, gt=1.0)
    fuzzy_similarity_threshold: float | None = Field(default=None, ge=0.5, le=1.0)
    off_hours_start: int | None = Field(default=None, ge=0, le=23)
    off_hours_end: int | None = Field(default=None, ge=0, le=23)
    flag_weekends: bool | None = None


UserRole = Literal["AUDITOR", "CLIENT"]


class RegisterRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    full_name: str = Field(min_length=2, max_length=200)
    password: str = Field(min_length=6, max_length=128)
    role: UserRole = "AUDITOR"
    organization_name: str = Field(default="LedgerPulse Assurance", min_length=2, max_length=200)


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    password: str = Field(min_length=1, max_length=128)
    portal_role: UserRole
    totp_code: str | None = Field(default=None, max_length=16)


class UserProfileResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    user_id: str
    email: str
    full_name: str
    role: UserRole
    organization_name: str
    created_by_auditor_id: str | None = None
    is_active: bool
    is_2fa_enabled: bool = False
    created_at: datetime


class AuthTokenResponse(BaseModel):
    access_token: str | None = None
    token_type: str = "bearer"
    expires_in: int = 0
    user: UserProfileResponse | None = None
    requires_2fa: bool = False


class TwoFaSetupResponse(BaseModel):
    secret: str
    otpauth_uri: str
    qr_code_data_url: str
    is_2fa_enabled: bool = False


class TwoFaVerifyRequest(BaseModel):
    totp_code: str = Field(min_length=6, max_length=16)


class TwoFaDisableRequest(BaseModel):
    password: str | None = Field(default=None, max_length=128)
    totp_code: str | None = Field(default=None, max_length=16)


class TwoFaStatusResponse(BaseModel):
    is_2fa_enabled: bool
    message: str


class AuditAccessAssignRequest(BaseModel):
    user_id: str | None = None
    email: str | None = None
    access_level: Literal["OWNER", "CONTRIBUTOR", "VIEWER"] = "CONTRIBUTOR"


class AuditAccessResponse(BaseModel):
    id: int
    audit_id: str
    user_id: str
    email: str
    full_name: str
    role: UserRole
    organization_name: str
    access_level: str
    created_at: datetime


class ClientInquiryCommentRequest(BaseModel):
    message: str = Field(min_length=1, max_length=4000)
    is_internal: bool = False


class ClientSharedInquiryResponse(BaseModel):
    id: str
    audit_id: str
    transaction_id: str
    tx_date: str | None
    amount: float
    vendor_name: str | None
    invoice_no: str | None
    po_reference: str | None
    investigation_status: str
    triggered_rules: list[str] = Field(default_factory=list)
    evidence_items: list[str] = Field(default_factory=list)
    client_responses: list[dict[str, Any]] = Field(default_factory=list)
    updated_at: datetime


class AuditShareReportsRequest(BaseModel):
    shared_with_client: bool


class ForgotPasswordRequest(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    portal_role: UserRole


class ForgotPasswordResponse(BaseModel):
    message: str
    dev_reset_url: str | None = None


class ResetPasswordRequest(BaseModel):
    token: str = Field(min_length=10, max_length=256)
    new_password: str = Field(min_length=8, max_length=128)
    portal_role: UserRole


class ResetPasswordResponse(BaseModel):
    message: str
    portal_role: UserRole


class SeedDemosRequest(BaseModel):
    count: int = Field(default=4, ge=1, le=4)


class SeedDemoAuditItem(BaseModel):
    audit_id: str
    name: str
    client_name: str
    financial_year: str
    row_count: int
    exception_count: int


class SeedDemosResponse(BaseModel):
    created: list[SeedDemoAuditItem] = Field(default_factory=list)
    skipped_count: int = 0
    message: str


class ClientAuditAssignmentSummary(BaseModel):
    id: str
    name: str
    client_name: str
    financial_year: str
    status: str
    access_level: str


class ClientManagedResponse(BaseModel):
    user_id: str
    email: str
    full_name: str
    role: UserRole
    organization_name: str
    created_by_auditor_id: str | None = None
    is_active: bool
    created_at: datetime
    assigned_audit_count: int = 0
    assigned_audits: list[ClientAuditAssignmentSummary] = Field(default_factory=list)
    temporary_password: str | None = None


class ClientCreateRequest(BaseModel):
    full_name: str = Field(min_length=2, max_length=200)
    organization_name: str = Field(min_length=2, max_length=200)
    email: str = Field(min_length=3, max_length=255)
    password: str | None = Field(default=None, max_length=128)
    audit_ids: list[str] = Field(default_factory=list)


class ClientAssignAuditsRequest(BaseModel):
    audit_ids: list[str] = Field(default_factory=list)
    mode: Literal["set", "add", "revoke"] = "set"


class ClientResetPasswordRequest(BaseModel):
    new_password: str | None = Field(default=None, max_length=128)


class ClientResetPasswordResponse(BaseModel):
    user_id: str
    email: str
    temporary_password: str


class ClientStatusUpdateRequest(BaseModel):
    is_active: bool


class AskLedgerRequest(BaseModel):
    question: str = Field(min_length=2, max_length=1000)
    dataset_id: str


class AskLedgerResponse(BaseModel):
    question: str
    sql: str
    columns: list[str]
    rows: list[dict[str, Any]]
    row_count: int
    used_llm: bool = False
    model: str


class ManagementLetterFindingSection(BaseModel):
    finding_title: str
    rule_id: str
    severity: str = "High"
    exposure_amount: float = 0.0
    affected_count: int = 0
    vendors: list[str] = Field(default_factory=list)
    observation: str
    risk_impact: str
    root_cause: str
    recommendation: str


class ManagementLetterResponse(BaseModel):
    id: str
    audit_id: str
    title: str
    executive_summary: str
    findings: list[ManagementLetterFindingSection] = Field(default_factory=list)
    edited_markdown: str | None = None
    model_used: str
    created_by: str
    created_at: datetime
    updated_at: datetime


class ManagementLetterUpdateRequest(BaseModel):
    title: str | None = Field(default=None, min_length=2, max_length=255)
    executive_summary: str | None = None
    findings: list[ManagementLetterFindingSection] | None = None
    edited_markdown: str | None = None


class MlAnomaliesRequest(BaseModel):
    dataset_id: str
    contamination: float = Field(default=0.02, ge=0.005, le=0.25)


class MlFeatureContribution(BaseModel):
    feature: str
    label: str
    value: float
    population_mean: float
    z_score: float
    direction: Literal["high", "low"]


class MlAnomalySignalResponse(BaseModel):
    id: str
    audit_id: str
    dataset_id: str
    row_index: int
    transaction_id: str
    tx_date: str | None = None
    vendor_name: str | None = None
    amount: float
    anomaly_score: float
    raw_decision_score: float
    is_deterministic_exception: bool
    deterministic_rules: list[str] = Field(default_factory=list)
    features: dict[str, Any] = Field(default_factory=dict)
    feature_contributions: list[MlFeatureContribution] = Field(default_factory=list)
    explanation: str
    contamination: float


class MlScatterPoint(BaseModel):
    row_index: int
    transaction_id: str
    vendor_name: str | None = None
    amount: float
    anomaly_score: float
    is_ml_outlier: bool
    is_deterministic_exception: bool


class MlAnomaliesSummaryStats(BaseModel):
    total_rows: int
    flagged_count: int
    novel_ml_only_count: int
    overlap_caat_count: int
    contamination: float
    features_used: list[str] = Field(default_factory=list)


class MlAnomaliesResponse(BaseModel):
    dataset_id: str
    stats: MlAnomaliesSummaryStats
    signals: list[MlAnomalySignalResponse] = Field(default_factory=list)
    scatter_points: list[MlScatterPoint] = Field(default_factory=list)


class SignOffRequest(BaseModel):
    stage: Literal["Prepared", "Reviewed", "Partner Approved & Locked"]
    note: str | None = Field(default=None, max_length=500)


class PbcCreateRequest(BaseModel):
    title: str = Field(min_length=2, max_length=255)
    category: Literal["transactions", "purchase_orders", "grns", "supporting_doc"] = "transactions"
    description: str = Field(default="", max_length=2000)
    due_date: str | None = Field(default=None, max_length=32)


class PbcUpdateRequest(BaseModel):
    title: str | None = Field(default=None, min_length=2, max_length=255)
    category: Literal["transactions", "purchase_orders", "grns", "supporting_doc"] | None = None
    description: str | None = Field(default=None, max_length=2000)
    due_date: str | None = Field(default=None, max_length=32)


class PbcReviewRequest(BaseModel):
    status: Literal["VERIFIED", "REJECTED"]
    auditor_feedback: str = Field(default="", max_length=2000)


class PbcRequestResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    pbc_id: str
    audit_id: str
    title: str
    category: str
    description: str
    due_date: str | None = None
    status: Literal["PENDING", "UPLOADED", "VERIFIED", "REJECTED"]
    linked_dataset_id: str | None = None
    linked_filename: str | None = None
    client_note: str = ""
    auditor_feedback: str = ""
    created_by: str
    created_at: datetime
    updated_at: datetime


class MaterialityUpdateRequest(BaseModel):
    benchmark_type: Literal["REVENUE", "TOTAL_ASSETS", "NET_PROFIT"] = "REVENUE"
    benchmark_amount: float = Field(gt=0)
    overall_pct: float = Field(gt=0, le=50.0)
    performance_pct: float = Field(default=75.0, gt=0, le=100.0)
    trivial_pct: float = Field(default=5.0, ge=0, le=50.0)


class MaterialityConfigResponse(BaseModel):
    audit_id: str
    benchmark_type: Literal["REVENUE", "TOTAL_ASSETS", "NET_PROFIT"]
    benchmark_amount: float
    overall_pct: float
    performance_pct: float
    trivial_pct: float
    overall_materiality: float
    performance_materiality: float
    clearly_trivial_threshold: float
    updated_by: str
    updated_at: datetime | None = None


class VendorNetworkRequest(BaseModel):
    vendor_dataset_id: str
    employee_dataset_id: str | None = None


class VendorNetworkNode(BaseModel):
    id: str
    label: str
    type: Literal["VENDOR", "EMPLOYEE", "BANK", "TAX_ID", "ADDRESS", "PHONE", "EMAIL"]
    flagged: bool = False


class VendorNetworkEdge(BaseModel):
    source: str
    target: str
    relation: str


class VendorConflictEntity(BaseModel):
    entity_type: Literal["VENDOR", "EMPLOYEE"]
    entity_id: str
    entity_name: str


class VendorConflictCluster(BaseModel):
    cluster_id: str
    shared_type: str
    shared_value: str
    risk_level: Literal["HIGH", "MEDIUM"]
    reason: str
    entities: list[VendorConflictEntity] = Field(default_factory=list)


class VendorNetworkResponse(BaseModel):
    vendor_count: int
    employee_count: int = 0
    conflict_count: int
    flagged_vendor_count: int
    flagged_employee_count: int = 0
    nodes: list[VendorNetworkNode] = Field(default_factory=list)
    edges: list[VendorNetworkEdge] = Field(default_factory=list)
    clusters: list[VendorConflictCluster] = Field(default_factory=list)


class YoyCompareRequest(BaseModel):
    prior_dataset_id: str
    current_dataset_id: str
    group_by: Literal["vendor_name", "gl_account"] = "vendor_name"


class YoyVarianceRow(BaseModel):
    norm_key: str
    entity_name: str
    prior_count: int
    current_count: int
    prior_total: float
    current_total: float
    abs_variance: float
    pct_variance: float | None = None
    classification: Literal["SPIKE", "DROP", "NEW_VENDOR", "MISSING_RECURRING", "STABLE"]


class YoyCompareSummary(BaseModel):
    prior_grand_total: float
    current_grand_total: float
    net_variance: float
    net_pct_variance: float | None = None
    entity_count: int
    new_vendors_count: int
    missing_recurring_count: int
    spikes_count: int
    drops_count: int


class YoyCompareResponse(BaseModel):
    group_by: Literal["vendor_name", "gl_account"]
    prior_dataset_name: str
    current_dataset_name: str
    summary: YoyCompareSummary
    top_10_chart: list[YoyVarianceRow] = Field(default_factory=list)
    rows: list[YoyVarianceRow] = Field(default_factory=list)


class NotificationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    notification_id: str
    recipient_user_id: str
    audit_id: str | None = None
    type: str
    title: str
    message: str
    is_read: bool
    created_at: datetime


class NotificationListResponse(BaseModel):
    items: list[NotificationResponse] = Field(default_factory=list)
    unread_count: int = 0
