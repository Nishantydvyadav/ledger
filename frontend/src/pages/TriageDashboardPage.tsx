import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  Calculator,
  CheckCircle2,
  DollarSign,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  Layers,
  Lock,
  Share2,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import { BenfordChart } from '../components/BenfordChart';
import { CaatConfigDrawer } from '../components/CaatConfigDrawer';
import { Can } from '../components/Can';
import { IdeaAnalyticsSection } from '../components/IdeaAnalyticsSection';
import { ManagementLetterDrawer } from '../components/ManagementLetterDrawer';
import { MaterialityModal, getMaterialityBadge } from '../components/MaterialityModal';
import { RiskDistributionChart } from '../components/RiskDistributionChart';
import { api } from '../services/api';
import type { Audit, MaterialityConfig } from '../types/audit';

interface Props {
  audit: Audit;
  onAuditUpdated?: (audit: Audit) => void;
  onNavigateInvestigation: (severityFilter?: string, ruleFilter?: string) => void;
}

export const TriageDashboardPage: React.FC<Props> = ({ audit, onAuditUpdated, onNavigateInvestigation }) => {
  const [showConfigDrawer, setShowConfigDrawer] = useState(false);
  const [showLetterDrawer, setShowLetterDrawer] = useState(false);
  const [showMaterialityModal, setShowMaterialityModal] = useState(false);
  const [materiality, setMateriality] = useState<MaterialityConfig | null>(null);
  const [sharing, setSharing] = useState(false);
  const [bundling, setBundling] = useState(false);
  const isLocked = audit.lock_status === 'FINALIZED_LOCKED';
  const s = audit.summary_json;

  useEffect(() => {
    api.getMateriality(audit.id).then(setMateriality).catch(() => {});
  }, [audit.id]);

  if (!s) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-10 text-center shadow-sm">
        <Layers className="mx-auto h-10 w-10 text-slate-400" />
        <h3 className="mt-3 text-base font-semibold text-slate-900">Analysis Has Not Been Executed Yet</h3>
        <p className="mt-1 text-sm text-slate-500">
          Upload a dataset and click &quot;Execute CAATs &amp; 3-Way Match&quot; in the Ingestion tab to populate analytical metrics.
        </p>
      </div>
    );
  }

  const exceptionRate = s.total_audited > 0 ? ((s.exception_count / s.total_audited) * 100).toFixed(1) : '0.0';

  return (
    <div className="space-y-6">
      {/* Engagement Header & Working Paper Export Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-bold text-slate-900">{audit.name}</h2>
            <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
              100% Population Tested
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-500">
            Client: <span className="font-medium text-slate-700">{audit.client_name}</span> · Period: {audit.financial_year} ·
            P99 Outlier Threshold: <span className="font-mono font-semibold">${s.p99_threshold.toLocaleString()}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Can roles={['AUDITOR']}>
            <button
              type="button"
              disabled={sharing || isLocked}
              onClick={async () => {
                setSharing(true);
                try {
                  const updated = await api.shareReportsWithClient(audit.id, !audit.shared_with_client);
                  if (onAuditUpdated) onAuditUpdated(updated);
                } finally {
                  setSharing(false);
                }
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${
                audit.shared_with_client
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {audit.shared_with_client ? <Share2 className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
              {audit.shared_with_client ? 'Shared with Client' : 'Share Reports with Client'}
            </button>
            <button
              type="button"
              disabled={isLocked}
              onClick={() => setShowConfigDrawer(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3.5 py-2 text-xs font-semibold text-sky-800 hover:bg-sky-100 disabled:opacity-50"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-sky-600" />
              What-If Simulator &amp; Config
            </button>
            <button
              type="button"
              onClick={() => setShowMaterialityModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100"
            >
              <Calculator className="h-3.5 w-3.5 text-amber-700" />
              Materiality Calculator
            </button>
            <button
              type="button"
              onClick={() => setShowLetterDrawer(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-semibold text-indigo-800 hover:bg-indigo-100"
            >
              <FileCheck2 className="h-3.5 w-3.5 text-indigo-600" />
              Draft Management Letter
            </button>
          </Can>
          <button
            type="button"
            onClick={() =>
              api.downloadFile(
                api.pdfExportUrl(audit.id),
                `LedgerPulse_WorkingPaper_${audit.financial_year.replace(/\s+/g, '_')}.pdf`,
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
          >
            <FileText className="h-3.5 w-3.5 text-red-600" />
            Export PDF Working Paper
          </button>
          <button
            type="button"
            onClick={() =>
              api.downloadFile(
                api.excelExportUrl(audit.id),
                `LedgerPulse_WorkingPaper_${audit.financial_year.replace(/\s+/g, '_')}.xlsx`,
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
          >
            <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
            Export Excel (6 Tabs)
          </button>
          <Can roles={['AUDITOR']}>
            <button
              type="button"
              disabled={bundling}
              onClick={async () => {
                setBundling(true);
                try {
                  await api.downloadExportBundle(
                    audit.id,
                    `LedgerPulse_WorkingPaperBundle_${audit.financial_year.replace(/\s+/g, '_')}.zip`,
                  );
                } finally {
                  setBundling(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5 text-purple-600" />
              {bundling ? 'Packaging ZIP...' : 'Download Bundle (ZIP)'}
            </button>
          </Can>
          <button
            onClick={() => onNavigateInvestigation('High')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Triage High Risk ({s.high_risk_count})
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Top KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Total Audited Population</span>
            <CheckCircle2 className="h-4 w-4 text-slate-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-900">{s.total_audited.toLocaleString()}</div>
          <div className="mt-1 text-xs text-slate-500">
            Total Value: <span className="font-mono font-semibold text-slate-700">${s.total_amount_audited.toLocaleString()}</span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Analytical Exceptions</span>
            <AlertTriangle className="h-4 w-4 text-amber-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-900">{s.exception_count.toLocaleString()}</div>
          <div className="mt-1 text-xs text-slate-500">
            {exceptionRate}% of ledger · {s.three_way_discrepancy_count} 3-way mismatches
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Risk Severity Breakdown</span>
            <ShieldAlert className="h-4 w-4 text-red-500" />
          </div>
          <div className="mt-2.5 flex items-center gap-2">
            <button
              onClick={() => onNavigateInvestigation('High')}
              className="rounded-md bg-red-50 px-2.5 py-1 font-mono text-xs font-bold text-red-700 ring-1 ring-red-200 hover:bg-red-100"
            >
              {s.high_risk_count} High
            </button>
            <button
              onClick={() => onNavigateInvestigation('Medium')}
              className="rounded-md bg-amber-50 px-2.5 py-1 font-mono text-xs font-bold text-amber-700 ring-1 ring-amber-200 hover:bg-amber-100"
            >
              {s.medium_risk_count} Med
            </button>
            <button
              onClick={() => onNavigateInvestigation('Low')}
              className="rounded-md bg-emerald-50 px-2.5 py-1 font-mono text-xs font-bold text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-100"
            >
              {s.low_risk_count} Low
            </button>
          </div>
          <div className="mt-2 text-xs text-slate-500">Click any band to filter workspace</div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Flagged Exposure (Score ≥ 30)</span>
            <DollarSign className="h-4 w-4 text-rose-500" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-rose-600">
            ${s.flagged_amount_exposure.toLocaleString(undefined, { maximumFractionDigits: 0 })}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            <span>High + Medium risk transaction value</span>
            {(() => {
              const badge = getMaterialityBadge(s.flagged_amount_exposure, materiality);
              return badge ? (
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badge.className}`}>
                  {badge.label}
                </span>
              ) : null;
            })()}
          </div>
        </div>
      </div>

      {/* ISA 320 Materiality Benchmark Banner */}
      {materiality && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/60 px-5 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <span className="font-bold text-amber-950">ISA 320 Materiality ({materiality.benchmark_type.replace('_', ' ')}):</span>
            <span>
              Overall: <strong className="font-mono text-rose-700">${materiality.overall_materiality.toLocaleString()}</strong>
            </span>
            <span>
              Performance: <strong className="font-mono text-amber-800">${materiality.performance_materiality.toLocaleString()}</strong>
            </span>
            <span>
              Clearly Trivial: <strong className="font-mono text-slate-700">${materiality.clearly_trivial_threshold.toLocaleString()}</strong>
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowMaterialityModal(true)}
            className="font-semibold text-amber-900 underline hover:text-amber-700"
          >
            Adjust Materiality
          </button>
        </div>
      )}

      {/* Charts */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <RiskDistributionChart summary={s} />
        <BenfordChart benford={s.benford} />
      </div>

      {/* CaseWare IDEA 10 Analytics */}
      <IdeaAnalyticsSection summary={s} onNavigateInvestigation={onNavigateInvestigation} />

      {/* Cryptographic Dataset Manifest */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-sm font-semibold text-slate-900">Cryptographic Evidence Manifest</h3>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          {audit.datasets.map((ds) => (
            <div key={ds.id} className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold uppercase text-slate-700">{ds.dataset_type.replace('_', ' ')}</span>
                <span className="font-mono text-slate-500">{ds.row_count.toLocaleString()} rows</span>
              </div>
              <div className="mt-1 truncate font-medium text-slate-900">{ds.filename}</div>
              <div className="mt-1 truncate font-mono text-[10px] text-slate-500" title={ds.sha256_hash}>
                SHA-256: {ds.sha256_hash}
              </div>
            </div>
          ))}
        </div>
      </div>
      <CaatConfigDrawer
        audit={audit}
        open={showConfigDrawer}
        onClose={() => setShowConfigDrawer(false)}
        onAuditUpdated={(fresh) => {
          if (onAuditUpdated) onAuditUpdated(fresh);
        }}
      />
      <ManagementLetterDrawer
        auditId={audit.id}
        auditName={audit.name}
        open={showLetterDrawer}
        onClose={() => setShowLetterDrawer(false)}
      />
      <MaterialityModal
        auditId={audit.id}
        auditName={audit.name}
        locked={isLocked}
        open={showMaterialityModal}
        initialConfig={materiality}
        onClose={() => setShowMaterialityModal(false)}
        onSaved={setMateriality}
      />
    </div>
  );
};
