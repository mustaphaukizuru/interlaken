import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// «Recargar a varios hijos en un solo pago» (owner points 2026-12-01, D3).
vi.mock('@/services/api', () => ({
  downloadBlob: vi.fn(),
  cafeteriaApi: {
    getMyBalance: vi.fn(),
    getTransactions: vi.fn(),
    exportMyTransactions: vi.fn(),
    requestTopUp: vi.fn(),
    requestTopUpMulti: vi.fn(),
    getSpendingCategories: vi.fn().mockResolvedValue({ data: { days: 30, total: 0, categories: [] } }),
    updateLowBalanceThreshold: vi.fn(),
    updateSpendLimits: vi.fn(),
  },
  paymentsApi: {
    reportBanorteResult: vi.fn(),
    getAvailability: vi.fn().mockResolvedValue({ data: { online: true, test_mode: false, min_amount: '20', max_amount: '1000' } }),
    getMyPayments: vi.fn().mockResolvedValue({ data: { results: [] } }),
    getBillingProfile: vi.fn().mockResolvedValue({ data: { data: {
      first_name: 'Ana', last_name: 'Pérez', street: 'Hidalgo', street_number: '12', street_number_2: '',
      colonia: 'Centro', municipio: 'Tlalnepantla', city: 'Tlalnepantla', state: 'EM',
      postal_code: '54000', phone: '5512345678', email: 'ana@familia.mx',
    }, states: [] } }),
  },
}));

vi.mock('@/lib/banorteCheckout', () => ({
  openBanorteLightbox: vi.fn(),
  closeBanorteLightbox: vi.fn(),
}));

import CafeteriaPage from './CafeteriaPage';
import { cafeteriaApi, paymentsApi } from '@/services/api';
import { openBanorteLightbox } from '@/lib/banorteCheckout';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useSelectedChildStore } from '@/store/selectedChildStore';

const emma = {
  id: 1,
  student: { id: 10, user: { full_name: 'Emma Quintana' }, student_id: '09824', grade: '4°', group: 'A', loyverse_id: 'loy-emma' },
  balance: '150.00', low_balance_threshold: '50', last_synced: '2026-07-17T12:00:00Z',
};
const leo = { ...emma, id: 3, balance: '20.00', student: { ...emma.student, id: 12, user: { full_name: 'Leo Quintana' }, loyverse_id: 'loy-leo' } };
const lightbox = {
  kind: 'lightbox' as const, params: 'RSA:::AES', env: 'pro', control_number: 'IK77-MULTI-ABCDEF',
  script_url: 'https://multicobros.banorte.com/orquestador/lightbox/checkoutV2.js',
  jquery_url: 'https://multicobros.banorte.com/orquestador/resources/js/jquery-3.3.1.js',
};

async function openMulti() {
  const u = userEvent.setup();
  renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
  await screen.findByRole('dialog', { name: 'Recargar cafetería' });
  await u.click(screen.getByRole('button', { name: 'Recargar a varios hijos en un solo pago' }));
  return u;
}

