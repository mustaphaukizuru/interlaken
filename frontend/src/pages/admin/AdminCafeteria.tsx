import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { formatMXN } from '@/lib/format';
import { shortDateTime } from '@/lib/tableFormat';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Coffee, RefreshCw, ChevronRight, ScrollText, Scale, AlertTriangle, CheckCircle2, Store,
  Users, Receipt, ArrowLeftRight, FileUp, Wallet, ShieldCheck, FileSearch,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { TableSkeleton } from '@/components/ui/TableSkeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { LiveBadge } from '@/components/ui/LiveBadge';
import { InPageHeader, PageHeader, PageHeaderSlot } from '@/components/layout/PageHeader';
import { Tab, TabStrip } from '@/components/ui/TabStrip';
import { BulkTopUpDialog } from '@/components/admin/BulkTopUpDialog';
import { SyncHealthPanel } from '@/components/admin/SyncHealthPanel';
import { FilterBar } from '@/components/admin/FilterBar';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { BulkActionBar } from '@/components/admin/BulkActionBar';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { ImportDialog } from '@/components/admin/ImportDialog';
import { ReconcileBanorteDialog, VerifyBanorteDialog } from '@/components/admin/BanorteDialogs';
import { CardRefundConfirm } from '@/components/admin/CardRefundConfirm';
import { MulticobrosUploadButton } from '@/components/admin/MulticobrosUploadButton';
import { AppliedTodayList, ApplyPaidDialog, PaidTopUpQueue } from '@/components/admin/PaidTopUpQueue';
import { PersonalTag } from '@/components/admin/PersonalTag';
import { QuietQueue } from '@/components/admin/QuietQueue';
import { AllergyTag } from '@/components/admin/CafeteriaAllergy';
import { RowActionsMenu, type RowMenuItem } from '@/components/admin/RowActionsMenu';
import { ARCHIVE_ACTION, DELETE_ACTION, RESTORE_ACTION, removalPlanNote } from '@/components/admin/studentActions';
import { APPLY_PAID_ACTION } from '@/components/admin/paidTopUpActions';
import { cafeteriaApi, downloadBlob, type LoyverseCustomer } from '@/services/api';
import { adjustmentImportApi, type AdminTransaction, type ReconcileRowV2, type TopUpBulkResult } from '@/services/cafeteriaAdmin';
import { exportFilename, idsParam, type BulkActionDef, type BulkRequest, type BulkResult, type ExportFormat, type ImportRow, type ListParams } from '@/services/dataOps';
import { useActiveFilters, useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useRowSelection, type RowKey } from '@/hooks/useRowSelection';
import { invalidateEntity } from '@/hooks/queries/keys';
import {
  CAF_BALANCES, CAF_MONEY_VIEWS, CAF_TOPUPS,
  useBalancesBulk, useBalancesExport, useBalancesList, useCustomersExport, useCustomersList,
  useLowBalanceExport, useLowBalanceList, useReconcileBulk, useReconcileExport, useReconcileList,
  useTopUpsBulk, useTopUpsExport, useTopUpsList, useTransactionsExport, useTransactionsList,
} from '@/hooks/queries/cafeteria';
import { apiErrorMessage } from '@/lib/apiErrors';
import { isAdmin } from '@/lib/areas';
import { gradeOrPuesto, PERSON_STATUS_OPTIONS, PERSON_TIPO_OPTIONS, personStatusParam } from '@/lib/people';
import { useStudentsBulk } from '@/hooks/queries/students';
import { useAuthStore } from '@/store/authStore';
import { LIVE } from '@/lib/live';
import { GRADES } from '@/lib/grades';
import { LOW_BALANCE_THRESHOLD_MAX, thresholdProblem } from '@/lib/validators';
import { CUSTOMER_KIND, TOPUP_METHOD, TOPUP_STATUS, TX_TYPE, isCardTopUp, isCardTopUpPart, movementSign, options } from '@/lib/status/cafeteria';
import { BalanceAfter, MovementAmount, MovementType, RefundAction, refundEffect } from '@/components/admin/MovementAmount';
import { PosMirrorDialog, type PosMirrorAsk } from '@/components/admin/PosMirrorChoice';
import { PAYMENT_FAILURE, gatewayLabel } from '@/lib/status/payment';
import type { CafeteriaBalance, TopUpLogEntry } from '@/types';
import { plural } from '@/lib/plural';
import { displayName } from '@/lib/names';

type Tab = 'roster' | 'movements' | 'deposits' | 'pos' | 'reconcile' | 'low' | 'customers';

const TABS: { key: Tab; label: string; icon: typeof Coffee }[] = [
  { key: 'roster',    label: 'Saldos',         icon: Coffee },
  { key: 'movements', label: 'Movimientos',    icon: ArrowLeftRight },
  { key: 'deposits',  label: 'Depósitos',      icon: ScrollText },
  { key: 'pos',       label: 'POS Loyverse',   icon: Store },
  { key: 'reconcile', label: 'Reconciliación', icon: Scale },
  { key: 'low',       label: 'Saldo bajo',     icon: AlertTriangle },
  { key: 'customers', label: 'Clientes Loyverse', icon: Users },
];

/** Every per-tab URL param; switching tabs drops them all. */
// The POS tab's queues each keep their own page in the URL (apage, vpage, hpage, cpage, qpage).
const TAB_PARAMS = ['q', 'estado', 'tipo', 'persona', 'page', 'orden', 'grado', 'grupo', 'desde', 'hasta', 'metodo', 'saldo', 'vinculo', 'alumno', 'solo', 'revisar', 'apage', 'vpage', 'hpage', 'cpage', 'qpage'];

// One date format for the console tables (lib/tableFormat).
const fmtDate = (d: string | null | undefined) => shortDateTime(d) || '—';
/** One money format everywhere (es-MX grouping): display only. */
const mxn = formatMXN;

/** Drop empty values so the API (and the query key) only carries real filters. */
function clean(params: Record<string, string | number | undefined | null>): ListParams {
  const out: ListParams = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out;
}

const GRADE_OPTIONS = GRADES.map((g) => ({ value: g, label: g }));
// A8 (2026-11-18): every person-based list opens on active people; bajas,
// archivados and «Todos» are in the Estado select, pupils or staff in Persona.
const ESTADO_SELECT = { key: 'estado', label: 'Estado', options: PERSON_STATUS_OPTIONS, allLabel: 'Activos' };
const PERSONA_SELECT = { key: 'persona', label: 'Persona', options: PERSON_TIPO_OPTIONS, allLabel: 'Alumnos y personal' };

/** Sort state in the URL (`orden`), like every other filter. */
function useUrlSort(): [SortState, (next: SortState) => void] {
  const { get, set } = useUrlFilters();
  return [parseSort(get('orden')), (next) => set({ orden: serializeSort(next), page: null })];
}

/** Export of the current view (or the selection) through ExportMenu v2. */
function exporter(
  run: (p: ListParams & { fmt: ExportFormat; ids?: string }) => Promise<Blob>,
  filters: ListParams,
  selection: { allMatching: boolean; ids: RowKey[] },
) {
  return (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    run({ ...filters, fmt, ids: selectedOnly && !selection.allMatching ? idsParam(selection.ids) : undefined });
}

export default function AdminCafeteria() {
  // Active tab + per-tab filters live in the URL (shareable, survive refresh).
  const { get, set } = useUrlFilters();
  const tabParam = get('tab');
  const tab: Tab = TABS.some((t) => t.key === tabParam) ? (tabParam as Tab) : 'roster';
  const setTab = (key: Tab) =>
    set({ tab: key === 'roster' ? null : key, ...Object.fromEntries(TAB_PARAMS.map((k) => [k, null])) });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cafetería"
        subtitle="Saldos y movimientos de cafetería de alumnos y personal."
        secondary={<HeaderActions />}
      />

      {/* One scrolling row at every width (A7/B15): no tab alone on a second
          row at iPad width, a fade where more tabs wait, the chosen one in view. */}
      <TabStrip label="Secciones de cafetería" activeKey={tab} listClassName="snap-x">
        {TABS.map(({ key, label, icon }) => (
          <Tab key={key} selected={tab === key} icon={icon} onClick={() => setTab(key)}>
            {label}
          </Tab>
        ))}
      </TabStrip>

      {tab === 'roster' && <RosterTab />}
      {tab === 'movements' && <MovementsTab />}
      {tab === 'deposits' && <DepositsTab />}
      {tab === 'pos' && <PosLoadTab />}
      {tab === 'reconcile' && <ReconcileTab />}
      {tab === 'low' && <LowBalanceTab />}
      {tab === 'customers' && <CustomersTab />}
    </div>
  );
}

