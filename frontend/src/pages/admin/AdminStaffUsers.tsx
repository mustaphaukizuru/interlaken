import { Fragment, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { UserCog, Plus, KeyRound, Copy, Check, FileUp, UserX, UserCheck, ShieldCheck, ShieldOff, Pencil, History, MailCheck, MailWarning, Coffee } from 'lucide-react';
import toast from 'react-hot-toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { FilterBar } from '@/components/admin/FilterBar';
import { BulkActionBar } from '@/components/admin/BulkActionBar';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { ImportDialog } from '@/components/admin/ImportDialog';
import { RowActionsMenu, type RowMenuItem } from '@/components/admin/RowActionsMenu';
import { AuditTimeline } from '@/components/admin/AuditTimeline';
import { ARCHIVE_ACTION, DELETE_ACTION, RESTORE_ACTION, removalPlanNote } from '@/components/admin/studentActions';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { ErrorState } from '@/components/ui/ErrorState';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { useRowSelection } from '@/hooks/useRowSelection';
import { useDirtyCloseGuard, useReportDirty, valuesDiffer } from '@/hooks/useDirtyCloseGuard';
import { adminKeys } from '@/hooks/queries/keys';
import { STAFF_ENTITY, staffImportApi, useStaffBulk, useStaffExport, useStaffList, type StaffListParams } from '@/hooks/queries/staff';
import { invalidateStudents } from '@/hooks/queries/studentKeys';
import { useAuthStore } from '@/store/authStore';
import { portalApi, type StaffCafeteriaPerson, type StaffUser } from '@/services/api';
import { idsParam, type BulkActionDef, type ExportFormat } from '@/services/dataOps';
import { apiErrorCode, apiErrorMessage, apiErrorStatus, fieldErrorsOrNull } from '@/lib/apiErrors';
import { StaffAccessFields, StaffAccessModal, StaffAccessSummary, type StaffAccess } from '@/components/admin/StaffAccessFields';
import { RemoveConsoleAccessDialog } from '@/components/admin/ConsoleAccess';
import { PUESTOS } from '@/lib/areaCatalog';
import { shortDate } from '@/lib/tableFormat';
import { displayName } from '@/lib/names';

const ROLE: Record<string, string> = { admin: 'Administrador', staff: 'Personal' };
const ROLE_OPTIONS = Object.entries(ROLE).map(([value, label]) => ({ value, label }));
/** Archived accounts are off every other tab; this one lists only them, with Restaurar. */
const ARCHIVED = 'archivadas';
const IMPORT_HEADERS = [{ key: 'correo', required: true }, { key: 'nombre', required: true }, { key: 'apellidos' }, { key: 'rol' }, { key: 'puesto' }];
const DEACTIVATE: BulkActionDef = { name: 'deactivate', label: 'Desactivar', danger: true, icon: UserX, planVerb: 'Se desactivarán' };
const REACTIVATE: BulkActionDef = { name: 'reactivate', label: 'Reactivar', icon: UserCheck, planVerb: 'Se reactivarán' };
const ROW_ACTION_BASE =
  'inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-[36px]';
const ROW_ACTION = `${ROW_ACTION_BASE} text-purple hover:bg-cream-2`;
// One color class each: with both, Tailwind's own order (not the class string) picks the winner.
const ROW_ACTION_DANGER = `${ROW_ACTION_BASE} text-coral-700 hover:bg-coral-50`;

/**
 * /admin/usuarios — staff accounts on the Data Ops UI foundation (BACKLOG P1-H1):
 * search, rol/activo filters in the URL, sort on every column, selection with
 * bulk deactivate / reactivate / archive / restore / delete (per-row guards on
 * the server), export of the view, import = invite many. Each row edits name and
 * email, and its activity panel shows the account's last actions in Auditoría.
 * Archivar takes an account off the list (Archivadas, Restaurar); Eliminar
 * erases an account never used and archives the rest.
 */
export default function AdminStaffUsers() {
  const qc = useQueryClient();
  const me = useAuthStore((s) => s.user);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [toToggle, setToToggle] = useState<StaffUser | null>(null);
  const [toReset, setToReset] = useState<StaffUser | null>(null);
  const [toAccess, setToAccess] = useState<StaffUser | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [confirming, setConfirming] = useState<{ action: BulkActionDef; one?: StaffUser } | null>(null);
  const [toEdit, setToEdit] = useState<StaffUser | null>(null);
  const [toView, setToView] = useState<StaffUser | null>(null);
  // Back to a cafetería-only login (Personal, 2026-11-25).
  const [toRemove, setToRemove] = useState<StaffUser | null>(null);
  const isLg = useMediaQuery('(min-width: 1024px)');

  const [page, setPage] = useUrlPage();
  const { get, set } = useUrlFilters();
  const sort = parseSort(get('orden'));
  const filters: Omit<StaffListParams, 'page'> = {
    q: get('q') || undefined,
    role: get('rol') || undefined,
    active: get('activo') || undefined,
    ordering: serializeSort(sort) || undefined,
  };
  const { data, isLoading, isError, refetch } = useStaffList({ page, ...filters });
  const { data: archivedList } = useStaffList({ page: 1, page_size: 1, active: ARCHIVED });
  const archivedCount = archivedList?.count ?? 0;
  const viewingArchived = filters.active === ARCHIVED;
  const activeTabs = [
    { value: '1', label: 'Activas' },
    { value: '0', label: 'Inactivas' },
    { value: ARCHIVED, label: 'Archivadas', count: archivedCount },
  ];
  const bulkActions = viewingArchived ? [RESTORE_ACTION, DELETE_ACTION] : [DEACTIVATE, REACTIVATE, ARCHIVE_ACTION, DELETE_ACTION];
  const exportStaff = useStaffExport();
  const bulk = useStaffBulk();
  const rows = data?.results;
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));
  const onSort = (next: SortState) => set({ orden: serializeSort(next), page: null });

  const invalidate = () => qc.invalidateQueries({ queryKey: adminKeys.entity(STAFF_ENTITY) });
  const onErr = (e: unknown) => toast.error(apiErrorMessage(e, 'No se pudo guardar.'));
  const patch = useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<Pick<StaffUser, 'role' | 'is_active'>> }) => portalApi.updateStaff(id, data),
    onSuccess: () => { invalidate(); setToToggle(null); toast.success('Actualizado.'); },
    onError: onErr,
  });
  const reset = useMutation({
    mutationFn: (u: StaffUser) => portalApi.resetStaffPassword(u.id).then((r) => ({ user: u, password: r.data.temporary_password })),
    onSuccess: (r) => { setToReset(null); setRevealed(r); },
    onError: onErr,
  });

  const fetchExport = (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    exportStaff.mutateAsync({ ...filters, fmt, ids: selectedOnly && !selection.allMatching ? idsParam(selection.ids) : undefined });

  const columns: Column<StaffUser>[] = [
    {
      id: 'name', header: 'Nombre', sortKey: 'name', hideable: false, minWidth: 180, card: 'title',
      cardCell: (u) => (
        <>
          <button type="button" onClick={() => setToView(u)} aria-label={`Ver la cuenta y la actividad de ${u.full_name || u.email}`}>
            {displayName(u.full_name) || u.email}
          </button>
          {u.id === me?.id && <span className="text-xs font-normal text-subtle"> (usted)</span>}
        </>
      ),
      cell: (u) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setToView(u)}
            className="rounded-sm text-left font-medium text-ink hover:text-purple hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
            aria-label={`Ver la cuenta y la actividad de ${u.full_name || u.email}`}
          >
            {displayName(u.full_name) || u.email}
          </button>
          {u.id === me?.id && <span className="text-xs font-normal text-subtle">(usted)</span>}
          {u.is_superuser && <Badge variant="warning">Superusuario</Badge>}
          {/* The address under the name: the account's identity, without a column of its own. */}
          {u.full_name && <span className="block w-full truncate text-xs text-subtle" title={u.email}>{u.email}</span>}
          {/* Their staff wallet lives on this same login (Personal, 2026-11-25). */}
          {u.has_cafeteria && (
            <span className="inline-flex w-full items-center gap-1 text-xs text-subtle">
              <Coffee className="h-3.5 w-3.5" aria-hidden="true" /> También compra en cafetería
            </span>
          )}
        </span>
      ),
    },
    {
      id: 'is_active', header: 'Estado', sortKey: 'is_active', minWidth: 100, card: 'status',
      cell: (u) => (u.archived_at
        ? <Badge variant="neutral">Archivada</Badge>
        : <Badge variant={u.is_active ? 'success' : 'neutral'}>{u.is_active ? 'Activa' : 'Inactiva'}</Badge>),
    },
    {
      // A chip for everyone (LIVE-CHECK 2026-12-02, C21): a live select changed a
      // role in one click. The role changes in «Editar», after a confirmation.
      id: 'role', header: 'Rol', sortKey: 'role', minWidth: 130, card: 'meta',
      // On a phone the role is plain words, with the address that identifies the
      // account: one badge per card (its state), not three.
      cardCell: (u) => [ROLE[u.role] ?? u.role, u.is_superuser ? 'Superusuario' : '', u.full_name ? u.email : ''].filter(Boolean).join(' · '),
      cell: (u) => <Badge variant={u.role === 'admin' ? 'info' : 'neutral'}>{ROLE[u.role] ?? u.role}</Badge>,
    },
    {
      id: 'access', priority: 'low', header: 'Puesto y áreas', minWidth: 180,
      cell: (u) => <StaffAccessSummary user={u} />,
    },
    {
      id: 'last_login', priority: 'low', header: 'Último acceso', sortKey: 'last_login', minWidth: 120, className: 'whitespace-nowrap text-xs text-subtle', card: 'figure',
      cell: (u) => (u.last_login ? shortDate(u.last_login) : 'Nunca'),
    },
    { id: 'email', header: 'Correo', sortKey: 'email', defaultHidden: true, minWidth: 180, truncate: 240, className: 'text-xs text-subtle', cell: (u) => u.email },
    {
      id: 'date_joined', header: 'Alta', sortKey: 'date_joined', defaultHidden: true, minWidth: 110, className: 'whitespace-nowrap text-xs text-subtle',
      cell: (u) => shortDate(u.date_joined),
    },
    {
      id: 'has_password', header: 'Contraseña', defaultHidden: true, minWidth: 110, className: 'text-xs text-subtle',
      cell: (u) => (u.has_password ? 'Asignada' : 'Sin asignar'),
    },
  ];

  const anyFilter = !!(filters.q || filters.role || filters.active);
  const managed = (u: StaffUser) => !u.is_superuser && u.id !== me?.id;
  const menuItems = (u: StaffUser): RowMenuItem[] => {
    const items: RowMenuItem[] = [{ key: 'activity', label: 'Ver actividad', icon: History, onSelect: () => setToView(u) }];
    if (!managed(u)) return items;
    if (u.archived_at) {
      items.push({ key: 'restore', label: 'Restaurar', icon: RESTORE_ACTION.icon, onSelect: () => setConfirming({ action: RESTORE_ACTION, one: u }) });
    } else {
      // «Puesto y áreas» lives here (was a second visible button): «Editar» stays
      // the one visible action, so the table fits at 1440 px without scrolling.
      if (u.role === 'staff') {
        items.unshift({ key: 'access', label: 'Puesto y áreas', ariaLabel: `Puesto y áreas de ${u.email}`, icon: ShieldCheck, onSelect: () => setToAccess(u) });
      }
      // Admin passwords are never generated by a peer admin (the API refuses with 403):
      // each admin uses their own password flow, a superuser restores lost access.
      if (u.role !== 'admin') {
        items.push({ key: 'password', label: 'Generar contraseña', icon: KeyRound, onSelect: () => setToReset(u) });
      }
      // A staff member who also buys at the cafetería keeps that login: «Desactivar»
      // would take «Mi cafetería» away too, so the console alone goes here.
      if (u.role === 'staff' && u.has_cafeteria) {
        items.push({ key: 'console', label: 'Quitar acceso a la consola', ariaLabel: `Quitar acceso a la consola a ${u.email}`, icon: ShieldOff, onSelect: () => setToRemove(u) });
      }
      items.push(
        { key: 'toggle', label: u.is_active ? 'Desactivar' : 'Reactivar', icon: u.is_active ? UserX : UserCheck, onSelect: () => setToToggle(u) },
        { key: 'archive', label: 'Archivar', icon: ARCHIVE_ACTION.icon, onSelect: () => setConfirming({ action: ARCHIVE_ACTION, one: u }) },
      );
    }
    items.push({ key: 'delete', label: 'Eliminar', icon: DELETE_ACTION.icon, danger: true, onSelect: () => setConfirming({ action: DELETE_ACTION, one: u }) });
    return items;
  };

  return (
    <>
      <PageHeader
        title="Usuarios del personal"
        subtitle="Administradores (todo el portal) y personal con su puesto: Secretaría, Recepción, Cafetería, Admisiones o áreas a la medida. Las cuentas superusuario se gestionan en el panel técnico."
        primary={<Button onClick={() => setInviteOpen(true)}><Plus size={16} aria-hidden="true" /> Invitar</Button>}
        secondary={(
          <>
            <button type="button" className="btn-secondary" onClick={() => setImportOpen(true)}>
              <FileUp size={16} aria-hidden="true" /> Importar
            </button>
            <ExportMenu filenamePrefix="usuarios" selectedCount={selection.count} fetch={fetchExport} />
          </>
        )}
      />
      <Card className="card--flush-phone">
        <DataTable<StaffUser>
          tableId="staff"
          columns={columns}
          rows={rows}
          rowKey={(u) => u.id}
          rowLabel={(u) => u.email}
          caption="Usuarios del personal"
          rowClassName={(u) => (u.is_active ? '' : 'opacity-70')}
          sort={sort}
          onSort={onSort}
          page={page}
          count={count}
          onPage={setPage}
          itemLabel="cuentas"
          isLoading={isLoading}
          isError={isError}
          onRetry={() => refetch()}
          columnControls
          pinFirstColumn
          selection={selection}
          pinActions
          rowActions={(u) => (
            <>
              {/* Every row, own account and superusers included: the dialog says what can change. */}
              <button type="button" className={ROW_ACTION} onClick={() => setToEdit(u)} aria-label={`Editar ${u.email}`}>
                <Pencil className="h-4 w-4" aria-hidden="true" /> Editar
              </button>
              {isLg ? (
                <RowActionsMenu label={`Más acciones para ${u.email}`} items={menuItems(u)} />
              ) : menuItems(u).map((it) => {
                const Icon = it.icon!;
                return (
                  <Fragment key={it.key}>
                    {it.danger && <div role="separator" className="my-0.5 h-px bg-line" />}
                    <button type="button" onClick={it.onSelect} aria-label={it.ariaLabel ?? `${it.label} ${u.email}`}
                      className={`${it.danger ? ROW_ACTION_DANGER : ROW_ACTION} w-full justify-start`}>
                      <Icon className="h-4 w-4" aria-hidden="true" /> {it.label}
                    </button>
                  </Fragment>
                );
              })}
            </>
          )}
          toolbar={(
            <FilterBar
              search={{ placeholder: 'Buscar por nombre o correo…', label: 'Buscar usuarios' }}
              tabs={{ paramKey: 'activo', options: activeTabs, allLabel: 'Todas', label: 'Filtrar por estado' }}
              selects={[{ key: 'rol', label: 'Rol', options: ROLE_OPTIONS, allLabel: 'Todos los roles' }]}
            />
          )}
          bulkBar={(
            <BulkActionBar
              count={selection.count}
              allMatching={selection.allMatching}
              allMatchingCount={count}
              onSelectAllMatching={selection.onSelectAllMatching}
              onClear={selection.onClear}
              itemLabel="cuentas"
              actions={bulkActions}
              inline={4}
              onAction={(action) => setConfirming({ action })}
              busy={bulk.isPending}
              exportMenu={<ExportMenu label="Exportar seleccionadas" filenamePrefix="usuarios" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
            />
          )}
          empty={{
            icon: UserCog,
            title: viewingArchived ? 'No hay cuentas archivadas' : anyFilter ? 'Sin resultados' : 'Sin cuentas',
            description: viewingArchived
              ? 'Las cuentas que archive aparecerán aquí, con la opción de restaurarlas.'
              : anyFilter ? 'Ninguna cuenta coincide con los filtros.' : 'Invite al personal para que aparezca aquí.',
            action: anyFilter ? undefined : <Button size="sm" onClick={() => setInviteOpen(true)}><Plus size={14} aria-hidden="true" /> Invitar</Button>,
          }}
        />
      </Card>

      <InviteModal open={inviteOpen} onClose={() => setInviteOpen(false)} onInvited={(r) => { invalidate(); setRevealed(r); }} />
      <ImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="Invitar personal desde un archivo"
        entity={STAFF_ENTITY}
        api={staffImportApi}
        headers={IMPORT_HEADERS}
        templatePrefix="personal"
        description={<>Una fila por persona. <code>rol</code>: <em>staff</em> (Personal) o <em>admin</em>. <code>puesto</code> (opcional, solo Personal): <em>secretaria</em>, <em>recepcion</em>, <em>cafeteria</em> o <em>admisiones</em> da las áreas de ese puesto. Las cuentas se crean sin contraseña: la persona entra con Google o, si es Personal, usted genera una con «Contraseña» (las cuentas de administrador usan su propio flujo de recuperación).</>}
      />
      <BulkConfirmDialog
        open={!!confirming}
        onClose={() => setConfirming(null)}
        action={confirming?.action ?? null}
        payload={confirming?.action.payload}
        entityLabel="cuentas"
        ids={confirming?.one ? [confirming.one.id] : selection.ids}
        allMatching={confirming?.one ? false : selection.allMatching}
        subject={confirming?.one?.email}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        renderPlan={removalPlanNote(confirming?.action, 'staff')}
        onDone={(r) => { if (!r.failed.length) selection.onClear(); }}
      />
      <EditStaffModal user={toEdit} meId={me?.id} onClose={() => setToEdit(null)} onSaved={invalidate} />
      <StaffActivityModal user={toView} onClose={() => setToView(null)} />

      <ConfirmDialog
        open={!!toToggle}
        onClose={() => setToToggle(null)}
        onConfirm={() => toToggle && patch.mutate({ id: toToggle.id, data: { is_active: !toToggle.is_active } })}
        title={toToggle?.is_active ? 'Desactivar cuenta' : 'Reactivar cuenta'}
        message={toToggle?.is_active
          ? `${toToggle.email} no podrá iniciar sesión y sus sesiones abiertas se cerrarán.${toToggle.has_cafeteria && toToggle.role === 'staff'
            ? ' También perderá «Mi cafetería». Para quitarle solo la consola use «Quitar acceso a la consola».'
            : ''}`
          : `${toToggle?.email} podrá volver a iniciar sesión.`}
        confirmLabel={toToggle?.is_active ? 'Desactivar' : 'Reactivar'}
        loading={patch.isPending}
      />
      <ConfirmDialog
        open={!!toReset}
        onClose={() => setToReset(null)}
        onConfirm={() => toReset && reset.mutate(toReset)}
        title="Generar nueva contraseña"
        message={`Se generará una contraseña temporal para ${toReset?.email ?? ''} y se cerrarán sus sesiones.`}
        confirmLabel="Generar"
        loading={reset.isPending}
      />
      <RevealModal data={revealed} onClose={() => setRevealed(null)} />
      <StaffAccessModal user={toAccess} onClose={() => setToAccess(null)} onSaved={invalidate} />
      <RemoveConsoleAccessDialog
        person={toRemove ? { userId: toRemove.id, name: toRemove.full_name, email: toRemove.email } : null}
        onClose={() => setToRemove(null)}
      />
    </>
  );
}

