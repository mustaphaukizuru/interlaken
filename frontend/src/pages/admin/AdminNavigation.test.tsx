import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => 't'), dismiss: vi.fn() } }));
vi.mock('@/services/AdminContentApi', () => ({
  redirectsAdminApi: { list: vi.fn(), export: vi.fn(), bulk: vi.fn(), import: { template: vi.fn(), upload: vi.fn() } },
}));
vi.mock('@/services/api', () => ({
  contentApi: { adminGetSettings: vi.fn(), adminUpdateSettings: vi.fn(), adminCreateRedirect: vi.fn(), adminDeleteRedirect: vi.fn() },
  downloadBlob: vi.fn(),
}));

import { redirectsAdminApi } from '@/services/AdminContentApi';
import { contentApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { stubViewport } from '@/test/viewport';
import AdminNavigation from './AdminNavigation';

beforeEach(() => {
  vi.clearAllMocks();
  stubViewport(1280);
  vi.mocked(contentApi.adminGetSettings).mockResolvedValue({ data: { menu: [] } } as never);
  vi.mocked(redirectsAdminApi.list).mockResolvedValue({
    data: { count: 1, next: null, previous: null, results: [{ id: 6, from_path: '/viejo', to_path: '/nuevo', permanent: false, hits: 2, created_at: '' }] },
  } as never);
});

describe('AdminNavigation redirects', () => {
  it('lists redirects on the list contract and opens the import dialog', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion?q=viejo&tipo=0&orden=-hits' });
    const row = await screen.findByRole('row', { name: /\/viejo/ });
    expect(within(row).getByText('Temporal')).toBeInTheDocument();
    expect(redirectsAdminApi.list).toHaveBeenCalledWith({ page: 1, q: 'viejo', permanent: '0', ordering: '-hits' });
    await user.click(screen.getByRole('button', { name: /^Importar$/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Importar redirecciones' });
    expect(within(dialog).getByText('permanente')).toBeInTheDocument();
  });
});

describe('AdminNavigation menu editor', () => {
  it('shows an error and no «Guardar menú» when the stored menu fails to load', async () => {
    vi.mocked(contentApi.adminGetSettings).mockRejectedValue(new Error('500'));
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    expect(await screen.findByText('No se pudo cargar el menú del sitio')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar menú' })).not.toBeInTheDocument();
    expect(screen.queryByText(/usa el menú integrado/)).not.toBeInTheDocument();
    expect(contentApi.adminUpdateSettings).not.toHaveBeenCalled();
  });

  it('asks before resetting a custom menu to the built-in one', async () => {
    const user = userEvent.setup();
    vi.mocked(contentApi.adminGetSettings).mockResolvedValue({
      data: { menu: [{ label: 'Propio', items: [{ label: 'Inicio', to: '/', icon: '' }] }] },
    } as never);
    vi.mocked(contentApi.adminUpdateSettings).mockResolvedValue({ data: { menu: [] } } as never);
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    await user.click(await screen.findByRole('button', { name: /Volver al menú integrado/ }));
    expect(contentApi.adminUpdateSettings).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: '¿Volver al menú integrado?' });
    await user.click(within(dialog).getByRole('button', { name: 'Volver al menú integrado' }));
    expect(contentApi.adminUpdateSettings).toHaveBeenCalledWith({ menu: [] });
  });
});

// LIVE-CHECK 2026-12-02 C19: labelled controls, groups unlike links, compact rows, «Sin cambios».
describe('AdminNavigation menu editor layout', () => {
  const MENU = [
    { label: 'Familias', items: [
      { label: 'Colegiaturas y cafetería', to: '/pagos', icon: 'CircleDollarSign' },
      { label: 'Facturación', to: '/comunidad/facturacion', icon: 'Receipt' },
    ] },
    { label: 'Admisiones', items: [{ label: 'Costos', to: '/admisiones/costos', icon: '' }] },
  ];
  beforeEach(() => {
    vi.mocked(contentApi.adminGetSettings).mockResolvedValue({ data: { menu: MENU } } as never);
    vi.mocked(contentApi.adminUpdateSettings).mockResolvedValue({ data: {} } as never);
  });

  it('every control has a visible word and a name; nothing is an icon alone', async () => {
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    const group = await screen.findByRole('region', { name: 'Grupo 1: Familias' });
    for (const name of ['Subir el grupo «Familias»', 'Bajar el grupo «Familias»', 'Eliminar el grupo «Familias»',
      'Editar «Facturación»', 'Subir «Facturación»', 'Bajar «Facturación»', 'Quitar «Facturación»']) {
      const btn = within(group).getByRole('button', { name });
      expect(btn.textContent?.trim()).not.toBe('');
    }
    expect(within(group).getByRole('button', { name: 'Subir el grupo «Familias»' })).toBeDisabled();
  });

  it('groups and links are drawn differently, and a link shows its whole destination', async () => {
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    const group = await screen.findByRole('region', { name: 'Grupo 1: Familias' });
    expect(group).toHaveAttribute('data-menu-group');
    const links = within(group).getAllByRole('listitem');
    expect(links).toHaveLength(2);
    links.forEach((li) => expect(li).toHaveAttribute('data-menu-link'));
    expect(within(links[0]).getByText('Colegiaturas y cafetería')).toBeInTheDocument();
    // Collapsed: no form fields for the link until «Editar».
    expect(within(links[0]).queryByRole('textbox')).toBeNull();
  });

  it('moves a link with «Bajar» and saves the new order; «Sin cambios» before any edit', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    expect(await screen.findByRole('button', { name: 'Sin cambios en menú' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Bajar «Colegiaturas y cafetería»' }));
    const group = screen.getByRole('region', { name: 'Grupo 1: Familias' });
    expect(within(group).getAllByRole('listitem')[0]).toHaveTextContent('Facturación');
    expect(screen.getByText('Cambios sin guardar')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Guardar menú' }));
    const sent = vi.mocked(contentApi.adminUpdateSettings).mock.calls[0][0] as { menu: typeof MENU };
    expect(sent.menu[0].items.map((i) => i.label)).toEqual(['Facturación', 'Colegiaturas y cafetería']);
  });

  it('moves a whole group with «Bajar el grupo»', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    await user.click(await screen.findByRole('button', { name: 'Bajar el grupo «Familias»' }));
    expect(screen.getByRole('region', { name: 'Grupo 1: Admisiones' })).toBeInTheDocument();
  });

  it('the header and texts sections also say «Sin cambios» until edited', async () => {
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    expect(await screen.findByRole('button', { name: 'Sin cambios en encabezado y pie' })).toBeDisabled();
    expect(await screen.findByRole('button', { name: 'Sin cambios en textos' })).toBeDisabled();
  });
});

describe('AdminNavigation header, version 3 (2026-11-23)', () => {
  const LIVE = {
    header_buttons: [
      { label: 'Cafetería', href: '/login', icon: 'Coffee', primary: false },
      { label: 'Colegiaturas', href: 'https://interlaken.servoescolar.mx', icon: 'CircleDollarSign', primary: false },
      { label: 'Agendar visita', href: '/agendar-visita', primary: true },
    ],
    sticky_label: 'Agendar visita', sticky_href: '/agendar-visita',
  };

  it('names what the saved header still lacks and «Usar la versión 3» fills the form (saved only with «Guardar»)', async () => {
    const user = userEvent.setup();
    vi.mocked(contentApi.adminGetSettings).mockResolvedValue({ data: { menu: [], chrome: LIVE } } as never);
    vi.mocked(contentApi.adminUpdateSettings).mockResolvedValue({ data: {} } as never);
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    const notice = await screen.findByText('El encabezado aún no está como la versión 3 aprobada');
    const box = notice.closest('[data-header-v3-notice]') as HTMLElement;
    expect(within(box).getAllByRole('listitem')).toHaveLength(3);
    // Three buttons: no «Agregar botón», and a warning about 1024 px.
    expect(screen.queryByRole('button', { name: /Agregar botón/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Con 3 botones el encabezado queda muy justo/)).toBeInTheDocument();

    await user.click(within(box).getByRole('button', { name: 'Usar la versión 3' }));
    expect(contentApi.adminUpdateSettings).not.toHaveBeenCalled();
    expect(screen.queryByText('El encabezado aún no está como la versión 3 aprobada')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('Portal Cafetería')).toBeInTheDocument();
    expect(screen.getByLabelText('Botón de la barra móvil')).toHaveValue('Pagos');

    await user.click(screen.getByRole('button', { name: 'Guardar encabezado y pie' }));
    const sent = vi.mocked(contentApi.adminUpdateSettings).mock.calls[0][0] as { chrome: Record<string, unknown> };
    expect(sent.chrome.header_buttons).toEqual([
      { label: 'Portal Cafetería', href: '/login', icon: 'Coffee' },
      { label: 'Colegiaturas', href: 'https://interlaken.servoescolar.mx/', icon: 'CreditCard' },
    ]);
    expect([sent.chrome.sticky_label, sent.chrome.sticky_href]).toEqual(['Pagos', '/pagos']);
  }, 15_000);

  it('no notice once the header is version 3', async () => {
    vi.mocked(contentApi.adminGetSettings).mockResolvedValue({ data: { menu: [], chrome: {} } } as never);
    renderWithProviders(<AdminNavigation />, { route: '/admin/navegacion' });
    expect(await screen.findByRole('button', { name: /Agregar botón/ })).toBeInTheDocument();
    expect(screen.queryByText('El encabezado aún no está como la versión 3 aprobada')).not.toBeInTheDocument();
  });
});