// ── Header: recarga masiva, ajuste masivo, «Exportar todos los saldos» ────────────────
function HeaderActions() {
  const { get, set } = useUrlFilters();
  const exportBalances = useBalancesExport();
  const [importOpen, setImportOpen] = useState(false);
  const fetchSchool = (fmt: ExportFormat) => exportBalances.mutateAsync({ fmt });

  // Command-palette deep link: /admin/cafeteria?exportar=csv downloads the
  // whole-school balances, then consumes the param.
  const consumed = useRef(false);
  const exportParam = get('exportar');
  useEffect(() => {
    if (!exportParam || consumed.current) return;
    consumed.current = true;
    const fmt: ExportFormat = exportParam === 'pdf' ? 'pdf' : exportParam === 'xlsx' ? 'xlsx' : 'csv';
    exportBalances.mutate({ fmt }, {
      onSuccess: (blob) => downloadBlob(blob, exportFilename('saldos_cafeteria_escuela', fmt)),
      onError: (e) => toast.error(apiErrorMessage(e, 'No se pudo generar el archivo.')),
    });
    set({ exportar: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exportParam]);

  // Header buttons share one height and style (C10): no small size here.
  return (
    <>
      <BulkTopUpDialog />
      <Button variant="secondary" onClick={() => setImportOpen(true)}>
        <FileUp size={16} aria-hidden="true" /> Ajuste masivo
      </Button>
      {/* The open tab's own «Exportar» (its filters and selection) joins here (C3). */}
      <PageHeaderSlot name="lista" />
      <ExportMenu label="Exportar todos los saldos" filenamePrefix="saldos_cafeteria_escuela" fetch={(fmt) => fetchSchool(fmt)} />
      <AdjustmentImport open={importOpen} onClose={() => setImportOpen(false)} />
    </>
  );
}

const ADJUSTMENT_COLUMNS: Column<ImportRow>[] = [
  { id: 'alumno', header: 'Alumno', cell: (r) => String(r.data.alumno ?? '—') },
  { id: 'monto', header: 'Monto', align: 'right', cell: (r) => (r.data.monto != null ? mxn(r.data.monto as string) : '—') },
  { id: 'saldo_actual', header: 'Saldo actual', align: 'right', className: 'text-muted', cell: (r) => (r.data.saldo_actual != null ? mxn(r.data.saldo_actual as string) : '—') },
  {
    id: 'saldo_resultante', header: 'Saldo resultante', align: 'right',
    cell: (r) => {
      if (r.data.saldo_resultante == null) return '—';
      const v = parseFloat(String(r.data.saldo_resultante));
      return <span className={v < 0 ? 'font-semibold text-coral-700' : 'font-semibold text-ink'}>{mxn(v)}</span>;
    },
  },
];

/** "Ajuste masivo": matricula, monto, motivo → one audited adjustment per row (C4). */
function AdjustmentImport({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [notify, setNotify] = useState(true);
  // Rebuilt when the box is ticked, so the commit posts the flag on screen.
  const api = useMemo(() => adjustmentImportApi({ notify }), [notify]);
  return (
    <ImportDialog
      open={open}
      onClose={onClose}
      title="Ajuste masivo de saldos"
      entity={CAF_BALANCES}
      related={CAF_MONEY_VIEWS}
      api={api}
      templatePrefix="ajustes_cafeteria"
      headers={[{ key: 'matricula', required: true }, { key: 'monto', required: true }, { key: 'motivo', required: true }]}
      extraColumns={ADJUSTMENT_COLUMNS}
      description={(
        <div className="space-y-2">
          <p>
            Una fila por alumno: <strong>monto</strong> positivo abona y negativo descuenta. La vista previa muestra el saldo
            resultante; una fila que dejaría el saldo en negativo se rechaza. Máximo 500 filas por archivo.
          </p>
          <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm text-ink">
            <input type="checkbox" className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            Notificar a las familias
          </label>
          <p className="text-xs text-muted">
            La app no cambia los puntos en Loyverse (su API no lo permite): haga los mismos ajustes en el POS para que
            los alumnos puedan usarlos.
          </p>
        </div>
      )}
    />
  );
}

// ── Saldos ───────────────────────────────────────────────────────────────────
const BALANCE_ACTIONS: BulkActionDef[] = [
  { name: 'sync', label: 'Sincronizar', planVerb: 'Se sincronizarán' },
  { name: 'set_threshold', label: 'Cambiar umbral', planVerb: 'Se cambiará el umbral de' },
];

const isLowBalance = (b: CafeteriaBalance) => parseFloat(b.balance) <= parseFloat(b.low_balance_threshold ?? '20');

/**
 * `fold` (a tablet in portrait, 768 to 1023 px): grade and matrícula sit under
 * the name as one line, like the phone card and like Alumnos, and their
 * columns go, so the name stays on one line and Saldo needs no sideways scroll.
 */
function balanceColumns(name: string, fold = false): Column<CafeteriaBalance>[] {
  const columns: Column<CafeteriaBalance>[] = [
    {
      id: 'student', header: 'Alumno', sortKey: 'student', hideable: false, minWidth: 150, className: 'font-medium text-ink', card: 'title',
      cell: (b) => (
        <>
          <span className="flex flex-wrap items-center gap-1.5">
            <Link to={`/admin/cafeteria/${b.student.id}`} className="hover:text-brand-700">{displayName(b.student.user.full_name)}</Link>
            {b.student.tipo === 'personal' && <PersonalTag />}
            <AllergyTag student={b.student} />
          </span>
          {fold && (
            <span className="block text-xs font-normal text-subtle">
              {[gradeOrPuesto(b.student), b.student.student_id].filter(Boolean).join(' · ')}
            </span>
          )}
        </>
      ),
      cardCell: (b) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <Link to={`/admin/cafeteria/${b.student.id}`}>{displayName(b.student.user.full_name)}</Link>
          {b.student.tipo === 'personal' && <PersonalTag />}
          <AllergyTag student={b.student} />
        </span>
      ),
    },
    // The same child reads the same as in Alumnos: grade and group, then the matrícula.
    { id: 'grade', header: 'Grado y grupo', label: 'Grado y grupo, o puesto', sortKey: 'grade', className: 'text-muted whitespace-nowrap', card: 'meta', cell: (b) => gradeOrPuesto(b.student) },
    {
      // «Estado» already means enrolment in Alumnos: this one is the level of
      // the balance. Only the exception wears a badge; a green «Normal» on
      // every row hid the rows that need a top-up.
      id: 'state', header: 'Nivel de saldo', card: 'status',
      cell: (b) => (isLowBalance(b)
        // C1: one line in every row (it wrapped to two on a laptop with room to spare).
        ? <Badge variant="warning" className="whitespace-nowrap">Saldo bajo</Badge>
        : <span className="text-muted">Normal</span>),
      cardCell: (b) => (isLowBalance(b) ? <Badge variant="warning" className="whitespace-nowrap">Saldo bajo</Badge> : null),
    },
    { id: 'balance', header: name, sortKey: 'balance', align: 'right', hideable: false, minWidth: 92, className: 'font-semibold text-ink', card: 'figure', cell: (b) => mxn(b.balance) },
    { id: 'threshold', header: 'Umbral', sortKey: 'threshold', align: 'right', defaultHidden: name === 'Saldo', className: 'text-muted', cell: (b) => mxn(b.low_balance_threshold ?? '20') },
    {
      // The POS code under the matrícula when it is spelled differently (ci09932), as in Alumnos.
      id: 'matricula', priority: 'low', header: 'Matrícula', className: 'whitespace-nowrap text-muted tabular-nums', card: 'meta', cardCell: (b) => b.student.student_id,
      cell: (b) => (
        <>
          {b.student.student_id}
          {b.student.loyverse_code && b.student.loyverse_code !== b.student.student_id && (
            <span className="block font-mono text-xs text-subtle">{b.student.loyverse_code}</span>
          )}
        </>
      ),
    },
    { id: 'code', header: 'Código Loyverse', defaultHidden: true, className: 'font-mono text-xs text-muted', cell: (b) => b.student.loyverse_code || b.student.student_id },
    // «Nunca», not a dash: a dash does not say the balance was never read from Loyverse.
    { id: 'last_synced', priority: 'low', header: 'Sincronizado', label: 'Última sincronización', sortKey: 'last_synced', className: 'whitespace-nowrap text-xs text-muted', cell: (b) => (b.last_synced ? fmtDate(b.last_synced) : 'Nunca') },
  ];
  // «Sincronizado» goes too: with the room the fold frees, the table would bring
  // it back and squeeze the name onto two lines again.
  return fold ? columns.filter((c) => !['grade', 'matricula', 'last_synced'].includes(c.id ?? '')) : columns;
}

/** A tablet in portrait: the lists fold their identifiers under the name. */
const useFoldedColumns = () => {
  const table = useMediaQuery('(min-width: 768px)');
  const wide = useMediaQuery('(min-width: 1024px)');
  return table && !wide;
};

function RosterTab() {
  const fold = useFoldedColumns();
  const queryClient = useQueryClient();
  const { get } = useUrlFilters();
  const filtered = useActiveFilters(['q', 'estado', 'persona', 'grado', 'grupo', 'saldo', 'vinculo']);
  const [page, setPage] = useUrlPage();
  const [sort, onSort] = useUrlSort();
  const saldo = get('saldo');
  const vinculo = get('vinculo');
  const filters = clean({
    q: get('q'), student_status: personStatusParam(get('estado')), tipo: get('persona'),
    grade: get('grado'), group: get('grupo'),
    low_balance: saldo === 'bajo' ? 'true' : saldo === 'normal' ? 'false' : undefined,
    unlinked: vinculo === 'sin' ? 'true' : vinculo === 'con' ? 'false' : undefined,
    ordering: serializeSort(sort),
  });

  const { data, isLoading, isError, refetch, dataUpdatedAt, isFetching } = useBalancesList({ page, ...filters }, LIVE);
  const rows = data?.results;
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));
  const exportBalances = useBalancesExport();
  const bulk = useBalancesBulk();
  const [pending, setPending] = useState<BulkActionDef | null>(null);
  const [askThreshold, setAskThreshold] = useState(false);
  const [threshold, setThreshold] = useState('20');

  const [lastSync, setLastSync] = useState<{
    receipts: number; purchases_created: number; balances_ok: number; balances_failed: number;
    unmatched: number; skipped: number;
  } | null>(null);

  const refreshBalances = () => invalidateEntity(queryClient, CAF_BALANCES, CAF_MONEY_VIEWS);

  const syncAll = useMutation({
    mutationFn: () => cafeteriaApi.syncAll(),
    onSuccess: ({ data: d }) => {
      const created = d?.purchases_created ?? 0;
      const receipts = d?.receipts ?? 0;
      const failed = d?.balances_failed ?? 0;
      const unmatched = d?.unmatched ?? 0;
      const skipped = d?.skipped ?? 0;
      setLastSync({ receipts, purchases_created: created, balances_ok: d?.balances_ok ?? 0, balances_failed: failed, unmatched, skipped });
      // Say why a run moved nothing: "0 compras nuevas" alone looks identical
      // whether nobody is linked or there genuinely were no sales.
      const posTopups = d?.pos_topups_credited ?? 0;
      const deferred = d?.pos_topups_deferred ?? 0;
      toast.success(
        `Sincronización: ${plural(receipts, 'recibo', 'recibos')}, ${plural(created, 'compra nueva', 'compras nuevas')}`
        + (posTopups ? `, ${plural(posTopups, 'recarga', 'recargas')} en caja por ${mxn(d?.pos_topups_total ?? '0')}` : '')
        + (deferred ? `, ${plural(deferred, 'recarga', 'recargas')} en espera (monedero con movimientos recientes)` : '')
        + (skipped ? `, ${skipped} sin movimiento de monedero` : '')
        + (unmatched ? `, ${unmatched} sin alumno vinculado` : '')
        + (failed ? `, ${plural(failed, 'saldo fallido', 'saldos fallidos')}` : '')
        + '.',
      );
      void refreshBalances();
    },
    onError: () => toast.error('Error al sincronizar.'),
  });

  const syncOne = useMutation({
    mutationFn: (studentId: number) => cafeteriaApi.syncBalance(studentId),
    onSuccess: ({ data: d }) => {
      const local = mxn(d.balance);
      if (d.in_sync === true) toast.success(`Saldo ${local}, coincide con Loyverse.`);
      else if (d.in_sync === false) {
        toast(
          `Saldo local ${local}, Loyverse ${mxn(d.loyverse_balance ?? '0')} `
          + `(diferencia ${mxn(d.drift ?? '0')}). Use Reconciliación para corregir.`,
          { icon: '⚠️', duration: 8000 },
        );
      } else toast.success(`Saldo ${local}. No se pudo consultar Loyverse.`);
      void refreshBalances();
    },
    onError: () => toast.error('Error al sincronizar.'),
  });

  const onAction = (a: BulkActionDef) => {
    if (a.name === 'set_threshold') setAskThreshold(true);
    else setPending(a);
  };
  const execute = (body: BulkRequest) =>
    bulk.mutateAsync(
      pending?.name === 'set_threshold' ? { ...body, payload: { ...body.payload, threshold } } : body,
    );
  const fetchExport = exporter((p) => exportBalances.mutateAsync(p), filters, selection);
  // Same ceiling as each family's own alert (the largest single top-up); the server checks it too.
  const thresholdIssue = threshold === '' ? null : thresholdProblem(threshold);
  const validThreshold = threshold !== '' && !thresholdIssue;

  // A9: the Alumnos «Archivar» / «Eliminar» (same endpoint, rules and
  // confirmations: erase only what has nothing to keep, archive the rest).
  const admin = isAdmin(useAuthStore((st) => st.user));
  const studentsBulk = useStudentsBulk();
  const [removing, setRemoving] = useState<{ action: BulkActionDef; row: CafeteriaBalance } | null>(null);
  const lifecycleItems = (b: CafeteriaBalance): RowMenuItem[] => [
    b.student.archived_at
      ? { key: 'restore', label: 'Restaurar', icon: RESTORE_ACTION.icon, onSelect: () => setRemoving({ action: RESTORE_ACTION, row: b }) }
      : { key: 'archive', label: 'Archivar', icon: ARCHIVE_ACTION.icon, onSelect: () => setRemoving({ action: ARCHIVE_ACTION, row: b }) },
    { key: 'delete', label: 'Eliminar', icon: DELETE_ACTION.icon, danger: true, onSelect: () => setRemoving({ action: DELETE_ACTION, row: b }) },
  ];

  return (
    <Card className="card--flush-phone">
      {/* C1: the balances first. The sync checks fold into one line that opens
          them, beside the tab's own refresh buttons. */}
      <SyncHealthPanel
        actions={(
          <>
            <LiveBadge updatedAt={dataUpdatedAt} isFetching={isFetching} onRefresh={() => refetch()} className="min-h-[44px]" />
            <Button variant="secondary" size="sm" loading={syncAll.isPending} onClick={() => syncAll.mutate()}>
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Sincronizar todos
            </Button>
          </>
        )}
      />
      {lastSync && (
        <div className="-mt-1 mb-3 text-xs text-subtle">
          <p>
            Última sincronización. Recibos: {lastSync.receipts}, compras nuevas:{' '}
            {lastSync.purchases_created}, saldos sembrados: {lastSync.balances_ok}
            {lastSync.balances_failed > 0 ? `, fallidos: ${lastSync.balances_failed}` : ''}.
          </p>
          {(lastSync.skipped > 0 || lastSync.unmatched > 0) && (
            <p className="mt-0.5 text-muted">
              {lastSync.skipped > 0 && <>{plural(lastSync.skipped, 'recibo', 'recibos')} sin movimiento de monedero (venta en efectivo o tarjeta: el saldo no cambia). </>}
              {lastSync.unmatched > 0 && <>{plural(lastSync.unmatched, 'recibo', 'recibos')} de un cliente que no es un alumno vinculado: revise “Vincular Loyverse” en Alumnos.</>}
            </p>
          )}
        </div>
      )}

      <DataTable<CafeteriaBalance>
        tableId="cafeteria-balances"
        columns={balanceColumns('Saldo', fold)}
        rows={rows}
        rowKey={(b) => b.id}
        rowLabel={(b) => b.student.user.full_name}
        caption="Saldos de cafetería"
        sort={sort}
        onSort={onSort}
        page={page}
        count={count}
        onPage={setPage}
        // The list holds pupils and staff: «9 personas», not «9 alumnos».
        itemLabel="personas"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        resizable
        pinFirstColumn
        selection={selection}
        toolbar={(
          <>
            <InPageHeader slot="lista"><ExportMenu filenamePrefix="saldos_cafeteria" selectedCount={selection.count} fetch={fetchExport} /></InPageHeader>
          <FilterBar
            search={{ placeholder: 'Nombre, matrícula, código Loyverse o correo del tutor…', label: 'Buscar alumno, matrícula o código Loyverse' }}
            selects={[
              ESTADO_SELECT,
              PERSONA_SELECT,
              { key: 'grado', label: 'Grado', options: GRADE_OPTIONS, allLabel: 'Todos los grados' },
              { key: 'saldo', label: 'Saldo', options: [{ value: 'bajo', label: 'Saldo bajo' }, { value: 'normal', label: 'Normal' }], allLabel: 'Cualquier saldo' },
              { key: 'vinculo', label: 'Loyverse', options: [{ value: 'sin', label: 'Sin vincular' }, { value: 'con', label: 'Vinculados' }], allLabel: 'Vinculados o no' },
            ]}
          />
          </>
        )}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            actions={BALANCE_ACTIONS}
            onAction={onAction}
            itemLabel="alumnos"
            gender="m"
            exportMenu={<ExportMenu label="Exportar seleccionados" filenamePrefix="saldos_cafeteria" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
          />
        )}
        rowActions={(b) => (
          <>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Sincronizar saldo de ${b.student.user.full_name}`}
              title="Sincronizar saldo"
              onClick={() => syncOne.mutate(b.student.id)}
              loading={syncOne.isPending && syncOne.variables === b.student.id}
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            </Button>
            <Link
              to={`/admin/cafeteria/${b.student.id}`}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm text-muted hover:bg-cream md:min-h-[36px] md:min-w-[36px]"
              title="Ver detalle"
              aria-label={`Ver detalle de ${b.student.user.full_name}`}
            >
              <ChevronRight className="w-4 h-4" aria-hidden="true" />
            </Link>
            {admin && <RowActionsMenu label={`Más acciones para ${b.student.user.full_name}`} items={lifecycleItems(b)} />}
          </>
        )}
        empty={{ icon: Coffee, title: 'Sin saldos registrados', description: 'Los saldos aparecen al vincular alumnos con Loyverse.' }}
        noResults={filtered.active ? { onClear: filtered.clear } : undefined}
      />

      <Modal open={askThreshold} onClose={() => setAskThreshold(false)} title="Umbral de saldo bajo" maxWidth={420}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!validThreshold) return;
            setAskThreshold(false);
            setPending(BALANCE_ACTIONS[1]);
          }}
        >
          <Input label="Nuevo umbral (MXN)" type="number" inputMode="decimal" min="0" max={LOW_BALANCE_THRESHOLD_MAX} step="1" required value={threshold} onChange={(e) => setThreshold(e.target.value)} error={thresholdIssue ?? undefined} />
          <p className="text-xs text-muted">Se avisa a la familia cuando el saldo queda en este monto o menos. Máximo {mxn(LOW_BALANCE_THRESHOLD_MAX)}.</p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => setAskThreshold(false)}>Cancelar</Button>
            <Button type="submit" size="sm" disabled={!validThreshold}>Continuar</Button>
          </div>
        </form>
      </Modal>

      <BulkConfirmDialog
        open={!!pending}
        onClose={() => setPending(null)}
        action={pending}
        entityLabel="alumnos"
        gender="m"
        ids={selection.ids}
        allMatching={selection.allMatching}
        filters={filters}
        execute={execute}
        onDone={() => selection.onClear()}
        renderPlan={() => (pending?.name === 'set_threshold' ? <p className="text-xs">Nuevo umbral: {mxn(threshold)}.</p> : null)}
      />
      <BulkConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        action={removing?.action ?? null}
        payload={removing?.action.payload}
        entityLabel="alumnos"
        gender="m"
        ids={removing ? [removing.row.student.id] : []}
        allMatching={false}
        subject={removing?.row.student.user.full_name}
        filters={{}}
        execute={(body) => studentsBulk.mutateAsync(body)}
        renderPlan={removalPlanNote(removing?.action)}
        onDone={() => { setRemoving(null); void refreshBalances(); }}
      />
    </Card>
  );
}

// ── Movimientos (every student's ledger) ─────────────────────────────────────
const TX_COLUMNS: Column<AdminTransaction>[] = [
  {
    id: 'student', header: 'Alumno', sortKey: 'student', minWidth: 170, className: 'font-medium text-ink', card: 'title',
    cardCell: (t) => (
      <span className="flex flex-wrap items-center gap-1.5">
        <Link to={`/admin/cafeteria/${t.student_id}`}>{displayName(t.student_name)}</Link>
        {t.student_tipo === 'personal' && <PersonalTag />}
      </span>
    ),
    cell: (t) => (
      <span className="block">
        <span className="flex flex-wrap items-center gap-1.5">
          <Link to={`/admin/cafeteria/${t.student_id}`} className="hover:text-brand-700">{displayName(t.student_name)}</Link>
          {t.student_tipo === 'personal' && <PersonalTag />}
        </span>
        <span className="block text-xs text-subtle">{t.student_code}</span>
      </span>
    ),
  },
  // C5: which way the money went, in words and an arrow (not a «✓ Recarga» pill),
  // and every amount signed: «+$200.00» in green, «−$60.00» in ink.
  { id: 'type', header: 'Tipo', sortKey: 'type', card: 'status', cell: (t) => <MovementType type={t.transaction_type} sign={movementSign(t)} label={t.type_display} /> },
  { id: 'amount', header: 'Monto', sortKey: 'amount', align: 'right', hideable: false, className: 'font-semibold', card: 'figure', cell: (t) => <MovementAmount amount={t.amount} sign={movementSign(t)} /> },
  { id: 'balance', priority: 'low', header: 'Saldo después', sortKey: 'balance', align: 'right', className: 'text-muted', cell: (t) => <BalanceAfter t={t} /> },
  { id: 'date', header: 'Fecha', sortKey: 'date', hideable: false, minWidth: 150, className: 'whitespace-nowrap text-muted', card: 'meta', cell: (t) => fmtDate(t.date) },
  { id: 'description', priority: 'low', header: 'Descripción', className: 'text-muted', truncate: 280, card: 'detail', cardLabel: 'Detalle', cardCell: (t) => t.description, cell: (t) => t.description },
  { id: 'receipt', header: 'Recibo', defaultHidden: true, className: 'font-mono text-xs text-subtle', cell: (t) => t.loyverse_receipt_id || '—' },
];

function MovementsTab() {
  const queryClient = useQueryClient();
  const { get, set } = useUrlFilters();
  const filtered = useActiveFilters(['q', 'tipo', 'alumno', 'desde', 'hasta', 'estado', 'persona']);
  const [page, setPage] = useUrlPage();
  const [sort, onSort] = useUrlSort();
  const student = get('alumno');
  const filters = clean({
    q: get('q'), type: get('tipo'), student, from: get('desde'), to: get('hasta'), ordering: serializeSort(sort),
    // A link from a person's page shows all their movements, whatever their status.
    student_status: student ? undefined : personStatusParam(get('estado')), tipo: get('persona'),
  });
  const { data, isLoading, isError, refetch } = useTransactionsList({ page, ...filters });
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));
  const exportTx = useTransactionsExport();
  const fetchExport = exporter((p) => exportTx.mutateAsync(p), filters, selection);

  // Refund stays single-row with type-to-confirm: it moves money back.
  const [refundTx, setRefundTx] = useState<AdminTransaction | null>(null);
  const [reason, setReason] = useState('');
  const [bankDone, setBankDone] = useState(false);
  const cardRefund = !!refundTx && isCardTopUp(refundTx);
  const refund = useMutation({
    mutationFn: () => cafeteriaApi.refundTransaction(refundTx!.id, reason, cardRefund && bankDone),
    onSuccess: () => {
      toast.success(cardRefund ? 'Devolución procesada en el saldo (el cargo se devolvió en MultiCobros).' : 'Devolución procesada.');
      setRefundTx(null);
      setReason('');
      setBankDone(false);
      void invalidateEntity(queryClient, CAF_MONEY_VIEWS[0], CAF_MONEY_VIEWS);
    },
    onError: (e) => toast.error(apiErrorMessage(e, 'No se pudo procesar la devolución.')),
  });

  return (
    <Card className="card--flush-phone">
      <DataTable<AdminTransaction>
        tableId="cafeteria-transactions"
        columns={TX_COLUMNS}
        rows={data?.results}
        rowKey={(t) => t.id}
        rowLabel={(t) => `movimiento ${t.id} de ${t.student_name}`}
        caption="Movimientos de cafetería"
        sort={sort}
        onSort={onSort}
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="movimientos"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        resizable
        pinFirstColumn
        selection={selection}
        toolbar={(
          <>
            <InPageHeader slot="lista"><ExportMenu filenamePrefix="movimientos_cafeteria" selectedCount={selection.count} fetch={fetchExport} /></InPageHeader>
          <FilterBar
            search={{ placeholder: 'Alumno, matrícula, descripción o recibo…', label: 'Buscar movimientos' }}
            tabs={{ paramKey: 'tipo', options: options(TX_TYPE), allLabel: 'Todos', label: 'Filtrar por tipo' }}
            selects={student ? [] : [ESTADO_SELECT, PERSONA_SELECT]}
            dateRange={{ idPrefix: 'caf-mov' }}
            extraChips={student ? [{ key: 'alumno', label: `Alumno: #${student}`, onClear: () => set({ alumno: null, page: null }) }] : []}
          />
          </>
        )}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            itemLabel="movimientos"
            gender="m"
            exportMenu={<ExportMenu label="Exportar seleccionados" filenamePrefix="movimientos_cafeteria" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
          />
        )}
        // C5: only where the server accepts it, saying what it does.
        rowActions={(t) => <RefundAction t={t} onRefund={(row) => { setRefundTx(row); setReason(''); setBankDone(false); }} />}
        empty={{ icon: ArrowLeftRight, title: 'Sin movimientos', description: 'Las compras y recargas aparecerán aquí.' }}
        noResults={filtered.active ? { onClear: filtered.clear } : undefined}
      />
      <ConfirmDialog
        open={!!refundTx}
        title="Confirmar devolución"
        confirmLabel="Procesar devolución"
        requireText="DEVOLVER"
        confirmDisabled={cardRefund && !bankDone}
        loading={refund.isPending}
        onClose={() => setRefundTx(null)}
        onConfirm={() => refund.mutate()}
        message={refundTx && (
          <>
            Se revertirá la {(TX_TYPE[refundTx.transaction_type]?.label ?? '').toLowerCase()} de{' '}
            <span className="font-semibold text-ink">{mxn(refundTx.amount)}</span> de {refundTx.student_name} del{' '}
            {fmtDate(refundTx.date)}: {refundEffect(refundTx)}. Se notificará a los tutores. Esta acción no se puede deshacer.
          </>
        )}
      >
        {cardRefund && <CardRefundConfirm checked={bankDone} onChange={setBankDone} partAmount={refundTx && isCardTopUpPart(refundTx) ? refundTx.amount : null} />}
        <Input label="Motivo (opcional)" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </ConfirmDialog>
    </Card>
  );
}

