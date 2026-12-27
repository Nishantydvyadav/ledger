import { DuckDBInstance, type DuckDBConnection, timestampValue } from "@duckdb/node-api";
import type { NormalizedRow } from "../services/normalizer.js";

export function toDuckDbTimestamp(dt: Date | null): ReturnType<typeof timestampValue> | null {
  if (!dt || Number.isNaN(dt.getTime())) return null;
  return timestampValue(BigInt(dt.getTime()) * 1000n);
}

export class DuckDbSession {
  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection
  ) {}

  static async create(): Promise<DuckDbSession> {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    return new DuckDbSession(instance, conn);
  }

  async run(sql: string, params?: any[]): Promise<void> {
    if (params && params.length > 0) {
      await this.conn.run(sql, params);
    } else {
      await this.conn.run(sql);
    }
  }

  async queryAll<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]> {
    const reader =
      params && params.length > 0
        ? await this.conn.runAndReadAll(sql, params)
        : await this.conn.runAndReadAll(sql);
    return reader.getRowObjectsJson() as unknown as T[];
  }

  async queryOne<T = Record<string, any>>(sql: string, params?: any[]): Promise<T | null> {
    const rows = await this.queryAll<T>(sql, params);
    return rows[0] ?? null;
  }

  async queryColumnsAndRows(
    sql: string,
    params?: any[]
  ): Promise<{ columns: string[]; rows: Record<string, any>[] }> {
    const reader =
      params && params.length > 0
        ? await this.conn.runAndReadAll(sql, params)
        : await this.conn.runAndReadAll(sql);
    return {
      columns: reader.columnNames(),
      rows: reader.getRowObjectsJson() as Record<string, any>[],
    };
  }

  async registerNormTable(tableName: string, rows: NormalizedRow[]): Promise<void> {
    await this.run(`
      CREATE OR REPLACE TABLE ${tableName} (
        row_index BIGINT,
        transaction_id VARCHAR,
        tx_date_str VARCHAR,
        tx_timestamp TIMESTAMP,
        has_time BOOLEAN,
        amount DOUBLE,
        vendor_id VARCHAR,
        vendor_name VARCHAR,
        norm_vendor VARCHAR,
        invoice_no VARCHAR,
        norm_invoice_no VARCHAR,
        po_reference VARCHAR,
        norm_po_ref VARCHAR,
        grn_reference VARCHAR,
        norm_grn_ref VARCHAR,
        unit_price DOUBLE,
        quantity DOUBLE,
        gap_seq_raw VARCHAR,
        debit_account VARCHAR,
        credit_account VARCHAR,
        entry_type VARCHAR
      )
    `);
    if (rows.length === 0) return;

    const app = await this.conn.createAppender(tableName);
    try {
      for (const r of rows) {
        app.appendBigInt(BigInt(r.row_index));
        app.appendVarchar(r.transaction_id);
        app.appendVarchar(r.tx_date_str);
        const tsVal = toDuckDbTimestamp(r.tx_timestamp);
        if (tsVal !== null) app.appendTimestamp(tsVal);
        else app.appendNull();
        app.appendBoolean(Boolean(r.has_time));
        app.appendDouble(Number.isFinite(r.amount) ? r.amount : 0.0);
        app.appendVarchar(r.vendor_id);
        app.appendVarchar(r.vendor_name);
        app.appendVarchar(r.norm_vendor);
        app.appendVarchar(r.invoice_no);
        app.appendVarchar(r.norm_invoice_no);
        app.appendVarchar(r.po_reference);
        app.appendVarchar(r.norm_po_ref);
        app.appendVarchar(r.grn_reference);
        app.appendVarchar(r.norm_grn_ref);
        if (r.unit_price !== null && Number.isFinite(r.unit_price)) {
          app.appendDouble(r.unit_price);
        } else {
          app.appendNull();
        }
        if (r.quantity !== null && Number.isFinite(r.quantity)) {
          app.appendDouble(r.quantity);
        } else {
          app.appendNull();
        }
        app.appendVarchar(r.gap_seq_raw ?? "");
        app.appendVarchar(r.debit_account ?? "");
        app.appendVarchar(r.credit_account ?? "");
        app.appendVarchar(r.entry_type ?? "");
        app.endRow();
      }
    } finally {
      app.closeSync();
    }
  }

  async registerVarcharOrTypedTable(
    tableName: string,
    columns: string[],
    rows: Record<string, any>[],
    colTypes?: Record<string, "DOUBLE" | "INTEGER" | "BOOLEAN" | "TIMESTAMP" | "VARCHAR">
  ): Promise<void> {
    if (columns.length === 0) {
      await this.run(`CREATE OR REPLACE TABLE ${tableName} (_empty_col VARCHAR)`);
      return;
    }
    const q = (c: string) => '"' + c.replace(/"/g, '""') + '"';
    const colDefs = columns
      .map((c) => `${q(c)} ${colTypes?.[c] ?? "VARCHAR"}`)
      .join(", ");
    await this.run(`CREATE OR REPLACE TABLE ${tableName} (${colDefs})`);
    if (rows.length === 0) return;

    const app = await this.conn.createAppender(tableName);
    try {
      for (const row of rows) {
        for (const c of columns) {
          const val = row[c];
          const t = colTypes?.[c] ?? "VARCHAR";
          if (val === null || val === undefined || (typeof val === "number" && Number.isNaN(val))) {
            app.appendNull();
          } else if (t === "DOUBLE") {
            let num: number;
            if (typeof val === "number") {
              num = val;
            } else {
              const cleaned = String(val).trim().replace(/[$€£₹,\s]/g, "");
              const paren = cleaned.startsWith("(") && cleaned.endsWith(")")
                ? "-" + cleaned.slice(1, -1)
                : cleaned;
              num = paren === "" ? NaN : Number(paren);
            }
            if (Number.isFinite(num)) app.appendDouble(num);
            else app.appendNull();
          } else if (t === "INTEGER") {
            const num = typeof val === "number" ? Math.trunc(val) : parseInt(String(val), 10);
            if (Number.isFinite(num)) app.appendBigInt(BigInt(num));
            else app.appendNull();
          } else if (t === "BOOLEAN") {
            app.appendBoolean(Boolean(val));
          } else if (t === "TIMESTAMP") {
            const d = val instanceof Date ? val : new Date(String(val));
            const tsVal = toDuckDbTimestamp(d);
            if (tsVal !== null) app.appendTimestamp(tsVal);
            else app.appendNull();
          } else {
            app.appendVarchar(String(val));
          }
        }
        app.endRow();
      }
    } finally {
      app.closeSync();
    }
  }

  close(): void {
    try {
      this.conn.closeSync();
    } catch {
      // ignore
    }
    try {
      this.instance.closeSync();
    } catch {
      // ignore
    }
  }
}
