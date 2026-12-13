import { Fragment, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, Copy, Eye, Megaphone, Pencil, Plus, Power, Send, Siren, Trash2 } from 'lucide-react';
import { DeliveryReportModal } from '@/components/admin/DeliveryReportModal';
import toast from 'react-hot-toast';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Input } from '@/components/ui/Input';
import { toLocalInput } from '@/cms/editor/helpers';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { FilterBar } from '@/components/admin/FilterBar';
import { BulkActionBar } from '@/components/admin/BulkActionBar';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { useRowSelection } from '@/hooks/useRowSelection';
import { useDirtyCloseGuard, valuesDiffer } from '@/hooks/useDirtyCloseGuard';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { ANNOUNCEMENTS_ENTITY, useAnnouncementsBulk, useAnnouncementsExport, useAnnouncementsList } from '@/hooks/queries/AdminContentQueries';
import { invalidateEntity } from '@/hooks/queries/keys';
import { PageHeader } from '@/components/layout/PageHeader';
import { useAuthStore } from '@/store/authStore';
import { portalApi, type AnnouncementAttachment, type BulkActionDef } from '@/services/api';
import { idsParam, type ExportFormat } from '@/services/dataOps';
import { apiErrorMessage, fieldErrorsOrNull } from '@/lib/apiErrors';
import { RestrictedAction } from '@/components/admin/RestrictedAction';
import { RowActionsMenu, type RowMenuItem } from '@/components/admin/RowActionsMenu';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { AUDIENCES as AUDIENCE, announcementStatus, audienceMeta, type AdminAnnouncement as Announcement } from '@/lib/status/AdminAnnouncementStatus';
import { shortDateTime } from '@/lib/tableFormat';

const STATE_OPTIONS = [
  { value: '1', label: 'Activos' },
  { value: '0', label: 'Inactivos' },
];

const BULK_ACTIONS: BulkActionDef[] = [
  { name: 'activate', label: 'Activar', planVerb: 'Se activarán', icon: Power },
  { name: 'deactivate', label: 'Desactivar (archivar)', planVerb: 'Se desactivarán', icon: Archive },
  { name: 'duplicate', label: 'Duplicar', planVerb: 'Se duplicarán como borrador', icon: Copy },
  { name: 'delete', label: 'Eliminar no enviados', planVerb: 'Se eliminarán', danger: true, icon: Trash2 },
];

/** What families actually receive (portal/services.fanout_announcement): an
 *  in-app notification plus email/push with the title and this many characters
 *  of the message. The portal has no comunicados page any more (bitácora
 *  punto 10), so attachments and «Enterado» never reach families. */
const DELIVERED_CHARS = 280;

const isFuture = (iso?: string | null) => !!iso && new Date(iso).getTime() > Date.now();

const ROW_ACTION_BASE =
  'inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-[36px]';
const ROW_ACTION = `${ROW_ACTION_BASE} text-purple hover:bg-cream-2`;
// One color class each: with both, Tailwind's own order (not the class string) picks the winner.
const ROW_ACTION_DANGER = `${ROW_ACTION_BASE} text-coral-700 hover:bg-coral-50`;

const EMPTY = { title: '', body: '', audience: 'all', is_active: true, push_enabled: true, show_on_site: false, site_until: null as string | null, site_link: '', publish_at: null as string | null, requires_ack: false, attachments: [] as AnnouncementAttachment[] };
const EMPTY_ALERT = { title: '', message: '', audience: 'parents', whatsapp: false };

