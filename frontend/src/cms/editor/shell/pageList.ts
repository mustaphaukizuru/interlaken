import type { CmsPageAdmin } from '@/services/api';
import type { PageTemplate } from '../../sections/types';
import { cmsPagePath } from '../../slugPaths';
import { STATE_LABELS, editorName, isLegacySeed, pageState, type PageState, type PageStateKey } from './status';

/** One line of «Contenido»: a public page (customised or not) or a page the school created. */
export interface PageRow {
  key: string;
  kind: 'site' | 'custom';
  title: string;
  slug: string;
  /** Public address; null for the 404 page (no address of its own). */
  path: string | null;
  page?: CmsPageAdmin;
  template?: PageTemplate;
  state: PageState;
  /** The site shows this page today (designed pages always do, custom ones once published). */
  live: boolean;
  editedBy: string;
  editedAt: string | null;
  /** The site menu group the page sits in («El Colegio»), when it is in the menu. */
  navGroup?: string;
}

/** A menu as the site draws it: groups of links (SiteSettings.menu or the built-in one). */
export type NavMenu = { label: string; items: { to: string }[] }[];

/**
 * The built-in site menu (Navegación's DEFAULT_MENU), the order the list
 * follows while the school has not saved a menu of its own.
 */
export const BUILT_IN_NAV: NavMenu = [
  { label: 'El Colegio', items: [{ to: '/nosotros' }, { to: '/modelo-educativo' }, { to: '/galeria' }] },
  { label: 'Niveles Educativos', items: [{ to: '/niveles/preescolar' }, { to: '/niveles/primaria' }, { to: '/niveles/secundaria' }] },
  { label: 'Admisiones', items: [{ to: '/admisiones' }, { to: '/admisiones/documentacion' }, { to: '/admisiones/costos' }, { to: '/agendar-visita' }] },
  { label: 'Familias', items: [{ to: '/pagos' }, { to: '/comunidad/facturacion' }, { to: '/plataformas' }] },
];

/**
 * Screens the site shows only at one moment (signing in, confirming an e-mail,
 * an address that does not exist): listed apart from the content pages (C20).
 */
const SYSTEM_GROUPS = new Set(['acceso', 'correo', 'notfound']);
export const isSystemTemplate = (t: PageTemplate) => SYSTEM_GROUPS.has(t.group) || t.slug === 'no-encontrada';

/** Status filter of the list (`?estado=`): a page state, or pages waiting for approval. */
export type StatusFilter = PageStateKey | 'aprobacion';
export const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  ...(Object.entries(STATE_LABELS) as [PageStateKey, string][]).map(([value, label]) => ({ value, label })),
  { value: 'aprobacion', label: 'Pendiente de aprobación' },
];

function rowFor(kind: PageRow['kind'], page: CmsPageAdmin | undefined, template: PageTemplate | undefined, now: number): PageRow {
  const slug = template?.slug ?? page?.slug ?? '';
  const state = pageState(page, { now, legacy: page ? isLegacySeed(page) && !!template : false });
  const path = slug === 'no-encontrada' ? null : template?.path ?? cmsPagePath(slug);
  return {
    key: page ? `page-${page.id}` : `tpl-${slug}`,
    kind,
    title: template?.title ?? page?.title ?? slug,
    slug,
    path,
    page,
    template,
    state,
    live: !!path && (kind === 'site' || page?.status === 'published'),
    editedBy: editorName(page?.draft_updated_by),
    editedAt: page ? page.draft_updated_at ?? page.updated_at ?? null : null,
  };
}

const navPath = (to: string) => (to.split(/[?#]/)[0].replace(/\/+$/, '') || '/');

/**
 * Every public page once (from the design templates, merged with its CMS page
 * when someone customised it), the system screens apart, and the custom pages.
 * The site pages follow the site menu (C20): Inicio, then each menu group in
 * order, then the pages outside the menu by name.
 */
export function buildRows(
  templates: PageTemplate[], pages: CmsPageAdmin[], now = Date.now(), menu: NavMenu = BUILT_IN_NAV,
): { site: PageRow[]; system: PageRow[]; custom: PageRow[] } {
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const templateSlugs = new Set(templates.map((t) => t.slug));
  const nav = new Map<string, { group: string; index: number }>();
  (menu.length ? menu : BUILT_IN_NAV).forEach((g) => g.items.forEach((it) => {
    const path = navPath(it.to);
    if (!nav.has(path)) nav.set(path, { group: g.label, index: nav.size });
  }));
  const place = (t: PageTemplate) => (t.path === '/' ? -1 : nav.get(t.path)?.index ?? Number.MAX_SAFE_INTEGER);
  const site = templates
    .filter((t) => !isSystemTemplate(t))
    .sort((a, b) => place(a) - place(b) || a.title.localeCompare(b.title, 'es'))
    .map((t) => ({ ...rowFor('site', bySlug.get(t.slug), t, now), navGroup: nav.get(t.path)?.group }));
  // Iniciar sesión, Confirmar correo, then the 404 page.
  const sysRank = (t: PageTemplate) => (t.slug === 'no-encontrada' ? 1 : 0);
  const system = templates
    .filter(isSystemTemplate)
    .sort((a, b) => sysRank(a) - sysRank(b) || a.title.localeCompare(b.title, 'es'))
    .map((t) => rowFor('site', bySlug.get(t.slug), t, now));
  const custom = pages
    .filter((p) => !templateSlugs.has(p.slug))
    .map((p) => rowFor('custom', p, undefined, now))
    .sort((a, b) => (b.editedAt ?? '').localeCompare(a.editedAt ?? '') || a.title.localeCompare(b.title, 'es'));
  return { site, system, custom };
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function filterRows(rows: PageRow[], q: string, status: string): PageRow[] {
  const needle = fold(q.trim());
  return rows.filter((r) => {
    if (needle && !fold(`${r.title} ${r.path ?? ''} ${r.slug}`).includes(needle)) return false;
    if (!status) return true;
    if (status === 'aprobacion') return r.state.review;
    return r.state.key === status;
  });
}
