from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Generator
import uuid

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, JSON, String, Text, UniqueConstraint, create_engine, inspect, text
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, relationship, sessionmaker

from app.config import settings


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def new_uuid() -> str:
    return str(uuid.uuid4())


class Base(DeclarativeBase):
    pass


class Audit(Base):
    __tablename__ = "audits"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    client_name: Mapped[str] = mapped_column(String(200), nullable=False)
    financial_year: Mapped[str] = mapped_column(String(32), nullable=False, default="FY 2025")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="created")
    owner_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("users.user_id", ondelete="SET NULL"), nullable=True, index=True)
    shared_with_client: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    prepared_by: Mapped[str | None] = mapped_column(String(200), nullable=True)
    prepared_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reviewed_by: Mapped[str | None] = mapped_column(String(200), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    partner_approved_by: Mapped[str | None] = mapped_column(String(200), nullable=True)
    partner_approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    lock_status: Mapped[str] = mapped_column(String(32), nullable=False, default="DRAFT")
    config_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    summary_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, onupdate=utc_now)

    datasets: Mapped[list["Dataset"]] = relationship(back_populates="audit", cascade="all, delete-orphan")
    findings: Mapped[list["TransactionFinding"]] = relationship(back_populates="audit", cascade="all, delete-orphan")
    logs: Mapped[list["AuditLog"]] = relationship(back_populates="audit", cascade="all, delete-orphan")


class Dataset(Base):
    __tablename__ = "datasets"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True)
    dataset_type: Mapped[str] = mapped_column(String(32), nullable=False, default="transactions")
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    file_path: Mapped[str] = mapped_column(String(512), nullable=False)
    sha256_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    file_size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    row_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    diagnostics_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    inferred_mapping_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    confirmed_mapping_json: Mapped[dict[str, str | None]] = mapped_column(JSON, nullable=False, default=dict)
    mapping_confirmed: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    parent_dataset_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("datasets.id", ondelete="SET NULL"), nullable=True, index=True)
    extraction_criteria_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    source_file_path: Mapped[str | None] = mapped_column(String(512), nullable=True)
    transform_pipeline: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    uploaded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)

    audit: Mapped["Audit"] = relationship(back_populates="datasets")


class TransactionFinding(Base):
    __tablename__ = "transaction_findings"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True)
    dataset_id: Mapped[str] = mapped_column(String(36), ForeignKey("datasets.id", ondelete="CASCADE"), index=True)
    row_index: Mapped[int] = mapped_column(Integer, nullable=False)
    transaction_id: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    tx_date: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    amount: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, index=True)
    vendor_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    vendor_name: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    invoice_no: Mapped[str | None] = mapped_column(String(128), nullable=True)
    po_reference: Mapped[str | None] = mapped_column(String(128), nullable=True)
    grn_reference: Mapped[str | None] = mapped_column(String(128), nullable=True)
    unit_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    quantity: Mapped[float | None] = mapped_column(Float, nullable=True)
    raw_record_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)

    risk_score: Mapped[int] = mapped_column(Integer, nullable=False, default=0, index=True)
    severity: Mapped[str] = mapped_column(String(16), nullable=False, default="Low", index=True)
    triggered_rules_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    score_breakdown_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    three_way_match_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)

    investigation_status: Mapped[str] = mapped_column(String(32), nullable=False, default="Open", index=True)
    auditor_notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    client_responses_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    shared_with_client: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    ai_memo: Mapped[str | None] = mapped_column(Text, nullable=True)
    ai_memo_model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, onupdate=utc_now)

    audit: Mapped["Audit"] = relationship(back_populates="findings")


class User(Base):
    __tablename__ = "users"

    user_id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True, nullable=False)
    full_name: Mapped[str] = mapped_column(String(200), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False, default="AUDITOR", index=True)
    organization_name: Mapped[str] = mapped_column(String(200), nullable=False, default="LedgerPulse Assurance")
    created_by_auditor_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("users.user_id", ondelete="SET NULL"), nullable=True, index=True)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    totp_secret: Mapped[str | None] = mapped_column(String(64), nullable=True)
    is_2fa_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class AuditAccess(Base):
    __tablename__ = "audit_access"
    __table_args__ = (UniqueConstraint("audit_id", "user_id", name="uq_audit_access_pair"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True, nullable=False)
    user_id: Mapped[str] = mapped_column(String(36), ForeignKey("users.user_id", ondelete="CASCADE"), index=True, nullable=False)
    access_level: Mapped[str] = mapped_column(String(32), nullable=False, default="CONTRIBUTOR")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PasswordResetToken(Base):
    __tablename__ = "password_reset_tokens"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    user_id: Mapped[str] = mapped_column(String(36), ForeignKey("users.user_id", ondelete="CASCADE"), index=True, nullable=False)
    token_hash: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    audit_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), nullable=True, index=True)
    transaction_finding_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    transaction_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    action: Mapped[str] = mapped_column(String(64), nullable=False)
    actor: Mapped[str] = mapped_column(String(128), nullable=False, default="Lead Auditor")
    details_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)

    audit: Mapped["Audit"] = relationship(back_populates="logs")


