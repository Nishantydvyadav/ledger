import archiver from "archiver";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { settings } from "../core/config.js";
import type { AuditRecord, DatasetRecord } from "../core/rbac.js";
import { parseJsonCol } from "../db/client.js";
import { serializeRowsToCsv } from "../services/ingestion.js";
import type { ManagementLetterRecord } from "../services/managementLetter.js";
import { generateExcelWorkingPaper } from "./excelExporter.js";
import { generateManagementLetterPdf, generatePdfWorkingPaper } from "./pdfExporter.js";

export async function generateWorkingPaperBundleZip(params: {
  audit: AuditRecord;
  datasets: DatasetRecord[];
  findings: Record<string, any>[];
  logs: Record<string, any>[];
  integrityReports?: Record<string, any>[];
  latestLetter?: ManagementLetterRecord | null;
}): Promise<Buffer> {
  const { audit, datasets, findings, logs, integrityReports = [], latestLetter = null } = params;

  const pdfBytes = await generatePdfWorkingPaper({ audit, datasets, findings });
  const xlsxBytes = await generateExcelWorkingPaper({
    audit,
    datasets,
    findings,
    logs,
    integrityReports,
  });

  const letterPdf = latestLetter
    ? await generateManagementLetterPdf({ audit, letter: latestLetter })
    : null;

  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver("zip", { zlib: { level: 6 } });
    const stream = new PassThrough();
    const chunks: Buffer[] = [];

    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
    archive.on("error", reject);

    archive.pipe(stream);

    // 01_Working_Papers/
    archive.append(pdfBytes, { name: "01_Working_Papers/Working_Paper_Summary.pdf" });
    archive.append(xlsxBytes, { name: "01_Working_Papers/Working_Paper_Workbook.xlsx" });

    // 02_Management_Letter/
    if (latestLetter && letterPdf) {
      archive.append(letterPdf, { name: "02_Management_Letter/Management_Letter.pdf" });
      archive.append(
        JSON.stringify(
          {
            title: latestLetter.title,
            model_used: latestLetter.model_used,
            created_by: latestLetter.created_by,
            created_at: latestLetter.created_at,
            executive_summary: latestLetter.executive_summary,
            findings: latestLetter.findings,
            edited_markdown: latestLetter.edited_markdown,
          },
          null,
          2
        ),
        { name: "02_Management_Letter/Management_Letter.json" }
      );
    } else {
      archive.append(
        "No Management Letter has been drafted yet for this engagement.\n",
        { name: "02_Management_Letter/README.txt" }
      );
    }

    // 03_Source_Evidence/
    const includedPaths = new Set<string>();
    const manifestFiles: Record<string, any>[] = [];
    for (const ds of datasets) {
      manifestFiles.push({
        dataset_id: ds.id,
        dataset_type: ds.dataset_type,
        filename: ds.filename,
        sha256_hash: ds.sha256_hash,
        row_count: ds.row_count,
        uploaded_at: ds.uploaded_at,
      });
      if (ds.file_path && fs.existsSync(ds.file_path)) {
        const resolved = path.resolve(ds.file_path);
        if (!includedPaths.has(resolved)) {
          includedPaths.add(resolved);
          const safeName = `${ds.dataset_type}_${ds.id.slice(0, 8)}_${path.basename(ds.filename)}`;
          archive.file(ds.file_path, { name: `03_Source_Evidence/${safeName}` });
        }
      }
    }

    const auditUploadDir = path.join(settings.uploadDir, audit.id);
    if (fs.existsSync(auditUploadDir)) {
      for (const entry of fs.readdirSync(auditUploadDir)) {
        const fullPath = path.join(auditUploadDir, entry);
        if (fs.statSync(fullPath).isFile()) {
          const resolved = path.resolve(fullPath);
          if (!includedPaths.has(resolved)) {
            includedPaths.add(resolved);
            archive.file(fullPath, { name: `03_Source_Evidence/pbc_${entry}` });
          }
        }
      }
    }

    // 04_Audit_Trail/
    const manifest = {
      audit_id: audit.id,
      engagement_name: audit.name,
      client_name: audit.client_name,
      financial_year: audit.financial_year,
      lock_status: audit.lock_status,
      prepared_by: audit.prepared_by,
      reviewed_by: audit.reviewed_by,
      partner_approved_by: audit.partner_approved_by,
      exported_at: new Date().toISOString(),
      source_files: manifestFiles,
    };
    archive.append(JSON.stringify(manifest, null, 2), {
      name: "04_Audit_Trail/SHA256_Manifest.json",
    });

    const logCols = ["log_id", "timestamp_utc", "actor", "action", "transaction_id", "details_json"];
    const logCsvRows = logs.map((l) => ({
      log_id: l.id,
      timestamp_utc: l.created_at,
      actor: l.actor,
      action: l.action,
      transaction_id: l.transaction_id || "",
      details_json: JSON.stringify(parseJsonCol(l.details_json, {})),
    }));
    archive.append(serializeRowsToCsv(logCols, logCsvRows), {
      name: "04_Audit_Trail/Audit_Log_Trail.csv",
    });

    archive.finalize().catch(reject);
  });
}
