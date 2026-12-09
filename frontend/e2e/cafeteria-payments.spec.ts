import { test, expect, type Page, type Request } from '@playwright/test';
import { login, DEV_PARENT } from './helpers';

/**
 * Card payments through a mock Banorte lightbox (2026-12-04 reliability
 * round). Auth is real; the cafetería reads, the payment API and Banorte's
 * two scripts are stubbed. The fake checkoutV2.js keeps the lightbox config
 * on `window.__banorte`, so a test fires Banorte's callbacks itself
 * (onSuccess / onError), as the real window would.
 *
 * Covered for one child and for two children in one payment: an approval
 * (whose first result POST fails and is sent again by the outbox), a bank
 * decline, and «Intentar de nuevo» re-opening the same top-up.
 */

const CHILDREN = [
  { id: 3, name: 'Test Alumno' },
  { id: 4, name: 'Test Hermana' },
];

function balance(id: number, name: string, amount: string) {
  return {
    id: 100 + id,
    balance: amount,
    low_balance_threshold: '50',
    last_synced: '2026-07-11T12:00:00Z',
    student: { id, grade: '3° Primaria', group: 'A', student_id: `A-00${id}`, loyverse_id: `loy-${id}`, user: { full_name: name } },
  };
}

// Same-origin stand-ins for Banorte's scripts (the CSP only allows 'self' in the app's own pages).
const FAKE_JQUERY = `window.jQuery = { fn: { modal: function () {} }, modal: { close: function () { window.__banorteClosed = (window.__banorteClosed || 0) + 1; } } };`;
const FAKE_CHECKOUT = `var Payment = {
  setEnv: function (env) { window.__banorteEnv = env; },
  startPayment: function (config) { window.__banorte = config; window.__banorteOpened = (window.__banorteOpened || 0) + 1; }
};`;

const checkout = (n: number) => ({
  kind: 'lightbox', params: 'RSA:::AES', env: 'sandbox', control_number: `IKE2E${n}ABCDEF`,
  script_url: '/e2e-banorte/checkoutV2.js', jquery_url: '/e2e-banorte/jquery.js',
});

interface Stub {
  topups: { body: Record<string, unknown>; key: string | null; multi: boolean }[];
  results: { payment_id: number; event: string; response: Record<string, unknown> }[];
  /** What GET /payments/<id>/ answers. */
  status: Record<number, Record<string, unknown>>;
  /** Answers of POST /payments/banorte/result/, in order (the last one repeats). */
  resultAnswers: { status: number; body: Record<string, unknown> }[];
}

async function stubPayments(page: Page, kids: typeof CHILDREN): Promise<Stub> {
  const stub: Stub = { topups: [], results: [], status: {}, resultAnswers: [] };
  let nextPayment = 501;

  await page.route('**/api/v1/cafeteria/balance/', (route) =>
    route.fulfill({ json: kids.map((k, i) => balance(k.id, k.name, i === 0 ? '30.00' : '80.00')) }));
  await page.route('**/api/v1/cafeteria/transactions/**', (route) => route.fulfill({ json: { count: 0, results: [] } }));
  await page.route('**/api/v1/cafeteria/spending-categories/**', (route) =>
    route.fulfill({ json: { days: 30, total: 0, categories: [] } }));
  await page.route('**/api/v1/cafeteria/spending-trend/**', (route) =>
    route.fulfill({ json: { days: 30, total: 0, average: 0, series: [] } }));
  await page.route('**/api/v1/payments/availability/', (route) =>
    route.fulfill({ json: { online: true, test_mode: false, min_amount: '20', max_amount: '1000', group_max_amount: '2000' } }));
  await page.route('**/api/v1/payments/history/**', (route) => route.fulfill({ json: { count: 0, results: [] } }));
  await page.route('**/api/v1/payments/billing-profile/', (route) =>
    route.fulfill({ json: { data: {
      first_name: 'Ana', last_name: 'Pérez', street: 'Hidalgo', street_number: '12', street_number_2: '',
      colonia: 'Centro', municipio: 'Tlalnepantla', city: 'Tlalnepantla', state: 'EM',
      postal_code: '54000', phone: '5512345678', email: 'ana@familia.mx',
    }, states: [] } }));

  const topup = (multi: boolean) => async (route: import('@playwright/test').Route, request: Request) => {
    const id = nextPayment;
    nextPayment += 1;
    stub.topups.push({ body: request.postDataJSON(), key: request.headers()['idempotency-key'] ?? null, multi });
    await route.fulfill({ status: 201, json: { id, payment_id: id, amount: '0.00', checkout: checkout(id), children: [] } });
  };
  await page.route('**/api/v1/cafeteria/topup/', topup(false));
  await page.route('**/api/v1/cafeteria/topup/multi/', topup(true));

  await page.route('**/api/v1/payments/banorte/result/', async (route, request) => {
    stub.results.push(request.postDataJSON());
    const answer = stub.resultAnswers.length > 1 ? stub.resultAnswers.shift()! : stub.resultAnswers[0];
    await route.fulfill({ status: answer?.status ?? 200, json: answer?.body ?? { status: 'pending', detail: '' } });
  });
  await page.route(/\/api\/v1\/payments\/(\d+)\/$/, async (route, request) => {
    const id = Number(/payments\/(\d+)\/$/.exec(request.url())?.[1]);
    await route.fulfill({ json: stub.status[id] ?? { id, status: 'pending' } });
  });

  await page.route('**/e2e-banorte/jquery.js', (route) =>
    route.fulfill({ contentType: 'application/javascript', body: FAKE_JQUERY }));
  await page.route('**/e2e-banorte/checkoutV2.js', (route) =>
    route.fulfill({ contentType: 'application/javascript', body: FAKE_CHECKOUT }));

  return stub;
}