class DatasetIntegrityCache(Base):
    __tablename__ = "dataset_integrity_cache"

    cache_key: Mapped[str] = mapped_column(String(192), primary_key=True)
    file_hash_sha256: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class AuditRun(Base):
    __tablename__ = "audit_runs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True)
    actor: Mapped[str] = mapped_column(String(128), nullable=False, default="Lead Auditor")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="completed")
    rules_executed_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    config_snapshot_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    summary_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    executed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class ManagementLetter(Base):
    __tablename__ = "management_letters"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True, nullable=False)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    executive_summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    findings_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    edited_markdown: Mapped[str | None] = mapped_column(Text, nullable=True)
    model_used: Mapped[str] = mapped_column(String(128), nullable=False, default="deterministic-isa265")
    created_by: Mapped[str] = mapped_column(String(128), nullable=False, default="Lead Auditor")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, onupdate=utc_now)


class MlAnomalySignal(Base):
    __tablename__ = "ml_anomaly_signals"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True, nullable=False)
    dataset_id: Mapped[str] = mapped_column(String(36), ForeignKey("datasets.id", ondelete="CASCADE"), index=True, nullable=False)
    row_index: Mapped[int] = mapped_column(Integer, nullable=False)
    transaction_id: Mapped[str] = mapped_column(String(128), nullable=False)
    tx_date: Mapped[str | None] = mapped_column(String(64), nullable=True)
    vendor_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    amount: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    anomaly_score: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    raw_decision_score: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    is_deterministic_exception: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    deterministic_rules_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    features_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    feature_contributions_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    explanation: Mapped[str] = mapped_column(Text, nullable=False, default="")
    contamination: Mapped[float] = mapped_column(Float, nullable=False, default=0.02)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PbcRequest(Base):
    __tablename__ = "pbc_requests"

    pbc_id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True, nullable=False)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    category: Mapped[str] = mapped_column(String(64), nullable=False, default="transactions")
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    due_date: Mapped[str | None] = mapped_column(String(32), nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="PENDING")
    linked_dataset_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    linked_filename: Mapped[str | None] = mapped_column(String(255), nullable=True)
    client_note: Mapped[str] = mapped_column(Text, nullable=False, default="")
    auditor_feedback: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_by: Mapped[str] = mapped_column(String(200), nullable=False, default="Lead Auditor")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, onupdate=utc_now)


class MaterialityConfig(Base):
    __tablename__ = "materiality_configs"

    audit_id: Mapped[str] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), primary_key=True)
    benchmark_type: Mapped[str] = mapped_column(String(32), nullable=False, default="REVENUE")
    benchmark_amount: Mapped[float] = mapped_column(Float, nullable=False, default=10000000.0)
    overall_pct: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    performance_pct: Mapped[float] = mapped_column(Float, nullable=False, default=75.0)
    trivial_pct: Mapped[float] = mapped_column(Float, nullable=False, default=5.0)
    overall_materiality: Mapped[float] = mapped_column(Float, nullable=False, default=100000.0)
    performance_materiality: Mapped[float] = mapped_column(Float, nullable=False, default=75000.0)
    clearly_trivial_threshold: Mapped[float] = mapped_column(Float, nullable=False, default=5000.0)
    updated_by: Mapped[str] = mapped_column(String(200), nullable=False, default="Lead Auditor")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, onupdate=utc_now)


class Notification(Base):
    __tablename__ = "notifications"

    notification_id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    recipient_user_id: Mapped[str] = mapped_column(String(36), ForeignKey("users.user_id", ondelete="CASCADE"), index=True, nullable=False)
    audit_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("audits.id", ondelete="CASCADE"), index=True, nullable=True)
    type: Mapped[str] = mapped_column(String(64), nullable=False, default="INFO")
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False, default="")
    is_read: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


is_sqlite = settings.database_url.startswith("sqlite")
if is_sqlite:
    engine = create_engine(
        settings.database_url,
        echo=False,
        future=True,
        connect_args={"check_same_thread": False},
    )
else:
    engine = create_engine(
        settings.database_url,
        echo=False,
        future=True,
        pool_pre_ping=True,
        pool_recycle=300,
        connect_args={"connect_timeout": 10},
    )
session_maker = sessionmaker(bind=engine, expire_on_commit=False, class_=Session)


