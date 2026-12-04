import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';

vi.mock('@/services/api', () => ({
  downloadBlob: vi.fn(),
  cafeteriaApi: {
    getMyBalance: vi.fn(),
    getTransactions: vi.fn(),
    exportMyTransactions: vi.fn(),
    requestTopUp: vi.fn(),
    // Rendered by the embedded category-breakdown card; resolve empty so it
    // doesn't error the query in these state tests.
    getSpendingCategories: vi.fn().mockResolvedValue({
      data: { days: 30, total: 0, categories: [] },
    }),
    updateLowBalanceThreshold: vi.fn(),
    updateSpendLimits: vi.fn(),
  },
  paymentsApi: {
    reportBanorteResult: vi.fn(),
    getAvailability: vi.fn().mockResolvedValue({ data: { online: true, test_mode: false } }),
    // Saved «Titular de la tarjeta» (Banorte requires it on every card payment).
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
import { cafeteriaApi, downloadBlob, paymentsApi } from '@/services/api';
import { closeBanorteLightbox, openBanorteLightbox, type BanorteEvent } from '@/lib/banorteCheckout';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useSelectedChildStore } from '@/store/selectedChildStore';
import { resetBanorteOutboxForTests } from '@/lib/banorteOutbox';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const mockedBalance = vi.mocked(cafeteriaApi.getMyBalance);
const mockedTx = vi.mocked(cafeteriaApi.getTransactions);
const mockedExport = vi.mocked(cafeteriaApi.exportMyTransactions);

function LocationProbe() {
  const { search } = useLocation();
  return <output data-testid="location">{search}</output>;
}
const urlParams = () => new URLSearchParams(screen.getByTestId('location').textContent ?? '');

function PathProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="path">{pathname + search}</output>;
}

// History card renders when the family has any cafeteria balance row.
const account = {
  id: 1,
  student: {
    id: 10,
    user: { full_name: 'Emma Quintana' },
    student_id: '09824',
    grade: '4°',
    group: 'A',
    loyverse_id: 'loy-emma',
  },
  balance: '150.00',
  low_balance_threshold: '50',
  last_synced: '2026-07-17T12:00:00Z',
};

const unlinkedAccount = {
  ...account,
  id: 2,
  student: { ...account.student, id: 11, loyverse_id: '' },
};

describe('CafeteriaPage states', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows an error state when balances fail, and recovers on retry', async () => {
    mockedBalance
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [] } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    expect(await screen.findByText('No se pudo cargar la información')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /reintentar/i }));

    // Once balances resolve, the real page (transactions card) renders.
    expect(await screen.findByText('Historial de movimientos')).toBeInTheDocument();
    expect(screen.queryByText('No se pudo cargar la información')).toBeNull();
    expect(mockedBalance).toHaveBeenCalledTimes(2);
  });

  it('paginates history: shows the total count and a pager when there are >1 page', async () => {
    // Regression: the page read only the first 20 rows and showed that as the
    // total, so older movements were unreachable.
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({
      data: { count: 45, results: [{
        id: 1, transaction_type: 'purchase', amount: '25.00',
        date: '2026-07-10T12:00:00Z', balance_after: '125.00', items: [],
      }] },
    } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    expect(await screen.findByText('45 movimientos')).toBeInTheDocument();  // total, not page length
    expect(screen.getByRole('button', { name: /página siguiente/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /página siguiente/i }));
    // Page 2 was requested from the API.
    expect(mockedTx).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
  });

  it('says why a history-only row did not move the balance', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({
      data: { count: 2, results: [
        { id: 1, transaction_type: 'purchase', amount: '25.00', date: '2026-07-10T12:00:00Z',
          balance_after: null, applied: false, items: [] },
        // A POS refund the POS sync had already credited as a recarga.
        { id: 2, transaction_type: 'refund', amount: '40.00', date: '2026-11-09T12:00:00Z',
          balance_after: null, applied: false, items: [] },
      ] },
    } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    expect(await screen.findByText('Incluida en el saldo inicial')).toBeInTheDocument();
    expect(screen.getByText('Ya incluida en el saldo')).toBeInTheDocument();
  });

  it('hides Recargar when the student is not linked to the cafetería register, and says why (A12)', async () => {
    mockedBalance.mockResolvedValue({ data: [unlinkedAccount] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    expect(
      await screen.findByText(/Recarga en línea no disponible: la caja de cafetería aún no tiene dado de alta a/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Recargar/i })).not.toBeInTheDocument();
    // D5: no vendor names on the family page.
    expect(screen.queryByText(/Loyverse/)).toBeNull();
  });

  it('prefills and opens the top-up modal from a ?recarga deep link', async () => {
    // Dashboard quick chips navigate to /portal/cafeteria?recarga=<monto>; the
    // page must honor the prefill: modal open, amount already set.
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });

    expect(await screen.findByRole('dialog', { name: 'Recargar cafetería' })).toBeInTheDocument();
    expect(screen.getByLabelText('Monto (MXN)')).toHaveValue(200);
  });

  it('ignores an out-of-range ?recarga deep link', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=99999' });

    expect(await screen.findByText('Historial de movimientos')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows Recargar for a linked cafeteria account', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    // Two Recargar affordances for a linked account: the top-up CTA and the
    // empty-movements action that scrolls to it.
    expect((await screen.findAllByRole('button', { name: /Recargar/i })).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/la caja de cafetería aún no tiene dado de alta a/i)).toBeNull();
  });
});

