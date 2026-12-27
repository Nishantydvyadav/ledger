import type { DbClient } from "./client.js";

function ddlStatements(dialect: "sqlite" | "postgresql"): string[] {
  const autoPk =
    dialect === "sqlite"
      ? "INTEGER PRIMARY KEY AUTOINCREMENT"
      : "SERIAL PRIMARY KEY";
  const jsonType = dialect === "sqlite" ? "TEXT" : "JSONB";
  const dtType = dialect === "sqlite" ? "TEXT" : "TIMESTAMPTZ";
  const boolTrue = dialect === "sqlite" ? "1" : "TRUE";
  const boolFalse = dialect === "sqlite" ? "0" : "FALSE";
  const boolType = dialect === "sqlite" ? "INTEGER" : "BOOLEAN";
  const floatType = dialect === "sqlite" ? "REAL" : "DOUBLE PRECISION";

  return [
    `CREATE TABLE IF NOT EXISTS users (
      user_id VARCHAR(36) PRIMARY KEY,
      email VARCHAR(255) NOT NULL UNIQUE,
      full_name VARCHAR(200) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(16) NOT NULL DEFAULT 'AUDITOR',
      organization_name VARCHAR(200) NOT NULL DEFAULT 'LedgerPulse Assurance',
      created_by_auditor_id VARCHAR(36) REFERENCES users(user_id) ON DELETE SET NULL,
      is_active ${boolType} NOT NULL DEFAULT ${boolTrue},
      totp_secret VARCHAR(64),
      is_2fa_enabled ${boolType} NOT NULL DEFAULT ${boolFalse},
      created_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_users_email ON users (email)`,
    `CREATE INDEX IF NOT EXISTS ix_users_role ON users (role)`,
    `CREATE INDEX IF NOT EXISTS ix_users_created_by_auditor_id ON users (created_by_auditor_id)`,

    `CREATE TABLE IF NOT EXISTS audits (
      id VARCHAR(36) PRIMARY KEY,
      name VARCHAR(200) NOT NULL,
      client_name VARCHAR(200) NOT NULL,
      financial_year VARCHAR(32) NOT NULL DEFAULT 'FY 2025',
      status VARCHAR(32) NOT NULL DEFAULT 'created',
      owner_id VARCHAR(36) REFERENCES users(user_id) ON DELETE SET NULL,
      shared_with_client ${boolType} NOT NULL DEFAULT ${boolFalse},
      prepared_by VARCHAR(200),
      prepared_at ${dtType},
      reviewed_by VARCHAR(200),
      reviewed_at ${dtType},
      partner_approved_by VARCHAR(200),
      partner_approved_at ${dtType},
      lock_status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
      config_json ${jsonType} NOT NULL,
      summary_json ${jsonType},
      created_at ${dtType} NOT NULL,
      updated_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_audits_owner_id ON audits (owner_id)`,

    `CREATE TABLE IF NOT EXISTS datasets (
      id VARCHAR(36) PRIMARY KEY,
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      dataset_type VARCHAR(32) NOT NULL DEFAULT 'transactions',
      filename VARCHAR(255) NOT NULL,
      file_path VARCHAR(512) NOT NULL,
      sha256_hash VARCHAR(64) NOT NULL,
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      row_count INTEGER NOT NULL DEFAULT 0,
      diagnostics_json ${jsonType} NOT NULL,
      inferred_mapping_json ${jsonType} NOT NULL,
      confirmed_mapping_json ${jsonType} NOT NULL,
      mapping_confirmed ${boolType} NOT NULL DEFAULT ${boolFalse},
      parent_dataset_id VARCHAR(36) REFERENCES datasets(id) ON DELETE SET NULL,
      extraction_criteria_json ${jsonType},
      source_file_path VARCHAR(512),
      transform_pipeline ${jsonType} NOT NULL,
      uploaded_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_datasets_audit_id ON datasets (audit_id)`,
    `CREATE INDEX IF NOT EXISTS ix_datasets_parent_dataset_id ON datasets (parent_dataset_id)`,

    `CREATE TABLE IF NOT EXISTS transaction_findings (
      id VARCHAR(36) PRIMARY KEY,
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      dataset_id VARCHAR(36) NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
      row_index INTEGER NOT NULL,
      transaction_id VARCHAR(128) NOT NULL,
      tx_date VARCHAR(64),
      amount ${floatType} NOT NULL DEFAULT 0.0,
      vendor_id VARCHAR(128),
      vendor_name VARCHAR(255),
      invoice_no VARCHAR(128),
      po_reference VARCHAR(128),
      grn_reference VARCHAR(128),
      unit_price ${floatType},
      quantity ${floatType},
      raw_record_json ${jsonType} NOT NULL,
      risk_score INTEGER NOT NULL DEFAULT 0,
      severity VARCHAR(16) NOT NULL DEFAULT 'Low',
      triggered_rules_json ${jsonType} NOT NULL,
      score_breakdown_json ${jsonType} NOT NULL,
      three_way_match_json ${jsonType},
      investigation_status VARCHAR(32) NOT NULL DEFAULT 'Open',
      auditor_notes TEXT NOT NULL DEFAULT '',
      client_responses_json ${jsonType} NOT NULL,
      shared_with_client ${boolType} NOT NULL DEFAULT ${boolFalse},
      ai_memo TEXT,
      ai_memo_model VARCHAR(128),
      updated_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_audit_id ON transaction_findings (audit_id)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_dataset_id ON transaction_findings (dataset_id)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_transaction_id ON transaction_findings (transaction_id)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_tx_date ON transaction_findings (tx_date)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_amount ON transaction_findings (amount)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_vendor_name ON transaction_findings (vendor_name)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_risk_score ON transaction_findings (risk_score)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_severity ON transaction_findings (severity)`,
    `CREATE INDEX IF NOT EXISTS ix_transaction_findings_investigation_status ON transaction_findings (investigation_status)`,

    `CREATE TABLE IF NOT EXISTS audit_access (
      id ${autoPk},
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      user_id VARCHAR(36) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      access_level VARCHAR(32) NOT NULL DEFAULT 'CONTRIBUTOR',
      created_at ${dtType} NOT NULL,
      CONSTRAINT uq_audit_access_pair UNIQUE (audit_id, user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS ix_audit_access_audit_id ON audit_access (audit_id)`,
    `CREATE INDEX IF NOT EXISTS ix_audit_access_user_id ON audit_access (user_id)`,

    `CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id VARCHAR(36) PRIMARY KEY,
      user_id VARCHAR(36) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      token_hash VARCHAR(64) NOT NULL,
      expires_at ${dtType} NOT NULL,
      used_at ${dtType},
      created_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_password_reset_tokens_user_id ON password_reset_tokens (user_id)`,
    `CREATE INDEX IF NOT EXISTS ix_password_reset_tokens_token_hash ON password_reset_tokens (token_hash)`,

    `CREATE TABLE IF NOT EXISTS audit_logs (
      id ${autoPk},
      audit_id VARCHAR(36) REFERENCES audits(id) ON DELETE CASCADE,
      transaction_finding_id VARCHAR(36),
      transaction_id VARCHAR(128),
      action VARCHAR(64) NOT NULL,
      actor VARCHAR(128) NOT NULL DEFAULT 'Lead Auditor',
      details_json ${jsonType} NOT NULL,
      created_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_audit_logs_audit_id ON audit_logs (audit_id)`,
    `CREATE INDEX IF NOT EXISTS ix_audit_logs_transaction_finding_id ON audit_logs (transaction_finding_id)`,

    `CREATE TABLE IF NOT EXISTS dataset_integrity_cache (
      cache_key VARCHAR(192) PRIMARY KEY,
      file_hash_sha256 VARCHAR(64) NOT NULL,
      payload_json ${jsonType} NOT NULL,
      created_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_dataset_integrity_cache_file_hash ON dataset_integrity_cache (file_hash_sha256)`,

    `CREATE TABLE IF NOT EXISTS audit_runs (
      id VARCHAR(36) PRIMARY KEY,
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      actor VARCHAR(128) NOT NULL DEFAULT 'Lead Auditor',
      status VARCHAR(32) NOT NULL DEFAULT 'completed',
      rules_executed_json ${jsonType} NOT NULL,
      config_snapshot_json ${jsonType} NOT NULL,
      summary_json ${jsonType} NOT NULL,
      executed_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_audit_runs_audit_id ON audit_runs (audit_id)`,

    `CREATE TABLE IF NOT EXISTS management_letters (
      id VARCHAR(36) PRIMARY KEY,
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      executive_summary TEXT NOT NULL DEFAULT '',
      findings_json ${jsonType} NOT NULL,
      edited_markdown TEXT,
      model_used VARCHAR(128) NOT NULL DEFAULT 'deterministic-isa265',
      created_by VARCHAR(128) NOT NULL DEFAULT 'Lead Auditor',
      created_at ${dtType} NOT NULL,
      updated_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_management_letters_audit_id ON management_letters (audit_id)`,

    `CREATE TABLE IF NOT EXISTS ml_anomaly_signals (
      id VARCHAR(36) PRIMARY KEY,
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      dataset_id VARCHAR(36) NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
      row_index INTEGER NOT NULL,
      transaction_id VARCHAR(128) NOT NULL,
      tx_date VARCHAR(64),
      vendor_name VARCHAR(255),
      amount ${floatType} NOT NULL DEFAULT 0.0,
      anomaly_score ${floatType} NOT NULL DEFAULT 0.0,
      raw_decision_score ${floatType} NOT NULL DEFAULT 0.0,
      is_deterministic_exception ${boolType} NOT NULL DEFAULT ${boolFalse},
      deterministic_rules_json ${jsonType} NOT NULL,
      features_json ${jsonType} NOT NULL,
      feature_contributions_json ${jsonType} NOT NULL,
      explanation TEXT NOT NULL DEFAULT '',
      contamination ${floatType} NOT NULL DEFAULT 0.02,
      created_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_ml_anomaly_signals_audit_id ON ml_anomaly_signals (audit_id)`,
    `CREATE INDEX IF NOT EXISTS ix_ml_anomaly_signals_dataset_id ON ml_anomaly_signals (dataset_id)`,

    `CREATE TABLE IF NOT EXISTS pbc_requests (
      pbc_id VARCHAR(36) PRIMARY KEY,
      audit_id VARCHAR(36) NOT NULL REFERENCES audits(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      category VARCHAR(64) NOT NULL DEFAULT 'transactions',
      description TEXT NOT NULL DEFAULT '',
      due_date VARCHAR(32),
      status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
      linked_dataset_id VARCHAR(36),
      linked_filename VARCHAR(255),
      client_note TEXT NOT NULL DEFAULT '',
      auditor_feedback TEXT NOT NULL DEFAULT '',
      created_by VARCHAR(200) NOT NULL DEFAULT 'Lead Auditor',
      created_at ${dtType} NOT NULL,
      updated_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_pbc_requests_audit_id ON pbc_requests (audit_id)`,

    `CREATE TABLE IF NOT EXISTS materiality_configs (
      audit_id VARCHAR(36) PRIMARY KEY REFERENCES audits(id) ON DELETE CASCADE,
      benchmark_type VARCHAR(32) NOT NULL DEFAULT 'REVENUE',
      benchmark_amount ${floatType} NOT NULL DEFAULT 10000000.0,
      overall_pct ${floatType} NOT NULL DEFAULT 1.0,
      performance_pct ${floatType} NOT NULL DEFAULT 75.0,
      trivial_pct ${floatType} NOT NULL DEFAULT 5.0,
      overall_materiality ${floatType} NOT NULL DEFAULT 100000.0,
      performance_materiality ${floatType} NOT NULL DEFAULT 75000.0,
      clearly_trivial_threshold ${floatType} NOT NULL DEFAULT 5000.0,
      updated_by VARCHAR(200) NOT NULL DEFAULT 'Lead Auditor',
      updated_at ${dtType} NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS notifications (
      notification_id VARCHAR(36) PRIMARY KEY,
      recipient_user_id VARCHAR(36) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      audit_id VARCHAR(36) REFERENCES audits(id) ON DELETE CASCADE,
      type VARCHAR(64) NOT NULL DEFAULT 'INFO',
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      is_read ${boolType} NOT NULL DEFAULT ${boolFalse},
      created_at ${dtType} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS ix_notifications_recipient ON notifications (recipient_user_id)`,
    `CREATE INDEX IF NOT EXISTS ix_notifications_audit_id ON notifications (audit_id)`,
    `CREATE INDEX IF NOT EXISTS ix_notifications_is_read ON notifications (is_read)`,
  ];
}

