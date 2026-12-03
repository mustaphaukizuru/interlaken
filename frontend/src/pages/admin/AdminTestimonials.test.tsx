import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => 't'), dismiss: vi.fn() } }));
vi.mock('@/services/AdminContentApi', () => ({
  testimonialsAdminApi: { list: vi.fn(), export: vi.fn(), bulk: vi.fn() },
}));
vi.mock('@/services/api', () => ({
  contentApi: { adminDeleteTestimonial: vi.fn(), adminUpdateTestimonial: vi.fn(), adminCreateTestimonial: vi.fn() },
  downloadBlob: vi.fn(),
}));

import { testimonialsAdminApi } from '@/services/AdminContentApi';
import { contentApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { stubViewport } from '@/test/viewport';
import AdminTestimonials from './AdminTestimonials';
import { reorderPatches } from '@/components/admin/testimonials/reorderPatches';

beforeEach(() => {
  vi.clearAllMocks();
  stubViewport(1280);
  vi.mocked(testimonialsAdminApi.list).mockResolvedValue({
    data: { count: 1, next: null, previous: null, results: [{ id: 5, quote: 'Excelente colegio', author: 'Ana', role: 'Mamá', level: '', is_published: true, order: 3, created_at: '' }] },
  } as never);
  vi.mocked(contentApi.adminUpdateTestimonial).mockResolvedValue({ data: {} } as never);
});

const row = (id: number, author: string, order: number) => ({ id, quote: `Frase de ${author}`, author, role: '', level: '', is_published: true, order, created_at: '' });

describe('reorderPatches', () => {
  it('numbers the list 1..n and keeps only the rows that change', () => {
    expect(reorderPatches([row(1, 'A', 1), row(2, 'B', 2), row(3, 'C', 3)], 2, 1)).toEqual([{ id: 3, order: 2 }, { id: 2, order: 3 }]);
    // Every «Orden» at 0 (live, 2026-12-02): the first move numbers them all.
    expect(reorderPatches([row(1, 'A', 0), row(2, 'B', 0), row(3, 'C', 0)], 0, 1)).toEqual([{ id: 2, order: 1 }, { id: 1, order: 2 }, { id: 3, order: 3 }]);
  });
});

describe('AdminTestimonials', () => {
  it('has no number inputs: Subir and Bajar save the swapped orders (LIVE-CHECK C22)', async () => {
    vi.mocked(testimonialsAdminApi.list).mockResolvedValue({
      data: { count: 3, next: null, previous: null, results: [row(1, 'Ana', 1), row(2, 'Beto', 2), row(3, 'Carla', 3)] },
    } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminTestimonials />, { route: '/admin/testimonios' });
    await screen.findByText('Carla');
    expect(screen.queryByRole('spinbutton')).toBeNull();
    // The ends cannot move further.
    expect(screen.getByRole('button', { name: 'Subir el testimonio de Ana' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Bajar el testimonio de Carla' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Subir el testimonio de Carla' }));
    await waitFor(() => expect(contentApi.adminUpdateTestimonial).toHaveBeenCalledTimes(2));
    expect(contentApi.adminUpdateTestimonial).toHaveBeenNthCalledWith(1, 3, { order: 2 });
    expect(contentApi.adminUpdateTestimonial).toHaveBeenNthCalledWith(2, 2, { order: 3 });

    vi.mocked(contentApi.adminUpdateTestimonial).mockClear();
    await user.click(screen.getByRole('button', { name: 'Bajar el testimonio de Ana' }));
    await waitFor(() => expect(contentApi.adminUpdateTestimonial).toHaveBeenCalledTimes(2));
    expect(contentApi.adminUpdateTestimonial).toHaveBeenNthCalledWith(1, 2, { order: 1 });
    expect(contentApi.adminUpdateTestimonial).toHaveBeenNthCalledWith(2, 1, { order: 2 });
  });

  it('shows the position; with a filter it explains why the order cannot change here', async () => {
    renderWithProviders(<AdminTestimonials />, { route: '/admin/testimonios?publicado=1' });
    await screen.findByText('Ana');
    expect(testimonialsAdminApi.list).toHaveBeenCalledWith(expect.objectContaining({ published: '1' }));
    expect(screen.queryByRole('button', { name: /Subir el testimonio/ })).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('numbers the rows in the site order', async () => {
    vi.mocked(testimonialsAdminApi.list).mockResolvedValue({
      data: { count: 2, next: null, previous: null, results: [row(1, 'Ana', 0), row(2, 'Beto', 0)] },
    } as never);
    renderWithProviders(<AdminTestimonials />, { route: '/admin/testimonios' });
    const beto = (await screen.findByText('Beto')).closest('tr')!;
    expect(within(beto).getByText('2')).toBeInTheDocument();
  });
});
