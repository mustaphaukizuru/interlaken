import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

const adminAttempts = vi.fn();
vi.mock('@/services/api', () => ({ paymentsApi: { adminAttempts: (days: number) => adminAttempts(days) } }));

import { PaymentAttemptsSummary } from './PaymentAttemptsSummary';
import { renderWithProviders } from '@/test/renderWithProviders';
import type { PaymentAttemptsReport } from '@/types/paymentAttempts';

const report = (over: Partial<PaymentAttemptsReport> = {}): PaymentAttemptsReport => ({
  days: 30, since: '2026-11-11', until: '2026-12-10', attempts: 60, approved: 27, refused: 3, walked_away: 30, families: 26, families_paid: 20,
  outcomes: [], tries: [], weekly: [], median_minutes: { approved: null, cancelled: null, expired: null }, left_out: { count: 0, periods: [] }, ...over,
});

beforeEach(() => adminAttempts.mockReset());

describe('PaymentAttemptsSummary (Inicio)', () => {
  it('shows the approved share as a meter, with the figures that explain the rest and a way to the charts', async () => {
    adminAttempts.mockResolvedValue({ data: report() });
    renderWithProviders(<PaymentAttemptsSummary />, { route: '/admin' });
    const meter = await screen.findByRole('meter', { name: 'Intentos de pago aprobados' });
    expect(adminAttempts).toHaveBeenCalledWith(30);
    expect(meter).toHaveAttribute('aria-valuenow', '45');
    expect(meter).toHaveAttribute('aria-valuetext', '45%: 27 de 60 intentos');
    expect((meter.firstElementChild as HTMLElement).style.width).toBe('45%');
    expect(screen.getByText('27 de 60 intentos')).toBeInTheDocument();
    expect(screen.getByText('20 de 26')).toBeInTheDocument();
    expect(screen.getByText('La familia no terminó').nextElementSibling).toHaveTextContent('30');
    expect(screen.getByText('Rechazados por el banco').nextElementSibling).toHaveTextContent('3');
    expect(screen.getByRole('link', { name: /Ver cómo terminan los intentos/ })).toHaveAttribute('href', '/admin/pagos#intentos');
  });

  it('says so when nobody tried to pay in the period', async () => {
    adminAttempts.mockResolvedValue({ data: report({ attempts: 0, approved: 0 }) });
    renderWithProviders(<PaymentAttemptsSummary />, { route: '/admin' });
    expect(await screen.findByText('Sin intentos de pago con tarjeta en los últimos 30 días.')).toBeInTheDocument();
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
  });

  it('leaves «Inicio» alone when the numbers cannot be loaded', async () => {
    // An answer with nothing in it: the request «worked» and reading it fails, as after a bad gateway.
    adminAttempts.mockResolvedValue(undefined);
    const { container } = renderWithProviders(<PaymentAttemptsSummary />, { route: '/admin' });
    expect(container.querySelector('section')).not.toBeNull(); // loading
    await waitFor(() => expect(container.querySelector('section')).toBeNull());
  });
});
