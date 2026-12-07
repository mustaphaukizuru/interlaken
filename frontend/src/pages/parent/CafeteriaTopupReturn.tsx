import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { formatMXN } from '@/lib/format';
import { CheckCircle2, XCircle, Clock, Coffee, Download, RefreshCw, RotateCcw, SearchX } from 'lucide-react';
import toast from 'react-hot-toast';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import Logo from '@/components/ui/Logo';
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon';
import { downloadBlob, paymentsApi } from '@/services/api';
import { useAuthStore } from '@/store/authStore';
import { useMyCafeteriaPath } from '@/lib/cafeteriaScope';
import {
  familyReasonInline, PAYMENT_FAILURE, quickRetryAllowed, REASON_RETRY_HINT, RETRY_HINT_COPY, retryHintFor,
} from '@/lib/status/payment';
import { apiErrorStatus } from '@/lib/apiErrors';
import { flushBanorteOutbox, forgetOpenCheckout } from '@/lib/banorteOutbox';
import { SafeRetry } from '@/components/portal/SafeRetry';
import {
  attemptFor, AUTO_RETRY_MAX, AUTO_RETRY_REASONS, autoRetryDelay, canAutoRetry, cancelAutoRetry,
} from '@/lib/safeRetry';
import { retryChildrenFromPayment, retrySearch, UNCONFIRMED, type RetryChild } from '@/lib/topupRetry';
import { applyNotice, applyPhrase, applyPhraseShort, DEFAULT_WHATSAPP, formatWhatsapp, whatsappHref } from '@/lib/topupApply';
import type { Payment, PaymentChild } from '@/types';

/** `notfound`: the API does not know this payment for this account (404). */
type Outcome = 'loading' | 'success' | 'failed' | 'refunded' | 'pending' | 'notfound';

/**
 * The pause after each look at the payment, slower as it goes: 2 s × 5,
 * 5 s × 6, 10 s × 6, 15 s × 4 (22 looks, about 2 min 40 s). Banorte's answer
 * reaches the server through this browser and may be retried for minutes when
 * the connection fails (lib/banorteOutbox), so «Aún sin confirmación del
 * banco» only comes after that.
 */
const POLL_SCHEDULE_MS: readonly number[] = [
  ...Array<number>(5).fill(2_000),
  ...Array<number>(6).fill(5_000),
  ...Array<number>(6).fill(10_000),
  ...Array<number>(4).fill(15_000),
];
/** The stored Banorte answer is sent before the first look, never holding the page longer than this. */
const FLUSH_WAIT_MS = 5_000;

/** `promise`, or nothing after `ms`; the timer is cleared either way. */
function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.finally(() => { clearTimeout(timer); resolve(); });
  });
}

type Paid = Pick<Payment, 'id' | 'amount' | 'student_name' | 'bank_reference' | 'auth_code' | 'gateway_tx_id' | 'topup' | 'children'>;

/** One child's state after a card payment for several children (D3). */
function childState(c: PaymentChild): { label: string; tone: string } {
  if (c.status === 'completed') {
    return c.applied_via === 'auto_pos'
      ? { label: 'Ya está en la cafetería', tone: 'text-green-dark' }
      : { label: 'Aplicada', tone: 'text-green-dark' };
  }
  if (c.status === 'paid') {
    // «En unos minutos» only when the app writes it into Loyverse by itself.
    // Otherwise (held for «Verificar» when the charge is over the unverified
    // maximum, the automatic load off, or it failed) the school loads it.
    if (c.loyverse_auto) return { label: 'Se carga en unos minutos', tone: 'text-amber' };
    return c.apply_due_at && c.loyverse_push_state !== 'failed'
      ? { label: `Se aplica ${applyPhraseShort(c.apply_due_at)}`, tone: 'text-amber' }
      : { label: 'El colegio la carga en la cafetería', tone: 'text-amber' };
  }
  if (c.status === 'refunded') return { label: 'Devuelta', tone: 'text-coral' };
  return { label: 'Pendiente', tone: 'text-muted' };
}

