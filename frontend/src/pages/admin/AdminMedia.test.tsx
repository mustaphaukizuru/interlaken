import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => 't'), dismiss: vi.fn() } }));
vi.mock('@/services/AdminContentApi', () => ({
  mediaAdminApi: { list: vi.fn(), export: vi.fn(), bulk: vi.fn(), upload: vi.fn() },
}));
vi.mock('@/services/api', () => ({
  contentApi: { adminDeleteMedia: vi.fn(), adminUpdateMedia: vi.fn() },
  downloadBlob: vi.fn(),
}));

import { mediaAdminApi } from '@/services/AdminContentApi';
import { renderWithProviders } from '@/test/renderWithProviders';
import { stubViewport } from '@/test/viewport';
import AdminMedia from './AdminMedia';

const list = vi.mocked(mediaAdminApi.list);
const upload = vi.mocked(mediaAdminApi.upload);
const bulk = vi.mocked(mediaAdminApi.bulk);

const ASSET = {
  id: 3, filename: 'campus.jpg', content_type: 'image/jpeg', size: 20480, width: 800, height: 600, alt: '', caption: '',
  focal_x: 0.5, focal_y: 0.5, tags: '', urls: { original: '/x.jpg' }, referenced: false, created_at: '2026-09-20T10:00:00Z',
};

const file = (name: string, type: string, size = 1024) => {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

beforeEach(() => {
  vi.clearAllMocks();
  stubViewport(1280);
  list.mockResolvedValue({ data: { count: 1, next: null, previous: null, results: [ASSET] } } as never);
});

describe('AdminMedia', () => {
  it('drag-and-drop upload reports every file: ok, too big, wrong type and duplicate', async () => {
    upload
      .mockResolvedValueOnce({ data: { ...ASSET, id: 9, filename: 'nueva.png' } } as never)
      .mockRejectedValueOnce({ response: { status: 409, data: { detail: 'Ya existe en la biblioteca: campus.jpg.', existing: ASSET } } });
    renderWithProviders(<AdminMedia />, { route: '/admin/contenido/medios' });
    await screen.findByText('campus.jpg');
    const files = [
      file('nueva.png', 'image/png'),
      file('enorme.jpg', 'image/jpeg', 11 * 1024 * 1024),
      file('doc.pdf', 'application/pdf'),
      file('copia.jpg', 'image/jpeg'),
    ];
    fireEvent.drop(screen.getByTestId('media-dropzone'), { dataTransfer: { files } });
    const report = await screen.findByRole('list', { name: 'Archivos subidos' });
    await waitFor(() => expect(within(report).getByText('Subida')).toBeInTheDocument());
    expect(within(report).getByText(/el límite es 10 MB/)).toBeInTheDocument();
    expect(within(report).getByText('Solo imágenes JPG, PNG, WebP o GIF.')).toBeInTheDocument();
    expect(await within(report).findByText('Ya existe en la biblioteca: campus.jpg.')).toBeInTheDocument();
    expect(upload).toHaveBeenCalledTimes(2); // invalid files never leave the browser
    await userEvent.click(within(report).getByRole('button', { name: 'Ya existe: usar el existente' }));
    expect(await screen.findByRole('dialog', { name: 'Detalles de la imagen' })).toBeInTheDocument();
  });

  it('maps filters and sends the tag with the add_tag bulk dry run', async () => {
    const user = userEvent.setup();
    bulk.mockResolvedValue({ data: { action: 'add_tag', requested: 1, ok: 1, failed: [], skipped: [], dry_run: true } } as never);
    renderWithProviders(<AdminMedia />, { route: '/admin/contenido/medios?uso=1&tipo=jpeg&alt=1' });
    await screen.findByText('campus.jpg');
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ unreferenced: '1', type: 'jpeg', missing_alt: '1' }));
    await user.click(screen.getByRole('checkbox', { name: 'Seleccionar imagen campus.jpg' }));
    await user.click(within(screen.getByRole('region', { name: 'Acciones en lote' })).getByRole('button', { name: 'Agregar etiqueta' }));
    await user.type(await screen.findByLabelText('Etiqueta'), 'campus');
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    await waitFor(() => expect(bulk).toHaveBeenCalledWith(expect.objectContaining({ action: 'add_tag', ids: [3], dry_run: true, payload: { tag: 'campus' } })));
  });

  it('shows the images as a grid of cards that say «Sin texto alternativo», not a table (C24)', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue({ data: { count: 2, next: null, previous: null, results: [
      ASSET,
      { ...ASSET, id: 4, filename: 'patio.jpg', alt: 'Patio de primaria', referenced: true, urls: { original: '/p.jpg', thumb: '/p-thumb.webp' } },
    ] } } as never);
    renderWithProviders(<AdminMedia />, { route: '/admin/contenido/medios' });
    const grid = await screen.findByRole('list', { name: 'Imágenes de la biblioteca' });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    const tiles = within(grid).getAllByTestId('media-tile');
    expect(tiles).toHaveLength(2);
    expect(within(tiles[0]).getByText('Sin texto alternativo')).toBeInTheDocument();
    expect(screen.queryByText('Sin alt')).not.toBeInTheDocument();
    expect(within(tiles[1]).getByText('Patio de primaria')).toBeInTheDocument();
    expect(within(tiles[1]).getByText('En uso')).toBeInTheDocument();
    // The larger variant, not the original, fills the card.
    expect(tiles[1].querySelector('img')).toHaveAttribute('src', '/p-thumb.webp');
    // Every card has a labelled way in; the modal keeps alt text, copy and delete.
    await user.click(within(tiles[0]).getByRole('button', { name: 'Editar campus.jpg' }));
    const dialog = await screen.findByRole('dialog', { name: 'Detalles de la imagen' });
    expect(within(dialog).getByRole('button', { name: /Eliminar/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /URL original/ })).toBeInTheDocument();
  });

  it('orders through a labelled select and selects the whole page (C24)', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AdminMedia />, { route: '/admin/contenido/medios' });
    await screen.findByText('campus.jpg');
    await user.selectOptions(screen.getByLabelText('Ordenar'), 'Sin texto alternativo primero');
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ ordering: 'alt' })));
    await user.click(screen.getByRole('checkbox', { name: 'Seleccionar las de esta página' }));
    expect(screen.getByRole('checkbox', { name: 'Seleccionar imagen campus.jpg' })).toBeChecked();
    expect(within(screen.getByRole('region', { name: 'Acciones en lote' })).getByText('1')).toBeInTheDocument();
  });

  it('a search with no match offers «Limpiar filtros»', async () => {
    list.mockResolvedValue({ data: { count: 0, next: null, previous: null, results: [] } } as never);
    renderWithProviders(<AdminMedia />, { route: '/admin/contenido/medios?q=zzz' });
    expect(await screen.findByText('Sin resultados')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Limpiar filtros' })).toBeInTheDocument();
  });
});
