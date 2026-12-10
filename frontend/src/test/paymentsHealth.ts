import type { PaymentsHealth, PaymentsHealthWindow } from '@/services/api';

/** A period of «Salud de pagos» for tests: zeros unless overridden. */
export function healthWindow(overrides: Partial<PaymentsHealthWindow> = {}): PaymentsHealthWindow {
  return {
    attempts: 0, approved: 0, failed: 0, abandoned: 0, open: 0, approved_amount: '0.00', approval_rate: null,
    reasons: [], auto_retries: 0, auto_retries_approved: 0,
    ...overrides,
  };
}

/** `GET /payments/admin/health/` on a healthy day, as the server answers it. */
export function paymentsHealth(overrides: Partial<PaymentsHealth> = {}): PaymentsHealth {
  return {
    generated_at: '2026-12-10T16:00:00+00:00',
    live: true,
    configured: true,
    windows: {
      day: healthWindow({
        attempts: 12, approved: 9, failed: 1, abandoned: 2, approved_amount: '2150.00', approval_rate: 90,
        reasons: [
          { reason: 'cancelled', label: 'Cancelado por el usuario', count: 2, group: 'abandoned' },
          { reason: 'declined', label: 'Rechazado por el banco', count: 1, group: 'failed' },
        ],
      }),
      week: healthWindow({
        attempts: 81, approved: 64, failed: 7, abandoned: 10, approved_amount: '15320.00', approval_rate: 88,
        auto_retries: 3, auto_retries_approved: 2,
        reasons: [
          { reason: 'cancelled', label: 'Cancelado por el usuario', count: 6, group: 'abandoned' },
          { reason: 'declined', label: 'Rechazado por el banco', count: 5, group: 'failed' },
          { reason: 'expired', label: 'Expirado', count: 4, group: 'abandoned' },
          { reason: 'bank_unavailable', label: 'Banorte no pudo procesar el pago en ese momento', count: 2, group: 'failed' },
        ],
      }),
    },
    last_approved_at: '2026-12-10T15:42:00+00:00',
    open_over_hour: { count: 0, oldest_at: null },
    certificate: { state: 'ok', days_left: 61, expires_at: '2027-02-09T18:00:00+00:00' },
    probe: { state: 'ok', at: '2026-12-10T12:25:00+00:00', stale: false, failed: [], network_only: false },
    config_check: { state: 'ok', at: '2026-12-10T12:15:00+00:00', stale: false, problems: [] },
    verdict: { level: 'ok', title: 'Los pagos con tarjeta funcionan con normalidad', issues: [] },
    ...overrides,
  };
}
