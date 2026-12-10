import { Suspense, useId } from 'react';
import { CreditCard } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { fmtDay, fmtInt } from '@/lib/chartTheme';
import { lazyWithRetry } from '@/lib/chunkRetry';
import type { AttemptGroup, PaymentAttemptsReport } from '@/types/paymentAttempts';

const Trend = lazyWithRetry(() => import('./PaymentAttemptsTrend'));

/**
 * «Cómo terminan los intentos de pago con tarjeta» (owner, 2026-12-10).
 *
 * A payment refused by the bank is rare here; most attempts that end without
 * a charge are a family leaving Banorte's window. The ledger lists attempts
 * one by one and could not show that. This section does, with numbers the
 * server already grouped (apps/payments/attempts.py):
 *
 *  - four figures to read first;
 *  - how the attempts ended: one bar per ending, largest first, one colour
 *    (the endings are compared with each other; a pie would hide the close ones);
 *  - how many tries each family needed, in its own order (first, second…);
 *  - attempts and approvals week by week;
 *  - every number again in a table, for whoever prefers it or cannot use a chart.
 */

export const ATTEMPT_PERIODS = [30, 45, 90] as const;

const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
const minutes = (value: number | null) => (value == null ? null : value < 10 ? `${value.toLocaleString('es-MX', { maximumFractionDigits: 1 })} min` : `${Math.round(value)} min`);

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-semibold uppercase tracking-wide text-subtle">{label}</dt>
      <dd className="mt-1 font-head text-2xl font-bold text-ink">{value}</dd>
      <dd className="text-xs text-muted">{note}</dd>
    </div>
  );
}

/**
 * One bar per row, from one baseline, its count at the tip: one number per
 * bar. Hover or keyboard focus adds the share beside it (in the row, so it
 * never covers a neighbour); the table below has it for everyone else.
 */
