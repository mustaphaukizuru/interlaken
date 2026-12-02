/**
 * reportPeriod.ts: the periods of the printable income reports (owner
 * 2026-12-01, D2): «Hoy», «Esta semana» (Monday to today), «Este mes» (the 1st
 * to today), «Mes anterior» and «Rango de fechas». Dates are school days as
 * `YYYY-MM-DD` (see lib/schoolDay.ts); the arithmetic runs in UTC so the
 * browser's own zone never moves a day.
 */
export type PeriodPreset = 'hoy' | 'semana' | 'mes' | 'mes_anterior' | 'rango';

export const PERIOD_PRESETS: { value: PeriodPreset; label: string }[] = [
  { value: 'hoy', label: 'Hoy' },
  { value: 'semana', label: 'Esta semana' },
  { value: 'mes', label: 'Este mes' },
  { value: 'mes_anterior', label: 'Mes anterior' },
  { value: 'rango', label: 'Rango de fechas' },
];

export interface Period { from: string; to: string }

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (day: string) => new Date(`${day}T12:00:00Z`);

/** The dates a preset covers, as of `today`; `rango` keeps `custom`. */
export function presetPeriod(preset: PeriodPreset, today: string, custom?: Period): Period {
  const d = utc(today);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  switch (preset) {
    case 'hoy':
      return { from: today, to: today };
    case 'semana': {
      const sinceMonday = (d.getUTCDay() + 6) % 7;
      return { from: iso(new Date(Date.UTC(y, m, d.getUTCDate() - sinceMonday, 12))), to: today };
    }
    case 'mes':
      return { from: `${today.slice(0, 7)}-01`, to: today };
    case 'mes_anterior':
      return { from: iso(new Date(Date.UTC(y, m - 1, 1, 12))), to: iso(new Date(Date.UTC(y, m, 0, 12))) };
    case 'rango':
    default: {
      const from = custom?.from || today;
      const to = custom?.to || from;
      return from <= to ? { from, to } : { from: to, to: from };
    }
  }
}

const long = (day: string) =>
  utc(day).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** «1 de diciembre de 2026» or «Del 1 al 7 de diciembre de 2026». */
export function periodLabel({ from, to }: Period): string {
  if (from === to) return long(from);
  const a = utc(from);
  const b = utc(to);
  if (a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth()) {
    return `Del ${a.getUTCDate()} al ${long(to)}`;
  }
  return `Del ${long(from)} al ${long(to)}`;
}