// ── Depósitos ────────────────────────────────────────────────────────────────
const TOPUP_ACTIONS: BulkActionDef[] = [
  { name: 'apply', label: 'Aplicar', planVerb: 'Se aplicarán' },
  { name: 'pos_loaded', label: 'Cargadas en POS', planVerb: 'Se marcarán como cargadas en el POS' },
  { name: 'pos_unloaded', label: 'Quitadas del POS', planVerb: 'Se marcarán como quitadas del POS' },
  APPLY_PAID_ACTION,
];

const posBadge = (d: TopUpLogEntry) =>
  d.found_in_loyverse ? <Badge variant="success">Encontrada en Loyverse</Badge>
    : d.pos_mirror ? <Badge variant="warning">¿Ya está en Loyverse?</Badge>
    : d.needs_apply ? <Badge variant={d.apply_overdue ? 'error' : 'warning'}>{d.apply_overdue ? 'Por aplicar (vencida)' : 'Por cargar y aplicar'}</Badge>
    : d.needs_pos_unload ? <Badge variant="error">Quitar del POS</Badge>
    : d.needs_pos_load ? <Badge variant="warning">Pendiente POS</Badge>
    : d.pos_loaded_at ? <Badge variant="success">En POS</Badge>
    : d.banorte?.simulation && d.status === 'completed' ? <Badge variant="neutral">Simulación (no cargar)</Badge>
    : '—';

