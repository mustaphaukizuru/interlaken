import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => 't'), dismiss: vi.fn() } }));
vi.mock('@/services/AdminContentApi', () => ({
  pagesAdminApi: { list: vi.fn(), export: vi.fn(), bulk: vi.fn(), checksSummary: vi.fn() },
}));
vi.mock('@/services/api', () => ({ contentApi: { adminDeletePage: vi.fn(), adminCreatePage: vi.fn(), getSettings: vi.fn() }, downloadBlob: vi.fn() }));

import { useAuthStore } from '@/store/authStore';
import { pagesAdminApi } from '@/services/AdminContentApi';
import { contentApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { stubViewport } from '@/test/viewport';
import { loadAllGroups } from '@/cms/sections/loaders';
import { originalBlocks } from '@/cms/editor/helpers';
import AdminPages from './AdminPages';

const list = vi.mocked(pagesAdminApi.list);
const checksSummary = vi.mocked(pagesAdminApi.checksSummary);
const counts = (errors: number, warnings: number, first?: string, firstWarning?: string) => ({
  errors, warnings, first_error: first ? { code: first, label: first === 'private_link' ? 'enlace privado' : first } : null,
  first_warning: firstWarning ? { code: firstWarning, label: firstWarning } : null,
});
const bulk = vi.mocked(pagesAdminApi.bulk);

const base = { seo: {}, published_at: null, publish_at: null, unpublish_at: null, review_requested_at: null, review_note: '', updated_at: '2026-11-19T10:00:00Z' };
const PAGES = [
  // Public pages someone customised: one old seed (C1 flag), one published with edits, one scheduled.
  { ...base, id: 2, slug: 'nosotros', title: 'Nosotros', template: 'simple', status: 'draft', has_unpublished_changes: true, draft_blocks: [{ id: 'x', type: 'hero', props: {} }], published_version_number: null, legacy_seed: true },
  { ...base, id: 1, slug: 'inicio', title: 'Inicio', template: 'home', status: 'published', has_unpublished_changes: true, draft_blocks: [], published_version_number: 3, draft_updated_by: 'Ana Ruiz', draft_updated_at: '2026-11-19T09:00:00Z' },
  { ...base, id: 9, slug: 'contacto', title: 'Contacto', template: 'simple', status: 'published', has_unpublished_changes: true, draft_blocks: [], published_version_number: 1, publish_at: '2099-01-01T14:00:00Z' },
  // Pages the school created.
  { ...base, id: 20, slug: 'verano', title: 'Curso de verano', template: 'landing', status: 'published', has_unpublished_changes: false, draft_blocks: [], published_version_number: 2 },
  { ...base, id: 21, slug: 'becas', title: 'Becas', template: 'simple', status: 'draft', has_unpublished_changes: true, draft_blocks: [], published_version_number: null, review_requested_at: '2026-11-19T08:00:00Z' },
];

const setRole = (role: 'admin' | 'staff') => useAuthStore.setState({ user: { id: 1, email: 'x@x.mx', role } as never });
// The shared admin table (C20): one table per group, named by its caption.
const group = (name: string) => screen.getByRole('table', { name });
const rowsOf = (name: string) => within(group(name)).getAllByRole('row').slice(1);
const titleOf = (tr: HTMLElement) => within(tr).getAllByText(/./, { selector: 'a,span' })[0].textContent;
const row = (name: string) => screen.getAllByRole('row').find((tr) => within(tr).queryByText(name, { selector: 'a,span' }))!;
const findSite = () => screen.findByRole('table', { name: 'Páginas del sitio' }, { timeout: 8000 });

function renderList(route = '/admin/contenido') {
  return renderWithProviders(
    <Routes>
      <Route path="/admin/contenido" element={<AdminPages />} />
      <Route path="/staff/contenido" element={<AdminPages />} />
      <Route path="/admin/contenido/:id" element={<p>Editor abierto</p>} />
    </Routes>,
    { route },
  );
}

beforeAll(async () => { await loadAllGroups(); }, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  stubViewport(1280);
  setRole('admin');
  list.mockResolvedValue({ data: { count: PAGES.length, next: null, previous: null, results: PAGES } } as never);
  checksSummary.mockResolvedValue({ data: { results: [] } } as never);
});

