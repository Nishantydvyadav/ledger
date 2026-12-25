import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Download,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  History,
  KeyRound,
  Lock,
  LogOut,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { DatasetPreviewModal } from '../components/DatasetPreviewModal';
import { NotificationBell } from '../components/NotificationBell';
import { PbcChecklistPanel } from '../components/PbcChecklistPanel';
import { Security2FAModal } from '../components/Security2FAModal';
import { useAuth } from '../context/AuthContext';
import { api } from '../services/api';
import type {
  Audit,
  AuditLogEntry,
  ClientSharedInquiry,
  Dataset,
  DatasetType,
} from '../types/audit';

const EVIDENCE_SLOTS: { type: DatasetType; title: string; subtitle: string }[] = [
  { type: 'transactions', title: '1. Ledger / Vendor Invoices', subtitle: 'Requested general ledger or AP invoice export (CSV, XLSX, JSON)' },
  { type: 'purchase_orders', title: '2. Purchase Orders (PO)', subtitle: 'Approved PO register for 3-way matching verification' },
  { type: 'grns', title: '3. Goods Received Notes (GRN)', subtitle: 'Warehouse receiving logs / delivery confirmations' },
];

export const ClientPortalPage: React.FC = () => {
  const { user, logout } = useAuth();
  const [audits, setAudits] = useState<Audit[]>([]);
  const [selectedAudit, setSelectedAudit] = useState<Audit | null>(null);
  const [loadingAudits, setLoadingAudits] = useState(true);
  const [dropdownOpen, setDropdownOpen] = useState(false);

  const [uploadingSlot, setUploadingSlot] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [previewDataset, setPreviewDataset] = useState<Dataset | null>(null);

  const [inquiries, setInquiries] = useState<ClientSharedInquiry[]>([]);
  const [loadingInquiries, setLoadingInquiries] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [inquiryFilter, setInquiryFilter] = useState<'Escalated' | 'All'>('All');
  const [portalTab, setPortalTab] = useState<'evidence' | 'pbc'>('evidence');
  const [show2faModal, setShow2faModal] = useState(false);
  const [milestones, setMilestones] = useState<AuditLogEntry[]>([]);

  const dropdownRef = useRef<HTMLDivElement>(null);

  const loadAudits = useCallback(async () => {
    setLoadingAudits(true);
    try {
      const list = await api.listAudits();
      setAudits(list);
      setSelectedAudit((prev) => {
        if (prev) {
          const match = list.find((a) => a.id === prev.id);
          if (match) return match;
        }
        return list[0] || null;
      });
    } catch {
      setAudits([]);
    } finally {
      setLoadingAudits(false);
    }
  }, []);

  useEffect(() => {
    loadAudits();
  }, [loadAudits]);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  const loadInquiriesAndLogs = useCallback(async () => {
    if (!selectedAudit) {
      setInquiries([]);
      setMilestones([]);
      return;
    }
    setLoadingInquiries(true);
    try {
      const [inq, logs] = await Promise.all([
        api.listSharedInquiries(selectedAudit.id),
        api.listLogs(selectedAudit.id),
      ]);
      setInquiries(inq);
      setMilestones(logs.slice(0, 15));
    } catch {
      setInquiries([]);
      setMilestones([]);
    } finally {
      setLoadingInquiries(false);
    }
  }, [selectedAudit]);

  useEffect(() => {
    loadInquiriesAndLogs();
  }, [loadInquiriesAndLogs]);

  const handleUploadFiles = async (
    files: FileList | File[],
    datasetType: DatasetType,
    replaceDatasetId?: string,
  ) => {
    if (!selectedAudit) return;
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    setUploadingSlot(replaceDatasetId ? `replace:${replaceDatasetId}` : `add:${datasetType}`);
    setUploadError(null);
    setUploadNotice(null);

    try {
      if (replaceDatasetId) {
        await api.uploadDataset(selectedAudit.id, fileArray[0], datasetType, replaceDatasetId);
        setUploadNotice(`Replaced ${fileArray[0].name} with updated SHA-256 checksum.`);
      } else {
        for (const f of fileArray) {
          await api.uploadDataset(selectedAudit.id, f, datasetType);
        }
        setUploadNotice(`Uploaded ${fileArray.length} file(s) with read-only SHA-256 verification.`);
      }
      const fresh = await api.getAudit(selectedAudit.id);
      setSelectedAudit(fresh);
      setAudits((prev) => prev.map((a) => (a.id === fresh.id ? fresh : a)));
      await loadInquiriesAndLogs();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'File upload failed');
    } finally {
      setUploadingSlot(null);
    }
  };

  const handleSendReply = async (inq: ClientSharedInquiry) => {
    if (!selectedAudit) return;
    const msg = (replyDrafts[inq.id] || '').trim();
    if (!msg) return;
    setSendingId(inq.id);
    try {
      const updated = await api.addClientInquiryResponse(selectedAudit.id, inq.id, msg, false);
      setInquiries((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setReplyDrafts((prev) => ({ ...prev, [inq.id]: '' }));
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to post response');
    } finally {
      setSendingId(null);
    }
  };

  const summary = selectedAudit?.summary_json;
  const visibleInquiries =
    inquiryFilter === 'Escalated'
      ? inquiries.filter((i) => i.investigation_status === 'Escalated')
      : inquiries;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Top Client Portal Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950 text-white shadow-sm">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500/15 ring-1 ring-sky-400/40">
              <ShieldCheck className="h-5 w-5 text-sky-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base font-bold tracking-tight">LedgerPulse</span>
                <span className="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-300 ring-1 ring-sky-400/30">
                  CLIENT PORTAL
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                External Client Evidence Upload, Shared Inquiries &amp; Finalized Working Papers
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {audits.length > 0 && (
              <div ref={dropdownRef} className="relative">
                <button
                  type="button"
                  onClick={() => setDropdownOpen((o) => !o)}
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                >
                  <span className="max-w-[230px] truncate">
                    {selectedAudit ? `${selectedAudit.name} (${selectedAudit.financial_year})` : 'Select Engagement'}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                </button>
                {dropdownOpen && (
                  <div className="absolute right-0 z-40 mt-1.5 w-80 rounded-xl border border-slate-700 bg-slate-900 py-1.5 shadow-xl">
                    <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                      Assigned Engagements ({audits.length})
                    </div>
                    {audits.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => {
                          setSelectedAudit(a);
                          setDropdownOpen(false);
                        }}
                        className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-slate-800 ${
                          selectedAudit?.id === a.id ? 'bg-slate-800/80 text-sky-300' : 'text-slate-200'
                        }`}
                      >
                        <div className="min-w-0 flex-1 pr-2">
                          <div className="truncate font-semibold">{a.name}</div>
                          <div className="truncate text-[10px] text-slate-400">
                            {a.client_name} · {a.financial_year}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {user && (
              <>
                <NotificationBell
                  onSelectNotification={(notif) => {
                    if (notif.audit_id) {
                      const match = audits.find((a) => a.id === notif.audit_id);
                      if (match) setSelectedAudit(match);
                    }
                    if (notif.type.startsWith('PBC_')) {
                      setPortalTab('pbc');
                    } else {
                      setPortalTab('evidence');
                    }
                  }}
                />
                <div className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-3 py-1.5">
                  <Building2 className="h-3.5 w-3.5 text-sky-400" />
                  <div className="text-left leading-tight">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <span>{user.full_name}</span>
                      <span className="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[9px] font-bold text-sky-300">
                        CLIENT
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-400">{user.organization_name}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShow2faModal(true)}
                    className="ml-2 inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-slate-700"
                    title="Security & 2FA Settings"
                  >
                    <KeyRound className="h-3 w-3" />
                    2FA
                  </button>
                  <button
                    type="button"
                    onClick={logout}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-200 hover:bg-red-950 hover:text-red-300"
                  >
                    <LogOut className="h-3 w-3" />
                    Sign Out
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Main Client Workspace */}
      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        {loadingAudits ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">
            Loading assigned audit engagements...
          </div>
        ) : !selectedAudit ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center shadow-sm">
            <Building2 className="mx-auto h-10 w-10 text-slate-400" />
            <h2 className="mt-3 text-base font-bold text-slate-900">No Audit Engagements Assigned Yet</h2>
            <p className="mt-1 text-xs text-slate-500">
              Your account (<span className="font-mono font-semibold text-slate-700">{user?.email}</span> ·{' '}
              {user?.organization_name}) does not have any engagements assigned yet. Ask your Lead Auditor to assign
              an engagement in Client Access.
            </p>
          </div>
        ) : (
          <>
            {/* Engagement Summary & Shared Final Reports */}
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-bold text-slate-900">{selectedAudit.name}</h1>
                  <span className="rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700 ring-1 ring-sky-200">
                    {selectedAudit.status.toUpperCase()}
                  </span>
                  {selectedAudit.lock_status === 'FINALIZED_LOCKED' && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-700 px-2.5 py-0.5 text-[11px] font-bold text-white">
                      <Lock className="h-3 w-3" />
                      Finalized &amp; Locked
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Client Entity: <span className="font-semibold text-slate-700">{selectedAudit.client_name}</span> ·
                  Period: <span className="font-semibold text-slate-700">{selectedAudit.financial_year}</span>
                  {summary && (
                    <>
                      {' '}
                      · Audited Rows:{' '}
                      <span className="font-mono font-semibold">{summary.total_audited.toLocaleString()}</span>
                    </>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {selectedAudit.shared_with_client ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        api.downloadFile(
                          api.pdfExportUrl(selectedAudit.id),
                          `LedgerPulse_WorkingPaper_${selectedAudit.financial_year.replace(/\s+/g, '_')}.pdf`,
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                    >
                      <FileText className="h-3.5 w-3.5 text-red-600" />
                      Download PDF Working Paper
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        api.downloadFile(
                          api.excelExportUrl(selectedAudit.id),
                          `LedgerPulse_WorkingPaper_${selectedAudit.financial_year.replace(/\s+/g, '_')}.xlsx`,
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                    >
                      <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-400" />
                      Download Excel Working Paper
                    </button>
                  </>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    <Lock className="h-3.5 w-3.5 text-slate-400" />
                    Working papers have not yet been shared by your Lead Auditor.
                  </span>
                )}
              </div>
            </div>

            {uploadError && (
              <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{uploadError}</span>
              </div>
            )}
            {uploadNotice && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-800">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{uploadNotice}</span>
              </div>
            )}

            {/* Portal Tabs */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPortalTab('evidence')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                  portalTab === 'evidence'
                    ? 'bg-slate-900 text-white'
                    : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Upload className="h-3.5 w-3.5" />
                Evidence &amp; Inquiries
              </button>
              <button
                type="button"
                onClick={() => setPortalTab('pbc')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                  portalTab === 'pbc'
                    ? 'bg-slate-900 text-white'
                    : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ClipboardCheck className="h-3.5 w-3.5" />
                PBC Checklist
              </button>
            </div>

            {portalTab === 'pbc' ? (
              <PbcChecklistPanel
                mode="client"
                audit={selectedAudit}
                onEvidenceUploaded={async () => {
                  const fresh = await api.getAudit(selectedAudit.id);
                  setSelectedAudit(fresh);
                  setAudits((prev) => prev.map((a) => (a.id === fresh.id ? fresh : a)));
                  await loadInquiriesAndLogs();
                }}
              />
            ) : (
            <>
            {/* Requested Evidence Upload / Replace / View / Download */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="mb-4">
                <h2 className="text-sm font-bold text-slate-900">Requested Source Evidence Submissions</h2>
                <p className="text-xs text-slate-500">
                  Upload Invoices/Ledger, Purchase Orders, and Goods Received Notes. Every file receives a read-only
                  SHA-256 fingerprint immediately upon ingestion.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                {EVIDENCE_SLOTS.map((slot) => {
                  const slotDatasets = selectedAudit.datasets.filter(
                    (d) => d.dataset_type === slot.type && !d.parent_dataset_id,
                  );
                  return (
                    <div
                      key={slot.type}
                      className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/70 p-4"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h3 className="text-xs font-bold text-slate-900">{slot.title}</h3>
                            <p className="mt-0.5 text-[11px] text-slate-500">{slot.subtitle}</p>
                          </div>
                          {slotDatasets.length > 0 && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                              <FileCheck2 className="h-3 w-3" />
                              {slotDatasets.length}
                            </span>
                          )}
                        </div>

                        <div className="mt-3 space-y-2">
                          {slotDatasets.map((ds) => (
                            <div key={ds.id} className="rounded-lg border border-slate-200 bg-white p-2.5 text-xs">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-semibold text-slate-900" title={ds.filename}>
                                  {ds.filename}
                                </span>
                                <span className="shrink-0 font-mono text-[10px] text-slate-500">
                                  {ds.row_count.toLocaleString()} rows
                                </span>
                              </div>
                              <div className="mt-1 truncate font-mono text-[10px] text-slate-500" title={ds.sha256_hash}>
                                SHA-256: {ds.sha256_hash.slice(0, 18)}...
                              </div>
                              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setPreviewDataset(ds)}
                                  className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                                >
                                  <Eye className="h-3 w-3" />
                                  View
                                </button>
                                {selectedAudit.lock_status !== 'FINALIZED_LOCKED' && (
                                <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50">
                                  <RefreshCw className="h-3 w-3" />
                                  {uploadingSlot === `replace:${ds.id}` ? 'Replacing...' : 'Replace'}
                                  <input
                                    type="file"
                                    accept=".csv,.xlsx,.json"
                                    className="hidden"
                                    onChange={(e) => {
                                      if (e.target.files?.length) {
                                        handleUploadFiles(e.target.files, slot.type, ds.id);
                                      }
                                      e.target.value = '';
                                    }}
                                  />
                                </label>
                                )}
                                <button
                                  type="button"
                                  onClick={() => api.downloadFile(api.downloadDatasetUrl(selectedAudit.id, ds.id), ds.filename)}
                                  className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                                >
                                  <Download className="h-3 w-3" />
                                  Download
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      {selectedAudit.lock_status !== 'FINALIZED_LOCKED' && (
                      <label className="mt-3 flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:border-sky-400 hover:bg-sky-50/50">
                        {slotDatasets.length > 0 ? <Plus className="h-3.5 w-3.5" /> : <Upload className="h-3.5 w-3.5" />}
                        {uploadingSlot === `add:${slot.type}`
                          ? 'Uploading...'
                          : slotDatasets.length > 0
                            ? 'Add More Files'
                            : 'Upload Source File(s)'}
                        <input
                          type="file"
                          multiple
                          accept=".csv,.xlsx,.json"
                          className="hidden"
                          onChange={(e) => {
                            if (e.target.files?.length) {
                              handleUploadFiles(e.target.files, slot.type);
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

            {/* Shared Auditor Inquiries */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div className="flex items-center gap-2">
                  <MessageSquare className="h-4 w-4 text-sky-600" />
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">Shared Auditor Inquiries</h2>
                    <p className="text-xs text-slate-500">
                      Respond to transactions escalated or shared by your Auditor. Internal auditor notes are omitted.
                    </p>
                  </div>
                </div>

                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setInquiryFilter('All')}
                    className={`rounded-md px-3 py-1 font-semibold ${
                      inquiryFilter === 'All' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                    }`}
                  >
                    All Shared ({inquiries.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setInquiryFilter('Escalated')}
                    className={`rounded-md px-3 py-1 font-semibold ${
                      inquiryFilter === 'Escalated' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                    }`}
                  >
                    Escalated Only
                  </button>
                </div>
              </div>

              {loadingInquiries ? (
                <div className="py-8 text-center text-xs text-slate-500">Loading shared inquiries...</div>
              ) : visibleInquiries.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-500">
                  No shared auditor inquiries pending right now.
                </div>
              ) : (
                <div className="mt-4 space-y-4">
                  {visibleInquiries.map((tx) => (
                    <div key={tx.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold text-slate-900">{tx.transaction_id}</span>
                          <span className="text-xs font-medium text-slate-700">
                            {tx.vendor_name || 'Unknown Vendor'}
                          </span>
                          {tx.invoice_no && (
                            <span className="font-mono text-[11px] text-slate-500">Inv: {tx.invoice_no}</span>
                          )}
                          <span className="font-mono text-xs font-bold text-slate-900">
                            ${tx.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                          </span>
                        </div>
                        <span className="rounded bg-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-800">
                          {tx.investigation_status}
                        </span>
                      </div>

                      {tx.evidence_items.length > 0 && (
                        <div className="mt-2 space-y-1">
                          {tx.evidence_items.map((ev, i) => (
                            <div key={i} className="rounded bg-white px-2.5 py-1.5 text-[11px] text-slate-700">
                              {ev}
                            </div>
                          ))}
                        </div>
                      )}

                      {tx.client_responses.length > 0 && (
                        <div className="mt-3 space-y-2 border-l-2 border-sky-300 pl-3">
                          {tx.client_responses.map((entry) => (
                            <div key={entry.id} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs">
                              <div className="flex items-center justify-between text-[10px] text-slate-500">
                                <span className="font-semibold text-slate-800">
                                  {entry.author_name}{' '}
                                  <span
                                    className={`ml-1 rounded px-1 py-0.5 font-mono text-[9px] font-bold ${
                                      entry.author_role === 'CLIENT'
                                        ? 'bg-sky-100 text-sky-800'
                                        : 'bg-slate-900 text-white'
                                    }`}
                                  >
                                    {entry.author_role}
                                  </span>
                                </span>
                                <span>{new Date(entry.created_at).toLocaleString()}</span>
                              </div>
                              <p className="mt-1 text-slate-800">{entry.message}</p>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="mt-3 flex gap-2">
                        <input
                          type="text"
                          disabled={selectedAudit.lock_status === 'FINALIZED_LOCKED'}
                          value={replyDrafts[tx.id] || ''}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({ ...prev, [tx.id]: e.target.value }))
                          }
                          placeholder={
                            selectedAudit.lock_status === 'FINALIZED_LOCKED'
                              ? 'Engagement is Finalized & Locked (read-only)'
                              : 'Write client response or explanation for the audit team...'
                          }
                          className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-sky-600 focus:outline-none disabled:bg-slate-100"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleSendReply(tx);
                            }
                          }}
                        />
                        <button
                          type="button"
                          disabled={
                            selectedAudit.lock_status === 'FINALIZED_LOCKED' ||
                            sendingId === tx.id ||
                            !(replyDrafts[tx.id] || '').trim()
                          }
                          onClick={() => handleSendReply(tx)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-600 disabled:opacity-50"
                        >
                          <Send className="h-3.5 w-3.5" />
                          {sendingId === tx.id ? 'Sending...' : 'Post Reply'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </>
            )}

            {/* Client Activity & Shared Milestones */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="mb-3 flex items-center gap-2">
                <History className="h-4 w-4 text-slate-600" />
                <h2 className="text-sm font-bold text-slate-900">Your Activity &amp; Shared Milestones</h2>
              </div>
              {milestones.length === 0 ? (
                <p className="text-xs text-slate-500">No shared engagement milestones logged yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 text-xs">
                  {milestones.map((m) => (
                    <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-800">
                          {m.action}
                        </span>
                        <span className="text-slate-600">{m.actor}</span>
                      </div>
                      <span className="font-mono text-[11px] text-slate-400">
                        {m.created_at.replace('T', ' ').slice(0, 19)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </main>

      {selectedAudit && (
        <DatasetPreviewModal
          auditId={selectedAudit.id}
          dataset={previewDataset}
          onClose={() => setPreviewDataset(null)}
          onDownload={(ds) => {
            api.downloadFile(api.downloadDatasetUrl(selectedAudit.id, ds.id), ds.filename);
          }}
        />
      )}
      <Security2FAModal open={show2faModal} onClose={() => setShow2faModal(false)} />
    </div>
  );
};
