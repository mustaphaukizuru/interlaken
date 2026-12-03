/**
 * tableFormat.ts — the date and time formats of the console, once.
 *
 * Each page had its own: «18/11/2026», «18 nov 2026», «18 nov 2026, 14:05»,
 * «18 de nov 2026, 14:05», «01:23 p.m.» next to «13:23» (C25, live check
 * 2026-12-02). The console reads one form everywhere:
 *
 *   date        «18 nov 2026»          shortDate
 *   date + time «18 nov 2026, 14:05»   shortDateTime
 *   time        «14:05»                shortTime
 *   long date   «18 de noviembre de 2026»  longDate (sentences, not tables)
 *
 * Times are 24-hour on purpose: it is what these helpers always promised
 * («14:05») and what the explicit time formats in lib/status/booking.ts and
 * lib/caseStages.ts use; es-MX alone would print «02:05 p.m.». Date fields
 * that people type in stay dd/mm/aaaa (lib/dateText.ts). Empty or invalid
 * input returns '' so DataTable shows its muted dash.
 *
 * Admin/portal only: never import this from a public page (the home budget).
 */
const SHORT: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' };
const TIME: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };

/** A date-only value ('2026-11-18') is read at noon so no timezone moves it a day. */
function parse(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** «18 nov 2026» */
export function shortDate(value: string | Date | null | undefined): string {
  const d = parse(value);
  return d ? d.toLocaleDateString('es-MX', SHORT) : '';
}

/** «18 nov 2026, 14:05» */
export function shortDateTime(value: string | Date | null | undefined): string {
  const d = parse(value);
  return d ? `${d.toLocaleDateString('es-MX', SHORT)}, ${d.toLocaleTimeString('es-MX', TIME)}` : '';
}

/** «14:05» */
export function shortTime(value: string | Date | null | undefined): string {
  const d = parse(value);
  return d ? d.toLocaleTimeString('es-MX', TIME) : '';
}

/** «18 de noviembre de 2026», for a sentence («Archivado el …»). */
export function longDate(value: string | Date | null | undefined): string {
  const d = parse(value);
  return d ? d.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
}