/** Wait for the fake Banorte window and fire one of its callbacks. */
async function banorte(page: Page, callback: 'onSuccess' | 'onError' | 'onCancel' | 'onClosed', response: object) {
  await page.waitForFunction(() => !!(window as unknown as { __banorte?: unknown }).__banorte);
  await page.evaluate(([cb, r]) => {
    const w = window as unknown as { __banorte: Record<string, (x: unknown) => void> };
    w.__banorte[cb as string](r);
  }, [callback, response] as const);
}

async function throughWizard(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Recargar cafetería' });
  await dialog.getByRole('button', { name: 'Continuar' }).click();
  await dialog.getByRole('button', { name: 'Continuar' }).click();
  await expect(dialog.getByLabel('Colonia')).toHaveValue('Centro');
  await dialog.getByRole('button', { name: 'Continuar' }).click();
  await dialog.getByRole('button', { name: /ir a pagar/i }).click();
}

test.describe('card payment for one child (mock Banorte window)', () => {
  test('an approval reaches the server even when the first POST fails, then the return page confirms it', async ({ page }) => {
    const stub = await stubPayments(page, CHILDREN.slice(0, 1));
    stub.resultAnswers = [
      { status: 503, body: { detail: 'Servicio no disponible.' } },
      { status: 200, body: { payment_id: 501, status: 'success', detail: '' } },
    ];
    stub.status[501] = { id: 501, status: 'success', amount: '200.00', student_id: 3, student_name: 'Test Alumno', gateway_tx_id: 'IKE2E501ABCDEF' };

    await login(page, DEV_PARENT);
    await page.goto('/portal/cafeteria?recarga=200&hijo=3');
    await expect(page.getByRole('dialog', { name: 'Recargar cafetería' })).toBeVisible();
    await throughWizard(page);

    await banorte(page, 'onSuccess', { data: 'cipher-e2e', status3D: '200' });
    await page.waitForURL('**/portal/cafeteria/recarga/retorno?payment_id=501');
    await expect(page.getByRole('heading', { name: 'Pago confirmado' })).toBeVisible();

    // The result was sent again after the 503: two POSTs, same callback.
    expect(stub.results).toHaveLength(2);
    expect(stub.results[1]).toEqual({ payment_id: 501, event: 'success', response: { data: 'cipher-e2e', status3D: '200' } });
    // Nothing left in the browser.
    expect(await page.evaluate(() => localStorage.getItem('interlaken.banorteOutbox'))).toBeNull();
    // One submission, one key.
    expect(stub.topups).toHaveLength(1);
    expect(stub.topups[0].key).toMatch(/^[0-9a-f-]{36}$/);
    expect(stub.topups[0].body).toMatchObject({ student: 3, amount: 200, method: 'online' });
  });

  test('a declined card: the return page says why, and «Intentar de nuevo» opens the same top-up', async ({ page }) => {
    const stub = await stubPayments(page, CHILDREN.slice(0, 1));
    stub.resultAnswers = [{ status: 200, body: { payment_id: 501, status: 'failed', failure_reason: 'declined', detail: '' } }];
    stub.status[501] = { id: 501, status: 'failed', failure_reason: 'declined', amount: '200.00', student_id: 3, children: [] };

    await login(page, DEV_PARENT);
    await page.goto('/portal/cafeteria?recarga=200&hijo=3');
    await throughWizard(page);
    await banorte(page, 'onError', { id: 2, message: 'Transacción rechazada' });

    await page.waitForURL('**/portal/cafeteria/recarga/retorno?payment_id=501');
    await expect(page.getByRole('heading', { name: 'La recarga no se completó: rechazado por el banco' })).toBeVisible();

    await page.getByRole('link', { name: 'Intentar de nuevo' }).click();
    const dialog = page.getByRole('dialog', { name: 'Recargar cafetería' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Monto (MXN)')).toHaveValue('200');
    await expect(dialog.getByText(/El intento anterior no se completó: rechazado por el banco\. Le sugerimos intentar con otra tarjeta/)).toBeVisible();
    // Nothing is sent until the family presses «Ir a pagar» again.
    expect(stub.topups).toHaveLength(1);

    await throughWizard(page);
    await expect.poll(() => stub.topups.length).toBe(2);
    // A new attempt: a new Payment (502) with its own window, and a new key.
    expect(stub.topups[1].key).not.toBe(stub.topups[0].key);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __banorteOpened?: number }).__banorteOpened)).toBe(2);
    expect(await page.evaluate(() => (window as unknown as { __banorte: { Params: string } }).__banorte.Params)).toBe('RSA:::AES');
  });
});

