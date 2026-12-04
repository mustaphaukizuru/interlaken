import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock('@/services/api', () => ({
  paymentsApi: { getPaymentStatus: vi.fn(), getAvailability: vi.fn(), getReceipt: vi.fn() },
  downloadBlob: vi.fn(),
}));

import toast from 'react-hot-toast';
import CafeteriaTopupReturn from './CafeteriaTopupReturn';
import { paymentsApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';

const getStatus = vi.mocked(paymentsApi.getPaymentStatus);
const getAvailability = vi.mocked(paymentsApi.getAvailability);
const toastSuccess = vi.mocked(toast.success);

const POLICY = { mode: 'scheduled', apply_time: '07:30', whatsapp: '5553791188', next_apply_at: null };

function renderAt(search: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/portal/cafeteria/recarga/retorno${search}`]}>
        <Routes>
          <Route path="/portal/cafeteria/recarga/retorno" element={<CafeteriaTopupReturn />} />
          <Route path="/portal/cafeteria" element={<div>Cafetería</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('CafeteriaTopupReturn polling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAvailability.mockResolvedValue({ data: { online: true, test_mode: false, topup_policy: POLICY } } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows failed when payment_id is missing', () => {
    renderAt('');
    expect(screen.getByText('La recarga no se completó')).toBeInTheDocument();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('shows success and toasts when status is success', async () => {
    getStatus.mockResolvedValue({ data: { status: 'success' } } as never);
    renderAt('?payment_id=9');

    expect(await screen.findByText('Pago confirmado')).toBeInTheDocument();
    expect(screen.getByText(/cargará el monto en la caja de cafetería/i)).toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledWith(
      'Pago confirmado. El colegio cargará el saldo en la caja de cafetería.',
    );
  });

  it('a top-up the app already wrote into Loyverse says it is spendable now', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 42, status: 'success', amount: '200.00', student_name: 'Ana', gateway_tx_id: 'IK9',
      topup: { id: 8, status: 'completed', apply_due_at: null, applied_at: '2030-01-07T15:00:00Z', applied_via: 'auto_pos' },
    } } as never);
    renderAt('?payment_id=42');

    expect(await screen.findByText('Pago confirmado')).toBeInTheDocument();
    expect(screen.getByText(/ya está cargado en la cafetería: su hijo\(a\) ya puede usarlo/)).toBeInTheDocument();
    expect(screen.queryByText(/cargará el monto en la caja de cafetería/)).not.toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledWith('Pago confirmado. El saldo ya está en la cafetería.');
  });

  it('one payment for several children lists each child with its own state (D3)', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 77, status: 'success', amount: '250.00', student_name: 'Ana, Luis', gateway_tx_id: 'IK77',
      topup: null,
      children: [
        { id: 1, student_id: 10, student_name: 'Ana Quintana', amount: '100.00', status: 'completed',
          apply_due_at: null, applied_at: '2030-01-07T15:00:00Z', applied_via: 'auto_pos', loyverse_push_state: 'pushed' },
        { id: 2, student_id: 12, student_name: 'Luis Quintana', amount: '150.00', status: 'paid',
          apply_due_at: null, applied_at: null, applied_via: '', loyverse_push_state: 'waiting', loyverse_auto: true },
      ],
    } } as never);
    renderAt('?payment_id=77');

    expect(await screen.findByText('Pago confirmado')).toBeInTheDocument();
    expect(screen.getByText('Ana Quintana')).toBeInTheDocument();
    expect(screen.getByText('Ya está en la cafetería')).toBeInTheDocument();
    expect(screen.getByText('Luis Quintana')).toBeInTheDocument();
    expect(screen.getByText('Se carga en unos minutos')).toBeInTheDocument();
    expect(screen.getByText('Total pagado')).toBeInTheDocument();
    expect(screen.getByText('$250.00')).toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledWith('Pago confirmado. Revise abajo el estado de cada alumno.');
  });

  it('a child the app does not load by itself is never promised «en unos minutos» (review 2026-12-02)', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 78, status: 'success', amount: '1500.00', student_name: 'Ana, Luis', gateway_tx_id: 'IK78',
      topup: null,
      children: [
        // Over the unverified maximum: held for «Verificar en MultiCobros».
        { id: 1, student_id: 10, student_name: 'Ana Quintana', amount: '800.00', status: 'paid',
          apply_due_at: null, applied_at: null, applied_via: '', loyverse_push_state: '', loyverse_auto: false },
        // The app gave up on this card.
        { id: 2, student_id: 12, student_name: 'Luis Quintana', amount: '700.00', status: 'paid',
          apply_due_at: null, applied_at: null, applied_via: '', loyverse_push_state: 'failed', loyverse_auto: false },
      ],
    } } as never);
    renderAt('?payment_id=78');

    expect(await screen.findByText('Pago confirmado')).toBeInTheDocument();
    expect(screen.queryByText('Se carga en unos minutos')).toBeNull();
    expect(screen.getAllByText('El colegio la carga en la cafetería')).toHaveLength(2);
  });

  it('a paid top-up waiting for the POS load says when it applies and offers WhatsApp', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 41, status: 'success', amount: '200.00', student_name: 'Ana', gateway_tx_id: 'IK9',
      topup: { id: 7, status: 'paid', apply_due_at: '2030-01-07T13:30:00Z', applied_at: null },
    } } as never);
    renderAt('?payment_id=41');

    expect(await screen.findByText('Pago recibido')).toBeInTheDocument();
    expect(screen.getByText(/el saldo se actualizará al siguiente día hábil a las 7:30 a\.m\./)).toBeInTheDocument();
    expect(screen.getByText('Se aplica')).toBeInTheDocument();
    expect(screen.getByText('el lunes 7 de enero a las 7:30 a.m.')).toBeInTheDocument();
    expect(screen.getByText('41')).toBeInTheDocument(); // folio
    const wa = await screen.findByRole('link', { name: /La necesito hoy: WhatsApp 55 5379 1188/ });
    expect(wa.getAttribute('href')).toMatch(/^https:\/\/wa\.me\/525553791188\?text=/);
    expect(decodeURIComponent(wa.getAttribute('href') ?? '')).toContain('Folio: 41');
    expect(decodeURIComponent(wa.getAttribute('href') ?? '')).not.toContain('Ana');
    expect(screen.getByRole('button', { name: /Descargar comprobante/ })).toBeInTheDocument();
    expect(screen.queryByText(/el saldo ya aparece en el portal/)).not.toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledWith('Pago recibido. El colegio aplicará el saldo en la próxima carga.');
  });

  it('says the payment was refunded, not that nothing was charged', async () => {
    getStatus.mockResolvedValue({ data: { status: 'refunded' } } as never);
    renderAt('?payment_id=9');

    expect(await screen.findByText('Pago devuelto')).toBeInTheDocument();
    expect(screen.queryByText(/No se realizó ningún cargo/)).not.toBeInTheDocument();
  });

  it('explains the real cause of a failure', async () => {
    getStatus.mockResolvedValue({ data: { status: 'failed', failure_reason: 'cancelled' } } as never);
    renderAt('?payment_id=9');

    expect(await screen.findByText('La recarga no se completó: cancelado')).toBeInTheDocument();
    expect(screen.getByText(/Se canceló el pago en la ventana de Banorte/)).toBeInTheDocument();
    expect(screen.queryByText(/banco rechazó/)).not.toBeInTheDocument();
  });

  it('shows the bank reference and authorisation of a confirmed payment', async () => {
    getStatus.mockResolvedValue({ data: {
      status: 'success', amount: '200.00', student_name: 'Ana', gateway_tx_id: 'IK9ABC',
      bank_reference: '248233587990', auth_code: '214414',
    } } as never);
    renderAt('?payment_id=9');

    expect(await screen.findByText('248233587990')).toBeInTheDocument();
    expect(screen.getByText('214414')).toBeInTheDocument();
    expect(screen.getByText('Referencia bancaria')).toBeInTheDocument();
  });

  it('shows pending after polling is exhausted while still pending', async () => {
    vi.useFakeTimers();
    getStatus.mockResolvedValue({ data: { status: 'pending' } } as never);
    renderAt('?payment_id=9');

    // About 2 min 40 s of looks (2 s × 5, 5 s × 6, 10 s × 6, 15 s × 4), never less.
    await act(async () => { await vi.advanceTimersByTimeAsync(150_000); });
    expect(screen.queryByText('Aún sin confirmación del banco')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });

    // It stops asking and says what to do (QA 2026-11-24: «se está procesando» forever).
    expect(screen.getByText('Aún sin confirmación del banco')).toBeInTheDocument();
    expect(screen.getByText(/Si cerró la ventana de Banorte sin terminar, la recarga no se hizo/)).toBeInTheDocument();
    expect(screen.getByText(/contacte al colegio con el folio 9\./)).toBeInTheDocument();
    expect(screen.queryByText(/se está procesando/)).toBeNull();
    const calls = getStatus.mock.calls.length;
    expect(calls).toBe(22);
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(getStatus.mock.calls.length).toBe(calls);
  });

  it('an unknown or another account’s payment (404): «No encontramos este pago», no polling (QA 2026-11-24)', async () => {
    getStatus.mockRejectedValue({ isAxiosError: true, response: { status: 404, data: { detail: 'No encontrado.' } } });
    renderAt('?payment_id=999999');

    expect(await screen.findByText('No encontramos este pago')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Ver saldo de cafetería/ })).toHaveAttribute('href', '/portal/cafeteria');
    expect(screen.getByRole('link', { name: 'Ver historial de pagos' })).toHaveAttribute('href', '/portal/pagos');
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/se está procesando/)).toBeNull();
  });

  it('clears the poll timer on unmount', async () => {
    vi.useFakeTimers();
    getStatus.mockResolvedValue({ data: { status: 'pending' } } as never);
    const { unmount } = renderAt('?payment_id=9');

    await act(async () => {
      await Promise.resolve();
    });
    const callsBefore = getStatus.mock.calls.length;
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(getStatus.mock.calls.length).toBe(callsBefore);
  });
});

describe('CafeteriaTopupReturn for a console user\'s own wallet (owner, 2026-11-25)', () => {
  const account = { id: 7, tipo: 'personal' as const, puesto: 'direccion' as const, puesto_label: 'Dirección', is_active: true, linked: true };
  const admin = {
    id: 3, email: 'caja@x.mx', first_name: 'Caja', last_name: 'Central', full_name: 'Caja Central',
    role: 'admin' as const, avatar: '', whatsapp: '', cafeteria_account: account,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getAvailability.mockResolvedValue({ data: { online: true, test_mode: false, topup_policy: POLICY } } as never);
    useAuthStore.setState({ user: admin, accessToken: 't', isAuthenticated: true });
  });
  afterEach(() => useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false }));

  it('goes back to «Mi cafetería» inside the console, not to the family page', async () => {
    getStatus.mockResolvedValue({ data: { status: 'success' } } as never);
    renderAt('?payment_id=9');
    expect(await screen.findByText('Pago confirmado')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Ver saldo de cafetería/ })).toHaveAttribute('href', '/admin/mi-cafeteria');
  });
});
