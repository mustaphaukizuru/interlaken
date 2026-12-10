import { keepPreviousData } from '@tanstack/react-query';
import { paymentsApi, type AdminPaymentsSummary, type PaymentsHealth } from '@/services/api';
import type { PaymentAttemptsReport } from '@/types/paymentAttempts';
import type { Payment } from '@/types';
import { createListHook, useAdminSummary, useExport } from './dataOpsHooks';

export const PAYMENTS_ENTITY = 'payments';

export interface PaymentsListParams {
  page?: number;
  q?: string;
  status?: string;
  gateway?: string;
  type?: string;
  student?: string;
  from?: string;
  to?: string;
  ordering?: string;
}

/** Ordering keys whitelisted by `/payments/admin/`. */
export const PAYMENTS_ORDERING_KEYS = ['date', 'amount', 'status', 'gateway', 'student'] as const;

export const usePaymentsList = createListHook<Payment, PaymentsListParams>(PAYMENTS_ENTITY, paymentsApi.adminList);

export const usePaymentsSummary = (days = 30) =>
  useAdminSummary<AdminPaymentsSummary, number>(PAYMENTS_ENTITY, paymentsApi.adminSummary, days);

/**
 * «Salud de pagos» (`GET /payments/admin/health/`). Same entity as the ledger,
 * so whatever refreshes the payments refreshes it; a console left open reads
 * it again every 5 minutes.
 */
export const usePaymentsHealth = () =>
  useAdminSummary<PaymentsHealth, 'health'>(PAYMENTS_ENTITY, () => paymentsApi.adminHealth(), 'health', {
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });

/**
 * How card attempts ended in the last `days` days. While another period loads
 * the last one stays (the charts dim, they do not blank).
 */
export const usePaymentAttempts = (days: number) =>
  useAdminSummary<PaymentAttemptsReport, { report: 'attempts'; days: number }>(
    PAYMENTS_ENTITY,
    (params) => paymentsApi.adminAttempts(params.days),
    { report: 'attempts', days },
    { placeholderData: keepPreviousData },
  );

/** `GET /payments/admin/export/` honouring q, status, gateway, student, dates, ordering and `ids`. */
export const usePaymentsExport = () => useExport(PAYMENTS_ENTITY, paymentsApi.adminExport);
