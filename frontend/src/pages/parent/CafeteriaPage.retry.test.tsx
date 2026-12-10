import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';

// Payment reliability (2026-12-04): «Intentar de nuevo», the Idempotency-Key,
// «ya hay un pago en curso», «sin confirmar» and the stored Banorte results.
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
    getPaymentStatus: vi.fn(),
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
import { openBanorteLightbox, type BanorteEvent } from '@/lib/banorteCheckout';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useSelectedChildStore } from '@/store/selectedChildStore';
import { useAuthStore } from '@/store/authStore';
import { OPEN_CHECKOUTS_KEY, OUTBOX_KEY, rememberOpenCheckout, resetBanorteOutboxForTests } from '@/lib/banorteOutbox';
import { attemptFor, cancelAutoRetry, rememberAttempt, resetSafeRetryForTests } from '@/lib/safeRetry';

const emma = {
  id: 1,
  student: { id: 10, user: { full_name: 'Emma Quintana' }, student_id: '09824', grade: '4°', group: 'A', loyverse_id: 'loy-emma' },
  balance: '150.00', low_balance_threshold: '50', last_synced: '2026-07-17T12:00:00Z',
};
const leo = { ...emma, id: 3, balance: '20.00', student: { ...emma.student, id: 12, user: { full_name: 'Leo Quintana' }, loyverse_id: 'loy-leo' } };
const lightbox = {
  kind: 'lightbox' as const, params: 'RSA:::AES', env: 'pro', control_number: 'IK55ABCDEFGHIJ',
  script_url: 'https://multicobros.banorte.com/orquestador/lightbox/checkoutV2.js',
  jquery_url: 'https://multicobros.banorte.com/orquestador/resources/js/jquery-3.3.1.js',
};
const parent = { id: 7, email: 'ana@familia.mx', first_name: 'Ana', last_name: 'Pérez', full_name: 'Ana Pérez', role: 'parent' as const, avatar: '', whatsapp: '' };

function PathProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="path">{pathname + search}</output>;
}

const keyOf = (call: unknown[]) => (call[call.length - 1] as { idempotencyKey?: string }).idempotencyKey;
let emit: (event: BanorteEvent, response: unknown) => void = () => {};

async function render(route: string) {
  const u = userEvent.setup();
  renderWithProviders(<><CafeteriaPage /><PathProbe /></>, { route });
  return u;
}

