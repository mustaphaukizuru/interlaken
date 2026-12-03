import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CreditCard, CheckCircle, Clock, XCircle, Coffee, RotateCcw, Wallet, CalendarDays, FileText } from 'lucide-react';
import { format } from 'date-fns';
import { es } from 'date-fns/locale';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ListSkeleton } from '@/components/ui/ListSkeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { PageHeader } from '@/components/layout/PageHeader';
import { Pagination } from '@/components/ui/Pagination';
import { ActiveFilterChips } from '@/components/admin/ActiveFilterChips';
import { DateRangeFilter } from '@/components/ui/DateRangeFilter';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { SortChips, type SortOption } from '@/components/portal/SortChips';
import { PortalExportButtons } from '@/components/portal/PortalExportButtons';
import { HistoryToolbar } from '@/components/portal/HistoryToolbar';
import { SecurePaymentNote, TopUpLink } from '@/components/portal/TopUp';
import { ADMIN_PAGE_SIZE, toPaged } from '@/lib/pagination';
import { formatMXN } from '@/lib/format';
import { useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { paymentsApi, downloadBlob, type PaymentSummary } from '@/services/api';
import type { Payment } from '@/types';
import { PAYMENT_FAILURE, PAYMENT_STATUS_META } from '@/lib/status/payment';
import { TOPUP_STATUS } from '@/lib/status/cafeteria';
import { applyPhrase } from '@/lib/topupApply';
import { plural } from '@/lib/plural';

// Label + variant come from the shared map (`lib/status/payment`); the portal
// adds an icon and a help line per status.
const STATUS_EXTRA: Record<string, { icon: typeof Clock; help?: string }> = {
  success:    { icon: CheckCircle },
  pending:    { icon: Clock,
                help: 'El pago con tarjeta aún no se confirma. Si ya pagó, se confirma en unos minutos.' },
  processing: { icon: Clock,
                help: 'El banco está confirmando el cargo. No vuelva a pagar; consulte en unos minutos.' },
  // The real cause comes from `failure_reason` (see rowMeta); this is the fallback.
  failed:     { icon: XCircle,
                help: 'La recarga no se completó. Puede intentar de nuevo desde Cafetería.' },
  refunded:   { icon: RotateCcw,
                help: 'El colegio devolvió este pago: el cargo se reembolsó a su tarjeta y el saldo de cafetería se ajustó.' },
};
type PaymentStatusMeta = (typeof PAYMENT_STATUS_META)[string] & { icon: typeof Clock; help?: string };
const statusMeta: Record<string, PaymentStatusMeta> = Object.fromEntries(
  Object.entries(PAYMENT_STATUS_META).map(([k, m]) => [k, { ...m, ...STATUS_EXTRA[k] }]),
);

/** A row's badge and help: a failed payment says why (cancelled, expired, declined...). */
function rowMeta(p: Payment): PaymentStatusMeta {
  const base = statusMeta[p.status] ?? statusMeta.pending;
  const failure = p.status === 'failed' && p.failure_reason ? PAYMENT_FAILURE[p.failure_reason] : undefined;
  if (failure) return { ...base, label: failure.family, variant: failure.variant, help: failure.help };
  // Owner, 2026-10-20: paid → «Pagada · por aplicar» → loaded in Loyverse →
  // «Completado». A charged card whose top-up is not applied yet is not done.
  if (p.status === 'success' && p.topup?.status === 'paid') {
    return { ...base, label: TOPUP_STATUS.paid.label, variant: TOPUP_STATUS.paid.variant, icon: Clock };
  }
  return base;
}

/** Portal sort keys; a subset of `PAYMENT_ORDERING` (apps/payments/views.py). */
const PAYMENT_SORT_OPTIONS: SortOption[] = [
  { key: 'date', label: 'Fecha' },
  { key: 'amount', label: 'Monto' },
  { key: 'status', label: 'Estado' },
];

/** `2026-09-01` → `01/09/2026` (es-MX chips); passes anything else through. */
const dmy = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso.split('-').reverse().join('/') : iso);

/** Pagos is the cafetería wallet's money view: summary, filterable history, export.
 *  Top-ups are paid by card in Cafetería. The «Colegiaturas y boletas» card was
 *  removed on 2026-10-20 at the owner's request: the page is cafetería only. */