test.describe('card payment for two children in one payment (mock Banorte window)', () => {
  async function payBoth(page: Page) {
    await page.goto('/portal/cafeteria?recarga=100&hijo=3');
    const dialog = page.getByRole('dialog', { name: 'Recargar cafetería' });
    await dialog.getByRole('button', { name: 'Recargar a varios hijos en un solo pago' }).click();
    await dialog.getByLabel(/Test Hermana/).fill('150');
    await expect(dialog.getByText('$250.00 MXN')).toBeVisible();
    await throughWizard(page);
  }

  test('an approval: one charge, each child listed on the return page', async ({ page }) => {
    const stub = await stubPayments(page, CHILDREN);
    stub.resultAnswers = [{ status: 200, body: { payment_id: 501, status: 'success', detail: '' } }];
    stub.status[501] = {
      id: 501, status: 'success', amount: '250.00', student_id: null, student_name: 'Test Alumno, Test Hermana', topup: null,
      children: [
        { id: 1, student_id: 3, student_name: 'Test Alumno', amount: '100.00', status: 'completed', apply_due_at: null, applied_at: '2026-12-04T15:00:00Z', applied_via: 'auto_pos' },
        { id: 2, student_id: 4, student_name: 'Test Hermana', amount: '150.00', status: 'completed', apply_due_at: null, applied_at: '2026-12-04T15:00:00Z', applied_via: 'auto_pos' },
      ],
    };

    await login(page, DEV_PARENT);
    await payBoth(page);
    await banorte(page, 'onSuccess', { data: 'cipher-multi', status3D: '200' });

    await page.waitForURL('**/portal/cafeteria/recarga/retorno?payment_id=501');
    await expect(page.getByRole('heading', { name: 'Pago confirmado' })).toBeVisible();
    await expect(page.getByText('Test Hermana')).toBeVisible();
    await expect(page.getByText('Total pagado')).toBeVisible();
    expect(stub.topups).toHaveLength(1);
    expect(stub.topups[0].multi).toBe(true);
    expect(stub.topups[0].key).toMatch(/^[0-9a-f-]{36}$/);
    expect(stub.topups[0].body).toMatchObject({ children: [{ student: 3, amount: 100 }, { student: 4, amount: 150 }] });
    expect(stub.results).toEqual([{ payment_id: 501, event: 'success', response: { data: 'cipher-multi', status3D: '200' } }]);
  });

  test('a failure: «Intentar de nuevo» opens the same children and amounts', async ({ page }) => {
    const stub = await stubPayments(page, CHILDREN);
    stub.resultAnswers = [{ status: 200, body: { payment_id: 501, status: 'failed', failure_reason: 'cancelled', detail: '' } }];
    stub.status[501] = {
      id: 501, status: 'failed', failure_reason: 'cancelled', amount: '250.00', student_id: null, topup: null,
      children: [
        { id: 1, student_id: 3, student_name: 'Test Alumno', amount: '100.00', status: 'failed', apply_due_at: null, applied_at: null },
        { id: 2, student_id: 4, student_name: 'Test Hermana', amount: '150.00', status: 'failed', apply_due_at: null, applied_at: null },
      ],
    };

    await login(page, DEV_PARENT);
    await payBoth(page);
    await banorte(page, 'onCancel', {});

    await page.waitForURL('**/portal/cafeteria/recarga/retorno?payment_id=501');
    await expect(page.getByRole('heading', { name: 'La recarga no se completó: cancelado' })).toBeVisible();
    await page.getByRole('link', { name: 'Intentar de nuevo' }).click();

    const fieldset = page.getByRole('group', { name: 'Alumnos y montos' });
    await expect(fieldset.getByLabel(/Test Alumno/)).toHaveValue('100');
    await expect(fieldset.getByLabel(/Test Hermana/)).toHaveValue('150');
    await expect(page.getByText('El intento anterior no se completó: cancelado.')).toBeVisible();
    expect(stub.topups).toHaveLength(1);
  });
});

