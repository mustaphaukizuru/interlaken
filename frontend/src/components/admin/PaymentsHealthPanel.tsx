import { useId, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, Info, RefreshCw, type LucideIcon } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorState } from '@/components/ui/ErrorState';
import { usePaymentsHealth } from '@/hooks/queries/payments';
import { plural, pluralWord } from '@/lib/plural';
import { PAYMENT_FAILURE } from '@/lib/status/payment';
import type { BadgeVariant } from '@/lib/status/importRow';
import { shortDate, shortDateTime } from '@/lib/tableFormat';
import type { PaymentsHealth, PaymentsHealthJob, PaymentsHealthWindow } from '@/services/api';

type Level = PaymentsHealth['verdict']['level'];

// The status pairs of index.css (the same ones Badge uses): text and icon on
// their own tint, so the verdict never rests on colour alone.
const VERDICT: Record<Level, { icon: LucideIcon; box: string; iconCls: string }> = {
  ok: { icon: CheckCircle2, box: 'bg-success-bg', iconCls: 'text-success' },
  warning: { icon: Info, box: 'bg-warning-bg', iconCls: 'text-warning' },
  problem: { icon: AlertTriangle, box: 'bg-danger-bg', iconCls: 'text-danger' },
};

const ISSUE_BADGE: Record<'warning' | 'problem', { variant: BadgeVariant; label: string }> = {
  problem: { variant: 'error', label: 'Problema' },
  warning: { variant: 'warning', label: 'Aviso' },
};

const rate = (w: PaymentsHealthWindow) => (w.approval_rate === null ? 'Sin datos' : `${w.approval_rate}%`);

/** «3 (2 terminaron aprobados)», or «Ninguno». */
function retries(w: PaymentsHealthWindow): string {
  if (!w.auto_retries) return 'Ninguno';
  const ended = w.auto_retries_approved === 1 ? '1 terminó aprobado' : `${w.auto_retries_approved} terminaron aprobados`;
  return `${w.auto_retries} (${ended})`;
}

function certificate(c: PaymentsHealth['certificate']): { badge: { variant: BadgeVariant; label: string }; text: string } {
  const until = c.expires_at ? shortDate(c.expires_at) : '';
  switch (c.state) {
    case 'ok':
      return { badge: { variant: 'success', label: 'Vigente' }, text: `Vence en ${plural(c.days_left ?? 0, 'día', 'días')} (${until})` };
    case 'expiring':
      return { badge: { variant: 'warning', label: 'Vence pronto' }, text: `Vence en ${plural(c.days_left ?? 0, 'día', 'días')} (${until})` };
    case 'expired':
      return { badge: { variant: 'error', label: 'Vencido' }, text: `Venció el ${until}` };
    case 'unreadable':
      return { badge: { variant: 'error', label: 'No se puede leer' }, text: 'Avise a soporte técnico' };
    default:
      return { badge: { variant: 'neutral', label: 'Sin certificado' }, text: 'No hay certificado configurado' };
  }
}

function job(j: PaymentsHealthJob): { badge: { variant: BadgeVariant; label: string }; text: string } {
  if (j.state === 'never') return { badge: { variant: 'neutral', label: 'Sin ejecutar' }, text: 'Aún no se ha ejecutado' };
  const when = shortDateTime(j.at);
  if (j.state === 'failed') return { badge: { variant: 'error', label: 'Falló' }, text: when };
  if (j.stale) return { badge: { variant: 'warning', label: 'Atrasada' }, text: `Última vez: ${when}` };
  return { badge: { variant: 'success', label: 'Correcta' }, text: when };
}

/** One labelled figure: the last 24 hours large, the last 7 days under it. */
function Figure({ label, day, week, className = '' }: { label: string; day: string | number; week: string | number; className?: string }) {
  return (
    <div className={`rounded-sm bg-cream px-3 py-2.5 ${className}`.trim()}>
      <dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="font-head text-2xl font-extrabold leading-tight text-ink">{day}</dd>
      <dd className="text-xs text-subtle">7 días: {week}</dd>
    </div>
  );
}

