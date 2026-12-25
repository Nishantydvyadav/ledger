import React, { useState } from 'react';
import { ArrowRight, CheckCircle2, Clock, Lock, ShieldCheck } from 'lucide-react';
import { api } from '../services/api';
import type { Audit, SignOffStage } from '../types/audit';

interface Props {
  audit: Audit;
  onAuditUpdated?: (updated: Audit) => void;
  readOnly?: boolean;
}

export const SignOffStampBar: React.FC<Props> = ({ audit, onAuditUpdated, readOnly = false }) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lockStatus = audit.lock_status || 'DRAFT';
  const isLocked = lockStatus === 'FINALIZED_LOCKED';

  let nextStage: SignOffStage | null = null;
  if (!isLocked) {
    if (!audit.prepared_at) nextStage = 'Prepared';
    else if (!audit.reviewed_at) nextStage = 'Reviewed';
    else if (!audit.partner_approved_at) nextStage = 'Partner Approved & Locked';
  }

  const handleAdvanceSignOff = async () => {
    if (!nextStage || readOnly) return;
    if (nextStage === 'Partner Approved & Locked') {
      const ok = window.confirm(
        'Partner Approval will finalize and LOCK this engagement (HTTP 423 on all further uploads, CAAT runs, status edits, or deletions). Proceed?',
      );
      if (!ok) return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const updated = await api.signOffAudit(audit.id, nextStage);
      if (onAuditUpdated) onAuditUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-off transition failed');
    } finally {
      setSubmitting(false);
    }
  };

  const formatStamp = (actor?: string | null, at?: string | null) => {
    if (!at) return 'Pending sign-off';
    const d = new Date(at);
    return `${actor || 'Auditor'} · ${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  };

  return (
    <div
      className={`rounded-xl border px-4 py-3 shadow-sm ${
        isLocked
          ? 'border-emerald-300 bg-emerald-50/70'
          : 'border-slate-200 bg-white'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {/* Prepared */}
          <div
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 ${
              audit.prepared_at
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-slate-200 bg-slate-50 text-slate-500'
            }`}
          >
            {audit.prepared_at ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
            ) : (
              <Clock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            )}
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider">1. Prepared By</div>
              <div className="text-[11px]">{formatStamp(audit.prepared_by, audit.prepared_at)}</div>
            </div>
          </div>

          <ArrowRight className="h-3.5 w-3.5 text-slate-400" />

          {/* Reviewed */}
          <div
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 ${
              audit.reviewed_at
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-slate-200 bg-slate-50 text-slate-500'
            }`}
          >
            {audit.reviewed_at ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
            ) : (
              <Clock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            )}
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider">2. Reviewed By</div>
              <div className="text-[11px]">{formatStamp(audit.reviewed_by, audit.reviewed_at)}</div>
            </div>
          </div>

          <ArrowRight className="h-3.5 w-3.5 text-slate-400" />

          {/* Partner Approved */}
          <div
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 ${
              audit.partner_approved_at
                ? 'border-emerald-300 bg-emerald-100 text-emerald-950'
                : 'border-slate-200 bg-slate-50 text-slate-500'
            }`}
          >
            {audit.partner_approved_at ? (
              <Lock className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            )}
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider">3. Partner Approved</div>
              <div className="text-[11px]">
                {formatStamp(audit.partner_approved_by, audit.partner_approved_at)}
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isLocked ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-700 px-3 py-1.5 text-xs font-bold text-white shadow-xs">
              <Lock className="h-3.5 w-3.5" />
              Finalized &amp; Locked
            </span>
          ) : (
            <>
              <span
                className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                  lockStatus === 'IN_REVIEW'
                    ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200'
                    : 'bg-slate-100 text-slate-700 ring-1 ring-slate-200'
                }`}
              >
                {lockStatus === 'IN_REVIEW' ? 'IN REVIEW' : 'DRAFT'}
              </span>
              {!readOnly && nextStage && (
                <button
                  type="button"
                  onClick={handleAdvanceSignOff}
                  disabled={submitting}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-50 ${
                    nextStage === 'Partner Approved & Locked'
                      ? 'bg-emerald-700 hover:bg-emerald-800'
                      : 'bg-slate-900 hover:bg-slate-800'
                  }`}
                >
                  {nextStage === 'Partner Approved & Locked' ? (
                    <Lock className="h-3.5 w-3.5" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  {submitting ? 'Signing Off...' : `Sign Off: ${nextStage}`}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700">
          {error}
        </div>
      )}
    </div>
  );
};
