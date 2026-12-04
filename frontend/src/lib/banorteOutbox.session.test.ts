import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { api, cafeteriaApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';
import { OUTBOX_KEY, flushBanorteOutbox, resetBanorteOutboxForTests, sendBanorteResult } from './banorteOutbox';

/**
 * The family spends minutes in Banorte's window (median 99 s, up to 16 min):
 * the 15-minute access token can expire before the result is POSTed. Through
 * the real API client: the result goes through the refresh path, and when the
 * session is gone the stored result waits for the next sign-in.
 */
const user = { id: 7, email: 'mama@x.mx', first_name: 'Ana', last_name: 'Pérez', full_name: 'Ana Pérez', role: 'parent' as const, avatar: '', whatsapp: '' };
const stored = () => JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? '[]') as unknown[];

let apiMock: MockAdapter;
let axiosMock: MockAdapter;

describe('a Banorte result when the session expired in Banorte’s window', () => {
  beforeEach(() => {
    resetBanorteOutboxForTests();
    localStorage.clear();
    useAuthStore.setState({ user, accessToken: 'expired-token', isAuthenticated: true });
    apiMock = new MockAdapter(api);
    axiosMock = new MockAdapter(axios);
  });

  afterEach(() => {
    apiMock.restore();
    axiosMock.restore();
    resetBanorteOutboxForTests();
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
  });

  it('refreshes the access token and sends the result again', async () => {
    const auth: unknown[] = [];
    apiMock.onPost('/payments/banorte/result/').reply((config) => {
      auth.push(config.headers?.Authorization);
      return auth.length === 1 ? [401, { detail: 'Token expirado.' }] : [200, { payment_id: 55, status: 'success', detail: '' }];
    });
    axiosMock.onPost(/\/accounts\/token\/refresh\/$/).reply(200, { access: 'fresh-token' });

    const answer = await sendBanorteResult(55, 'success', { data: 'cipher', status3D: '200' });

    expect(answer).toEqual({ payment_id: 55, status: 'success', detail: '' });
    expect(auth).toEqual(['Bearer expired-token', 'Bearer fresh-token']);
    expect(JSON.parse(apiMock.history.post[1].data)).toEqual({
      payment_id: 55, event: 'success', response: { data: 'cipher', status3D: '200' },
    });
    expect(stored()).toEqual([]);
  });

  it('when the session is gone, the result is kept and sent after the next sign-in', async () => {
    apiMock.onPost('/payments/banorte/result/').replyOnce(401, { detail: 'Token expirado.' });
    // The refresh cookie was revoked: the client signs the family out (and sends them to /login).
    axiosMock.onPost(/\/accounts\/token\/refresh\/$/).reply(401, { detail: 'Sesión terminada.' });
    // jsdom cannot navigate; the client's `location.href = '/login'` is a no-op here.
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const answer = await sendBanorteResult(55, 'success', { data: 'cipher', status3D: '200' });

    expect(answer).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(stored()).toEqual([expect.objectContaining({ paymentId: 55, event: 'success' })]);

    // Signed in again (the login page, then the portal flushes on load).
    useAuthStore.setState({ user, accessToken: 'new-session', isAuthenticated: true });
    apiMock.onPost('/payments/banorte/result/').reply(200, { payment_id: 55, status: 'success', detail: '' });
    const delivered = await flushBanorteOutbox();

    expect(delivered).toEqual([expect.objectContaining({ answer: expect.objectContaining({ status: 'success' }) })]);
    expect(apiMock.history.post[apiMock.history.post.length - 1]?.headers?.Authorization).toBe('Bearer new-session');
    expect(stored()).toEqual([]);
  });
});

describe('Idempotency-Key on the card-payment requests', () => {
  beforeEach(() => {
    useAuthStore.setState({ user, accessToken: 't', isAuthenticated: true });
    apiMock = new MockAdapter(api);
  });
  afterEach(() => {
    apiMock.restore();
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
  });

  it('one child and several children send the key as a header, never in the body', async () => {
    apiMock.onPost('/cafeteria/topup/').reply(201, { id: 1, payment_id: 55 });
    apiMock.onPost('/cafeteria/topup/multi/').reply(201, { payment_id: 77, children: [] });

    await cafeteriaApi.requestTopUp(10, 200, 'online', { remember_billing: true }, { idempotencyKey: 'key-one' });
    await cafeteriaApi.requestTopUpMulti([{ student: 10, amount: 100 }, { student: 12, amount: 150 }], {}, { idempotencyKey: 'key-two' });

    const [one, multi] = apiMock.history.post;
    expect(one.headers?.['Idempotency-Key']).toBe('key-one');
    // A stalled connection frees «Ir a pagar» (the next tap resends the same key).
    expect(one.timeout).toBe(30_000);
    expect(multi.timeout).toBe(30_000);
    expect(JSON.parse(one.data)).toEqual({ student: 10, amount: 200, method: 'online', remember_billing: true });
    expect(multi.headers?.['Idempotency-Key']).toBe('key-two');
    expect(JSON.parse(multi.data)).toEqual({ children: [{ student: 10, amount: 100 }, { student: 12, amount: 150 }] });
  });

  it('no key, no header (other callers)', async () => {
    apiMock.onPost('/cafeteria/topup/').reply(201, {});
    await cafeteriaApi.requestTopUp(10, 200, 'online');
    expect(apiMock.history.post[0].headers?.['Idempotency-Key']).toBeUndefined();
  });
});
