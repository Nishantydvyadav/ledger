import type {
  Audit,
  AuditAccessEntry,
  AuditConfig,
  AuditLogEntry,
  AuditRunEntry,
  AuditSimulateRequest,
  AuditSimulateResponse,
  AskLedgerResponse,
  AuthTokenResponse,
  ClientManagedAccount,
  ClientResetPasswordResponse,
  ClientSharedInquiry,
  Dataset,
  DatasetIntegrityResponse,
  DatasetType,
  DistinctValueItem,
  HistoryGraphResponse,
  InvestigationStatus,
  JoinKeyPair,
  JoinResponse,
  ManagementLetter,
  ManagementLetterFindingSection,
  MaterialityBenchmark,
  MaterialityConfig,
  MlAnomaliesResponse,
  NotificationItem,
  NotificationListResponse,
  PbcCategory,
  PbcRequestItem,
  PivotResponse,
  PivotValueSpec,
  SampleResult,
  SeedDemosResponse,
  SignOffStage,
  TransactionFinding,
  TransactionListResponse,
  TransformPreviewResponse,
  TransformStep,
  TwoFaSetupResponse,
  TwoFaStatusResponse,
  UserProfile,
  UserRole,
  VendorNetworkResponse,
  YoyCompareResponse,
} from '../types/audit';

const rawApiUrl = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
const API_BASE = rawApiUrl
  ? rawApiUrl.endsWith('/api/v1')
    ? rawApiUrl
    : `${rawApiUrl}/api/v1`
  : '/api/v1';
const TOKEN_KEY = 'ledgerpulse_access_token';

let unauthorizedHandler: (() => void) | null = null;
let forbiddenHandler: ((message: string) => void) | null = null;

export function getStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // ignore storage quota errors
  }
}

export function clearStoredToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function registerUnauthorizedHandler(cb: () => void): void {
  unauthorizedHandler = cb;
}

export function registerForbiddenHandler(cb: (message: string) => void): void {
  forbiddenHandler = cb;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getStoredToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/auth/register')) {
      clearStoredToken();
      if (unauthorizedHandler) {
        unauthorizedHandler();
      }
    }
    let detail = `HTTP ${res.status}`;
    const rawText = await res.text();
    if (rawText) {
      try {
        const err = JSON.parse(rawText);
        if (typeof err?.detail === 'string' && err.detail.trim()) {
          detail = err.detail;
        } else if (Array.isArray(err?.detail) && err.detail.length > 0) {
          detail = err.detail
            .map((item: { msg?: string; loc?: unknown[] }) => {
              const field = Array.isArray(item?.loc) ? item.loc[item.loc.length - 1] : undefined;
              return field ? `${String(field)}: ${item?.msg || 'Invalid value'}` : (item?.msg || JSON.stringify(item));
            })
            .join('; ');
        } else if (typeof err?.message === 'string' && err.message.trim()) {
          detail = err.message;
        }
      } catch {
        detail = rawText.slice(0, 220);
      }
    } else if (res.status >= 500) {
      detail = `Backend server returned HTTP ${res.status} (or is not running on port 8000).`;
    }
    if (res.status === 403 && !path.startsWith('/auth/login') && !path.startsWith('/auth/register')) {
      if (forbiddenHandler) {
        forbiddenHandler(detail);
      }
    }
    throw new Error(detail);
  }
  return res.json() as Promise<T>;
}