/** Deposit status: a failed card attempt says why (cancelled, expired, declined...). */
const topupStatusBadge = (d: TopUpLogEntry) => {
  const failure = d.status === 'failed' && d.banorte?.failure_reason ? PAYMENT_FAILURE[d.banorte.failure_reason] : undefined;
  if (failure) return <Badge variant={failure.variant}>{failure.label}</Badge>;
  return <Badge variant={TOPUP_STATUS[d.status]?.variant ?? 'neutral'}>{d.status_display}</Badge>;
};

const studentCell = (d: TopUpLogEntry) => (
  <span className="block">
    <Link to={`/admin/cafeteria/${d.student_id}`} className="hover:text-brand-700">{displayName(d.student_name)}</Link>
    <span className="block text-xs text-subtle">{d.student_code}</span>
  </span>
);

/** Banorte operation as staff search it in MultiCobros: número de control,
 *  referencia Payworks and autorización, Payworks' own answer and why we did
 *  not trust one, plus whether it was verified there. */
const banorteCell = (d: TopUpLogEntry) => {
  const b = d.banorte;
  if (!b) return <span className="text-subtle">{d.gateway_tx_id || '—'}</span>;
  const answer = [b.codigo_payw, b.texto].filter(Boolean).join(' · ');
  return (
    <span className="block font-mono text-xs leading-5 text-ink">
      <span className="block">Control {b.control_number}</span>
      {d.payment_id && <span className="block text-subtle">PAGO{d.payment_id}</span>}
      {b.referencia && <span className="block text-muted">Ref. {b.referencia}{b.codigo_aut ? ` · Aut. ${b.codigo_aut}` : ''}</span>}
      {b.resultado && b.resultado !== 'A' && (
        <span className="block font-sans text-muted">Payworks {b.resultado}{b.resultado_label ? ` (${b.resultado_label})` : ''}{answer ? `: ${answer}` : ''}</span>
      )}
      {b.last_error && <span className="block font-sans text-amber" title={b.last_error}>{b.last_error}</span>}
      {b.simulation && <span className="block font-sans text-subtle">Simulación ({b.mode}), sin cargo real</span>}
      {/* An attempt the bank never answered (expired, replaced, timed out):
          look it up with «Conciliar con MultiCobros». Not the same as «Sin
          verificar», an APPROVED one still to confirm (owner, 2026-11-25). */}
      {b.review_reason && (
        <span className="block font-sans">
          <Badge variant="warning">Sin respuesta del banco</Badge>
          <span className="block text-muted">{b.review_reason}</span>
        </span>
      )}
      {b.needs_verification
        ? <Badge variant="warning">Sin verificar</Badge>
        : b.verified_at && <span className="block font-sans text-green-700">Verificada · {b.verified_by_name}</span>}
    </span>
  );
};

