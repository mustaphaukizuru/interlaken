import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock('@/services/api', () => ({
  paymentsApi: { getPaymentStatus: vi.fn(), getAvailability: vi.fn(), getReceipt: vi.fn(), reportBanorteResult: vi.fn() },
  downloadBlob: vi.fn(),
}));

import toast from 'react-hot-toast';
import { fireEvent } from '@testing-library/react';
import CafeteriaTopupReturn from './CafeteriaTopupReturn';
import { paymentsApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';
import { OUTBOX_KEY, openCheckouts, rememberOpenCheckout, resetBanorteOutboxForTests } from '@/lib/banorteOutbox';
import { rememberAttempt, resetSafeRetryForTests } from '@/lib/safeRetry';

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

describe('CafeteriaTopupReturn after a payment that did not go through (2026-12-04)', () => {
  const report = vi.mocked(paymentsApi.reportBanorteResult);
  const parent = { id: 7, email: 'ana@x.mx', first_name: 'Ana', last_name: 'Pérez', full_name: 'Ana Pérez', role: 'parent' as const, avatar: '', whatsapp: '' };
  const retryLink = () => new URL(screen.getByRole('link', { name: /Intentar de nuevo/ }).getAttribute('href') ?? '', 'http://x');

  beforeEach(() => {
    vi.clearAllMocks();
    resetBanorteOutboxForTests();
    localStorage.clear();
    getAvailability.mockResolvedValue({ data: { online: true, test_mode: false, topup_policy: POLICY } } as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    resetBanorteOutboxForTests();
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
  });

  it('sends the Banorte answer still stored in this browser before it looks at the payment', async () => {
    useAuthStore.setState({ user: parent, accessToken: 't', isAuthenticated: true });
    localStorage.setItem(OUTBOX_KEY, JSON.stringify([{
      id: '9:success:x', paymentId: 9, event: 'success', response: { data: 'cipher' }, at: Date.now(), userId: 7,
    }]));
    report.mockResolvedValue({ data: { status: 'success' } } as never);
    getStatus.mockResolvedValue({ data: { id: 9, status: 'success' } } as never);
    renderAt('?payment_id=9');

    expect(await screen.findByText('Pago confirmado')).toBeInTheDocument();
    expect(report).toHaveBeenCalledWith(9, 'success', { data: 'cipher' }, { timeout: 15_000 });
    expect(report.mock.invocationCallOrder[0]).toBeLessThan(getStatus.mock.invocationCallOrder[0]);
    expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
  });

  it('never waits more than 5 s for that before it looks', async () => {
    vi.useFakeTimers();
    useAuthStore.setState({ user: parent, accessToken: 't', isAuthenticated: true });
    localStorage.setItem(OUTBOX_KEY, JSON.stringify([{
      id: '9:success:x', paymentId: 9, event: 'success', response: { data: 'cipher' }, at: Date.now(), userId: 7,
    }]));
    report.mockImplementation(() => new Promise(() => {}) as never);
    getStatus.mockResolvedValue({ data: { status: 'pending' } } as never);
    renderAt('?payment_id=9');

    await act(async () => { await vi.advanceTimersByTimeAsync(4_900); });
    expect(getStatus).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(getStatus).toHaveBeenCalledTimes(1);
  });

  it('«Consultar de nuevo» after the page stopped asking shows the outcome when it is final', async () => {
    vi.useFakeTimers();
    getStatus.mockResolvedValue({ data: { status: 'pending' } } as never);
    renderAt('?payment_id=9');
    await act(async () => { await vi.advanceTimersByTimeAsync(170_000); });
    expect(screen.getByText('Aún sin confirmación del banco')).toBeInTheDocument();

    getStatus.mockResolvedValue({ data: { id: 9, status: 'success', amount: '200.00' } } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Consultar de nuevo' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('Pago confirmado')).toBeInTheDocument();
  });

  it('«Consultar de nuevo» says so when the bank has still not answered', async () => {
    vi.useFakeTimers();
    getStatus.mockResolvedValue({ data: { status: 'pending' } } as never);
    renderAt('?payment_id=9');
    await act(async () => { await vi.advanceTimersByTimeAsync(170_000); });
    const calls = getStatus.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'Consultar de nuevo' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getStatus).toHaveBeenCalledTimes(calls + 1);
    expect(toast).toHaveBeenCalledWith('Todavía sin confirmación del banco. Vuelva a consultar en unos minutos.', expect.anything());
    expect(screen.getByText('Aún sin confirmación del banco')).toBeInTheDocument();
  });

  it('a declined card: «Intentar de nuevo» opens the same child and amount, with the reason', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 9, status: 'failed', failure_reason: 'declined', student_id: 10, amount: '200.00', children: [],
    } } as never);
    renderAt('?payment_id=9');
    expect(await screen.findByText('La recarga no se completó: rechazado por el banco')).toBeInTheDocument();
    // The existing copy for a decline already suggests another card.
    expect(screen.getByText(/Puede intentar con otra tarjeta desde Cafetería/)).toBeInTheDocument();
    const url = retryLink();
    expect(url.pathname).toBe('/portal/cafeteria');
    expect(Object.fromEntries(url.searchParams)).toEqual({ recarga: '200', hijo: '10', motivo: 'declined', de: '9' });
  });

  it('several children: the same children and amounts', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 77, status: 'failed', failure_reason: 'cancelled', amount: '250.00', student_id: null,
      children: [
        { id: 1, student_id: 10, student_name: 'Ana', amount: '100.00', status: 'failed', apply_due_at: null, applied_at: null },
        { id: 2, student_id: 12, student_name: 'Luis', amount: '150.50', status: 'failed', apply_due_at: null, applied_at: null },
      ],
    } } as never);
    renderAt('?payment_id=77');
    await screen.findByText('La recarga no se completó: cancelado');
    expect(Object.fromEntries(retryLink().searchParams)).toEqual({
      recarga: 'varios', hijos: '10:100,12:150.50', motivo: 'cancelled', de: '77',
    });
  });

  it('the server’s retry_hint is said and passed on; an unknown one is ignored', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 9, status: 'failed', failure_reason: 'declined', retry_hint: 'one_payment_for_siblings', student_id: 10, amount: '100.00',
    } } as never);
    const { unmount } = renderAt('?payment_id=9');
    expect(await screen.findByText(/Si recarga a varios hijos, hágalo en un solo pago/)).toBeInTheDocument();
    expect(retryLink().searchParams.get('consejo')).toBe('one_payment_for_siblings');
    unmount();

    getStatus.mockResolvedValue({ data: {
      id: 9, status: 'failed', failure_reason: 'declined', retry_hint: 'brand_new_hint', student_id: 10, amount: '100.00',
    } } as never);
    renderAt('?payment_id=9');
    await screen.findByText('La recarga no se completó: rechazado por el banco');
    expect(retryLink().searchParams.get('consejo')).toBeNull();
  });

  it('pending: «Intentar de nuevo» warns that the last one may still be paid', async () => {
    vi.useFakeTimers();
    getStatus.mockResolvedValue({ data: { id: 9, status: 'pending', student_id: 10, amount: '300.00' } } as never);
    renderAt('?payment_id=9');
    await act(async () => { await vi.advanceTimersByTimeAsync(170_000); });
    expect(Object.fromEntries(retryLink().searchParams)).toEqual({ recarga: '300', hijo: '10', motivo: 'sin_confirmar' });
    expect(screen.getByRole('link', { name: 'Ver historial de pagos' })).toBeInTheDocument();
  });

  it('a final outcome clears the «sin confirmar» notice of that payment', async () => {
    rememberOpenCheckout(9, [{ student: 10, amount: 200 }]);
    rememberOpenCheckout(8, [{ student: 12, amount: 100 }]);
    getStatus.mockResolvedValue({ data: { id: 9, status: 'failed', failure_reason: 'cancelled' } } as never);
    renderAt('?payment_id=9');
    await screen.findByText('La recarga no se completó: cancelado');
    expect(openCheckouts().map((o) => o.paymentId)).toEqual([8]);
  });

  it('no one-tap retry when the card may have been charged: the advice instead', async () => {
    for (const reason of ['expired', 'superseded', 'bank_timeout']) {
      getStatus.mockResolvedValue({ data: {
        id: 9, status: 'failed', failure_reason: reason, retry_hint: 'check_statement', student_id: 10, amount: '200.00',
      } } as never);
      const { unmount } = renderAt('?payment_id=9');
      await screen.findByText(/La recarga no se completó/);
      expect(screen.getByText(
        'Es posible que el cargo sí se haya hecho: no pague de nuevo todavía. Revise su estado de cuenta o espere a que el colegio lo confirme con el banco.',
      )).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Intentar de nuevo/ }), reason).toBeNull();
      expect(screen.getByRole('link', { name: /Ver saldo de cafetería/ })).toHaveAttribute('href', '/portal/cafeteria');
      expect(screen.getByRole('link', { name: 'Ver historial de pagos' })).toBeInTheDocument();
      unmount();
    }
  });

  it('the same without a hint (an older payment): the reason decides', async () => {
    getStatus.mockResolvedValue({ data: { id: 9, status: 'failed', failure_reason: 'expired', student_id: 10, amount: '200.00' } } as never);
    renderAt('?payment_id=9');
    await screen.findByText('La recarga no se completó: expirado');
    expect(screen.queryByRole('link', { name: /Intentar de nuevo/ })).toBeNull();
    expect(screen.getByText(/no pague de nuevo todavía/)).toBeInTheDocument();
  });

  it('a 3-D Secure stop (status3D 423, `auth_3ds`): its own title and help, and «Intentar de nuevo»', async () => {
    getStatus.mockResolvedValue({ data: {
      id: 9, status: 'failed', failure_reason: 'auth_3ds', retry_hint: 'another_card', student_id: 10, amount: '200.00',
    } } as never);
    renderAt('?payment_id=9');
    expect(await screen.findByText('La recarga no se completó: autenticación 3-D Secure no completada')).toBeInTheDocument();
    expect(screen.getByText(/No se completó la verificación de su banco \(3-D Secure\); no se hizo ningún cargo/)).toBeInTheDocument();
    // The hint is the reason's usual one: the help already says it.
    expect(screen.queryByText('Le sugerimos intentar con otra tarjeta Visa o Mastercard.')).toBeNull();
    expect(Object.fromEntries(retryLink().searchParams)).toEqual({
      recarga: '200', hijo: '10', motivo: 'auth_3ds', consejo: 'another_card', de: '9',
    });
  });

  it('a payment this account does not have (404) clears its notice too', async () => {
    rememberOpenCheckout(9, [{ student: 10, amount: 200 }]);
    getStatus.mockRejectedValue({ isAxiosError: true, response: { status: 404, data: {} } });
    renderAt('?payment_id=9');
    await screen.findByText('No encontramos este pago');
    expect(openCheckouts()).toEqual([]);
  });
});