describe('CafeteriaPage · varios hijos en un solo pago', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    vi.mocked(cafeteriaApi.getMyBalance).mockResolvedValue({ data: [emma, leo] } as never);
    vi.mocked(cafeteriaApi.getTransactions).mockResolvedValue({ data: { results: [], count: 0 } } as never);
    vi.mocked(cafeteriaApi.requestTopUpMulti).mockResolvedValue(
      { data: { payment_id: 77, amount: '250.00', checkout: lightbox, children: [] } } as never);
    vi.mocked(cafeteriaApi.requestTopUp).mockResolvedValue(
      { data: { id: 5, payment_id: 78, checkout: lightbox } } as never);
    vi.mocked(paymentsApi.getMyPayments).mockResolvedValue({ data: { results: [] } } as never);
    vi.mocked(openBanorteLightbox).mockResolvedValue(undefined);
  });

  it('one card payment for both children: an amount each, the total, and one checkout', async () => {
    const u = await openMulti();
    const fieldset = screen.getByRole('group', { name: 'Alumnos y montos' });
    // The amount typed for the selected child carries over.
    expect(within(fieldset).getByLabelText(/Emma Quintana/)).toHaveValue(100);
    await u.type(within(fieldset).getByLabelText(/Leo Quintana/), '150');
    expect(within(fieldset).getByText('$250.00 MXN')).toBeInTheDocument();
    expect(within(fieldset).getByText(/Total \(2 alumnos\)/)).toBeInTheDocument();

    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByDisplayValue('Centro')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    // Review: each child and the single total.
    expect(screen.getByText('Total (un solo pago)')).toBeInTheDocument();
    expect(screen.getByText('$250.00 MXN')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));

    await waitFor(() => expect(cafeteriaApi.requestTopUpMulti).toHaveBeenCalledWith(
      [{ student: 10, amount: 100 }, { student: 12, amount: 150 }],
      expect.objectContaining({ remember_billing: true }),
      { idempotencyKey: expect.any(String) },
    ));
    expect(cafeteriaApi.requestTopUp).not.toHaveBeenCalled();
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledWith(lightbox, expect.any(Function)));
  });

  it('checks each child amount against the per-child limits', async () => {
    const u = await openMulti();
    const fieldset = screen.getByRole('group', { name: 'Alumnos y montos' });
    await u.type(within(fieldset).getByLabelText(/Leo Quintana/), '5');
    expect(within(fieldset).getByText('El mínimo por alumno es $20.00.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeDisabled();
    await u.clear(within(fieldset).getByLabelText(/Leo Quintana/));
    await u.type(within(fieldset).getByLabelText(/Leo Quintana/), '1500');
    expect(within(fieldset).getByText('El máximo por alumno es $1,000.00.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeDisabled();
  });

  it('with only one child filled in, it is an ordinary single-child payment', async () => {
    const u = await openMulti();
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await screen.findByDisplayValue('Centro');
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledWith(10, 100, 'online', expect.any(Object), { idempotencyKey: expect.any(String) }));
    expect(cafeteriaApi.requestTopUpMulti).not.toHaveBeenCalled();
  });

  it('suggests one payment when a sibling was paid the same amount minutes ago', async () => {
    vi.mocked(paymentsApi.getMyPayments).mockResolvedValue({ data: { results: [
      { id: 9, student_id: 12, amount: '100.00', status: 'success', created_at: new Date(Date.now() - 5 * 60_000).toISOString() },
    ] } } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(await screen.findByText(
      'Para que el banco no retenga el segundo pago, recargue a varios hijos en un solo pago.')).toBeInTheDocument();
  });

  it('no suggestion for an old payment or another amount', async () => {
    vi.mocked(paymentsApi.getMyPayments).mockResolvedValue({ data: { results: [
      { id: 9, student_id: 12, amount: '100.00', status: 'success', created_at: new Date(Date.now() - 3 * 3600_000).toISOString() },
      { id: 8, student_id: 12, amount: '50.00', status: 'success', created_at: new Date().toISOString() },
    ] } } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await waitFor(() => expect(paymentsApi.getMyPayments).toHaveBeenCalled());
    expect(screen.queryByText(/no retenga el segundo pago/)).toBeNull();
  });

  it('the total of one payment has its own maximum (review 2026-12-02)', async () => {
    const availability = vi.mocked(paymentsApi.getAvailability);
    availability.mockResolvedValue({ data: {
      online: true, test_mode: false, min_amount: '20', max_amount: '1000', group_max_amount: '300',
    } } as never);
    try {
      const u = await openMulti();
      const fieldset = screen.getByRole('group', { name: 'Alumnos y montos' });
      // D14: both limits are said up front, before any error.
      expect(screen.getByText((_, el) => el?.tagName === 'P'
        && (el.textContent ?? '') === 'De $20.00 a $1,000.00 por alumno, y hasta $300.00 en total por pago.')).toBeInTheDocument();
      await u.type(within(fieldset).getByLabelText(/Leo Quintana/), '250');
      expect(await within(fieldset).findByText('El total de un solo pago no puede pasar de $300.00. Haga dos pagos.'))
        .toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Continuar' })).toBeDisabled();
      await u.clear(within(fieldset).getByLabelText(/Leo Quintana/));
      await u.type(within(fieldset).getByLabelText(/Leo Quintana/), '200');
      expect(within(fieldset).queryByText(/no puede pasar de/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Continuar' })).toBeEnabled();
    } finally {
      availability.mockResolvedValue({ data: { online: true, test_mode: false, min_amount: '20', max_amount: '1000' } } as never);
    }
  });

  it('one child only: no several-children option', async () => {
    vi.mocked(cafeteriaApi.getMyBalance).mockResolvedValue({ data: [emma] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(screen.queryByRole('button', { name: 'Recargar a varios hijos en un solo pago' })).toBeNull();
  });
});
