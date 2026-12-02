/**
 * Two facts in the Expediente header (owner points 2026-12-01):
 *
 * - C7: the family's celular (the one written on the ficha, else the one in
 *   Informes), as a tap-to-call link.
 * - C2: «CURP con advertencia» when a CURP of the ficha looks wrong (length,
 *   format, check digit, or a birth date / sex that disagrees). The CURP never
 *   blocks the family, so the office reviews it here.
 * - F3: «Fecha límite de pago» (the «Aceptado» result's date plus 15 days)
 *   while no inscripción payment is registered, amber from 3 days left.
 */
import { AlertTriangle, CalendarClock, Phone } from 'lucide-react';
import { fmtDay, phoneDigits } from '@/lib/caseStages';
import type { CaseDetail, PaymentDeadline } from '@/hooks/queries/cases';

const WHO: Record<string, string> = { alumno: 'alumno', padre: 'padre', madre: 'madre' };

/** «55 1234 5678». */
function prettyPhone(digits: string): string {
  return digits.length === 10 ? `${digits.slice(0, 2)} ${digits.slice(2, 6)} ${digits.slice(6)}` : digits;
}

/** «del alumno», «del alumno y de la madre», … */
function whose(sections: string[]): string {
  const parts = sections.map((k) => (k === 'madre' ? `de la ${WHO[k]}` : `del ${WHO[k] ?? k}`));
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`;
}

/** «Quedan 5 días» / «Vence hoy» / «Venció hace 2 días». */
export function deadlineLeft(d: PaymentDeadline): string {
  if (d.days_left === 0) return 'vence hoy';
  if (d.days_left > 0) return d.days_left === 1 ? 'queda 1 día' : `quedan ${d.days_left} días`;
  const ago = -d.days_left;
  return ago === 1 ? 'venció hace 1 día' : `venció hace ${ago} días`;
}

/** F3: the chip, also used in «Pago de inscripción». */
export function PaymentDeadlineChip({ deadline }: { deadline: PaymentDeadline }) {
  return (
    <span className={deadline.urgent ? 'badge-amber inline-flex items-center gap-1' : 'badge-purple inline-flex items-center gap-1'}
      data-testid="case-payment-deadline">
      <CalendarClock size={12} aria-hidden="true" /> Fecha límite de pago: {fmtDay(deadline.date)} ({deadlineLeft(deadline)})
    </span>
  );
}

export function CaseHeaderFacts({ detail }: { detail: CaseDetail }) {
  const digits = phoneDigits(detail.ficha?.contact_phone || detail.parent_phone);
  const warned = Object.keys(detail.ficha?.curp_warnings ?? {}).filter((k) => k in WHO);
  const deadline = detail.payment_deadline ?? null;
  if (!digits && !warned.length && !deadline) return null;
  const detailText = warned.length
    ? `Revise la CURP ${whose(warned)} en la ficha: ${Object.values(detail.ficha?.curp_warnings ?? {})
      .flatMap((f) => Object.values(f).flat()).map((m) => m.replace(/^Revise la CURP: /, '')).join(' ')}`
    : '';
  return (
    <>
      {digits && (
        <a href={`tel:+52${digits}`} data-testid="case-celular"
          className="inline-flex min-h-[32px] items-center gap-1 rounded-sm text-xs font-semibold text-ink hover:text-purple focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40">
          <Phone size={13} aria-hidden="true" /> Celular {prettyPhone(digits)}
        </a>
      )}
      {warned.length > 0 && (
        <span className="badge-amber inline-flex items-center gap-1" data-testid="case-curp-warning" title={detailText}>
          <AlertTriangle size={12} aria-hidden="true" /> CURP con advertencia
          <span className="sr-only">: {detailText}</span>
        </span>
      )}
      {deadline && <PaymentDeadlineChip deadline={deadline} />}
    </>
  );
}
