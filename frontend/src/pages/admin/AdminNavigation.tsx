import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown, ArrowUp, Blocks, Check, BookOpen, CalendarDays, Camera, CircleDollarSign, ClipboardList, Coffee, CornerDownRight, CreditCard, FileText, GraduationCap,
  Mail, MapPin, MonitorSmartphone, Pencil, Phone, Plus, Receipt, RotateCcw, Trash2, Upload, UserPlus, Users,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { ListSkeleton } from '@/components/ui/ListSkeleton';
import { ErrorState } from '@/components/ui/ErrorState';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DataTable, type Column } from '@/components/ui/DataTable';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import { ExportMenu } from '@/components/admin/ExportMenu';
import { FilterBar } from '@/components/admin/FilterBar';
import { BulkActionBar } from '@/components/admin/BulkActionBar';
import { BulkConfirmDialog } from '@/components/admin/BulkConfirmDialog';
import { ImportDialog } from '@/components/admin/ImportDialog';
import { useUrlFilters, useUrlPage } from '@/hooks/useUrlFilters';
import { useRowSelection } from '@/hooks/useRowSelection';
import { REDIRECTS_ENTITY, useRedirectsBulk, useRedirectsExport, useRedirectsList } from '@/hooks/queries/AdminContentQueries';
import { invalidateEntity } from '@/hooks/queries/keys';
import { redirectsAdminApi } from '@/services/AdminContentApi';
import { contentApi, type BulkActionDef, type SiteRedirect } from '@/services/api';
import { idsParam, type ExportFormat } from '@/services/dataOps';
import type { MenuGroup } from '@/types/content';
import { CHROME_DEFAULTS, copyrightWithToken, fixedCopyrightYear, resolveChrome, VISIT_HREF, type SiteChrome } from '@/lib/siteChrome';
import { CHROME_KEYS, mergeChrome } from '@/lib/chromeMerge';
import { SiteTextsEditor } from '@/components/admin/SiteTextsEditor';
import { apiFieldErrors } from '@/lib/apiErrors';
import { HrefInput, useSitePages } from '@/cms/editor/fields/LinkField';
import { describeHref } from '@/cms/editor/fields/links';
import { SaveBar, SaveButton, UNSAVED_NOTE } from '@/components/admin/SaveBar';
import { IconField, type IconChoice } from '@/cms/editor/fields/IconField';
import { TextField } from '@/cms/editor/fields/TextField';
import { shortDateTime } from '@/lib/tableFormat';

/** The icons the public menu can draw (components/layout/PublicLayout ICONS), shown with their Spanish names. */
const NAV_ICON_CHOICES: IconChoice[] = Object.entries({
  Users, BookOpen, Camera, Blocks, Pencil, GraduationCap, ClipboardList, FileText, CircleDollarSign, UserPlus, CalendarDays, MonitorSmartphone, Receipt, Phone, Mail, MapPin, CreditCard, Coffee,
}).map(([value, Icon]) => ({ value, Icon }));

/** The built-in menu, offered as the starting point when the CMS menu is empty. */
export const DEFAULT_MENU: MenuGroup[] = [
  { label: 'El Colegio', items: [{ label: 'Quiénes Somos', to: '/nosotros', icon: 'Users' }, { label: 'Modelo Educativo', to: '/modelo-educativo', icon: 'BookOpen' }, { label: 'Galería', to: '/galeria', icon: 'Camera' }] },
  { label: 'Niveles Educativos', items: [{ label: 'Preescolar', to: '/niveles/preescolar', icon: 'Blocks' }, { label: 'Primaria', to: '/niveles/primaria', icon: 'Pencil' }, { label: 'Secundaria', to: '/niveles/secundaria', icon: 'GraduationCap' }] },
  { label: 'Admisiones', items: [{ label: 'Proceso de Inscripción', to: '/admisiones', icon: 'ClipboardList' }, { label: 'Documentación', to: '/admisiones/documentacion', icon: 'FileText' }, { label: 'Costos', to: '/admisiones/costos', icon: 'CircleDollarSign' }, { label: 'Agendar visita', to: '/agendar-visita', icon: 'CalendarDays' }] },
  { label: 'Familias', items: [{ label: 'Colegiaturas y cafetería', to: '/pagos', icon: 'CircleDollarSign' }, { label: 'Facturación', to: '/comunidad/facturacion', icon: 'Receipt' }, { label: 'Plataformas', to: '/plataformas', icon: 'MonitorSmartphone' }] },
];

