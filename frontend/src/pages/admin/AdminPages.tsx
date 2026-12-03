import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, EyeOff, FileText, History, Pencil, Plus, Send, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { ErrorState } from '@/components/ui/ErrorState';
import { ListSkeleton } from '@/components/ui/ListSkeleton';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { FilterBar } from '@/components/admin/FilterBar';
import { BulkActionBar } from '@/components/admin/BulkActionBar';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { useUrlFilters } from '@/hooks/useUrlFilters';
import { useRowSelection } from '@/hooks/useRowSelection';
import { PAGES_ENTITY, usePagesBulk, usePagesExport } from '@/hooks/queries/AdminContentQueries';
import { adminKeys, invalidateEntity } from '@/hooks/queries/keys';
import { pagesAdminApi } from '@/services/AdminContentApi';
import { contentApi, type BulkActionDef, type CmsPageAdmin } from '@/services/api';
import { idsParam, type ExportFormat } from '@/services/dataOps';
import { apiFieldErrors } from '@/lib/apiErrors';
import { toPaged } from '@/lib/pagination';
import { allTemplates } from '@/cms/sections';
import { loadAllGroups } from '@/cms/sections/loaders';
import type { PageTemplate } from '@/cms/sections/types';
import { cmsBase, originalBlocks, pageKindFor, slugify } from '@/cms/editor/helpers';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { CheckChips } from '@/cms/editor/review/CheckChips';
import { ReviewChip, StatusChip } from '@/cms/editor/shell/StatusChip';
import { timeAgo } from '@/cms/editor/shell/status';
import { useSiteSettings } from '@/hooks/useSiteSettings';
import { STATUS_FILTERS, buildRows, filterRows, type PageRow } from '@/cms/editor/shell/pageList';
import { useAuthStore } from '@/store/authStore';

const TEMPLATES: { value: CmsPageAdmin['template']; label: string }[] = [
  { value: 'simple', label: 'Página sencilla' },
  { value: 'landing', label: 'Landing (campaña)' },
  { value: 'level', label: 'Nivel educativo' },
  { value: 'home', label: 'Inicio' },
];

const BULK_ACTIONS: BulkActionDef[] = [
  { name: 'publish', label: 'Publicar', planVerb: 'Se publicarán', icon: Send },
  { name: 'unpublish', label: 'Despublicar', planVerb: 'Se despublicarán', icon: EyeOff },
  { name: 'delete', label: 'Eliminar borradores', planVerb: 'Se eliminarán', danger: true, icon: Trash2 },
];

/** Every CMS page in one go (the school has a few dozen; 100 per request, the API maximum). */
async function fetchAllPages(): Promise<CmsPageAdmin[]> {
  const first = toPaged<CmsPageAdmin>((await pagesAdminApi.list({ page: 1, page_size: 100 })).data);
  const out = [...first.results];
  const pages = Math.min(10, Math.ceil(first.count / 100));
  for (let page = 2; page <= pages; page += 1) out.push(...toPaged<CmsPageAdmin>((await pagesAdminApi.list({ page, page_size: 100 })).data).results);
  return out;
}

/** The one action of a row (C20): an outlined «Editar», never 21 filled buttons. */
const EDIT_BTN =
  'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-sm border-2 border-purple bg-white px-3 text-sm font-semibold text-purple transition-colors hover:bg-purple hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 disabled:opacity-50 md:min-h-[36px]';
const SMALL_ACTION =
  'inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-2 text-sm font-medium text-muted hover:bg-cream hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 md:min-h-[36px]';

/**
 * /admin/contenido: one list of the site (docs/cms/editor-shell.md), on the
 * console's shared table (LIVE-CHECK 2026-12-02, C20). The public pages follow
 * the site menu; the screens the site shows only at one moment (sign-in,
 * e-mail confirmation, the 404 page) are listed apart; the pages the school
 * created have their own group. Each row has one action, «Editar» (for a page
 * still on its original design it first makes the draft). Dirección also
 * selects pages for bulk publish/unpublish/delete and export.
 */
