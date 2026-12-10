import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { fmtInt } from '@/lib/chartTheme';
import { usePaymentAttempts } from '@/hooks/queries/payments';

/**
 * Card payments in one glance, on «Inicio»: what share of the attempts ended
 * approved, and the three figures that explain the rest. The charts are on the
 * Pagos page (PaymentAttemptsSection); this card links there.
 *
 * One ratio against its whole is a meter, not a chart: the fill in the accent,
 * the track in the lighter step of the same colour.
 */
const DAYS = 30;
const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

export function PaymentAttemptsSummary() {
  const { data, isLoading, isError } = usePaymentAttempts(DAYS);
  // The rest of «Inicio» does not depend on this card: an error leaves it out.
  if (isError) return null;
  const approved = data ? share(data.approved, data.attempts) : 0;
  return (
    <section aria-labelledby="pagos-tarjeta-resumen" className="card mb-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id="pagos-tarjeta-resumen" className="font-head text-[15px] font-bold text-ink">Pagos con tarjeta · últimos {DAYS} días</h2>
        <Link to="/admin/pagos#intentos" className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm text-sm font-semibold text-purple hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40">
          Ver cómo terminan los intentos <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </div>
      {isLoading || !data ? (
        <div className="skeleton h-[72px] rounded-md" aria-busy="true" aria-label="Cargando los pagos con tarjeta" />
      ) : data.attempts === 0 ? (
        <p className="text-sm text-muted">Sin intentos de pago con tarjeta en los últimos {DAYS} días.</p>
      ) : (
        <div className="grid items-end gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)]">
          <div>
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-xs font-semibold uppercase tracking-wide text-subtle">Intentos aprobados</span>
              <span className="font-head text-2xl font-bold text-ink">{approved}%</span>
            </div>
            <div
              role="meter"
              aria-label="Intentos de pago aprobados"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={approved}
              aria-valuetext={`${approved}%: ${fmtInt(data.approved)} de ${fmtInt(data.attempts)} intentos`}
              className="mt-2 h-2 overflow-hidden rounded-full bg-purple-light"
            >
              <div className="h-full rounded-full bg-purple-mid" style={{ width: `${approved}%` }} />
            </div>
            <p className="mt-1.5 text-xs text-muted">{fmtInt(data.approved)} de {fmtInt(data.attempts)} intentos</p>
          </div>
          <dl className="grid grid-cols-3 gap-x-4">
            <div className="min-w-0">
              <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Familias que pagaron</dt>
              <dd className="mt-1 font-head text-xl font-bold text-ink">{fmtInt(data.families_paid)} de {fmtInt(data.families)}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">La familia no terminó</dt>
              <dd className="mt-1 font-head text-xl font-bold text-ink">{fmtInt(data.walked_away)}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">Rechazados por el banco</dt>
              <dd className="mt-1 font-head text-xl font-bold text-ink">{fmtInt(data.refused)}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}

export default PaymentAttemptsSummary;