export default function PaymentsPage() {
  const [page, setPage] = useUrlPage();
  const { get, set } = useUrlFilters();
  const status = get('estado');
  const student = get('alumno');
  const from = get('desde');
  const to = get('hasta');
  const rawSort = parseSort(get('orden'));
  const sort: SortState = PAYMENT_SORT_OPTIONS.some((o) => o.key === rawSort.key) ? rawSort : { key: '', dir: 'desc' };
  const filters = {
    status: status || undefined,
    student: student || undefined,
    from: from || undefined,
    to: to || undefined,
    ordering: serializeSort(sort) ?? undefined,
  };
  const params = { page, ...filters };

  const summary = useQuery({
    queryKey: ['payments-summary'],
    queryFn: async () => (await paymentsApi.getSummary()).data,
  });
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['payments', params],
    queryFn: async () => toPaged<Payment>((await paymentsApi.getMyPayments(params)).data),
    placeholderData: keepPreviousData,
  });
  const receipt = useMutation({
    mutationFn: async (id: number) => ({ id, blob: (await paymentsApi.getReceipt(id)).data as Blob }),
    onSuccess: ({ id, blob }) => downloadBlob(blob, `comprobante_${id}.pdf`),
    onError: () => toast.error('No se pudo generar el comprobante.'),
  });
  // The download is the list on screen: same filters and orden, no page.
  const exportPayments = async (fmt: 'csv' | 'xlsx') =>
    (await paymentsApi.exportMyPayments({ fmt, ...filters })).data as Blob;

  const payments = data?.results;
  const count = data?.count ?? 0;
  const children = summary.data?.per_child ?? [];
  const chips = [
    ...(status ? [{ key: 'estado', label: `Estado: ${statusMeta[status]?.label ?? status}`, onClear: () => set({ estado: null, page: null }) }] : []),
    ...(student ? [{ key: 'alumno', label: `Alumno: ${children.find((c) => String(c.student_id) === student)?.name ?? student}`, onClear: () => set({ alumno: null, page: null }) }] : []),
    ...(from || to ? [{ key: 'fecha', label: `Fechas: ${from ? dmy(from) : '…'} a ${to ? dmy(to) : '…'}`, onClear: () => set({ desde: null, hasta: null, page: null }) }] : []),
  ];
  const clearAll = () => set({ estado: null, alumno: null, desde: null, hasta: null, page: null });
  // A family with no payment at all gets the empty state only: no filters,
  // no download, no row of zeros (D3/D4, live check 2026-12-02).
  const nothingYet = !isLoading && !isError && count === 0 && chips.length === 0 && !sort.key;
  const hasHistory = !!summary.data && (summary.data.month_count > 0 || !!summary.data.last_success || summary.data.pending_count > 0);

  return (
    <>
      <PageHeader
        title="Pagos"
        subtitle="Recargas de cafetería pagadas en línea y su historial."
      />

      {/* The action first (D3): the portal's one «Recargar», then the figures. */}
      <div className="mb-6 flex flex-col gap-3 rounded-md bg-white p-4 shadow-card sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-sm bg-green-50 text-green-dark">
            <Coffee size={24} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="font-head text-base font-bold text-ink">Recargar cafetería</p>
            <SecurePaymentNote className="mt-0.5" />
          </div>
        </div>
        <TopUpLink className="w-full sm:w-auto" />
      </div>

      {hasHistory && <SummaryTiles summary={summary.data} loading={summary.isLoading} />}

      <Card title="Historial de pagos">
        {!nothingYet && (
          <HistoryToolbar
            className="mb-3"
            primary={(
              <>
                {children.length > 1 && (
                  <select aria-label="Alumno" className="input-field min-h-[44px] w-auto" value={student} onChange={(e) => set({ alumno: e.target.value || null, page: null })}>
                    <option value="">Todos los alumnos</option>
                    {children.map((c) => <option key={c.student_id} value={c.student_id}>{c.name}</option>)}
                  </select>
                )}
                <select aria-label="Estado" className="input-field min-h-[44px] w-auto" value={status} onChange={(e) => set({ estado: e.target.value || null, page: null })}>
                  <option value="">Todos los estados</option>
                  {Object.entries(statusMeta).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
                </select>
              </>
            )}
            moreActive={!!from || !!to || !!sort.key}
            more={(
              <>
                <DateRangeFilter
                  idPrefix="pf"
                  value={{ from, to }}
                  onChange={(r) => set({ desde: r.from || null, hasta: r.to || null, page: null })}
                />
                <SortChips
                  options={PAYMENT_SORT_OPTIONS}
                  sort={sort}
                  onSort={(next) => set({ orden: serializeSort(next), page: null })}
                />
              </>
            )}
            download={count > 0 ? <PortalExportButtons what="pagos" filenamePrefix="pagos" fetch={exportPayments} /> : undefined}
          />
        )}
        <ActiveFilterChips chips={chips} onClearAll={clearAll} />

        {isError ? (
          <ErrorState onRetry={() => refetch()} />
        ) : isLoading ? (
          <ListSkeleton />
        ) : !payments?.length ? (
          <EmptyState
            icon={CreditCard}
            title={chips.length ? 'Sin pagos con esos filtros' : 'Sin pagos'}
            description={chips.length
              ? 'Ningún pago coincide con los filtros. Ajústelos o límpielos para ver más.'
              : 'Los pagos realizados aparecerán aquí.'}
            action={chips.length ? (
              <Button variant="secondary" size="sm" onClick={clearAll}>Limpiar filtros</Button>
            ) : undefined}
          />
        ) : (
          <>
            <div className="divide-y divide-cream">
              {payments.map((p) => {
                const meta = rowMeta(p);
                const Icon = meta.icon;
                return (
                  <div key={p.id} className="py-4 first:pt-0 last:pb-0">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-sm bg-cream">
                          <Icon size={16} className="text-muted" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-ink">
                            {p.student_name ? `Recarga · ${p.student_name}` : 'Recarga cafetería'}
                          </p>
                          <p className="text-xs text-subtle">
                            {format(new Date(p.created_at), "d MMM yyyy, HH:mm", { locale: es })}
                            {p.gateway_label ? ` · ${p.gateway_label}` : ''}
                            {p.bank_reference ? ` · Ref. ${p.bank_reference}` : ''}
                            {p.auth_code ? ` · Aut. ${p.auth_code}` : ''}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-shrink-0 items-center justify-between gap-3 pl-12 sm:block sm:pl-0 sm:text-right">
                        <p className="text-sm font-bold text-ink">{formatMXN(p.amount)}</p>
                        <Badge variant={meta.variant}>{meta.label}</Badge>
                      </div>
                    </div>
                    {p.status === 'success' && p.topup?.status === 'paid' && (
                      <p className="mt-2 flex items-center gap-1.5 pl-12 text-xs font-medium text-amber">
                        <Clock size={16} aria-hidden="true" />
                        Pagada, por aplicar: se sumará al saldo {applyPhrase(p.topup.apply_due_at)}
                      </p>
                    )}
                    {(p.status === 'success' || p.status === 'refunded') && (
                      <div className="mt-2 pl-12">
                        <button type="button" onClick={() => receipt.mutate(p.id)} disabled={receipt.isPending && receipt.variables === p.id}
                          className="-ml-2 inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-2 text-sm font-semibold text-purple hover:bg-purple/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:opacity-60">
                          <FileText size={16} aria-hidden="true" /> Descargar comprobante (PDF)
                        </button>
                      </div>
                    )}
                    {meta.help && (
                      <p className="mt-2 pl-12 text-xs text-muted">
                        {meta.help}
                        {p.status === 'failed' && (
                          <> <Link to="/portal/cafeteria" className="font-semibold text-purple hover:underline">Reintentar</Link></>
                        )}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <Pagination page={page} pageSize={ADMIN_PAGE_SIZE} count={count} onChange={setPage} itemLabel="pagos" />
          </>
        )}
      </Card>
    </>
  );
}

function SummaryTiles({ summary, loading }: { summary?: PaymentSummary; loading: boolean }) {
  // Words, never a bare «—» placeholder (QA 2026-11-24: «Última recarga —»).
  const none = 'Sin datos';
  const tiles = [
    { icon: Wallet, label: 'Recargado este mes', value: summary ? formatMXN(summary.month_total) : none, sub: summary ? plural(summary.month_count, 'pago', 'pagos') : '' },
    { icon: CalendarDays, label: 'Última recarga', value: summary?.last_success ? formatMXN(summary.last_success.amount) : summary ? 'Sin recargas' : none,
      sub: summary?.last_success ? format(new Date(summary.last_success.created_at), 'd MMM yyyy', { locale: es }) : '' },
    { icon: Clock, label: 'Pendientes', value: summary ? String(summary.pending_count) : none, sub: 'por confirmar' },
  ];
  return (
    <div className="mb-6 grid gap-3 sm:grid-cols-3" aria-busy={loading}>
      {tiles.map((t) => (
        <div key={t.label} className="rounded-md bg-white p-4 shadow-card">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-subtle">
            <t.icon size={16} aria-hidden="true" /> {t.label}
          </div>
          <div className="mt-1 font-head text-2xl font-extrabold text-ink">{loading ? '…' : t.value}</div>
          {t.sub && <div className="text-xs text-muted">{t.sub}</div>}
        </div>
      ))}
    </div>
  );
}