/** From 1024 px the header row fits two buttons with their full names; a third one only just. */
const MAX_HEADER_BUTTONS = 3;

/**
 * What the saved header still has from before version 3 (school, 2026-11-23):
 * «Agendar visita» as a header button (it is the purple top bar pill and the
 * menu button now), more than two buttons, or the phone bar still on the visit.
 */
export function headerV3Gaps(c: SiteChrome): string[] {
  const gaps: string[] = [];
  if (c.header_buttons.some((b) => b.href.trim() === VISIT_HREF)) gaps.push('«Agendar visita» ya está en la barra morada de arriba y en el menú: quítelo de los botones del encabezado.');
  if (c.header_buttons.length > 2) gaps.push('Con más de dos botones el encabezado queda muy justo en computadoras de 1024 px.');
  if (c.sticky_href.trim() === VISIT_HREF) gaps.push('La barra del celular todavía lleva a «Agendar visita»; la versión 3 lleva a «Pagos» (/pagos).');
  return gaps;
}

function moveAt<T>(list: T[], i: number, d: -1 | 1): T[] {
  const j = i + d;
  if (j < 0 || j >= list.length) return list;
  const n = list.slice();
  [n[i], n[j]] = [n[j], n[i]];
  return n;
}

/** /admin/navegacion — header/footer/mobile menu editor + redirects (BACKLOG P3-7). */
export default function AdminNavigation() {
  return (
    <>
      <PageHeader title="Navegación" subtitle="El menú del encabezado, el pie de página y el menú móvil se editan aquí una sola vez. Las redirecciones evitan enlaces rotos al renombrar páginas." />
      <div className="space-y-6">
        <MenuEditor />
        <ChromeEditor />
        <SiteTextsEditor />
        <RedirectsPanel />
      </div>
    </>
  );
}

