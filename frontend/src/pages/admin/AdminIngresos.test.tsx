import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/services/ingresos', () => ({ ingresosApi: { report: vi.fn(), export: vi.fn() } }));

import AdminIngresos from './AdminIngresos';
import { ingresosApi } from '@/services/ingresos';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useAuthStore } from '@/store/authStore';
import { presetPeriod } from '@/lib/reportPeriod';
import { schoolToday } from '@/lib/schoolDay';

const api = vi.mocked(ingresosApi);
const CHANNELS = [
  { key: 'portal', label: 'Portal (tarjeta en línea)' },
  { key: 'desk_cash', label: 'Recepción · efectivo' },
  { key: 'desk_card', label: 'Recepción · tarjeta' },
  { key: 'desk_link', label: 'Recepción · liga de pago' },
  { key: 'desk_transfer', label: 'Recepción · transferencia' },
  { key: 'pos', label: 'Caja de cafetería (POS)' },
];
const zero = { portal: '0.00', desk_cash: '0.00', desk_card: '0.00', desk_link: '0.00', desk_transfer: '0.00', pos: '0.00', total: '0.00', count: 0, pending_load: '0.00', to_verify: '0.00' };

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 1, email: 'dir@x.mx', role: 'admin', full_name: 'Dirección Prueba' } as never });
  api.report.mockResolvedValue({ data: {
    start: '2026-11-01', end: '2026-11-30', channels: CHANNELS,
    rows: [
      { ...zero, day: '2026-11-26', portal: '300.00', desk_cash: '240.00', pos: '100.00', total: '640.00', count: 4, pending_load: '40.00' },
      { ...zero, day: '2026-11-27' },
    ],
    totals: { ...zero, portal: '300.00', desk_cash: '240.00', pos: '100.00', total: '640.00', count: 4, pending_load: '40.00', to_verify: '150.00' },
  } } as never);
});

describe('AdminIngresos', () => {
  it('shows the period totals by channel, the day rows and the notes', async () => {
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos' });
    const table = await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    expect(within(table).getAllByRole('row')).toHaveLength(5); // 2 header rows («Recepción» group), 2 days, total
    const totals = screen.getByLabelText('Totales del periodo');
    expect(within(totals).getByText('Caja de cafetería (POS)')).toBeInTheDocument();
    expect(within(totals).getByText('4 recargas')).toBeInTheDocument();
    expect(within(totals).getByText('Recepción · transferencia')).toBeInTheDocument();
    expect(screen.getByText(/pendiente de cargar en Loyverse/)).toBeInTheDocument();
    expect(screen.getByText(/por verificar \(MultiCobros o el banco\)/)).toBeInTheDocument();
    // «Esta semana» first: Monday to today.
    expect(screen.getByRole('radio', { name: 'Esta semana' })).toHaveAttribute('aria-checked', 'true');
    expect(api.report).toHaveBeenCalledWith(presetPeriod('semana', schoolToday()));
  });

  it('C11: «Total» first, short column names with the full one kept, «$0.00» for nothing', async () => {
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos' });
    const table = await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    const tiles = within(screen.getByLabelText('Totales del periodo')).getAllByRole('term');
    expect(tiles[0]).toHaveTextContent('Total');
    // One or two words on screen, the server's full name in the tooltip and for screen readers.
    const cash = within(table).getByRole('columnheader', { name: 'Recepción · efectivo' });
    expect(cash).toHaveAttribute('title', 'Recepción · efectivo');
    expect(cash.querySelector('[aria-hidden="true"]')).toHaveTextContent(/^Efectivo$/);
    expect(within(table).getByRole('columnheader', { name: 'Recepción' })).toHaveAttribute('colspan', '4');
    expect(within(table).getByRole('columnheader', { name: 'Caja de cafetería (POS)' })).toHaveTextContent('Caja POS');
    // The empty day reads «$0.00» in every cell, never a faint dot.
    const quiet = within(table).getByRole('rowheader', { name: /27 nov/ }).closest('tr')!;
    expect(within(quiet).getAllByText('$0.00')).toHaveLength(7);
    expect(quiet).not.toHaveTextContent('·');
  });

  it('A10: the table scroll area is a named stop for the keyboard', async () => {
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos' });
    await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    const region = screen.getByRole('region', { name: /Ingresos por día y canal: desplácese/ });
    expect(region).toHaveAttribute('tabindex', '0');
    region.focus();
    expect(region).toHaveFocus();
  });

  it('opens on «Este mes» from the «Ingresos este mes» cards (A14)', async () => {
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos?periodo=mes' });
    await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    expect(screen.getByRole('radio', { name: 'Este mes' })).toHaveAttribute('aria-checked', 'true');
    expect(api.report).toHaveBeenCalledWith(presetPeriod('mes', schoolToday()));
  });

  it('ignores an unknown «periodo» and keeps «Esta semana»', async () => {
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos?periodo=siempre' });
    await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    expect(screen.getByRole('radio', { name: 'Esta semana' })).toHaveAttribute('aria-checked', 'true');
  });

  it('offers «Hoy», «Esta semana», «Este mes», «Mes anterior» and a date range', async () => {
    const user = userEvent.setup();
    const today = schoolToday();
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos' });
    await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    const tabs = within(screen.getByRole('radiogroup', { name: 'Periodo' })).getAllByRole('radio').map((t) => t.textContent);
    expect(tabs).toEqual(['Hoy', 'Esta semana', 'Este mes', 'Mes anterior', 'Rango de fechas']);
    await user.click(screen.getByRole('radio', { name: 'Hoy' }));
    await waitFor(() => expect(api.report).toHaveBeenLastCalledWith({ from: today, to: today }));
    await user.click(screen.getByRole('radio', { name: 'Mes anterior' }));
    await waitFor(() => expect(api.report).toHaveBeenLastCalledWith(presetPeriod('mes_anterior', today)));
    await user.click(screen.getByRole('radio', { name: 'Rango de fechas' }));
    expect(screen.getByLabelText('Desde')).toHaveValue(presetPeriod('mes_anterior', today).from);
  });

  it('prints with the school header, the period and who printed it', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const user = userEvent.setup();
    renderWithProviders(<AdminIngresos />, { route: '/admin/ingresos' });
    await screen.findByRole('table', { name: 'Ingresos por día y canal' });
    await user.click(screen.getByRole('button', { name: /Imprimir/ }));
    await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
    const sheet = screen.getByText(/^Periodo: /).closest('header')!;
    expect(sheet).toHaveTextContent('Colegio Interlaken · Cafetería');
    expect(within(sheet).getByRole('heading', { level: 1, hidden: true })).toHaveTextContent('Ingresos de cafetería');
    expect(sheet).toHaveTextContent(/Impreso por Dirección Prueba el/);
    expect([...document.querySelectorAll('style')].some((el) => el.textContent?.includes('size: letter'))).toBe(true);
    print.mockRestore();
  });
});