export default function CafeteriaTopupReturn() {
  const [params] = useSearchParams();
  const paymentId = params.get('payment_id');
  // Without a payment_id there is nothing to poll — that outcome is derived
  // at render (the old code set it from the effect), state only tracks polling.
  const [polledOutcome, setPolledOutcome] = useState<Outcome>('loading');
  // Details of the confirmed payment for the receipt line (BACKLOG P1-D7).
  const [paid, setPaid] = useState<Paid | null>(null);
  // Why it failed (cancelled, expired, declined...): the copy must match the real cause.
  const [failureReason, setFailureReason] = useState('');
  // The server's advice for the next attempt (`retry_hint`), when it gives one.
  const [retryHint, setRetryHint] = useState('');
  // Who and how much, so «Intentar de nuevo» opens the same top-up.
  const [retryChildren, setRetryChildren] = useState<RetryChild[]>([]);
  // «Consultar de nuevo» is asking.
  const [checking, setChecking] = useState(false);
  // «Cancelar» on the «Reintento seguro» countdown re-reads this tab's attempt.
  const [retryVersion, setRetryVersion] = useState(0);
  const navigate = useNavigate();
  const outcome: Outcome = paymentId ? polledOutcome : 'failed';

  // The school's WhatsApp and load time for the "por aplicar" message.
  const userId = useAuthStore((s) => s.user?.id ?? null);
  // A console user who topped up their own staff wallet goes back to «Mi
  // cafetería», inside the console when they have one (owner, 2026-11-25).
  const ownWallet = useAuthStore((s) => !!s.user?.cafeteria_account && (s.user.role === 'admin' || s.user.role === 'staff'));
  const myCafeteria = useMyCafeteriaPath();
  const { data: availability } = useQuery({
    queryKey: ['payments-availability', userId],
    queryFn: () => paymentsApi.getAvailability().then((r) => r.data),
    staleTime: 60_000,
  });
  const policy = availability?.topup_policy;
  const whatsapp = policy?.whatsapp ?? DEFAULT_WHATSAPP;

  // Paid but waiting for the school's POS load (scheduled apply): the balance
  // does not change yet, and the page must say so plainly.
  const children = paid?.children ?? [];
  const awaitingApply = outcome === 'success'
    && (paid?.topup?.status === 'paid' || children.some((c) => c.status === 'paid'));

  /** Show what the server says about the payment; true once it is final. */
  const applyPayment = useCallback((data: Payment): boolean => {
    setRetryChildren(retryChildrenFromPayment(data));
    setRetryHint(data.retry_hint ?? '');
    const settled = () => { if (paymentId) forgetOpenCheckout(Number(paymentId)); };
    if (data.status === 'success') {
      setPaid({
        id: data.id, amount: data.amount, student_name: data.student_name, gateway_tx_id: data.gateway_tx_id,
        bank_reference: data.bank_reference, auth_code: data.auth_code, topup: data.topup,
        children: data.children ?? [],
      });
      setPolledOutcome('success');
      settled();
      if (data.children?.length) {
        toast.success(data.children.every((c) => c.status === 'completed')
          ? 'Pago confirmado. El saldo de cada alumno ya está en la cafetería.'
          : 'Pago confirmado. Revise abajo el estado de cada alumno.');
        return true;
      }
      toast.success(data.topup?.status === 'paid'
        ? 'Pago recibido. El colegio aplicará el saldo en la próxima carga.'
        : data.topup?.applied_via === 'auto_pos'
          ? 'Pago confirmado. El saldo ya está en la cafetería.'
          : 'Pago confirmado. El colegio cargará el saldo en la caja de cafetería.');
      return true;
    }
    if (data.status === 'refunded') {
      setPolledOutcome('refunded');
      settled();
      return true;
    }
    if (data.status === 'failed') {
      setFailureReason(data.failure_reason ?? '');
      setPolledOutcome('failed');
      settled();
      return true;
    }
    return false;
  }, [paymentId]);

  useEffect(() => {
    if (!paymentId) return;

    let active = true;
    let looks = 0;
    let timer: ReturnType<typeof setTimeout>;

    const poll = async () => {
      try {
        const { data } = await paymentsApi.getPaymentStatus(Number(paymentId)) as { data: Payment };
        if (!active) return;
        if (applyPayment(data)) return;
      } catch (err) {
        if (!active) return;
        // An unknown or another account's payment never turns up: say so at
        // once instead of «se está procesando» (QA 2026-11-24).
        if (apiErrorStatus(err) === 404) {
          setPolledOutcome('notfound');
          // Not this account's payment: no «sin confirmar» notice for it either.
          forgetOpenCheckout(Number(paymentId));
          return;
        }
      }
      if (looks >= POLL_SCHEDULE_MS.length) {
        if (active) setPolledOutcome('pending');
        return;
      }
      timer = setTimeout(poll, POLL_SCHEDULE_MS[looks]);
      looks += 1;
    };

    // Banorte's answer may still be in this browser (the payment page could
    // not send it): send it first, so the first look can already be final.
    void within(flushBanorteOutbox(), FLUSH_WAIT_MS).then(() => {
      if (active) void poll();
    });
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [paymentId, applyPayment]);

  // «Consultar de nuevo» after the page stopped asking: one more look (the
  // stored answer sent first), the outcome if it is final, else say so.
  const checkAgain = async () => {
    if (!paymentId || checking) return;
    setChecking(true);
    try {
      await within(flushBanorteOutbox(), FLUSH_WAIT_MS);
      const { data } = await paymentsApi.getPaymentStatus(Number(paymentId)) as { data: Payment };
      if (!applyPayment(data)) {
        toast('Todavía sin confirmación del banco. Vuelva a consultar en unos minutos.', { id: 'sin-confirmacion' });
      }
    } catch (err) {
      if (apiErrorStatus(err) === 404) {
        setPolledOutcome('notfound');
        forgetOpenCheckout(Number(paymentId));
      } else toast.error('No se pudo consultar el pago. Revise su conexión e intente de nuevo.');
    } finally {
      setChecking(false);
    }
  };

  // «Intentar de nuevo» opens the same top-up, saying why the last one did not go through.
  const cafeteriaHome = ownWallet ? myCafeteria : '/portal/cafeteria';
  // The server's advice for the next attempt (ignored when absent or unknown).
  const knownHint = retryHint && RETRY_HINT_COPY[retryHint] ? retryHint : '';
  // Banorte never answered (expired, superseded, no answer from the bank): the
  // card may have been charged, so no one-tap «Intentar de nuevo», only the advice.
  const failedHint = outcome === 'failed' ? retryHintFor(failureReason, knownHint) : '';
  const failedRetryable = outcome === 'failed' && quickRetryAllowed(failureReason, knownHint);
  const offerRetry = outcome === 'pending' || failedRetryable;
  const retryTo = `${cafeteriaHome}${retrySearch(retryChildren, {
    reason: outcome === 'pending' ? UNCONFIRMED : failureReason,
    hint: knownHint,
    // A failed payment where nothing was charged: the new one is linked to it (`retry_of`).
    retryOf: failedRetryable && paymentId ? Number(paymentId) : undefined,
  })}`;
  // «Reintento seguro»: Banorte could not operate for a moment and nothing was
  // charged. With this tab's attempt data, a countdown opens a new window
  // (CafeteriaPage ?reintento=); without it, the manual prefilled dialog.
  const safeRetry = outcome === 'failed' && AUTO_RETRY_REASONS.has(failureReason);
  const attempt = safeRetry && paymentId ? attemptFor(Number(paymentId)) : null;
  // Said when it adds to the reason's own help: «no pague de nuevo todavía»,
  // or a hint the server chose for this payment (one payment for siblings).
  const hintCopy = failedHint === 'check_statement'
    ? RETRY_HINT_COPY.check_statement
    : outcome === 'failed' && knownHint && knownHint !== REASON_RETRY_HINT[failureReason]
      ? RETRY_HINT_COPY[knownHint] : null;

  const downloadReceipt = async () => {
    if (!paid) return;
    try {
      const { data } = await paymentsApi.getReceipt(paid.id);
      downloadBlob(data as Blob, `comprobante_${paid.id}.pdf`);
    } catch {
      toast.error('No se pudo descargar el comprobante. Intente de nuevo.');
    }
  };

  const content = {
    loading: {
      icon: <LoadingSpinner size="lg" />,
      accent: 'bg-cream',
      ring: 'ring-line',
      title: 'Confirmando su pago…',
      text: 'Estamos verificando el estado de su recarga. Esto tomará unos segundos.',
    },
    success: children.length ? {
      icon: <CheckCircle2 className="h-10 w-10 text-green-dark" />,
      accent: 'bg-green/10',
      ring: 'ring-green/25',
      title: 'Pago confirmado',
      text: children.every((c) => c.status === 'completed')
        ? 'Su pago quedó registrado y el saldo de cada alumno ya está cargado en la cafetería.'
        : 'Su pago quedó registrado. Cada recarga se carga en la cafetería por separado; abajo ve el estado de cada alumno.',
    } : awaitingApply ? {
      icon: <CheckCircle2 className="h-10 w-10 text-green-dark" />,
      accent: 'bg-green/10',
      ring: 'ring-green/25',
      title: 'Pago recibido',
      text: applyNotice(policy),
    } : {
      icon: <CheckCircle2 className="h-10 w-10 text-green-dark" />,
      accent: 'bg-green/10',
      ring: 'ring-green/25',
      title: 'Pago confirmado',
      text: paid?.topup?.applied_via === 'auto_pos'
        ? 'Su pago quedó registrado y el saldo ya está cargado en la cafetería: su hijo(a) ya puede usarlo.'
        : 'Su pago quedó registrado y el saldo ya aparece en el portal. El colegio cargará el monto en la caja de cafetería para que su hijo(a) pueda usarlo al comprar; esto puede tomar un momento.',
    },
    failed: {
      icon: <XCircle className="h-10 w-10 text-coral" />,
      accent: 'bg-coral-50',
      ring: 'ring-coral/30',
      title: PAYMENT_FAILURE[failureReason]?.family
        ? `La recarga no se completó: ${familyReasonInline(PAYMENT_FAILURE[failureReason].family)}`
        : 'La recarga no se completó',
      text: PAYMENT_FAILURE[failureReason]?.help
        ?? 'Puede intentarlo nuevamente desde la página de cafetería. Si ve un cargo en su estado de cuenta, avise al colegio.',
    },
    refunded: {
      icon: <XCircle className="h-10 w-10 text-coral" />,
      accent: 'bg-coral-50',
      ring: 'ring-coral/30',
      title: 'Pago devuelto',
      text: 'El colegio devolvió este pago: el cargo se reembolsó a su tarjeta y el saldo de cafetería se ajustó.',
    },
    // Polling stopped with no answer from the bank (an abandoned checkout, or
    // a confirmation still on its way): what to do, not «processing» forever.
    pending: {
      icon: <Clock className="h-10 w-10 text-amber" />,
      accent: 'bg-amber/10',
      ring: 'ring-amber/30',
      title: 'Aún sin confirmación del banco',
      text: 'Si completó el pago, aparecerá en Cafetería y en su historial de pagos en unos minutos. '
        + 'Si cerró la ventana de Banorte sin terminar, la recarga no se hizo: puede intentarlo de nuevo desde Cafetería. '
        + `Si ve un cargo y la recarga no aparece, contacte al colegio con el folio ${paymentId ?? ''}.`,
    },
    notfound: {
      icon: <SearchX className="h-10 w-10 text-subtle" />,
      accent: 'bg-cream',
      ring: 'ring-line',
      title: 'No encontramos este pago',
      text: 'Este enlace no corresponde a un pago de su cuenta. Consulte sus recargas en Cafetería o en su historial de pagos.',
    },
  }[outcome];

  return (
    <div className="min-h-[70vh] bg-cream-2 px-4 py-10 sm:px-6">
      <div className="mx-auto w-full max-w-md">
        <div className="mb-6 flex justify-center">
          <Logo variant="horizontal" size={36} theme="light" />
        </div>
        {outcome === 'success' && (
          <div className="mb-4 h-1.5 overflow-hidden rounded-full bg-green/20" aria-hidden="true">
            <div className="h-full w-full rounded-full bg-green" />
          </div>
        )}
        <div
          role="status"
          aria-live="polite"
          className={`rounded-md bg-white p-8 text-center shadow-card ring-1 ${content.ring}`}
        >
          <div className={`mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-md ${content.accent}`}>
            {content.icon}
          </div>
          {outcome === 'success' && (
            <p className="mb-2 text-[11px] font-bold uppercase tracking-[1.5px] text-green-dark">
              Colegio Interlaken
            </p>
          )}
          <h1 className="font-head text-fluid-xl font-bold text-ink">{content.title}</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">{content.text}</p>
          {hintCopy && <p className="mt-2 text-sm font-medium leading-relaxed text-ink">{hintCopy}</p>}
          {outcome === 'success' && paid && (
            <dl className="mt-5 divide-y divide-line rounded-md border border-line text-left text-sm">
              {children.length > 0 && children.map((c) => {
                const state = childState(c);
                return (
                  <div key={c.id} className="flex justify-between gap-3 px-4 py-2.5">
                    <dt className="min-w-0">
                      <span className="block font-medium text-ink">{c.student_name}</span>
                      <span className={`block text-xs ${state.tone}`}>{state.label}</span>
                    </dt>
                    <dd className="font-semibold text-ink">{formatMXN(c.amount)}</dd>
                  </div>
                );
              })}
              {!children.length && paid.student_name && <div className="flex justify-between gap-3 px-4 py-2.5"><dt className="text-muted">Alumno</dt><dd className="font-medium text-ink">{paid.student_name}</dd></div>}
              {paid.amount && <div className="flex justify-between gap-3 px-4 py-2.5"><dt className="text-muted">{children.length ? 'Total pagado' : 'Recarga'}</dt><dd className="font-bold text-ink">{formatMXN(paid.amount)}</dd></div>}
              {awaitingApply && !children.length && (
                <div className="flex justify-between gap-3 bg-amber/[0.06] px-4 py-2.5">
                  <dt className="whitespace-nowrap text-muted">Se aplica</dt>
                  <dd className="text-right font-semibold text-ink">{applyPhrase(paid.topup?.apply_due_at)}</dd>
                </div>
              )}
              <div className="flex justify-between gap-3 px-4 py-2.5"><dt className="text-muted">Folio</dt><dd className="font-mono text-xs text-ink">{paid.id}</dd></div>
              {paid.bank_reference && <div className="flex justify-between gap-3 px-4 py-2.5"><dt className="text-muted">Referencia bancaria</dt><dd className="font-mono text-xs text-ink">{paid.bank_reference}</dd></div>}
              {paid.auth_code && <div className="flex justify-between gap-3 px-4 py-2.5"><dt className="text-muted">Autorización</dt><dd className="font-mono text-xs text-ink">{paid.auth_code}</dd></div>}
              {paid.gateway_tx_id && <div className="flex justify-between gap-3 px-4 py-2.5"><dt className="text-muted">Número de control</dt><dd className="font-mono text-xs text-ink">{paid.gateway_tx_id}</dd></div>}
            </dl>
          )}
          <div className="mt-7 grid gap-2">
            {outcome === 'success' && paid && (
              <button
                type="button"
                onClick={() => void downloadReceipt()}
                className="btn-outline min-h-[44px] w-full text-sm focus-visible:ring-2 focus-visible:ring-purple/40"
              >
                <Download className="h-4 w-4" aria-hidden="true" /> Descargar comprobante (PDF)
              </button>
            )}
            {awaitingApply && whatsapp && (
              <a
                href={whatsappHref(whatsapp, { folio: paid?.id, amount: paid?.amount })}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-md border border-green-600/40 bg-green-50 px-4 text-sm font-semibold text-green-700 transition hover:bg-green-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-600/40"
              >
                <WhatsAppIcon className="h-4 w-4" /> La necesito hoy: WhatsApp {formatWhatsapp(whatsapp)}
              </a>
            )}
            {outcome === 'pending' && (
              <button
                type="button"
                onClick={() => void checkAgain()}
                disabled={checking}
                aria-busy={checking || undefined}
                className="btn-primary min-h-[44px] w-full focus-visible:ring-2 focus-visible:ring-purple/40"
              >
                <RefreshCw className={`h-4 w-4 ${checking ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
                {checking ? 'Consultando…' : 'Consultar de nuevo'}
              </button>
            )}
            {safeRetry ? (
              <SafeRetry
                key={`${paymentId}-${retryVersion}`}
                auto={canAutoRetry(failureReason, attempt)}
                delaySeconds={autoRetryDelay(attempt?.autoCount ?? 0)}
                limitReached={(attempt?.autoCount ?? 0) >= AUTO_RETRY_MAX}
                cancelled={attempt?.cancelled}
                onRetryNow={() => navigate(`${cafeteriaHome}?reintento=${paymentId}`)}
                onCancel={() => { cancelAutoRetry(Number(paymentId)); setRetryVersion((v) => v + 1); }}
                manualHref={retryTo}
              />
            ) : offerRetry ? (
              // The same child and amount (or children and amounts) in the
              // top-up dialog; the family presses «Ir a pagar» again.
              <Link
                to={retryTo}
                className={`${outcome === 'failed' ? 'btn-primary' : 'btn-secondary'} min-h-[44px] w-full focus-visible:ring-2 focus-visible:ring-purple/40`}
              >
                <RotateCcw className="h-4 w-4" aria-hidden="true" /> Intentar de nuevo
              </Link>
            ) : (
              <Link
                to={cafeteriaHome}
                className={`${outcome === 'success' ? 'btn-primary' : 'btn-secondary'} min-h-[44px] w-full focus-visible:ring-2 focus-visible:ring-purple/40`}
              >
                <Coffee className="h-4 w-4" /> Ver saldo de cafetería
              </Link>
            )}
            {outcome !== 'loading' && outcome !== 'success' && (
              <Link to="/portal/pagos" className="btn-outline min-h-[44px] w-full text-sm">
                Ver historial de pagos
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
