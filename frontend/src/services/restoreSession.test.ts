import { describe, it, expect, afterEach } from 'vitest';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { api, restoreSession, sessionRestoreSettled } from './api';
import { useAuthStore, type User } from '@/store/authStore';

/**
 * A4 (live check 2026-12-02): one restore per page load, shared by App (which
 * starts it at once) and ProtectedRoute (which waits for it). Its own file:
 * the restore is remembered for the life of the module, like a page load.
 */
describe('restoreSession', () => {
  const mocks: MockAdapter[] = [];
  afterEach(() => mocks.forEach((m) => m.restore()));

  it('runs once for every caller and reports when it has settled', async () => {
    const someone = { id: 1, role: 'admin' } as User;
    useAuthStore.setState({ user: someone, accessToken: null, isAuthenticated: true, pendingLogout: false });
    const axiosMock = new MockAdapter(axios);
    const apiMock = new MockAdapter(api);
    mocks.push(axiosMock, apiMock);
    axiosMock.onPost(/\/accounts\/token\/refresh\/$/).reply(200, { access: 'fresh' });
    apiMock.onGet('/accounts/me/').reply(200, someone);

    expect(sessionRestoreSettled()).toBe(false);
    const first = restoreSession();
    const second = restoreSession();

    expect(second).toBe(first);
    expect(await first).toBe(true);
    expect(sessionRestoreSettled()).toBe(true);
    expect(axiosMock.history.post).toHaveLength(1);
    expect(useAuthStore.getState().accessToken).toBe('fresh');
  });
});
