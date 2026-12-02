import { ArrowDown, ArrowUp, ArrowLeftRight, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { formatMXN } from '@/lib/format';
import { TX_TYPE } from '@/lib/status/cafeteria';
import type { AdminTransaction } from '@/services/cafeteriaAdmin';

/**
 * The cells of a ledger row in the console (Movimientos, the alumno page),
 * one convention for which way money moved (C5, 2026-12-02): money in
 * «+$200.00» in the accessible green with an up arrow, money out «−$60.00»
 * in ink with a down arrow, and the type in words («Recarga», «Compra»,
 * «Ajuste», «Devolución») instead of a coloured pill. Before, only
 * adjustments and refunds were signed (QA 2026-11-24).
 * `sign` comes from `movementSign` (lib/status/cafeteria); null = not known.
 */
export function MovementAmount({ amount, sign }: { amount: string; sign: 1 | -1 | null }) {
  const abs = formatMXN(Math.abs(parseFloat(amount)));
  if (!sign) return <span className="tabular-nums text-ink">{abs}</span>;
  return sign < 0
    ? <span className="whitespace-nowrap tabular-nums text-ink">−{abs}<span className="sr-only"> (sale del saldo)</span></span>
    : <span className="whitespace-nowrap tabular-nums text-green-700">+{abs}<span className="sr-only"> (entra al saldo)</span></span>;
}

/** «↑ Recarga» / «↓ Compra»: the type in words, the arrow says the direction. */
export function MovementType({ type, sign, label }: { type: string; sign: 1 | -1 | null; label?: string }) {
  const Icon = sign === 1 ? ArrowUp : sign === -1 ? ArrowDown : ArrowLeftRight;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-medium text-ink">
      <Icon className={`h-4 w-4 shrink-0 ${sign === 1 ? 'text-green-700' : 'text-muted'}`} aria-hidden="true" />
      {TX_TYPE[type]?.label ?? label ?? type}
    </span>
  );
}

/** «Saldo después»: the balance the row left, or why a history-only row has none. */
export function BalanceAfter({ t }: { t: Pick<AdminTransaction, 'applied' | 'transaction_type' | 'balance_after'> }) {
  if (t.applied === false) {
    return t.transaction_type === 'refund'
      ? <span className="text-xs" title="Devolución del POS que el saldo ya tenía: saldo inicial, devolución hecha en la consola o recarga detectada en Loyverse antes de este recibo">ya en el saldo</span>
      : <span className="text-xs" title="Compra anterior al alta: ya estaba incluida en el saldo inicial">incl. saldo inicial</span>;
  }
  return <span className="tabular-nums">{t.balance_after != null ? formatMXN(t.balance_after) : '—'}</span>;
}

/** What reversing the row does to the balance, in words («abona $60.00 al saldo»). */
export function refundEffect(t: Pick<AdminTransaction, 'transaction_type' | 'amount'>): string {
  const abs = formatMXN(Math.abs(parseFloat(t.amount)));
  return t.transaction_type === 'topup' ? `descuenta ${abs} del saldo` : `abona ${abs} al saldo`;
}

const REFUND_NOTE: Record<string, { text: string; title: string }> = {
  refunded: { text: 'Ya devuelta', title: 'Este movimiento ya se revirtió desde la consola.' },
  pos_refunded: { text: 'Devuelta en el POS', title: 'La caja de cafetería ya devolvió esta compra en Loyverse.' },
  spent: { text: 'Saldo ya gastado', title: 'El saldo actual es menor que esta recarga: revertirla lo dejaría en negativo.' },
};

/**
 * «Devolver» only where the server accepts it (`refund_state`, the refund
 * endpoint's own rules); the button says what it does. Other purchases and
 * top-ups say why there is nothing to do; adjustments and reversals show
 * nothing.
 */
export function RefundAction({ t, onRefund }: { t: AdminTransaction; onRefund: (t: AdminTransaction) => void }) {
  const state = t.refund_state;
  if (state === 'available') {
    const topup = t.transaction_type === 'topup';
    const label = topup ? 'Revertir recarga' : 'Devolver al saldo';
    const what = `${topup ? 'Revertir recarga' : 'Devolver compra'} de ${formatMXN(t.amount)} de ${t.student_name}: ${refundEffect(t)}`;
    return (
      <Button size="sm" variant="ghost" className="whitespace-nowrap" onClick={() => onRefund(t)} aria-label={what} title={what}>
        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> {label}
      </Button>
    );
  }
  const note = state ? REFUND_NOTE[state] : undefined;
  return note ? <span className="whitespace-nowrap text-xs text-subtle" title={note.title}>{note.text}</span> : null;
}

export default MovementAmount;
