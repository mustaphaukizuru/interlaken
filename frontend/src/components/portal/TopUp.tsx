import { Link } from 'react-router-dom';
import { AlertTriangle, Lock, Plus } from 'lucide-react';
import { TOPUP_CTA_CLASS, topUpBlockText, topUpHref, type TopUpBlock } from './topUpRules';

/**
 * The family portal's one «Recargar» (D3, live check 2026-12-02): the same
 * purple button with a plus on Inicio, Cafetería and Pagos, the Banorte trust
 * note next to it (D13), and the reason in words when a child cannot take an
 * online top-up (A12) instead of a button that leads nowhere.
 */
export function TopUpLink({ studentId, name, className = '' }: {
  studentId?: number | null; name?: string; className?: string;
}) {
  return (
    <Link to={topUpHref(studentId)} aria-label={name ? `Recargar a ${name}` : undefined} className={`${TOPUP_CTA_CLASS} ${className}`}>
      <Plus size={16} aria-hidden="true" /> Recargar
    </Link>
  );
}

/** Where the card is typed: one line, next to the «Recargar» buttons. */
export function SecurePaymentNote({ className = '' }: { className?: string }) {
  return (
    <p className={`flex items-start gap-1.5 text-xs leading-snug text-muted print:hidden ${className}`}>
      <Lock size={14} className="mt-px shrink-0 text-green-700" aria-hidden="true" />
      <span>Pago con tarjeta en la ventana segura de Banorte. El colegio nunca ve ni guarda los datos de su tarjeta.</span>
    </p>
  );
}

export function TopUpUnavailable({ block, name, staff = false, className = '' }: {
  block: TopUpBlock; name: string; staff?: boolean; className?: string;
}) {
  return (
    <p className={`flex items-start gap-2 rounded-sm bg-warning-bg px-3 py-2 text-xs leading-snug text-ink ${className}`}>
      <AlertTriangle size={16} className="shrink-0 text-warning" aria-hidden="true" />
      <span>{topUpBlockText(block, name, staff)}</span>
    </p>
  );
}