export async function initDb(client: DbClient): Promise<void> {
  const stmts = ddlStatements(client.dialect);
  for (const stmt of stmts) {
    await client.execute(stmt);
  }

  if (client.dialect === "postgresql") {
    const alterPg = [
      "ALTER TABLE audits ADD COLUMN IF NOT EXISTS owner_id VARCHAR(36)",
      "ALTER TABLE audits ADD COLUMN IF NOT EXISTS shared_with_client BOOLEAN NOT NULL DEFAULT FALSE",
      "ALTER TABLE audits ADD COLUMN IF NOT EXISTS lock_status VARCHAR(32) NOT NULL DEFAULT 'DRAFT'",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by_auditor_id VARCHAR(36)",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret VARCHAR(64)",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_2fa_enabled BOOLEAN NOT NULL DEFAULT FALSE",
    ];
    for (const s of alterPg) {
      await client.execute(s);
    }
  } else {
    const addColSqlite = async (table: string, col: string, ddl: string) => {
      const info = await client.queryAll<{ name: string }>(`PRAGMA table_info(${table})`);
      if (info.length > 0 && !info.some((c) => c.name === col)) {
        await client.execute(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };
    await addColSqlite("datasets", "parent_dataset_id", "parent_dataset_id VARCHAR(36)");
    await addColSqlite("datasets", "extraction_criteria_json", "extraction_criteria_json TEXT");
    await addColSqlite("datasets", "source_file_path", "source_file_path VARCHAR(512)");
    await addColSqlite("datasets", "transform_pipeline", "transform_pipeline TEXT DEFAULT '[]'");
    await addColSqlite("transaction_findings", "client_responses_json", "client_responses_json TEXT DEFAULT '[]'");
    await addColSqlite("transaction_findings", "shared_with_client", "shared_with_client INTEGER NOT NULL DEFAULT 0");
    await addColSqlite("users", "created_by_auditor_id", "created_by_auditor_id VARCHAR(36)");
    await addColSqlite("users", "totp_secret", "totp_secret VARCHAR(64)");
    await addColSqlite("users", "is_2fa_enabled", "is_2fa_enabled INTEGER NOT NULL DEFAULT 0");
    await addColSqlite("audits", "owner_id", "owner_id VARCHAR(36)");
    await addColSqlite("audits", "shared_with_client", "shared_with_client INTEGER NOT NULL DEFAULT 0");
    await addColSqlite("audits", "lock_status", "lock_status VARCHAR(32) NOT NULL DEFAULT 'DRAFT'");
  }
}