/** From step 1 (already filled) to «Revisar». */
async function toReview(u: ReturnType<typeof userEvent.setup>) {
  await u.click(screen.getByRole('button', { name: 'Continuar' }));
  await u.click(screen.getByRole('button', { name: 'Continuar' }));
  await screen.findByDisplayValue('Centro');
  await u.click(screen.getByRole('button', { name: 'Continuar' }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetBanorteOutboxForTests();
  resetSafeRetryForTests();
  localStorage.clear();
  useSelectedChildStore.setState({ childId: null });
  vi.mocked(cafeteriaApi.getMyBalance).mockResolvedValue({ data: [emma, leo] } as never);
  vi.mocked(cafeteriaApi.getTransactions).mockResolvedValue({ data: { results: [], count: 0 } } as never);
  vi.mocked(cafeteriaApi.requestTopUp).mockResolvedValue({ data: { id: 1, payment_id: 55, checkout: lightbox } } as never);
  vi.mocked(cafeteriaApi.requestTopUpMulti).mockResolvedValue(
    { data: { payment_id: 77, amount: '250.00', checkout: lightbox, children: [] } } as never);
  vi.mocked(paymentsApi.getMyPayments).mockResolvedValue({ data: { results: [] } } as never);
  vi.mocked(openBanorteLightbox).mockImplementation(async (_start, onEvent) => { emit = onEvent; });
});

afterEach(() => {
  resetBanorteOutboxForTests();
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
});

describe('«Intentar de nuevo» re-opens the same top-up, never paying by itself', () => {
  it('one child: the same child and amount, and why the last attempt failed', async () => {
    await render('/portal/cafeteria?recarga=200&hijo=12&motivo=declined');
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(dialog).getByLabelText('Alumno')).toHaveValue('12');
    expect(within(dialog).getByLabelText('Monto (MXN)')).toHaveValue(200);
    expect(within(dialog).getByText(
      'El intento anterior no se completó: rechazado por el banco. Le sugerimos intentar con otra tarjeta Visa o Mastercard.',
    )).toBeInTheDocument();
    // The parameters are consumed and nothing is sent until «Ir a pagar».
    await waitFor(() => expect(screen.getByTestId('path').textContent).not.toContain('recarga='));
    expect(cafeteriaApi.requestTopUp).not.toHaveBeenCalled();
    expect(cafeteriaApi.requestTopUpMulti).not.toHaveBeenCalled();
  });

  it('several children: the same children and amounts in one payment', async () => {
    const u = await render('/portal/cafeteria?recarga=varios&hijos=10:100,12:150&motivo=sin_confirmar');
    const fieldset = await screen.findByRole('group', { name: 'Alumnos y montos' });
    expect(within(fieldset).getByLabelText(/Emma Quintana/)).toHaveValue(100);
    expect(within(fieldset).getByLabelText(/Leo Quintana/)).toHaveValue(150);
    expect(screen.getByText(
      'El pago anterior quedó sin confirmación del banco. Si lo completó, no pague de nuevo: aparecerá en unos minutos.',
    )).toBeInTheDocument();
    expect(cafeteriaApi.requestTopUpMulti).not.toHaveBeenCalled();

    await toReview(u);
    expect(screen.getByText('Total (un solo pago)')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(cafeteriaApi.requestTopUpMulti).toHaveBeenCalledWith(
      [{ student: 10, amount: 100 }, { student: 12, amount: 150 }], expect.any(Object), { idempotencyKey: expect.any(String) }));
  });

  it('the server’s hint wins over the reason’s advice', async () => {
    await render('/portal/cafeteria?recarga=varios&hijos=10:100,12:150&motivo=declined&consejo=one_payment_for_siblings');
    expect(await screen.findByText(/El intento anterior no se completó: rechazado por el banco\. Si recarga a varios hijos, hágalo en un solo pago/))
      .toBeInTheDocument();
  });

  it('an unknown hint is ignored', async () => {
    await render('/portal/cafeteria?recarga=200&hijo=10&motivo=cancelled&consejo=something_new');
    expect(await screen.findByText('El intento anterior no se completó: cancelado.')).toBeInTheDocument();
  });

  it('a 3-D Secure stop and incomplete cardholder data say what to do', async () => {
    const { unmount } = renderWithProviders(<CafeteriaPage />,
      { route: '/portal/cafeteria?recarga=200&hijo=10&motivo=auth_3ds&consejo=another_card' });
    expect(await screen.findByText(
      'El intento anterior no se completó: autenticación 3-D Secure no completada. Le sugerimos intentar con otra tarjeta Visa o Mastercard.',
    )).toBeInTheDocument();
    unmount();
    await render('/portal/cafeteria?recarga=200&hijo=10&motivo=billing_incomplete');
    expect(await screen.findByText(
      'El intento anterior no se completó: faltan datos del titular de la tarjeta. Revise los datos del titular de la tarjeta (nombre, domicilio y código postal) e intente de nuevo.',
    )).toBeInTheDocument();
  });

  it('a child who can no longer take a top-up is left out', async () => {
    const unlinked = { ...leo, student: { ...leo.student, loyverse_id: '' } };
    vi.mocked(cafeteriaApi.getMyBalance).mockResolvedValue({ data: [emma, unlinked] } as never);
    await render('/portal/cafeteria?recarga=varios&hijos=10:100,12:150');
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    // One child left: an ordinary single-child top-up.
    expect(within(dialog).getByLabelText('Monto (MXN)')).toHaveValue(100);
    expect(within(dialog).getByLabelText('Alumno')).toHaveValue('10');
  });
});