function InviteModal({ open, onClose, onInvited }: { open: boolean; onClose: () => void; onInvited: (r: Revealed) => void }) {
  const guard = useDirtyCloseGuard(onClose);
  return (
    <>
      <Modal open={open} onClose={guard.requestClose} title="Invitar al personal" maxWidth={520}>
        <InviteForm key={String(open)} onClose={onClose} onCancel={guard.requestClose} onDirty={guard.reportDirty} onInvited={onInvited} />
      </Modal>
      {guard.dialog}
    </>
  );
}

/** The person a 409 `staff_cafeteria_login` names (their address is a staff cafetería login). */
function staffCafeteriaPerson(err: unknown): StaffCafeteriaPerson | null {
  if (apiErrorStatus(err) !== 409 || apiErrorCode(err) !== 'staff_cafeteria_login') return null;
  const person = (err as { response?: { data?: { person?: StaffCafeteriaPerson } } }).response?.data?.person;
  return person && typeof person.id === 'number' ? person : null;
}

const INVITE_START = { email: '', first_name: '', last_name: '', role: 'staff' as StaffUser['role'] };
// A new staff account starts as Secretaría; the admin changes it here.
const ACCESS_START: StaffAccess = { staff_title: PUESTOS[0].label, staff_areas: [...PUESTOS[0].areas] };