describe('CafeteriaPage history: URL filters, sort and export (Data Ops Phase 9)', () => {
  const sibling = { ...account, id: 3, student: { ...account.student, id: 12, user: { full_name: 'Leo Quintana' } } };
  const oneRow = {
    data: { count: 1, results: [{
      id: 1, transaction_type: 'purchase', amount: '25.00',
      date: '2026-09-10T12:00:00Z', balance_after: '125.00', items: [],
    }] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
  });

  it('reads tipo/desde/hasta/orden/page from the URL into the API call', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue(oneRow as never);

    renderWithProviders(<CafeteriaPage />, {
      route: '/portal/cafeteria?tipo=topup&desde=2026-09-01&hasta=2026-09-30&orden=-amount&page=2',
    });

    await waitFor(() => expect(mockedTx).toHaveBeenCalledWith({
      student: undefined, type: 'topup', from: '2026-09-01', to: '2026-09-30', ordering: '-amount', page: 2,
    }));
    expect(screen.getByRole('button', { name: 'Ordenar por Monto, descendente' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('ignores a sort key the API does not whitelist', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue(oneRow as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?orden=-student__user__password' });

    await waitFor(() => expect(mockedTx).toHaveBeenCalled());
    expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ ordering: undefined }));
  });

  it('cycles the sort desc → asc → default, writing ?orden= and resetting the page', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue(oneRow as never);

    renderWithProviders(<><CafeteriaPage /><LocationProbe /></>, { route: '/portal/cafeteria?page=3' });
    await screen.findByText('1 movimiento');

    // D4: the order and the dates wait behind «Más filtros».
    expect(screen.queryByRole('button', { name: 'Ordenar por Saldo' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Más filtros/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Ordenar por Saldo' }));
    await waitFor(() => expect(urlParams().get('orden')).toBe('-balance'));
    expect(urlParams().get('page')).toBeNull();
    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ ordering: '-balance', page: 1 })));

    await userEvent.click(screen.getByRole('button', { name: /Ordenar por Saldo, descendente/ }));
    await waitFor(() => expect(urlParams().get('orden')).toBe('balance'));

    await userEvent.click(screen.getByRole('button', { name: /Ordenar por Saldo, ascendente/ }));
    await waitFor(() => expect(urlParams().get('orden')).toBeNull());
    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ ordering: undefined })));
  });

  it('writes the type filter and the date preset to the URL', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue(oneRow as never);

    renderWithProviders(<><CafeteriaPage /><LocationProbe /></>, { route: '/portal/cafeteria' });
    await screen.findByText('1 movimiento');

    await userEvent.selectOptions(screen.getByLabelText('Filtrar por tipo'), 'refund');
    await waitFor(() => expect(urlParams().get('tipo')).toBe('refund'));
    await userEvent.click(screen.getByRole('button', { name: /Más filtros/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Este mes' }));
    await waitFor(() => expect(urlParams().get('desde')).toMatch(/^\d{4}-\d{2}-01$/));
    expect(urlParams().get('hasta')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'refund' })));
  });

  it('selects the child named by ?alumno= and mirrors the child filter back into the URL', async () => {
    mockedBalance.mockResolvedValue({ data: [account, sibling] } as never);
    mockedTx.mockResolvedValue(oneRow as never);

    renderWithProviders(<><CafeteriaPage /><LocationProbe /></>, { route: '/portal/cafeteria?alumno=12' });

    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ student: 12 })));
    expect(useSelectedChildStore.getState().childId).toBe(12);

    // Siblings are never listed together, and the page has no child select of
    // its own (D2): the header switcher writes the shared pick.
    expect(screen.queryByRole('option', { name: 'Todos los alumnos' })).toBeNull();
    expect(screen.queryByLabelText('Filtrar por alumno')).toBeNull();
    act(() => useSelectedChildStore.getState().setChildId(10));
    await waitFor(() => expect(urlParams().get('alumno')).toBe('10'));
    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ student: 10 })));
  });

  it('with two children: both wallets alike, the history ONE child at a time (the header pick), never mixed', async () => {
    mockedBalance.mockResolvedValue({ data: [account, sibling] } as never);
    mockedTx.mockResolvedValue(oneRow as never);

    renderWithProviders(<><CafeteriaPage /><LocationProbe /></>, { route: '/portal/cafeteria' });

    // Both wallets, alike (D2: the second child is never buried); Emma's
    // movements only, no «Todos» anywhere.
    const cardNames = () => screen.queryAllByRole('heading', { level: 2, name: /Quintana$/ }).map((el) => el.textContent);
    await waitFor(() => expect(cardNames()).toEqual(['Emma Quintana', 'Leo Quintana']));
    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ student: 10 })));
    expect(mockedTx).not.toHaveBeenCalledWith(expect.objectContaining({ student: undefined }));
    // One child selector for the whole portal (D2): the header's, not a second
    // switcher in the page; the history says whose it is (D8).
    expect(screen.queryByRole('group', { name: 'Seleccionar alumno' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Todos los alumnos' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Movimientos de Emma' })).toBeInTheDocument();
    await waitFor(() => expect(useSelectedChildStore.getState().childId).toBe(10));

    // Leo, picked in the header: the page moves to him alone.
    act(() => useSelectedChildStore.getState().setChildId(12));
    await waitFor(() => expect(mockedTx).toHaveBeenLastCalledWith(expect.objectContaining({ student: 12 })));
    await waitFor(() => expect(urlParams().get('alumno')).toBe('12'));
    expect(cardNames()).toEqual(['Emma Quintana', 'Leo Quintana']);
    expect(screen.getByRole('heading', { name: 'Movimientos de Leo' })).toBeInTheDocument();
  });

  it('exports exactly the filtered, sorted view in the chosen format', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue(oneRow as never);
    const blob = new Blob(['x']);
    mockedExport.mockResolvedValue({ data: blob } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?tipo=purchase&orden=amount&page=2' });
    await screen.findByText(/1 movimiento/);

    // D4: the files live behind one small «Descargar» menu, the month's
    // statement first.
    expect(screen.queryByRole('button', { name: 'Descargar movimientos en Excel' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Descargar' }));
    expect(screen.getByRole('button', { name: /Estado de cuenta del mes \(PDF\)/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Descargar movimientos en Excel' }));

    await waitFor(() => expect(mockedExport).toHaveBeenCalledWith({
      fmt: 'xlsx', student: undefined, type: 'purchase', from: undefined, to: undefined, ordering: 'amount',
    }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(
      blob, expect.stringMatching(/^movimientos_cafeteria_\d{4}-\d{2}-\d{2}\.xlsx$/),
    ));
  });
});

describe('CafeteriaPage online top-up through the Banorte lightbox', () => {
  const lightbox = {
    kind: 'lightbox' as const, params: 'RSA:::AES', env: 'pro', control_number: 'IK55ABCDEFGHIJ',
    script_url: 'https://multicobros.banorte.com/orquestador/lightbox/checkoutV2.js',
    jquery_url: 'https://multicobros.banorte.com/orquestador/resources/js/jquery-3.3.1.js',
  };
  let emit: (event: BanorteEvent, response: unknown) => void = () => {};

  beforeEach(() => {
    vi.clearAllMocks();
    resetBanorteOutboxForTests();
    useSelectedChildStore.setState({ childId: null });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    vi.mocked(cafeteriaApi.requestTopUp).mockResolvedValue(
      { data: { id: 1, payment_id: 55, checkout: lightbox } } as never);
    vi.mocked(openBanorteLightbox).mockImplementation(async (_start, onEvent) => { emit = onEvent; });
  });

  async function payOnline() {
    const u = userEvent.setup();
    renderWithProviders(<><CafeteriaPage /><PathProbe /></>, { route: '/portal/cafeteria?recarga=200' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    // Owner, 2026-10-20: one method, Visa y Mastercard, no Amex, no cash request.
    expect(screen.getByText('Pago en línea con tarjeta (Visa y Mastercard)')).toBeInTheDocument();
    expect(screen.getByText('No se acepta American Express.')).toBeInTheDocument();
    expect(screen.queryByText('Pago en caja escolar')).toBeNull();
    expect(screen.queryByText('Tarjeta de crédito o débito')).toBeNull();
    expect(screen.queryByText(/Global Payments/)).toBeNull();
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByDisplayValue('Centro')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await u.click(screen.getByRole('button', { name: 'Ir a pagar' }));
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledWith(lightbox, expect.any(Function)));
    expect(cafeteriaApi.requestTopUp).toHaveBeenCalledWith(10, 200, 'online', {
      billing: expect.objectContaining({ state: 'EM', postal_code: '54000', colonia: 'Centro' }),
      remember_billing: true,
    }, { idempotencyKey: expect.stringMatching(UUID_V4) });
  }

  it('forwards an approval to the backend, then shows the return page', async () => {
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'success' } } as never);
    await payOnline();
    emit('success', { data: 'cipher', status3D: '200' });
    await waitFor(() => expect(paymentsApi.reportBanorteResult)
      .toHaveBeenCalledWith(55, 'success', { data: 'cipher', status3D: '200' }, { timeout: 15_000 }));
    await waitFor(() => expect(screen.getByTestId('path'))
      .toHaveTextContent('/portal/cafeteria/recarga/retorno?payment_id=55'));
    expect(closeBanorteLightbox).toHaveBeenCalled();
  });

  it('a 3D Secure stop goes to the return page, not an "unavailable" error', async () => {
    // status3D 423 is `auth_3ds` since the backend's 2026-12-04 round (was `cancelled`).
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue(
      { data: { status: 'failed', failure_reason: 'auth_3ds', retry_hint: 'another_card' } } as never);
    await payOnline();
    emit('error', { status3D: '423' });
    await waitFor(() => expect(screen.getByTestId('path'))
      .toHaveTextContent('/portal/cafeteria/recarga/retorno?payment_id=55'));
    expect(closeBanorteLightbox).toHaveBeenCalled();
  });

  // 2026-12-04: Banorte refused the request («Revise parámetros de envío»,
  // onError id 3) and the page kept «Abriendo pago seguro…» until a reload.
  it('a request Banorte refuses goes to the return page, never a spinner', async () => {
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue(
      { data: { status: 'failed', failure_reason: 'config_error' } } as never);
    await payOnline();
    emit('error', { id: 3, message: 'operationError : Revise parámetros de envío' });
    await waitFor(() => expect(screen.getByTestId('path'))
      .toHaveTextContent('/portal/cafeteria/recarga/retorno?payment_id=55'));
    expect(closeBanorteLightbox).toHaveBeenCalled();
  });

  it('an error that leaves the payment open frees the page at once', async () => {
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'pending' } } as never);
    await payOnline();
    emit('error', { id: 9, message: 'Error desconocido' });
    await waitFor(() => expect(paymentsApi.reportBanorteResult)
      .toHaveBeenCalledWith(55, 'error', { id: 9, message: 'Error desconocido' }, expect.anything()));
    await waitFor(() => expect(screen.queryByText(/Abriendo pago seguro/)).toBeNull());
    expect(screen.getByTestId('path').textContent).toBe('/portal/cafeteria');
    // A later answer from Banorte still settles it.
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'success' } } as never);
    emit('success', { data: 'cipher', status3D: '200' });
    await waitFor(() => expect(screen.getByTestId('path'))
      .toHaveTextContent('/portal/cafeteria/recarga/retorno?payment_id=55'));
  });

  it('«Ir a pagar» starts one payment for a double click and cannot be closed or undone while it runs', async () => {
    let resolve: (v: unknown) => void = () => {};
    vi.mocked(cafeteriaApi.requestTopUp).mockImplementationOnce(() => new Promise((r) => { resolve = r; }) as never);
    const u = userEvent.setup();
    renderWithProviders(<><CafeteriaPage /><PathProbe /></>, { route: '/portal/cafeteria?recarga=200' });
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await screen.findByDisplayValue('Centro');
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    const pay = screen.getByRole('button', { name: 'Ir a pagar' });
    fireEvent.click(pay);
    fireEvent.click(pay);
    await waitFor(() => expect(cafeteriaApi.requestTopUp).toHaveBeenCalled());
    await waitFor(() => expect(pay).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Atrás' })).toBeDisabled();
    // Escape while the payment is being created: the dialog stays.
    await u.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    resolve({ data: { id: 1, payment_id: 55, checkout: lightbox } });
    await waitFor(() => expect(openBanorteLightbox).toHaveBeenCalledTimes(1));
    expect(cafeteriaApi.requestTopUp).toHaveBeenCalledTimes(1);
  });

  it('stays on the page when the window is closed without a result', async () => {
    vi.mocked(paymentsApi.reportBanorteResult).mockResolvedValue({ data: { status: 'pending' } } as never);
    await payOnline();
    emit('closed', { id: 0, message: 'frameClosedbyUser' });
    await waitFor(() => expect(paymentsApi.reportBanorteResult).toHaveBeenCalledWith(55, 'closed', expect.anything(), expect.anything()));
    expect(screen.getByTestId('path').textContent).toBe('/portal/cafeteria');
    expect(closeBanorteLightbox).not.toHaveBeenCalled();
  });
});

