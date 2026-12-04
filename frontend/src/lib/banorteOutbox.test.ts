import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/services/api', () => ({
  paymentsApi: { reportBanorteResult: vi.fn() },
}));

import { paymentsApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';
import {
  ENTRY_TTL_MS, OPEN_CHECKOUTS_KEY, OUTBOX_KEY, flushBanorteOutbox, openCheckouts, readBanorteOutbox,
  rememberOpenCheckout, resetBanorteOutboxForTests, sendBanorteResult,
} from './banorteOutbox';

const report = vi.mocked(paymentsApi.reportBanorteResult);
const user = { id: 7, email: 'mama@x.mx', first_name: 'Ana', last_name: 'Pérez', full_name: 'Ana Pérez', role: 'parent' as const, avatar: '', whatsapp: '' };

const ok = (data: object = { status: 'success', detail: '' }) => Promise.resolve({ data }) as never;
const httpError = (status: number, headers: Record<string, string> = {}) =>
  Promise.reject({ isAxiosError: true, response: { status, data: {}, headers } }) as never;
const offline = () => Promise.reject({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' }) as never;

const stored = () => JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? '[]') as { paymentId: number; event: string }[];
const signIn = (u = user) => useAuthStore.setState({ user: u, accessToken: 't', isAuthenticated: true });
const signOut = () => useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });

