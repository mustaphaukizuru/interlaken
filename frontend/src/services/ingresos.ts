/**
 * ingresos.ts: «Ingresos de cafetería», money that came in by channel and day
 * (owner 2026-11-27, Caja Part 2; backend `apps/cafeteria/ingresos.py`).
 * Owner 2026-12-01: «Recepción · transferencia» is its own channel, and «Caja»
 * staff get a desk-only version (`deskReport`: what they received).
 */
import { api } from '@/services/api';

const BASE = '/cafeteria/admin/ingresos';

export type IngresosChannel = 'portal' | 'desk_cash' | 'desk_card' | 'desk_link' | 'desk_transfer' | 'pos';

export interface IngresosRow extends Partial<Record<IngresosChannel, string>> {
  day: string;
  total: string;
  count: number;
  pending_load: string;
  to_verify: string;
}

export interface IngresosReport {
  start: string;
  end: string;
  /** The channels this report has, in order (the desk-only one: «Recepción» only). */
  channels: { key: IngresosChannel; label: string }[];
  rows: IngresosRow[];
  totals: Omit<IngresosRow, 'day'>;
  /** Desk-only report: whose money it is. */
  user?: { id: number; name: string };
}

/** `{ month: 'YYYY-MM' }` or `{ from, to }` (YYYY-MM-DD). */
export type IngresosParams = { month: string } | { from: string; to: string };

export const ingresosApi = {
  report: (params: IngresosParams) => api.get<IngresosReport>(`${BASE}/`, { params }),
  export: (params: IngresosParams & { fmt: string }) =>
    api.get<Blob>(`${BASE}/export/`, { params, responseType: 'blob' }),
  /** «Caja»: one person's front-desk money by range (own; admins `user`). */
  deskReport: (params: { from: string; to: string; user?: number }) =>
    api.get<IngresosReport>('/cafeteria/admin/caja/ingresos/', { params }),
};