describe('CafeteriaPage when card payment is not open yet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    vi.mocked(paymentsApi.getAvailability).mockResolvedValueOnce(
      { data: { online: false, test_mode: true } } as never);
  });

  it('says card payment is coming and never offers a cash request', async () => {
    const u = userEvent.setup();
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText('Próximamente')).toBeInTheDocument();
    expect(screen.getByText(/recargue en efectivo en la caja de cafetería/)).toBeInTheDocument();
    expect(screen.queryByText('Pago en caja escolar')).toBeNull();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeDisabled();
    expect(cafeteriaApi.requestTopUp).not.toHaveBeenCalled();
  });
});

describe('CafeteriaPage during Banorte certification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    vi.mocked(paymentsApi.getAvailability).mockResolvedValueOnce(
      { data: { online: true, test_mode: false, certification: true } } as never);
  });

  it('warns the tester that the charge is real', async () => {
    const u = userEvent.setup();
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/Certificación Banorte: cargo real a la tarjeta/)).toBeInTheDocument();
    expect(screen.queryByText(/Modo de prueba Banorte/)).toBeNull();
  });
});

describe('CafeteriaPage top-up amounts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
  });

  it('offers $20 and $50 quick amounts and accepts $20 as the minimum', async () => {
    const u = userEvent.setup();
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    for (const amt of [20, 50, 100, 200, 300, 500]) {
      // One money format everywhere (D10): $20.00, not $20.
      expect(screen.getByRole('button', { name: `$${amt}.00` })).toBeInTheDocument();
    }
    await u.click(screen.getByRole('button', { name: '$20.00' }));
    expect(screen.getByLabelText('Monto (MXN)')).toHaveValue(20);
    expect(screen.getByText('De $20.00 a $1,000.00 por recarga')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeEnabled();
  });
});