export default function AdminPages() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const role = useAuthStore((s) => s.user?.role);
  const isAdmin = role === 'admin';
  const base = cmsBase(role);
  const { get, set } = useUrlFilters();
  const q = get('q');
  const estado = get('estado');
  const siteMenu = useSiteSettings().menu;
  const [templates, setTemplates] = useState<PageTemplate[] | null>(null);
  useEffect(() => { let alive = true; void loadAllGroups().then(() => { if (alive) setTemplates(allTemplates()); }); return () => { alive = false; }; }, []);
  // Under the pages entity key: bulk actions, imports and the editor refresh it.
  const { data: pages, isLoading, isError, refetch } = useQuery({ queryKey: adminKeys.summary(PAGES_ENTITY, 'all'), queryFn: fetchAllPages });
  // «Revisión antes de publicar» of every page (chips); the list never waits for it.
  const { data: checkRows } = useQuery({
    queryKey: adminKeys.summary(PAGES_ENTITY, 'checks'),
    queryFn: async () => (await pagesAdminApi.checksSummary()).data.results,
    staleTime: 30_000,
  });
  const checks = useMemo(() => new Map((checkRows ?? []).map((c) => [c.id, c])), [checkRows]);
  const exportPages = usePagesExport();
  const bulk = usePagesBulk();
  const [now] = useState(() => Date.now());

  const rows = useMemo(
    () => (templates && pages ? buildRows(templates, pages, now, siteMenu ?? undefined) : null),
    [templates, pages, now, siteMenu],
  );
  const site = rows ? filterRows(rows.site, q, estado) : [];
  const system = rows ? filterRows(rows.system, q, estado) : [];
  const custom = rows ? filterRows(rows.custom, q, estado) : [];
  const filtering = !!(q || estado);
  const selection = useRowSelection(0, JSON.stringify({ q, estado }));

  const [creating, setCreating] = useState(false);
  const [toDelete, setToDelete] = useState<PageRow | null>(null);
  const [bulkAction, setBulkAction] = useState<BulkActionDef | null>(null);
  const remove = useMutation({
    mutationFn: (id: number) => contentApi.adminDeletePage(id),
    onSuccess: () => { toast.success('Borrador eliminado.'); setToDelete(null); void invalidateEntity(qc, PAGES_ENTITY); },
    onError: (e) => toast.error(apiFieldErrors(e).detail || 'No se pudo eliminar.'),
  });
  const customise = useMutation({
    mutationFn: (t: PageTemplate) => contentApi.adminCreatePage({
      title: t.title, slug: t.slug, template: pageKindFor(t.slug), draft_blocks: originalBlocks(t.slug) ?? [], seo: {},
    }),
    onSuccess: (res) => { void invalidateEntity(qc, PAGES_ENTITY); navigate(`${base}/${res.data.id}`); },
    onError: (e) => toast.error(apiFieldErrors(e).detail || apiFieldErrors(e).slug || 'No se pudo crear el borrador.'),
  });

  const fetchExport = (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    exportPages.mutateAsync({ fmt, ids: selectedOnly ? idsParam(selection.ids) : undefined });
  const rowName = (id: string | number) => [...(rows?.site ?? []), ...(rows?.system ?? []), ...(rows?.custom ?? [])].find((r) => r.page?.id === id)?.title;
  const clearFilters = () => set({ q: null, estado: null });

  // Less frequent, quieter and labelled (admins): the published versions, or
  // deleting a draft nobody published.
  const secondary = (r: PageRow) => {
    const p = r.page;
    if (!isAdmin || !p) return null;
    if (p.published_version_number) {
      return <Link to={`${base}/${p.id}?versiones=1`} className={SMALL_ACTION} aria-label={`Versiones de ${r.title}`}><History size={15} aria-hidden="true" /> Versiones</Link>;
    }
    if (p.status !== 'published') {
      return <button type="button" className={`${SMALL_ACTION} hover:text-coral-700`} onClick={() => setToDelete(r)} aria-label={`Eliminar el borrador de ${r.title}`}><Trash2 size={15} aria-hidden="true" /> Eliminar borrador</button>;
    }
    return null;
  };
  const columns: Column<PageRow>[] = [
    {
      id: 'page', header: 'Página', hideable: false, minWidth: 220,
      cell: (r) => {
        const edit = r.page ? `${base}/${r.page.id}` : null;
        return (
          <div className="min-w-0">
            {edit ? <Link to={edit} className="font-semibold text-ink hover:text-purple">{r.title}</Link> : <span className="font-semibold text-ink">{r.title}</span>}
            <p className="mt-0.5 text-xs text-subtle [overflow-wrap:anywhere]">
              {r.navGroup && <span className="text-muted">{r.navGroup} · </span>}
              {r.live && r.path ? (
                <a href={r.path} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline-offset-2 hover:text-ink hover:underline" aria-label={`Ver ${r.title} en el sitio (abre otra pestaña)`}>
                  {r.path}<ExternalLink size={12} aria-hidden="true" />
                </a>
              ) : (r.path ?? 'Se muestra cuando una dirección no existe')}
            </p>
          </div>
        );
      },
    },
    {
      id: 'state', header: 'Estado', minWidth: 180,
      cell: (r) => (
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusChip state={r.state} />
            {r.state.review && <ReviewChip />}
            {r.page && <CheckChips summary={checks.get(r.page.id)} now={now} />}
          </div>
          {r.state.detail && <p className="mt-0.5 text-xs text-subtle">{r.state.detail}</p>}
        </div>
      ),
    },
    {
      id: 'edited', header: 'Última edición', minWidth: 150, priority: 'low', className: 'text-xs text-muted',
      cell: (r) => (r.editedAt
        ? <span>{r.editedBy ? <><span className="font-semibold text-ink">{r.editedBy}</span> · </> : null}{timeAgo(r.editedAt, now)}</span>
        : <span className="text-subtle">Sin cambios todavía</span>),
    },
    {
      id: 'edit', header: 'Editar', label: 'Editar', hideable: false, minWidth: 130, align: 'right',
      cell: (r) => (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {r.page ? (
            <Link to={`${base}/${r.page.id}`} className={EDIT_BTN} aria-label={`Editar ${r.title}`}>
              <Pencil size={15} aria-hidden="true" /> Editar
            </Link>
          ) : r.template ? (
            // Still the original design: «Editar» first saves a draft of it.
            <button type="button" className={EDIT_BTN} onClick={() => customise.mutate(r.template!)} disabled={customise.isPending}
              aria-label={`Editar ${r.title}`} title="Crea un borrador con el diseño actual y abre el editor; el sitio no cambia hasta publicar.">
              <Pencil size={15} aria-hidden="true" /> {customise.isPending && customise.variables?.slug === r.slug ? 'Abriendo…' : 'Editar'}
            </button>
          ) : null}
          {secondary(r)}
        </div>
      ),
    },
  ];

  const table = (id: string, caption: string, list: PageRow[], empty: { title: string; description?: string; action?: ReactNode }) => (
    <DataTable<PageRow>
      tableId={`contenido-${id}`}
      columns={columns}
      rows={list}
      rowKey={(r) => r.page?.id ?? r.key}
      rowLabel={(r) => r.title}
      caption={caption}
      itemLabel="páginas"
      selection={isAdmin ? selection : undefined}
      isRowSelectable={(r) => !!r.page}
      empty={{ icon: FileText, ...empty }}
      noResults={filtering ? { onClear: clearFilters, title: 'Ninguna página coincide', description: 'Pruebe con otra búsqueda o quite el filtro de estado.' } : undefined}
      wrapClassName="border-0"
    />
  );
  const section = (id: string, title: string, list: PageRow[], total: number, description: string, body: ReactNode, action?: ReactNode) => (
    <section aria-labelledby={`grupo-${id}`} className="card !p-0">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h2 id={`grupo-${id}`} className="font-semibold text-ink">
            {title} <span className="font-normal text-subtle">({list.length === total ? total : `${list.length} de ${total}`})</span>
          </h2>
          <p className="mt-0.5 text-sm text-muted">{description}</p>
        </div>
        {action}
      </header>
      <div className="px-2 pb-2 sm:px-3">{body}</div>
    </section>
  );

  return (
    <>
      <PageHeader title="Páginas del sitio" subtitle="Cada página pública aparece una vez, en el orden del menú del sitio. «Editar» abre el editor; el sitio no cambia hasta que se publica."
        actions={(
          <div className="flex flex-wrap gap-2">
            {isAdmin && <ExportMenu filenamePrefix="paginas" selectedCount={selection.count} fetch={fetchExport} />}
            <Button size="md" onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" /> Nueva página</Button>
          </div>
        )} />

      <div className="mb-4">
        <FilterBar
          search={{ placeholder: 'Buscar por nombre o dirección…', label: 'Buscar páginas' }}
          selects={[{ key: 'estado', label: 'Estado', options: STATUS_FILTERS, allLabel: 'Todos los estados' }]}
        />
      </div>

      {isAdmin && (
        <BulkActionBar
          count={selection.count}
          onClear={selection.onClear}
          actions={BULK_ACTIONS}
          onAction={setBulkAction}
          itemLabel="páginas"
          gender="f"
          exportMenu={<ExportMenu label="Exportar seleccionadas" filenamePrefix="paginas" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
        />
      )}

      {isError ? (
        <Card><ErrorState title="No se pudieron cargar las páginas" onRetry={() => refetch()} /></Card>
      ) : isLoading || !rows ? (
        <Card><ListSkeleton rows={8} /></Card>
      ) : (
        <div className="space-y-6">
          {section('sitio', 'Páginas del sitio', site, rows.site.length,
            'En el orden del menú del sitio; al final, las que no están en el menú.',
            table('sitio', 'Páginas del sitio', site, { title: 'Sin páginas del sitio' }))}
          {section('propias', 'Páginas propias', custom, rows.custom.length,
            'Páginas que el colegio crea aparte (una campaña, un evento). Hasta publicarlas, solo el personal las ve.',
            table('propias', 'Páginas propias', custom, {
              title: 'Todavía no hay páginas propias',
              description: 'Cree una para una campaña o un evento.',
              action: <Button variant="secondary" size="md" onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" /> Nueva página</Button>,
            }))}
          {section('sistema', 'Páginas del sistema', system, rows.system.length,
            'Pantallas que el sitio muestra solo en un momento: al iniciar sesión, al confirmar un correo o cuando una dirección no existe.',
            table('sistema', 'Páginas del sistema', system, { title: 'Sin páginas del sistema' }))}
        </div>
      )}

      <CreatePageModal open={creating} onClose={() => setCreating(false)} onCreated={(p) => navigate(`${base}/${p.id}`)} />
      <ConfirmDialog open={!!toDelete} title="¿Eliminar el borrador?"
        message={toDelete?.kind === 'site'
          ? `Se elimina el borrador de «${toDelete?.title}». La página del sitio no cambia: sigue con su diseño original y podrá editarla otra vez.`
          : `«${toDelete?.title}» dejará de existir. Esta acción no se puede deshacer.`}
        confirmLabel="Eliminar borrador" loading={remove.isPending} onConfirm={() => toDelete?.page && remove.mutate(toDelete.page.id)} onClose={() => setToDelete(null)} />
      <BulkConfirmDialog
        open={!!bulkAction}
        onClose={() => setBulkAction(null)}
        action={bulkAction}
        entityLabel="páginas"
        gender="f"
        ids={selection.ids}
        rowName={rowName}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={() => selection.onClear()}
      />
    </>
  );
}

function CreatePageModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (p: CmsPageAdmin) => void }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [template, setTemplate] = useState<CmsPageAdmin['template']>('simple');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useMutation({
    mutationFn: () => contentApi.adminCreatePage({ title, slug: slug || slugify(title), template, draft_blocks: [], seo: {} }),
    onSuccess: (res) => { toast.success('Página creada.'); void invalidateEntity(qc, PAGES_ENTITY); onClose(); setTitle(''); setSlug(''); onCreated(res.data); },
    onError: (e) => setErrors(apiFieldErrors(e)),
  });
  const submit = (e: FormEvent) => { e.preventDefault(); setErrors({}); create.mutate(); };
  return (
    <Modal open={open} onClose={onClose} title="Nueva página" maxWidth={480}>
      <form onSubmit={submit} className="space-y-4">
        <Input label="Título" value={title} onChange={(e) => setTitle(e.target.value)} required error={errors.title} />
        <Input label="Dirección (slug)" value={slug || slugify(title)} onChange={(e) => setSlug(slugify(e.target.value))} hint="La página se verá en interlaken.edu.mx/<slug>" error={errors.slug} />
        <div>
          <label className="label" htmlFor="tpl">Plantilla</label>
          <select id="tpl" className="input-field" value={template} onChange={(e) => setTemplate(e.target.value as CmsPageAdmin['template'])}>
            {TEMPLATES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </div>
        {errors.detail && <p className="text-sm text-coral-600">{errors.detail}</p>}
        <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button><Button type="submit" loading={create.isPending}>Crear</Button></div>
      </form>
    </Modal>
  );
}
