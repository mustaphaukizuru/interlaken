import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { api, authApi, bootstrapSession, REFRESH_RETRIES } from './api';
import { useAuthStore, type User } from '@/store/authStore';

/**
 * Sign-in and session fixes from the live check of 2026-12-02.
 *
 * A1  «Salir» closes the session on the server even when the 15-minute access
 *     token expired on an idle tab (no Bearer, CSRF read at send time); a
 *     logout the server never heard is closed on the next page load, before
 *     anything may restore the session (/login?login=ok on a shared PC).
 * A5  a 429 on the refresh is retried after Retry-After and never signs the
 *     person out; only a refused refresh (401/403) does.
 */
const LOGOUT = '/auth/logout/';
const REFRESH = /\/accounts\/token\/refresh\/$/;
const someone = { id: 1, role: 'admin', email: 'a@test.mx' } as User;

let apiMock: MockAdapter;
let axiosMock: MockAdapter;

function signedIn(access: string | null) {
  useAuthStore.setState({ user: someone, accessToken: access, isAuthenticated: true, pendingLogout: false });
}

function setCsrfCookie(value: string) {
  document.cookie = `interlaken_csrf=${value}; path=/`;
}

const posts = (url: string | RegExp) =>
  axiosMock.history.post.filter((c) => (typeof url === 'string' ? c.url?.endsWith(url) : url.test(c.url ?? '')));

beforeEach(() => {
  apiMock = new MockAdapter(api);
  axiosMock = new MockAdapter(axios);
  apiMock.onGet('/accounts/me/').reply(200, someone);
  setCsrfCookie('csrf-1');
});

afterEach(() => {
  apiMock.restore();
  axiosMock.restore();
  vi.useRealTimers();
});

describe('A1: «Salir» closes the session on the server', () => {
  it('sends no Bearer and no refresh first, even with an expired token in memory', async () => {
    signedIn('expired-access-token');
    axiosMock.onPost(LOGOUT).reply(200, {});

    await authApi.logout();

    const [call] = posts(LOGOUT);
    expect(call.headers?.Authorization).toBeUndefined();
    expect(call.headers?.['X-CSRF-Token']).toBe('csrf-1');
    expect(posts(REFRESH)).toHaveLength(0);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null, pendingLogout: false });
  });

  it('waits for a refresh in flight, then sends the CSRF cookie that refresh rotated', async () => {
    signedIn(null);
    axiosMock.onPost(REFRESH).reply(
      () => new Promise((resolve) => setTimeout(() => {
        setCsrfCookie('csrf-rotated');
        resolve([200, { access: 'fresh' }]);
      }, 20)),
    );
    axiosMock.onPost(LOGOUT).reply(200, {});

    const restoring = bootstrapSession();
    await vi.waitFor(() => expect(posts(REFRESH)).toHaveLength(1));
    await authApi.logout();
    await restoring;

    expect(posts(LOGOUT)[0].headers?.['X-CSRF-Token']).toBe('csrf-rotated');
  });

  it('a 403 because another tab rotated the CSRF cookie: once more with the current one', async () => {
    signedIn('t');
    axiosMock.onPost(LOGOUT).replyOnce(() => {
      setCsrfCookie('csrf-2');
      return [403, { detail: 'CSRF token inválido.' }];
    });
    axiosMock.onPost(LOGOUT).reply(200, {});

    await authApi.logout();

    expect(posts(LOGOUT).map((c) => c.headers?.['X-CSRF-Token'])).toEqual(['csrf-1', 'csrf-2']);
    expect(useAuthStore.getState().pendingLogout).toBe(false);
  });

  it('no signal: signs out here, then closes the server session before the next restore', async () => {
    signedIn('t');
    axiosMock.onPost(LOGOUT).networkErrorOnce();
    await authApi.logout();
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, pendingLogout: true });

    // The next page load, e.g. /login?login=ok typed on the same PC.
    axiosMock.onPost(LOGOUT).reply(200, {});
    axiosMock.onPost(REFRESH).reply(401, { detail: 'Sesión expirada.' });
    expect(await bootstrapSession()).toBe(false);

    const order = axiosMock.history.post.map((c) => (REFRESH.test(c.url ?? '') ? 'refresh' : 'logout'));
    expect(order).toEqual(['logout', 'logout', 'refresh']); // closed first, then nothing to restore
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, pendingLogout: false });
  });

  it('still no signal: the closed session is never restored from the cookie', async () => {
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false, pendingLogout: true });
    axiosMock.onPost(LOGOUT).networkError();
    axiosMock.onPost(REFRESH).reply(200, { access: 'revived' });

    expect(await bootstrapSession()).toBe(false);

    expect(posts(REFRESH)).toHaveLength(0);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, accessToken: null, pendingLogout: true });
  });

  it('Google sign-in closes the pending session first and clears the flag for the new one', async () => {
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false, pendingLogout: true });
    axiosMock.onPost(LOGOUT).reply(200, {});

    await authApi.googleLogin();

    expect(posts(LOGOUT)).toHaveLength(1);
    expect(useAuthStore.getState().pendingLogout).toBe(false);
  });

  it('a password sign-in clears the flag (setAuth)', () => {
    useAuthStore.setState({ pendingLogout: true });
    useAuthStore.getState().setAuth(someone, 'new-access');
    expect(useAuthStore.getState().pendingLogout).toBe(false);
  });
});