describe('Idempotency-Key: one per «Ir a pagar» submission', () => {
  it('a double click sends one request; a dropped connection keeps the key, a definite answer changes it', async () => {
    vi.mocked(cafeteriaApi.requestTopUp)
      .mockRejectedValueOnce({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' })
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 400, data: { detail: 'Revise el monto.' } } })
      .mockResolvedValue({ data: { id: 1, payment_id: 55, checkout: lightbox } } as never);
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    const pay = screen.getByRole('button', { name: 'Ir a pagar' });

    fireEvent.click(pay);
    fireEvent.click(pay);
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(pay).toBeEnabled());

    // No answer: the same submission again, same key.
    await u.click(pay);
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(cafeteriaApi.requestTopUp).mock.calls;
    expect(keyOf(calls[1])).toBe(keyOf(calls[0]));
    await waitFor(() => expect(pay).toBeEnabled());

    // A definite answer (400): the next tap is a new attempt, new key.
    await u.click(pay);
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(3));
    expect(keyOf(calls[2])).not.toBe(keyOf(calls[1]));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledTimes(1));
  });

  const replay = (status: string) => ({
    isAxiosError: true,
    response: { status: 409, data: {
      detail: 'Este pago ya se inició. Revise su estado antes de intentar de nuevo.', code: 'idempotent_replay',
      payment_id: 77, status, failure_reason: '', retry_hint: '',
    } },
  });

  it('a replay (409) of a payment still pending: «ya hay un pago en curso», a link to it, and a new key next time', async () => {
    vi.mocked(cafeteriaApi.requestTopUp)
      .mockRejectedValueOnce({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' })
      .mockRejectedValueOnce(replay('pending'));
    vi.mocked(paymentsApi.getPaymentStatus).mockResolvedValue({ data: { id: 77, status: 'pending' } } as never);
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    const pay = screen.getByRole('button', { name: 'Ir a pagar' });
    await u.click(pay);
    await waitFor(() => expect(pay).toBeEnabled());
    // The answer was lost; the same request again, same key: the server says it already started it.
    await u.click(pay);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Ya hay un pago en curso para esta recarga (folio 77).');
    expect(alert).toHaveTextContent('Si no llegó a pagarlo en la ventana de Banorte, presione «Ir a pagar» para empezar de nuevo.');
    expect(within(alert).getByRole('link', { name: 'Ver el estado del pago' }))
      .toHaveAttribute('href', '/portal/cafeteria/recarga/retorno?payment_id=77');
    expect(paymentsApi.getPaymentStatus).toHaveBeenCalledWith(77);
    expect(openBanorteLightbox).not.toHaveBeenCalled();
    const calls = vi.mocked(cafeteriaApi.requestTopUp).mock.calls;
    expect(keyOf(calls[1])).toBe(keyOf(calls[0]));

    // A new press starts over: a new key, a new payment, its window.
    vi.mocked(cafeteriaApi.requestTopUp).mockResolvedValueOnce({ data: { id: 2, payment_id: 78, checkout: lightbox } } as never);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledTimes(1));
    expect(keyOf(calls[2])).not.toBe(keyOf(calls[1]));
  });

  it('a replay of a payment that already went through goes to its result', async () => {
    vi.mocked(cafeteriaApi.requestTopUp).mockRejectedValueOnce(replay('pending'));
    vi.mocked(paymentsApi.getPaymentStatus).mockResolvedValue({ data: { id: 77, status: 'success' } } as never);
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(screen.getByTestId('path'))
      .toHaveTextContent('/portal/cafeteria/recarga/retorno?payment_id=77'));
    expect(openBanorteLightbox).not.toHaveBeenCalled();
  });

  it('a replay of a payment that already failed asks for a new press, no notice', async () => {
    vi.mocked(cafeteriaApi.requestTopUp).mockRejectedValueOnce(replay('failed'));
    // The status check fails: the replay's own status decides.
    vi.mocked(paymentsApi.getPaymentStatus).mockRejectedValue({ isAxiosError: true, code: 'ERR_NETWORK' });
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(paymentsApi.getPaymentStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ir a pagar' })).toBeEnabled());
    expect(screen.queryByText(/Ya hay un pago en curso/)).toBeNull();
    expect(openBanorteLightbox).not.toHaveBeenCalled();
  });

  it('a 409 without payment_id is an ordinary error', async () => {
    vi.mocked(cafeteriaApi.requestTopUp).mockRejectedValueOnce({
      isAxiosError: true, response: { status: 409, data: { detail: 'Otra solicitud con esta clave.' } },
    });
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalled());
    expect(screen.queryByText(/Ya hay un pago en curso/)).toBeNull();
  });

  it('a Payment’s window is never opened twice, even when the server answers with it again', async () => {
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'pending' } } as never);
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledTimes(1));
    emit('closed', { id: 0, message: 'frameClosedbyUser' });
    await screen.findByText('Pago con folio 55 sin confirmar');

    // A new «Ir a pagar» that the server answers with the same payment (55).
    await u.click(screen.getAllByRole('button', { name: /Recargar/ })[0]);
    await u.type(await screen.findByLabelText('Monto (MXN)'), '200');
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    expect(await screen.findByText('Ya hay un pago en curso para esta recarga (folio 55).')).toBeInTheDocument();
    expect(openBanorteLightbox).toHaveBeenCalledTimes(1);
  });
});

