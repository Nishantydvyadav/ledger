import React, { useCallback, useEffect, useState } from 'react';
import type { ColumnPinningState, VisibilityState } from '@tanstack/react-table';
import {
  Archive,
  ArrowLeftRight,
  BarChart2,
  Brain,
  Calculator,
  Columns3,
  FileCheck2,
  Filter,
  GitMerge,
  Layers,
  MessageSquare,
  Network,
  Palette,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Table2,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { AskLedgerPanel } from '../components/AskLedgerPanel';
import { CaatConfigDrawer } from '../components/CaatConfigDrawer';
import { ControlTotalsPanel } from '../components/ControlTotalsPanel';
import { CrossSheetJoinModal } from '../components/CrossSheetJoinModal';
import { FieldStatisticsTable } from '../components/FieldStatisticsTable';
import { FilterBuilderModal } from '../components/FilterBuilderModal';
import { InvestigationDrawer } from '../components/InvestigationDrawer';
import { ManagementLetterDrawer } from '../components/ManagementLetterDrawer';
import { MaterialityModal } from '../components/MaterialityModal';
import { MlAnomalyRadarPanel } from '../components/MlAnomalyRadarPanel';
import { PivotTablePanel } from '../components/PivotTablePanel';
import { PowerQueryPanel } from '../components/PowerQueryPanel';
import { SamplingModal } from '../components/SamplingModal';
import { TransactionsTable } from '../components/TransactionsTable';
import { VendorNetworkPanel } from '../components/VendorNetworkPanel';
import { YoyComparePanel } from '../components/YoyComparePanel';
import { api } from '../services/api';
import type {
  Audit,
  ConditionalFormatRule,
  ConditionalFormatType,
  DatasetIntegrityResponse,
  MaterialityConfig,
  SortSpecItem,
  TransactionFinding,
} from '../types/audit';

interface Props {
  audit: Audit;
  initialSeverity?: string;
  initialRule?: string;
  onAuditUpdated?: (audit: Audit) => void;
}

type WorkspaceSubTab =
  | 'grid'
  | 'field-stats'
  | 'pivot'
  | 'power-query'
  | 'ask-ledger'
  | 'ml-radar'
  | 'vendor-network'
  | 'yoy-compare';

interface FieldAnomalyFilter {
  datasetId: string;
  fieldName: string;
  anomalyType: 'negative' | 'zero' | 'blank';
}

const ANOMALY_LABEL: Record<FieldAnomalyFilter['anomalyType'], string> = {
  negative: 'Negative Values',
  zero: 'Zero Values',
  blank: 'Blanks / Nulls',
};

const ALL_COLUMNS: { id: string; label: string }[] = [
  { id: 'transaction_id', label: 'Tx ID' },
  { id: 'tx_date', label: 'Posted At' },
  { id: 'vendor_name', label: 'Vendor / Counterparty' },
  { id: 'invoice_no', label: 'Invoice No' },
  { id: 'po_reference', label: 'PO Ref' },
  { id: 'quantity', label: 'Qty' },
  { id: 'unit_price', label: 'Unit Price' },
  { id: 'amount', label: 'Amount' },
  { id: 'risk_score', label: 'Risk Score & Formula' },
  { id: 'triggered_rules_json', label: 'Triggered CAAT Rules' },
  { id: 'investigation_status', label: 'Status' },
];

export const InvestigationPage: React.FC<Props> = ({
  audit,
  initialSeverity = 'All',
  initialRule = 'All',
  onAuditUpdated,
}) => {
  const [subTab, setSubTab] = useState<WorkspaceSubTab>('grid');
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [showExtractModal, setShowExtractModal] = useState(false);
  const [showSampleModal, setShowSampleModal] = useState(false);
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [showConfigDrawer, setShowConfigDrawer] = useState(false);
  const [showLetterDrawer, setShowLetterDrawer] = useState(false);
  const [showMaterialityModal, setShowMaterialityModal] = useState(false);
  const [bundlingZip, setBundlingZip] = useState(false);
  const [materiality, setMateriality] = useState<MaterialityConfig | null>(null);
  const [showColumnsMenu, setShowColumnsMenu] = useState(false);
  const [showCfMenu, setShowCfMenu] = useState(false);
  const isLocked = audit.lock_status === 'FINALIZED_LOCKED';

  useEffect(() => {
    api.getMateriality(audit.id).then(setMateriality).catch(() => {});
  }, [audit.id]);

  // Integrity & Field Statistics state
  const defaultIntegrityDsId =
    audit.datasets.find((d) => d.dataset_type === 'transactions')?.id || audit.datasets[0]?.id || '';
  const [integrityDsId, setIntegrityDsId] = useState<string>(defaultIntegrityDsId);
  const [integrity, setIntegrity] = useState<DatasetIntegrityResponse | null>(null);
  const [integrityLoading, setIntegrityLoading] = useState(false);
  const [integrityError, setIntegrityError] = useState<string | null>(null);

  // Main grid state
  const [rows, setRows] = useState<TransactionFinding[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);

  const [severity, setSeverity] = useState<string>(initialSeverity);
  const [rule, setRule] = useState<string>(initialRule);
  const [status, setStatus] = useState<string>('All');
  const [exceptionsOnly, setExceptionsOnly] = useState<boolean>(false);
  const [search, setSearch] = useState<string>('');
  const [fieldFilter, setFieldFilter] = useState<FieldAnomalyFilter | null>(null);
  const [columnFilters, setColumnFilters] = useState<Record<string, string[]>>({});
  const [dateRange, setDateRange] = useState<{ from: string; to: string }>({ from: '', to: '' });

  // Excel-Grade Table state: Multi-sort, Pinning, Visibility, Conditional Formatting
  const [sortSpec, setSortSpec] = useState<SortSpecItem[]>([{ id: 'risk_score', desc: true }]);
  const [columnPinning, setColumnPinning] = useState<ColumnPinningState>({
    left: ['transaction_id', 'vendor_name'],
  });
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({
    invoice_no: false,
    po_reference: false,
    quantity: false,
    unit_price: false,
  });
  const [cfRules, setCfRules] = useState<ConditionalFormatRule[]>([
    { id: 'default-bars', column: 'amount', type: 'data_bars', color: 'sky' },
  ]);
  const [newCfCol, setNewCfCol] = useState<ConditionalFormatRule['column']>('amount');
  const [newCfType, setNewCfType] = useState<ConditionalFormatType>('threshold');
  const [newCfOp, setNewCfOp] = useState<'>' | '<' | '>=' | '<='>('>');
  const [newCfThresh, setNewCfThresh] = useState<string>('50000');
  const [newCfColor, setNewCfColor] = useState<'red' | 'amber' | 'emerald' | 'sky'>('red');

  const [page, setPage] = useState<number>(1);
  const pageSize = 2000;
  const [selectedTx, setSelectedTx] = useState<TransactionFinding | null>(null);

  useEffect(() => {
    setSeverity(initialSeverity);
    setRule(initialRule);
    setPage(1);
  }, [initialSeverity, initialRule]);

  useEffect(() => {
    if (!integrityDsId && defaultIntegrityDsId) {
      setIntegrityDsId(defaultIntegrityDsId);
    }
  }, [defaultIntegrityDsId, integrityDsId]);

  const fetchIntegrity = useCallback(async () => {
    if (!integrityDsId) return;
    setIntegrityLoading(true);
    setIntegrityError(null);
    try {
      const res = await api.getDatasetIntegrity(audit.id, integrityDsId);
      setIntegrity(res);
    } catch (err) {
      setIntegrityError(err instanceof Error ? err.message : 'Failed to compute integrity metrics');
    } finally {
      setIntegrityLoading(false);
    }
  }, [audit.id, integrityDsId]);

  useEffect(() => {
    fetchIntegrity();
  }, [fetchIntegrity]);

  const fetchTransactions = useCallback(async () => {
    setLoading(true);
    try {
      const activeColFilters = Object.fromEntries(
        Object.entries(columnFilters).filter(([, vals]) => vals.length > 0),
      );
      const sortSpecStr = sortSpec.map((s) => `${s.id}:${s.desc ? 'desc' : 'asc'}`).join(',');
      const res = await api.listTransactions(audit.id, {
        severity,
        rule,
        status,
        exceptions_only: exceptionsOnly,
        search,
        dataset_id: fieldFilter?.datasetId,
        field_name: fieldFilter?.fieldName,
        anomaly_type: fieldFilter?.anomalyType,
        column_filters: Object.keys(activeColFilters).length > 0 ? JSON.stringify(activeColFilters) : undefined,
        date_from: dateRange.from || undefined,
        date_to: dateRange.to || undefined,
        sort_spec: sortSpecStr,
        page,
        page_size: pageSize,
      });
      setRows(res.items);
      setTotal(res.total);
    } finally {
      setLoading(false);
    }
  }, [
    audit.id,
    severity,
    rule,
    status,
    exceptionsOnly,
    search,
    fieldFilter,
    columnFilters,
    dateRange,
    sortSpec,
    page,
  ]);

  useEffect(() => {
    fetchTransactions();
  }, [fetchTransactions]);

  const handleSortChange = (col: string, multi: boolean) => {
    setSortSpec((prev) => {
      const existingIdx = prev.findIndex((s) => s.id === col);
      if (!multi) {
        if (existingIdx === 0 && prev.length === 1) {
          return [{ id: col, desc: !prev[0].desc }];
        }
        return [{ id: col, desc: true }];
      }
      // Multi-column Shift+Click sort
      if (existingIdx >= 0) {
        const next = [...prev];
        if (next[existingIdx].desc) {
          next[existingIdx] = { id: col, desc: false };
          return next;
        }
        // 3rd shift+click removes column from multi-sort
        return next.filter((_, i) => i !== existingIdx);
      }
      return [...prev, { id: col, desc: true }];
    });
    setPage(1);
  };

  const handleTogglePin = (colId: string) => {
    setColumnPinning((prev) => {
      const current = prev.left || [];
      const next = current.includes(colId) ? current.filter((c) => c !== colId) : [...current, colId];
      return { ...prev, left: next };
    });
  };

  const handleUpdated = (updated: TransactionFinding) => {
    setRows((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    setSelectedTx(updated);
  };

  const handleFilterAnomaly = (fieldName: string, anomalyType: 'negative' | 'zero' | 'blank') => {
    setFieldFilter({
      datasetId: integrityDsId,
      fieldName,
      anomalyType,
    });
    setSeverity('All');
    setRule('All');
    setStatus('All');
    setExceptionsOnly(false);
    setPage(1);
    setSubTab('grid');
  };

  const handleAddCfRule = () => {
    setCfRules((prev) => [
      ...prev,
      {
        id: `cf-${Date.now()}`,
        column: newCfCol,
        type: newCfType,
        operator: newCfOp,
        threshold: newCfType === 'threshold' ? Number(newCfThresh) : undefined,
        color: newCfColor,
      },
    ]);
  };

  const txDataset =
    (selectedTx && audit.datasets.find((d) => d.id === selectedTx.dataset_id)) ||
    audit.datasets.find((d) => d.dataset_type === 'transactions');
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const selectedIntegrityDataset = audit.datasets.find((d) => d.id === integrityDsId);

  return (
    <div className="space-y-4">
      {/* Workspace Sub-Tabs & Governance Quick Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          <button
            type="button"
            onClick={() => setSubTab('grid')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
              subTab === 'grid' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Table2 className="h-3.5 w-3.5" />
            Ledger Transactions
          </button>
          <button
            type="button"
            onClick={() => setSubTab('field-stats')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
              subTab === 'field-stats' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BarChart2 className="h-3.5 w-3.5" />
            Field Statistics
            {integrity && (
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                  subTab === 'field-stats' ? 'bg-slate-700 text-sky-300' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {integrity.field_statistics.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('pivot')}
            disabled={!selectedIntegrityDataset}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
              subTab === 'pivot' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            Pivot Table
          </button>
          <button
            type="button"
            onClick={() => setSubTab('power-query')}
            disabled={!selectedIntegrityDataset}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
              subTab === 'power-query' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Wand2 className="h-3.5 w-3.5" />
            Data Prep / Power Query
          </button>
          <button
            type="button"
            onClick={() => setSubTab('ask-ledger')}
            disabled={audit.datasets.length === 0}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
              subTab === 'ask-ledger' ? 'bg-sky-600 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Ask Your Ledger
          </button>
          <button
            type="button"
            onClick={() => setSubTab('ml-radar')}
            disabled={audit.datasets.length === 0}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
              subTab === 'ml-radar' ? 'bg-purple-600 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Brain className="h-3.5 w-3.5" />
            ML Anomaly Radar
          </button>
          <button
            type="button"
            onClick={() => setSubTab('vendor-network')}
            disabled={audit.datasets.length === 0}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
              subTab === 'vendor-network' ? 'bg-rose-600 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Network className="h-3.5 w-3.5" />
            Vendor Network
          </button>
          <button
            type="button"
            onClick={() => setSubTab('yoy-compare')}
            disabled={audit.datasets.length === 0}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
              subTab === 'yoy-compare' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            YoY Comparison
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedIntegrityDataset && (
            <>
              <button
                type="button"
                disabled={isLocked}
                onClick={() => setShowExtractModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-40"
              >
                <Filter className="h-3.5 w-3.5" />
                Direct Extract
              </button>
              <button
                type="button"
                disabled={isLocked}
                onClick={() => setShowSampleModal(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-purple-200 bg-purple-50 px-3 py-1.5 text-xs font-semibold text-purple-700 hover:bg-purple-100 disabled:opacity-40"
              >
                <Calculator className="h-3.5 w-3.5" />
                Statistical Sampling
              </button>
              {audit.datasets.length >= 2 && (
                <button
                  type="button"
                  disabled={isLocked}
                  onClick={() => setShowJoinModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-40"
                >
                  <GitMerge className="h-3.5 w-3.5" />
                  Cross-Sheet Join
                </button>
              )}
            </>
          )}
          <button
            type="button"
            disabled={isLocked}
            onClick={() => setShowConfigDrawer(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40"
          >
            <SlidersHorizontal className="h-3.5 w-3.5 text-sky-600" />
            What-If &amp; CAAT Config
          </button>
          <button
            type="button"
            onClick={() => setShowMaterialityModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
          >
            <Calculator className="h-3.5 w-3.5 text-amber-700" />
            Materiality
          </button>
          <button
            type="button"
            onClick={() => setShowLetterDrawer(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-800 hover:bg-indigo-100"
          >
            <FileCheck2 className="h-3.5 w-3.5 text-indigo-600" />
            Draft Management Letter
          </button>
          <button
            type="button"
            disabled={bundlingZip}
            onClick={async () => {
              setBundlingZip(true);
              try {
                await api.downloadExportBundle(
                  audit.id,
                  `LedgerPulse_WorkingPaperBundle_${audit.financial_year.replace(/\s+/g, '_')}.zip`,
                );
              } finally {
                setBundlingZip(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            <Archive className="h-3.5 w-3.5 text-purple-600" />
            {bundlingZip ? 'Packaging ZIP...' : 'Download Bundle (ZIP)'}
          </button>

          {fieldFilter && (
            <div className="inline-flex items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs text-sky-900">
              <span>
                Field Filter: <code className="font-mono font-bold">{fieldFilter.fieldName}</code> ·{' '}
                <strong>{ANOMALY_LABEL[fieldFilter.anomalyType]}</strong>
              </span>
              <button
                type="button"
                onClick={() => {
                  setFieldFilter(null);
                  setPage(1);
                }}
                className="rounded p-0.5 text-sky-700 hover:bg-sky-100"
                aria-label="Clear field anomaly filter"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main Split Workspace: Left (Grid / Field Stats / Pivot) + Right (Collapsible Control Totals) */}
      <div className="flex flex-col items-start gap-4 xl:flex-row">
        <div className="min-w-0 w-full flex-1 space-y-4">
          {subTab === 'grid' && (
            <>
              {/* Filter & Excel Formatting Toolbar */}
              <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                      <input
                        value={search}
                        onChange={(e) => {
                          setSearch(e.target.value);
                          setPage(1);
                        }}
                        placeholder="Search Tx ID, vendor, invoice, PO..."
                        className="w-52 rounded-lg border border-slate-300 py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                      />
                    </div>

                    <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                      {['All', 'High', 'Medium', 'Low'].map((sev) => (
                        <button
                          key={sev}
                          onClick={() => {
                            setSeverity(sev);
                            setPage(1);
                          }}
                          className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                            severity === sev ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {sev}
                        </button>
                      ))}
                    </div>

                    <select
                      value={rule}
                      onChange={(e) => {
                        setRule(e.target.value);
                        setPage(1);
                      }}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
                    >
                      <option value="All">All CAAT Rules</option>
                      <option value="DUPLICATE_INVOICE">Duplicate Invoice (+40)</option>
                      <option value="FUZZY_DUPLICATE">Fuzzy Duplicate (+25)</option>
                      <option value="SPLIT_TRANSACTION">Split Transaction (+30)</option>
                      <option value="PO_GRN_MISMATCH">3-Way Match Discrepancy (+30)</option>
                      <option value="HIGH_VALUE_OUTLIER">High-Value Outlier P99 (+20)</option>
                      <option value="RELATIVE_SIZE_FACTOR">Relative Size Factor (+20)</option>
                      <option value="WEEKEND_POSTING">Weekend Posting (+15)</option>
                      <option value="OFF_HOURS_POSTING">Off-Hours Posting (+3)</option>
                      <option value="GAP_DETECTION">Sequence Gap Detection</option>
                      <option value="ROUND_NUMBER">Round Number</option>
                      <option value="BENFORD_ANOMALY">Benford 1st-Digit Spike</option>
                      <option value="BENFORD_FIRST_TWO">Benford 2-Digit Spike</option>
                      <option value="RARE_ACCOUNT_PAIR">Rare JE Account Pair (+20)</option>
                      <option value="PERIOD_END_CUTOFF">Period-End Cut-Off (+15)</option>
                    </select>

                    <select
                      value={status}
                      onChange={(e) => {
                        setStatus(e.target.value);
                        setPage(1);
                      }}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
                    >
                      <option value="All">All Statuses</option>
                      <option value="Open">Open</option>
                      <option value="In Review">In Review</option>
                      <option value="Escalated">Escalated</option>
                      <option value="Closed">Closed</option>
                    </select>

                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700">
                      <input
                        type="checkbox"
                        checked={exceptionsOnly}
                        onChange={(e) => {
                          setExceptionsOnly(e.target.checked);
                          setPage(1);
                        }}
                        className="rounded border-slate-300 text-slate-900"
                      />
                      <Filter className="h-3 w-3 text-slate-500" />
                      Exceptions Only
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <span className="font-mono font-semibold text-slate-900">{total.toLocaleString()}</span> records

                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => {
                          setShowColumnsMenu((v) => !v);
                          setShowCfMenu(false);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Columns3 className="h-3.5 w-3.5" />
                        Columns
                      </button>

                      {showColumnsMenu && (
                        <div className="absolute right-0 z-40 mt-1.5 w-56 rounded-xl border border-slate-200 bg-white p-3 shadow-xl">
                          <div className="mb-2 flex items-center justify-between text-[11px] font-bold uppercase text-slate-500">
                            <span>Show / Hide Columns</span>
                            <button type="button" onClick={() => setShowColumnsMenu(false)}>
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <div className="space-y-1">
                            {ALL_COLUMNS.map((c) => {
                              const visible = columnVisibility[c.id] !== false;
                              return (
                                <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-slate-50">
                                  <input
                                    type="checkbox"
                                    checked={visible}
                                    onChange={(e) =>
                                      setColumnVisibility((prev) => ({ ...prev, [c.id]: e.target.checked }))
                                    }
                                    className="rounded border-slate-300 text-slate-900"
                                  />
                                  <span>{c.label}</span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => {
                          setShowCfMenu((v) => !v);
                          setShowColumnsMenu(false);
                        }}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${
                          cfRules.length > 0
                            ? 'border-sky-300 bg-sky-50 text-sky-800'
                            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <Palette className="h-3.5 w-3.5" />
                        Formatting ({cfRules.length})
                      </button>

                      {showCfMenu && (
                        <div className="absolute right-0 z-40 mt-1.5 w-80 rounded-xl border border-slate-200 bg-white p-3.5 shadow-xl">
                          <div className="mb-2 flex items-center justify-between text-[11px] font-bold uppercase text-slate-600">
                            <span>Conditional Formatting Rules</span>
                            <button type="button" onClick={() => setShowCfMenu(false)}>
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          <div className="space-y-1.5">
                            {cfRules.map((r) => (
                              <div key={r.id} className="flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px]">
                                <span className="font-mono text-slate-800">
                                  {r.column} · {r.type}
                                  {r.type === 'threshold' ? ` (${r.operator} ${r.threshold})` : ''}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setCfRules((prev) => prev.filter((x) => x.id !== r.id))}
                                  className="text-slate-400 hover:text-red-600"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                            {cfRules.length === 0 && (
                              <div className="text-[11px] text-slate-400">No active formatting rules.</div>
                            )}
                          </div>

                          <div className="mt-3 space-y-2 border-t border-slate-200 pt-2.5 text-xs">
                            <div className="grid grid-cols-2 gap-1.5">
                              <select
                                value={newCfCol}
                                onChange={(e) => setNewCfCol(e.target.value as ConditionalFormatRule['column'])}
                                className="rounded border border-slate-300 px-2 py-1 text-xs"
                              >
                                <option value="amount">amount</option>
                                <option value="risk_score">risk_score</option>
                                <option value="unit_price">unit_price</option>
                                <option value="quantity">quantity</option>
                              </select>
                              <select
                                value={newCfType}
                                onChange={(e) => setNewCfType(e.target.value as ConditionalFormatType)}
                                className="rounded border border-slate-300 px-2 py-1 text-xs"
                              >
                                <option value="threshold">Threshold</option>
                                <option value="color_scale">Color Scale</option>
                                <option value="data_bars">Data Bars</option>
                              </select>
                            </div>

                            {newCfType === 'threshold' && (
                              <div className="grid grid-cols-3 gap-1.5">
                                <select
                                  value={newCfOp}
                                  onChange={(e) => setNewCfOp(e.target.value as '>' | '<' | '>=' | '<=')}
                                  className="rounded border border-slate-300 px-2 py-1 font-mono text-xs"
                                >
                                  <option value=">">&gt;</option>
                                  <option value=">=">&gt;=</option>
                                  <option value="<">&lt;</option>
                                  <option value="<=">&lt;=</option>
                                </select>
                                <input
                                  type="number"
                                  value={newCfThresh}
                                  onChange={(e) => setNewCfThresh(e.target.value)}
                                  className="rounded border border-slate-300 px-2 py-1 font-mono text-xs"
                                />
                                <select
                                  value={newCfColor}
                                  onChange={(e) => setNewCfColor(e.target.value as 'red' | 'amber' | 'emerald' | 'sky')}
                                  className="rounded border border-slate-300 px-2 py-1 text-xs"
                                >
                                  <option value="red">Red</option>
                                  <option value="amber">Amber</option>
                                  <option value="emerald">Green</option>
                                  <option value="sky">Blue</option>
                                </select>
                              </div>
                            )}

                            <button
                              type="button"
                              onClick={handleAddCfRule}
                              className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                            >
                              <Plus className="h-3.5 w-3.5" /> Add Formatting Rule
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    <button
                      onClick={fetchTransactions}
                      disabled={loading}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                      Refresh
                    </button>
                  </div>
                </div>
              </div>

              {/* Excel-Grade Virtualized TanStack Table */}
              <TransactionsTable
                auditId={audit.id}
                data={rows}
                selectedId={selectedTx?.id}
                sortSpec={sortSpec}
                onSortChange={handleSortChange}
                columnFilters={columnFilters}
                onColumnFilterChange={(col, vals) => {
                  setColumnFilters((prev) => ({ ...prev, [col]: vals }));
                  setPage(1);
                }}
                dateRange={dateRange}
                onDateRangeChange={(next) => {
                  setDateRange(next);
                  setPage(1);
                }}
                columnVisibility={columnVisibility}
                columnPinning={columnPinning}
                onTogglePin={handleTogglePin}
                cfRules={cfRules}
                materiality={materiality}
                onSelectRow={setSelectedTx}
              />

              {/* Pagination for >2k rows */}
              {totalPages > 1 && (
                <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-600">
                  <span>
                    Page {page} of {totalPages}
                  </span>
                  <div className="flex gap-2">
                    <button
                      disabled={page <= 1}
                      onClick={() => setPage((p) => p - 1)}
                      className="rounded border border-slate-300 px-3 py-1 font-medium disabled:opacity-40"
                    >
                      Previous
                    </button>
                    <button
                      disabled={page >= totalPages}
                      onClick={() => setPage((p) => p + 1)}
                      className="rounded border border-slate-300 px-3 py-1 font-medium disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {subTab === 'field-stats' && (
            <FieldStatisticsTable
              data={integrity?.field_statistics || []}
              datasetType={selectedIntegrityDataset?.dataset_type || 'transactions'}
              loading={integrityLoading}
              onFilterAnomaly={handleFilterAnomaly}
            />
          )}

          {subTab === 'pivot' && selectedIntegrityDataset && (
            <PivotTablePanel key={selectedIntegrityDataset.id} dataset={selectedIntegrityDataset} />
          )}

          {subTab === 'power-query' && selectedIntegrityDataset && (
            <PowerQueryPanel
              key={selectedIntegrityDataset.id}
              dataset={selectedIntegrityDataset}
              onDatasetTransformed={async () => {
                await fetchIntegrity();
                if (onAuditUpdated) {
                  const fresh = await api.getAudit(audit.id);
                  onAuditUpdated(fresh);
                }
              }}
            />
          )}

          {subTab === 'ask-ledger' && audit.datasets.length > 0 && (
            <AskLedgerPanel
              auditId={audit.id}
              datasets={audit.datasets}
              selectedDatasetId={integrityDsId}
              onSelectDataset={(id) => setIntegrityDsId(id)}
            />
          )}

          {subTab === 'ml-radar' && audit.datasets.length > 0 && (
            <MlAnomalyRadarPanel
              auditId={audit.id}
              datasets={audit.datasets}
              selectedDatasetId={integrityDsId}
              onSelectDataset={(id) => setIntegrityDsId(id)}
            />
          )}

          {subTab === 'vendor-network' && audit.datasets.length > 0 && (
            <VendorNetworkPanel
              auditId={audit.id}
              datasets={audit.datasets}
              locked={isLocked}
              onDatasetsChanged={async () => {
                if (onAuditUpdated) {
                  const fresh = await api.getAudit(audit.id);
                  onAuditUpdated(fresh);
                }
              }}
            />
          )}

          {subTab === 'yoy-compare' && audit.datasets.length > 0 && (
            <YoyComparePanel auditId={audit.id} datasets={audit.datasets} />
          )}
        </div>

        {/* Collapsible Right-Hand Control Totals Panel */}
        {audit.datasets.length > 0 && (
          <ControlTotalsPanel
            datasets={audit.datasets}
            selectedDatasetId={integrityDsId}
            onSelectDataset={(id) => {
              setIntegrityDsId(id);
            }}
            integrity={integrity}
            loading={integrityLoading}
            error={integrityError}
            collapsed={panelCollapsed}
            onToggleCollapse={() => setPanelCollapsed((c) => !c)}
            onOpenFieldStats={() => setSubTab('field-stats')}
          />
        )}
      </div>

      {/* Slide-out Investigation Drawer */}
      <InvestigationDrawer
        auditId={audit.id}
        transaction={selectedTx}
        sourceDataset={txDataset}
        locked={isLocked}
        onClose={() => setSelectedTx(null)}
        onUpdated={handleUpdated}
      />

      {/* Direct Extraction & Statistical Sampling Modals */}
      <FilterBuilderModal
        dataset={showExtractModal ? selectedIntegrityDataset || null : null}
        onClose={() => setShowExtractModal(false)}
        onExtracted={async () => {
          if (onAuditUpdated) {
            const fresh = await api.getAudit(audit.id);
            onAuditUpdated(fresh);
          }
        }}
      />
      <SamplingModal
        auditId={audit.id}
        dataset={showSampleModal ? selectedIntegrityDataset || null : null}
        onClose={() => setShowSampleModal(false)}
      />
      <CrossSheetJoinModal
        auditId={audit.id}
        datasets={audit.datasets}
        open={showJoinModal}
        onClose={() => setShowJoinModal(false)}
        onJoined={async (derived) => {
          setIntegrityDsId(derived.id);
          if (onAuditUpdated) {
            const fresh = await api.getAudit(audit.id);
            onAuditUpdated(fresh);
          }
        }}
      />
      <CaatConfigDrawer
        audit={audit}
        open={showConfigDrawer}
        onClose={() => setShowConfigDrawer(false)}
        onAuditUpdated={async (fresh) => {
          if (onAuditUpdated) {
            onAuditUpdated(fresh);
          }
          await fetchTransactions();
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