describe('CafeteriaPage has no $1 test top-up (owner, 2026-11-08)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
  });

  // '20.00' is what the server now answers a PAYMENTS_TEST_EMAILS account;
  // '1.00' is what it answered before: the chip must not come back even then.
  it.each(['20.00', '1.00'])('shows a test account only the quick amounts from 20 pesos (server minimum %s)', async (min) => {
    vi.mocked(paymentsApi.getAvailability).mockResolvedValueOnce(
      { data: { online: true, test_mode: false, certification: true, min_amount: min } } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    // Sync point: the server's answer has reached the form.
    await within(dialog).findByText(`De $${Number(min).toFixed(2)} a $1,000.00 por recarga`);
    const quickAmounts = within(dialog).getAllByRole('button', { name: /^\$\d+\.00$/ }).map((b) => b.textContent);
    expect(quickAmounts).toEqual(['$20.00', '$50.00', '$100.00', '$200.00', '$300.00', '$500.00']);
    expect(within(dialog).queryByText(/prueba/i)).toBeNull();
    expect(screen.queryByRole('button', { name: '$1.00' })).toBeNull();
  });
});

describe('CafeteriaPage with instant auto-load (production since 2026-11-21)', () => {
  // QA 2026-11-24: mode stays «scheduled» but the app loads top-ups up to
  // $1,000 into the cafetería in seconds; the page still promised 7:30 a.m.
  const policy = { mode: 'scheduled', apply_time: '07:30', whatsapp: '5553791188', next_apply_at: '2030-01-07T13:30:00Z',
    auto_load: 'instant', auto_load_max: '1000.00' };

  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    vi.mocked(paymentsApi.getAvailability).mockResolvedValue(
      { data: { online: true, test_mode: false, topup_policy: policy } } as never);
    mockedBalance.mockResolvedValue({ data: [{ ...account, pending_topups: [] }] } as never);
  });

  it('the intro says a card top-up reaches the balance in seconds, not at 7:30 a.m.', async () => {
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    expect(await screen.findByText(/se suma al saldo en unos segundos, al confirmarse el pago/)).toBeInTheDocument();
    expect(screen.queryByText(/días hábiles, 7:30 a\.m\./)).toBeNull();
  });
});