describe('«Pago sin confirmar»: a Banorte window with no answer', () => {
  it('after a reload mid-payment: what to do, the payment’s result and «Intentar de nuevo» prefilled', async () => {
    rememberOpenCheckout(54, [{ student: 10, amount: 300 }]);
    const u = await render('/portal/cafeteria');
    const notice = (await screen.findByText('Pago con folio 54 sin confirmar')).closest('[role="status"]') as HTMLElement;
    expect(notice).toHaveTextContent('Si completó el pago, aparecerá en unos minutos: no pague de nuevo.');
    expect(within(notice).getByRole('link', { name: 'Ver estado del pago' }))
      .toHaveAttribute('href', '/portal/cafeteria/recarga/retorno?payment_id=54');

    await u.click(within(notice).getByRole('button', { name: 'Intentar de nuevo' }));
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(dialog).getByLabelText('Monto (MXN)')).toHaveValue(300);
    expect(within(dialog).getByText(/El pago anterior quedó sin confirmación del banco/)).toBeInTheDocument();
    expect(cafeteriaApi.requestTopUp).not.toHaveBeenCalled();
  });

  it('can be dismissed', async () => {
    rememberOpenCheckout(54, [{ student: 10, amount: 300 }]);
    const u = await render('/portal/cafeteria');
    await screen.findByText('Pago con folio 54 sin confirmar');
    await u.click(screen.getByRole('button', { name: 'Ocultar este aviso' }));
    expect(screen.queryByText('Pago con folio 54 sin confirmar')).toBeNull();
    expect(localStorage.getItem(OPEN_CHECKOUTS_KEY)).toBeNull();
  });

  it('is not shown while this page’s own window is open, and appears when it closes without a result', async () => {
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'pending' } } as never);
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalled());
    expect(screen.queryByText(/sin confirmar/)).toBeNull();
    emit('closed', { id: 0, message: 'frameClosedbyUser' });
    expect(await screen.findByText('Pago con folio 55 sin confirmar')).toBeInTheDocument();
    expect(screen.getByTestId('path').textContent).not.toContain('retorno');
  });

  it('a window that could not open: nothing charged, «Reintento seguro»; cancelled, «Intentar de nuevo» with the same values', async () => {
    vi.mocked(openBanorteLightbox).mockRejectedValueOnce(new Error('La ventana de pago de Banorte no respondió.'));
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));

    const block = await screen.findByRole('region', { name: 'Reintento seguro' });
    expect(block).toHaveTextContent('No se pudo abrir la ventana de pago de Banorte');
    expect(block).toHaveTextContent('No se hizo ningún cargo.');
    expect(block).toHaveTextContent('Abriremos de nuevo la ventana de pago en 10 s.');
    // Not «sin confirmar»: the window never opened.
    expect(screen.queryByText(/sin confirmar/)).toBeNull();
    expect(localStorage.getItem(OPEN_CHECKOUTS_KEY)).toBeNull();

    await u.click(within(block).getByRole('button', { name: 'Cancelar' }));
    expect(block).toHaveTextContent('Reintento automático cancelado.');
    await u.click(within(block).getByRole('button', { name: 'Intentar de nuevo' }));
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(dialog).getByLabelText('Monto (MXN)')).toHaveValue(200);
    // Never sent by itself.
    expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(1);
  });

  it('two tabs: the review says the same child already has a window open', async () => {
    rememberOpenCheckout(54, [{ student: 10, amount: 300 }]);
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    expect(screen.getByText(/Ya abrió la ventana de pago para este alumno \(folio 54\), quizá en otra pestaña\./)).toBeInTheDocument();
    expect(screen.getByText(/aquel intento se reemplaza por este: no complete los dos\./)).toBeInTheDocument();
  });
});

