import { useState, type ReactNode } from 'react';
import { ScrollX } from '@/components/ui/ScrollX';
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { ErrorState } from '@/components/ui/ErrorState';
import Logo from '@/components/ui/Logo';
import { formatMXN } from '@/lib/format';
import { plural } from '@/lib/plural';
import { schoolToday } from '@/lib/schoolDay';
import { PERIOD_PRESETS, periodLabel, presetPeriod, type Period, type PeriodPreset } from '@/lib/reportPeriod';
import { useAuthStore } from '@/store/authStore';
import type { IngresosReport as Report } from '@/services/ingresos';

/** «Jue 26 nov»: short, one line, only the first letter capitalized. */
const dayLabel = (iso: string) => {
  const d = new Date(`${iso}T12:00:00`);
  const part = (o: Intl.DateTimeFormatOptions) => d.toLocaleDateString('es-MX', o).replace('.', '');
  const text = `${part({ weekday: 'short' })} ${d.getDate()} ${part({ month: 'short' })}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * Column words for the day table (C11, live check 2026-12-02): the server's
 * names («Recepción · liga de pago», «Caja de cafetería (POS)») wrapped to
 * three lines in nine columns. One or two words here, the desk ones under a
 * «Recepción» group; the full name stays in the tooltip and for screen readers.
 */
const SHORT_CHANNEL: Record<string, string> = {
  portal: 'Portal', desk_cash: 'Efectivo', desk_card: 'Tarjeta', desk_link: 'Liga de pago', desk_transfer: 'Transferencia', pos: 'Caja POS',
};
const isDesk = (key: string) => key.startsWith('desk_');
export const shortChannel = (c: { key: string; label: string }) => SHORT_CHANNEL[c.key] ?? c.label;

/** One mark for «nothing» in every cell: «$0.00», readable, never a faint dot (C11). */
const money = (v: string | number | undefined | null) => formatMXN(v ?? '0');
const zeroCls = (v: string | number | undefined | null) => (Number(v ?? 0) ? '' : 'text-muted');

const nowLabel = () => new Date().toLocaleString('es-MX', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Mexico_City' });

/**
 * The income report with its period presets and its printed version (owner
 * 2026-12-01, D2). Used by «Ingresos de cafetería» (every channel) and by Caja's
 * desk-only report (what one person received at the front desk). On paper:
 * the school header, the title, the period, who printed it and when, the
 * totals by channel, the notes and one row per day, on Letter.
 */
export function IngresosReport({
  title, queryKey, load, who, actions, initialPreset = 'semana', tableLabel = 'Ingresos por día y canal',
}: {
  /** The printed title: «Ingresos de cafetería» or «Ingresos en recepción». */
  title: string;
  queryKey: unknown[];
  load: (period: Period) => Promise<Report>;
  /** Desk-only report: whose money it is («Recibió: …»), printed under the period. */
  who?: string;
  /** Extra buttons next to «Imprimir» (the full report's export menu). */
  actions?: (period: Period) => ReactNode;
  initialPreset?: PeriodPreset;
  tableLabel?: string;
}) {
  const today = schoolToday();
  const printedBy = useAuthStore((s) => s.user?.full_name ?? '');
  const [preset, setPreset] = useState<PeriodPreset>(initialPreset);
  const [custom, setCustom] = useState<Period>({ from: today, to: today });
  const period = presetPeriod(preset, today, custom);
  const [printedAt, setPrintedAt] = useState(nowLabel);

  const report = useQuery({
    queryKey: [...queryKey, period],
    queryFn: () => load(period),
  });
  const r = report.data;

  const print = () => {
    setPrintedAt(nowLabel());
    // Let React paint the new time before the print dialog freezes the page.
    window.setTimeout(() => window.print(), 0);
  };

  return (
    <div className="space-y-4">
      {/* Letter, the paper the school prints on (the rest of the console keeps the default). */}
      <style>{'@media print { @page { size: letter; margin: 12mm; } }'}</style>

      <header className="hidden print:block" aria-hidden="true">
        <div className="flex items-center justify-between gap-4 border-b border-line pb-3">
          <Logo className="h-12 w-auto" />
          <p className="text-right text-xs text-muted">Colegio Interlaken · Cafetería</p>
        </div>
        <h1 className="mt-3 font-head text-xl font-bold text-ink">{title}</h1>
        <p className="text-sm text-ink">Periodo: {periodLabel(period)}</p>
        {who && <p className="text-sm text-ink">Recibió: {who}</p>}
        <p className="text-xs text-muted">Impreso por {printedBy || 'la consola'} el {printedAt}</p>
      </header>

      <Card data-print="hide">
        <div className="flex flex-wrap items-end gap-4">
          <div role="tablist" aria-label="Periodo" className="inline-flex flex-wrap gap-1 rounded-md bg-cream-2 p-1">
            {PERIOD_PRESETS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={preset === value}
                onClick={() => {
                  if (value === 'rango' && preset !== 'rango') setCustom(period);
                  setPreset(value);
                }}
                className={`min-h-[44px] rounded-sm px-3 text-sm font-semibold ${preset === value ? 'bg-white text-ink shadow-sm' : 'text-muted hover:text-ink'}`}
              >
                {label}
              </button>
            ))}
          </div>
          {preset === 'rango' && (
            <>
              <label className="text-sm font-medium text-ink">
                Desde
                <input type="date" value={custom.from} max={today} onChange={(e) => e.target.value && setCustom({ ...custom, from: e.target.value })} className="input-field mt-1 block" />
              </label>
              <label className="text-sm font-medium text-ink">
                Hasta
                <input type="date" value={custom.to} max={today} onChange={(e) => e.target.value && setCustom({ ...custom, to: e.target.value })} className="input-field mt-1 block" />
              </label>
            </>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {actions?.(period)}
            <Button variant="secondary" onClick={print} disabled={!r} className="min-h-[44px]">
              <Printer size={16} aria-hidden="true" /> Imprimir
            </Button>
          </div>
        </div>
        <p className="mt-3 text-sm text-muted" aria-live="polite">{periodLabel(period)}</p>
      </Card>

      {report.isLoading ? <LoadingSpinner /> : report.isError || !r ? <ErrorState onRetry={() => report.refetch()} /> : (
        <Card className="print:border-0 print:p-0">
          <dl
            className={`grid grid-cols-2 gap-3 sm:grid-cols-3 print:gap-2 ${r.channels.length > 4 ? 'lg:grid-cols-4 2xl:grid-cols-7 print:grid-cols-4' : 'lg:grid-cols-5 print:grid-cols-5'}`}
            aria-label="Totales del periodo"
          >
            {/* C11: the figure people come for opens the row. */}
            <div className="rounded-md bg-purple-light p-3 print:border print:border-ink print:p-2">
              <dt className="text-xs font-semibold text-purple">Total</dt>
              <dd className="mt-1 font-head text-lg font-bold text-ink">{formatMXN(r.totals.total)}</dd>
              <dd className="text-xs text-muted">{plural(r.totals.count, 'recarga', 'recargas')}</dd>
            </div>
            {r.channels.map((c) => (
              <div key={c.key} className="rounded-md bg-cream-2 p-3 print:border print:border-line print:p-2">
                <dt className="text-xs font-semibold text-muted">{c.label}</dt>
                <dd className="mt-1 font-head text-lg font-bold text-ink">{formatMXN(r.totals[c.key] ?? '0')}</dd>
              </div>
            ))}
          </dl>
          <Notes pendingLoad={r.totals.pending_load} toVerify={r.totals.to_verify} />
          {/* Sideways scroll with an edge shade on phones (A6: «RECEPCI · TARJE», «$0.»);
              A10: the scroll area takes keyboard focus and has a name. */}
          <ScrollX className="mt-6 print:mt-4" innerClassName="print:overflow-visible" label={`${tableLabel}: desplácese para ver todas las columnas`}>
            <IngresosTable report={r} label={tableLabel} />
          </ScrollX>
        </Card>
      )}
    </div>
  );
}

/** One row per day, a column per channel, the period total at the foot. */
function IngresosTable({ report: r, label }: { report: Report; label: string }) {
  const desk = r.channels.filter((c) => isDesk(c.key));
  // Desk columns under one «Recepción» heading when other channels sit beside
  // them; the desk-only report (Caja) is all «Recepción» already.
  const grouped = desk.length > 0 && desk.length < r.channels.length;
  const head = 'whitespace-nowrap py-2 pr-3';
  const channelHead = (c: { key: string; label: string }, extra = '') => (
    <th key={c.key} scope="col" title={c.label} rowSpan={grouped && !isDesk(c.key) ? 2 : undefined} className={`${head} text-right align-bottom ${extra}`}>
      <span aria-hidden="true">{shortChannel(c)}</span>
      <span className="sr-only">{c.label}</span>
    </th>
  );
  return (
    <table className={`w-full text-sm print:min-w-0 print:text-xs ${r.channels.length > 4 ? 'min-w-[760px]' : 'min-w-[560px]'}`}>
      <caption className="sr-only">{label}</caption>
      <thead>
        <tr className="text-left text-xs uppercase tracking-wide text-muted">
          <th scope="col" rowSpan={grouped ? 2 : undefined} className={`${head} align-bottom`}>Día</th>
          {r.channels.map((c, i) => {
            if (!grouped || !isDesk(c.key)) return channelHead(c);
            // The «Recepción» group heading, once, over its columns.
            return i === r.channels.findIndex((x) => isDesk(x.key)) ? (
              <th key="desk" scope="colgroup" colSpan={desk.length} className="whitespace-nowrap border-b border-line pb-1 pr-3 pt-2 text-center">Recepción</th>
            ) : null;
          })}
          <th scope="col" rowSpan={grouped ? 2 : undefined} className={`${head} text-right align-bottom`}>Total</th>
          <th scope="col" rowSpan={grouped ? 2 : undefined} className="whitespace-nowrap py-2 text-right align-bottom">Recargas</th>
        </tr>
        {grouped && (
          <tr className="text-left text-xs uppercase tracking-wide text-muted">
            {desk.map((c) => channelHead(c))}
          </tr>
        )}
      </thead>
      <tbody className="divide-y divide-line">
        {r.rows.map((row) => (
          <tr key={row.day} className="text-ink">
            <th scope="row" className={`whitespace-nowrap py-2 pr-3 text-left font-medium print:py-1 ${row.count ? '' : 'text-muted'}`}>{dayLabel(row.day)}</th>
            {r.channels.map((c) => <td key={c.key} className={`whitespace-nowrap py-2 pr-3 text-right tabular-nums print:py-1 ${zeroCls(row[c.key])}`}>{money(row[c.key])}</td>)}
            <td className={`whitespace-nowrap py-2 pr-3 text-right font-semibold tabular-nums print:py-1 ${zeroCls(row.total)}`}>{money(row.total)}</td>
            <td className={`py-2 text-right tabular-nums print:py-1 ${zeroCls(row.count)}`}>{row.count}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr className="border-t-2 border-line font-semibold text-ink">
          <th scope="row" className="py-2 pr-3 text-left">Total</th>
          {r.channels.map((c) => <td key={c.key} className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{money(r.totals[c.key])}</td>)}
          <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{money(r.totals.total)}</td>
          <td className="py-2 text-right tabular-nums">{r.totals.count}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function Notes({ pendingLoad, toVerify }: { pendingLoad: string; toVerify: string }) {
  const pending = Number(pendingLoad) > 0;
  const verify = Number(toVerify) > 0;
  if (!pending && !verify) return null;
  return (
    <div className="mt-3 text-sm text-muted" role="note">
      <p className="font-semibold text-ink print:text-sm">Notas</p>
      <ul className="mt-1 list-disc pl-5">
        {pending && <li>De recepción, {formatMXN(pendingLoad)} está pendiente de cargar en Loyverse (la app lo reintenta).</li>}
        {verify && <li>{formatMXN(toVerify)} con tarjeta, liga de pago o transferencia está por verificar (MultiCobros o el banco).</li>}
        <li>{pending && verify ? 'Ambos ya cuentan en el total.' : 'Ya cuenta en el total.'}</li>
      </ul>
    </div>
  );
}