export default function AdminAnnouncements() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Announcement | null>(null);
  const [form, setForm] = useState<typeof EMPTY>(EMPTY);
  /** The composer's values when it opened: closing asks only if they changed. */
  const [formStart, setFormStart] = useState<typeof EMPTY>(EMPTY);
  // ?nuevo=1 deep link from the header quick actions (P1-E8).
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get('nuevo') === '1');
  const [toDelete, setToDelete] = useState<Announcement | null>(null);
  const [report, setReport] = useState<Pick<Announcement, 'id' | 'title'> | null>(null);
  const [alertOpen, setAlertOpen] = useState(false);
  // The emergency broadcast (every family, every channel) is admin-only;
  // Comunicados staff write regular notices.
  const canBroadcast = useAuthStore((s) => s.user?.role === 'admin');
  const isLg = useMediaQuery('(min-width: 1024px)');
  const [alertForm, setAlertForm] = useState(EMPTY_ALERT);
  const [alertConfirm, setAlertConfirm] = useState(false);
  const [toActivate, setToActivate] = useState<Announcement | null>(null);
  // «Publicar» that sends right away asks once more (portal, email and push to
  // the whole audience cannot be taken back).
  const [confirmSend, setConfirmSend] = useState(false);
  // Server validation next to its field (title, body, site_link, publish_at…),
  // not a toast that disappears (UX Phase 7). `form` = a message for no field.
  const [formErrors, setFormErrors] = useState<Record<string, string | undefined>>({});
  const setField = <K extends keyof typeof EMPTY>(k: K, v: (typeof EMPTY)[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setFormErrors((e) => (e[k as string] || e.form ? { ...e, [k as string]: undefined, form: undefined } : e));
  };
  // Focus lands on «Volver»: a stray Enter never sends to the whole audience.
  const backFromSendRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (confirmSend) backFromSendRef.current?.focus(); }, [confirmSend]);

  const [page, setPage] = useUrlPage();
  const { get, set } = useUrlFilters();
  const sort = parseSort(get('orden'));
  const filters = {
    q: get('q') || undefined,
    active: get('estado') || undefined,
    audience: get('audiencia') || undefined,
    scheduled: get('programado') || undefined,
    from: get('desde') || undefined,
    to: get('hasta') || undefined,
    ordering: serializeSort(sort) || undefined,
  };
  const { data: paged, isLoading, isError, refetch } = useAnnouncementsList({ page, ...filters });
  const exportAnnouncements = useAnnouncementsExport();
  const bulk = useAnnouncementsBulk();
  const rows = paged?.results;
  const count = paged?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));
  const [bulkAction, setBulkAction] = useState<BulkActionDef | null>(null);

  const invalidate = () => invalidateEntity(qc, ANNOUNCEMENTS_ENTITY);
  const fetchExport = (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    exportAnnouncements.mutateAsync({ ...filters, fmt, ids: selectedOnly && !selection.allMatching ? idsParam(selection.ids) : undefined });

  // Publishing sends to the whole audience: one request at a time, even for
  // a double click before the button shows it is busy.
  const onceSave = useSingleFlight();
  const onceBroadcast = useSingleFlight();
  const save = useMutation({
    mutationFn: async () => {
      if (editing) {
        await portalApi.adminUpdateAnnouncement(editing.id, form);
      } else {
        await portalApi.adminCreateAnnouncement(form);
      }
    },
    onSuccess: () => {
      void invalidate();
      toast.success(saveToast(editing, form));
      setConfirmSend(false);
      setOpen(false);
    },
    onError: (e: unknown) => {
      setConfirmSend(false);
      const fields = fieldErrorsOrNull(e);
      const { detail, non_field_errors: nonField, ...byField } = fields ?? {};
      setFormErrors(Object.keys(byField).length || detail || nonField
        ? { ...byField, form: detail ?? nonField }
        : { form: 'No se pudo guardar el comunicado.' });
    },
  });
  const sendsNow = sendsOnSave(editing, form);
  const recipients = useQuery({
    queryKey: ['announcement-recipient-count', form.audience],
    queryFn: async () => (await portalApi.getAnnouncementRecipientCount(form.audience)).data,
    staleTime: 60_000,
    enabled: open && sendsNow,
  });

  const toggleActive = useMutation({
    mutationFn: (a: Announcement) => portalApi.adminUpdateAnnouncement(a.id, { is_active: !a.is_active }),
    onSuccess: (_res, a) => {
      void invalidate();
      setToActivate(null);
      if (a.is_active) toast.success('Comunicado desactivado.');
      else if (isFuture(a.publish_at)) toast.success(`Comunicado activado: se enviará el ${shortDateTime(a.publish_at)}.`);
      else toast.success(a.fanout_at ? 'Comunicado activado (ya se había enviado; no se reenvía).' : 'Comunicado activado y enviado.');
    },
    onError: (e: unknown) => { setToActivate(null); toast.error(apiErrorMessage(e, 'No se pudo cambiar el estado.')); },
  });

  const remove = useMutation({
    mutationFn: (id: number) => portalApi.adminDeleteAnnouncement(id),
    onSuccess: () => { void invalidate(); toast.success('Comunicado eliminado.'); setToDelete(null); },
    onError: (e: unknown) => { toast.error(apiErrorMessage(e, 'No se pudo eliminar.')); setToDelete(null); },
  });

  const broadcast = useMutation({
    mutationFn: (body: Parameters<typeof portalApi.adminEmergencyBroadcast>[0]) => portalApi.adminEmergencyBroadcast(body),
    onSuccess: (resp, sent) => {
      const d = resp.data;
      void invalidate();
      setAlertOpen(false);
      setAlertConfirm(false);
      setAlertForm(EMPTY_ALERT);
      toast.success(
        `Aviso urgente enviado: ${d.notified} notificados` +
          (d.dispatched ? `, ${d.dispatched} por correo/push` : '') +
          '.' +
          // The WhatsApp blast is only recorded here and goes out in the
          // background: the delivery report opens and follows it.
          (d.whatsapp_queued ? ` Enviando WhatsApp a ${d.whatsapp_queued} contacto${d.whatsapp_queued === 1 ? '' : 's'}…` : ''),
      );
      if (sent.whatsapp && !d.whatsapp_configured) {
        toast.error('WhatsApp no configurado: no se envió por WhatsApp.');
      } else if (sent.whatsapp && !d.whatsapp_queued) {
        toast('Ningún destinatario tiene WhatsApp registrado.');
      }
      if (d.whatsapp_queued) setReport({ id: d.announcement_id, title: sent.title });
    },
    onError: (e: unknown) => toast.error(apiErrorMessage(e, 'No se pudo enviar el aviso urgente.')),
  });

  const openNew = () => { setEditing(null); setForm(EMPTY); setFormStart(EMPTY); setFormErrors({}); setConfirmSend(false); setOpen(true); };

  // Command-palette deep link: /admin/comunicados?nuevo=1 opens the composer
  // (same modal, same validations) and consumes the param.
  // ?emergencia=1 (header quick action «Emergencia (a todos)») opens the
  // urgent-notice modal instead.
  const [searchParams, setSearchParams] = useSearchParams();
  const wantsNew = searchParams.get('nuevo');
  const wantsAlert = searchParams.get('emergencia');
  useEffect(() => {
    if (!wantsNew && !wantsAlert) return;
    // Suppressed: one-shot URL command — the param is external navigation
    // state consumed (deleted) right after, so the composer state cannot be
    // derived from it and the setState cannot cascade.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (wantsAlert && canBroadcast) setAlertOpen(true);
    else openNew();
    /* eslint-enable react-hooks/set-state-in-effect */
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('nuevo');
      next.delete('emergencia');
      return next;
    }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsNew, wantsAlert]);

  const openEdit = (a: Announcement) => {
    setEditing(a);
    const start = {
      title: a.title, body: a.body, audience: a.audience,
      is_active: a.is_active, push_enabled: a.push_enabled ?? true,
      show_on_site: a.show_on_site ?? false, site_until: a.site_until ?? null, site_link: a.site_link ?? '',
      publish_at: a.publish_at ?? null, requires_ack: a.requires_ack ?? false, attachments: a.attachments ?? [],
    };
    setForm(start);
    setFormStart(start);
    setFormErrors({});
    setConfirmSend(false);
    setOpen(true);
  };
  const openAlert = () => {
    setAlertForm(EMPTY_ALERT);
    setAlertConfirm(false);
    setAlertOpen(true);
  };
  // Closing either dialog with something typed asks first; a successful
  // save or send closes it directly.
  const composerGuard = useDirtyCloseGuard(() => { setOpen(false); setConfirmSend(false); }, open && valuesDiffer(form, formStart));
  const alertGuard = useDirtyCloseGuard(() => { setAlertOpen(false); setAlertConfirm(false); }, alertOpen && valuesDiffer(alertForm, EMPTY_ALERT));

  const columns: Column<Announcement>[] = [
    {
      id: 'title', header: 'Comunicado', sortKey: 'title', hideable: false, minWidth: 240, card: 'title',
      cardCell: (a) => (
        <>
          <span className={a.is_active ? undefined : 'text-subtle'}>{a.title}</span>
          <span className="mt-0.5 block line-clamp-2 text-sm font-normal text-muted">{a.body}</span>
        </>
      ),
      cell: (a) => (
        <div className="min-w-0">
          <p className={`font-semibold ${a.is_active ? 'text-ink' : 'text-subtle'}`}>{a.title}</p>
          <p className="line-clamp-1 text-xs text-muted">{a.body}</p>
        </div>
      ),
    },
    { id: 'status', header: 'Estado', sortKey: 'active', minWidth: 110, card: 'status', cell: (a) => { const s = announcementStatus(a); return <Badge variant={s.variant}>{s.label}</Badge>; } },
    { id: 'audience', header: 'Dirigido a', sortKey: 'audience', minWidth: 110, card: 'meta', cardCell: (a) => `Para: ${audienceMeta(a.audience).label}`, cell: (a) => { const m = audienceMeta(a.audience); return <Badge variant={m.variant}>{m.label}</Badge>; } },
    { id: 'created', priority: 'low', header: 'Creado', sortKey: 'created', minWidth: 150, className: 'whitespace-nowrap text-xs text-muted', card: 'meta', cell: (a) => shortDateTime(a.created_at) },
    { id: 'publish_at', header: 'Programado', sortKey: 'publish_at', minWidth: 150, defaultHidden: true, className: 'whitespace-nowrap text-xs text-muted', cell: (a) => shortDateTime(a.publish_at) || '—' },
    {
      id: 'reads', priority: 'low', header: 'Leídos', sortKey: 'reads', align: 'right', minWidth: 90, className: 'tabular-nums text-muted', card: 'figure', cardCell: (a) => a.read_count,
      cell: (a) => <span className="inline-flex items-center gap-1"><Eye className="h-3 w-3" aria-hidden="true" /> {a.read_count} leídos</span>,
    },
    { id: 'author', header: 'Autor', minWidth: 130, defaultHidden: true, className: 'text-xs text-muted', cell: (a) => a.created_by_name || '—' },
  ];

  // «Editar» is the one visible action (LIVE-CHECK 2026-12-02, C22); the rest
  // live in «⋯» with their names: the paper plane was «Ver entrega» without a
  // word, and «Desactivar» sat at full weight on every row.
  const menuItems = (a: Announcement): RowMenuItem[] => {
    const busy = toggleActive.isPending && toggleActive.variables?.id === a.id;
    const items: RowMenuItem[] = [
      { key: 'report', label: 'Ver entrega', ariaLabel: `Ver entrega del comunicado «${a.title}»`, icon: Send, onSelect: () => setReport(a) },
      {
        key: 'toggle',
        label: busy ? 'Guardando…' : a.is_active ? 'Desactivar' : 'Activar',
        ariaLabel: `${a.is_active ? 'Desactivar' : 'Activar'} el comunicado «${a.title}»`,
        icon: a.is_active ? Archive : Power,
        onSelect: () => { if (!busy) { if (a.is_active) toggleActive.mutate(a); else setToActivate(a); } },
      },
    ];
    // A comunicado already sent cannot be deleted (the server refuses):
    // «Desactivar» archives it (QA 2026-11-24).
    if (!a.fanout_at) {
      items.push({ key: 'delete', label: 'Eliminar', ariaLabel: `Eliminar el comunicado «${a.title}»`, icon: Trash2, danger: true, onSelect: () => setToDelete(a) });
    }
    return items;
  };

  return (
    <>
      <PageHeader
        title="Comunicados"
        subtitle="Publica avisos para las familias, alumnos y personal."
        primary={<Button onClick={openNew}><Plus className="h-4 w-4" aria-hidden="true" /> Nuevo comunicado</Button>}
        secondary={(
          <>
            {/* Outlined in coral: reachable, but «Nuevo comunicado» stays the one filled button (C22). */}
            {canBroadcast ? (
              <button type="button" onClick={openAlert} className="btn-secondary border-coral-600 text-coral-700 hover:border-coral-700 hover:bg-coral-50 hover:text-coral-700">
                <Siren className="h-4 w-4" aria-hidden="true" /> Aviso urgente
              </button>
            ) : (
              <RestrictedAction reason="Solo administradores">
                <Siren size={16} aria-hidden="true" /> Aviso urgente
              </RestrictedAction>
            )}
            <ExportMenu formats={['csv', 'xlsx']} filenamePrefix="comunicados" selectedCount={selection.count} fetch={fetchExport} />
          </>
        )}
      />

      <Card className="card--flush-phone">
        <DataTable<Announcement>
          tableId="announcements"
          columns={columns}
          rows={rows}
          rowKey={(a) => a.id}
          rowLabel={(a) => `comunicado ${a.title}`}
          caption="Comunicados"
          sort={sort}
          onSort={(next: SortState) => set({ orden: serializeSort(next), page: null })}
          page={page}
          count={count}
          onPage={setPage}
          itemLabel="comunicados"
          isLoading={isLoading}
          isError={isError}
          onRetry={() => refetch()}
          columnControls
          resizable
          pinFirstColumn
          selection={selection}
          rowActions={(a) => (
            <>
              <button type="button" onClick={() => openEdit(a)} aria-label={`Editar el comunicado «${a.title}»`} className={ROW_ACTION}>
                <Pencil className="h-4 w-4" aria-hidden="true" /> Editar
              </button>
              {isLg ? (
                <RowActionsMenu label={`Más acciones para el comunicado «${a.title}»`} items={menuItems(a)} />
              ) : menuItems(a).map((it) => {
                const Icon = it.icon!;
                return (
                  <Fragment key={it.key}>
                    {it.danger && <div role="separator" className="my-0.5 h-px bg-line" />}
                    <button type="button" onClick={it.onSelect} aria-label={it.ariaLabel}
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
              search={{ placeholder: 'Título o mensaje…', label: 'Buscar comunicados' }}
              tabs={{ paramKey: 'estado', options: STATE_OPTIONS, allLabel: 'Todos', label: 'Filtrar por estado' }}
              selects={[
                { key: 'audiencia', label: 'Dirigido a', options: AUDIENCE.map(({ value, label }) => ({ value, label })), allLabel: 'Todas las audiencias' },
                { key: 'programado', label: 'Programación', options: [{ value: '1', label: 'Programados' }, { value: '0', label: 'Ya enviados o inmediatos' }], allLabel: 'Con o sin programación' },
              ]}
              dateRange={{ idPrefix: 'comunicados' }}
            />
          )}
          bulkBar={(
            <BulkActionBar
              count={selection.count}
              allMatching={selection.allMatching}
              allMatchingCount={count}
              onSelectAllMatching={selection.onSelectAllMatching}
              onClear={selection.onClear}
              actions={BULK_ACTIONS}
              onAction={setBulkAction}
              itemLabel="comunicados"
              gender="m"
              exportMenu={<ExportMenu label="Exportar seleccionados" formats={['csv', 'xlsx']} filenamePrefix="comunicados" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
            />
          )}
          empty={{
            icon: Megaphone,
            title: 'Sin comunicados',
            description: 'Los avisos que publiques aparecerán aquí. Las familias los reciben como notificación en su portal y por correo.',
            action: <Button size="sm" onClick={openNew}><Plus className="h-4 w-4" /> Nuevo comunicado</Button>,
          }}
        />
      </Card>

      <BulkConfirmDialog
        open={!!bulkAction}
        onClose={() => setBulkAction(null)}
        action={bulkAction}
        entityLabel="comunicados"
        gender="m"
        ids={selection.ids}
        allMatching={selection.allMatching}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={() => selection.onClear()}
      />

      {/* Composer */}
      <Modal open={open} onClose={composerGuard.requestClose} title={editing ? 'Editar comunicado' : 'Nuevo comunicado'} maxWidth={520}>
        <div className="space-y-4">
          <Input label="Título" value={form.title} onChange={(e) => setField('title', e.target.value)} placeholder="Ej. Suspensión de clases" error={formErrors.title} />
          <div>
            <label htmlFor="ann-body" className="label">Mensaje</label>
            <textarea id="ann-body" className={`input-field min-h-[110px] resize-none ${formErrors.body ? 'border-coral-400' : ''}`} value={form.body}
              aria-describedby={formErrors.body ? 'ann-body-error ann-body-hint' : 'ann-body-hint'} aria-invalid={formErrors.body ? true : undefined}
              onChange={(e) => setField('body', e.target.value)} placeholder="Escribe el comunicado…" />
            {formErrors.body && <p id="ann-body-error" className="mt-1.5 text-xs text-danger">{formErrors.body}</p>}
            <p id="ann-body-hint" className={`mt-1 text-xs ${form.body.length > DELIVERED_CHARS ? 'text-coral-600' : 'text-subtle'}`}>
              {form.body.length}/{DELIVERED_CHARS} caracteres.
              {form.body.length > DELIVERED_CHARS && ` Las familias solo reciben los primeros ${DELIVERED_CHARS} en la notificación y el correo; resuma o agregue un enlace.`}
            </p>
          </div>
          <div>
            <label htmlFor="ann-audience" className="label">Dirigido a</label>
            <select id="ann-audience" className="input-field" value={form.audience}
              aria-invalid={formErrors.audience ? true : undefined} aria-describedby={formErrors.audience ? 'ann-audience-error' : undefined}
              onChange={(e) => setField('audience', e.target.value)}>
              {AUDIENCE.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            {formErrors.audience && <p id="ann-audience-error" className="mt-1.5 text-xs text-danger">{formErrors.audience}</p>}
            <RecipientCountHint audience={form.audience} />
          </div>
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={form.is_active} onChange={(e) => setForm((f) => ({ ...f, is_active: e.target.checked }))}
              className="h-4 w-4 rounded-sm border-line text-purple focus-visible:ring-2 focus-visible:ring-purple/40" />
            Publicado (se envía a la audiencia al guardar o en la fecha programada)
          </label>
          <p className="rounded-sm bg-cream-2 px-3 py-2 text-xs text-muted">
            Las familias lo reciben como notificación en «Notificaciones» de su portal, por correo y, si lo activa, por push.
            El portal ya no tiene una sección de comunicados, así que no se envían adjuntos ni se pide «Enterado».
          </p>
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={form.push_enabled} onChange={(e) => setForm((f) => ({ ...f, push_enabled: e.target.checked }))}
              className="h-4 w-4 rounded-sm border-line text-purple focus-visible:ring-2 focus-visible:ring-purple/40" />
            Enviar notificación push a los dispositivos suscritos
          </label>
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={form.show_on_site} onChange={(e) => setForm((f) => ({ ...f, show_on_site: e.target.checked }))}
              className="h-4 w-4 rounded-sm border-line text-purple focus-visible:ring-2 focus-visible:ring-purple/40" />
            Publicar en el sitio público (franja de aviso arriba del encabezado)
          </label>
          {form.show_on_site && form.audience === 'staff' && (
            <p role="note" className="rounded-sm bg-warning-bg px-3 py-2 text-xs text-ink">
              Este comunicado es para el personal, pero la franja del sitio público la ve cualquier visitante.
              Desmarque «Publicar en el sitio público» si es solo para el personal.
            </p>
          )}
          {form.show_on_site && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input label="Mostrar hasta (opcional)" type="date" value={form.site_until ?? ''} onChange={(e) => setField('site_until', e.target.value || null)} error={formErrors.site_until} />
              <Input label="Enlace «Ver más» (opcional)" value={form.site_link} onChange={(e) => setField('site_link', e.target.value)} placeholder="/admisiones" error={formErrors.site_link} />
            </div>
          )}
          {/* «Pedir Enterado» and attachments are not offered: no family channel
              delivers them since the portal comunicados page was retired. */}
          <Input label="Programar envío (opcional)" type="datetime-local" value={toLocalInput(form.publish_at)} onChange={(e) => setField('publish_at', e.target.value ? new Date(e.target.value).toISOString() : null)} hint="Vacío = se envía al publicar." error={formErrors.publish_at} />
          {formErrors.form && (
            <p role="alert" className="rounded-sm bg-danger-bg px-3 py-2 text-sm text-danger">{formErrors.form}</p>
          )}
          {confirmSend && sendsNow ? (
            <div role="alertdialog" aria-labelledby="ann-send-title" aria-describedby="ann-send-desc"
              className="space-y-3 rounded-sm bg-warning-bg p-3">
              <p id="ann-send-title" className="text-sm font-semibold text-ink">¿Enviar ahora?</p>
              <p id="ann-send-desc" className="text-sm text-muted">
                «{form.title.trim()}» se enviará ahora a: {audienceMeta(form.audience).label.toLowerCase()}
                {recipients.data ? ` (~${recipients.data.count} ${recipientNoun(form.audience, recipients.data.count)})` : ''}
                , por notificación en el portal{form.push_enabled ? ', correo y push' : ' y correo'}. No se puede deshacer.
              </p>
              <div className="flex justify-end gap-2">
                <Button ref={backFromSendRef} variant="secondary" onClick={() => setConfirmSend(false)} disabled={save.isPending}>Volver</Button>
                <Button onClick={() => onceSave(() => save.mutateAsync())} loading={save.isPending}>Enviar ahora</Button>
              </div>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={composerGuard.requestClose}>Cancelar</Button>
              <Button
                onClick={() => (sendsNow ? setConfirmSend(true) : onceSave(() => save.mutateAsync()))}
                loading={save.isPending}
                disabled={!form.title.trim() || !form.body.trim()}
              >
                {editing ? 'Guardar' : !form.is_active ? 'Guardar borrador' : isFuture(form.publish_at) ? 'Programar' : 'Publicar'}
              </Button>
            </div>
          )}
        </div>
      </Modal>

      {composerGuard.dialog}

      <Modal
        open={alertOpen}
        onClose={alertGuard.requestClose}
        title="Aviso urgente"
        maxWidth={520}
      >
        <div className="space-y-4">
          <p className="rounded-sm bg-danger-bg px-3 py-2 text-sm text-ink">
            Se creará un comunicado y se notificará de inmediato (app + primer lote de correo/push).
            Los demás correos y avisos push salen solos en los minutos siguientes. Use solo para contingencias reales.
          </p>
          <Input
            label="Título"
            value={alertForm.title}
            onChange={(e) => setAlertForm((f) => ({ ...f, title: e.target.value }))}
            placeholder="Ej. Suspensión de clases mañana"
          />
          <div>
            <label htmlFor="alert-body" className="label">Mensaje</label>
            <textarea
              id="alert-body"
              className="input-field min-h-[110px] resize-none"
              value={alertForm.message}
              onChange={(e) => setAlertForm((f) => ({ ...f, message: e.target.value }))}
              placeholder="Detalle claro de la contingencia y qué deben hacer las familias…"
            />
          </div>
          <div>
            <label htmlFor="alert-audience" className="label">Dirigido a</label>
            <select
              id="alert-audience"
              className="input-field"
              value={alertForm.audience}
              onChange={(e) => setAlertForm((f) => ({ ...f, audience: e.target.value }))}
            >
              {AUDIENCE.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            <RecipientCountHint audience={alertForm.audience} />
          </div>
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-muted">
            <input
              type="checkbox"
              checked={alertForm.whatsapp}
              onChange={(e) => setAlertForm((f) => ({ ...f, whatsapp: e.target.checked }))}
              className="h-4 w-4 rounded-sm border-line text-purple focus-visible:ring-2 focus-visible:ring-purple/40"
            />
            También WhatsApp (solo números registrados, uno por número; requiere que la cuenta de WhatsApp del colegio esté conectada). Se envía en segundo plano y el avance se ve en «Entrega».
          </label>
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-ink">
            <input
              type="checkbox"
              checked={alertConfirm}
              onChange={(e) => setAlertConfirm(e.target.checked)}
              className="h-4 w-4 rounded-sm border-line text-pink focus-visible:ring-2 focus-visible:ring-pink/40"
            />
            Confirmo que este aviso es urgente y debe enviarse ahora a la audiencia seleccionada.
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={alertGuard.requestClose}>
              Cancelar
            </Button>
            <Button
              variant="danger"
              onClick={() => onceBroadcast(() => broadcast.mutateAsync({
                title: alertForm.title.trim(),
                message: alertForm.message.trim(),
                audience: alertForm.audience,
                whatsapp: alertForm.whatsapp,
              }))}
              loading={broadcast.isPending}
              disabled={
                !alertConfirm
                || !alertForm.title.trim()
                || !alertForm.message.trim()
                || broadcast.isPending
              }
            >
              Enviar aviso urgente
            </Button>
          </div>
        </div>
      </Modal>

      {alertGuard.dialog}

      <DeliveryReportModal announcementId={report?.id ?? null} title={report?.title} onClose={() => setReport(null)} />

      <ConfirmDialog
        open={!!toActivate}
        onClose={() => setToActivate(null)}
        onConfirm={() => toActivate && toggleActive.mutate(toActivate)}
        title="Activar comunicado"
        message={activateMessage(toActivate)}
        confirmLabel={toActivate && !toActivate.fanout_at && !isFuture(toActivate.publish_at) ? 'Activar y enviar' : 'Activar'}
        loading={toggleActive.isPending}
      />

      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && remove.mutate(toDelete.id)}
        title="Eliminar comunicado"
        message={`Se eliminará "${toDelete?.title}" de forma permanente. Solo se pueden eliminar comunicados que aún no se enviaron; los enviados se desactivan para archivarlos.`}
        confirmLabel="Eliminar"
        loading={remove.isPending}
      />
    </>
  );
}

/** True when saving the composer sends the comunicado right away (what the toast calls «publicado y enviado»). */
function sendsOnSave(editing: Announcement | null, form: typeof EMPTY): boolean {
  if (!form.is_active || isFuture(form.publish_at)) return false;
  return !editing || (!editing.is_active && !editing.fanout_at);
}

function saveToast(editing: Announcement | null, form: typeof EMPTY): string {
  if (!form.is_active) return editing ? 'Comunicado guardado como inactivo (no se envía).' : 'Borrador guardado (no se envía hasta activarlo).';
  if (isFuture(form.publish_at)) return `Comunicado programado: se enviará el ${shortDateTime(form.publish_at)}.`;
  if (!editing || (!editing.is_active && !editing.fanout_at)) return 'Comunicado publicado y enviado.';
  return editing.fanout_at ? 'Comunicado actualizado (los cambios no se reenvían).' : 'Comunicado actualizado.';
}

function activateMessage(a: Announcement | null): string {
  if (!a) return '';
  const who = audienceMeta(a.audience).label.toLowerCase();
  if (isFuture(a.publish_at)) return `«${a.title}» se enviará a: ${who}, el ${shortDateTime(a.publish_at)}.`;
  if (a.fanout_at) return `«${a.title}» ya se envió el ${shortDateTime(a.fanout_at)}; activarlo no lo reenvía.`;
  return `«${a.title}» se enviará ahora a: ${who} (notificación en el portal, correo y push si está activado). No se puede deshacer.`;
}

/** The server counts active accounts, not families (QA 2026-11-24: «~22 familia(s)»). */
function recipientNoun(audience: string, count: number): string {
  const one = count === 1;
  if (audience === 'staff') return one ? 'cuenta del personal' : 'cuentas del personal';
  return one ? 'cuenta' : 'cuentas';
}

/** Audience-size preview: how many active accounts publish would notify. */
function RecipientCountHint({ audience }: { audience: string }) {
  const { data } = useQuery({
    queryKey: ['announcement-recipient-count', audience],
    queryFn: async () => (await portalApi.getAnnouncementRecipientCount(audience)).data,
    staleTime: 60_000,
  });
  if (!data) return null;
  return (
    <p className="mt-1.5 text-xs text-subtle">
      Se notificará a ~{data.count} {recipientNoun(audience, data.count)}.
    </p>
  );
}