describe('stored Banorte results on load and when the session ends', () => {
  it('a result left by an earlier visit is sent when the page loads', async () => {
    useAuthStore.setState({ user: parent, accessToken: 't', isAuthenticated: true });
    localStorage.setItem(OUTBOX_KEY, JSON.stringify([{
      id: '54:success:x', paymentId: 54, event: 'success', response: { data: 'cipher' }, at: Date.now() - 60_000, userId: 7,
    }]));
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'success' } } as never);
    await render('/portal/cafeteria');
    await waitFor(() => expect(paymentsApi.reportBanorteResult)
      .toHaveBeenCalledWith(54, 'success', { data: 'cipher' }, { timeout: 15_000 }));
    await waitFor(() => expect(localStorage.getItem(OUTBOX_KEY)).toBeNull());
  });

  it('an approval whose POST fails (session over) still goes to the return page and stays stored', async () => {
    useAuthStore.setState({ user: parent, accessToken: 't', isAuthenticated: true });
    vi.mocked(paymentsApi.reportBanorteResult).mockImplementation(() => {
      // The client's refresh was refused: it signed the family out.
      useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
      return Promise.reject({ isAxiosError: true, response: { status: 401, data: {} } }) as never;
    });
    const u = await render('/portal/cafeteria?recarga=200&hijo=10');
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalled());
    emit('success', { data: 'cipher', status3D: '200' });
    await waitFor(() => expect(screen.getByTestId('path'))
      .toHaveTextContent('/portal/cafeteria/recarga/retorno?payment_id=55'));
    expect(JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? '[]')).toEqual([
      expect.objectContaining({ paymentId: 55, event: 'success', response: { data: 'cipher', status3D: '200' } }),
    ]);
  });
});