function Bars({ title, rows, total, unit, ranked }: { title: string; rows: AttemptGroup[]; total: number; unit: [singular: string, plural: string]; ranked?: boolean }) {
  const id = useId();
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section aria-labelledby={id} className="min-w-0">
      <h4 id={id} className="font-head text-sm font-semibold text-ink">{title}</h4>
      <ol className="mt-3 space-y-3" data-ranked={ranked || undefined}>
        {rows.map((row) => (
          <li
            key={row.key}
            // A chart's mark takes the focus so that its detail (the share) is reachable without a mouse.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            aria-label={`${row.label}: ${fmtInt(row.count)} ${row.count === 1 ? unit[0] : unit[1]}, ${share(row.count, total)}%`}
            className="group relative rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
          >
            <div className="text-sm text-ink">{row.label}</div>
            <div className="mt-1 flex items-center">
              {/* 12 px thick, square at the baseline, rounded at the data end; room kept for the figures at its tip. */}
              <div
                data-bar
                className="h-3 rounded-r bg-purple-mid transition-[width,background-color] duration-300 ease-out group-hover:bg-purple group-focus-visible:bg-purple motion-reduce:transition-none"
                data-length={row.count / max}
                style={{ width: row.count > 0 ? `max(2px, calc((100% - 9.5rem) * ${row.count / max}))` : 0 }}
              />
              <span className={`text-sm font-semibold tabular-nums text-ink ${row.count > 0 ? 'ml-2' : ''}`}>{fmtInt(row.count)}</span>
              <span
                data-detail
                aria-hidden="true"
                className="ml-2 whitespace-nowrap text-xs text-muted opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none"
              >
                {share(row.count, total)}% de {unit[1] === 'familias' ? 'las familias' : 'los intentos'}
              </span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function DataTable({ caption, head, rows }: { caption: string; head: string[]; rows: (string | number)[][] }) {
  return (
    <table className="w-full text-left text-sm">
      <caption className="mb-1 text-left text-xs font-semibold uppercase tracking-wide text-subtle">{caption}</caption>
      <thead>
        <tr>{head.map((h) => <th key={h} scope="col" className="border-b border-line py-1.5 pr-3 font-semibold text-muted">{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={String(r[0])}>
            {r.map((cell, i) => (i === 0
              ? <th key={i} scope="row" className="border-b border-line py-1.5 pr-3 font-normal text-ink">{cell}</th>
              : <td key={i} className="border-b border-line py-1.5 pr-3 tabular-nums text-ink">{cell}</td>))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface Props {
  report: PaymentAttemptsReport | undefined;
  days: number;
  onDays: (days: number) => void;
  isLoading?: boolean;
  isError?: boolean;
  /** A new period is loading: the last one stays on screen, dimmed. */
  isFetching?: boolean;
  onRetry?: () => void;
}

export function PaymentAttemptsSection({ report, days, onDays, isLoading, isError, isFetching, onRetry }: Props) {
  const period = (
    <div role="group" aria-label="Periodo" className="inline-flex rounded-md border border-line bg-white p-0.5">
      {ATTEMPT_PERIODS.map((d) => (
        <button
          key={d}
          type="button"
          aria-pressed={days === d}
          onClick={() => onDays(d)}
          className={`min-h-[36px] rounded-sm px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${days === d ? 'bg-purple text-white' : 'text-muted hover:bg-cream hover:text-ink'}`}
        >
          {d} días
        </button>
      ))}
    </div>
  );

  let body: React.ReactNode;
  if (isError) body = <ErrorState onRetry={onRetry} />;
  else if (isLoading || !report) body = <div className="skeleton h-72 rounded-md" aria-busy="true" aria-label="Cargando los intentos de pago" />;
  else if (report.attempts === 0) {
    body = <EmptyState icon={CreditCard} title="Sin intentos de pago en este periodo" description="Cuando una familia abra la ventana de pago con tarjeta, aquí se verá cómo terminó." />;
  } else {
    const r = report;
    const med = r.median_minutes;
    const timing = [
      med.approved != null && `Quien paga tarda ${minutes(med.approved)}`,
      med.cancelled != null && `quien cancela lo hace a los ${minutes(med.cancelled)}`,
      med.expired != null && `una ventana sin terminar queda abierta ${minutes(med.expired)}`,
    ].filter(Boolean).join('; ');
    body = (
      <div className={`space-y-6 transition-opacity duration-200 motion-reduce:transition-none ${isFetching ? 'opacity-60' : ''}`}>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-5 lg:grid-cols-4">
          <Figure label="Intentos aprobados" value={`${share(r.approved, r.attempts)}%`} note={`${fmtInt(r.approved)} de ${fmtInt(r.attempts)} intentos`} />
          <Figure label="Familias que pagaron" value={`${fmtInt(r.families_paid)} de ${fmtInt(r.families)}`} note={`${share(r.families_paid, r.families)}% de las que lo intentaron`} />
          <Figure label="La familia no terminó" value={fmtInt(r.walked_away)} note="cerró la ventana, la dejó abierta o abrió otro intento" />
          <Figure label="Rechazados por el banco" value={fmtInt(r.refused)} note={`${share(r.refused, r.attempts)}% de los intentos`} />
        </dl>

        <div className="grid gap-x-10 gap-y-8 lg:grid-cols-2">
          <Bars title="Intentos según cómo terminaron" rows={r.outcomes} total={r.attempts} unit={['intento', 'intentos']} ranked />
          <Bars title="Intentos que necesitó cada familia para pagar" rows={r.tries} total={r.families} unit={['familia', 'familias']} />
        </div>

        <section aria-label="Intentos y pagos aprobados por semana">
          <h4 className="font-head text-sm font-semibold text-ink">Intentos y pagos aprobados por semana</h4>
          <div className="mt-3">
            <Suspense fallback={<div className="skeleton h-56 rounded-md" aria-hidden="true" />}>
              <Trend weekly={r.weekly} />
            </Suspense>
          </div>
        </section>

        <div className="space-y-1 text-xs text-muted">
          {timing && <p>Tiempo en la ventana de pago (mediana): {timing.charAt(0).toLowerCase() + timing.slice(1)}.</p>}
          {r.left_out.count > 0 && (
            <p>
              No incluye {fmtInt(r.left_out.count)} {r.left_out.count === 1 ? 'intento' : 'intentos'} de {r.left_out.periods.join(' y de ')}.
            </p>
          )}
        </div>

        <details className="rounded-md border border-line">
          <summary className="cursor-pointer select-none rounded-md px-3 py-2 text-sm font-medium text-ink hover:bg-cream focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40">
            Ver los datos en tabla
          </summary>
          <div className="grid gap-6 border-t border-line p-3 lg:grid-cols-3">
            <DataTable caption="Cómo terminaron" head={['Resultado', 'Intentos', '%']} rows={r.outcomes.map((o) => [o.label, o.count, `${share(o.count, r.attempts)}%`])} />
            <DataTable caption="Intentos por familia" head={['Pagó', 'Familias', '%']} rows={r.tries.map((t) => [t.label, t.count, `${share(t.count, r.families)}%`])} />
            <DataTable caption="Por semana" head={['Semana del', 'Intentos', 'Aprobados']} rows={r.weekly.map((w) => [fmtDay(w.week), w.attempts, w.approved])} />
          </div>
        </details>
      </div>
    );
  }

  const subtitle = report && !isError
    ? `Del ${fmtDay(report.since)} al ${fmtDay(report.until)} · ${fmtInt(report.attempts)} ${report.attempts === 1 ? 'intento' : 'intentos'} de ${fmtInt(report.families)} ${report.families === 1 ? 'familia' : 'familias'}`
    : 'Pagos con tarjeta en Banorte';
  return (
    <Card title="Cómo terminan los intentos de pago con tarjeta" subtitle={subtitle} action={period}>
      {body}
    </Card>
  );
}

export default PaymentAttemptsSection;
