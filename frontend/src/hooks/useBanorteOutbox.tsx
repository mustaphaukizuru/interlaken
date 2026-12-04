import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAuthStore } from '@/store/authStore';
import {
  flushBanorteOutbox, openCheckoutsSnapshot, parseOpenCheckouts, pruneOpenCheckouts, subscribeBanorteOutbox,
  type OpenCheckout,
} from '@/lib/banorteOutbox';

export const RETURN_PATH = '/portal/cafeteria/recarga/retorno';

/** Banorte windows opened in this browser for this account and not settled, newest first. */
export function useOpenCheckouts(): OpenCheckout[] {
  const raw = useSyncExternalStore(subscribeBanorteOutbox, openCheckoutsSnapshot, () => '');
  const userId = useAuthStore((s) => s.user?.id ?? null);
  return useMemo(() => parseOpenCheckouts(raw, userId), [raw, userId]);
}

/**
 * Send the Banorte results this browser still holds (lib/banorteOutbox): on
 * every portal page load, after a sign-in, when the connection comes back and
 * when the app returns to the foreground (an app switch on the iPad/iPhone).
 * An approval left from an earlier visit (a reload, a session that ended while
 * the family was in Banorte's window) is announced with a link to its outcome.
 */
export function useBanorteOutboxFlush() {
  // `useNavigate` changes with every pathname: kept in a ref so the flush runs
  // on load and sign-in, not on each portal navigation.
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  useEffect(() => { navigateRef.current = navigate; }, [navigate]);
  const signedIn = useAuthStore((s) => s.isAuthenticated);
  useEffect(() => {
    if (!signedIn) return undefined;
    let active = true;
    const run = () => {
      void flushBanorteOutbox().then((delivered) => {
        if (!active) return;
        for (const { entry, leftover } of delivered) {
          // The return page shows the outcome itself.
          if (!leftover || entry.event !== 'success' || window.location.pathname === RETURN_PATH) continue;
          const id = entry.paymentId;
          toast((t) => (
            <span className="flex flex-wrap items-center gap-2 text-sm">
              <span>Recibimos la respuesta del banco de su pago con folio {id}.</span>
              <button
                type="button"
                className="min-h-[44px] font-semibold text-purple underline-offset-2 hover:underline"
                onClick={() => { toast.dismiss(t.id); navigateRef.current(`${RETURN_PATH}?payment_id=${id}`); }}
              >
                Ver resultado
              </button>
            </span>
          ), { id: `banorte-delivered-${id}`, duration: 15_000 });
        }
      });
    };
    pruneOpenCheckouts();
    run();
    const onVisible = () => { if (document.visibilityState === 'visible') run(); };
    window.addEventListener('online', run);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      window.removeEventListener('online', run);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [signedIn]);
}