describe('CafeteriaPage scheduled application of card top-ups', () => {
  const policy = { mode: 'scheduled', apply_time: '07:30', whatsapp: '5553791188', next_apply_at: '2030-01-07T13:30:00Z' };

  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    vi.mocked(paymentsApi.getAvailability).mockResolvedValue(
      { data: { online: true, test_mode: false, topup_policy: policy } } as never);
  });

  it('shows a paid top-up as «por aplicar» under the balance, with the date and WhatsApp', async () => {
    mockedBalance.mockResolvedValue({ data: [{
      ...account,
      pending_topups: [{ id: 7, amount: '200.00', paid_at: '2030-01-04T22:00:00Z', apply_due_at: '2030-01-07T13:30:00Z', folio: 41 }],
    }] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    expect(await screen.findByText(/Recarga por aplicar · \$200\.00/)).toBeInTheDocument();
    // The balance itself is unchanged: the money is not spendable yet.
    expect(screen.getByText('$150.00')).toBeInTheDocument();
    expect(screen.getByText(/se sumará a su saldo el lunes 7 de enero a las 7:30 a\.m\./i)).toBeInTheDocument();
    const wa = screen.getByRole('link', { name: /enviar comprobante por WhatsApp al 55 5379 1188/ });
    expect(decodeURIComponent(wa.getAttribute('href') ?? '')).toContain('Folio: 41');
  });

  it('drops «Saldo bajo» while a paid top-up on its way covers the alert level, like the e-mail', async () => {
    const low = { ...account, balance: '10.00', low_balance_threshold: '50.00', is_low_balance: true };
    const pending = (amount: string) => [{ id: 7, amount, paid_at: '2030-01-04T22:00:00Z', apply_due_at: '2030-01-07T13:30:00Z', folio: 41 }];

    // $10 + $40 on its way = $50, the alert level: no badge.
    mockedBalance.mockResolvedValue({ data: [{ ...low, pending_topups: pending('40.00') }] } as never);
    const first = renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    expect(await screen.findByText(/Recarga por aplicar · \$40\.00/)).toBeInTheDocument();
    expect(screen.queryByText('Saldo bajo', { exact: true })).not.toBeInTheDocument();
    // The balance itself still reads as it is: not spendable yet.
    expect(screen.getByText('$10.00')).toBeInTheDocument();
    first.unmount();

    // $10 + $39.99 stays under it: the badge stays.
    mockedBalance.mockResolvedValue({ data: [{ ...low, pending_topups: pending('39.99') }] } as never);
    const second = renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    expect(await screen.findByText(/Recarga por aplicar · \$39\.99/)).toBeInTheDocument();
    expect(screen.getByText('Saldo bajo', { exact: true })).toBeInTheDocument();
    second.unmount();

    // Nothing on its way: the balance alone decides.
    mockedBalance.mockResolvedValue({ data: [{ ...low, pending_topups: [] }] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    expect(await screen.findByText('Saldo bajo', { exact: true })).toBeInTheDocument();
  });

  const topup = (id: number, amount: string, apply_due_at = '2030-01-07T13:30:00Z') =>
    ({ id, amount, paid_at: '2030-01-04T22:00:00Z', apply_due_at, folio: id });
  const card = () => document.getElementById('saldos-cafeteria') as HTMLElement;

  it('shows the real balance and, next to it, where it is heading (owner, 2026-11-19)', async () => {
    mockedBalance.mockResolvedValue({ data: [{ ...account, pending_topups: [topup(7, '200.00')] }] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    await screen.findByText(/Recarga por aplicar · \$200\.00/);
    const saldos = within(card());
    expect(saldos.getByText('Saldo en caja')).toBeInTheDocument();
    expect(saldos.getByText('$150.00')).toBeInTheDocument();
    expect(saldos.getByText('$350.00')).toBeInTheDocument();
    expect(saldos.getByText('Recarga de $200.00 pagada · disponible el lunes 7 de enero a las 7:30 a.m.')).toBeInTheDocument();
    expect(card().querySelector('.sr-only')).toHaveTextContent(
      'Saldo actual $150.00. Con la recarga pagada de $200.00 será $350.00 a partir del lunes 7 de enero a las 7:30 a.m.');
    // The list under it already details each top-up: no second toggle here.
    expect(saldos.queryByRole('button', { name: /Ver detalle/ })).toBeNull();
  });

  it('the top-up picker says it in words', async () => {
    mockedBalance.mockResolvedValue({ data: [{ ...account, pending_topups: [topup(7, '200.00')] }] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });
    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(dialog).getByRole('option')).toHaveTextContent(
      'Emma Quintana · saldo $150.00, $350.00 con la recarga pagada');
  });

  it('two children: only the one with a paid top-up shows the arrow', async () => {
    const sibling = {
      ...account, id: 3, balance: '80.00', pending_topups: [],
      student: { ...account.student, id: 12, loyverse_id: 'loy-leo', user: { full_name: 'Leo Quintana' } },
    };
    mockedBalance.mockResolvedValue({ data: [{ ...account, pending_topups: [topup(7, '200.00')] }, sibling] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    // Both wallets show (D2); only Emma's, with the paid top-up, carries the projection.
    const emma = await screen.findByRole('group', { name: 'Monedero de Emma Quintana' });
    await waitFor(() => expect(within(emma).getByText('$350.00')).toBeInTheDocument());
    expect(emma.querySelector('.sr-only')).not.toBeNull();
    const leo = screen.getByRole('group', { name: 'Monedero de Leo Quintana' });
    expect(within(leo).getByText('Saldo')).toBeInTheDocument();
    expect(within(leo).getByText('$80.00')).toBeInTheDocument();
    expect(within(leo).queryByText('Saldo en caja')).toBeNull();
    expect(leo.querySelector('.sr-only')).toBeNull();
  });

  it('nothing pending: the balance reads exactly as before', async () => {
    mockedBalance.mockResolvedValue({ data: [{ ...account, pending_topups: [] }] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    await waitFor(() => expect(within(card()).getByText('$150.00')).toBeInTheDocument());
    expect(within(card()).getByText('Saldo')).toBeInTheDocument();
    expect(within(card()).queryByText(/pagada/)).toBeNull();
    expect(card().querySelector('.sr-only')).toBeNull();
  });

  it('tells the family before paying when the balance will be applied', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    const u = userEvent.setup();
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await u.click(screen.getByRole('button', { name: 'Continuar' }));

    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent(
      'Después de realizar el pago, el saldo se actualizará al siguiente día hábil a las 7:30 a.m.');
    expect(note).toHaveTextContent('WhatsApp al 55 5379 1188');
    // D15: when the money arrives is said once on step 2, in the school's note,
    // not again under the card option; one child reads «su hijo».
    expect(screen.queryByText(/El saldo se aplica/)).toBeNull();
    expect(screen.getAllByText(/siguiente día hábil/)).toHaveLength(1);
    expect(note).toHaveTextContent('su hijo use');

    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await screen.findByDisplayValue('Centro');
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(screen.getByText('Se aplica')).toBeInTheDocument();
  });
});

describe('CafeteriaPage «Titular de la tarjeta» (Banorte requires it)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
  });

  it('blocks the payment until the cardholder data is complete and says what is missing', async () => {
    vi.mocked(paymentsApi.getBillingProfile).mockResolvedValueOnce({ data: { data: {}, states: [] } } as never);
    const u = userEvent.setup();
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });
    await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    await u.click(await screen.findByRole('button', { name: 'Continuar' }));

    expect(await screen.findByLabelText('Colonia')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Continuar' }));
    // Still on the same step, with the reasons next to each field.
    expect(screen.getByLabelText('Colonia')).toBeInTheDocument();
    expect(screen.getByText('Elija el estado.')).toBeInTheDocument();
    expect(screen.getByText('Código postal de 5 dígitos.')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Estado de México' })).toHaveValue('EM');
    expect(screen.getByRole('option', { name: 'Ciudad de México' })).toHaveValue('DF');
  });
});

describe('CafeteriaPage launch fixes (2026-11-09)', () => {
  const sibling = { ...account, id: 3, student: { ...account.student, id: 12, user: { full_name: 'Leo Quintana' } } };
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
  });

  it('ignores a child stored in this browser that is not one of this family', async () => {
    // Another account used this phone, or the sibling was unlinked: the page
    // used to filter down to nothing (no balance card, no Recargar).
    useSelectedChildStore.setState({ childId: 999 });
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    expect(await screen.findByText('4° · Grupo A')).toBeInTheDocument();
    await waitFor(() => expect(useSelectedChildStore.getState().childId).toBeNull());
    expect(mockedTx).not.toHaveBeenCalledWith(expect.objectContaining({ student: 999 }));
  });

  it('opens the top-up for the child named by the dashboard tile (?recarga=&hijo=)', async () => {
    useSelectedChildStore.setState({ childId: 10 });
    mockedBalance.mockResolvedValue({ data: [account, sibling] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100&hijo=12' });

    const dialog = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(dialog).getByLabelText('Alumno')).toHaveValue('12');
    expect(within(dialog).getByLabelText('Monto (MXN)')).toHaveValue(100);
  });

  it('never opens the top-up for a sibling when the child named cannot take one (QA 2026-11-24)', async () => {
    // Emma (10) is on the POS; her brother (11) is not: the chip asked for him.
    useSelectedChildStore.setState({ childId: 10 });
    mockedBalance.mockResolvedValue({ data: [account, unlinkedAccount] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<><CafeteriaPage /><Toaster /><LocationProbe /></>, { route: '/portal/cafeteria?recarga=200&hijo=11' });

    expect(await screen.findByText(/Por ahora no es posible recargar en línea/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Recargar cafetería' })).toBeNull();
    // The page is about him (his card says why), and the one-shot params are gone.
    expect(await screen.findByText(/la caja de cafetería aún no tiene dado de alta a/)).toBeInTheDocument();
    await waitFor(() => expect(useSelectedChildStore.getState().childId).toBe(11));
    // The params are removed by a separate URL update: wait for it too (under a
    // busy machine the store could settle a render before the URL did).
    await waitFor(() => {
      expect(urlParams().get('recarga')).toBeNull();
      expect(urlParams().get('hijo')).toBeNull();
    });
  });

  it('a ?recarga link without ?hijo never falls back to a sibling either', async () => {
    useSelectedChildStore.setState({ childId: 11 });
    mockedBalance.mockResolvedValue({ data: [account, unlinkedAccount] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=200' });

    expect(await screen.findByText(/la caja de cafetería aún no tiene dado de alta a/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('dialog', { name: 'Recargar cafetería' })).toBeNull();
  });

  it('an account with no child says «sin alumno vinculado», like Inicio (QA 2026-11-24)', async () => {
    mockedBalance.mockResolvedValue({ data: [] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    expect(await screen.findByText('Cuenta sin alumno vinculado')).toBeInTheDocument();
    expect(screen.getByText('El colegio aún no vincula a un alumno con este correo.')).toBeInTheDocument();
    expect(screen.queryByText(/cafetería de su hijo/)).toBeNull();
  });

  it('the alert line keeps its spaces: one text run inside the inline-flex button (QA 2026-11-24)', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    const button = await screen.findByRole('button', { name: /Alerta de saldo bajo/ });
    // Text nodes straight inside a flex box lose their edge spaces («bajo:$50· Cambiar»).
    expect(Array.from(button.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())).toHaveLength(0);
    expect(button).toHaveTextContent('Alerta de saldo bajo: $50.00 · Cambiar');
  });

  it('speaks to the family with «usted» in the alert, budget and card notices (QA 2026-11-24)', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    await userEvent.click(await screen.findByRole('button', { name: /Alerta de saldo bajo/ }));
    const alert = await screen.findByRole('dialog', { name: 'Alerta de saldo bajo' });
    expect(alert).toHaveTextContent('Le avisaremos cuando el saldo de Emma Quintana baje de este monto.');
    await userEvent.click(within(alert).getByRole('button', { name: 'Cancelar' }));

    await userEvent.click(screen.getByRole('button', { name: /Establecer presupuesto/ }));
    const budget = await screen.findByRole('dialog', { name: 'Presupuesto de cafetería' });
    expect(budget).toHaveTextContent('Establezca cuánto puede gastar Emma Quintana en cafetería. Le avisaremos cuando una compra supere el límite. Deje un campo vacío');
    expect(budget.textContent).not.toMatch(/\b(Te|Establece|Deja)\b/);
    await userEvent.click(within(budget).getByRole('button', { name: 'Cancelar' }));

    await userEvent.click(screen.getAllByRole('button', { name: /^Recargar$/ })[0]);
    const wizard = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    await userEvent.type(within(wizard).getByLabelText('Monto (MXN)'), '100');
    await userEvent.click(within(wizard).getByRole('button', { name: 'Continuar' }));
    expect(await within(wizard).findByText(/capturar su tarjeta Visa o Mastercard; su banco/)).toBeInTheDocument();
    expect(wizard.textContent).not.toMatch(/\b(tu|te|pedirte)\b/);
  });

  it('a staff wallet is «la cuenta», never «el alumno» (QA 2026-11-24)', async () => {
    const staff = { ...account, student: { ...account.student, tipo: 'personal', puesto_label: 'Docente', grade: '', group: '' } };
    const staffUnlinked = { ...staff, id: 9, student: { ...staff.student, id: 19, loyverse_id: '' } };
    mockedBalance.mockResolvedValue({ data: [staffUnlinked] } as never);
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    const view = renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    expect(await screen.findByText(/la caja de cafetería aún no tiene dada de alta esta cuenta/)).toBeInTheDocument();
    expect(screen.queryByText(/Este alumno/)).toBeNull();
    view.unmount();

    mockedBalance.mockResolvedValue({ data: [staff] } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria?recarga=100' });
    const wizard = await screen.findByRole('dialog', { name: 'Recargar cafetería' });
    expect(within(wizard).getByLabelText('Cuenta')).toHaveValue('10');
    expect(within(wizard).getByText('Cuenta y monto')).toBeInTheDocument();
    expect(within(wizard).queryByText(/Alumno/)).toBeNull();
  });

  it('shows a debit adjustment and a reversed top-up as charges', async () => {
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    mockedTx.mockResolvedValue({ data: { count: 3, results: [
      { id: 1, transaction_type: 'adjustment', amount: '30.00', adjustment_amount: '-30.00', description: 'Corrección',
        date: '2026-11-05T12:00:00Z', balance_after: '120.00', items: [] },
      { id: 2, transaction_type: 'refund', amount: '50.00', adjustment_amount: '-50.00', description: 'Devolución de recarga #9',
        date: '2026-11-04T12:00:00Z', balance_after: '150.00', items: [] },
      { id: 3, transaction_type: 'refund', amount: '25.00', adjustment_amount: null, description: 'Devolución en caja',
        date: '2026-11-03T12:00:00Z', balance_after: '200.00', items: [] },
    ] } } as never);

    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });

    // The movement convention shared with the console: a charge is «−$30.00»
    // (a real minus sign) in ink, money in is «+$25.00» in the accessible green.
    const charge = (await screen.findAllByText('−$30.00'))[0];
    expect(charge.className).toMatch(/text-ink/);
    expect(screen.getAllByText('−$50.00').length).toBeGreaterThan(0);
    const credit = screen.getAllByText('+$25.00')[0];
    expect(credit.className).toMatch(/text-green-700/);
    expect(screen.getAllByText('Ajuste').length).toBeGreaterThan(0);
    expect(screen.queryByText('-$30.00')).toBeNull();
  });
});

describe('CafeteriaPage family limits (QA 2026-11-24)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedChildStore.setState({ childId: null });
    mockedTx.mockResolvedValue({ data: { results: [], count: 0 } } as never);
  });

  it('the low-balance alert stops at the largest top-up ($1,000), here and on the server', async () => {
    const user = userEvent.setup();
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    vi.mocked(cafeteriaApi.updateLowBalanceThreshold).mockResolvedValue({ data: account } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    await user.click(await screen.findByRole('button', { name: /Alerta de saldo bajo: \$50/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Alerta de saldo bajo' });
    const amount = within(dialog).getByLabelText('Monto de alerta (MXN)');
    await user.clear(amount);
    await user.type(amount, '99999');
    expect(within(dialog).getByText('El monto máximo de la alerta es $1,000.')).toBeInTheDocument();
    expect(amount).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByRole('button', { name: 'Guardar' })).toBeDisabled();
    await user.clear(amount);
    await user.type(amount, '1000');
    expect(within(dialog).queryByText(/monto máximo/)).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(cafeteriaApi.updateLowBalanceThreshold).toHaveBeenCalledWith(10, 1000));
  });

  it('a daily budget above the weekly one is refused before saving', async () => {
    const user = userEvent.setup();
    mockedBalance.mockResolvedValue({ data: [account] } as never);
    vi.mocked(cafeteriaApi.updateSpendLimits).mockResolvedValue({ data: account } as never);
    renderWithProviders(<CafeteriaPage />, { route: '/portal/cafeteria' });
    await user.click(await screen.findByRole('button', { name: /Establecer presupuesto/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Presupuesto de cafetería' });
    await user.type(within(dialog).getByLabelText('Límite diario (MXN)'), '500');
    await user.type(within(dialog).getByLabelText('Límite semanal (MXN)'), '100');
    expect(within(dialog).getByText('El límite diario no puede ser mayor que el semanal.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Guardar' })).toBeDisabled();
    await user.clear(within(dialog).getByLabelText('Límite semanal (MXN)'));
    await user.type(within(dialog).getByLabelText('Límite semanal (MXN)'), '600');
    expect(within(dialog).queryByText(/no puede ser mayor/)).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(cafeteriaApi.updateSpendLimits).toHaveBeenCalledWith(10, { daily_spend_limit: 500, weekly_spend_limit: 600 }));
  });
});
