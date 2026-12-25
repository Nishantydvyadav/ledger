import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  GitCompare,
  MessageSquare,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { Can } from './Can';
import { api } from '../services/api';
import type { Dataset, InvestigationStatus, TransactionFinding } from '../types/audit';

interface Props {
  auditId: string;
  transaction: TransactionFinding | null;
  sourceDataset?: Dataset;
  locked?: boolean;
  onClose: () => void;
  onUpdated: (updated: TransactionFinding) => void;
}

export const InvestigationDrawer: React.FC<Props> = ({
  auditId,
  transaction,
  sourceDataset,
  locked = false,
  onClose,
  onUpdated,
}) => {
  const [status, setStatus] = useState<InvestigationStatus>('Open');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [isInternalNote, setIsInternalNote] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);

  useEffect(() => {
    if (transaction) {
      setStatus(transaction.investigation_status);
      setNotes(transaction.auditor_notes || '');
      setError(null);
      setCopied(false);
    }
  }, [transaction]);

  if (!transaction) return null;

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateTransaction(auditId, transaction.id, {
        investigation_status: status,
        auditor_notes: notes,
      });
      onUpdated(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update transaction');
    } finally {
      setSaving(false);
    }
  };

  const handleDraftMemo = async () => {
    setDrafting(true);
    setError(null);
    try {
      const res = await api.draftMemo(auditId, transaction.id);
      onUpdated({
        ...transaction,
        ai_memo: res.memo,
        ai_memo_model: res.model,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to generate memo');
    } finally {
      setDrafting(false);
    }
  };

  const handleCopyMemo = async () => {
    if (!transaction.ai_memo) return;
    await navigator.clipboard.writeText(transaction.ai_memo);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const twm = transaction.three_way_match_json;
  const formulaParts = transaction.score_breakdown_json
    .filter((b) => b.points > 0)
    .map((b) => `${b.points} (${b.label})`);

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/35 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl">
        {/* Drawer Header */}
        <div className="flex items-start justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="font-mono text-base font-bold">{transaction.transaction_id}</span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                  transaction.severity === 'High'
                    ? 'bg-red-500 text-white'
                    : transaction.severity === 'Medium'
                    ? 'bg-amber-400 text-slate-950'
                    : 'bg-emerald-500 text-white'
                }`}
              >
                Score {transaction.risk_score}/100 · {transaction.severity}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-300">
              {transaction.vendor_name || 'Unknown Vendor'} · ${transaction.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })} ·{' '}
              {(transaction.tx_date || 'N/A').replace('T', ' ')}
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            aria-label="Close drawer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              <AlertCircle className="h-4 w-4 shrink-0" />
              {error}
            </div>
          )}

          {/* Cryptographic Traceability */}
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
            <div className="font-semibold text-slate-700">Cryptographic Source Traceability</div>
            <div className="mt-1 grid grid-cols-1 gap-1 font-mono text-[11px] text-slate-600 sm:grid-cols-2">
              <div>File: {sourceDataset?.filename || 'Uploaded Ledger'}</div>
              <div>Row Index: #{transaction.row_index}</div>
              <div className="sm:col-span-2 truncate" title={sourceDataset?.sha256_hash}>
                SHA-256: {sourceDataset?.sha256_hash || 'N/A'}
              </div>
            </div>
          </div>

          {/* Explainable Risk Score Breakdown */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <h4 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                <ShieldAlert className="h-4 w-4 text-slate-700" />
                Explainable Risk Score Formula
              </h4>
              <span className="font-mono text-xs font-bold text-slate-900">
                {formulaParts.length > 0 ? `${formulaParts.join(' + ')} = ${transaction.risk_score}/100` : '0/100'}
              </span>
            </div>

            <div className="mt-3 space-y-2.5">
              {transaction.score_breakdown_json.length === 0 ? (
                <p className="text-xs text-slate-500">No analytical exceptions triggered on this transaction.</p>
              ) : (
                transaction.score_breakdown_json.map((item, idx) => (
                  <div key={`${item.rule_id}-${idx}`} className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-900">{item.label}</span>
                      <span
                        className={`rounded px-2 py-0.5 font-mono text-xs font-bold ${
                          item.points >= 30
                            ? 'bg-red-100 text-red-700'
                            : item.points > 0
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-slate-200 text-slate-700'
                        }`}
                      >
                        +{item.points} pts
                      </span>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600">{item.evidence}</p>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Three-Way Match Cards */}
          {twm && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="mb-3 flex items-center justify-between">
                <h4 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                  <GitCompare className="h-4 w-4 text-slate-700" />
                  Three-Way Match Reconciliation (PO · GRN · Invoice)
                </h4>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    twm.status === 'Matched'
                      ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                      : twm.status === 'Discrepancy'
                      ? 'bg-red-50 text-red-700 ring-1 ring-red-200'
                      : 'bg-slate-100 text-slate-600'
                  }`}
                >
                  {twm.status === 'Matched' ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertCircle className="h-3.5 w-3.5" />}
                  {twm.status}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {/* PO Card */}
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  <div className="font-semibold text-slate-700">Purchase Order</div>
                  {twm.purchase_order ? (
                    <div className="mt-1.5 space-y-1 text-slate-600">
                      <div className="font-mono font-semibold text-slate-900">{twm.purchase_order.po_id}</div>
                      <div className="truncate">{twm.purchase_order.vendor}</div>
                      <div>Qty: <span className="font-mono font-semibold">{twm.purchase_order.quantity ?? 'N/A'}</span></div>
                      <div>Unit $: <span className="font-mono font-semibold">${twm.purchase_order.unit_price?.toLocaleString() ?? 'N/A'}</span></div>
                    </div>
                  ) : (
                    <div className="mt-2 text-rose-600">No matching PO found</div>
                  )}
                </div>

                {/* GRN Card */}
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  <div className="font-semibold text-slate-700">Goods Receipt (GRN)</div>
                  {twm.grn ? (
                    <div className="mt-1.5 space-y-1 text-slate-600">
                      <div className="font-mono font-semibold text-slate-900">{twm.grn.grn_id}</div>
                      <div className="truncate">{twm.grn.vendor}</div>
                      <div>Received Qty: <span className="font-mono font-semibold">{twm.grn.quantity_received ?? 'N/A'}</span></div>
                    </div>
                  ) : (
                    <div className="mt-2 text-rose-600">No GRN recorded</div>
                  )}
                </div>

                {/* Invoice Card */}
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  <div className="font-semibold text-slate-700">Vendor Invoice</div>
                  <div className="mt-1.5 space-y-1 text-slate-600">
                    <div className="font-mono font-semibold text-slate-900">{twm.invoice.invoice_no || '-'}</div>
                    <div className="truncate">{twm.invoice.vendor || '-'}</div>
                    <div>Billed Qty: <span className="font-mono font-semibold">{twm.invoice.quantity ?? 'N/A'}</span></div>
                    <div>Unit $: <span className="font-mono font-semibold">${twm.invoice.unit_price?.toLocaleString() ?? 'N/A'}</span></div>
                  </div>
                </div>
              </div>

              {twm.discrepancies.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  {twm.discrepancies.map((d, i) => (
                    <div key={i} className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-800 ring-1 ring-red-200">
                      <span className="font-semibold">{d.rule}:</span> {d.message}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Evidence-Grounded AI Memo (Auditor Only) */}
          <Can roles={['AUDITOR']}>
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                  <Sparkles className="h-4 w-4 text-sky-600" />
                  Evidence-Grounded AI Audit Memo (ISA 240)
                </h4>
                <p className="text-[11px] text-slate-500">
                  Strictly grounded in deterministic JSON evidence — zero black-box accusations.
                </p>
              </div>
              <button
                onClick={handleDraftMemo}
                disabled={drafting || locked}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <FileText className="h-3.5 w-3.5" />
                {drafting ? 'Drafting Memo...' : transaction.ai_memo ? 'Regenerate Memo' : 'Draft Inquiry Memo'}
              </button>
            </div>

            {transaction.ai_memo && (
              <div className="mt-3">
                <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-500">
                  <span>Engine: <code className="rounded bg-slate-100 px-1 py-0.5">{transaction.ai_memo_model}</code></span>
                  <button
                    onClick={handleCopyMemo}
                    className="inline-flex items-center gap-1 font-medium text-slate-700 hover:text-slate-900"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? 'Copied' : 'Copy Memo'}
                  </button>
                </div>
                <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-[11.5px] leading-relaxed text-slate-800">
                  {transaction.ai_memo}
                </pre>
              </div>
            )}
          </div>
          </Can>

          {/* Auditor Status & Work Notes (Auditor Only) */}
          <Can roles={['AUDITOR']}>
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h4 className="text-sm font-semibold text-slate-900">Auditor Triage &amp; Work Notes</h4>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-slate-600">Investigation Status</label>
                <select
                  value={status}
                  disabled={locked}
                  onChange={(e) => setStatus(e.target.value as InvestigationStatus)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none disabled:bg-slate-50"
                >
                  <option value="Open">Open</option>
                  <option value="In Review">In Review</option>
                  <option value="Escalated">Escalated</option>
                  <option value="Closed">Closed</option>
                </select>
              </div>
            </div>
            <div className="mt-3">
              <label className="block text-xs font-medium text-slate-600">Working Paper Notes</label>
              <textarea
                rows={3}
                disabled={locked}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Document corroborating evidence, management inquiry responses, or disposition rationale..."
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none disabled:bg-slate-50"
              />
            </div>
            <div className="mt-3 flex justify-end">
              <button
                onClick={handleSave}
                disabled={saving || locked}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? 'Saving...' : 'Save Working Note'}
              </button>
            </div>
          </div>
          </Can>

          {/* Client Inquiry Response Thread */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h4 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
              <MessageSquare className="h-4 w-4 text-sky-600" />
              Client Inquiry Thread ({(transaction.client_responses_json || []).length})
            </h4>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Non-internal messages are shared with the assigned Client Portal. Mark a note as internal to hide it from the client.
            </p>
            <div className="mt-3 space-y-2">
              {(transaction.client_responses_json || []).length === 0 ? (
                <p className="text-xs text-slate-400">No client comments or inquiry replies recorded yet.</p>
              ) : (
                (transaction.client_responses_json || []).map((entry) => (
                  <div
                    key={entry.id}
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      entry.is_internal ? 'border-amber-200 bg-amber-50/70' : 'border-slate-200 bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <span className="font-semibold text-slate-800">
                        {entry.author_name}
                        <span
                          className={`ml-1.5 rounded px-1 py-0.5 font-mono text-[9px] font-bold ${
                            entry.author_role === 'CLIENT'
                              ? 'bg-sky-100 text-sky-800'
                              : 'bg-slate-900 text-white'
                          }`}
                        >
                          {entry.author_role}
                        </span>
                        {entry.is_internal && (
                          <span className="ml-1.5 rounded bg-amber-200 px-1 py-0.5 font-mono text-[9px] font-bold text-amber-900">
                            INTERNAL
                          </span>
                        )}
                      </span>
                      <span>{new Date(entry.created_at).toLocaleString()}</span>
                    </div>
                    <p className="mt-1 text-slate-800">{entry.message}</p>
                  </div>
                ))
              )}
            </div>
            <Can roles={['AUDITOR']}>
              <label className="mt-3 inline-flex cursor-pointer items-center gap-2 text-[11px] font-medium text-slate-600">
                <input
                  type="checkbox"
                  checked={isInternalNote}
                  onChange={(e) => setIsInternalNote(e.target.checked)}
                  className="rounded border-slate-300 text-slate-900"
                />
                <span>Mark as internal auditor note (hidden from Client Portal)</span>
              </label>
            </Can>
            <div className="mt-2 flex gap-2">
              <input
                type="text"
                disabled={locked}
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder={
                  locked
                    ? 'Engagement is Finalized & Locked'
                    : isInternalNote
                      ? 'Write internal audit team note...'
                      : 'Post an inquiry to the client...'
                }
                className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none disabled:bg-slate-50"
              />
              <button
                type="button"
                disabled={locked || sendingReply || !replyText.trim()}
                onClick={async () => {
                  if (!transaction || !replyText.trim()) return;
                  setSendingReply(true);
                  setError(null);
                  try {
                    const updatedInq = await api.addClientInquiryResponse(
                      auditId,
                      transaction.id,
                      replyText.trim(),
                      isInternalNote,
                    );
                    setReplyText('');
                    onUpdated({
                      ...transaction,
                      shared_with_client: true,
                      client_responses_json: updatedInq.client_responses,
                    });
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Failed to post reply');
                  } finally {
                    setSendingReply(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {sendingReply ? 'Posting...' : 'Send'}
              </button>
            </div>
          </div>

          {/* Raw Source Record */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <button
              onClick={() => setShowRaw((v) => !v)}
              className="flex w-full items-center justify-between text-xs font-semibold text-slate-700 hover:text-slate-900"
            >
              <span>Raw Source Ledger Record (Immutable Upload Snapshot)</span>
              <span>{showRaw ? 'Hide' : 'Show'}</span>
            </button>
            {showRaw && (
              <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-[11px] text-slate-100">
                {JSON.stringify(transaction.raw_record_json, null, 2)}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