export const api = {
  // Authentication & RBAC
  register: (payload: {
    email: string;
    full_name: string;
    password: string;
    role: UserRole;
    organization_name: string;
  }) =>
    request<AuthTokenResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  login: (payload: { email: string; password: string; portal_role: UserRole; totp_code?: string }) =>
    request<AuthTokenResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  setup2fa: () => request<TwoFaSetupResponse>('/auth/2fa/setup', { method: 'POST' }),

  verifyEnable2fa: (totpCode: string) =>
    request<TwoFaStatusResponse>('/auth/2fa/verify-enable', {
      method: 'POST',
      body: JSON.stringify({ totp_code: totpCode }),
    }),

  disable2fa: (payload: { password?: string; totp_code?: string }) =>
    request<TwoFaStatusResponse>('/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  me: () => request<UserProfile>('/auth/me'),

  logout: () => request<{ logged_out: boolean }>('/auth/logout', { method: 'POST' }),

  forgotPassword: (email: string, portalRole: UserRole) =>
    request<{ message: string; dev_reset_url?: string | null }>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email, portal_role: portalRole }),
    }),

  resetPassword: (token: string, newPassword: string, portalRole: UserRole) =>
    request<{ message: string; portal_role: UserRole }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, new_password: newPassword, portal_role: portalRole }),
    }),

  listUsers: (role?: UserRole) =>
    request<UserProfile[]>(`/auth/users${role ? `?role=${role}` : ''}`),

  listAuditAccess: (auditId: string) =>
    request<AuditAccessEntry[]>(`/audits/${auditId}/access`),

  grantAuditAccess: (
    auditId: string,
    payload: { user_id?: string; email?: string; access_level?: 'OWNER' | 'CONTRIBUTOR' | 'VIEWER' },
  ) =>
    request<AuditAccessEntry>(`/audits/${auditId}/access`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  revokeAuditAccess: (auditId: string, userId: string) =>
    request<{ revoked: boolean; user_id: string }>(`/audits/${auditId}/access/${userId}`, {
      method: 'DELETE',
    }),

  listClients: () => request<ClientManagedAccount[]>('/clients'),

  createClient: (payload: {
    full_name: string;
    organization_name: string;
    email: string;
    password?: string;
    audit_ids: string[];
  }) =>
    request<ClientManagedAccount>('/clients', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  assignClientAudits: (
    clientId: string,
    auditIds: string[],
    mode: 'set' | 'add' | 'revoke' = 'set',
  ) =>
    request<ClientManagedAccount>(`/clients/${clientId}/assign-audits`, {
      method: 'POST',
      body: JSON.stringify({ audit_ids: auditIds, mode }),
    }),

  resetClientPassword: (clientId: string, newPassword?: string) =>
    request<ClientResetPasswordResponse>(`/clients/${clientId}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ new_password: newPassword || null }),
    }),

  updateClientStatus: (clientId: string, isActive: boolean) =>
    request<ClientManagedAccount>(`/clients/${clientId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ is_active: isActive }),
    }),

  listSharedInquiries: (auditId: string) =>
    request<ClientSharedInquiry[]>(`/audits/${auditId}/inquiries`),

  shareReportsWithClient: (auditId: string, sharedWithClient: boolean) =>
    request<Audit>(`/audits/${auditId}/share-reports`, {
      method: 'PATCH',
      body: JSON.stringify({ shared_with_client: sharedWithClient }),
    }),

  addClientInquiryResponse: (
    auditId: string,
    txFindingId: string,
    message: string,
    isInternal = false,
  ) =>
    request<ClientSharedInquiry>(`/audits/${auditId}/transactions/${txFindingId}/client-response`, {
      method: 'POST',
      body: JSON.stringify({ message, is_internal: isInternal }),
    }),
  listAudits: () => request<Audit[]>('/audits'),

  createAudit: (payload: { name: string; client_name: string; financial_year: string; config?: AuditConfig }) =>
    request<Audit>('/audits', { method: 'POST', body: JSON.stringify(payload) }),

  getAudit: (auditId: string) => request<Audit>(`/audits/${auditId}`),

  updateConfig: (auditId: string, config: AuditConfig) =>
    request<Audit>(`/audits/${auditId}/config`, { method: 'PATCH', body: JSON.stringify(config) }),

  deleteAudit: (auditId: string) =>
    request<{ deleted: boolean; id: string }>(`/audits/${auditId}`, { method: 'DELETE' }),

  createDemoAudit: () => request<Audit>('/audits/demo', { method: 'POST' }),

  seedDemoAudits: (count = 4) =>
    request<SeedDemosResponse>('/audits/seed-demos', {
      method: 'POST',
      body: JSON.stringify({ count }),
    }),

  uploadDataset: (auditId: string, file: File, datasetType: DatasetType, replaceDatasetId?: string) => {
    const form = new FormData();
    form.append('file', file);
    form.append('dataset_type', datasetType);
    if (replaceDatasetId) {
      form.append('replace_dataset_id', replaceDatasetId);
    }
    return request<Dataset>(`/audits/${auditId}/datasets/upload`, { method: 'POST', body: form });
  },

  deleteDataset: (auditId: string, datasetId: string) =>
    request<{ deleted: boolean; id: string }>(`/audits/${auditId}/datasets/${datasetId}`, {
      method: 'DELETE',
    }),

  clearWorkspaceHistory: (auditId: string) =>
    request<Audit>(`/audits/${auditId}/clear-history`, { method: 'POST' }),

  previewDataset: (
    auditId: string,
    datasetId: string,
    params: { search?: string; page?: number; page_size?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.page) qs.set('page', String(params.page));
    if (params.page_size) qs.set('page_size', String(params.page_size));
    return request<{
      dataset: {
        id: string;
        filename: string;
        dataset_type: DatasetType;
        row_count: number;
        encoding: string;
        sha256_hash: string;
        uploaded_at: string;
        columns: string[];
      };
      rows: Record<string, unknown>[];
      total_matching: number;
      page: number;
      page_size: number;
    }>(`/audits/${auditId}/datasets/${datasetId}/preview?${qs.toString()}`);
  },

  downloadDatasetUrl: (auditId: string, datasetId: string) =>
    `${API_BASE}/audits/${auditId}/datasets/${datasetId}/download`,

  getDatasetIntegrity: (auditId: string, datasetId: string) =>
    request<DatasetIntegrityResponse>(`/audits/${auditId}/datasets/${datasetId}/integrity`),

  confirmMapping: (auditId: string, datasetId: string, mapping: Record<string, string | null>) =>
    request<Dataset>(`/audits/${auditId}/datasets/${datasetId}/confirm-mapping`, {
      method: 'POST',
      body: JSON.stringify({ mapping }),
    }),

  runAnalysis: (auditId: string) =>
    request<{ audit_id: string; status: string; summary: Audit['summary_json'] }>(`/audits/${auditId}/analyze`, {
      method: 'POST',
    }),

  simulateAudit: (auditId: string, payload: AuditSimulateRequest) =>
    request<AuditSimulateResponse>(`/audits/${auditId}/simulate`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listTransactions: (
    auditId: string,
    params: {
      severity?: string;
      rule?: string;
      status?: string;
      exceptions_only?: boolean;
      search?: string;
      dataset_id?: string;
      field_name?: string;
      anomaly_type?: 'negative' | 'zero' | 'blank';
      column_filters?: string;
      date_from?: string;
      date_to?: string;
      sort_spec?: string;
      sort_by?: string;
      sort_dir?: 'asc' | 'desc';
      page?: number;
      page_size?: number;
    } = {},
  ) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== '' && v !== null) {
        qs.set(k, String(v));
      }
    });
    return request<TransactionListResponse>(`/audits/${auditId}/transactions?${qs.toString()}`);
  },

  updateTransaction: (
    auditId: string,
    txFindingId: string,
    payload: { investigation_status?: InvestigationStatus; auditor_notes?: string; actor?: string },
  ) =>
    request<TransactionFinding>(`/audits/${auditId}/transactions/${txFindingId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  draftMemo: (auditId: string, txFindingId: string) =>
    request<{ transaction_id: string; memo: string; model: string; evidence_payload: Record<string, unknown> }>(
      `/audits/${auditId}/transactions/${txFindingId}/memo`,
      { method: 'POST' },
    ),

  listLogs: (auditId: string) => request<AuditLogEntry[]>(`/audits/${auditId}/logs`),

  listRuns: (auditId: string) => request<AuditRunEntry[]>(`/audits/${auditId}/runs`),

  extractDataset: (
    datasetId: string,
    payload: {
      name: string;
      criteria: { logic: 'AND' | 'OR'; children: unknown[] };
      preview_only: boolean;
    },
  ) =>
    request<{
      preview_only: boolean;
      matched_rows: number;
      total_rows: number;
      parent_dataset_id: string;
      dataset?: Dataset;
    }>(`/datasets/${datasetId}/extract`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sampleDataset: (
    datasetId: string,
    payload: {
      method: 'random' | 'stratified' | 'mus';
      sample_size: number;
      per_stratum_count?: number;
      stratification_bands?: number[];
      random_seed?: number | null;
      confidence_level: number;
      tolerable_misstatement?: number | null;
    },
  ) =>
    request<SampleResult>(`/datasets/${datasetId}/sample`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sampleCsvExportUrl: (auditId: string, runId: string) =>
    `${API_BASE}/audits/${auditId}/runs/${runId}/sample-csv`,

  getHistoryGraph: (auditId: string) => request<HistoryGraphResponse>(`/audits/${auditId}/history-graph`),

  pivotDataset: (
    datasetId: string,
    payload: {
      rows: string[];
      columns: string[];
      values: PivotValueSpec[];
      filters: { field: string; values: string[] }[];
      limit?: number;
    },
  ) =>
    request<PivotResponse>(`/datasets/${datasetId}/pivot`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getDatasetDistinctValues: (datasetId: string, field: string, limit = 150) =>
    request<DistinctValueItem[]>(
      `/datasets/${datasetId}/distinct-values?field=${encodeURIComponent(field)}&limit=${limit}`,
    ),

  getTransactionDistinctValues: (auditId: string, column: string, search?: string) => {
    const qs = new URLSearchParams({ column });
    if (search) qs.set('search', search);
    return request<DistinctValueItem[]>(`/audits/${auditId}/transactions-distinct?${qs.toString()}`);
  },

  transformDataset: (datasetId: string, steps: TransformStep[], previewOnly: boolean) =>
    request<TransformPreviewResponse>(`/datasets/${datasetId}/transform`, {
      method: 'POST',
      body: JSON.stringify({ steps, preview_only: previewOnly }),
    }),

  addFormulaColumn: (datasetId: string, columnName: string, expression: string, previewOnly: boolean) =>
    request<TransformPreviewResponse>(`/datasets/${datasetId}/formula`, {
      method: 'POST',
      body: JSON.stringify({ column_name: columnName, expression, preview_only: previewOnly }),
    }),

  joinDatasets: (
    auditId: string,
    payload: {
      left_dataset_id: string;
      right_dataset_id: string;
      join_type: 'LEFT' | 'INNER' | 'RIGHT' | 'FULL OUTER';
      join_keys: JoinKeyPair[];
      fuzzy_normalize: boolean;
      left_columns: string[];
      right_columns: string[];
      output_name: string;
      preview_only: boolean;
    },
  ) =>
    request<JoinResponse>(`/audits/${auditId}/datasets/join`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  pdfExportUrl: (auditId: string) => `${API_BASE}/audits/${auditId}/export/pdf`,
  excelExportUrl: (auditId: string) => `${API_BASE}/audits/${auditId}/export/xlsx`,

  askLedger: (auditId: string, datasetId: string, question: string) =>
    request<AskLedgerResponse>(`/audits/${auditId}/ask-ledger`, {
      method: 'POST',
      body: JSON.stringify({ dataset_id: datasetId, question }),
    }),

  draftManagementLetter: (auditId: string) =>
    request<ManagementLetter>(`/audits/${auditId}/management-letter`, {
      method: 'POST',
    }),

  listManagementLetters: (auditId: string) =>
    request<ManagementLetter[]>(`/audits/${auditId}/management-letters`),

  updateManagementLetter: (
    auditId: string,
    letterId: string,
    payload: {
      title?: string;
      executive_summary?: string;
      findings?: ManagementLetterFindingSection[];
      edited_markdown?: string;
    },
  ) =>
    request<ManagementLetter>(`/audits/${auditId}/management-letters/${letterId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  managementLetterPdfUrl: (auditId: string, letterId: string) =>
    `${API_BASE}/audits/${auditId}/management-letters/${letterId}/pdf`,

  runMlAnomalies: (auditId: string, datasetId: string, contamination = 0.02) =>
    request<MlAnomaliesResponse>(`/audits/${auditId}/ml-anomalies`, {
      method: 'POST',
      body: JSON.stringify({ dataset_id: datasetId, contamination }),
    }),

  getMlAnomalies: (auditId: string, datasetId: string) =>
    request<MlAnomaliesResponse | null>(
      `/audits/${auditId}/ml-anomalies?dataset_id=${encodeURIComponent(datasetId)}`,
    ),

  signOffAudit: (auditId: string, stage: SignOffStage, note?: string) =>
    request<Audit>(`/audits/${auditId}/sign-off`, {
      method: 'POST',
      body: JSON.stringify({ stage, note: note || null }),
    }),

  listPbcRequests: (auditId: string) => request<PbcRequestItem[]>(`/audits/${auditId}/pbc`),

  createPbcRequest: (
    auditId: string,
    payload: { title: string; category: PbcCategory; description: string; due_date?: string | null },
  ) =>
    request<PbcRequestItem>(`/audits/${auditId}/pbc`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deletePbcRequest: (auditId: string, pbcId: string) =>
    request<{ deleted: boolean; pbc_id: string }>(`/audits/${auditId}/pbc/${pbcId}`, {
      method: 'DELETE',
    }),

  reviewPbcRequest: (auditId: string, pbcId: string, status: 'VERIFIED' | 'REJECTED', auditorFeedback: string) =>
    request<PbcRequestItem>(`/audits/${auditId}/pbc/${pbcId}/review`, {
      method: 'POST',
      body: JSON.stringify({ status, auditor_feedback: auditorFeedback }),
    }),

  uploadPbcEvidence: (auditId: string, pbcId: string, file: File, clientNote = '') => {
    const form = new FormData();
    form.append('file', file);
    form.append('client_note', clientNote);
    return request<PbcRequestItem>(`/audits/${auditId}/pbc/${pbcId}/upload`, {
      method: 'POST',
      body: form,
    });
  },

  getMateriality: (auditId: string) => request<MaterialityConfig>(`/audits/${auditId}/materiality`),

  updateMateriality: (
    auditId: string,
    payload: {
      benchmark_type: MaterialityBenchmark;
      benchmark_amount: number;
      overall_pct: number;
      performance_pct: number;
      trivial_pct: number;
    },
  ) =>
    request<MaterialityConfig>(`/audits/${auditId}/materiality`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  analyzeVendorNetwork: (auditId: string, vendorDatasetId: string, employeeDatasetId?: string | null) =>
    request<VendorNetworkResponse>(`/audits/${auditId}/vendor-network`, {
      method: 'POST',
      body: JSON.stringify({
        vendor_dataset_id: vendorDatasetId,
        employee_dataset_id: employeeDatasetId || null,
      }),
    }),

  compareYoy: (
    auditId: string,
    priorDatasetId: string,
    currentDatasetId: string,
    groupBy: 'vendor_name' | 'gl_account' = 'vendor_name',
  ) =>
    request<YoyCompareResponse>(`/audits/${auditId}/yoy-compare`, {
      method: 'POST',
      body: JSON.stringify({
        prior_dataset_id: priorDatasetId,
        current_dataset_id: currentDatasetId,
        group_by: groupBy,
      }),
    }),

  listNotifications: () => request<NotificationListResponse>('/notifications'),

  markNotificationRead: (notificationId: string) =>
    request<NotificationItem>(`/notifications/${notificationId}/read`, { method: 'PATCH' }),

  markAllNotificationsRead: () =>
    request<{ marked_read: number }>('/notifications/read-all', { method: 'POST' }),

  exportBundleUrl: (auditId: string) => `${API_BASE}/audits/${auditId}/export-bundle`,

  downloadFile: async (url: string, fallbackName: string) => {
    const token = getStoredToken();
    const res = await fetch(url, {
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      let detail = `Download failed (HTTP ${res.status})`;
      try {
        const err = await res.json();
        if (typeof err?.detail === 'string' && err.detail.trim()) {
          detail = err.detail;
        }
      } catch {
        // ignore non-JSON error body
      }
      throw new Error(detail);
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const match = cd.match(/filename="?([^"]+)"?/i);
    const filename = (match?.[1] || fallbackName).trim();
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objUrl);
  },

  downloadExportBundle: async (auditId: string, fallbackName = 'LedgerPulse_WorkingPaperBundle.zip') =>
    api.downloadFile(`${API_BASE}/audits/${auditId}/export-bundle`, fallbackName),
};
