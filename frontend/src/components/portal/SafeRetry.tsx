import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react';

interface Props {
  /** Why it failed, as a heading; omitted where the page already says it. */
  title?: string;
  /** A countdown runs: a temporary no-charge failure, its data in this tab, under the cap, not cancelled. */
  auto: boolean;
  /** Seconds of the countdown (10 for the first automatic retry, 30 for the second). */
  delaySeconds: number;
  /** Both automatic retries were used (or the server said so): manual only, plus the desk. */
  limitReached?: boolean;
  /** The server's own words when it refused the automatic retry. */
  limitMessage?: string;
  /** «Cancelar» was pressed earlier (this tab). */
  cancelled?: boolean;
  /** The automatic retry is being started. */
  busy?: boolean;
  /** Start the automatic retry: the countdown ended, or «Reintentar ahora». */
  onRetryNow: () => void;
  /** Stop the countdown for good. */
  onCancel: () => void;
  /** Manual «Intentar de nuevo»: the prefilled dialog, never paying by itself. */
  manualHref?: string;
  onManual?: () => void;
}

/**
 * «Reintento seguro» (2026-12-07): after a failure where nothing was charged
 * and the cause is temporary, a visible countdown opens Banorte's window again
 * for a NEW payment with the same children, amounts and cardholder; the
 * family still types the card and approves it. «Cancelar» stops it for good.
 * The countdown pauses while the app is in the background, is announced once
 * (politely) and has no animation under reduced motion.
 */
export function SafeRetry({
  title, auto, delaySeconds, limitReached, limitMessage, cancelled: cancelledBefore, busy,
  onRetryNow, onCancel, manualHref, onManual,
}: Props) {
  const [remaining, setRemaining] = useState(delaySeconds);
  const [cancelled, setCancelled] = useState(!!cancelledBefore);
  const fired = useRef(false);
  const counting = auto && !cancelled && !limitReached;

  useEffect(() => {
    if (!counting) return undefined;
    const id = window.setInterval(() => {
      // Never opens Banorte's window while the family is in another app.
      if (document.visibilityState !== 'visible') return;
      setRemaining((r) => Math.max(0, r - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [counting]);

  useEffect(() => {
    if (!counting || remaining > 0 || fired.current) return;
    fired.current = true;
    onRetryNow();
  }, [counting, remaining, onRetryNow]);

  const retryNow = () => {
    if (fired.current) return;
    fired.current = true;
    onRetryNow();
  };
  const cancel = () => {
    setCancelled(true);
    onCancel();
  };

  const manual = manualHref ? (
    <Link to={manualHref} className="btn-secondary min-h-[44px] w-full text-sm sm:w-auto">
      <RotateCcw className="h-4 w-4" aria-hidden="true" /> Intentar de nuevo
    </Link>
  ) : onManual ? (
    <button type="button" onClick={onManual} className="btn-secondary min-h-[44px] w-full text-sm sm:w-auto">
      <RotateCcw className="h-4 w-4" aria-hidden="true" /> Intentar de nuevo
    </button>
  ) : null;

  return (
    <section
      aria-label="Reintento seguro"
      className="rounded-md border border-amber/40 bg-amber/[0.07] p-4 text-left text-sm text-ink"
    >
      {title && <p className="font-semibold">{title}</p>}
      <p className={`flex items-center gap-1.5 font-medium text-green-dark ${title ? 'mt-1' : ''}`}>
        <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" /> No se hizo ningún cargo.
      </p>

      {counting ? (
        <>
          {/* Announced once, politely; the seconds below are read when reached, not every tick. */}
          <p className="sr-only" aria-live="polite">
            {busy
              ? 'Abriendo de nuevo la ventana de pago.'
              : `Abriremos de nuevo la ventana de pago en ${delaySeconds} segundos. Puede reintentar ahora o cancelar.`}
          </p>
          <p className="mt-2 leading-relaxed">
            {busy ? 'Abriendo de nuevo la ventana de pago…' : `Abriremos de nuevo la ventana de pago en ${remaining} s.`}
          </p>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-amber/20" aria-hidden="true">
            <div
              className="h-full rounded-full bg-amber transition-[width] duration-1000 ease-linear motion-reduce:transition-none"
              style={{ width: `${((delaySeconds - remaining) / delaySeconds) * 100}%` }}
            />
          </div>
          <p className="mt-2 text-xs leading-relaxed text-muted">
            Es un pago nuevo por el mismo monto: escriba su tarjeta en la ventana de Banorte. No se cobra nada
            hasta que usted lo confirme.
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={retryNow} disabled={busy}
              className="btn-primary min-h-[44px] w-full text-sm sm:w-auto">
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Reintentar ahora
            </button>
            <button type="button" onClick={cancel} disabled={busy}
              className="btn-outline min-h-[44px] w-full text-sm sm:w-auto">
              Cancelar
            </button>
          </div>
        </>
      ) : (
        <>
          {limitReached ? (
            <p className="mt-2 leading-relaxed">
              {limitMessage || 'Ya intentamos de nuevo dos veces por usted.'}{' '}
              Puede intentarlo usted mismo o recargar en efectivo en la caja de cafetería.
            </p>
          ) : cancelled ? (
            <p className="mt-2 leading-relaxed">Reintento automático cancelado. Puede intentarlo usted mismo cuando quiera.</p>
          ) : null}
          {manual && <div className="mt-3">{manual}</div>}
        </>
      )}
    </section>
  );
}

export default SafeRetry;