describe('AdminPages: one list of the site', () => {
  it('lists every public page once, with its state in words, and custom pages apart', async () => {
    renderList();
    await findSite();
    expect(list).toHaveBeenCalledWith({ page: 1, page_size: 100 });
    // 21 public pages: 18 content pages, and the 3 system screens apart (C20).
    expect(rowsOf('Páginas del sitio')).toHaveLength(18);
    expect(rowsOf('Páginas del sistema').map(titleOf)).toEqual(['Confirmar correo', 'Iniciar sesión', 'Página no encontrada']);
    expect(screen.getAllByText('Nosotros', { selector: 'a' })).toHaveLength(1);
    expect(rowsOf('Páginas propias')).toHaveLength(2);

    expect(within(row('Nosotros')).getByText('Borrador antiguo')).toBeInTheDocument();
    expect(within(row('Inicio')).getByText('Cambios sin publicar')).toBeInTheDocument();
    expect(within(row('Inicio')).getByText('Ana Ruiz')).toBeInTheDocument();
    expect(within(row('Contacto')).getByText('Programada')).toBeInTheDocument();
    expect(within(row('Galería')).getByText('Diseño original')).toBeInTheDocument();
    expect(within(row('Curso de verano')).getByText('Publicada')).toBeInTheDocument();
    expect(within(row('Becas')).getByText('Borrador')).toBeInTheDocument();
    expect(within(row('Becas')).getByText('Pendiente de aprobación')).toBeInTheDocument();

    // One action per row, «Editar», on every page (C20); «Ver» and «Versiones» are quieter links.
    expect(within(row('Galería')).getByRole('button', { name: 'Editar Galería' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Personalizar/ })).not.toBeInTheDocument();
    expect(within(row('Inicio')).getByRole('link', { name: 'Editar Inicio' })).toHaveAttribute('href', '/admin/contenido/1');
    expect(within(row('Inicio')).getByRole('link', { name: /Ver Inicio en el sitio/ })).toHaveAttribute('href', '/');
    expect(within(row('Inicio')).getByRole('link', { name: 'Versiones de Inicio' })).toHaveAttribute('href', '/admin/contenido/1?versiones=1');
    // A custom draft is not on the site yet: no «Ver».
    expect(within(row('Becas')).queryByRole('link', { name: /Ver Becas/ })).not.toBeInTheDocument();
  });

  it('names what «Revisión antes de publicar» found on each page', async () => {
    const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    checksSummary.mockResolvedValue({ data: { results: [
      // Inicio: the draft links to a private page, and so does what the site shows.
      { id: 1, slug: 'inicio', has_unpublished_changes: true, unpublished_since: days(6), draft: counts(1, 2, 'private_link'), live: counts(1, 0, 'private_link') },
      // Contacto: only warnings in the draft.
      { id: 9, slug: 'contacto', has_unpublished_changes: true, unpublished_since: days(1), draft: counts(0, 2, undefined, 'token_glued'), live: counts(0, 0) },
      // Curso de verano: published, nothing pending, fine.
      { id: 20, slug: 'verano', has_unpublished_changes: false, unpublished_since: null, draft: counts(0, 0), live: counts(0, 0) },
    ] } } as never);
    renderList();
    await findSite();
    await waitFor(() => expect(within(row('Inicio')).getByText('Bloqueado: enlace privado')).toBeInTheDocument());
    expect(within(row('Inicio')).getByText('En el sitio: enlace privado')).toBeInTheDocument();
    expect(within(row('Inicio')).getByText(/^Sin publicar desde el/)).toBeInTheDocument();
    expect(within(row('Contacto')).getByText('Revisar: 2 advertencias')).toBeInTheDocument();
    expect(within(row('Contacto')).queryByText(/^Sin publicar desde el/)).not.toBeInTheDocument();
    expect(within(row('Curso de verano')).queryByText(/Bloqueado|Revisar:|En el sitio/)).not.toBeInTheDocument();
  });

  it('the list does not wait for the review summary', async () => {
    checksSummary.mockRejectedValue(new Error('offline'));
    renderList();
    await findSite();
    expect(rowsOf('Páginas del sitio')).toHaveLength(18);
  });

  it('filters by state and searches from the URL', async () => {
    renderList('/admin/contenido?estado=legacy');
    await findSite();
    expect(rowsOf('Páginas del sitio')).toHaveLength(1);
    expect(within(group('Páginas del sitio')).getByText('Nosotros')).toBeInTheDocument();
    expect(screen.getAllByText('Ninguna página coincide').length).toBeGreaterThanOrEqual(1);
  });

  it('searches without accents', async () => {
    renderList('/admin/contenido?q=galeria');
    await findSite();
    expect(rowsOf('Páginas del sitio').map(titleOf)).toEqual(['Galería']);
  });

  it('«Editar» on a page still on its design creates the draft from it and opens the editor', async () => {
    vi.mocked(contentApi.adminCreatePage).mockResolvedValue({ data: { id: 44 } } as never);
    renderList();
    await findSite();
    await userEvent.click(screen.getByRole('button', { name: 'Editar Galería' }));
    await waitFor(() => expect(contentApi.adminCreatePage).toHaveBeenCalledWith(expect.objectContaining({ slug: 'galeria', draft_blocks: originalBlocks('galeria') })));
    expect(await screen.findByText('Editor abierto')).toBeInTheDocument();
  });

  it('keeps bulk publish: dry run first, then the run, on the selected pages', async () => {
    const user = userEvent.setup();
    bulk
      .mockResolvedValueOnce({ data: { action: 'publish', requested: 2, ok: 1, failed: [{ id: 21, error: 'Corrija antes de publicar: La página no tiene bloques.' }], skipped: [], dry_run: true } } as never)
      .mockResolvedValueOnce({ data: { action: 'publish', requested: 2, ok: 1, failed: [{ id: 21, error: 'Corrija antes de publicar: La página no tiene bloques.' }], skipped: [], dry_run: false } } as never);
    renderList();
    await screen.findByRole('table', { name: 'Páginas propias' }, { timeout: 8000 });
    await user.click(within(group('Páginas propias')).getByRole('checkbox', { name: 'Seleccionar todas las filas de esta página' }));
    await user.click(within(screen.getByRole('region', { name: 'Acciones en lote' })).getByRole('button', { name: 'Publicar' }));
    expect(await screen.findByText(/1 no se pueden procesar/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Publicar (1)' }));
    expect(await screen.findByText(/La página no tiene bloques/)).toBeInTheDocument();
    await waitFor(() => expect(bulk).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'publish', ids: [21, 20], dry_run: false })));
  });

  it('staff can list and edit but get no selection, bulk bar or export', async () => {
    setRole('staff');
    renderList('/staff/contenido');
    await findSite();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Exportar$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Versiones de/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Editar Becas' })).toHaveAttribute('href', '/staff/contenido/21');
  });

  it('orders the site pages like the site menu, the rest by name (C20)', async () => {
    renderList();
    await findSite();
    expect(rowsOf('Páginas del sitio').map(titleOf)).toEqual([
      'Inicio',
      'Nosotros', 'Modelo educativo', 'Galería',
      'Preescolar', 'Primaria', 'Secundaria',
      'Admisiones', 'Documentación', 'Costos', 'Agendar visita',
      'Colegiaturas y cafetería', 'Facturación', 'Plataformas',
      'Aviso de privacidad', 'Contacto', 'Documentos de inscripción', 'Ficha de inscripción',
    ]);
    // The menu group shows under the name.
    expect(within(row('Galería')).getByText(/El Colegio/)).toBeInTheDocument();
  });

  it('follows the school\'s own saved menu when there is one', async () => {
    vi.mocked(contentApi.getSettings).mockResolvedValue({ data: { menu: [
      { label: 'Familias', items: [{ label: 'Pagos', to: '/pagos', icon: '' }] },
      { label: 'Colegio', items: [{ label: 'Contacto', to: '/contacto', icon: '' }] },
    ] } } as never);
    renderList();
    await findSite();
    await waitFor(() => expect(rowsOf('Páginas del sitio').map(titleOf).slice(0, 3)).toEqual(['Inicio', 'Colegiaturas y cafetería', 'Contacto']));
  });

  it('an untouched page has no checkbox: only pages with a draft can be selected', async () => {
    renderList();
    await findSite();
    expect(within(row('Galería')).queryByRole('checkbox')).toBeNull();
    expect(within(row('Inicio')).getByRole('checkbox', { name: 'Seleccionar Inicio' })).toBeInTheDocument();
  });

  it('shows an error with «Reintentar» when the list fails', async () => {
    list.mockRejectedValueOnce(new Error('500'));
    renderList();
    expect(await screen.findByText('No se pudieron cargar las páginas', {}, { timeout: 8000 })).toBeInTheDocument();
  });
});