/** Header buttons, footer copy and the phone CTA bar (SiteSettings.chrome). Blank = built-in text. */
function ChromeEditor() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ['admin-site-settings'], queryFn: async () => (await contentApi.adminGetSettings()).data as { chrome?: Partial<SiteChrome> } });
  const [draft, setDraft] = useState<SiteChrome | null>(null);
  const [error, setError] = useState('');
  const value = draft ?? resolveChrome(data?.chrome);
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(resolveChrome(data?.chrome));
  const set = (patch: Partial<SiteChrome>) => setDraft({ ...value, ...patch });
  const setButton = (i: number, patch: Partial<SiteChrome['header_buttons'][number]>) => set({ header_buttons: value.header_buttons.map((b, j) => (j === i ? { ...b, ...patch } : b)) });
  const save = useMutation({
    // «Textos del sitio» shares this JSON: keep its keys when saving these.
    mutationFn: (chrome: Partial<SiteChrome>) => contentApi.adminUpdateSettings({ chrome: mergeChrome(data?.chrome, CHROME_KEYS, chrome) }),
    onSuccess: (_res, own) => {
      const chrome = mergeChrome(data?.chrome, CHROME_KEYS, own);
      toast.success('Encabezado y pie de página guardados.');
      setError(''); setDraft(null);
      qc.setQueryData<{ chrome?: Partial<SiteChrome> }>(['admin-site-settings'], (prev) => (prev ? { ...prev, chrome } : prev));
      qc.invalidateQueries({ queryKey: ['admin-site-settings'] }); qc.invalidateQueries({ queryKey: ['site-settings'] });
    },
    onError: (e) => { const f = apiFieldErrors(e); setError(f.chrome || f.detail || 'No se pudo guardar.'); },
  });
  if (isLoading) return <Card><ListSkeleton /></Card>;
  if (isError && !data) return <Card><ErrorState title="No se pudo cargar el encabezado y pie de página" onRetry={() => refetch()} /></Card>;
  const gaps = headerV3Gaps(value);
  const useV3 = () => set({ header_buttons: CHROME_DEFAULTS.header_buttons.map((b) => ({ ...b })), sticky_label: CHROME_DEFAULTS.sticky_label, sticky_href: CHROME_DEFAULTS.sticky_href, sticky_icon: '' });
  return (
    <Card title="Encabezado, pie de página y barra móvil">
      <form className="space-y-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(value); }}>
        {gaps.length > 0 && (
          <div role="status" data-header-v3-notice="" className="space-y-2 rounded-sm bg-warning-bg p-3 text-sm text-ink">
            <p className="font-semibold text-warning">El encabezado aún no está como la versión 3 aprobada</p>
            <ul className="list-disc space-y-1 pl-5">{gaps.map((g) => <li key={g}>{g}</li>)}</ul>
            <Button type="button" size="sm" variant="secondary" onClick={useV3}>Usar la versión 3</Button>
            <p className="text-xs text-muted">Deja «Portal Cafetería» y «Colegiaturas» en el encabezado y «Pagos» en la barra del celular. Revise y luego toque «Guardar».</p>
          </div>
        )}
        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold text-ink">Botones del encabezado (también en el menú móvil)</legend>
          <p className="text-xs text-muted">En computadoras se ven junto al menú. En celular y tableta van dentro del menú, bajo «Pagos de familias».</p>
          {value.header_buttons.map((b, i) => (
            <div key={i} className="space-y-2 rounded-sm bg-cream-2 p-2">
              <div className="grid items-end gap-2 sm:grid-cols-[1fr_1.5fr_auto_auto]">
                <Input label="Texto" value={b.label} onChange={(e) => setButton(i, { label: e.target.value })} />
                <HrefInput id={`chrome-btn-${i}`} label="Destino" value={b.href} onChange={(href) => setButton(i, { href })} />
                <label className="flex min-h-[44px] items-center gap-2 text-sm"><input type="checkbox" checked={!!b.primary} onChange={(e) => setButton(i, { primary: e.target.checked })} /> Destacado</label>
                <button type="button" className={ROW_BTN_DANGER} aria-label={`Quitar el botón ${b.label || i + 1}`} onClick={() => set({ header_buttons: value.header_buttons.filter((_, j) => j !== i) })}><Trash2 size={15} aria-hidden="true" /> Quitar</button>
              </div>
              <IconField id={`chrome-btn-icon-${i}`} label="Ícono" value={b.icon ?? ''} onChange={(icon) => setButton(i, { icon: icon || undefined })} choices={NAV_ICON_CHOICES} allowNone compact />
            </div>
          ))}
          {value.header_buttons.length > 2 && (
            <p className="text-xs text-warning" role="status">Con {value.header_buttons.length} botones el encabezado queda muy justo en computadoras de 1024 px. Lo recomendado son dos.</p>
          )}
          {value.header_buttons.length < MAX_HEADER_BUTTONS && (
            <Button type="button" size="sm" variant="secondary" onClick={() => set({ header_buttons: [...value.header_buttons, { label: '', href: '' }] })}><Plus size={14} aria-hidden="true" /> Agregar botón</Button>
          )}
        </fieldset>
        <div>
          <label className="label" htmlFor="chrome-tagline">Texto del pie de página</label>
          <textarea id="chrome-tagline" className="input-field" rows={2} value={value.footer_tagline} onChange={(e) => set({ footer_tagline: e.target.value })} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <TextField id="chrome-copyright" label="Derechos reservados" value={value.footer_copyright} onChange={(v) => set({ footer_copyright: v })} tokens={['anio']} moreTokens={false} hint="Use «Año en curso» para que el año cambie solo cada enero." />
            {fixedCopyrightYear(value.footer_copyright) && (
              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-warning" role="status">
                <span>Tiene el año {fixedCopyrightYear(value.footer_copyright)} escrito a mano. El sitio muestra el año en curso de todos modos.</span>
                <button type="button" onClick={() => set({ footer_copyright: copyrightWithToken(value.footer_copyright) })} className="font-semibold underline underline-offset-2 hover:text-ink">
                  Cambiar por «Año en curso»
                </button>
              </p>
            )}
          </div>
          <Input label="Nota legal del pie" value={value.footer_note} onChange={(e) => set({ footer_note: e.target.value })} />
          <Input label="Botón de la barra móvil" value={value.sticky_label} onChange={(e) => set({ sticky_label: e.target.value })} hint="La barra de abajo en celulares, junto a WhatsApp. En tabletas es el botón del encabezado." />
          <HrefInput id="chrome-sticky" label="Destino del botón de la barra móvil" value={value.sticky_href} onChange={(href) => set({ sticky_href: href })} />
          <IconField id="chrome-sticky-icon" label="Ícono del botón de la barra móvil" value={value.sticky_icon} onChange={(icon) => set({ sticky_icon: icon })} choices={NAV_ICON_CHOICES} allowNone compact hint="Sin elegir: una tarjeta si lleva a /pagos, un calendario si lleva a la visita." />
        </div>
        {error && <p className="text-sm text-coral-600" role="alert">{error}</p>}
        <SaveBar note={dirty ? UNSAVED_NOTE : undefined}>
          <Button type="button" size="sm" variant="ghost" className="text-sm" onClick={() => save.mutate({})} disabled={save.isPending}><RotateCcw size={14} aria-hidden="true" /> Restablecer textos originales</Button>
          <SaveButton type="submit" label="Guardar encabezado y pie" dirty={dirty} loading={save.isPending} />
        </SaveBar>
      </form>
    </Card>
  );
}