function InviteForm({ onClose, onCancel, onDirty, onInvited }: {
  onClose: () => void; onCancel: () => void; onDirty: (dirty: boolean) => void;
  onInvited: (r: Revealed) => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState(INVITE_START);
  const [access, setAccess] = useState<StaffAccess>(ACCESS_START);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  // The address is a staff cafetería login (2026-11-25): offer the console on it.
  const [offer, setOffer] = useState<StaffCafeteriaPerson | null>(null);
  // Areas in any order are the same access.
  const sorted = (a: StaffAccess) => ({ ...a, staff_areas: [...a.staff_areas].sort() });
  useReportDirty(valuesDiffer(form, INVITE_START) || valuesDiffer(sorted(access), sorted(ACCESS_START)), onDirty);
  const invite = useMutation({
    mutationFn: () => portalApi.inviteStaff(form.role === 'staff' ? { ...form, ...access } : form),
    onSuccess: ({ data }) => { onInvited({ user: data, password: data.temporary_password, emailSent: data.invite_email_sent }); onClose(); },
    onError: (e: unknown) => {
      const person = staffCafeteriaPerson(e);
      if (person) { setErrors({}); setOffer(person); return; }
      const f = fieldErrorsOrNull(e);
      if (f && Object.keys(f).length) setErrors(f); else toast.error('No se pudo crear la cuenta.');
    },
  });
  const grant = useMutation({
    mutationFn: (person: StaffCafeteriaPerson) => portalApi.grantConsoleAccess(person.id, access),
    onSuccess: ({ data }, person) => {
      void qc.invalidateQueries({ queryKey: adminKeys.entity(STAFF_ENTITY) });
      void invalidateStudents(qc);
      toast.success(`${person.full_name || person.email} ya puede entrar a la consola.`);
      if (!data.invite_email_sent) {
        toast(`No se pudo enviar el correo de aviso: dígale que entre con «Continuar con Google» usando ${person.email}.`, { duration: 8000 });
      }
      onClose();
    },
    onError: (e: unknown) => toast.error(apiErrorMessage(e, 'No se pudo dar el acceso.')),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (offer) { if (access.staff_areas.length) grant.mutate(offer); return; }
    invite.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <Input label="Correo" type="email" inputMode="email" value={form.email} onChange={(e) => { setOffer(null); setForm({ ...form, email: e.target.value }); }} error={errors.email} required />
      {offer && (
        <div role="status" className="space-y-3 rounded-md border border-purple/20 bg-purple-light px-4 py-3 text-sm text-ink">
          <p>
            <strong>{offer.full_name || offer.email}</strong> ya tiene cuenta de cafetería como personal del colegio
            ({offer.puesto_label}). Puede darle acceso a la consola con esa misma cuenta: conserva su saldo y su
            historial, y entra con «Continuar con Google».
          </p>
          {form.role === 'admin' && (
            <p className="text-xs text-muted">Entrará como Personal con las áreas que elija aquí; después puede hacerla administradora desde esta lista.</p>
          )}
          <StaffAccessFields value={access} onChange={setAccess} idPrefix="offer" />
          {!access.staff_areas.length && <p className="text-xs text-warning">Elija un puesto o al menos un área.</p>}
        </div>
      )}
      {!offer && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input label="Nombre" value={form.first_name} onChange={(e) => setForm({ ...form, first_name: e.target.value })} error={errors.first_name} required />
            <Input label="Apellidos" value={form.last_name} onChange={(e) => setForm({ ...form, last_name: e.target.value })} />
          </div>
          <div>
            <label className="label" htmlFor="st-role">Rol</label>
            <select id="st-role" className="input-field min-h-[44px]" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as StaffUser['role'] })}>
              <option value="staff">Personal (solo las áreas de su puesto)</option>
              <option value="admin">Administrador (todo el portal)</option>
            </select>
          </div>
          {form.role === 'staff' && <StaffAccessFields value={access} onChange={setAccess} idPrefix="invite" />}
          {errors.staff_areas && <p className="text-xs text-coral">{errors.staff_areas}</p>}
          <p className="text-sm text-muted">Le enviaremos un correo con el enlace para entrar, sin la contraseña. La contraseña temporal aparece al crear la cuenta: entréguela en persona.</p>
        </>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="secondary" onClick={onCancel} className="min-h-[44px]">Cancelar</Button>
        {offer ? (
          <Button type="submit" loading={grant.isPending} disabled={!access.staff_areas.length} className="min-h-[44px]">
            <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Dar acceso a la consola
          </Button>
        ) : (
          <Button type="submit" loading={invite.isPending} className="min-h-[44px]"><UserCog className="h-4 w-4" aria-hidden="true" /> Crear cuenta</Button>
        )}
      </div>
    </form>
  );
}