const TOPUP_COLUMNS: Column<TopUpLogEntry>[] = [
  { id: 'student', header: 'Alumno', sortKey: 'student', minWidth: 170, className: 'font-medium text-ink', cell: studentCell },
  { id: 'status', header: 'Estado', sortKey: 'status', cell: topupStatusBadge },
  { id: 'amount', header: 'Monto', sortKey: 'amount', align: 'right', hideable: false, className: 'font-semibold text-ink', cell: (d) => mxn(d.amount) },
  { id: 'created_at', header: 'Fecha', sortKey: 'created_at', hideable: false, minWidth: 150, className: 'whitespace-nowrap text-muted', cell: (d) => fmtDate(d.created_at) },
  { id: 'method', header: 'Método', sortKey: 'method', className: 'text-muted', cell: (d) => d.method_display },
  { id: 'gateway', header: 'Pasarela', className: 'text-muted', cell: (d) => gatewayLabel(d.gateway) || '—' },
  { id: 'pos', header: 'POS', cell: posBadge },
  { id: 'reference', header: 'Operación Banorte', minWidth: 210, cell: banorteCell },
];

/** Plan line of a bulk apply: the MXN the processed rows will credit. */
const applyTotal = (plan: BulkResult) => {
  const total = (plan as TopUpBulkResult).total;
  return total ? <p className="text-xs">Total a acreditar: <strong className="text-ink">{mxn(total)}</strong>.</p> : null;
};

/**
 * Depósitos «Revisión» filter (owner, 2026-11-25). Two different MultiCobros
 * jobs that used to share one name:
 * - `verificar`: APPROVED card top-ups still to confirm in MultiCobros. With
 *   the instant auto-load they are «Completado» (already in the balance and in
 *   Loyverse), so nothing else in this list set them apart. Same set as the
 *   sidebar's «Por verificar: N».
 * - `multicobros` (kept for old links): attempts the bank never answered, to
 *   look up with «Conciliar con MultiCobros».
 */
const REVIEW_OPTIONS = [
  { value: 'verificar', label: 'Por verificar en MultiCobros' },
  { value: 'multicobros', label: 'Intentos sin respuesta del banco' },
];

const REVIEW_NOTES: Record<string, string> = {
  verificar: 'Recargas con tarjeta aprobadas que falta confirmar en MultiCobros. Las que dicen «Completado» ya están en el saldo y en Loyverse: no las cargue en el POS. Confírmelas una por una con «Verificar en MultiCobros» o todas a la vez con «Subir reporte de MultiCobros».',
  multicobros: 'Intentos de pago con tarjeta sin respuesta clara del banco (expirados, reemplazados o sin respuesta). «Subir reporte de MultiCobros» con al menos los últimos 7 días los resuelve solo: acredita los aprobados y cierra como no cobrados los que no aparecen. Los demás, con «Conciliar con MultiCobros».',
};

function DepositsTab() {
  const { get } = useUrlFilters();
  const filtered = useActiveFilters(['q', 'estado', 'metodo', 'desde', 'hasta', 'revisar']);
  const [page, setPage] = useUrlPage();
  const [sort, onSort] = useUrlSort();
  const review = get('revisar');
  const filters = clean({
    q: get('q'), status: get('estado'), method: get('metodo'), from: get('desde'), to: get('hasta'), ordering: serializeSort(sort),
    needs_review: review === 'multicobros' ? 1 : undefined,
    to_verify: review === 'verificar' ? 1 : undefined,
  });
  const { data, isLoading, isError, refetch } = useTopUpsList({ page, ...filters });
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));
  const exportTopups = useTopUpsExport();
  const bulk = useTopUpsBulk();
  const [pending, setPending] = useState<{ action: BulkActionDef; ids: RowKey[] | null } | null>(null);
  const [reconciling, setReconciling] = useState<TopUpLogEntry | null>(null);
  const [applyingPaid, setApplyingPaid] = useState<TopUpLogEntry | null>(null);
  const [verifying, setVerifying] = useState<TopUpLogEntry | null>(null);
  // cafeteria.hand_loads: an anonymous POS recarga may already be this money.
  const [mirrorAsk, setMirrorAsk] = useState<PosMirrorAsk | null>(null);
  const fetchExport = exporter((p) => exportTopups.mutateAsync(p), filters, selection);
  const reviewNote = review ? REVIEW_NOTES[review] : undefined;

  return (
    <Card>
      {reviewNote && <p className="mb-4 max-w-3xl text-sm text-muted" role="note">{reviewNote}</p>}
      <DataTable<TopUpLogEntry>
        tableId="cafeteria-topups"
        columns={TOPUP_COLUMNS}
        rows={data?.results}
        rowKey={(d) => d.id}
        rowLabel={(d) => `depósito ${d.id} de ${d.student_name}`}
        caption="Depósitos de cafetería"
        sort={sort}
        onSort={onSort}
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="depósitos"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        resizable
        pinFirstColumn
        selection={selection}
        toolbar={(
          <>
            <InPageHeader slot="lista"><ExportMenu filenamePrefix="depositos_cafeteria" selectedCount={selection.count} fetch={fetchExport} /></InPageHeader>
          <FilterBar
            search={{ placeholder: 'Alumno, matrícula o referencia de pago…', label: 'Buscar depósitos' }}
            tabs={{ paramKey: 'estado', options: options(TOPUP_STATUS), allLabel: 'Todos', label: 'Filtrar por estado' }}
            selects={[
              { key: 'metodo', label: 'Método', options: options(TOPUP_METHOD), allLabel: 'Todos los métodos' },
              { key: 'revisar', label: 'Revisión', options: REVIEW_OPTIONS, allLabel: 'Sin filtro de revisión' },
            ]}
            dateRange={{ idPrefix: 'caf-dep' }}
          >
            <MulticobrosUploadButton />
          </FilterBar>
          </>
        )}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            actions={TOPUP_ACTIONS}
            onAction={(a) => setPending({ action: a, ids: null })}
            itemLabel="depósitos"
            gender="m"
            exportMenu={<ExportMenu label="Exportar seleccionados" filenamePrefix="depositos_cafeteria" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
          />
        )}
        rowActions={(d) => d.pos_mirror ? (
          <Button size="sm" variant="secondary"
            onClick={() => d.pos_mirror && setMirrorAsk({ topupId: d.id, studentName: d.student_name, amount: d.amount,
              kind: d.method === 'online' ? 'paid' : 'office', mirror: d.pos_mirror })}
            aria-label={`Revisar si la recarga de ${d.student_name} ya está en Loyverse`}>
            <FileSearch className="w-3.5 h-3.5" aria-hidden="true" /> Ya en Loyverse: revisar
          </Button>
        ) : (d.method === 'office' && d.status === 'pending') ? (
          <Button size="sm" onClick={() => setPending({ action: TOPUP_ACTIONS[0], ids: [d.id] })} aria-label={`Aplicar depósito de ${d.student_name}`}>
            <Wallet className="w-3.5 h-3.5" aria-hidden="true" /> Aplicar
          </Button>
        ) : (d.needs_apply && !d.banorte?.needs_verification) ? (
          <Button size="sm" onClick={() => setApplyingPaid(d)} aria-label={`Aplicar la recarga pagada de ${d.student_name}`}>
            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" /> Aplicar
          </Button>
        ) : d.banorte?.needs_verification ? (
          <Button size="sm" variant="secondary" onClick={() => setVerifying(d)} aria-label={`Verificar en MultiCobros la recarga de ${d.student_name}`}>
            <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" /> Verificar en MultiCobros
          </Button>
        ) : (d.banorte?.can_reconcile && d.payment_id) ? (
          <Button size="sm" variant="secondary" onClick={() => setReconciling(d)} aria-label={`Conciliar con MultiCobros el pago de ${d.student_name}`}>
            <FileSearch className="w-3.5 h-3.5" aria-hidden="true" /> Conciliar con MultiCobros
          </Button>
        ) : null}
        empty={{ icon: ScrollText, title: 'Sin depósitos registrados', description: 'Las recargas en caja y en línea aparecerán aquí.' }}
        noResults={filtered.active ? { onClear: filtered.clear } : undefined}
      />
      <BulkConfirmDialog
        open={!!pending}
        onClose={() => setPending(null)}
        action={pending?.action ?? null}
        entityLabel="depósitos"
        gender="m"
        ids={pending?.ids ?? selection.ids}
        allMatching={!pending?.ids && selection.allMatching}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={() => { if (!pending?.ids) selection.onClear(); }}
        renderPlan={pending?.action.name === 'apply' || pending?.action.name === 'apply_paid' ? applyTotal : undefined}
      />
      <ReconcileBanorteDialog row={reconciling} onClose={() => setReconciling(null)} />
      <VerifyBanorteDialog row={verifying} onClose={() => setVerifying(null)} />
      <ApplyPaidDialog row={applyingPaid} onClose={() => setApplyingPaid(null)} />
      <PosMirrorDialog ask={mirrorAsk} onClose={() => setMirrorAsk(null)} />
    </Card>
  );
}