describe('«Reintento seguro» in Cafetería (2026-12-07)', () => {
  const billing = {
    first_name: 'Ana', last_name: 'Pérez', street: 'Hidalgo', street_number: '12', street_number_2: '',
    colonia: 'Centro', municipio: 'Tlalnepantla', city: 'Tlalnepantla', state: 'EM',
    postal_code: '54000', phone: '5512345678', email: 'ana@familia.mx',
  };
  const remember55 = (autoCount = 0, cancelled = false) => {
    rememberAttempt({ paymentId: 55, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount });
    if (cancelled) cancelAutoRetry(55);
  };

  afterEach(() => vi.useRealTimers());

  it('?reintento=: a new payment with the same child, amount and cardholder, straight into a new window', async () => {
    remember55();
    vi.mocked(cafeteriaApi.requestTopUp).mockResolvedValue({ data: { id: 2, payment_id: 56, checkout: lightbox } } as never);
    await render('/portal/cafeteria?reintento=55');
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledWith(
      10, 200, 'online',
      { billing, remember_billing: true, retry_of: 55, auto: true },
      { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    ));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledTimes(1));
    // No dialog: the family lands in Banorte's window.
    expect(screen.queryByRole('dialog', { name: 'Recargar cafetería' })).toBeNull();
    // The new payment counts one automatic retry.
    expect(attemptFor(56)?.autoCount).toBe(1);
    await waitFor(() => expect(screen.getByTestId('path').textContent).not.toContain('reintento'));
  });

  it('?reintento= after «Cancelar» or two automatic retries: the prefilled dialog, never sent by itself', async () => {
    remember55(0, true);
    const u = await render('/portal/cafeteria?reintento=55');
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(dialog).getByLabelText('Monto (MXN)')).toHaveValue(200);
    expect(within(dialog).getByText(/El intento anterior no se completó: Banorte no pudo procesar el pago en ese momento\./))
      .toBeInTheDocument();
    expect(cafeteriaApi.requestTopUp).not.toHaveBeenCalled();
    // Pressed by the family: a manual retry linked to the failed payment.
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledWith(
      10, 200, 'online', expect.objectContaining({ retry_of: 55 }), expect.anything()));
    expect(vi.mocked(cafeteriaApi.requestTopUp).mock.calls[0][3]).not.toHaveProperty('auto');
  });

  it('?reintento= without this tab\'s data (another device): nothing is sent', async () => {
    await render('/portal/cafeteria?reintento=55');
    await screen.findByText('Emma Quintana');
    await waitFor(() => expect(screen.getByTestId('path').textContent).not.toContain('reintento'));
    expect(cafeteriaApi.requestTopUp).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the server\'s limit (429 retry_limit): no countdown, the manual retry and the desk', async () => {
    remember55();
    vi.mocked(cafeteriaApi.requestTopUp).mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, data: {
      detail: 'Hubo varios intentos de pago para este alumno en los últimos 15 minutos.', code: 'retry_limit',
    } } });
    await render('/portal/cafeteria?reintento=55');
    const block = await screen.findByRole('region', { name: 'Reintento seguro' });
    expect(block).toHaveTextContent('Hubo varios intentos de pago para este alumno en los últimos 15 minutos.');
    expect(block).toHaveTextContent('recargar en efectivo en la caja de cafetería');
    expect(within(block).queryByText(/Abriremos de nuevo/)).toBeNull();
    expect(within(block).getByRole('button', { name: /Intentar de nuevo/ })).toBeInTheDocument();
    expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(1);
  });

  it('a window that never opens: retried by itself after 10 s, then 30 s, then manual only (2 automatic retries)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(openBanorteLightbox).mockRejectedValue(new Error('La ventana de pago de Banorte no respondió.'));
    vi.mocked(cafeteriaApi.requestTopUp)
      .mockResolvedValueOnce({ data: { id: 1, payment_id: 55, checkout: lightbox } } as never)
      .mockResolvedValueOnce({ data: { id: 2, payment_id: 56, checkout: lightbox } } as never)
      .mockResolvedValueOnce({ data: { id: 3, payment_id: 57, checkout: lightbox } } as never);
    const u = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<><CafeteriaPage /><PathProbe /></>, { route: '/portal/cafeteria?recarga=200&hijo=10' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));

    expect(await screen.findByText('Abriremos de nuevo la ventana de pago en 10 s.')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(2));
    const [, second] = vi.mocked(cafeteriaApi.requestTopUp).mock.calls;
    // A new payment: auto, no link (the first never reached Banorte), a new key.
    expect(second[3]).toEqual(expect.objectContaining({ auto: true, billing: expect.objectContaining({ postal_code: '54000' }) }));
    expect(second[3]).not.toHaveProperty('retry_of');
    expect(keyOf(second)).not.toBe(keyOf(vi.mocked(cafeteriaApi.requestTopUp).mock.calls[0]));

    expect(await screen.findByText('Abriremos de nuevo la ventana de pago en 30 s.')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(3));

    const block = await screen.findByRole('region', { name: 'Reintento seguro' });
    await waitFor(() => expect(block).toHaveTextContent('Ya intentamos de nuevo dos veces por usted.'));
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(3);
    expect(openBanorteLightbox).toHaveBeenCalledTimes(3);
  });

  it('Banorte\'s window open 10 minutes: one gentle notice that closing it and paying again is safe', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const u = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<><CafeteriaPage /><PathProbe /></>, { route: '/portal/cafeteria?recarga=200&hijo=10' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await toReview(u);
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalled());

    await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60_000); });
    expect(screen.queryByText('¿Sigue en la ventana de pago?')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    const notice = screen.getByText('¿Sigue en la ventana de pago?').closest('[role="status"]') as HTMLElement;
    expect(notice).toHaveTextContent('puede cerrarla y pagar de nuevo sin riesgo: no se hace ningún cargo hasta que usted lo confirme.');
    // Never over Banorte's window (lib/besideBankWindow): in the margin beside it on a laptop…
    const resizeTo = (w: number, h: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: w });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: h });
      act(() => { window.dispatchEvent(new Event('resize')); });
    };
    resizeTo(1366, 650);
    expect(notice.style.position).toBe('fixed');
    expect(notice.style.left).toBe('1069px');
    expect(notice.style.width).toBe('281px');
    expect(notice.style.top).toBe('16px');
    // …and left in the page on a phone, where no free band is tall enough for it.
    Object.defineProperty(notice, 'offsetHeight', { configurable: true, value: 150 });
    resizeTo(390, 667);
    expect(notice.style.position).toBe('');
    expect(notice.style.visibility).toBe('');
    resizeTo(1024, 768);
    await u.click(within(notice).getByRole('button', { name: 'Ocultar este aviso' }));
    expect(screen.queryByText('¿Sigue en la ventana de pago?')).toBeNull();
  });
});