/** A small labelled control of the menu editor: icon and word, never an icon alone (C19). */
const ROW_BTN =
  'inline-flex min-h-[44px] items-center gap-1 rounded-sm border border-line bg-white px-2 text-sm font-medium text-ink transition-colors hover:border-purple/40 hover:bg-purple/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/30 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[36px]';
const ROW_BTN_DANGER = `${ROW_BTN} text-coral-700 hover:border-coral-600/40 hover:bg-coral-50`;

/** «Subir» / «Bajar» with the item's name, so a screen reader hears what moves. */
function MoveButtons({ name, index, total, onMove }: { name: string; index: number; total: number; onMove: (d: -1 | 1) => void }) {
  return (
    <>
      <button type="button" className={ROW_BTN} disabled={index === 0} onClick={() => onMove(-1)} aria-label={`Subir ${name}`}>
        <ArrowUp size={15} aria-hidden="true" /> Subir
      </button>
      <button type="button" className={ROW_BTN} disabled={index === total - 1} onClick={() => onMove(1)} aria-label={`Bajar ${name}`}>
        <ArrowDown size={15} aria-hidden="true" /> Bajar
      </button>
    </>
  );
}

/** Where a link goes, by page name and address, wrapping instead of «Colegiaturas y caf…». */
function LinkDestination({ to }: { to: string }) {
  const info = describeHref(to, useSitePages());
  return (
    <p className="mt-0.5 text-sm text-muted [overflow-wrap:anywhere]">
      <CornerDownRight size={13} className="mr-1 inline align-[-2px] text-subtle" aria-hidden="true" />
      {info.title}{info.detail && info.detail !== info.title ? <span className="text-subtle"> · {info.detail}</span> : null}
    </p>
  );
}