// ── POS Loyverse: load + unload queues ───────────────────────────────────────
function PosLoadTab() {
  return (
    <div className="space-y-4">
      <PaidTopUpQueue />
      <AutoLoadedToVerify />
      <AppliedTodayList />
      <PosQueue
        kind="load"
        title="Cargar en POS"
        intro="Recargas con tarjeta ya cobradas que están en el saldo de la app pero todavía no en Loyverse. Verifíquelas en MultiCobros, cargue el monto en el POS de Loyverse y márquelas aquí para que el alumno pueda gastar. Los pagos de prueba no aparecen aquí: no se cargan."
        emptyTitle="Sin pendientes de carga en POS"
        emptyText="Todas las recargas en línea ya fueron marcadas como cargadas."
      />
      <PosQueue
        kind="unload"
        title="Quitar del POS"
        intro="Recargas ya cargadas en Loyverse que fueron reembolsadas. Quite el monto del POS y márquelo aquí para evitar que el alumno siga gastando crédito devuelto."
        emptyTitle="Sin pendientes de quitar del POS"
        emptyText="No hay recargas reembolsadas esperando descarga en Loyverse."
      />
    </div>
  );
}

/** Card top-ups the app already loaded into Loyverse on approval (instant
 *  auto-load), still to match in MultiCobros: the rest of «Por verificar».
 *  Hidden when there are none (always, with the auto-load off). */
function AutoLoadedToVerify() {
  const [page, setPage] = useUrlPage('vpage');
  const { data, isLoading, isError, refetch } = useTopUpsList({ page, needs_verify: 1 });
  const [verifying, setVerifying] = useState<TopUpLogEntry | null>(null);
  const count = data?.count ?? 0;
  if (!isLoading && !isError && count === 0) return null;

  const columns: Column<TopUpLogEntry>[] = [
    { id: 'when', header: 'Pagada', hideable: false, className: 'whitespace-nowrap text-muted', cell: (d) => fmtDate(d.processed_at || d.created_at) },
    { id: 'student', header: 'Alumno', className: 'font-medium text-ink', cell: studentCell },
    { id: 'amount', header: 'Monto', align: 'right', className: 'font-semibold text-ink', cell: (d) => mxn(d.amount) },
    { id: 'reference', header: 'Operación Banorte', minWidth: 190, cell: banorteCell },
  ];

  return (
    <Card>
      <div className="mb-4 max-w-2xl">
        <h2 className="font-head text-base font-semibold text-ink">Cargadas por la app: por verificar</h2>
        <p className="mt-1 text-sm text-muted">
          La app ya las cargó en Loyverse al confirmarse el pago y el alumno ya puede usarlas. Falta confirmarlas en
          MultiCobros: una por una con «Verificar en MultiCobros», o todas a la vez con «Subir reporte de MultiCobros».
          No las cargue en el POS. Si alguna no aparece aprobada en MultiCobros, avise a dirección.
        </p>
      </div>
      <DataTable<TopUpLogEntry>
        tableId="cafeteria-auto-verify"
        columns={columns}
        rows={data?.results}
        rowKey={(d) => d.id}
        rowLabel={(d) => `recarga de ${d.student_name}`}
        caption="Cargadas por la app: por verificar"
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="recargas"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        rowActions={(d) => (
          <Button size="sm" variant="secondary" onClick={() => setVerifying(d)}>
            <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
            Verificar en MultiCobros
          </Button>
        )}
        empty={{ icon: CheckCircle2, title: 'Todo verificado', description: 'No hay recargas cargadas por la app pendientes de verificar.' }}
      />
      <VerifyBanorteDialog row={verifying} onClose={() => setVerifying(null)} />
    </Card>
  );
}

function PosQueue({ kind, title, intro, emptyTitle, emptyText }: { kind: 'load' | 'unload'; title: string; intro: string; emptyTitle: string; emptyText: string }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useUrlPage(kind === 'load' ? 'cpage' : 'qpage');
  const filters = kind === 'load' ? { needs_pos: 1 } : { needs_unload: 1 };
  const { data, isLoading, isError, refetch } = useTopUpsList({ page, ...filters });
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, kind);
  const bulk = useTopUpsBulk();
  const action = TOPUP_ACTIONS[kind === 'load' ? 1 : 2];
  const [confirming, setConfirming] = useState(false);

  const mark = useMutation({
    mutationFn: (id: number) => (kind === 'load' ? cafeteriaApi.markTopUpPosLoaded(id) : cafeteriaApi.markTopUpPosUnloaded(id)),
    onSuccess: () => {
      toast.success(kind === 'load' ? 'Marcado como cargado en Loyverse POS.' : 'Marcado como quitado del POS de Loyverse.');
      void invalidateEntity(queryClient, CAF_TOPUPS);
    },
    onError: (err) => toast.error(apiErrorMessage(err, 'No se pudo marcar la recarga.')),
  });

  // A Banorte approval reaches us through the parent's browser: staff match it
  // in MultiCobros before real money goes into the POS.
  const [verifying, setVerifying] = useState<TopUpLogEntry | null>(null);

  // C33: an empty queue is one short line (it was a 450 px empty section).
  if (!isLoading && !isError && count === 0) return <QuietQueue title={title} message={emptyTitle} />;

  const columns: Column<TopUpLogEntry>[] = [
    {
      id: 'when', header: kind === 'load' ? 'Acreditada' : 'Reembolso', hideable: false, className: 'whitespace-nowrap text-muted',
      cell: (d) => fmtDate(kind === 'load' ? d.processed_at || d.created_at : d.pos_unload_needed_at),
    },
    { id: 'student', header: 'Alumno', className: 'font-medium text-ink', cell: studentCell },
    { id: 'amount', header: 'Monto', align: 'right', className: 'font-semibold text-ink', cell: (d) => mxn(d.amount) },
    { id: 'gateway', header: 'Pasarela', className: 'text-muted', cell: (d) => gatewayLabel(d.gateway) || '—' },
    { id: 'reference', header: 'Operación Banorte', minWidth: 190, cell: banorteCell },
  ];

  return (
    <Card>
      <div className="mb-4 max-w-2xl">
        <h2 className="font-head text-base font-semibold text-ink">{title}</h2>
        <p className="mt-1 text-sm text-muted">{intro}</p>
      </div>
      <DataTable<TopUpLogEntry>
        tableId={`cafeteria-pos-${kind}`}
        columns={columns}
        rows={data?.results}
        rowKey={(d) => d.id}
        rowLabel={(d) => `recarga de ${d.student_name}`}
        caption={title}
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="recargas"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        selection={selection}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            actions={[action]}
            onAction={() => setConfirming(true)}
            itemLabel="recargas"
          />
        )}
        rowActions={(d) => (kind === 'load' && d.banorte?.needs_verification ? (
          <Button size="sm" variant="secondary" onClick={() => setVerifying(d)}>
            <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
            Verificar en MultiCobros
          </Button>
        ) : (
          <Button
            size="sm"
            variant={kind === 'load' ? 'primary' : 'secondary'}
            loading={mark.isPending && mark.variables === d.id}
            onClick={() => mark.mutate(d.id)}
          >
            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
            {kind === 'load' ? 'Cargado en Loyverse' : 'Quitado de Loyverse'}
          </Button>
        ))}
        empty={{ icon: CheckCircle2, title: emptyTitle, description: emptyText }}
      />
      <BulkConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        action={confirming ? action : null}
        entityLabel="recargas"
        ids={selection.ids}
        allMatching={selection.allMatching}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={() => selection.onClear()}
      />
      <VerifyBanorteDialog row={verifying} onClose={() => setVerifying(null)} />
    </Card>
  );
}

