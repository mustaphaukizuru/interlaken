import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { formatMXN } from '@/lib/format';
import { shortDate, shortDateTime } from '@/lib/tableFormat';
import { useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  ArrowLeft, ArrowDownCircle, ArrowUpCircle, RotateCcw, SlidersHorizontal,
  Plus, Minus,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { cafeteriaApi } from '@/services/api';
import type { CafeteriaStudentDetail } from '@/types';
import { DataTable } from '@/components/ui/DataTable';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { CardRefundConfirm } from '@/components/admin/CardRefundConfirm';
import { AllergyNotice } from '@/components/admin/CafeteriaAllergy';
import { isCardTopUp, isCardTopUpPart, movementSign } from '@/lib/status/cafeteria';
import { MovementAmount } from '@/components/admin/MovementAmount';
import { useAdjustmentsList, useTransactionsList, CAF_MONEY_VIEWS } from '@/hooks/queries/cafeteria';
import { invalidateEntity } from '@/hooks/queries/keys';
import { useUrlPage } from '@/hooks/useUrlFilters';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { newRequestId } from '@/lib/requestId';
import { apiErrorMessage, apiErrorStatus, fieldErrorsOrNull } from '@/lib/apiErrors';
import { RecordNotFound } from '@/components/admin/RecordNotFound';
import type { AdminTransaction } from '@/services/cafeteriaAdmin';
import type { ExportFormat } from '@/services/dataOps';

const txIcon = (type: string) => {
  if (type === 'topup')      return <ArrowUpCircle className="w-4 h-4 text-brand-500" />;
  if (type === 'refund')     return <RotateCcw className="w-4 h-4 text-brand-500" />;
  if (type === 'adjustment') return <SlidersHorizontal className="w-4 h-4 text-purple" />;
  return <ArrowDownCircle className="w-4 h-4 text-subtle" />;
};

const txLabel = (type: string) => {
  if (type === 'topup')      return 'Recarga';
  if (type === 'refund')     return 'Devolución';
  if (type === 'adjustment') return 'Ajuste';
  return 'Compra';
};

// One date format for the console (lib/tableFormat; a YYYY-MM-DD date is read
// as that local day, not UTC midnight).
const fmtDate = (d: string) => shortDateTime(d);
const fmtDay = (ymd: string) => shortDate(ymd);

/** «Saldo: $120.00 → $135.00» while a valid amount is typed; nothing otherwise. */
function AdjustPreview({ balance, delta }: { balance: string; delta: number }) {
  const before = parseFloat(balance);
  if (!Number.isFinite(delta) || delta === 0 || !Number.isFinite(before)) return null;
  const after = before + delta;
  return (
    <p className="rounded-sm bg-cream px-3 py-2 text-sm text-ink" aria-live="polite">
      Saldo: <span className="tabular-nums">{formatMXN(before)}</span> → <strong className={`tabular-nums ${after < 0 ? 'text-danger' : ''}`}>{formatMXN(after)}</strong>
    </p>
  );
}

export default function AdminCafeteriaStudent() {
  const { studentId } = useParams<{ studentId: string }>();
  const id = Number(studentId);
  const queryClient = useQueryClient();

  const [showAdjust, setShowAdjust] = useState(false);
  const [adjustSign, setAdjustSign] = useState<1 | -1>(1);
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  // Server answers shown next to their field, not as a toast (UX Phase 7).
  const [adjustErrors, setAdjustErrors] = useState<{ amount?: string; reason?: string; form?: string }>({});
  // One idempotency key per dialog opening: the same adjustment sent twice
  // (double click, retry) moves the balance once.
  const [adjustRequestId, setAdjustRequestId] = useState('');
  const openAdjust = (sign: 1 | -1) => { setAdjustSign(sign); setAdjustErrors({}); setAdjustRequestId(newRequestId()); setShowAdjust(true); };
  const once = useSingleFlight();

  const [refundTx, setRefundTx] = useState<AdminTransaction | null>(null);
  // Ledger and adjustment trail are paged server-side (they grow without bound).
  // In the URL (?mpage=, ?apage=): a refresh or a shared link keeps the place.
  const [txPage, setTxPage] = useUrlPage('mpage');
  const [adjPage, setAdjPage] = useUrlPage('apage');
  const [refundReason, setRefundReason] = useState('');
  // A card top-up is refunded to the card in MultiCobros; here only the wallet.
  const [bankDone, setBankDone] = useState(false);
  const cardRefund = !!refundTx && isCardTopUp(refundTx);

  const { data, isLoading, isError, error, refetch } = useQuery<CafeteriaStudentDetail>({
    queryKey: ['admin-cafeteria-student', id],
    queryFn: async () => (await cafeteriaApi.getStudentDetail(id, { ledger: 0 })).data,
    enabled: !!id,
  });
  const txs = useTransactionsList({ student: id, page: txPage }, { enabled: !!id });
  const adjs = useAdjustmentsList({ student: id, page: adjPage }, { enabled: !!id });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['admin-cafeteria-student', id] });
    void invalidateEntity(queryClient, CAF_MONEY_VIEWS[0], CAF_MONEY_VIEWS);
  };

  const adjustDone = () => {
    setShowAdjust(false);
    setAdjustAmount('');
    setAdjustReason('');
    setAdjustErrors({});
    invalidate();
  };
  const adjustMutation = useMutation({
    mutationFn: () =>
      cafeteriaApi.adjustBalance(id, adjustSign * parseFloat(adjustAmount), adjustReason, adjustRequestId),
    onSuccess: () => {
      toast.success('Ajuste aplicado.');
      adjustDone();
    },
    onError: (e: unknown) => {
      // The same request already landed (a retry after a lost answer): it
      // was applied once, so this is a success, not an error.
      if ((e as { response?: { data?: { code?: string } } })?.response?.data?.code === 'already_applied') {
        toast.success('El ajuste ya estaba aplicado.');
        adjustDone();
        return;
      }
      const f = fieldErrorsOrNull(e);
      setAdjustErrors(f && (f.amount || f.reason)
        ? { amount: f.amount, reason: f.reason, form: f.detail ?? f.non_field_errors }
        : { form: apiErrorMessage(e, 'No se pudo aplicar el ajuste.') });
    },
  });

  const refundMutation = useMutation({
    mutationFn: () => cafeteriaApi.refundTransaction(refundTx!.id, refundReason, cardRefund && bankDone),
    onSuccess: () => {
      toast.success(cardRefund ? 'Devolución procesada en el saldo (el cargo se devolvió en MultiCobros).' : 'Devolución procesada.');
      setRefundTx(null);
      setRefundReason('');
      setBankDone(false);
      invalidate();
    },
    onError: (e: unknown) => toast.error(apiErrorMessage(e, 'No se pudo procesar la devolución.')),
  });

  // The statement (header + full ledger) is its own document, not a list view.
  const fetchStatement = async (fmt: ExportFormat) =>
    (await cafeteriaApi.exportStudent(id, fmt === 'pdf' ? 'pdf' : 'csv')).data as Blob;

  // The page's own shape while it loads, not a full-page spinner.
  if (isLoading) return (
    <div className="space-y-6" aria-busy="true">
      <span className="sr-only" role="status">Cargando…</span>
      <div className="skeleton h-10 w-64 max-w-full rounded-sm" />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-28 rounded-md" />)}
      </div>
      <div className="skeleton h-64 rounded-md" />
    </div>
  );
  // A wrong id in the address (or a record gone): say so, with the way back (QA 2026-11-24).
  if (!id || (isError && apiErrorStatus(error) === 404)) {
    return <RecordNotFound backTo="/admin/cafeteria" backLabel="Volver a Cafetería" />;
  }
  if (isError) return <ErrorState onRetry={() => refetch()} />;
  if (!data) return <EmptyState icon={ArrowLeft} title="Alumno no encontrado" />;

  const { balance, parents, loyverse, consumption } = data;
  const isLow = parseFloat(balance.balance) <= parseFloat(balance.low_balance_threshold ?? '20');
  const refundable = (t: AdminTransaction) =>
    t.transaction_type === 'purchase' || t.transaction_type === 'topup';
  // Which way an adjustment or a refund moved the balance (the ledger stores
  // it absolute): its row in the trail below, else the step from the next
  // older movement on this page (newest first).
  const adjTrail = new Map((adjs.data?.results ?? [])
    .filter((a) => a.transaction != null).map((a) => [a.transaction as number, a.amount]));
  const txRows = txs.data?.results ?? [];
  const olderBalance = new Map(txRows.map((t, i) => [t.id, txRows[i + 1]?.balance_after ?? null]));

  return (
    <div className="space-y-6">
      <div>
        <Link to="/admin/cafeteria" className="inline-flex items-center gap-1.5 text-sm text-muted hover:text-ink">
          <ArrowLeft className="w-4 h-4" /> Volver a cafetería
        </Link>
      </div>

      {/* Header: student + balance + actions */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-head text-fluid-xl font-bold leading-tight tracking-[-0.3px] text-ink">{balance.student.user.full_name}</h1>
          <p className="text-muted text-sm mt-0.5">
            Matrícula {balance.student.student_id} · {balance.student.grade} {balance.student.group}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ExportMenu
            label="Estado de cuenta"
            formats={['csv', 'pdf']}
            filenamePrefix={`estado_cafeteria_${balance.student.student_id}`}
            fetch={(fmt) => fetchStatement(fmt)}
          />
          <Button size="sm" onClick={() => openAdjust(1)}>
            <SlidersHorizontal className="w-3.5 h-3.5" /> Ajustar saldo
          </Button>
        </div>
      </div>

      {/* Allergies, only under the school's switch (Ajustes) and the family's authorisation. */}
      <AllergyNotice student={balance.student} />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wide text-subtle">Saldo actual</p>
          <p className="mt-1 text-2xl font-bold text-ink">{formatMXN(balance.balance)}</p>
          <Badge variant={isLow ? 'warning' : 'success'} className="mt-2">
            {isLow ? 'Saldo bajo' : 'Normal'}
          </Badge>
        </Card>
        {/* Every purchase in the ledger: the family card shows the same figure.
            Not Loyverse's total_spent, which only counts cash/card. */}
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wide text-subtle">Consumo registrado</p>
          <p className="mt-1 text-2xl font-bold text-ink">{formatMXN(consumption.total)}</p>
          <p className="mt-1 text-xs text-subtle">
            {consumption.since ? `Compras desde el ${fmtDay(consumption.since)}` : 'Sin compras registradas'}
          </p>
        </Card>
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wide text-subtle">Última sincronización</p>
          <p className="mt-1 text-sm text-muted">
            {balance.last_synced ? fmtDate(balance.last_synced) : '—'}
          </p>
        </Card>
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wide text-subtle">Padres/Tutores</p>
          {parents.length ? (
            <ul className="mt-1 space-y-0.5 text-sm text-muted">
              {parents.map((p) => (
                <li key={p.id} className="truncate" title={p.email}>{p.full_name}</li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-subtle">Sin tutores vinculados</p>
          )}
        </Card>
      </div>

      {/* Paid card top-ups not in the balance yet (scheduled POS load). */}
      {!!balance.pending_topups?.length && (
        <div role="note" className="flex flex-col gap-2 rounded-md bg-warning-bg px-4 py-3 text-sm text-ink sm:flex-row sm:items-center sm:justify-between">
          <p>
            <strong>Recargas pagadas por aplicar:</strong>{' '}
            {balance.pending_topups.map((t) => `${formatMXN(t.amount)} (folio ${t.folio ?? '—'})`).join(', ')}.
            {' '}Aún no están en el saldo. En «Por aplicar» se ve qué falta: verificarlas en MultiCobros (la app las carga sola en Loyverse) o, si dice «Cargar a mano», cargarlas en el POS.
          </p>
          <Link to="/admin/cafeteria?tab=pos" className="shrink-0 text-sm font-semibold text-purple hover:underline">
            Ir a «Por aplicar» →
          </Link>
        </div>
      )}

      {/* Loyverse customer snapshot: visits, points, cash/card paid at the register */}
      {loyverse && (
        <Card>
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="font-semibold text-ink">Información de Loyverse</h2>
            <span className="text-[11px] text-subtle">
              Sincronizado {fmtDate(loyverse.synced_at)}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
            {[
              { label: 'Visitas', value: loyverse.total_visits.toLocaleString('es-MX') },
              // Loyverse's total_spent: wallet purchases are points and never count here.
              { label: 'Efectivo/tarjeta en caja', value: formatMXN(loyverse.total_spent) },
              { label: 'Puntos', value: parseFloat(loyverse.total_points).toFixed(2) },
              { label: 'Grado (Loyverse)', value: loyverse.address_code || '—' },
              { label: 'Primera visita', value: loyverse.first_visit ? fmtDate(loyverse.first_visit) : '—' },
              { label: 'Última visita', value: loyverse.last_visit ? fmtDate(loyverse.last_visit) : '—' },
              { label: 'Teléfono', value: loyverse.phone_number || '—' },
              { label: 'Alta en Loyverse', value: loyverse.loyverse_created_at ? fmtDate(loyverse.loyverse_created_at) : '—' },
            ].map((f) => (
              <div key={f.label}>
                <p className="text-xs font-semibold uppercase tracking-wide text-subtle">{f.label}</p>
                <p className="mt-0.5 text-sm font-medium text-ink">{f.value}</p>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Transactions */}
      <Card>
        <h2 className="font-semibold text-ink mb-3">Movimientos</h2>
        {(
          <DataTable<AdminTransaction>
            rows={txs.data?.results}
            rowKey={(t) => t.id}
            page={txPage}
            count={txs.data?.count ?? 0}
            onPage={setTxPage}
            itemLabel="movimientos"
            isLoading={txs.isLoading}
            isError={txs.isError}
            onRetry={() => txs.refetch()}
            caption="Movimientos del alumno"
            empty={{ icon: ArrowDownCircle, title: 'Sin movimientos' }}
            columns={[
              { header: 'Fecha', className: 'whitespace-nowrap text-muted', cell: (t) => fmtDate(t.date) },
              { header: 'Tipo', cell: (t) => <span className="inline-flex items-center gap-1.5">{txIcon(t.transaction_type)} {txLabel(t.transaction_type)}</span> },
              { header: 'Descripción', className: 'text-muted', cell: (t) => <span className="block min-w-0 max-w-xs truncate" title={t.description}>{t.description || '—'}</span> },
              { header: 'Monto', align: 'right', className: 'font-medium text-ink', cell: (t) => (
                <MovementAmount type={t.transaction_type} amount={t.amount}
                  sign={movementSign(t, { trail: adjTrail, olderBalance: olderBalance.get(t.id) })} />
              ) },
              { header: 'Saldo', align: 'right', className: 'text-muted', cell: (t) => (t.applied === false ? (t.transaction_type === 'refund'
                ? <span className="text-xs" title="Devolución del POS que el saldo ya tenía: saldo inicial, devolución hecha en la consola o recarga detectada en Loyverse antes de este recibo">ya en el saldo</span>
                : <span className="text-xs" title="Compra anterior al alta: ya estaba incluida en el saldo inicial">incl. saldo inicial</span>) : t.balance_after !== null ? formatMXN(t.balance_after) : '—') },
              {
                header: 'Acción', align: 'right',
                cell: (t) => refundable(t) && (
                  <Button size="sm" variant="ghost" onClick={() => { setRefundTx(t); setRefundReason(''); setBankDone(false); }}>
                    <RotateCcw className="w-3.5 h-3.5" /> Devolver
                  </Button>
                ),
              },
            ]}
          />
        )}
      </Card>

      {/* Audit trail */}
      <Card>
        <h2 className="font-semibold text-ink mb-3">Historial de ajustes y devoluciones</h2>
        {(
          <DataTable
            rows={adjs.data?.results}
            rowKey={(a) => a.id}
            page={adjPage}
            count={adjs.data?.count ?? 0}
            onPage={setAdjPage}
            itemLabel="ajustes"
            isLoading={adjs.isLoading}
            isError={adjs.isError}
            onRetry={() => adjs.refetch()}
            caption="Historial de ajustes y devoluciones"
            empty={{ icon: SlidersHorizontal, title: 'Sin ajustes registrados' }}
            columns={[
              { header: 'Fecha', className: 'whitespace-nowrap text-muted', cell: (a) => fmtDate(a.created_at) },
              { header: 'Tipo', cell: (a) => <Badge variant={a.kind === 'refund' ? 'info' : 'neutral'}>{a.kind_display}</Badge> },
              {
                header: 'Monto', align: 'right',
                cell: (a) => (
                  <span className={`font-medium ${parseFloat(a.amount) < 0 ? 'text-coral-600' : 'text-green-700'}`}>
                    {parseFloat(a.amount) < 0 ? '−' : '+'}{formatMXN(Math.abs(parseFloat(a.amount)))}
                  </span>
                ),
              },
              { header: 'Motivo', className: 'text-muted', cell: (a) => <span className="block min-w-0 max-w-xs truncate" title={a.reason}>{a.reason}</span> },
              { header: 'Admin', className: 'text-muted', cell: (a) => a.admin_name || '—' },
              { header: 'Saldo', align: 'right', className: 'text-muted', cell: (a) => (a.balance_after !== null ? formatMXN(a.balance_after) : '—') },
            ]}
          />
        )}
      </Card>

      {/* Adjust modal */}
      <Modal open={showAdjust} onClose={() => setShowAdjust(false)} title="Ajuste manual de saldo">
        <form
          onSubmit={(e) => { e.preventDefault(); once(() => adjustMutation.mutateAsync()); }}
          className="space-y-4"
        >
          <div className="flex gap-2">
            <Button
              type="button"
              variant={adjustSign === 1 ? 'primary' : 'secondary'}
              size="sm"
              className="flex-1"
              onClick={() => setAdjustSign(1)}
              aria-pressed={adjustSign === 1}
            >
              <Plus className="w-3.5 h-3.5" /> Abonar
            </Button>
            <Button
              type="button"
              variant={adjustSign === -1 ? 'danger' : 'secondary'}
              size="sm"
              className="flex-1"
              onClick={() => setAdjustSign(-1)}
              aria-pressed={adjustSign === -1}
            >
              <Minus className="w-3.5 h-3.5" /> Descontar
            </Button>
          </div>
          <Input
            label="Monto (MXN)"
            type="number"
            min="0.01"
            step="0.01"
            required
            value={adjustAmount}
            onChange={(e) => { setAdjustAmount(e.target.value); setAdjustErrors((x) => ({ ...x, amount: undefined, form: undefined })); }}
            error={adjustErrors.amount}
          />
          <Input
            label="Motivo"
            required
            maxLength={500}
            value={adjustReason}
            onChange={(e) => { setAdjustReason(e.target.value); setAdjustErrors((x) => ({ ...x, reason: undefined, form: undefined })); }}
            placeholder="Ej. Reembolso de cortesía, corrección…"
            error={adjustErrors.reason}
          />
          {/* Read-only preview of the result (display only: the server computes the real one). */}
          <AdjustPreview balance={balance.balance} delta={adjustSign * parseFloat(adjustAmount)} />
          {adjustErrors.form && (
            <p role="alert" className="rounded-sm bg-danger-bg px-3 py-2 text-sm text-danger">{adjustErrors.form}</p>
          )}
          <p className="text-xs text-muted">
            Este movimiento queda registrado en la auditoría y se notifica a los tutores. La app no
            cambia los puntos en Loyverse: haga el mismo ajuste en el POS para que el alumno pueda usarlo.
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => setShowAdjust(false)}>
              Cancelar
            </Button>
            <Button
              type="submit"
              size="sm"
              variant={adjustSign === -1 ? 'danger' : 'primary'}
              loading={adjustMutation.isPending}
              disabled={!adjustAmount || !adjustReason}
            >
              {adjustSign === 1 ? 'Abonar' : 'Descontar'} ${adjustAmount || '0.00'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Refund — irreversible money movement: type-to-confirm */}
      <ConfirmDialog
        open={!!refundTx}
        title="Confirmar devolución"
        confirmLabel="Procesar devolución"
        requireText="DEVOLVER"
        confirmDisabled={cardRefund && !bankDone}
        loading={refundMutation.isPending}
        onClose={() => setRefundTx(null)}
        onConfirm={() => refundMutation.mutate()}
        message={
          refundTx && (
            <>
              Se revertirá la {txLabel(refundTx.transaction_type).toLowerCase()} de{' '}
              <span className="font-semibold text-ink">{formatMXN(refundTx.amount)}</span> del{' '}
              {fmtDate(refundTx.date)}. Se ajustará el saldo y se notificará a los tutores.
              Esta acción no se puede deshacer.
            </>
          )
        }
      >
        {cardRefund && <CardRefundConfirm checked={bankDone} onChange={setBankDone} partAmount={refundTx && isCardTopUpPart(refundTx) ? refundTx.amount : null} />}
        <Input
          label="Motivo (opcional)"
          maxLength={500}
          value={refundReason}
          onChange={(e) => setRefundReason(e.target.value)}
        />
      </ConfirmDialog>
    </div>
  );
}