describe('CafeteriaTopupReturn «Reintento seguro» (2026-12-07)', () => {
  const billing = {
    first_name: 'Ana', last_name: 'Pérez', street: 'Hidalgo', street_number: '12', street_number_2: '',
    colonia: 'Centro', municipio: 'Tlalnepantla', city: 'Tlalnepantla', state: 'EM',
    postal_code: '54000', phone: '5512345678', email: 'ana@familia.mx',
  };
  const temporary = { id: 9, status: 'failed', failure_reason: 'bank_unavailable', retry_hint: 'try_again', student_id: 10, amount: '200.00' };

  function Where() {
    const { pathname, search } = useLocation();
    return <output data-testid="where">{pathname + search}</output>;
  }
  function renderReturn() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/portal/cafeteria/recarga/retorno?payment_id=9']}>
          <Routes>
            <Route path="/portal/cafeteria/recarga/retorno" element={<CafeteriaTopupReturn />} />
            <Route path="/portal/cafeteria" element={<div>Cafetería</div>} />
          </Routes>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

  beforeEach(() => {
    vi.clearAllMocks();
    resetSafeRetryForTests();
    getAvailability.mockResolvedValue({ data: { online: true, test_mode: false, topup_policy: POLICY } } as never);
  });
  afterEach(() => vi.useRealTimers());

  it('a temporary Banorte error: «No se hizo ningún cargo» and a 10 s countdown that hands the retry to Cafetería', async () => {
    vi.useFakeTimers();
    rememberAttempt({ paymentId: 9, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount: 0 });
    getStatus.mockResolvedValue({ data: temporary } as never);
    renderReturn();
    await settle();
    expect(screen.getByText('La recarga no se completó: Banorte no pudo procesar el pago en ese momento')).toBeInTheDocument();
    const block = screen.getByRole('region', { name: 'Reintento seguro' });
    expect(block).toHaveTextContent('No se hizo ningún cargo.');
    expect(block).toHaveTextContent('Abriremos de nuevo la ventana de pago en 10 s.');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByTestId('where').textContent).toBe('/portal/cafeteria?reintento=9');
  });

  it('the second automatic retry waits 30 s; after two, manual only and the cafetería desk', async () => {
    vi.useFakeTimers();
    rememberAttempt({ paymentId: 9, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount: 1 });
    getStatus.mockResolvedValue({ data: temporary } as never);
    const { unmount } = renderReturn();
    await settle();
    expect(screen.getByText('Abriremos de nuevo la ventana de pago en 30 s.')).toBeInTheDocument();
    unmount();

    rememberAttempt({ paymentId: 9, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount: 2 });
    renderReturn();
    await settle();
    const block = screen.getByRole('region', { name: 'Reintento seguro' });
    expect(block).toHaveTextContent('Ya intentamos de nuevo dos veces por usted.');
    expect(block).toHaveTextContent('recargar en efectivo en la caja de cafetería');
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(screen.getByTestId('where').textContent).toBe('/portal/cafeteria/recarga/retorno?payment_id=9');
    const manual = new URL(within(block).getByRole('link', { name: /Intentar de nuevo/ }).getAttribute('href') ?? '', 'http://x');
    expect(Object.fromEntries(manual.searchParams)).toEqual(expect.objectContaining({ recarga: '200', hijo: '10', de: '9' }));
  });

  it('without this tab\'s data (a reload elsewhere, another device): the prefilled dialog only, no countdown', async () => {
    vi.useFakeTimers();
    getStatus.mockResolvedValue({ data: temporary } as never);
    renderReturn();
    await settle();
    const block = screen.getByRole('region', { name: 'Reintento seguro' });
    expect(block).toHaveTextContent('No se hizo ningún cargo.');
    expect(within(block).queryByText(/Abriremos de nuevo/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByTestId('where').textContent).toBe('/portal/cafeteria/recarga/retorno?payment_id=9');
    expect(within(block).getByRole('link', { name: /Intentar de nuevo/ })).toBeInTheDocument();
  });

  it('«Cancelar» stops it for good, also when the page is opened again in this tab', async () => {
    vi.useFakeTimers();
    rememberAttempt({ paymentId: 9, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount: 0 });
    getStatus.mockResolvedValue({ data: temporary } as never);
    const { unmount } = renderReturn();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByTestId('where').textContent).toBe('/portal/cafeteria/recarga/retorno?payment_id=9');
    unmount();
    renderReturn();
    await settle();
    expect(screen.queryByText(/Abriremos de nuevo/)).toBeNull();
    expect(screen.getByText(/Reintento automático cancelado/)).toBeInTheDocument();
  });

  it('never by itself when the card may have been charged, or for a reason the family must change', async () => {
    vi.useFakeTimers();
    rememberAttempt({ paymentId: 9, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount: 0 });
    for (const reason of ['expired', 'superseded', 'bank_timeout', 'declined', 'cancelled', 'auth_3ds']) {
      getStatus.mockResolvedValue({ data: { ...temporary, failure_reason: reason, retry_hint: '' } } as never);
      const { unmount } = renderReturn();
      await settle();
      expect(screen.queryByRole('region', { name: 'Reintento seguro' }), reason).toBeNull();
      expect(screen.queryByText(/Abriremos de nuevo/), reason).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByTestId('where').textContent, reason).toBe('/portal/cafeteria/recarga/retorno?payment_id=9');
      unmount();
    }
  });
});
