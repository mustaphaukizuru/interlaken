import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The weekly chart draws with the charting library, which needs a real layout: its numbers are checked through the table.
vi.mock('./PaymentAttemptsTrend', () => ({ default: ({ weekly }: { weekly: unknown[] }) => <div data-testid="trend">{weekly.length} semanas</div> }));

import { PaymentAttemptsSection } from './PaymentAttemptsSection';
import type { PaymentAttemptsReport } from '@/types/paymentAttempts';

/** The 45 days to 2026-12-10, as reviewed with the owner. */
export const REPORT: PaymentAttemptsReport = {
  days: 45, since: '2026-10-27', until: '2026-12-10',
  attempts: 76, approved: 35, refused: 4, walked_away: 37, families: 31, families_paid: 24,
  outcomes: [
    { key: 'approved', label: 'Aprobados', count: 35 },
    { key: 'reopened', label: 'La familia abrió otro intento', count: 14 },
    { key: 'cancelled', label: 'Cancelados por la familia', count: 13 },
    { key: 'expired', label: 'Ventana de pago sin terminar', count: 10 },
    { key: 'refused', label: 'Rechazados por el banco o la tarjeta', count: 4 },
  ],
  tries: [
    { key: 'first', label: 'Al primer intento', count: 13 },
    { key: 'second', label: 'Al segundo intento', count: 7 },
    { key: 'third_or_more', label: 'Al tercero o después', count: 4 },
    { key: 'never', label: 'Aún no han pagado', count: 7 },
  ],
  weekly: [
    { week: '2026-11-23', attempts: 12, approved: 6 },
    { week: '2026-11-30', attempts: 9, approved: 5 },
    { week: '2026-12-07', attempts: 22, approved: 11 },
  ],
  median_minutes: { approved: 1.8, cancelled: 1.9, expired: 50.2 },
  left_out: { count: 43, periods: ['el 3 y 4 de diciembre de 2026, cuando una falla del sistema impedía pagar'] },
};

const show = (props: Partial<Parameters<typeof PaymentAttemptsSection>[0]> = {}) =>
  render(<PaymentAttemptsSection report={REPORT} days={45} onDays={() => undefined} {...props} />);

describe('PaymentAttemptsSection', () => {
  it('leads with the four figures, each with what it is counted against', async () => {
    show();
    expect(screen.getByRole('heading', { name: 'Cómo terminan los intentos de pago con tarjeta' })).toBeInTheDocument();
    expect(screen.getByText(/Del 27 oct al 10 dic · 76 intentos de 31 familias/)).toBeInTheDocument();
    const figure = (label: string) => screen.getByText(label).parentElement as HTMLElement;
    expect(figure('Intentos aprobados')).toHaveTextContent('46%35 de 76 intentos');
    expect(figure('Familias que pagaron')).toHaveTextContent('24 de 3177% de las que lo intentaron');
    expect(figure('La familia no terminó')).toHaveTextContent('37');
    expect(figure('Rechazados por el banco')).toHaveTextContent('45% de los intentos');
    expect(await screen.findByTestId('trend')).toHaveTextContent('3 semanas');
  });

  it('draws one bar per ending, largest first, its length in proportion and its count at the tip', () => {
    show();
    const chart = screen.getByRole('region', { name: 'Intentos según cómo terminaron' });
    const rows = within(chart).getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('aria-label'))).toEqual([
      'Aprobados: 35 intentos, 46%',
      'La familia abrió otro intento: 14 intentos, 18%',
      'Cancelados por la familia: 13 intentos, 17%',
      'Ventana de pago sin terminar: 10 intentos, 13%',
      'Rechazados por el banco o la tarjeta: 4 intentos, 5%',
    ]);
    const lengths = rows.map((r) => Number((r.querySelector('[data-bar]') as HTMLElement).dataset.length));
    expect(lengths).toEqual([1, 14 / 35, 13 / 35, 10 / 35, 4 / 35]);
    // every mark can take the focus, and the share shows beside its count (hover or focus)
    expect(rows.every((r) => r.tabIndex === 0)).toBe(true);
    expect(rows[0].querySelector('[data-detail]')).toHaveTextContent('46% de los intentos');
  });

  it('keeps the tries in their own order, also when one is zero', () => {
    show({ report: { ...REPORT, tries: REPORT.tries.map((t) => (t.key === 'third_or_more' ? { ...t, count: 0 } : t)) } });
    const chart = screen.getByRole('region', { name: 'Intentos que necesitó cada familia para pagar' });
    const rows = within(chart).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent?.replace(/\d.*$/, '').trim())).toEqual(['Al primer intento', 'Al segundo intento', 'Al tercero o después', 'Aún no han pagado']);
    expect(rows[0]).toHaveAttribute('aria-label', 'Al primer intento: 13 familias, 42%');
    expect(rows[0].querySelector('[data-detail]')).toHaveTextContent('42% de las familias');
    expect((rows[2].querySelector('[data-bar]') as HTMLElement).dataset.length).toBe('0');
    expect(rows[2]).toHaveAttribute('aria-label', 'Al tercero o después: 0 familias, 0%');
  });

  it('says how long people stay in the window and what was left out', () => {
    show();
    expect(screen.getByText(/quien paga tarda 1.8 min; quien cancela lo hace a los 1.9 min; una ventana sin terminar queda abierta 50 min\./)).toBeInTheDocument();
    expect(screen.getByText(/No incluye 43 intentos de el 3 y 4 de diciembre de 2026, cuando una falla del sistema impedía pagar\./)).toBeInTheDocument();
  });

  it('gives every number again in a table', async () => {
    show();
    await userEvent.setup().click(screen.getByText('Ver los datos en tabla'));
    const outcomes = screen.getByRole('table', { name: 'Cómo terminaron' });
    expect(within(outcomes).getByRole('row', { name: 'Aprobados 35 46%' })).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Intentos por familia' })).getByRole('row', { name: 'Aún no han pagado 7 23%' })).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Por semana' })).getByRole('row', { name: '7 dic 22 11' })).toBeInTheDocument();
  });

  it('changes the period from one row of presets above the charts', async () => {
    const onDays = vi.fn();
    show({ onDays });
    const group = screen.getByRole('group', { name: 'Periodo' });
    expect(within(group).getByRole('button', { name: '45 días' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.setup().click(within(group).getByRole('button', { name: '90 días' }));
    expect(onDays).toHaveBeenCalledWith(90);
  });

  it('keeps the last charts on screen, dimmed, while another period loads', () => {
    const { container } = show({ isFetching: true });
    expect(container.querySelector('.opacity-60')).not.toBeNull();
    expect(screen.getByRole('region', { name: 'Intentos según cómo terminaron' })).toBeInTheDocument();
  });

  it('has a loading, an empty and an error state', async () => {
    const { rerender } = render(<PaymentAttemptsSection report={undefined} days={45} onDays={() => undefined} isLoading />);
    expect(screen.getByLabelText('Cargando los intentos de pago')).toBeInTheDocument();
    rerender(<PaymentAttemptsSection report={{ ...REPORT, attempts: 0, outcomes: [], families: 0 }} days={45} onDays={() => undefined} />);
    expect(screen.getByText('Sin intentos de pago en este periodo')).toBeInTheDocument();
    const onRetry = vi.fn();
    rerender(<PaymentAttemptsSection report={undefined} days={45} onDays={() => undefined} isError onRetry={onRetry} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(onRetry).toHaveBeenCalled();
    // the period stays reachable in every state
    expect(screen.getByRole('group', { name: 'Periodo' })).toBeInTheDocument();
  });
});
