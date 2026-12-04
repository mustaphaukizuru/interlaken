import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';

vi.mock('@/services/api', () => ({
  paymentsApi: { reportBanorteResult: vi.fn() },
}));

import { paymentsApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';
import { OUTBOX_KEY, resetBanorteOutboxForTests } from '@/lib/banorteOutbox';
import { useBanorteOutboxFlush } from './useBanorteOutbox';

const report = vi.mocked(paymentsApi.reportBanorteResult);
const parent = { id: 7, email: 'ana@x.mx', first_name: 'Ana', last_name: 'Pérez', full_name: 'Ana Pérez', role: 'parent' as const, avatar: '', whatsapp: '' };

function Shell() {
  useBanorteOutboxFlush();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (
    <>
      <output data-testid="path">{pathname + search}</output>
      <button type="button" onClick={() => navigate('/portal/pagos')}>Pagos</button>
    </>
  );
}

function renderShell() {
  return render(
    <MemoryRouter initialEntries={['/portal']}>
      <Toaster />
      <Routes><Route path="*" element={<Shell />} /></Routes>
    </MemoryRouter>,
  );
}

const storeApproval = (paymentId = 54) => localStorage.setItem(OUTBOX_KEY, JSON.stringify([{
  id: `${paymentId}:success:x`, paymentId, event: 'success', response: { data: 'cipher' }, at: Date.now() - 60_000, userId: 7,
}]));

describe('useBanorteOutboxFlush (portal shell)', () => {
  beforeEach(() => {
    resetBanorteOutboxForTests();
    localStorage.clear();
    report.mockReset();
    useAuthStore.setState({ user: parent, accessToken: 't', isAuthenticated: true });
  });
  afterEach(() => {
    resetBanorteOutboxForTests();
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
  });

  it('sends on load and when the connection comes back, not on every navigation', async () => {
    storeApproval();
    // Refused for now: an approval is kept (up to a day) and not retried in a loop.
    report.mockRejectedValue({ isAxiosError: true, response: { status: 404, data: {} } });
    renderShell();
    await waitFor(() => expect(report).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByRole('button', { name: 'Pagos' }));
    expect(screen.getByTestId('path').textContent).toBe('/portal/pagos');
    await act(async () => { await Promise.resolve(); });
    expect(report).toHaveBeenCalledTimes(1);

    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  });

  it('nothing is sent while signed out; it is sent once the family signs in', async () => {
    storeApproval();
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
    report.mockResolvedValue({ data: { status: 'success' } } as never);
    renderShell();
    await act(async () => { await Promise.resolve(); });
    expect(report).not.toHaveBeenCalled();

    act(() => useAuthStore.setState({ user: parent, accessToken: 't', isAuthenticated: true }));
    await waitFor(() => expect(report).toHaveBeenCalledWith(54, 'success', { data: 'cipher' }, { timeout: 15_000 }));
  });

  it('an approval left from an earlier visit is announced with a link to its result', async () => {
    storeApproval(54);
    report.mockResolvedValue({ data: { payment_id: 54, status: 'success' } } as never);
    renderShell();
    expect(await screen.findByText('Recibimos la respuesta del banco de su pago con folio 54.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ver resultado' }));
    expect(screen.getByTestId('path').textContent).toBe('/portal/cafeteria/recarga/retorno?payment_id=54');
    expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
  });
});