test.describe('«Reintento seguro» (mock Banorte window)', () => {
  test('a temporary Banorte error: the automatic retry opens a new window, then an approval', async ({ page }) => {
    const stub = await stubPayments(page, CHILDREN.slice(0, 1));
    // First window: Banorte cannot operate for a moment; the second: approved.
    stub.resultAnswers = [
      { status: 200, body: { payment_id: 501, status: 'failed', failure_reason: 'bank_unavailable', retry_hint: 'try_again', detail: 'ok' } },
      { status: 200, body: { payment_id: 502, status: 'success', detail: 'ok' } },
    ];
    stub.status[501] = {
      id: 501, status: 'failed', failure_reason: 'bank_unavailable', retry_hint: 'try_again',
      amount: '200.00', student_id: 3, children: [],
    };
    stub.status[502] = { id: 502, status: 'success', amount: '200.00', student_id: 3, student_name: 'Test Alumno', gateway_tx_id: 'IKE2E502ABCDEF' };

    await login(page, DEV_PARENT);
    await page.goto('/portal/cafeteria?recarga=200&hijo=3');
    await throughWizard(page);
    await banorte(page, 'onError', { id: 3, message: 'operationError : Por el momento no se pudo realizar la operación. Intente más tarde' });

    await page.waitForURL('**/portal/cafeteria/recarga/retorno?payment_id=501');
    await expect(page.getByRole('heading', { name: 'La recarga no se completó: Banorte no pudo procesar el pago en ese momento' }))
      .toBeVisible();
    const block = page.getByRole('region', { name: 'Reintento seguro' });
    await expect(block).toContainText('No se hizo ningún cargo.');
    await expect(block).toContainText(/Abriremos de nuevo la ventana de pago en \d+ s\./);

    // The countdown runs out by itself: a NEW payment (new key) with the same
    // child, amount and cardholder, straight into a new Banorte window.
    await expect.poll(() => stub.topups.length, { timeout: 25_000 }).toBe(2);
    expect(stub.topups[1].body).toMatchObject({
      student: 3, amount: 200, method: 'online', retry_of: 501, auto: true, billing: { postal_code: '54000' },
    });
    expect(stub.topups[1].key).toMatch(/^[0-9a-f-]{36}$/);
    expect(stub.topups[1].key).not.toBe(stub.topups[0].key);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __banorteOpened?: number }).__banorteOpened)).toBe(2);
    await expect(page.getByRole('dialog', { name: 'Recargar cafetería' })).toHaveCount(0);

    // The family types the card and approves it in the new window.
    await banorte(page, 'onSuccess', { data: 'cipher-retry', status3D: '200' });
    await page.waitForURL('**/portal/cafeteria/recarga/retorno?payment_id=502');
    await expect(page.getByRole('heading', { name: 'Pago confirmado' })).toBeVisible();
    expect(stub.results.map((r) => [r.payment_id, r.event])).toEqual([[501, 'error'], [502, 'success']]);
  });
});
