import { useEffect, useState } from 'react';
import { restoreSession, sessionRestoreSettled } from '@/services/api';
import { useAuthStore } from '@/store/authStore';

/**
 * False while a remembered sign-in waits for its access token after a full
 * page load (live check 2026-12-02, A4). ProtectedRoute renders the console
 * only once this is true, so its first data requests carry the token instead
 * of each getting a 401, waiting for the refresh and trying again.
 *
 * The wait ends with the restore, whatever its outcome: signed out (the route
 * then goes to /login), or no signal, a 429 or a server error (the saved
 * session stays, so the card still opens offline and the next request
 * refreshes as usual).
 */
export function useSessionReady(): boolean {
  const waiting = useAuthStore((s) => s.isAuthenticated && !!s.user && !s.accessToken);
  const [settled, setSettled] = useState(sessionRestoreSettled);

  useEffect(() => {
    if (!waiting || settled) return undefined;
    let alive = true;
    void restoreSession().finally(() => {
      if (alive) setSettled(true);
    });
    return () => {
      alive = false;
    };
  }, [waiting, settled]);

  return !waiting || settled;
}