describe('A5: a rate-limited refresh (429) never signs the person out', () => {
  it('waits the Retry-After the server asked for, then restores the session', async () => {
    vi.useFakeTimers();
    signedIn(null);
    axiosMock.onPost(REFRESH).replyOnce(429, { detail: 'Demasiadas solicitudes.' }, { 'Retry-After': '2' });
    axiosMock.onPost(REFRESH).reply(200, { access: 'fresh' });

    const restoring = bootstrapSession();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(posts(REFRESH)).toHaveLength(1); // still waiting the 2 s
    await vi.advanceTimersByTimeAsync(500);

    expect(await restoring).toBe(true);
    expect(posts(REFRESH)).toHaveLength(2);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, accessToken: 'fresh' });
  });

  it('rate-limited past every retry: gives up quietly and keeps the saved session', async () => {
    vi.useFakeTimers();
    signedIn(null);
    axiosMock.onPost(REFRESH).reply(429, {}, { 'Retry-After': '1' });

    const restoring = bootstrapSession();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await restoring).toBe(false);
    expect(posts(REFRESH)).toHaveLength(1 + REFRESH_RETRIES);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: someone });
  });

  it('a page request whose refresh is rate-limited fails, but the person stays signed in', async () => {
    vi.useFakeTimers();
    signedIn('stale');
    apiMock.onGet('/admissions/pipeline/').reply(401);
    axiosMock.onPost(REFRESH).reply(429, {}, { 'Retry-After': '1' });

    const request = api.get('/admissions/pipeline/').catch((e) => e);
    await vi.advanceTimersByTimeAsync(30_000);

    expect((await request).response.status).toBe(401);
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, user: someone });
  });

  it('a server error on the refresh keeps the session too (not retried)', async () => {
    signedIn('stale');
    apiMock.onGet('/admissions/pipeline/').reply(401);
    axiosMock.onPost(REFRESH).reply(502);

    await expect(api.get('/admissions/pipeline/')).rejects.toMatchObject({ response: { status: 401 } });

    expect(posts(REFRESH)).toHaveLength(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it('a refused refresh (401) still signs out', async () => {
    signedIn('stale');
    apiMock.onGet('/admissions/pipeline/').reply(401);
    axiosMock.onPost(REFRESH).reply(401, { detail: 'Sesión expirada.' });

    await expect(api.get('/admissions/pipeline/')).rejects.toBeTruthy();

    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, user: null });
  });
});
