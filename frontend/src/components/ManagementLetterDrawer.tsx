import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileText,
  Printer,
  RefreshCw,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../services/api';
import type { ManagementLetter, ManagementLetterFindingSection } from '../types/audit';

interface Props {
  auditId: string;
  auditName: string;
  open: boolean;
  onClose: () => void;
}

export const ManagementLetterDrawer: React.FC<Props> = ({ auditId, auditName, open, onClose }) => {
  const [letters, setLetters] = useState<ManagementLetter[]>([]);
  const [active, setActive] = useState<ManagementLetter | null>(null);
  const [title, setTitle] = useState('');
  const [execSummary, setExecSummary] = useState('');
  const [findings, setFindings] = useState<ManagementLetterFindingSection[]>([]);
  const [notes, setNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hydrateDraft = (letter: ManagementLetter) => {
    setActive(letter);
    setTitle(letter.title);
    setExecSummary(letter.executive_summary);
    setFindings(letter.findings || []);
    setNotes(letter.edited_markdown || '');
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSavedMsg(null);
    setLoading(true);
    api
      .listManagementLetters(auditId)
      .then((list) => {
        setLetters(list);
        if (list.length > 0) {
          hydrateDraft(list[0]);
        } else {
          setActive(null);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load management letters'))
      .finally(() => setLoading(false));
  }, [open, auditId]);

  const handleGenerate = async () => {
    setDrafting(true);
    setError(null);
    setSavedMsg(null);
    try {
      const created = await api.draftManagementLetter(auditId);
      setLetters((prev) => [created, ...prev]);
      hydrateDraft(created);
      setSavedMsg('Drafted new ISA 265 Management Letter from high-risk and 3-way match findings.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to draft management letter');
    } finally {
      setDrafting(false);
    }
  };

  const handleSave = async () => {
    if (!active) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    try {
      const updated = await api.updateManagementLetter(auditId, active.id, {
        title,
        executive_summary: execSummary,
        findings,
        edited_markdown: notes,
      });
      setLetters((prev) => prev.map((l) => (l.id === updated.id ? updated : l)));
      hydrateDraft(updated);
      setSavedMsg('Saved revisions to database.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save changes');
    } finally {
      setSaving(false);
    }
  };

  const updateFindingField = (
    idx: number,
    key: 'observation' | 'risk_impact' | 'root_cause' | 'recommendation',
    val: string,
  ) => {
    setFindings((prev) => prev.map((item, i) => (i === idx ? { ...item, [key]: val } : item)));
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/50 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-3xl flex-col bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-900 px-6 py-4 text-white">
          <div>
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-sky-400" />
              <h3 className="text-sm font-bold">Management Letter &amp; Control Deficiency Drafter</h3>
            </div>
            <p className="mt-0.5 text-[11px] text-slate-400">{auditName} · ISA 265 / ISA 240 Remediation Report</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Action Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-6 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleGenerate}
              disabled={drafting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {drafting ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {drafting ? 'Drafting Report...' : active ? 'Re-Draft from Current Exceptions' : 'Draft Management Letter'}
            </button>

            {letters.length > 1 && (
              <select
                value={active?.id || ''}
                onChange={(e) => {
                  const found = letters.find((l) => l.id === e.target.value);
                  if (found) hydrateDraft(found);
                }}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
              >
                {letters.map((l, idx) => (
                  <option key={l.id} value={l.id}>
                    Draft #{letters.length - idx} ({new Date(l.created_at).toLocaleString()})
                  </option>
                ))}
              </select>
            )}
          </div>

          {active && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5 text-emerald-600" />
                {saving ? 'Saving...' : 'Save Edits'}
              </button>
              <button
                type="button"
                onClick={() =>
                  api.downloadFile(
                    api.managementLetterPdfUrl(auditId, active.id),
                    'LedgerPulse_ManagementLetter.pdf',
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5 text-sky-400" />
                Export PDF
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                title="Print View"
              >
                <Printer className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
          )}
          {savedMsg && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              <span>{savedMsg}</span>
            </div>
          )}

          {loading ? (
            <div className="py-12 text-center text-xs text-slate-500">Loading saved drafts...</div>
          ) : !active ? (
            <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-10 text-center">
              <FileText className="mx-auto h-9 w-9 text-slate-400" />
              <h4 className="mt-3 text-sm font-semibold text-slate-900">No Management Letter Drafted Yet</h4>
              <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
                Click <strong>Draft Management Letter</strong> above to aggregate all High-Risk exceptions, Three-Way Match failures, and population control findings into an editable ISA 265 report.
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Document Title
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-900 focus:border-sky-500 focus:outline-none"
                />
                <div className="mt-1 text-[10px] text-slate-400">
                  Generator: <span className="font-mono">{active.model_used}</span> · Author: {active.created_by}
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Executive Summary
                </label>
                <textarea
                  rows={4}
                  value={execSummary}
                  onChange={(e) => setExecSummary(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs leading-relaxed text-slate-800 focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="space-y-4">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Control Deficiency Findings ({findings.length})
                </div>
                {findings.map((f, idx) => (
                  <div key={`${f.rule_id}-${idx}`} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-slate-400">#{idx + 1}</span>
                        <h4 className="text-sm font-bold text-slate-900">{f.finding_title}</h4>
                      </div>
                      <div className="flex items-center gap-2 text-[11px]">
                        <span
                          className={`rounded-full px-2 py-0.5 font-semibold ${
                            f.severity === 'High'
                              ? 'bg-red-100 text-red-700'
                              : f.severity === 'Medium'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-emerald-100 text-emerald-700'
                          }`}
                        >
                          {f.severity} Risk
                        </span>
                        <span className="rounded bg-white px-2 py-0.5 font-mono text-slate-700 ring-1 ring-slate-200">
                          {f.affected_count} items · ${Number(f.exposure_amount || 0).toLocaleString()}
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-1 gap-3">
                      {(
                        [
                          { key: 'observation', label: 'Observation' },
                          { key: 'risk_impact', label: 'Risk Impact' },
                          { key: 'root_cause', label: 'Root Cause' },
                          { key: 'recommendation', label: 'Recommendation' },
                        ] as const
                      ).map((sec) => (
                        <div key={sec.key}>
                          <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-600">
                            {sec.label}
                          </label>
                          <textarea
                            rows={2}
                            value={f[sec.key]}
                            onChange={(e) => updateFindingField(idx, sec.key, e.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-slate-800 focus:border-sky-500 focus:outline-none"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Auditor Working Notes / Management Response Appendix
                </label>
                <textarea
                  rows={3}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional partner sign-off remarks or management remediation target dates..."
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-800 focus:border-sky-500 focus:outline-none"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