// ── Reconciliación ───────────────────────────────────────────────────────────
const RECONCILE_ACTIONS: BulkActionDef[] = [
  { name: 'fix', label: 'Corregir', planVerb: 'Se ajustará al saldo de Loyverse el monedero de' },
];

function ReconcileTab() {
  const queryClient = useQueryClient();
  const { get, set } = useUrlFilters();
  const [page, setPage] = useUrlPage();
  const [sort, onSort] = useUrlSort();
  const onlyDrift = get('solo', 'diferencias') === 'diferencias';
  const [started, setStarted] = useState(false);
  const filters = clean({
    q: get('q'), grade: get('grado'), group: get('grupo'), ordering: serializeSort(sort), only: onlyDrift ? 'drift' : undefined,
  });
  const { data, isFetching, isError, refetch } = useReconcileList({ page, ...filters }, started);
  const total = data?.total ?? 0;
  const selection = useRowSelection(total, JSON.stringify(filters));
  const exportReconcile = useReconcileExport();
  const bulk = useReconcileBulk();
  const [pending, setPending] = useState<BulkActionDef | null>(null);
  const fetchExport = exporter((p) => exportReconcile.mutateAsync(p), filters, selection);

  // Seeing a $25 gap and re-typing the arithmetic into the manual adjustment
  // form is how a reconciliation becomes a second discrepancy.
  const [toFix, setToFix] = useState<ReconcileRowV2 | null>(null);
  const fix = useMutation({
    mutationFn: (studentId: number) => cafeteriaApi.reconcileFix(studentId),
    onSuccess: ({ data: res }) => {
      toast.success(res.adjusted ? `Saldo reconciliado: ${mxn(res.balance)}.` : 'Ya estaban sincronizados.');
      setToFix(null);
      void invalidateEntity(queryClient, CAF_MONEY_VIEWS[0], CAF_MONEY_VIEWS);
    },
    onError: (e) => toast.error(apiErrorMessage(e, 'No se pudo reconciliar.')),
  });

  const columns: Column<ReconcileRowV2>[] = [
    {
      id: 'student', header: 'Alumno', sortKey: 'student', hideable: false, minWidth: 170, className: 'font-medium text-ink',
      cell: (r) => <Link to={`/admin/cafeteria/${r.student_id}`} className="hover:text-brand-700">{displayName(r.student_name)}</Link>,
    },
    {
      id: 'state', header: 'Estado',
      cell: (r) => r.error ? <Badge variant="error">Error</Badge>
        : r.in_sync ? <Badge variant="success">En orden</Badge>
        : <Badge variant="warning">Diferencia</Badge>,
    },
    { id: 'drift', header: 'Diferencia', align: 'right', className: 'font-semibold text-ink', cell: (r) => (r.drift !== null ? mxn(r.drift) : '—') },
    { id: 'local', header: 'Saldo local', sortKey: 'local_balance', align: 'right', className: 'text-ink', cell: (r) => mxn(r.local_balance) },
    { id: 'loyverse', header: 'Loyverse', label: 'Saldo en Loyverse', align: 'right', className: 'text-muted', cell: (r) => (r.loyverse_balance !== null ? mxn(r.loyverse_balance) : '—') },
    { id: 'matricula', header: 'Matrícula', sortKey: 'matricula', className: 'text-muted', cell: (r) => r.student_code },
  ];

  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          Compara el saldo local de todos contra los puntos de Loyverse (una sola consulta a Loyverse).
        </p>
        <div className="flex items-center gap-3">
          <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-muted">
            <input
              type="checkbox"
              className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40"
              checked={onlyDrift}
              onChange={(e) => set({ solo: e.target.checked ? null : 'todos', page: null })}
            />
            Solo diferencias
          </label>
          <Button size="sm" loading={isFetching} onClick={() => (started ? refetch() : setStarted(true))}>
            <Scale className="w-3.5 h-3.5" aria-hidden="true" /> Reconciliar
          </Button>
        </div>
      </div>

      {!started ? (
        <EmptyState icon={Scale} title="Ejecute la reconciliación" description="Presione «Reconciliar» para comparar con Loyverse." />
      ) : (
        <>
          {/* Totals of EVERYONE compared, not of this page (owner, 2026-11-25:
              «Solo diferencias» used to say «Todo en orden» on page 1 with a
              difference on another page). */}
          {data && (
            <p className="mb-3 text-sm text-muted" role="status">
              {data.error ? (
                <span className="inline-flex items-center gap-1.5 text-danger">
                  <AlertTriangle className="w-4 h-4" aria-hidden="true" /> No se pudo consultar Loyverse: no se comparó ningún saldo. {data.error}
                </span>
              ) : data.drift_count > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-amber">
                  <AlertTriangle className="w-4 h-4" aria-hidden="true" /> {plural(data.drift_count, 'diferencia', 'diferencias')} en total ({plural(data.checked, 'revisado', 'revisados')}).
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-green-700">
                  <CheckCircle2 className="w-4 h-4" aria-hidden="true" /> Todo en orden: {plural(data.checked, 'revisado', 'revisados')}, sin diferencias.
                </span>
              )}
            </p>
          )}
          <DataTable<ReconcileRowV2>
            tableId="cafeteria-reconcile"
            columns={columns}
            rows={data?.results}
            rowKey={(r) => r.student_id}
            rowLabel={(r) => r.student_name}
            caption="Reconciliación con Loyverse"
            sort={sort}
            onSort={onSort}
            page={page}
            count={total}
            onPage={setPage}
            itemLabel="alumnos"
            isLoading={!data && isFetching}
            isError={isError}
            onRetry={() => refetch()}
            columnControls
            selection={{ selected: selection.selected, onChange: selection.onChange }}
            toolbar={(
              <>
                <InPageHeader slot="lista"><ExportMenu filenamePrefix="reconciliacion_cafeteria" selectedCount={selection.count} fetch={fetchExport} /></InPageHeader>
              <FilterBar
                search={{ placeholder: 'Alumno, matrícula o código Loyverse…', label: 'Buscar en la reconciliación' }}
                selects={[PERSONA_SELECT, { key: 'grado', label: 'Grado', options: GRADE_OPTIONS, allLabel: 'Todos los grados' }]}
              />
              </>
            )}
            bulkBar={(
              <BulkActionBar
                count={selection.count}
                onClear={selection.onClear}
                actions={RECONCILE_ACTIONS}
                onAction={(a) => setPending(a)}
                itemLabel="alumnos"
                gender="m"
              />
            )}
            rowActions={(r) => (!r.error && !r.in_sync ? (
              <Button size="sm" variant="secondary" onClick={() => setToFix(r)} aria-label={`Corregir saldo de ${r.student_name}`}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Corregir
              </Button>
            ) : null)}
            empty={data?.error
              // Nothing was compared: an empty list must not read as «no differences».
              ? { icon: AlertTriangle, title: 'No se comparó ningún saldo', description: 'Loyverse no respondió. Intente de nuevo con «Reconciliar».' }
              : { icon: CheckCircle2, title: 'Sin diferencias', description: 'Ningún alumno tiene diferencias.' }}
          />
        </>
      )}

      <ConfirmDialog
        open={!!toFix}
        onClose={() => setToFix(null)}
        onConfirm={() => toFix && fix.mutate(toFix.student_id)}
        loading={fix.isPending}
        title="Reconciliar con Loyverse"
        confirmLabel="Aplicar ajuste"
        message={toFix
          ? `Se ajustará el saldo de ${toFix.student_name} de ${mxn(toFix.local_balance)} `
            + `a ${mxn(toFix.loyverse_balance ?? '0')} (el valor de Loyverse). `
            + 'Queda registrado en Auditoría y no se notifica a la familia.'
          : ''}
      />
      <BulkConfirmDialog
        open={!!pending}
        onClose={() => setPending(null)}
        action={pending}
        entityLabel="alumnos"
        gender="m"
        ids={selection.ids}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={() => selection.onClear()}
      />
    </Card>
  );
}