/** A temporary password shown once; `emailSent` only for an invitation (a reset sends no email). */
interface Revealed { user: StaffUser; password: string; emailSent?: boolean }

function RevealModal({ data, onClose }: { data: Revealed | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  if (!data) return null;
  const copy = async () => {
    try { await navigator.clipboard.writeText(data.password); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { toast.error('No se pudo copiar.'); }
  };
  const loginUrl = `${window.location.origin}/login`;
  return (
    <Modal open onClose={onClose} title="Contraseña temporal" maxWidth={460}>
      <p className="text-sm text-muted">Entregue este acceso a <strong className="break-all">{data.user.email}</strong> en persona. No se volverá a mostrar.</p>
      <div className="rounded-md bg-cream/70 p-4 text-center"><code className="select-all break-all font-mono text-xl font-bold text-ink">{data.password}</code></div>
      <p className="text-sm text-muted">Es temporal: la primera vez que entre se le pedirá crear su propia contraseña.</p>
      {data.emailSent === true && (
        <p role="status" className="flex items-start gap-2 rounded-md bg-success-bg px-3 py-2 text-sm text-success">
          <MailCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Le enviamos un correo con el enlace para entrar. El correo no incluye la contraseña.</span>
        </p>
      )}
      {data.emailSent === false && (
        <p role="status" className="flex items-start gap-2 rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">
          <MailWarning className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>No se pudo enviar el correo de bienvenida. La cuenta sí quedó creada: avísele que entre en <span className="break-all font-semibold">{loginUrl}</span> con este correo.</span>
        </p>
      )}
      <Button variant="secondary" className="w-full" onClick={copy}>{copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />} Copiar</Button>
      <Button className="w-full" onClick={onClose}>Listo</Button>
    </Modal>
  );
}

/** What a role means, said once in the edit dialog and in its confirmation. */
const ROLE_MEANS: Record<StaffUser['role'], string> = {
  admin: 'tendrá acceso completo a la consola: el dinero (cafetería y pagos), los usuarios del personal y los ajustes del colegio.',
  staff: 'verá solo las áreas de su puesto: revise su «Puesto y áreas» después del cambio.',
};

/**
 * Name, email and role. The email is also the address the person signs in
 * with through Google. A role never changes in one click (LIVE-CHECK
 * 2026-12-02, C21): saving a new role first asks «¿Cambiar el rol de … de … a
 * …?». The server keeps its own rules (no own role, at least one active admin,
 * superusers only in the technical panel); the dialog says them before asking.
 */
function EditStaffModal({ user, meId, onClose, onSaved }: { user: StaffUser | null; meId?: number; onClose: () => void; onSaved: () => void }) {
  const guard = useDirtyCloseGuard(onClose);
  return (
    <>
      <Modal open={!!user} onClose={guard.requestClose} title="Editar cuenta" maxWidth={480}>
        {user && (user.is_superuser ? (
          <SuperuserNotice user={user} onClose={onClose} />
        ) : (
          <EditStaffForm key={user.id} user={user} own={user.id === meId} onClose={onClose} onCancel={guard.requestClose} onDirty={guard.reportDirty} onSaved={onSaved} />
        ))}
      </Modal>
      {guard.dialog}
    </>
  );
}

/** A superuser row opens the same dialog, read only: the API refuses any change from here. */
function SuperuserNotice({ user, onClose }: { user: StaffUser; onClose: () => void }) {
  return (
    <div className="space-y-4">
      <dl className="grid gap-3 rounded-md bg-cream-2 p-4 text-sm">
        <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Nombre</dt><dd className="mt-0.5 text-ink">{user.full_name || '—'}</dd></div>
        <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Correo</dt><dd className="mt-0.5 break-all text-ink">{user.email}</dd></div>
        <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Rol</dt><dd className="mt-0.5 text-ink">{ROLE[user.role] ?? user.role} · Superusuario</dd></div>
      </dl>
      <p className="text-sm text-muted">Las cuentas superusuario se administran desde el panel técnico: aquí no se pueden cambiar.</p>
      <div className="flex justify-end">
        <Button type="button" onClick={onClose} className="min-h-[44px]">Cerrar</Button>
      </div>
    </div>
  );
}

function EditStaffForm({ user, own, onClose, onCancel, onDirty, onSaved }: {
  user: StaffUser; own: boolean; onClose: () => void; onCancel: () => void; onDirty: (dirty: boolean) => void; onSaved: () => void;
}) {
  const [start] = useState(() => ({ first_name: user.first_name, last_name: user.last_name, email: user.email, role: user.role }));
  const [form, setForm] = useState(start);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  // Saving a new role shows this step first; nothing is sent until «Cambiar rol».
  const [confirmingRole, setConfirmingRole] = useState(false);
  const roleChanged = form.role !== user.role;
  const name = user.full_name || user.email;
  useReportDirty(valuesDiffer(form, start), onDirty);
  const save = useMutation({
    mutationFn: () => {
      const { role, ...rest } = form;
      return portalApi.updateStaff(user.id, roleChanged ? { ...rest, role } : rest);
    },
    onSuccess: () => {
      onSaved();
      toast.success(roleChanged ? `${name} ahora es ${ROLE[form.role] ?? form.role}.` : 'Cuenta actualizada.');
      onClose();
    },
    onError: (e: unknown) => {
      setConfirmingRole(false);
      const f = fieldErrorsOrNull(e);
      if (f && Object.keys(f).length) setErrors(f);
      else toast.error(apiErrorMessage(e, 'No se pudo guardar.'));
    },
  });
  const field = (k: 'first_name' | 'last_name' | 'email') => ({
    value: form[k],
    error: errors[k],
    onChange: (e: { target: { value: string } }) => { setForm({ ...form, [k]: e.target.value }); setErrors({ ...errors, [k]: undefined }); },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!form.first_name.trim()) { setErrors({ first_name: 'Requerido.' }); return; }
    if (roleChanged) { setConfirmingRole(true); return; }
    save.mutate();
  };

  if (confirmingRole) {
    return (
      <div className="space-y-4" role="group" aria-labelledby="role-confirm-title">
        <p id="role-confirm-title" className="font-head text-base font-semibold text-ink">
          ¿Cambiar el rol de {name} de {ROLE[user.role] ?? user.role} a {ROLE[form.role] ?? form.role}?
        </p>
        <p className="text-sm text-muted">{name} {ROLE_MEANS[form.role]}</p>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="secondary" onClick={() => setConfirmingRole(false)} disabled={save.isPending} className="min-h-[44px]">Volver</Button>
          <Button type="button" onClick={() => save.mutate()} loading={save.isPending} className="min-h-[44px]">Cambiar rol</Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label="Nombre" autoComplete="off" required {...field('first_name')} />
        <Input label="Apellidos" autoComplete="off" {...field('last_name')} />
      </div>
      <Input label="Correo" type="email" inputMode="email" autoComplete="off" required hint="También es el correo con el que entra con «Continuar con Google»." {...field('email')} />
      <div>
        <label className="label" htmlFor={`edit-role-${user.id}`}>Rol</label>
        <select
          id={`edit-role-${user.id}`}
          className="input-field min-h-[44px]"
          value={form.role}
          disabled={own}
          aria-describedby={`edit-role-${user.id}-hint`}
          onChange={(e) => setForm({ ...form, role: e.target.value as StaffUser['role'] })}
        >
          <option value="staff">Personal (solo las áreas de su puesto)</option>
          <option value="admin">Administrador (todo el portal)</option>
        </select>
        <p id={`edit-role-${user.id}-hint`} className="mt-1 text-xs text-subtle">
          {own
            ? 'No puede cambiar su propio rol: otro administrador puede hacerlo.'
            : 'Al guardar un rol nuevo se le pedirá confirmarlo.'}
        </p>
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="secondary" onClick={onCancel} className="min-h-[44px]">Cancelar</Button>
        <Button type="submit" loading={save.isPending} className="min-h-[44px]">Guardar cambios</Button>
      </div>
    </form>
  );
}

const fmtDate = (iso?: string | null) => shortDate(iso) || 'Nunca';

/** The account at a glance and what it did lately (Auditoría rows where it is the actor). */
function StaffActivityModal({ user, onClose }: { user: StaffUser | null; onClose: () => void }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['admin', STAFF_ENTITY, 'activity', user?.id],
    queryFn: async () => (await portalApi.getStaffActivity(user!.id)).data,
    enabled: !!user,
  });
  const u = data?.user ?? user;
  return (
    <Modal open={!!user} onClose={onClose} title={u?.full_name || u?.email || 'Cuenta'} maxWidth={560}>
      {u && (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-md bg-cream-2 p-4 text-sm">
          <div className="col-span-2"><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Correo</dt><dd className="mt-0.5 break-all text-ink">{u.email}</dd></div>
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Rol</dt><dd className="mt-0.5 text-ink">{ROLE[u.role] ?? u.role}{u.staff_title ? ` · ${u.staff_title}` : ''}</dd></div>
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Estado</dt><dd className="mt-0.5 text-ink">{u.archived_at ? 'Archivada' : u.is_active ? 'Activa' : 'Inactiva'}</dd></div>
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Último acceso</dt><dd className="mt-0.5 text-ink">{fmtDate(u.last_login)}</dd></div>
          <div><dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Alta</dt><dd className="mt-0.5 text-ink">{fmtDate(u.date_joined)}</dd></div>
        </dl>
      )}
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="font-head text-sm font-semibold text-ink">Actividad reciente</h3>
        {data && data.total_actions > 0 && <span className="text-xs text-subtle">{data.total_actions.toLocaleString('es-MX')} {data.total_actions === 1 ? 'acción' : 'acciones'} en total</span>}
      </div>
      {isLoading ? <LoadingSpinner /> : isError || !data ? <ErrorState onRetry={() => refetch()} /> : (
        <AuditTimeline entries={data.recent} showActor={false} empty="Esta cuenta todavía no ha hecho cambios en el portal." />
      )}
      {data && data.total_actions > data.recent.length && u && (
        <Link to={`/admin/auditoria?actor=${encodeURIComponent(u.email)}`} onClick={onClose} className="inline-flex text-sm font-semibold text-purple hover:underline">
          Ver todas en Auditoría
        </Link>
      )}
    </Modal>
  );
}