/** Let the delivery loop run up to `ms` (fake timers). */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('Banorte result outbox', () => {
  beforeEach(() => {
    resetBanorteOutboxForTests();
    localStorage.clear();
    report.mockReset();
    signIn();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T15:00:00Z'));
    // No jitter: the retry times are exact.
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    resetBanorteOutboxForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    signOut();
  });

  it('stores the callback before it POSTs, and only the fields the server reads', async () => {
    let seenBeforePost: unknown[] = [];
    report.mockImplementation(() => {
      seenBeforePost = stored();
      return ok();
    });
    // A field Banorte might add in clear is never kept or sent.
    await sendBanorteResult(55, 'success', { data: 'cipher', status3D: '200', cardNumber: '4111111111111111', extra: { a: 1 } });

    expect(seenBeforePost).toEqual([expect.objectContaining({
      paymentId: 55, event: 'success', response: { data: 'cipher', status3D: '200' }, userId: 7,
      at: Date.parse('2026-12-04T15:00:00Z'),
    })]);
    expect(report).toHaveBeenCalledWith(55, 'success', { data: 'cipher', status3D: '200' }, { timeout: 15_000 });
    expect(JSON.stringify(report.mock.calls)).not.toContain('4111');
  });

  it('removes the entry on a 2xx and answers with the server status', async () => {
    report.mockImplementation(() => ok({ status: 'failed', failure_reason: 'declined', retry_hint: 'another_card' }));
    const answer = await sendBanorteResult(55, 'error', { id: 9 });
    expect(answer).toEqual({ status: 'failed', failure_reason: 'declined', retry_hint: 'another_card' });
    expect(stored()).toEqual([]);
    expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
  });

  it('retries a network failure with backoff for at least 3 minutes, then waits for the next load', async () => {
    report.mockImplementation(offline);
    const first = await sendBanorteResult(55, 'success', { data: 'cipher' });
    // The page gets null at once and goes on; the outbox keeps trying.
    expect(first).toBeNull();
    expect(report).toHaveBeenCalledTimes(1);

    const callsAt = (ms: number) => advance(ms).then(() => report.mock.calls.length);
    expect(await callsAt(999)).toBe(1);
    expect(await callsAt(1)).toBe(2); // t = 1 s
    expect(await callsAt(2_000)).toBe(3); // t = 3 s
    expect(await callsAt(4_000)).toBe(4); // t = 7 s
    expect(await callsAt(8_000)).toBe(5); // t = 15 s
    expect(await callsAt(16_000)).toBe(6); // t = 31 s
    expect(await callsAt(30_000)).toBe(7); // t = 61 s, then every 30 s
    expect(await callsAt(120_000)).toBe(11); // t = 181 s: past 3 minutes
    expect(await callsAt(600_000)).toBe(11); // stopped
    // Still stored for the next page load.
    expect(stored()).toHaveLength(1);
  });

  it('delivers on a later try once the server answers', async () => {
    report.mockImplementationOnce(offline).mockImplementationOnce(() => httpError(503)).mockImplementation(() => ok());
    await sendBanorteResult(55, 'success', { data: 'cipher' });
    await advance(1_000);
    expect(report).toHaveBeenCalledTimes(2);
    await advance(2_000);
    expect(report).toHaveBeenCalledTimes(3);
    expect(stored()).toEqual([]);
    await advance(600_000);
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('waits for the Retry-After of a 429', async () => {
    report.mockImplementationOnce(() => httpError(429, { 'retry-after': '20' })).mockImplementation(() => ok());
    await sendBanorteResult(55, 'success', { data: 'cipher' });
    await advance(19_000);
    expect(report).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(report).toHaveBeenCalledTimes(2);
    expect(stored()).toEqual([]);
  });

  it('a 401 while still signed in (the refresh failed for now) is retried', async () => {
    report.mockImplementationOnce(() => httpError(401)).mockImplementation(() => ok());
    await sendBanorteResult(55, 'success', { data: 'cipher' });
    await advance(1_000);
    expect(report).toHaveBeenCalledTimes(2);
    expect(stored()).toEqual([]);
  });

  it('a 401 after the session ended keeps the entry for the next sign-in', async () => {
    report.mockImplementationOnce(() => { signOut(); return httpError(401); });
    await sendBanorteResult(55, 'success', { data: 'cipher' });
    await advance(600_000);
    expect(report).toHaveBeenCalledTimes(1);
    expect(stored()).toHaveLength(1);

    // Signed out, nothing is sent.
    expect(await flushBanorteOutbox()).toEqual([]);
    expect(report).toHaveBeenCalledTimes(1);

    // Signed in again: delivered.
    signIn();
    report.mockImplementation(() => ok());
    const delivered = await flushBanorteOutbox();
    expect(report).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual([expect.objectContaining({ answer: { status: 'success', detail: '' } })]);
    expect(stored()).toEqual([]);
  });

  it('drops an error, cancel or closed the server refuses (400/404)', async () => {
    report.mockImplementation(() => httpError(404));
    await sendBanorteResult(55, 'closed', { id: 0 });
    report.mockImplementation(() => httpError(400));
    await sendBanorteResult(56, 'error', { id: 3 });
    await advance(600_000);
    expect(report).toHaveBeenCalledTimes(2);
    expect(stored()).toEqual([]);
  });

  it('never drops an approval before a 2xx, except after 24 hours', async () => {
    report.mockImplementation(() => httpError(404));
    await sendBanorteResult(55, 'success', { data: 'cipher' });
    await advance(600_000);
    // Refused, not retried now, but kept.
    expect(report).toHaveBeenCalledTimes(1);
    expect(stored()).toHaveLength(1);

    // The next load tries again.
    await flushBanorteOutbox();
    expect(report).toHaveBeenCalledTimes(2);
    expect(stored()).toHaveLength(1);

    // A day later it is gone, unsent.
    vi.setSystemTime(Date.now() + ENTRY_TTL_MS);
    expect(await flushBanorteOutbox()).toEqual([]);
    expect(report).toHaveBeenCalledTimes(2);
    expect(readBanorteOutbox()).toEqual([]);
  });

  it('a stored callback survives a reload and is sent on the next load, once', async () => {
    // Left by the previous page (it was closed while offline).
    localStorage.setItem(OUTBOX_KEY, JSON.stringify([{
      id: '55:success:x', paymentId: 55, event: 'success', response: { data: 'cipher' }, at: Date.now() - 60_000, userId: 7,
    }]));
    let resolve: (v: unknown) => void = () => {};
    report.mockImplementation(() => new Promise((r) => { resolve = r; }) as never);

    // The portal shell and the page both flush on load: one POST.
    const a = flushBanorteOutbox();
    const b = flushBanorteOutbox();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(55, 'success', { data: 'cipher' }, { timeout: 15_000 });
    resolve({ data: { status: 'success' } });
    const [first, second] = await Promise.all([a, b]);
    expect(first).toEqual([expect.objectContaining({ leftover: true, answer: { status: 'success' } })]);
    expect(second).toEqual(first);
    expect(report).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual([]);
  });

  it('a flush while a delivery waits between tries sends it now, not a second loop', async () => {
    report.mockImplementationOnce(offline).mockImplementation(() => ok());
    await sendBanorteResult(55, 'success', { data: 'cipher' });
    await advance(500);
    expect(report).toHaveBeenCalledTimes(1);
    // The connection is back (or the return page opens): no need to wait the pause out.
    const delivered = await flushBanorteOutbox();
    expect(report).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual([expect.objectContaining({ answer: { status: 'success', detail: '' } })]);
    expect(stored()).toEqual([]);
    await advance(600_000);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('sends only the signed-in account’s callbacks', async () => {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify([
      { id: 'a', paymentId: 55, event: 'success', response: { data: 'x' }, at: Date.now(), userId: 7 },
      { id: 'b', paymentId: 66, event: 'success', response: { data: 'y' }, at: Date.now(), userId: 8 },
    ]));
    report.mockImplementation(() => ok());
    await flushBanorteOutbox();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(55, 'success', { data: 'x' }, expect.anything());
    expect(stored()).toEqual([expect.objectContaining({ paymentId: 66 })]);
  });

  it('the same callback fired twice is stored and sent once', async () => {
    let resolve: (v: unknown) => void = () => {};
    report.mockImplementation(() => new Promise((r) => { resolve = r; }) as never);
    const a = sendBanorteResult(55, 'success', { data: 'cipher' });
    const b = sendBanorteResult(55, 'success', { data: 'cipher' });
    expect(stored()).toHaveLength(1);
    expect(report).toHaveBeenCalledTimes(1);
    resolve({ data: { status: 'success' } });
    expect(await a).toEqual({ status: 'success' });
    expect(await b).toEqual({ status: 'success' });
  });

  it('a final answer settles the Banorte window opened for that payment', async () => {
    rememberOpenCheckout(55, [{ student: 10, amount: 200 }]);
    rememberOpenCheckout(56, [{ student: 12, amount: 100 }]);
    report.mockImplementation(() => ok({ status: 'pending' }));
    await sendBanorteResult(55, 'closed', { id: 0 });
    expect(openCheckouts().map((o) => o.paymentId)).toEqual([56, 55]);
    report.mockImplementation(() => ok({ status: 'failed', failure_reason: 'cancelled' }));
    await sendBanorteResult(55, 'cancel', {});
    expect(openCheckouts().map((o) => o.paymentId)).toEqual([56]);
  });

  it('a new window for the same child replaces the older one (the server supersedes it)', () => {
    rememberOpenCheckout(55, [{ student: 10, amount: 200 }]);
    rememberOpenCheckout(57, [{ student: 10, amount: 100 }, { student: 12, amount: 150 }]);
    expect(openCheckouts().map((o) => o.paymentId)).toEqual([57]);
    expect(JSON.parse(localStorage.getItem(OPEN_CHECKOUTS_KEY) ?? '[]')).toHaveLength(1);
  });
});
