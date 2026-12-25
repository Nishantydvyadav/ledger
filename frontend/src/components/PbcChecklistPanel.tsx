import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  FileCheck2,
  Lock,
  Plus,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { api } from '../services/api';
import type { Audit, PbcCategory, PbcRequestItem, PbcStatus } from '../types/audit';

interface Props {
  mode: 'auditor' | 'client';
  audit: Audit | null;
  audits?: Audit[];
  onSelectAuditId?: (auditId: string) => void;
  onEvidenceUploaded?: () => Promise<void> | void;
}

const STATUS_STYLE: Record<PbcStatus, string> = {
  PENDING: 'bg-amber-50 text-amber-800 ring-1 ring-amber-200',
  UPLOADED: 'bg-sky-50 text-sky-800 ring-1 ring-sky-200',
  VERIFIED: 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200',
  REJECTED: 'bg-rose-50 text-rose-800 ring-1 ring-rose-200',
};

const CATEGORY_LABELS: Record<PbcCategory, string> = {
  transactions: 'Ledger / Invoices',
  purchase_orders: 'Purchase Orders (PO)',
  grns: 'Goods Received Notes (GRN)',
  supporting_doc: 'Supporting Document / PDF',
};

export const PbcChecklistPanel: React.FC<Props> = ({
  mode,
  audit,
  audits,
  onSelectAuditId,
  onEvidenceUploaded,
}) => {
  const [items, setItems] = useState<PbcRequestItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Auditor create form
  const [showAdd, setShowAdd] = useState(false);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<PbcCategory>('transactions');
  const [dueDate, setDueDate] = useState('');
  const [description, setDescription] = useState('');
  const [creating, setCreating] = useState(false);

  // Auditor feedback per PBC item
  const [feedbackDrafts, setFeedbackDrafts] = useState<Record<string, string>>({});
  const [reviewingId, setReviewingId] = useState<string | null>(null);

  // Client upload state per PBC item
  const [clientNoteDrafts, setClientNoteDrafts] = useState<Record<string, string>>({});
  const [uploadingId, setUploadingId] = useState<string | null>(null);

  const isLocked = audit?.lock_status === 'FINALIZED_LOCKED';

  const loadItems = useCallback(async () => {
    if (!audit) {
      setItems([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await api.listPbcRequests(audit.id);
      setItems(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load PBC checklist');
    } finally {
      setLoading(false);
    }
  }, [audit]);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!audit || !title.trim() || isLocked) return;
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      await api.createPbcRequest(audit.id, {
        title: title.trim(),
        category,
        description: description.trim(),
        due_date: dueDate || null,
      });
      setTitle('');
      setDescription('');
      setDueDate('');
      setShowAdd(false);
      setNotice('Published new PBC document request.');
      await loadItems();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create PBC request');
    } finally {
      setCreating(false);
    }
  };

  const handleReview = async (pbcId: string, status: 'VERIFIED' | 'REJECTED') => {
    if (!audit || isLocked) return;
    setReviewingId(pbcId);
    setError(null);
    setNotice(null);
    try {
      await api.reviewPbcRequest(audit.id, pbcId, status, feedbackDrafts[pbcId] || '');
      setNotice(`Marked PBC item as ${status}.`);
      await loadItems();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Review update failed');
    } finally {
      setReviewingId(null);
    }
  };

  const handleDelete = async (pbcId: string) => {
    if (!audit || isLocked) return;
    if (!window.confirm('Delete this PBC request?')) return;
    setError(null);
    try {
      await api.deletePbcRequest(audit.id, pbcId);
      await loadItems();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleUpload = async (pbcId: string, file: File) => {
    if (!audit || isLocked) return;
    setUploadingId(pbcId);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.uploadPbcEvidence(audit.id, pbcId, file, clientNoteDrafts[pbcId] || '');
      setNotice(`Uploaded "${updated.linked_filename}" for "${updated.title}".`);
      await loadItems();
      if (onEvidenceUploaded) await onEvidenceUploaded();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploadingId(null);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      {/* Header / Audit Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
        <div>
          <div className="flex items-center gap-2 font-bold text-slate-900">
            <ClipboardCheck className="h-4 w-4 text-sky-600" />
            <span>PBC (Provided By Client) Document Request Tracker</span>
            {isLocked && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                <Lock className="h-3 w-3" /> Locked
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {mode === 'auditor'
              ? 'Publish required schedules, verify uploaded evidence, or reject incomplete submissions with feedback.'
              : 'Review requested audit evidence due dates and upload files directly against each PBC item.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'auditor' && audits && audits.length > 0 && onSelectAuditId && (
            <select
              value={audit?.id || ''}
              onChange={(e) => onSelectAuditId(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800"
            >
              {audits.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.client_name} — {a.name} ({a.financial_year})
                </option>
              ))}
            </select>
          )}
          {mode === 'auditor' && audit && (
            <button
              type="button"
              disabled={isLocked}
              onClick={() => setShowAdd((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              {showAdd ? 'Cancel' : '+ Add PBC Request'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {mode === 'auditor' && showAdd && audit && !isLocked && (
        <form onSubmit={handleCreate} className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-1">
              <label className="block font-semibold text-slate-700">Request Title *</label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g., Q4 AP Invoice Sub-ledger"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700">Evidence Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as PbcCategory)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                {Object.entries(CATEGORY_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700">Due Date</label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
              />
            </div>
          </div>
          <div>
            <label className="block font-semibold text-slate-700">Instructions for Client</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Specify required columns, cut-off dates, or sign-off expectations..."
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creating}
              className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {creating ? 'Publishing...' : 'Publish Request'}
            </button>
          </div>
        </form>
      )}

      {!audit ? (
        <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-slate-500">
          Select an engagement to manage its PBC checklist.
        </div>
      ) : loading ? (
        <div className="p-8 text-center text-slate-500">Loading PBC checklist...</div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-slate-500">
          No PBC requests have been published for <strong>{audit.name}</strong> yet.
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <div key={item.pbc_id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-slate-900">{item.title}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${STATUS_STYLE[item.status]}`}>
                      {item.status}
                    </span>
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                      {CATEGORY_LABELS[item.category] || item.category}
                    </span>
                  </div>
                  {item.description && <p className="mt-1 text-slate-600">{item.description}</p>}
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                    {item.due_date && (
                      <span className="inline-flex items-center gap-1">
                        <Calendar className="h-3 w-3" /> Due: <strong className="text-slate-700">{item.due_date}</strong>
                      </span>
                    )}
                    {item.linked_filename && (
                      <span className="inline-flex items-center gap-1 font-medium text-sky-700">
                        <FileCheck2 className="h-3 w-3" /> File: {item.linked_filename}
                      </span>
                    )}
                  </div>
                </div>

                {mode === 'auditor' && !isLocked && (
                  <button
                    type="button"
                    onClick={() => handleDelete(item.pbc_id)}
                    className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    title="Delete PBC item"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {item.client_note && (
                <div className="mt-2 rounded-lg bg-slate-50 px-3 py-1.5 text-[11px] text-slate-700">
                  <strong>Client Note:</strong> {item.client_note}
                </div>
              )}
              {item.auditor_feedback && (
                <div
                  className={`mt-2 rounded-lg px-3 py-1.5 text-[11px] ${
                    item.status === 'REJECTED'
                      ? 'bg-rose-50 text-rose-800'
                      : 'bg-emerald-50 text-emerald-800'
                  }`}
                >
                  <strong>Auditor Feedback:</strong> {item.auditor_feedback}
                </div>
              )}

              {/* Auditor Verify / Reject */}
              {mode === 'auditor' && !isLocked && (
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                  <input
                    type="text"
                    value={feedbackDrafts[item.pbc_id] ?? item.auditor_feedback ?? ''}
                    onChange={(e) => setFeedbackDrafts((p) => ({ ...p, [item.pbc_id]: e.target.value }))}
                    placeholder="Optional verification or rejection feedback..."
                    className="min-w-[200px] flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-[11px]"
                  />
                  <button
                    type="button"
                    disabled={reviewingId === item.pbc_id}
                    onClick={() => handleReview(item.pbc_id, 'VERIFIED')}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Verify
                  </button>
                  <button
                    type="button"
                    disabled={reviewingId === item.pbc_id}
                    onClick={() => handleReview(item.pbc_id, 'REJECTED')}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    Reject
                  </button>
                </div>
              )}

              {/* Client Upload */}
              {mode === 'client' && !isLocked && (
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                  <input
                    type="text"
                    value={clientNoteDrafts[item.pbc_id] ?? ''}
                    onChange={(e) => setClientNoteDrafts((p) => ({ ...p, [item.pbc_id]: e.target.value }))}
                    placeholder="Optional submission note (e.g., reconciled to GL)..."
                    className="min-w-[200px] flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-[11px]"
                  />
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-slate-800">
                    <Upload className="h-3.5 w-3.5 text-sky-400" />
                    {uploadingId === item.pbc_id
                      ? 'Uploading...'
                      : item.linked_filename
                        ? 'Re-upload Evidence'
                        : 'Upload Evidence'}
                    <input
                      type="file"
                      className="hidden"
                      disabled={uploadingId === item.pbc_id}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) handleUpload(item.pbc_id, file);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