// ── Saldo bajo ───────────────────────────────────────────────────────────────
function LowBalanceTab() {
  const fold = useFoldedColumns();
  const { get } = useUrlFilters();
  const [page, setPage] = useUrlPage();
  const [sort, onSort] = useUrlSort();
  const filters = clean({ q: get('q'), grade: get('grado'), group: get('grupo'), tipo: get('persona'), ordering: serializeSort(sort) });
  const { data, isLoading, isError, refetch } = useLowBalanceList({ page, ...filters });
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));
  const exportLow = useLowBalanceExport();
  const fetchExport = exporter((p) => exportLow.mutateAsync(p), filters, selection);

  return (
    <Card className="card--flush-phone">
      {count > 0 && <p className="mb-3 text-sm text-muted">{count} {count === 1 ? 'persona activa' : 'personas activas'} por debajo del umbral.</p>}
      <DataTable<CafeteriaBalance>
        tableId="cafeteria-low-balance"
        columns={balanceColumns('Saldo', fold).map((c) => (c.id === 'threshold' ? { ...c, defaultHidden: false } : c.id === 'balance' ? { ...c, className: 'font-semibold text-amber' } : c))}
        rows={data?.results}
        rowKey={(b) => b.id}
        rowLabel={(b) => b.student.user.full_name}
        caption="Alumnos con saldo bajo"
        sort={sort}
        onSort={onSort}
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="alumnos"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        pinFirstColumn
        selection={selection}
        toolbar={(
          <>
            <InPageHeader slot="lista"><ExportMenu filenamePrefix="saldo_bajo_cafeteria" selectedCount={selection.count} fetch={fetchExport} /></InPageHeader>
          <FilterBar
            search={{ placeholder: 'Alumno, matrícula o correo del tutor…', label: 'Buscar alumnos con saldo bajo' }}
            selects={[{ key: 'grado', label: 'Grado', options: GRADE_OPTIONS, allLabel: 'Todos los grados' }]}
          />
          </>
        )}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            itemLabel="alumnos"
            gender="m"
            exportMenu={<ExportMenu label="Exportar seleccionados" filenamePrefix="saldo_bajo_cafeteria" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
          />
        )}
        empty={{ icon: CheckCircle2, title: 'Ningún alumno con saldo bajo' }}
      />
    </Card>
  );
}

// ── Clientes Loyverse (pupils, staff cards, tests) ───────────────────────────
const CUSTOMER_PAGE_SIZE = 50;

const CUSTOMER_TABS = [{ value: 'nonstudent', label: 'Sin alumno' }, ...options(CUSTOMER_KIND)];

/**
 * The whole Loyverse store, one row per card. Until 2026-09-23 only the cards
 * linked to a pupil existed in the app; every card now has a row, refreshed on
 * each sync pass, including cards Loyverse has since deleted.
 */
function CustomersTab() {
  const { get } = useUrlFilters();
  const [page, setPage] = useUrlPage();
  const [sort, onSort] = useUrlSort();
  const filters = clean({ q: get('q'), kind: get('tipo'), ordering: serializeSort(sort) });
  const [receiptsFor, setReceiptsFor] = useState<LoyverseCustomer | null>(null);
  const { data, isLoading, isError, refetch } = useCustomersList({ page, page_size: CUSTOMER_PAGE_SIZE, ...filters }, LIVE);
  const count = data?.count ?? 0;
  const summary = data?.summary;
  const totalCards = summary ? summary.student + summary.staff + summary.test + summary.other : 0;
  const exportCustomers = useCustomersExport();
  // Cards are keyed by loyverse_id, not by the pk `?ids=` expects, so this
  // list has no selection: "Exportar" sends the current view (filters, q, sort).
  const fetchExport = (fmt: ExportFormat) => exportCustomers.mutateAsync({ ...filters, fmt });

  const columns: Column<LoyverseCustomer>[] = [
    {
      id: 'name', header: 'Nombre', sortKey: 'name', hideable: false, minWidth: 180, className: 'font-medium text-ink',
      cell: (c) => c.student
        ? <Link to={`/admin/cafeteria/${c.student.id}`} className="hover:text-brand-700">{displayName(c.name || c.student.name)}</Link>
        : (c.name || '—'),
    },
    { id: 'code', priority: 'low', header: 'Código', sortKey: 'code', className: 'font-mono text-xs text-muted', cell: (c) => c.customer_code || '—' },
    { id: 'kind', header: 'Tipo', sortKey: 'kind', cell: (c) => <Badge variant={CUSTOMER_KIND[c.kind].variant}>{CUSTOMER_KIND[c.kind].label}</Badge> },
    {
      id: 'state', header: 'Estado',
      cell: (c) => c.missing_since ? <Badge variant="error">Eliminado en Loyverse</Badge> : <Badge variant="success">Activo</Badge>,
    },
    { id: 'points', header: 'Saldo', sortKey: 'points', align: 'right', className: 'font-semibold text-ink', cell: (c) => mxn(c.total_points) },
    // The pupil's purchases from the ledger; a card with no student has none.
    { id: 'spent', priority: 'low', header: 'Consumo', label: 'Consumo registrado', sortKey: 'spent', align: 'right', className: 'text-muted', cell: (c) => (c.consumption == null ? '—' : mxn(c.consumption)) },
    { id: 'last_visit', priority: 'low', header: 'Última visita', sortKey: 'last_visit', className: 'whitespace-nowrap text-muted', cell: (c) => fmtDate(c.last_visit) },
    { id: 'visits', header: 'Visitas', sortKey: 'visits', align: 'right', defaultHidden: true, className: 'text-muted', cell: (c) => c.total_visits },
    { id: 'email', header: 'Correo', defaultHidden: true, truncate: 220, className: 'text-muted', cell: (c) => c.email },
    {
      id: 'receipts', header: 'Compras', align: 'right',
      cell: (c) => c.student
        ? <Link to={`/admin/cafeteria/${c.student.id}`} className="text-xs font-semibold text-brand-700 hover:underline">Ver alumno</Link>
        : (
          <Button size="sm" variant="ghost" onClick={() => setReceiptsFor(c)} aria-label={`Ver compras de ${c.name}`}>
            <Receipt className="h-3.5 w-3.5" aria-hidden="true" /> {c.receipts}
          </Button>
        ),
    },
  ];

  return (
    <Card>
      {summary && (
        <p className="mb-3 text-sm text-muted">
          {plural(totalCards, 'tarjeta', 'tarjetas')} en Loyverse: {plural(summary.student, 'alumno', 'alumnos')}, {summary.staff} de personal,
          {' '}{summary.test} de prueba, {plural(summary.other, 'otra', 'otras')}
          {summary.missing > 0 ? `; ${summary.missing} ya no ${summary.missing === 1 ? 'existe' : 'existen'} en Loyverse.` : '.'}
        </p>
      )}
      <DataTable<LoyverseCustomer>
        tableId="cafeteria-customers"
        columns={columns}
        rows={data?.results}
        rowKey={(c) => c.loyverse_id}
        rowLabel={(c) => c.name || c.customer_code}
        caption="Clientes de Loyverse"
        sort={sort}
        onSort={onSort}
        page={page}
        pageSize={CUSTOMER_PAGE_SIZE}
        count={count}
        onPage={setPage}
        itemLabel="clientes"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        pinFirstColumn
        toolbar={(
          <>
            <InPageHeader slot="lista"><ExportMenu filenamePrefix="clientes_loyverse" fetch={fetchExport} /></InPageHeader>
          <FilterBar
            search={{ placeholder: 'Buscar por nombre, código o correo…', label: 'Buscar cliente de Loyverse' }}
            tabs={{ paramKey: 'tipo', options: CUSTOMER_TABS, allLabel: 'Todos', label: 'Filtrar por tipo' }}
          />
          </>
        )}
        empty={{ icon: Users, title: 'Sin clientes que coincidan', description: 'Las tarjetas se llenan en la siguiente pasada de sincronización (cada 5 minutos).' }}
      />
      <CustomerReceiptsModal customer={receiptsFor} onClose={() => setReceiptsFor(null)} />
    </Card>
  );
}

function CustomerReceiptsModal({ customer, onClose }: { customer: LoyverseCustomer | null; onClose: () => void }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['admin-cafeteria-customer-receipts', customer?.loyverse_id],
    queryFn: async () => (await cafeteriaApi.getLoyverseCustomerReceipts(customer!.loyverse_id)).data,
    enabled: !!customer,
  });
  return (
    <Modal open={!!customer} onClose={onClose} title={customer ? `Compras: ${customer.name}` : 'Compras'} maxWidth={640}>
      {isLoading ? (
        <TableSkeleton />
      ) : isError ? (
        <ErrorState />
      ) : !data?.results.length ? (
        <EmptyState icon={Receipt} title="Sin compras registradas" description="Solo se conservan las compras cobradas al monedero desde que la app empezó a guardarlas." />
      ) : (
        <DataTable
          rows={data.results}
          rowKey={(r) => r.receipt_number}
          columns={[
            { id: 'date', header: 'Fecha', className: 'whitespace-nowrap text-muted', cell: (r) => fmtDate(r.receipt_date) },
            { id: 'receipt', header: 'Recibo', className: 'font-mono text-xs text-subtle', cell: (r) => r.receipt_number },
            { id: 'items', header: 'Artículos', className: 'text-muted', cell: (r) => r.items || '—' },
            { id: 'amount', header: 'Monto', align: 'right', className: 'font-medium text-ink', cell: (r) => `${r.receipt_type === 'REFUND' ? '+' : '−'}${mxn(r.points)}` },
          ]}
        />
      )}
    </Modal>
  );
}