function MenuEditor() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ['admin-site-settings'], queryFn: async () => (await contentApi.adminGetSettings()).data as { menu?: MenuGroup[] } });
  const [draft, setDraft] = useState<MenuGroup[] | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [customOverride, setCustomOverride] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  // The one link open for editing («g-i»); the rest stay a compact row (C19:
  // three nested cards of about 590 px per link on a phone).
  const [editing, setEditing] = useState<string | null>(null);
  const stored = data?.menu ?? [];
  const custom = customOverride ?? stored.length > 0;
  const base = stored.length > 0 ? stored : DEFAULT_MENU;
  const menu = draft ?? base;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(base);
  const setMenu = (next: MenuGroup[] | ((m: MenuGroup[]) => MenuGroup[])) => setDraft(typeof next === 'function' ? next(menu) : next);
  const setCustom = setCustomOverride;
  const save = useMutation({
    mutationFn: (value: MenuGroup[]) => contentApi.adminUpdateSettings({ menu: value }),
    onSuccess: (_res, value) => {
      toast.success(value.length ? 'Menú guardado. El sitio lo muestra en unos minutos.' : 'El sitio vuelve a usar el menú integrado.');
      setError(''); setDraft(null); setCustomOverride(null); setConfirmReset(false); setEditing(null);
      qc.setQueryData<{ menu?: MenuGroup[] }>(['admin-site-settings'], (prev) => (prev ? { ...prev, menu: value } : prev));
      qc.invalidateQueries({ queryKey: ['admin-site-settings'] }); qc.invalidateQueries({ queryKey: ['site-settings'] });
    },
    onError: (e) => { const f = apiFieldErrors(e); setConfirmReset(false); setError(f.menu || f.detail || 'No se pudo guardar.'); },
  });
  const setGroup = (gi: number, patch: Partial<MenuGroup>) => setMenu((m) => m.map((g, i) => (i === gi ? { ...g, ...patch } : g)));
  const setItem = (gi: number, ii: number, patch: Partial<MenuGroup['items'][number]>) => setGroup(gi, { items: menu[gi].items.map((it, j) => (j === ii ? { ...it, ...patch } : it)) });
  /** Moving a group or link keeps the open editor on the same link. */
  const moveGroup = (gi: number, d: -1 | 1) => {
    setMenu((m) => moveAt(m, gi, d));
    if (editing?.startsWith(`${gi}-`)) setEditing(`${gi + d}-${editing.split('-')[1]}`);
    else if (editing?.startsWith(`${gi + d}-`)) setEditing(`${gi}-${editing.split('-')[1]}`);
  };
  const moveItem = (gi: number, ii: number, d: -1 | 1) => {
    setGroup(gi, { items: moveAt(menu[gi].items, ii, d) });
    if (editing === `${gi}-${ii}`) setEditing(`${gi}-${ii + d}`);
    else if (editing === `${gi}-${ii + d}`) setEditing(`${gi}-${ii}`);
  };
  if (isLoading) return <Card><ListSkeleton /></Card>;
  // Without the stored menu the editor would show the built-in one and
  // «Guardar menú» would overwrite the real custom menu: no editing until it loads.
  if (isError && !data) {
    return (
      <Card>
        <ErrorState
          title="No se pudo cargar el menú del sitio"
          description="Para no reemplazar el menú publicado, el editor se habilita cuando se cargue."
          onRetry={() => refetch()}
        />
      </Card>
    );
  }
  return (
    <Card className="max-sm:p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-head text-lg font-bold text-ink">Menú del sitio</h2>
        {custom && <Button size="sm" variant="ghost" className="text-sm" onClick={() => setConfirmReset(true)}><RotateCcw size={14} aria-hidden="true" /> Volver al menú integrado</Button>}
      </div>
      <p className="mb-4 text-sm text-muted">Cada grupo es un título del menú y abre sus enlaces. Use «Subir» y «Bajar» para cambiar el orden y «Editar» para cambiar el texto, el destino o el ícono de un enlace.</p>
      {!custom && <p className="mb-3 rounded-sm bg-cream-2 px-3 py-2 text-sm text-muted">Actualmente el sitio usa el menú integrado. Edite y guarde para reemplazarlo.</p>}
      {error && <p className="mb-3 text-sm text-coral-600" role="alert">{error}</p>}
      <div className="space-y-4">
        {menu.map((g, gi) => {
          const groupName = g.label.trim() ? `el grupo «${g.label.trim()}»` : `el grupo ${gi + 1}`;
          return (
            <section key={gi} aria-label={`Grupo ${gi + 1}: ${g.label || 'sin nombre'}`} data-menu-group="" className="overflow-hidden rounded-md border border-purple/20 bg-white">
              {/* The group: a tinted bar with its name and its own controls. */}
              <div className="flex flex-wrap items-end gap-2 border-l-4 border-purple bg-purple/5 px-3 py-3">
                <div className="min-w-[12rem] flex-1">
                  <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-purple" htmlFor={`menu-group-${gi}`}>
                    Grupo {gi + 1} de {menu.length}<span className="sr-only">: nombre del grupo</span>
                  </label>
                  <input id={`menu-group-${gi}`} className="input-field font-semibold" value={g.label} onChange={(e) => setGroup(gi, { label: e.target.value })} />
                </div>
                <div className="flex flex-wrap gap-1">
                  <MoveButtons name={groupName} index={gi} total={menu.length} onMove={(d) => moveGroup(gi, d)} />
                  <button type="button" className={ROW_BTN_DANGER} aria-label={`Eliminar ${groupName}`} onClick={() => { setMenu((m) => m.filter((_, i) => i !== gi)); setEditing(null); }}>
                    <Trash2 size={15} className="max-sm:hidden" aria-hidden="true" /> Eliminar grupo
                  </button>
                </div>
              </div>
              {/* Its links: plain rows, indented under the group. */}
              <ol className="divide-y divide-line" aria-label={`Enlaces de ${groupName}`}>
                {g.items.map((it, ii) => {
                  const key = `${gi}-${ii}`;
                  const open = editing === key;
                  const name = it.label.trim() ? `«${it.label.trim()}»` : `el enlace ${ii + 1}`;
                  return (
                    <li key={ii} data-menu-link="" className={`py-3 pl-3 pr-2 sm:pl-8 sm:pr-3 ${open ? 'bg-cream/60' : ''}`}>
                      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                        <div className="min-w-[12rem] flex-1">
                          <p className="font-medium text-ink">{it.label.trim() || <span className="italic text-subtle">Sin texto</span>}</p>
                          <LinkDestination to={it.to} />
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button type="button" className={ROW_BTN} aria-expanded={open} aria-label={`${open ? 'Cerrar' : 'Editar'} ${name}`} onClick={() => setEditing(open ? null : key)}>
                            {open ? <><Check size={15} className="max-sm:hidden" aria-hidden="true" /> Listo</> : <><Pencil size={15} className="max-sm:hidden" aria-hidden="true" /> Editar</>}
                          </button>
                          <MoveButtons name={name} index={ii} total={g.items.length} onMove={(d) => moveItem(gi, ii, d)} />
                          <button type="button" className={ROW_BTN_DANGER} aria-label={`Quitar ${name}`} onClick={() => { setGroup(gi, { items: g.items.filter((_, j) => j !== ii) }); setEditing(null); }}>
                            <Trash2 size={15} className="max-sm:hidden" aria-hidden="true" /> Quitar
                          </button>
                        </div>
                      </div>
                      {open && (
                        <div className="mt-3 grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-[1fr_1.4fr_200px]">
                          <Input label="Texto" value={it.label} onChange={(e) => setItem(gi, ii, { label: e.target.value })} />
                          <HrefInput id={`menu-to-${gi}-${ii}`} label="Destino" value={it.to} onChange={(to) => setItem(gi, ii, { to })} />
                          <IconField id={`ic-${gi}-${ii}`} label="Ícono" value={it.icon ?? ''} onChange={(icon) => setItem(gi, ii, { icon })} choices={NAV_ICON_CHOICES} allowNone compact />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
              <div className="border-t border-line px-3 py-2 sm:pl-8">
                <Button type="button" size="sm" variant="ghost" className="text-sm" onClick={() => { setGroup(gi, { items: [...g.items, { label: '', to: '/', icon: '' }] }); setEditing(`${gi}-${g.items.length}`); }}>
                  <Plus size={14} aria-hidden="true" /> Agregar enlace a {g.label.trim() ? `«${g.label.trim()}»` : 'este grupo'}
                </Button>
              </div>
            </section>
          );
        })}
        <Button type="button" size="sm" variant="secondary" className="text-sm" onClick={() => { setMenu((m) => [...m, { label: 'Nuevo grupo', items: [{ label: '', to: '/', icon: '' }] }]); setEditing(`${menu.length}-0`); }} disabled={menu.length >= 8}><Plus size={14} aria-hidden="true" /> Agregar grupo</Button>
      </div>
      <SaveBar note={dirty ? UNSAVED_NOTE : undefined}>
        {dirty && <Button type="button" size="sm" variant="ghost" className="text-sm" onClick={() => { setDraft(null); setEditing(null); setError(''); }}>Descartar cambios</Button>}
        <SaveButton label="Guardar menú" dirty={dirty} loading={save.isPending} onClick={() => { setCustom(true); save.mutate(menu); }} />
      </SaveBar>
      <ConfirmDialog
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => save.mutate([])}
        title="¿Volver al menú integrado?"
        message="Se borra el menú personalizado y el sitio vuelve a mostrar el menú integrado. Esta acción no se puede deshacer."
        confirmLabel="Volver al menú integrado"
        loading={save.isPending}
      />
    </Card>
  );
}

const REDIRECT_BULK: BulkActionDef[] = [
  { name: 'delete', label: 'Eliminar', planVerb: 'Se eliminarán', danger: true, icon: Trash2 },
];
const PERMANENT_OPTIONS = [
  { value: '1', label: 'Permanentes' },
  { value: '0', label: 'Temporales' },
];
const REDIRECT_IMPORT_HEADERS = [{ key: 'de', required: true }, { key: 'a', required: true }, { key: 'permanente' }];

/** Redirects on the Data Ops list contract (Phase 8): search, filter, sort, paging,
 *  bulk delete, export and CSV/Excel import (`de, a, permanente`; dedupe by `de`). */
function RedirectsPanel() {
  const qc = useQueryClient();
  const [page, setPage] = useUrlPage();
  const { get, set } = useUrlFilters();
  const sort = parseSort(get('orden'));
  const filters = {
    q: get('q') || undefined,
    permanent: get('tipo') || undefined,
    ordering: serializeSort(sort) || undefined,
  };
  const { data, isLoading, isError, refetch } = useRedirectsList({ page, ...filters });
  const exportRedirects = useRedirectsExport();
  const bulk = useRedirectsBulk();
  const rows = data?.results;
  const count = data?.count ?? 0;
  const selection = useRowSelection(count, JSON.stringify(filters));

  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [permanent, setPermanent] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [toDelete, setToDelete] = useState<SiteRedirect | null>(null);
  const [bulkAction, setBulkAction] = useState<BulkActionDef | null>(null);
  const [importing, setImporting] = useState(false);
  const invalidate = () => { void invalidateEntity(qc, REDIRECTS_ENTITY); void qc.invalidateQueries({ queryKey: ['cms-redirects'] }); };
  const create = useMutation({
    mutationFn: () => contentApi.adminCreateRedirect({ from_path: from, to_path: to, permanent }),
    onSuccess: () => { toast.success('Redirección creada.'); setFrom(''); setTo(''); setErrors({}); invalidate(); },
    onError: (e) => setErrors(apiFieldErrors(e)),
  });
  const remove = useMutation({
    mutationFn: (id: number) => contentApi.adminDeleteRedirect(id),
    onSuccess: () => { setToDelete(null); invalidate(); },
    onError: () => toast.error('No se pudo eliminar.'),
  });
  const submit = (e: FormEvent) => { e.preventDefault(); create.mutate(); };
  const fetchExport = (fmt: ExportFormat, { selectedOnly }: { selectedOnly: boolean }) =>
    exportRedirects.mutateAsync({ ...filters, fmt, ids: selectedOnly && !selection.allMatching ? idsParam(selection.ids) : undefined });

  const columns: Column<SiteRedirect>[] = [
    { id: 'from', header: 'Ruta antigua', sortKey: 'from', hideable: false, minWidth: 160, className: 'font-mono text-xs text-ink break-all', cell: (r) => r.from_path },
    { id: 'to', header: 'Enviar a', sortKey: 'to', minWidth: 180, className: 'font-mono text-xs text-muted break-all', cell: (r) => r.to_path },
    { id: 'permanent', header: 'Tipo', sortKey: 'permanent', minWidth: 80, cell: (r) => <Badge variant={r.permanent ? 'info' : 'neutral'}>{r.permanent ? 'Permanente' : 'Temporal'}</Badge> },
    { id: 'hits', header: 'Visitas', sortKey: 'hits', align: 'right', minWidth: 80, className: 'tabular-nums text-muted', cell: (r) => r.hits.toLocaleString('es-MX') },
    { id: 'created', header: 'Creada', sortKey: 'created', minWidth: 140, defaultHidden: true, className: 'whitespace-nowrap text-xs text-muted', cell: (r) => shortDateTime(r.created_at) },
  ];

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-head text-lg font-bold text-ink">Redirecciones</h2>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setImporting(true)}><Upload size={14} aria-hidden="true" /> Importar</Button>
          <ExportMenu filenamePrefix="redirecciones" selectedCount={selection.count} fetch={fetchExport} />
        </div>
      </div>
      <form onSubmit={submit} className="mb-4 grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto_auto]">
        <Input label="Ruta antigua" value={from} onChange={(e) => setFrom(e.target.value)} placeholder="/inscripciones" error={errors.from_path} required />
        <Input label="Enviar a" value={to} onChange={(e) => setTo(e.target.value)} placeholder="/admisiones" error={errors.to_path} required />
        <label className="flex min-h-[44px] items-center gap-2 text-sm" title="Permanente: los buscadores cambian la dirección vieja por la nueva. Temporal: la vieja volverá a usarse."><input type="checkbox" checked={permanent} onChange={(e) => setPermanent(e.target.checked)} /> Permanente</label>
        <Button type="submit" size="sm" loading={create.isPending} className="min-h-[44px]"><Plus size={14} aria-hidden="true" /> Agregar</Button>
      </form>
      <DataTable<SiteRedirect>
        tableId="redirects"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        rowLabel={(r) => `redirección ${r.from_path}`}
        caption="Redirecciones"
        sort={sort}
        onSort={(next: SortState) => set({ orden: serializeSort(next), page: null })}
        page={page}
        count={count}
        onPage={setPage}
        itemLabel="redirecciones"
        isLoading={isLoading}
        isError={isError}
        onRetry={() => refetch()}
        columnControls
        selection={selection}
        rowActions={(r) => (
          <Button size="sm" variant="ghost" onClick={() => setToDelete(r)} aria-label={`Eliminar ${r.from_path}`}><Trash2 size={14} aria-hidden="true" /></Button>
        )}
        toolbar={(
          <FilterBar
            search={{ placeholder: 'Ruta antigua o destino…', label: 'Buscar redirecciones' }}
            tabs={{ paramKey: 'tipo', options: PERMANENT_OPTIONS, allLabel: 'Todas', label: 'Filtrar por tipo' }}
          />
        )}
        bulkBar={(
          <BulkActionBar
            count={selection.count}
            allMatching={selection.allMatching}
            allMatchingCount={count}
            onSelectAllMatching={selection.onSelectAllMatching}
            onClear={selection.onClear}
            actions={REDIRECT_BULK}
            onAction={setBulkAction}
            itemLabel="redirecciones"
            exportMenu={<ExportMenu label="Exportar seleccionadas" filenamePrefix="redirecciones" selectedCount={selection.count} forceSelected fetch={fetchExport} />}
          />
        )}
        empty={{ icon: CornerDownRight, title: 'Sin redirecciones', description: 'Agregue una al renombrar o retirar una página, o impórtelas desde un archivo.' }}
      />
      <ConfirmDialog open={!!toDelete} title="¿Eliminar redirección?" message={`${toDelete?.from_path} volverá a mostrar 404 si la página ya no existe.`} confirmLabel="Eliminar redirección" loading={remove.isPending} onConfirm={() => toDelete && remove.mutate(toDelete.id)} onClose={() => setToDelete(null)} />
      <BulkConfirmDialog
        open={!!bulkAction}
        onClose={() => setBulkAction(null)}
        action={bulkAction}
        entityLabel="redirecciones"
        ids={selection.ids}
        allMatching={selection.allMatching}
        filters={filters}
        execute={(body) => bulk.mutateAsync(body)}
        onDone={() => { selection.onClear(); void qc.invalidateQueries({ queryKey: ['cms-redirects'] }); }}
      />
      <ImportDialog
        open={importing}
        onClose={() => setImporting(false)}
        title="Importar redirecciones"
        entity={REDIRECTS_ENTITY}
        api={redirectsAdminApi.import}
        headers={REDIRECT_IMPORT_HEADERS}
        templatePrefix="plantilla_redirecciones"
        description={<>Una fila por ruta antigua. Si la ruta ya existe se actualiza su destino. «permanente»: sí o no (temporal); si la deja vacía, cuenta como sí.</>}
        onImported={() => { void qc.invalidateQueries({ queryKey: ['cms-redirects'] }); }}
      />
    </Card>
  );
}