def init_db() -> None:
    Base.metadata.create_all(bind=engine)
    if settings.database_url.startswith("sqlite"):
        with engine.begin() as conn:
            cols = {row[1] for row in conn.execute(text("PRAGMA table_info(datasets)")).fetchall()}
            if "parent_dataset_id" not in cols:
                conn.execute(text("ALTER TABLE datasets ADD COLUMN parent_dataset_id VARCHAR(36)"))
            if "extraction_criteria_json" not in cols:
                conn.execute(text("ALTER TABLE datasets ADD COLUMN extraction_criteria_json JSON"))
            if "source_file_path" not in cols:
                conn.execute(text("ALTER TABLE datasets ADD COLUMN source_file_path VARCHAR(512)"))
            if "transform_pipeline" not in cols:
                conn.execute(text("ALTER TABLE datasets ADD COLUMN transform_pipeline JSON DEFAULT '[]'"))

            tf_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(transaction_findings)")).fetchall()}
            if "client_responses_json" not in tf_cols:
                conn.execute(text("ALTER TABLE transaction_findings ADD COLUMN client_responses_json JSON DEFAULT '[]'"))
            if "shared_with_client" not in tf_cols:
                conn.execute(text("ALTER TABLE transaction_findings ADD COLUMN shared_with_client BOOLEAN NOT NULL DEFAULT 0"))

            user_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(users)")).fetchall()}
            if user_cols:
                if "organization_name" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN organization_name VARCHAR(200) NOT NULL DEFAULT 'LedgerPulse Assurance'"))
                if "created_by_auditor_id" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN created_by_auditor_id VARCHAR(36)"))
                if "is_active" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT 1"))
                if "totp_secret" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN totp_secret VARCHAR(64)"))
                if "is_2fa_enabled" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN is_2fa_enabled BOOLEAN NOT NULL DEFAULT 0"))
                if "created_at" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN created_at DATETIME"))

            audit_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(audits)")).fetchall()}
            if audit_cols and "owner_id" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN owner_id VARCHAR(36)"))
            if audit_cols and "shared_with_client" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN shared_with_client BOOLEAN NOT NULL DEFAULT 0"))
            if audit_cols and "prepared_by" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN prepared_by VARCHAR(200)"))
            if audit_cols and "prepared_at" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN prepared_at DATETIME"))
            if audit_cols and "reviewed_by" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN reviewed_by VARCHAR(200)"))
            if audit_cols and "reviewed_at" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN reviewed_at DATETIME"))
            if audit_cols and "partner_approved_by" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN partner_approved_by VARCHAR(200)"))
            if audit_cols and "partner_approved_at" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN partner_approved_at DATETIME"))
            if audit_cols and "lock_status" not in audit_cols:
                conn.execute(text("ALTER TABLE audits ADD COLUMN lock_status VARCHAR(32) NOT NULL DEFAULT 'DRAFT'"))

            log_info = conn.execute(text("PRAGMA table_info(audit_logs)")).fetchall()
            audit_id_col = next((row for row in log_info if row[1] == "audit_id"), None)
            if audit_id_col and audit_id_col[3] == 1:
                conn.execute(text("""
                    CREATE TABLE audit_logs_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        audit_id VARCHAR(36) REFERENCES audits(id) ON DELETE CASCADE,
                        transaction_finding_id VARCHAR(36),
                        transaction_id VARCHAR(128),
                        action VARCHAR(64) NOT NULL,
                        actor VARCHAR(128) NOT NULL,
                        details_json JSON NOT NULL,
                        created_at DATETIME NOT NULL
                    )
                """))
                conn.execute(text("INSERT INTO audit_logs_new SELECT id, audit_id, transaction_finding_id, transaction_id, action, actor, details_json, created_at FROM audit_logs"))
                conn.execute(text("DROP TABLE audit_logs"))
                conn.execute(text("ALTER TABLE audit_logs_new RENAME TO audit_logs"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_audit_logs_audit_id ON audit_logs (audit_id)"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_audit_logs_transaction_finding_id ON audit_logs (transaction_finding_id)"))
    else:
        inspector = inspect(engine)
        existing_tables = set(inspector.get_table_names())
        with engine.begin() as conn:
            if "audits" in existing_tables:
                audit_cols = {c["name"] for c in inspector.get_columns("audits")}
                if "owner_id" not in audit_cols:
                    conn.execute(text("ALTER TABLE audits ADD COLUMN IF NOT EXISTS owner_id VARCHAR(36)"))
                if "shared_with_client" not in audit_cols:
                    conn.execute(text("ALTER TABLE audits ADD COLUMN IF NOT EXISTS shared_with_client BOOLEAN NOT NULL DEFAULT FALSE"))
                if "lock_status" not in audit_cols:
                    conn.execute(text("ALTER TABLE audits ADD COLUMN IF NOT EXISTS lock_status VARCHAR(32) NOT NULL DEFAULT 'DRAFT'"))
            if "users" in existing_tables:
                user_cols = {c["name"] for c in inspector.get_columns("users")}
                if "created_by_auditor_id" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by_auditor_id VARCHAR(36)"))
                if "totp_secret" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret VARCHAR(64)"))
                if "is_2fa_enabled" not in user_cols:
                    conn.execute(text("ALTER TABLE users ADD COLUMN IF NOT EXISTS is_2fa_enabled BOOLEAN NOT NULL DEFAULT FALSE"))


def get_db() -> Generator[Session, None, None]:
    db = session_maker()
    try:
        yield db
    finally:
        db.close()