/** A check of the detail list: what it is, its state (one badge) and a short line. */
function CheckRow({ label, badge, text, children }: {
  label: string; badge?: { variant: BadgeVariant; label: string }; text: string; children?: React.ReactNode;
}) {
  return (
    // dt and dd are direct children of the group (dl > div > dt + dd).
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="flex flex-wrap items-center gap-2 text-sm text-ink sm:ml-auto sm:justify-end">
        {badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
        <span>{text}</span>
      </dd>
      {children && <dd className="w-full">{children}</dd>}
    </div>
  );
}

/**
 * «Salud de pagos»: one glance at the top of Pagos en línea that answers
 * "are card payments healthy right now?" (`GET /payments/admin/health/`).
 *
 * The verdict line and the figures of the last 24 hours are always on screen;
 * the reasons and the checks sit behind «Ver detalle», open by themselves
 * whenever the verdict is not «todo en orden». The words of the verdict come
 * from the server, the same ones the weekly email and the alerts use.
 */
export function PaymentsHealthPanel() {
  const { data, isLoading, isError, isFetching, refetch } = usePaymentsHealth();
  const [chosen, setChosen] = useState<boolean | null>(null);
  const detailId = useId();

  if (isError && !data) {
    return (
      <Card className="mb-6" role="region" aria-label="Salud de pagos">
        <ErrorState
          title="No se pudo consultar la salud de pagos"
          description="No se pudo conectar. Los pagos pueden estar funcionando: revise su conexión e intente de nuevo."
          onRetry={() => refetch()}
        />
      </Card>
    );
  }

  if (isLoading || !data) {
    return (
      <Card className="mb-6" title="Salud de pagos" role="region" aria-label="Salud de pagos" aria-busy="true">
        <p className="text-sm text-muted">Consultando el estado de los pagos con tarjeta…</p>
      </Card>
    );
  }

  const { verdict, windows: { day, week } } = data;
  const tone = VERDICT[verdict.level];
  const VerdictIcon = tone.icon;
  const open = chosen ?? verdict.level !== 'ok';
  const cert = certificate(data.certificate);
  const probe = job(data.probe);
  const check = job(data.config_check);
  const stuck = data.open_over_hour;
  const dayReasons: Record<string, number> = Object.fromEntries(day.reasons.map((r) => [r.reason, r.count]));

  return (
    <Card className="mb-6" role="region" aria-label="Salud de pagos">
      {/* Its own header row (not Card's): the title and «Actualizar» stay on one line on a phone. */}
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="font-semibold text-ink">Salud de pagos</h3>
        <Button variant="ghost" size="sm" loading={isFetching} onClick={() => refetch()}>
          {!isFetching && <RefreshCw size={16} aria-hidden="true" />} Actualizar
        </Button>
      </div>

      {/* The verdict: what is happening and, when something is wrong, what to do. */}
      <div role="status" className={`flex items-start gap-3 rounded-md px-3 py-3 sm:px-4 ${tone.box}`}>
        <VerdictIcon size={20} className={`mt-0.5 shrink-0 ${tone.iconCls}`} aria-hidden="true" />
        <div className="min-w-0">
          <p className="font-semibold text-ink">{verdict.title}</p>
          {verdict.issues.length === 1 && <p className="mt-1 text-sm text-ink">{verdict.issues[0].action}</p>}
          {verdict.issues.length > 1 && (
            <ul className="mt-2 space-y-2.5">
              {verdict.issues.map((issue) => (
                <li key={issue.key} className="flex flex-col items-start gap-1 text-sm text-ink sm:flex-row sm:gap-2.5">
                  <Badge variant={ISSUE_BADGE[issue.level].variant} className="shrink-0 sm:mt-px sm:w-[5.75rem]">{ISSUE_BADGE[issue.level].label}</Badge>
                  <p className="min-w-0"><span className="font-semibold">{issue.text}</span> {issue.action}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {!data.live && (
        <p className="mt-3 text-sm text-muted">
          Modo de prueba: estos pagos son simulaciones y no se cobra a ninguna tarjeta.
        </p>
      )}

      <h4 className="mt-4 text-sm font-semibold text-ink">Últimas 24 horas</h4>
      <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <Figure label="Tasa de aprobación" day={rate(day)} week={rate(week)} className="col-span-2 sm:col-span-1" />
        <Figure label="Intentos de pago" day={day.attempts} week={week.attempts} />
        <Figure label="Aprobados" day={day.approved} week={week.approved} />
        <Figure label="Fallidos" day={day.failed} week={week.failed} />
        <Figure label="Sin terminar" day={day.abandoned} week={week.abandoned} />
      </dl>
      <p className="mt-2 text-xs text-subtle">
        La tasa de aprobación cuenta solo los pagos que recibieron respuesta del banco; «Sin terminar» son intentos que la familia no completó.
        {day.open > 0 && ` ${plural(day.open, 'pago sigue', 'pagos siguen')} en curso y todavía no ${pluralWord(day.open, 'cuenta', 'cuentan')}.`}
      </p>

      <div className="mt-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailId}
          onClick={() => setChosen(!open)}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-1 text-sm font-semibold text-purple hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
        >
          {open ? 'Ocultar detalle' : 'Ver detalle'}
          <ChevronDown size={16} className={`shrink-0 transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      </div>

      {open && (
        <div id={detailId} className="mt-1 grid gap-x-8 gap-y-4 lg:grid-cols-2">
          <section aria-labelledby={`${detailId}-reasons`}>
            <h4 id={`${detailId}-reasons`} className="text-sm font-semibold text-ink">Pagos no aprobados por motivo</h4>
            {week.reasons.length === 0 ? (
              <p className="mt-2 text-sm text-muted">Ningún pago falló ni quedó sin terminar en los últimos 7 días.</p>
            ) : (
              // Every reason of the last 24 hours is also one of the last 7 days.
              <table aria-labelledby={`${detailId}-reasons`} className="mt-1 w-full text-sm">
                <thead>
                  <tr className="text-xs text-subtle">
                    <th scope="col" className="py-1.5 text-left font-medium">Motivo</th>
                    <th scope="col" className="whitespace-nowrap py-1.5 pl-4 text-right font-medium">24 horas</th>
                    <th scope="col" className="whitespace-nowrap py-1.5 pl-4 text-right font-medium">7 días</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line border-t border-line">
                  {week.reasons.map((r) => (
                    <tr key={r.reason}>
                      <th scope="row" className="py-2 text-left font-normal">
                        <Badge variant={PAYMENT_FAILURE[r.reason]?.variant ?? 'neutral'}>{PAYMENT_FAILURE[r.reason]?.label ?? r.label}</Badge>
                      </th>
                      <td className="py-2 pl-4 text-right font-semibold tabular-nums text-ink">{(dayReasons[r.reason] ?? 0).toLocaleString('es-MX')}</td>
                      <td className="py-2 pl-4 text-right font-semibold tabular-nums text-ink">{r.count.toLocaleString('es-MX')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section aria-labelledby={`${detailId}-checks`}>
            <h4 id={`${detailId}-checks`} className="text-sm font-semibold text-ink">Revisiones</h4>
            <dl className="mt-1 divide-y divide-line">
              <CheckRow
                label="Último pago aprobado"
                text={data.last_approved_at ? shortDateTime(data.last_approved_at) : 'Aún no hay pagos aprobados'}
              />
              <CheckRow
                label="Pagos abiertos desde hace más de una hora"
                badge={stuck.count ? { variant: 'warning', label: 'Por revisar' } : undefined}
                text={stuck.count ? `${stuck.count.toLocaleString('es-MX')} (el más antiguo: ${shortDateTime(stuck.oldest_at)})` : 'Ninguno'}
              />
              <CheckRow label="Reintentos automáticos (24 horas)" text={retries(day)} />
              <CheckRow label="Reintentos automáticos (7 días)" text={retries(week)} />
              <CheckRow label="Certificado de Banorte" badge={cert.badge} text={cert.text} />
              <CheckRow label="Prueba diaria de Banorte" badge={probe.badge} text={probe.text}>
                {data.probe.failed.length > 0 && (
                  <ul className="space-y-1 text-xs text-muted">
                    {data.probe.failed.map((f) => <li key={f.key}><span className="font-semibold text-ink">{f.label}:</span> {f.detail}</li>)}
                  </ul>
                )}
              </CheckRow>
              <CheckRow label="Revisión diaria de la configuración" badge={check.badge} text={check.text}>
                {data.config_check.problems.length > 0 && (
                  <ul className="space-y-1 text-xs text-muted">
                    {data.config_check.problems.map((p) => <li key={p} className="break-words">{p}</li>)}
                  </ul>
                )}
              </CheckRow>
            </dl>
          </section>
        </div>
      )}
    </Card>
  );
}

export default PaymentsHealthPanel;
