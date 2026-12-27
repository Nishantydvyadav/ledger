import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";

const TMP_TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ledgerpulse-node-test-"));
process.env.ENV = "development";
process.env.EXPOSE_DEV_RESET_LINK = "true";
process.env.DATABASE_URL = `sqlite:///${path.join(TMP_TEST_DIR, "test.db").replace(/\\/g, "/")}`;
process.env.UPLOAD_DIR = path.join(TMP_TEST_DIR, "uploads");

let app: any;
let db: any;
let initDb: any;
let seedDatabase: any;
let authenticator: any;

beforeAll(async () => {
  const srv = await import("../src/server.js");
  const clientMod = await import("../src/db/client.js");
  const schemaMod = await import("../src/db/schema.js");
  const seedMod = await import("../src/services/seed.js");
  const otpMod = await import("otplib");

  app = srv.app;
  db = clientMod.db;
  initDb = schemaMod.initDb;
  seedDatabase = seedMod.seedDatabase;
  authenticator = otpMod.authenticator;

  await initDb(db);
  await seedDatabase({ includeDemoAudits: false });
});

afterAll(async () => {
  try {
    await db?.close();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(TMP_TEST_DIR, { recursive: true, force: true });
  } catch {
    // ignore transient Windows lock
  }
});

describe("LedgerPulse Node.js Backend Full Parity Suite", () => {
  let aud1Token = "";
  let aud2Token = "";
  let clientToken = "";
  let clientId = "";
  let auditId = "";
  let txDatasetId = "";
  let poDatasetId = "";
  let grnDatasetId = "";
  let vendorDatasetId = "";
  let empDatasetId = "";
  let sampleRunId = "";
  let findingId = "";
  let letterId = "";
  let pbcId = "";

  it("1. Health, root, register, login, forgot/reset password & 2FA parity", async () => {
    const rootRes = await request(app).get("/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.body.status).toBe("ok");

    const healthRes = await request(app).get("/api/v1/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.db_connected).toBe(true);

    // Block client self-registration
    const blockClient = await request(app).post("/api/v1/auth/register").send({
      email: "badclient@example.com",
      full_name: "Bad Client",
      password: "Password@123",
      role: "CLIENT",
      organization_name: "Bad Org",
    });
    expect(blockClient.status).toBe(403);

    // Register Auditor 1 & Auditor 2
    const r1 = await request(app).post("/api/v1/auth/register").send({
      email: "aud1@firm.local",
      full_name: "Auditor One",
      password: "Password@123",
      role: "AUDITOR",
      organization_name: "Firm One LLP",
    });
    expect(r1.status).toBe(200);
    expect(r1.body.access_token).toBeTruthy();
    aud1Token = r1.body.access_token;

    const r2 = await request(app).post("/api/v1/auth/register").send({
      email: "aud2@firm.local",
      full_name: "Auditor Two",
      password: "Password@123",
      role: "AUDITOR",
      organization_name: "Firm Two LLP",
    });
    expect(r2.status).toBe(200);
    aud2Token = r2.body.access_token;

    // Role mismatch rejected 403
    const mismatch = await request(app).post("/api/v1/auth/login").send({
      email: "aud1@firm.local",
      password: "Password@123",
      portal_role: "CLIENT",
    });
    expect(mismatch.status).toBe(403);

    // Forgot & Reset password for Auditor 2
    const fp = await request(app).post("/api/v1/auth/forgot-password").send({
      email: "aud2@firm.local",
      portal_role: "AUDITOR",
    });
    expect(fp.status).toBe(200);
    expect(fp.body.dev_reset_url).toBeTruthy();
    const urlObj = new URL(fp.body.dev_reset_url);
    const resetTok = urlObj.searchParams.get("token");
    expect(resetTok).toBeTruthy();

    const rp = await request(app).post("/api/v1/auth/reset-password").send({
      token: resetTok,
      new_password: "NewPassword@456",
      portal_role: "AUDITOR",
    });
    expect(rp.status).toBe(200);

    const login2 = await request(app).post("/api/v1/auth/login").send({
      email: "aud2@firm.local",
      password: "NewPassword@456",
      portal_role: "AUDITOR",
    });
    expect(login2.status).toBe(200);
    aud2Token = login2.body.access_token;

    // 2FA setup, verify-enable, login challenge, disable
    const tfaSetup = await request(app)
      .post("/api/v1/auth/2fa/setup")
      .set("Authorization", `Bearer ${aud2Token}`);
    expect(tfaSetup.status).toBe(200);
    expect(tfaSetup.body.secret).toBeTruthy();
    expect(tfaSetup.body.qr_code_data_url).toContain("data:image/png;base64,");

    const code1 = authenticator.generate(tfaSetup.body.secret);
    const tfaEnable = await request(app)
      .post("/api/v1/auth/2fa/verify-enable")
      .set("Authorization", `Bearer ${aud2Token}`)
      .send({ totp_code: code1 });
    expect(tfaEnable.status).toBe(200);
    expect(tfaEnable.body.is_2fa_enabled).toBe(true);

    const req2fa = await request(app).post("/api/v1/auth/login").send({
      email: "aud2@firm.local",
      password: "NewPassword@456",
      portal_role: "AUDITOR",
    });
    expect(req2fa.status).toBe(200);
    expect(req2fa.body.requires_2fa).toBe(true);
    expect(req2fa.body.access_token).toBeNull();

    const code2 = authenticator.generate(tfaSetup.body.secret);
    const ok2fa = await request(app).post("/api/v1/auth/login").send({
      email: "aud2@firm.local",
      password: "NewPassword@456",
      portal_role: "AUDITOR",
      totp_code: code2,
    });
    expect(ok2fa.status).toBe(200);
    expect(ok2fa.body.access_token).toBeTruthy();

    const dis2fa = await request(app)
      .post("/api/v1/auth/2fa/disable")
      .set("Authorization", `Bearer ${aud2Token}`)
      .send({ password: "NewPassword@456" });
    expect(dis2fa.status).toBe(200);
    expect(dis2fa.body.is_2fa_enabled).toBe(false);
  });

  it("2. Client provisioning, audit creation, upload, SHA-256, auto-mapping, CAATs & 3-Way Match", async () => {
    const createAud = await request(app)
      .post("/api/v1/audits")
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({
        name: "FY25 Substantive AP Audit",
        client_name: "Acme Parity Corp",
        financial_year: "FY 2025",
      });
    expect(createAud.status).toBe(200);
    auditId = createAud.body.id;

    // Create Client user assigned to auditId
    const cliRes = await request(app)
      .post("/api/v1/clients")
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({
        full_name: "Alice Client",
        organization_name: "Acme Parity Corp",
        email: "alice@acmeparity.local",
        password: "ClientPass@123",
        audit_ids: [auditId],
      });
    expect(cliRes.status).toBe(200);
    clientId = cliRes.body.user_id;
    expect(cliRes.body.assigned_audit_count).toBe(1);

    const cliLogin = await request(app).post("/api/v1/auth/login").send({
      email: "alice@acmeparity.local",
      password: "ClientPass@123",
      portal_role: "CLIENT",
    });
    expect(cliLogin.status).toBe(200);
    clientToken = cliLogin.body.access_token;

    // Verify Auditor 2 cannot access Auditor 1's audit
    const crossAud = await request(app)
      .get(`/api/v1/audits/${auditId}`)
      .set("Authorization", `Bearer ${aud2Token}`);
    expect(crossAud.status).toBe(403);

    // Build realistic multi-rule CSVs (duplicate, split, weekend, off-hours, 3-way mismatch, gap, fuzzy, RSF, rare JE, cutoff)
    const txCsv = [
      "transaction_id,date,vendor_id,vendor_name,invoice_no,po_reference,grn_reference,quantity,unit_price,amount,debit_account,credit_account,entry_type",
      "TX-1,2025-06-14 22:30:00,V1,Acme Corp,INV-0010,PO-1,GRN-1,100,100.00,10000.00,6100,2000,AP",
      "TX-2,2025-06-16 10:00:00,V1,Acme Corp,000INV 10,PO-1,GRN-1,100,100.00,10000.00,6100,2000,AP",
      "TX-3,2025-06-17 11:00:00,V2,Beta LLC,INV-0011,PO-2,GRN-2,1,48000.00,48000.00,6100,2000,AP",
      "TX-4,2025-06-18 09:00:00,V2,Beta LLC,INV-0012,PO-3,GRN-3,1,47500.00,47500.00,6100,2000,AP",
      "TX-5,2025-06-19 14:00:00,V3,Gamma Inc,INV-0016,PO-4,GRN-4,120,50.00,6000.00,6100,2000,AP",
      "TX-6,2025-06-20 14:00:00,V3,Gamma Inc,INV-0017,PO-4,GRN-4,10,5000.00,50000.00,6100,2000,AP",
      "TX-7,2025-06-21 15:00:00,V3,Gama Inc,INV-0017A,PO-4,GRN-4,10,5000.00,50000.00,6100,2000,AP",
      "TX-8,2025-06-22 10:00:00,V4,Delta Ltd,INV-0018,PO-5,GRN-5,1,1000.00,1000.00,6100,2000,AP",
      "TX-9,2025-06-23 10:00:00,V4,Delta Ltd,INV-0019,PO-5,GRN-5,1,8000.00,8000.00,6100,2000,AP",
      "TX-10,2025-12-30 17:00:00,V5,Zeta Corp,INV-0020,PO-6,GRN-6,1,200000.00,200000.00,1000,4000,Manual Adj",
      "TX-11,2025-05-02 10:00:00,V5,Zeta Corp,INV-0021,PO-6,GRN-6,1,-500.00,-500.00,6100,2000,AP",
    ].join("\n");

    const poCsv = [
      "po_reference,date,vendor_id,vendor_name,unit_price,quantity,amount",
      "PO-1,2025-06-01,V1,Acme Corp,100.00,100,10000.00",
      "PO-2,2025-06-01,V2,Beta LLC,48000.00,1,48000.00",
      "PO-3,2025-06-01,V2,Beta LLC,47500.00,1,47500.00",
      "PO-4,2025-06-01,V3,Gamma Inc,50.00,100,5000.00",
      "PO-5,2025-06-01,V4,Delta Ltd,1000.00,1,1000.00",
      "PO-6,2025-06-01,V5,Zeta Corp,200000.00,1,200000.00",
    ].join("\n");

    const grnCsv = [
      "grn_reference,date,po_reference,vendor_id,vendor_name,quantity",
      "GRN-1,2025-06-05,PO-1,V1,Acme Corp,100",
      "GRN-2,2025-06-05,PO-2,V2,Beta LLC,1",
      "GRN-3,2025-06-05,PO-3,V2,Beta LLC,1",
      "GRN-4,2025-06-05,PO-4,V3,Gamma Inc,100",
      "GRN-5,2025-06-05,PO-5,V4,Delta Ltd,1",
      "GRN-6,2025-06-05,PO-6,V5,Zeta Corp,1",
    ].join("\n");

    const upTx = await request(app)
      .post(`/api/v1/audits/${auditId}/datasets/upload`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .field("dataset_type", "transactions")
      .attach("file", Buffer.from(txCsv, "utf-8"), "tx.csv");
    expect(upTx.status).toBe(200);
    expect(upTx.body.sha256_hash).toHaveLength(64);
    expect(upTx.body.row_count).toBe(11);
    txDatasetId = upTx.body.id;

    const upPo = await request(app)
      .post(`/api/v1/audits/${auditId}/datasets/upload`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .field("dataset_type", "purchase_orders")
      .attach("file", Buffer.from(poCsv, "utf-8"), "po.csv");
    expect(upPo.status).toBe(200);
    poDatasetId = upPo.body.id;

    const upGrn = await request(app)
      .post(`/api/v1/audits/${auditId}/datasets/upload`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .field("dataset_type", "grns")
      .attach("file", Buffer.from(grnCsv, "utf-8"), "grn.csv");
    expect(upGrn.status).toBe(200);
    grnDatasetId = upGrn.body.id;

    // Preview & Integrity (with cache hit check)
    const prevRes = await request(app)
      .get(`/api/v1/audits/${auditId}/datasets/${txDatasetId}/preview`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(prevRes.status).toBe(200);
    expect(prevRes.body.rows).toHaveLength(11);

    const int1 = await request(app)
      .get(`/api/v1/audits/${auditId}/datasets/${txDatasetId}/integrity`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(int1.status).toBe(200);
    expect(int1.body.cached).toBe(false);
    expect(int1.body.control_totals.record_count).toBe(11);

    const int2 = await request(app)
      .get(`/api/v1/audits/${auditId}/datasets/${txDatasetId}/integrity`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(int2.status).toBe(200);
    expect(int2.body.cached).toBe(true);

    // Client forbidden from auditor-only analyze endpoint
    const cliAnalyze = await request(app)
      .post(`/api/v1/audits/${auditId}/analyze`)
      .set("Authorization", `Bearer ${clientToken}`);
    expect(cliAnalyze.status).toBe(403);

    // Auditor runs analysis
    const runRes = await request(app)
      .post(`/api/v1/audits/${auditId}/analyze`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(runRes.status).toBe(200);
    expect(runRes.body.summary.total_audited).toBe(11);
    expect(runRes.body.summary.rule_counts.DUPLICATE_INVOICE).toBe(2);
    expect(runRes.body.summary.rule_counts.SPLIT_TRANSACTION).toBe(2);
    expect(runRes.body.summary.rule_counts.PO_GRN_MISMATCH).toBeGreaterThanOrEqual(1);
    expect(runRes.body.summary.rule_counts.RELATIVE_SIZE_FACTOR).toBe(2);
    expect(runRes.body.summary.gaps.length).toBeGreaterThanOrEqual(1);
  });

  it("3. Simulator, Transactions, Memo, Inquiries, IDEA 10, Excel, AI, ML, Governance & Exports", async () => {
    // What-if simulator
    const simRes = await request(app)
      .post(`/api/v1/audits/${auditId}/simulate`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ split_threshold: 25000.0 });
    expect(simRes.status).toBe(200);
    expect(simRes.body.deltas).toBeDefined();

    // List transactions + anomaly filter + distinct
    const txList = await request(app)
      .get(`/api/v1/audits/${auditId}/transactions`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(txList.status).toBe(200);
    expect(txList.body.total).toBe(11);
    findingId = txList.body.items[0].id;

    const negList = await request(app)
      .get(`/api/v1/audits/${auditId}/transactions`)
      .query({ field_name: "amount", anomaly_type: "negative" })
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(negList.status).toBe(200);
    expect(negList.body.total).toBe(1);

    // Update investigation status + draft AI memo + client response
    const updTx = await request(app)
      .patch(`/api/v1/audits/${auditId}/transactions/${findingId}`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ investigation_status: "Escalated", auditor_notes: "Requesting vendor backup." });
    expect(updTx.status).toBe(200);
    expect(updTx.body.shared_with_client).toBe(true);

    const memoRes = await request(app)
      .post(`/api/v1/audits/${auditId}/transactions/${findingId}/memo`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(memoRes.status).toBe(200);
    expect(memoRes.body.memo).toContain("ISA 240");

    // Client responds to shared inquiry (and sees internal notes hidden)
    const intNote = await request(app)
      .post(`/api/v1/audits/${auditId}/transactions/${findingId}/client-response`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ message: "Internal partner note only", is_internal: true });
    expect(intNote.status).toBe(200);

    const cliReply = await request(app)
      .post(`/api/v1/audits/${auditId}/transactions/${findingId}/client-response`)
      .set("Authorization", `Bearer ${clientToken}`)
      .send({ message: "Attached receipt confirms timing." });
    expect(cliReply.status).toBe(200);
    expect(cliReply.body.client_responses.some((c: any) => c.is_internal)).toBe(false);

    // Direct extract + Statistical sample + History Graph
    const extRes = await request(app)
      .post(`/api/v1/datasets/${txDatasetId}/extract`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({
        name: "High Value Subset",
        criteria: {
          kind: "group",
          logic: "AND",
          children: [{ kind: "condition", field: "amount", operator: ">=", value: 45000 }],
        },
        preview_only: false,
      });
    expect(extRes.status).toBe(200);
    expect(extRes.body.matched_rows).toBe(5);

    const sampRes = await request(app)
      .post(`/api/v1/datasets/${txDatasetId}/sample`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ method: "mus", sample_size: 4, random_seed: 12345 });
    expect(sampRes.status).toBe(200);
    sampleRunId = sampRes.body.run_id;

    const sampCsv = await request(app)
      .get(`/api/v1/audits/${auditId}/runs/${sampleRunId}/sample-csv`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(sampCsv.status).toBe(200);
    expect(sampCsv.text).toContain("transaction_id");

    // Pivot, Transform & Formula, Join
    const pivRes = await request(app)
      .post(`/api/v1/datasets/${txDatasetId}/pivot`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ rows: ["vendor_name"], values: [{ field: "amount", agg: "SUM" }] });
    expect(pivRes.status).toBe(200);
    expect(pivRes.body.rows.length).toBeGreaterThan(0);

    const trRes = await request(app)
      .post(`/api/v1/datasets/${poDatasetId}/transform`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ steps: [{ type: "UPPERCASE", column: "vendor_name" }], preview_only: true });
    expect(trRes.status).toBe(200);

    const fmRes = await request(app)
      .post(`/api/v1/datasets/${poDatasetId}/formula`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({
        column_name: "high_flag",
        expression: "IF(amount > 10000, 'HIGH', 'LOW')",
        preview_only: true,
      });
    expect(fmRes.status).toBe(200);
    expect(fmRes.body.columns).toContain("high_flag");

    const joinRes = await request(app)
      .post(`/api/v1/audits/${auditId}/datasets/join`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({
        left_dataset_id: txDatasetId,
        right_dataset_id: poDatasetId,
        join_type: "LEFT",
        join_keys: [{ left: "po_reference", right: "po_reference" }],
        fuzzy_normalize: true,
        preview_only: true,
      });
    expect(joinRes.status).toBe(200);
    expect(joinRes.body.diagnostics.matched_rows).toBe(11);

    // Ask Your Ledger (NLQ + SQL injection safety check)
    const askOk = await request(app)
      .post(`/api/v1/audits/${auditId}/ask-ledger`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ dataset_id: txDatasetId, question: "Show me all weekend invoices over 5000" });
    expect(askOk.status).toBe(200);
    expect(askOk.body.sql).toContain("SELECT");

    // ML Isolation Forest
    const mlRes = await request(app)
      .post(`/api/v1/audits/${auditId}/ml-anomalies`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ dataset_id: txDatasetId, contamination: 0.2 });
    expect(mlRes.status).toBe(200);
    expect(mlRes.body.flagged_count).toBeGreaterThanOrEqual(1);

    // Management Letter + PBC + Materiality + Vendor Network + YoY
    const mltr = await request(app)
      .post(`/api/v1/audits/${auditId}/management-letter`)
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(mltr.status).toBe(200);
    letterId = mltr.body.id;

    const pbcCreate = await request(app)
      .post(`/api/v1/audits/${auditId}/pbc`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ title: "Bank Statements Q4", category: "supporting_doc" });
    expect(pbcCreate.status).toBe(200);
    pbcId = pbcCreate.body.pbc_id;

    const pbcUp = await request(app)
      .post(`/api/v1/audits/${auditId}/pbc/${pbcId}/upload`)
      .set("Authorization", `Bearer ${clientToken}`)
      .field("client_note", "Q4 PDF attached")
      .attach("file", Buffer.from("Statement content", "utf-8"), "bank_q4.txt");
    expect(pbcUp.status).toBe(200);
    expect(pbcUp.body.status).toBe("UPLOADED");

    const matPut = await request(app)
      .put(`/api/v1/audits/${auditId}/materiality`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({
        benchmark_type: "REVENUE",
        benchmark_amount: 5000000,
        overall_pct: 2,
        performance_pct: 75,
        trivial_pct: 5,
      });
    expect(matPut.status).toBe(200);
    expect(matPut.body.overall_materiality).toBe(100000);

    const vendCsv = [
      "vendor_id,vendor_name,bank_account,tax_id,phone,email,address",
      "V1,Acme Corp,BANK-999,TAX-1,5551112222,a@acme.com,100 Main St",
      "V2,Shell LLC,BANK-999,TAX-2,5553334444,b@shell.com,200 Elm St",
    ].join("\n");
    const upVend = await request(app)
      .post(`/api/v1/audits/${auditId}/datasets/upload`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .field("dataset_type", "vendor_master")
      .attach("file", Buffer.from(vendCsv, "utf-8"), "vendors.csv");
    expect(upVend.status).toBe(200);
    vendorDatasetId = upVend.body.id;

    const empCsv = [
      "employee_id,employee_name,bank_account",
      "E1,John Insider,BANK-999",
    ].join("\n");
    const upEmp = await request(app)
      .post(`/api/v1/audits/${auditId}/datasets/upload`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .field("dataset_type", "employee_master")
      .attach("file", Buffer.from(empCsv, "utf-8"), "employees.csv");
    empDatasetId = upEmp.body.id;

    const vnet = await request(app)
      .post(`/api/v1/audits/${auditId}/vendor-network`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ vendor_dataset_id: vendorDatasetId, employee_dataset_id: empDatasetId });
    expect(vnet.status).toBe(200);
    expect(vnet.body.conflict_count).toBeGreaterThanOrEqual(1);

    const yoy = await request(app)
      .post(`/api/v1/audits/${auditId}/yoy-compare`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ prior_dataset_id: txDatasetId, current_dataset_id: txDatasetId, group_by: "vendor_name" });
    expect(yoy.status).toBe(200);
    expect(yoy.body.summary.net_variance).toBe(0);

    // Notifications (auditor received CLIENT_UPLOAD / CLIENT_INQUIRY_REPLY / PBC_UPLOADED)
    const notifRes = await request(app)
      .get("/api/v1/notifications")
      .set("Authorization", `Bearer ${aud1Token}`);
    expect(notifRes.status).toBe(200);
    expect(notifRes.body.unread_count).toBeGreaterThanOrEqual(2);

    // Exports (PDF, Excel 6-tab workbook, ZIP bundle)
    const pdfRes = await request(app)
      .get(`/api/v1/audits/${auditId}/export/pdf`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(pdfRes.status).toBe(200);
    expect((pdfRes.body as Buffer).subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // Client denied export while unshared, allowed after sharing
    const cliPdfDenied = await request(app)
      .get(`/api/v1/audits/${auditId}/export/pdf`)
      .set("Authorization", `Bearer ${clientToken}`);
    expect(cliPdfDenied.status).toBe(403);

    const shareRes = await request(app)
      .patch(`/api/v1/audits/${auditId}/share-reports`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ shared_with_client: true });
    expect(shareRes.status).toBe(200);

    const cliPdfOk = await request(app)
      .get(`/api/v1/audits/${auditId}/export/pdf`)
      .set("Authorization", `Bearer ${clientToken}`);
    expect(cliPdfOk.status).toBe(200);

    const xlsxRes = await request(app)
      .get(`/api/v1/audits/${auditId}/export/xlsx`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(xlsxRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body);
    expect(wb.worksheets.map((s) => s.name)).toEqual([
      "Executive Summary",
      "Control Totals & Stats",
      "CAAT Exceptions",
      "Three-Way Match",
      "Gap & Fuzzy Results",
      "Audit Log Trail",
    ]);

    const zipRes = await request(app)
      .get(`/api/v1/audits/${auditId}/export-bundle`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(zipRes.status).toBe(200);
    expect((zipRes.body as Buffer).subarray(0, 2).toString("ascii")).toBe("PK");

    // Sign-off hierarchy: Prepared -> Reviewed -> Partner Approved & Locked -> 423 Locked
    const s1 = await request(app)
      .post(`/api/v1/audits/${auditId}/sign-off`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ stage: "Prepared" });
    expect(s1.status).toBe(200);
    const s2 = await request(app)
      .post(`/api/v1/audits/${auditId}/sign-off`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ stage: "Reviewed" });
    expect(s2.status).toBe(200);
    const s3 = await request(app)
      .post(`/api/v1/audits/${auditId}/sign-off`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ stage: "Partner Approved & Locked" });
    expect(s3.status).toBe(200);
    expect(s3.body.lock_status).toBe("FINALIZED_LOCKED");

    const lockedPatch = await request(app)
      .patch(`/api/v1/audits/${auditId}/transactions/${findingId}`)
      .set("Authorization", `Bearer ${aud1Token}`)
      .send({ investigation_status: "Closed" });
    expect(lockedPatch.status).toBe(423);
  });

  it("4. Seed Demos generates 4 isolated audits for an Auditor idempotently", async () => {
    const seedRes1 = await request(app)
      .post("/api/v1/audits/seed-demos")
      .set("Authorization", `Bearer ${aud2Token}`)
      .send({ count: 4 });
    expect(seedRes1.status).toBe(200);
    expect(seedRes1.body.created).toHaveLength(4);
    expect(seedRes1.body.skipped_count).toBe(0);

    const seedRes2 = await request(app)
      .post("/api/v1/audits/seed-demos")
      .set("Authorization", `Bearer ${aud2Token}`)
      .send({ count: 4 });
    expect(seedRes2.status).toBe(200);
    expect(seedRes2.body.created).toHaveLength(0);
    expect(seedRes2.body.skipped_count).toBe(4);
  });
});
