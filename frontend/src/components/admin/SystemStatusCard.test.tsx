import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';
import { coreApi, type SystemStatus } from '@/services/api';
import { SystemStatusCard } from './SystemStatusCard';

vi.mock('@/services/api', async (orig) => {
  const real = await orig<typeof import('@/services/api')>();
  return { ...real, coreApi: { ...real.coreApi, getSystemStatus: vi.fn() } };
});
const getStatus = vi.mocked(coreApi.getSystemStatus);

const base: SystemStatus = {
  level: 'ok',
  title: 'Todo funciona con normalidad',
  checked_at: '2026-12-17T19:30:00-06:00',
  items: [
    { key: 'database', label: 'Base de datos', level: 'ok', text: 'Responde con normalidad.', at: null },
    { key: 'backup', label: 'Copia de seguridad nocturna', level: 'ok', text: 'Hecha la última noche.', at: '2026-12-17T02:30:00-06:00' },
  ],
  errors: { days: 7, server: 0, browser: 0, recent: [] },
};
const reply = (s: SystemStatus) => getStatus.mockResolvedValue({ data: s } as never);

describe('SystemStatusCard', () => {
  beforeEach(() => getStatus.mockReset());

  it('says everything works, folded, with no errors', async () => {
    reply(base);
    renderWithProviders(<SystemStatusCard />);
    expect(await screen.findByText('Todo funciona con normalidad')).toBeInTheDocument();
    expect(screen.getByText('Sin errores en los últimos 7 días.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver detalle' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Base de datos')).toBeNull();
  });

  it('opens by itself when something needs attention, and lists the errors in plain words', async () => {
    reply({
      ...base,
      level: 'warning',
      title: 'Funciona, con algo por revisar',
      items: [...base.items, { key: 'offsite', label: 'Copia fuera del servidor', level: 'warning', text: 'Sin copia externa: las copias solo están en el servidor.', at: null }],
      errors: {
        days: 7, server: 2, browser: 1,
        recent: [{ summary: 'La revisión automática del sitio falló', where: '/healthz', source: 'server', count: 2, last_at: '2026-12-17T18:56:27-06:00' }],
      },
    });
    renderWithProviders(<SystemStatusCard />);
    expect(await screen.findByText('Funciona, con algo por revisar')).toBeInTheDocument();
    expect(screen.getByText(/3 errores en los últimos 7 días \(2 en el servidor, 1 en navegadores\)/)).toBeInTheDocument();
    expect(screen.getByText('Copia fuera del servidor')).toBeInTheDocument();
    expect(screen.getByText('La revisión automática del sitio falló')).toBeInTheDocument();
    expect(screen.getByText('(2 veces)')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ocultar detalle' }));
    expect(screen.queryByText('Copia fuera del servidor')).toBeNull();
  });

  it('stays out of the way when it cannot be read', async () => {
    // A failed request (as other cards' tests do: a rejected mock fails the test runner itself).
    getStatus.mockResolvedValue(undefined as never);
    const { container } = renderWithProviders(<SystemStatusCard />);
    await waitFor(() => expect(getStatus).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector('#estado-sistema')).toBeNull());
  });
});
