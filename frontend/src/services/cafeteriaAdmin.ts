/**
 * cafeteriaAdmin.ts: the admin Cafetería endpoints on the Data Ops contracts
 * (Phase 6; backend `apps/cafeteria/admin_data.py`, docs/API-LISTING.md).
 *
 * Kept out of `services/api.ts` on purpose: that module is in every public
 * route's entry, and these calls are only ever made from /admin/cafeteria.
 */
import { api } from '@/services/api';
import type { LoyverseCustomer, LoyverseCustomerKind } from '@/services/api';
import { importFormData, type BulkRequest, type BulkResult, type ExportParams, type ImportApi, type ImportReport, type ListParams } from '@/services/dataOps';
import type { BalanceAdjustment, CafeteriaTransaction, ReconcileRow } from '@/types';

const BASE = '/cafeteria/admin';

/** A ledger row as the admin list returns it (student joined). */
export interface AdminTransaction extends Omit<CafeteriaTransaction, 'transaction_type'> {
  transaction_type: 'purchase' | 'topup' | 'refund' | 'adjustment';
  student_name: string;
  student_code: string;
  /** `personal` = a staff member's cafetería account («Personal» tag). */
  student_tipo?: import('@/types').PersonTipo;
  loyverse_code: string;
  type_display: string;
  /** C5: the row's effect on the balance, signed («200.00» in, «-60.00» out); null = direction unknown. */
  signed_amount?: string | null;
  /** C5: what «Devolver» would do, by the server's own rules (null = it does not apply). */
  refund_state?: RefundState | null;
}

/** `available`: the server accepts «Devolver»; `refunded`: reversed from the console already;
 *  `pos_refunded`: a purchase returned on the POS; `spent`: the wallet no longer holds that top-up. */
export type RefundState = 'available' | 'refunded' | 'pos_refunded' | 'spent';

export interface ReconcileRowV2 extends ReconcileRow {
  loyverse_code?: string;
}

/**
 * `/admin/reconcile/`: everyone matching the filters is compared on every
 * request (2026-11-25), then the page is cut. `total` = rows of the list being
 * paged (only the differences with `only=drift`; drives the pager), `count` =
 * rows on this page, `checked` = everyone compared, `drift_count` = their
 * differences. `error`: Loyverse could not be read (nothing compared).
 */
export interface ReconcilePage {
  error?: string | null;
  count: number;
  total: number;
  checked: number;
  drift_count: number;
  has_more: boolean;
  offset: number;
  limit: number;
  results: ReconcileRowV2[];
}

export interface CustomerPage {
  count: number;
  summary: Record<LoyverseCustomerKind | 'missing', number>;
  results: LoyverseCustomer[];
}

/** Bulk result of the top-ups `apply` action carries the MXN it credits. */
export interface TopUpBulkResult extends BulkResult {
  total?: string;
}

const blob = (url: string) => (params: ExportParams) => api.get<Blob>(url, { params, responseType: 'blob' });
const bulk = <R extends BulkResult = BulkResult>(url: string) => (body: BulkRequest) => api.post<R>(url, body);

export const cafeteriaAdminApi = {
  /** Paid card top-up loaded into the POS: credit the wallet once Loyverse shows it
   *  (`force` + `note` skips that check and leaves it in "Cargar en POS"). */
  applyPaidTopUp: (topupId: number, body: { force?: boolean; note?: string; confirm_pos_duplicate?: boolean } = {}) =>
    api.post<{ id: number; status: string; balance: string; detail: string }>(
      `${BASE}/topup/${topupId}/apply-paid/`, body),
  /** Office / desk top-up loaded by hand: «Aplicar» it. `confirm_pos_duplicate`
   *  says the anonymous POS recarga the server found is a different one. */
  applyOfficeTopUp: (topupId: number, body: { confirm_pos_duplicate?: boolean } = {}) =>
    api.post<{ detail: string }>(`${BASE}/topup/${topupId}/apply/`, body),
  /** «Es esta misma»: the anonymous POS recarga `transaction` IS this top-up
   *  (the ledger row is relabelled; no money moves). */
  linkTopUpToPos: (topupId: number, transaction: number) =>
    api.post<{ id: number; status: string; detail: string }>(
      `${BASE}/topup/${topupId}/link-pos/`, { transaction }),
  /** Paid card top-up refunded in MultiCobros before it was applied. */
  refundPaidTopUp: (topupId: number, body: { note: string; bank_refund_confirmed: boolean; pos_not_loaded_confirmed: boolean }) =>
    api.post<{ id: number; status: string; detail: string }>(
      `${BASE}/topup/${topupId}/refund-paid/`, body),
  // Saldos
  balances: (params: ListParams) => api.get(`${BASE}/balances/`, { params }),
  exportBalances: blob(`${BASE}/balances/export/`),
  bulkBalances: bulk(`${BASE}/balances/bulk/`),

  // Movimientos (every student) + the per-student trail
  transactions: (params: ListParams) => api.get(`${BASE}/transactions/`, { params }),
  exportTransactions: blob(`${BASE}/transactions/export/`),
  adjustments: (params: ListParams) => api.get<{ count: number; results: BalanceAdjustment[] }>(`${BASE}/adjustments/`, { params }),

  // Depósitos + POS queues
  topups: (params: ListParams) => api.get(`${BASE}/topups/`, { params }),
  exportTopups: blob(`${BASE}/topups/export/`),
  bulkTopups: bulk<TopUpBulkResult>(`${BASE}/topups/bulk/`),

  // Saldo bajo, clientes, reconciliación
  lowBalance: (params: ListParams) => api.get(`${BASE}/low-balance/`, { params }),
  exportLowBalance: blob(`${BASE}/low-balance/export/`),
  customers: (params: ListParams) => api.get<CustomerPage>(`${BASE}/customers/`, { params }),
  exportCustomers: blob(`${BASE}/customers/export/`),
  reconcile: (params: ListParams) => api.get<ReconcilePage>(`${BASE}/reconcile/`, { params }),
  exportReconcile: blob(`${BASE}/reconcile/export/`),
  bulkReconcile: bulk(`${BASE}/reconcile/bulk/`),
};

/** Options of the ajuste masivo commit ("Notificar a las familias"). Loyverse
 *  points cannot be written, so there is no "reflect in Loyverse" option. */
export interface AdjustmentImportFlags {
  notify: boolean;
}

/** The C4 endpoints of the ajuste masivo, posting the chosen flags with the file. */
export function adjustmentImportApi(flags: AdjustmentImportFlags): ImportApi {
  return {
    template: (fmt) => api.get<Blob>(`${BASE}/balances/import/template/`, { params: { fmt }, responseType: 'blob' }),
    upload: (file, opts) => {
      const body = importFormData(file, opts);
      body.append('notify', flags.notify ? '1' : '0');
      return api.post<ImportReport | Blob>(`${BASE}/balances/import/`, body, {
        responseType: opts.report ? 'blob' : 'json',
        headers: { 'Content-Type': 'multipart/form-data' },
      });
    },
  };
}
