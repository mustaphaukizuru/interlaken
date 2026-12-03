import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/services/pricingAdminApi', () => ({ pricingAdminApi: { years: vi.fn(), setYears: vi.fn() } }));
vi.mock('@/services/api', () => ({
  contentApi: { adminUpdateSettings: vi.fn() },
  portalApi: { schoolYearPreview: vi.fn() },
}));

import { pricingAdminApi } from '@/services/pricingAdminApi';
import { contentApi, portalApi } from '@/services/api';
import { alignMonth, nextCycleSentence, SchoolCycleCard } from './SchoolCycleCard';

const d = (y: number, m: number, day = 1) => new Date(y, m - 1, day);

describe('«Ciclo escolar» sentence', () => {
  it('January rule (as until now)', () => {
    expect(nextCycleSentence(1, d(2026, 11, 22))).toBe('Hoy el sitio anuncia el ciclo 2026–2027. A partir del 1 de enero de 2027 anunciará el 2027–2028.');
  });
  it('a month still ahead this year', () => {
    expect(nextCycleSentence(11, d(2026, 10, 1))).toBe('Hoy el sitio anuncia el ciclo 2026–2027. A partir del 1 de noviembre de 2026 anunciará el 2027–2028.');
  });
  it('a month already reached', () => {
    expect(nextCycleSentence(11, d(2026, 11, 22))).toBe('Hoy el sitio anuncia el ciclo 2027–2028. A partir del 1 de noviembre de 2027 anunciará el 2028–2029.');
  });
  it('the month that makes the announcement say the Costos cycle', () => {
    expect(alignMonth(2027, d(2026, 12, 2))).toBe(12);
    expect(alignMonth(2027, d(2026, 10, 15))).toBe(10);
    expect(alignMonth(2027, d(2026, 6, 1))).toBeNull();   // no month already reached moves it yet
    expect(alignMonth(2029, d(2026, 12, 2))).toBeNull();
  });
});

// 2 December 2026 with the January switch, as production: Costos has 2027 prices for two sections.
describe('Ajustes › Ciclo escolar (LIVE-CHECK 2026-12-02, C8)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(d(2026, 12, 2));
    vi.mocked(pricingAdminApi.years).mockResolvedValue({
      data: { years: { fees: 2027, tuition: 2027, insurance: 2026, extras: 2026, daycare: 2026 }, admissions_next_from_month: 1 },
    } as never);
    vi.mocked(portalApi.schoolYearPreview).mockResolvedValue({ data: { current_cycle: '2026-2027' } } as never);
    vi.mocked(contentApi.adminUpdateSettings).mockResolvedValue({ data: {} } as never);
  });
  afterEach(() => vi.useRealTimers());

  const part = (term: string) => screen.getByText(term, { selector: 'dt' }).parentElement!;

  it('shows what each part says today and warns when families read two cycles', async () => {
    renderWithProviders(<SchoolCycleCard value={1} loaded />, { route: '/admin/ajustes#ciclo' });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'El anuncio dice 2026–2027 y Costos, 2027–2028: las familias leen dos ciclos distintos. Para que coincidan, anuncie el ciclo siguiente desde el 1 de diciembre (o un mes anterior).',
    );
    expect(part('Anuncio del sitio')).toHaveTextContent('2026–2027');
    expect(part('Costos')).toHaveTextContent('2027–2028Precios pendientes en Seguros y credenciales, Extraescolares y Estancia.');
    expect(within(part('Costos')).getByRole('link', { name: 'Año de los precios' })).toHaveAttribute('href', '/admin/costos');
    expect(part('Ficha de inscripción')).toHaveTextContent('2026–2027 o 2027–2028');
    expect(await within(part('Alumnos')).findByText('2026–2027')).toBeInTheDocument();
    expect(within(part('Alumnos')).getByRole('link', { name: 'Nuevo ciclo escolar' })).toHaveAttribute('href', '/admin/nuevo-ciclo');
    expect(document.getElementById('ciclo')).toHaveAccessibleName('Ciclo escolar');
    expect(document.body.textContent).not.toContain('{{ciclo}}');
  });

  it('with the switch month reached, both say 2027–2028 and the warning goes', async () => {
    renderWithProviders(<SchoolCycleCard value={11} loaded />);
    expect(await screen.findByText('Precios pendientes en Seguros y credenciales, Extraescolares y Estancia.', { exact: false })).toBeInTheDocument();
    expect(part('Anuncio del sitio')).toHaveTextContent('2027–2028');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText(/Hoy el sitio anuncia el ciclo 2027–2028/)).toBeInTheDocument();
  });

  it('saves the month at once', async () => {
    renderWithProviders(<SchoolCycleCard value={1} loaded />);
    await userEvent.selectOptions(screen.getByLabelText('Anunciar el ciclo siguiente desde el'), '11');
    expect(contentApi.adminUpdateSettings).toHaveBeenCalledWith({ admissions_next_from_month: 11 });
  });
});
