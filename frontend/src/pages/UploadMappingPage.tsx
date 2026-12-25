import React, { useEffect, useState } from 'react';
import {
  Calculator,
  CheckCircle2,
  Database,
  Download,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  Filter,
  GitMerge,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { CaatConfigDrawer } from '../components/CaatConfigDrawer';
import { Can } from '../components/Can';
import { CrossSheetJoinModal } from '../components/CrossSheetJoinModal';
import { DatasetPreviewModal } from '../components/DatasetPreviewModal';
import { FilterBuilderModal } from '../components/FilterBuilderModal';
import { SamplingModal } from '../components/SamplingModal';
import { api } from '../services/api';
import type { Audit, AuditConfig, Dataset, DatasetType, SeedDemosResponse } from '../types/audit';

interface Props {
  audit: Audit | null;
  onAuditUpdated: (audit: Audit) => void;
  onAnalysisComplete: () => void;
  onDemosSeeded?: (res: SeedDemosResponse) => Promise<void> | void;
}

const CANONICAL_LABELS: { key: string; label: string; hint: string }[] = [
  { key: 'transaction_id', label: 'Transaction ID', hint: 'Unique ledger / entry key' },
  { key: 'date', label: 'Posting Date / Time', hint: 'Used for weekend, off-hours & 48h split' },
  { key: 'amount', label: 'Total Amount', hint: 'Monetary value for P99, Benford & splits' },
  { key: 'vendor_id', label: 'Vendor ID', hint: 'Supplier code' },
  { key: 'vendor_name', label: 'Vendor Name', hint: 'Supplier legal name' },
  { key: 'invoice_no', label: 'Invoice Number', hint: 'Normalized for duplicate detection' },
  { key: 'po_reference', label: 'PO Reference', hint: 'Links Invoice to Purchase Order' },
  { key: 'grn_reference', label: 'GRN Reference', hint: 'Links Invoice to Goods Receipt' },
  { key: 'unit_price', label: 'Unit Price', hint: '3-way price variance check' },
  { key: 'quantity', label: 'Quantity', hint: '3-way billed vs. received check' },
];

const DATASET_SLOTS: { type: DatasetType; title: string; subtitle: string; required?: boolean }[] = [
  { type: 'transactions', title: '1. Ledger / Vendor Invoices', subtitle: 'CSV, XLSX, or JSON (up to 100k+ rows)', required: true },
  { type: 'purchase_orders', title: '2. Purchase Orders (PO)', subtitle: 'Optional — enables Rules A, B, D (3-Way Match)' },
  { type: 'grns', title: '3. Goods Received Notes (GRN)', subtitle: 'Optional — enables Rule C (Qty Received vs. Billed)' },
];

export const UploadMappingPage: React.FC<Props> = ({ audit, onAuditUpdated, onAnalysisComplete, onDemosSeeded }) => {
  const [name, setName] = useState('FY25 AP & Procurement Audit');
  const [clientName, setClientName] = useState('Meridian Global Holdings');
  const [financialYear, setFinancialYear] = useState('FY 2025');
  const [creating, setCreating] = useState(false);
  const [demoLoading, setDemoLoading] = useState(false);
  const [seedingDemos, setSeedingDemos] = useState(false);
  const [seedNotice, setSeedNotice] = useState<string | null>(null);
  const [uploadingType, setUploadingType] = useState<DatasetType | null>(null);
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOverSlot, setDragOverSlot] = useState<DatasetType | null>(null);
  const [previewDataset, setPreviewDataset] = useState<Dataset | null>(null);
  const [extractDataset, setExtractDataset] = useState<Dataset | null>(null);
  const [sampleDataset, setSampleDataset] = useState<Dataset | null>(null);
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [showConfigDrawer, setShowConfigDrawer] = useState(false);
  const isLocked = audit?.lock_status === 'FINALIZED_LOCKED';

  const [activeDatasetId, setActiveDatasetId] = useState<string | null>(audit?.datasets[0]?.id || null);
  const [mappingDrafts, setMappingDrafts] = useState<Record<string, Record<string, string | null>>>({});
  const [configDraft, setConfigDraft] = useState<AuditConfig>(
    audit?.config_json || {
      approval_threshold: 50000,
      split_lower_pct: 0.9,
      split_window_hours: 48,
      off_hours_start: 21,
      off_hours_end: 7,
      flag_weekends: true,
      price_variance_tolerance: 0.01,
      gap_sequence_column: 'invoice_no',
      fuzzy_similarity_threshold: 0.88,
      fuzzy_same_amount_only: false,
      stratification_bands: [1000, 10000, 50000, 100000],
      aging_as_of_date: null,
      rsf_threshold: 5.0,
    },
  );

  // Scope local ingestion state strictly to the active workspace
  useEffect(() => {
    setMappingDrafts({});
    setActiveDatasetId(audit?.datasets[0]?.id || null);
    setPreviewDataset(null);
    setExtractDataset(null);
    setSampleDataset(null);
    setDragOverSlot(null);
    setError(null);
    if (audit?.config_json) {
      setConfigDraft(audit.config_json);
    }
  }, [audit?.id]);

  const refreshAudit = async (auditId: string) => {
    const fresh = await api.getAudit(auditId);
    onAuditUpdated(fresh);
    setConfigDraft(fresh.config_json);
    return fresh;
  };

  const handleClearForm = () => {
    setName('');
    setClientName('');
    setFinancialYear('');
    setError(null);
  };

  const handleCreateAudit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const created = await api.createAudit({
        name: name.trim(),
        client_name: clientName.trim(),
        financial_year: financialYear.trim(),
        config: configDraft,
      });
      setMappingDrafts({});
      setActiveDatasetId(null);
      onAuditUpdated(created);
      handleClearForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create audit');
    } finally {
      setCreating(false);
    }
  };

  const handleLoadDemo = async () => {
    setDemoLoading(true);
    setError(null);
    setSeedNotice(null);
    try {
      const seeded = await api.createDemoAudit();
      setMappingDrafts({});
      setActiveDatasetId(seeded.datasets[0]?.id || null);
      onAuditUpdated(seeded);
      onAnalysisComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load demo dataset');
    } finally {
      setDemoLoading(false);
    }
  };

  const handleSeedMultipleDemos = async () => {
    setSeedingDemos(true);
    setError(null);
    setSeedNotice(null);
    try {
      const res = await api.seedDemoAudits(4);
      setSeedNotice(res.message);
      if (onDemosSeeded) {
        await onDemosSeeded(res);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to seed demo audits');
    } finally {
      setSeedingDemos(false);
    }
  };

  const handleUploadFiles = async (datasetType: DatasetType, files: FileList | File[]) => {
    if (!audit || files.length === 0) return;
    setUploadingType(datasetType);
    setError(null);
    try {
      let lastUploaded: Dataset | null = null;
      for (const file of Array.from(files)) {
        const ds = await api.uploadDataset(audit.id, file, datasetType);
        lastUploaded = ds;
        setMappingDrafts((prev) => ({ ...prev, [ds.id]: ds.confirmed_mapping_json }));
      }
      if (lastUploaded) {
        setActiveDatasetId(lastUploaded.id);
      }
      await refreshAudit(audit.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploadingType(null);
    }
  };

  const handleReplaceFile = async (ds: Dataset, file: File) => {
    if (!audit) return;
    setReplacingId(ds.id);
    setError(null);
    try {
      const replaced = await api.uploadDataset(audit.id, file, ds.dataset_type, ds.id);
      setMappingDrafts((prev) => ({ ...prev, [replaced.id]: replaced.confirmed_mapping_json }));
      setActiveDatasetId(replaced.id);
      await refreshAudit(audit.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File replacement failed');
    } finally {
      setReplacingId(null);
    }
  };

  const handleDeleteFile = async (e: React.MouseEvent, ds: Dataset) => {
    e.stopPropagation();
    if (!audit) return;
    const ok = window.confirm(
      `Remove "${ds.filename}" (${ds.row_count.toLocaleString()} rows) from this workspace?`,
    );
    if (!ok) return;
    setDeletingId(ds.id);
    setError(null);
    try {
      await api.deleteDataset(audit.id, ds.id);
      setMappingDrafts((prev) => {
        const copy = { ...prev };
        delete copy[ds.id];
        return copy;
      });
      const fresh = await refreshAudit(audit.id);
      if (activeDatasetId === ds.id) {
        setActiveDatasetId(fresh.datasets[0]?.id || null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove file');
    } finally {
      setDeletingId(null);
    }
  };

  const handleClearWorkspaceHistory = async () => {
    if (!audit) return;
    const ok = window.confirm(
      `Clear all ingested evidence files, SHA-256 hashes, findings, and logs for "${audit.name}"?`,
    );
    if (!ok) return;
    setClearingHistory(true);
    setError(null);
    try {
      const cleared = await api.clearWorkspaceHistory(audit.id);
      setMappingDrafts({});
      setActiveDatasetId(null);
      setPreviewDataset(null);
      onAuditUpdated(cleared);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear workspace history');
    } finally {
      setClearingHistory(false);
    }
  };

  const handleDownloadFile = async (ds: Dataset, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (!audit) return;
    setError(null);
    try {
      const resp = await fetch(api.downloadDatasetUrl(audit.id, ds.id));
      if (!resp.ok) {
        let msg = `Unable to download "${ds.filename}" (HTTP ${resp.status}).`;
        try {
          const payload = await resp.json();
          if (payload.detail) msg = payload.detail;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = ds.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Raw file bytes for "${ds.filename}" are unavailable.`);
    }
  };

  const handleConfirmMapping = async (ds: Dataset) => {
    if (!audit) return;
    setConfirmingId(ds.id);
    setError(null);
    try {
      const mapToSave = mappingDrafts[ds.id] || ds.confirmed_mapping_json;
      await api.confirmMapping(audit.id, ds.id, mapToSave);
      await refreshAudit(audit.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to confirm mapping');
    } finally {
      setConfirmingId(null);
    }
  };

  const handleRunAnalysis = async () => {
    if (!audit) return;
    setAnalyzing(true);
    setError(null);
    try {
      await api.updateConfig(audit.id, configDraft);
      await api.runAnalysis(audit.id);
      await refreshAudit(audit.id);
      onAnalysisComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Analysis execution failed');
    } finally {
      setAnalyzing(false);
    }
  };

  const activeDs = audit?.datasets.find((d) => d.id === activeDatasetId) || audit?.datasets[0];
  const currentMapping = activeDs ? mappingDrafts[activeDs.id] || activeDs.confirmed_mapping_json : {};

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Top Row: Create Engagement OR Load Instant Demo */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <form
          onSubmit={handleCreateAudit}
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-2"
        >
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Create New Audit Engagement</h2>
              <p className="text-xs text-slate-500">
                Initialize an immutable engagement workspace with cryptographic source tracking.
              </p>
            </div>
            <ShieldCheck className="h-5 w-5 text-slate-700" />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-slate-600">Engagement Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Enter engagement name"
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600">Client Entity</label>
              <input
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                placeholder="Enter client entity"
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600">Financial Year</label>
              <input
                value={financialYear}
                onChange={(e) => setFinancialYear(e.target.value)}
                placeholder="e.g., FY 2025"
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleClearForm}
              disabled={creating || (!name && !clientName && !financialYear)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Clear
            </button>
            <button
              type="submit"
              disabled={creating}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {creating ? 'Creating...' : 'New Audit Workspace'}
            </button>
          </div>
        </form>

        <div className="flex flex-col justify-between rounded-xl border border-sky-200 bg-gradient-to-br from-slate-900 to-slate-800 p-5 text-white shadow-sm">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-sky-300">
              <Sparkles className="h-3 w-3" />
              1-Click Sandbox Demo
            </div>
            <h3 className="mt-2 text-base font-semibold">Load Enterprise Audit Dataset</h3>
            <p className="mt-1 text-xs leading-relaxed text-slate-300">
              Seed a single 1,280+ row showcase or generate 4 client-specific demo audits (Manufacturing, Retail, Pharma, SaaS) to test CAATs and Client Access isolation.
            </p>
            {seedNotice && (
              <div className="mt-3 rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-3 py-2 text-[11px] font-medium text-emerald-200">
                {seedNotice}
              </div>
            )}
          </div>
          <div className="mt-4 space-y-2">
            <button
              type="button"
              onClick={handleSeedMultipleDemos}
              disabled={seedingDemos || demoLoading}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition-colors hover:bg-emerald-400 disabled:opacity-60"
            >
              <Sparkles className="h-4 w-4" />
              {seedingDemos ? 'Generating 4 Demo Audits...' : 'Load Demo Audits (4)'}
            </button>
            <button
              type="button"
              onClick={handleLoadDemo}
              disabled={demoLoading || seedingDemos}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-60"
            >
              <Database className="h-4 w-4" />
              {demoLoading ? 'Running DuckDB Engine...' : 'Load & Analyze Demo Audit'}
            </button>
          </div>
        </div>
      </div>

      {/* Upload & Diagnostics */}
      {audit && (
        <>
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Source Evidence Ingestion — <span className="text-sky-700">{audit.name}</span>
                </h2>
                <p className="text-xs text-slate-500">
                  Attach multiple files per category. Each file is hashed (SHA-256) immediately on upload and persisted read-only.
                </p>
              </div>
              <Can roles={['AUDITOR']}>
              <div className="flex flex-wrap items-center gap-2">
                {audit.datasets.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => setShowJoinModal(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-700 transition-colors hover:bg-sky-100"
                  >
                    <GitMerge className="h-3.5 w-3.5" />
                    Cross-Sheet Join (XLOOKUP)
                  </button>
                )}
                {(audit.datasets.length > 0 || audit.summary_json) && (
                  <button
                    type="button"
                    onClick={handleClearWorkspaceHistory}
                    disabled={clearingHistory || isLocked}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {clearingHistory ? 'Clearing...' : 'Clear Workspace History'}
                  </button>
                )}
              </div>
              </Can>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {DATASET_SLOTS.map((slot) => {
                const slotFiles = audit.datasets.filter((d) => d.dataset_type === slot.type);
                const totalRows = slotFiles.reduce((acc, f) => acc + f.row_count, 0);
                const allConfirmed = slotFiles.length > 0 && slotFiles.every((f) => f.mapping_confirmed);
                const isUploading = uploadingType === slot.type;
                const hasActiveInSlot = slotFiles.some((f) => f.id === activeDs?.id);

                return (
                  <div
                    key={slot.type}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOverSlot(slot.type);
                    }}
                    onDragLeave={() => {
                      if (dragOverSlot === slot.type) setDragOverSlot(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOverSlot(null);
                      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                        handleUploadFiles(slot.type, e.dataTransfer.files);
                      }
                    }}
                    className={`flex flex-col justify-between rounded-xl border p-4 transition-colors ${
                      dragOverSlot === slot.type
                        ? 'border-sky-500 bg-sky-50/70 ring-2 ring-sky-200'
                        : hasActiveInSlot
                        ? 'border-slate-900 bg-slate-50/70'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-bold text-slate-900">{slot.title}</div>
                          <div className="text-[11px] text-slate-500">{slot.subtitle}</div>
                        </div>
                        {allConfirmed ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-label="All mappings confirmed" />
                        ) : slotFiles.length > 0 ? (
                          <FileCheck2 className="h-4 w-4 shrink-0 text-amber-600" aria-label="Mapping review needed" />
                        ) : (
                          <FileSpreadsheet className="h-4 w-4 shrink-0 text-slate-400" />
                        )}
                      </div>

                      {slotFiles.length > 0 && (
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-[11px]">
                          <span className="font-mono font-semibold text-slate-700">
                            {slotFiles.length} file{slotFiles.length === 1 ? '' : 's'} · {totalRows.toLocaleString()} rows
                          </span>
                          {slot.type === 'purchase_orders' && (
                            <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                              Rules A, B, D active
                            </span>
                          )}
                          {slot.type === 'grns' && (
                            <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                              Rule C Qty Check active
                            </span>
                          )}
                        </div>
                      )}

                      {slotFiles.length > 0 && (
                        <div className="mt-2.5 max-h-60 space-y-2 overflow-y-auto pr-0.5">
                          {slotFiles.map((ds) => {
                            const isSelected = activeDs?.id === ds.id;
                            const isReplacing = replacingId === ds.id;
                            const isDeleting = deletingId === ds.id;
                            return (
                              <div
                                key={ds.id}
                                onClick={() => setActiveDatasetId(ds.id)}
                                className={`cursor-pointer rounded-lg border p-2.5 text-[11px] transition-colors ${
                                  isSelected
                                    ? 'border-slate-900 bg-white shadow-sm'
                                    : 'border-slate-200 bg-white hover:border-slate-300'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span className="truncate font-semibold text-slate-800" title={ds.filename}>
                                      {ds.filename}
                                    </span>
                                    {ds.parent_dataset_id && (
                                      <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[9px] font-bold text-indigo-700">
                                        Child Extract
                                      </span>
                                    )}
                                  </div>
                                  <span
                                    className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                      ds.mapping_confirmed
                                        ? 'bg-emerald-50 text-emerald-700'
                                        : 'bg-amber-50 text-amber-700'
                                    }`}
                                  >
                                    {ds.mapping_confirmed ? 'Confirmed' : 'Review Map'}
                                  </span>
                                </div>

                                <div className="mt-1 flex items-center justify-between gap-2 font-mono text-slate-500">
                                  <span>
                                    {ds.row_count.toLocaleString()} rows · {ds.diagnostics_json.encoding}
                                  </span>
                                  <span className="inline-flex items-center gap-0.5 text-[10px] text-slate-400">
                                    <Lock className="h-2.5 w-2.5" />
                                    Read-Only
                                  </span>
                                </div>

                                <div className="mt-1 truncate font-mono text-[10px] text-slate-400" title={ds.sha256_hash}>
                                  SHA256: {ds.sha256_hash.slice(0, 24)}...
                                </div>

                                <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5 border-t border-slate-100 pt-1.5">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setPreviewDataset(ds);
                                    }}
                                    title={`View ${ds.filename}`}
                                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[10px] font-semibold text-slate-700 hover:border-sky-300 hover:bg-sky-50 hover:text-sky-700"
                                  >
                                    <Eye className="h-2.5 w-2.5" />
                                    <span>View</span>
                                  </button>

                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setExtractDataset(ds);
                                    }}
                                    title={`Direct Extract from ${ds.filename}`}
                                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[10px] font-semibold text-indigo-700 hover:border-indigo-300 hover:bg-indigo-50"
                                  >
                                    <Filter className="h-2.5 w-2.5" />
                                    <span>Extract</span>
                                  </button>

                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setSampleDataset(ds);
                                    }}
                                    title={`Statistical Sample from ${ds.filename}`}
                                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[10px] font-semibold text-purple-700 hover:border-purple-300 hover:bg-purple-50"
                                  >
                                    <Calculator className="h-2.5 w-2.5" />
                                    <span>Sample</span>
                                  </button>

                                  {!isLocked && (
                                    <label
                                      onClick={(e) => e.stopPropagation()}
                                      title={`Replace ${ds.filename}`}
                                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:border-slate-300 hover:bg-slate-100"
                                    >
                                      <RefreshCw className={`h-2.5 w-2.5 ${isReplacing ? 'animate-spin' : ''}`} />
                                      <span>{isReplacing ? 'Replacing...' : 'Replace'}</span>
                                      <input
                                        type="file"
                                        accept=".csv,.xlsx,.xls,.json"
                                        className="hidden"
                                        disabled={isReplacing || isDeleting}
                                        onChange={(e) => {
                                          const file = e.target.files?.[0];
                                          if (file) handleReplaceFile(ds, file);
                                          e.target.value = '';
                                        }}
                                      />
                                    </label>
                                  )}

                                  <button
                                    type="button"
                                    onClick={(e) => handleDownloadFile(ds, e)}
                                    title={`Download ${ds.filename}`}
                                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[10px] font-semibold text-slate-700 hover:border-slate-300 hover:bg-slate-100"
                                  >
                                    <Download className="h-2.5 w-2.5" />
                                    <span>Download</span>
                                  </button>

                                  {!isLocked && (
                                    <button
                                      type="button"
                                      onClick={(e) => handleDeleteFile(e, ds)}
                                      disabled={isDeleting || isReplacing}
                                      title={`Remove ${ds.filename}`}
                                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[10px] font-semibold text-slate-500 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                                    >
                                      <Trash2 className="h-2.5 w-2.5" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {!isLocked && (
                    <label className="mt-3 flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:border-slate-900 hover:bg-slate-100">
                      <Upload className="h-3.5 w-3.5" />
                      <span>
                        {isUploading
                          ? 'Hashing & Parsing...'
                          : slotFiles.length > 0
                          ? '+ Add Files'
                          : '+ Add Files (CSV / XLSX / JSON)'}
                      </span>
                      <input
                        type="file"
                        multiple
                        accept=".csv,.xlsx,.xls,.json"
                        className="hidden"
                        disabled={isUploading}
                        onChange={(e) => {
                          if (e.target.files && e.target.files.length > 0) {
                            handleUploadFiles(slot.type, e.target.files);
                          }
                          e.target.value = '';
                        }}
                      />
                    </label>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Pre-flight Diagnostics & Auto-Mapping Confirmation */}
          {activeDs && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-2">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Schema Auto-Mapping Confirmation ({activeDs.dataset_type.replace('_', ' ').toUpperCase()}) —{' '}
                      <span className="font-mono text-sky-700">{activeDs.filename}</span>
                    </h3>
                    <p className="text-xs text-slate-500">
                      Verify or override inferred canonical mappings before executing DuckDB analytical rules.
                    </p>
                  </div>
                  <button
                    onClick={() => handleConfirmMapping(activeDs)}
                    disabled={confirmingId === activeDs.id || isLocked}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {confirmingId === activeDs.id
                      ? 'Confirming...'
                      : activeDs.mapping_confirmed
                      ? 'Mapping Confirmed'
                      : 'Confirm Schema Mapping'}
                  </button>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase text-slate-500">
                      <tr>
                        <th className="px-3 py-2">Canonical Audit Field</th>
                        <th className="px-3 py-2">Confidence</th>
                        <th className="px-3 py-2">Mapped Source Column</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {CANONICAL_LABELS.map((field) => {
                        const inf = activeDs.inferred_mapping_json[field.key];
                        const conf = inf ? Math.round(inf.confidence * 100) : 0;
                        const val = currentMapping[field.key] || '';
                        return (
                          <tr key={field.key} className="hover:bg-slate-50/70">
                            <td className="px-3 py-2">
                              <div className="font-semibold text-slate-900">{field.label}</div>
                              <div className="text-[11px] text-slate-400">{field.hint}</div>
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`inline-block rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${
                                  conf >= 80
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : conf >= 55
                                    ? 'bg-amber-50 text-amber-700'
                                    : 'bg-slate-100 text-slate-500'
                                }`}
                              >
                                {conf}%
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <select
                                value={val}
                                onChange={(e) => {
                                  const nextVal = e.target.value || null;
                                  setMappingDrafts((prev) => ({
                                    ...prev,
                                    [activeDs.id]: {
                                      ...(prev[activeDs.id] || activeDs.confirmed_mapping_json),
                                      [field.key]: nextVal,
                                    },
                                  }));
                                }}
                                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                              >
                                <option value="">— Unmapped —</option>
                                {activeDs.diagnostics_json.columns.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Pre-flight Diagnostics & CAAT Parameters */}
              <div className="space-y-4">
                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                  <h3 className="text-sm font-semibold text-slate-900">Pre-Flight File Diagnostics</h3>
                  <dl className="mt-3 space-y-2 text-xs">
                    <div className="flex justify-between">
                      <dt className="text-slate-500">Detected Encoding</dt>
                      <dd className="font-mono font-semibold text-slate-900">{activeDs.diagnostics_json.encoding}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-500">Total Rows / Columns</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        {activeDs.diagnostics_json.row_count.toLocaleString()} × {activeDs.diagnostics_json.column_count}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-500">Null Primary Keys</dt>
                      <dd
                        className={`font-mono font-semibold ${
                          activeDs.diagnostics_json.null_primary_keys > 0 ? 'text-amber-600' : 'text-emerald-600'
                        }`}
                      >
                        {activeDs.diagnostics_json.null_primary_keys}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-500">Exact Duplicate Rows</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        {activeDs.diagnostics_json.duplicate_rows}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Date Formats Detected</dt>
                      <dd className="mt-1 flex flex-wrap gap-1">
                        {activeDs.diagnostics_json.date_formats.map((fmt) => (
                          <span key={fmt} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
                            {fmt}
                          </span>
                        ))}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                      <Settings2 className="h-4 w-4 text-slate-700" />
                      CAAT &amp; 3-Way Match Parameters
                    </h3>
                    <button
                      type="button"
                      onClick={() => setShowConfigDrawer(true)}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2 py-1 text-[11px] font-semibold text-sky-800 hover:bg-sky-100"
                    >
                      <SlidersHorizontal className="h-3 w-3" />
                      What-If Sliders
                    </button>
                  </div>
                  <div className="mt-3 space-y-2.5 text-xs">
                    <div>
                      <label className="block text-slate-600">Approval Threshold ($)</label>
                      <input
                        type="number"
                        value={configDraft.approval_threshold}
                        onChange={(e) => setConfigDraft({ ...configDraft, approval_threshold: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-slate-600">Split Window (hrs)</label>
                        <input
                          type="number"
                          value={configDraft.split_window_hours}
                          onChange={(e) => setConfigDraft({ ...configDraft, split_window_hours: Number(e.target.value) })}
                          className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600">Price Tol. (%)</label>
                        <input
                          type="number"
                          step="0.1"
                          value={Number((configDraft.price_variance_tolerance * 100).toFixed(2))}
                          onChange={(e) =>
                            setConfigDraft({ ...configDraft, price_variance_tolerance: Number(e.target.value) / 100 })
                          }
                          className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-slate-600">Off-Hours Start</label>
                        <input
                          type="number"
                          min={0}
                          max={23}
                          value={configDraft.off_hours_start}
                          onChange={(e) => setConfigDraft({ ...configDraft, off_hours_start: Number(e.target.value) })}
                          className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600">Off-Hours End</label>
                        <input
                          type="number"
                          min={0}
                          max={23}
                          value={configDraft.off_hours_end}
                          onChange={(e) => setConfigDraft({ ...configDraft, off_hours_end: Number(e.target.value) })}
                          className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                        />
                      </div>
                    </div>

                    <div className="border-t border-slate-200 pt-2.5">
                      <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        IDEA 10 Analytical Parameters
                      </div>

                      <div className="space-y-2">
                        <div>
                          <label className="block text-slate-600">Gap Sequence Column</label>
                          <input
                            type="text"
                            value={configDraft.gap_sequence_column ?? 'invoice_no'}
                            onChange={(e) =>
                              setConfigDraft({ ...configDraft, gap_sequence_column: e.target.value })
                            }
                            placeholder="invoice_no, po_reference, check_no..."
                            className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                          />
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-slate-600">Fuzzy Threshold</label>
                            <input
                              type="number"
                              step="0.02"
                              min={0.5}
                              max={1}
                              value={configDraft.fuzzy_similarity_threshold ?? 0.88}
                              onChange={(e) =>
                                setConfigDraft({
                                  ...configDraft,
                                  fuzzy_similarity_threshold: Number(e.target.value),
                                })
                              }
                              className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-600">RSF Threshold (x)</label>
                            <input
                              type="number"
                              step="0.5"
                              min={1.5}
                              value={configDraft.rsf_threshold ?? 5.0}
                              onChange={(e) =>
                                setConfigDraft({ ...configDraft, rsf_threshold: Number(e.target.value) })
                              }
                              className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs"
                            />
                          </div>
                        </div>

                        <label className="inline-flex cursor-pointer items-center gap-2 pt-0.5 text-slate-700">
                          <input
                            type="checkbox"
                            checked={Boolean(configDraft.fuzzy_same_amount_only)}
                            onChange={(e) =>
                              setConfigDraft({ ...configDraft, fuzzy_same_amount_only: e.target.checked })
                            }
                            className="rounded border-slate-300 text-slate-900"
                          />
                          <span>Fuzzy match same amount only</span>
                        </label>

                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-slate-600">Aging As-Of Date</label>
                            <input
                              type="date"
                              value={configDraft.aging_as_of_date || ''}
                              onChange={(e) =>
                                setConfigDraft({
                                  ...configDraft,
                                  aging_as_of_date: e.target.value || null,
                                })
                              }
                              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 font-mono text-xs"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-600">Stratification Cutoffs</label>
                            <input
                              type="text"
                              value={(configDraft.stratification_bands || [1000, 10000, 50000, 100000]).join(',')}
                              onChange={(e) => {
                                const nums = e.target.value
                                  .split(',')
                                  .map((x) => Number(x.trim()))
                                  .filter((n) => Number.isFinite(n) && n > 0);
                                setConfigDraft({
                                  ...configDraft,
                                  stratification_bands: nums.length > 0 ? nums : [1000, 10000, 50000, 100000],
                                });
                              }}
                              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 font-mono text-xs"
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={handleRunAnalysis}
                    disabled={analyzing || isLocked || !audit.datasets.some((d) => d.dataset_type === 'transactions')}
                    className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {analyzing ? 'Executing DuckDB CAATs...' : 'Execute CAATs & 3-Way Match'}
                  </button>
                </div>
              </div>
            </div>
          )}
          {audit && (
            <>
              <DatasetPreviewModal
                auditId={audit.id}
                dataset={previewDataset}
                onClose={() => setPreviewDataset(null)}
                onDownload={(ds) => handleDownloadFile(ds)}
              />
              <FilterBuilderModal
                dataset={extractDataset}
                onClose={() => setExtractDataset(null)}
                onExtracted={async (child) => {
                  setActiveDatasetId(child.id);
                  await refreshAudit(audit.id);
                }}
              />
              <SamplingModal
                auditId={audit.id}
                dataset={sampleDataset}
                onClose={() => setSampleDataset(null)}
              />
              <CrossSheetJoinModal
                auditId={audit.id}
                datasets={audit.datasets}
                open={showJoinModal}
                onClose={() => setShowJoinModal(false)}
                onJoined={async (derived) => {
                  setActiveDatasetId(derived.id);
                  await refreshAudit(audit.id);
                }}
              />
              <CaatConfigDrawer
                audit={audit}
                open={showConfigDrawer}
                onClose={() => setShowConfigDrawer(false)}
                onAuditUpdated={async (fresh) => {
                  onAuditUpdated(fresh);
                  onAnalysisComplete();
                }}
              />
            </>
          )}
        </>
      )}
    </div>
  );
};
