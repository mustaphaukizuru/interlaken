import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { useAuthStore, type User } from '@/store/authStore';

/**
 * A4 (live check 2026-12-02): on a full page load the console waited for
 * nothing, so every data request went out without a token, got a 401, waited
 * for the refresh and was sent again. Now ProtectedRoute holds the console
 * until the one page-load restore has settled.
 */
const restore = vi.hoisted(() => ({
  settled: false,
  finish: (() => undefined) as (ok: boolean) => void,
}));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  restoreSession: vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        restore.finish = (ok) => {
          restore.settled = true;
          resolve(ok);
        };
      }),
  ),
  sessionRestoreSettled: vi.fn(() => restore.settled),
}));

import { restoreSession } from '@/services/api';
import { ProtectedRoute } from './ProtectedRoute';

const admin = { id: 1, email: 'a@test.mx', role: 'admin', full_name: 'Ada' } as User;
let consoleMounts = 0;

/** Stands in for a console page: its first effect is where it would fetch. */
function ConsolePage() {
  useEffect(() => {
    consoleMounts += 1;
  }, []);
  return <div>ADMIN CONTENT</div>;
}

function renderAdmin() {
  return render(
    <MemoryRouter initialEntries={['/admin/admisiones']}>
      <Routes>
        <Route path="/login" element={<div>LOGIN PAGE</div>} />
        <Route
          path="/admin/admisiones"
          element={
            <ProtectedRoute roles={['admin']}>
              <ConsolePage />
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProtectedRoute waits for the session restore', () => {
  beforeEach(() => {
    restore.settled = false;
    consoleMounts = 0;
    // A reload: the remembered sign-in is back, the access token is not.
    useAuthStore.setState({ user: admin, accessToken: null, isAuthenticated: true, pendingLogout: false });
  });

  it('shows a loader and mounts no page until the token is back', async () => {
    renderAdmin();

    expect(screen.getByRole('status')).toHaveTextContent('Abriendo su sesión…');
    expect(consoleMounts).toBe(0);
    expect(restoreSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      useAuthStore.setState({ accessToken: 'fresh' });
      restore.finish(true);
    });

    expect(screen.getByText('ADMIN CONTENT')).toBeInTheDocument();
    expect(consoleMounts).toBe(1);
  });

  it('goes to the sign-in page when the restore ends the session', async () => {
    renderAdmin();
    await act(async () => {
      useAuthStore.getState().logout();
      restore.finish(false);
    });
    expect(screen.getByText('LOGIN PAGE')).toBeInTheDocument();
    expect(consoleMounts).toBe(0);
  });

  it('opens with the saved session when the server could not be reached (offline card)', async () => {
    renderAdmin();
    await act(async () => restore.finish(false));
    expect(screen.getByText('ADMIN CONTENT')).toBeInTheDocument();
  });

  it('does not wait when the access token is already in memory', () => {
    useAuthStore.setState({ accessToken: 'in-memory' });
    renderAdmin();
    expect(screen.getByText('ADMIN CONTENT')).toBeInTheDocument();
    expect(restoreSession).not.toHaveBeenCalled();
  });
});
