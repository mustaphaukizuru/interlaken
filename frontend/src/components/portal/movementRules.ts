import { formatMXN } from '@/lib/format';

/**
 * The family portal's movement convention, shared with the console (live
 * check 2026-12-02): money in reads «+$200.00» in an accessible green with an
 * up arrow; money out reads «−$60.00» (a real minus sign) in ink with a down
 * arrow. The words say it too («Recarga», «Compra»), so colour is never the
 * only signal. The components live in `Movement.tsx`.
 */
export type MovementDirection = 'credit' | 'debit' | 'neutral';

interface MovementLike {
  transaction_type: string;
  /** The signed amount of a console refund or adjustment (its audit row). */
  adjustment_amount?: string | null;
  /** The movement's effect on the balance, when the API sends it (C5, shared
   *  with the console's `lib/status/cafeteria`). */
  signed_amount?: string | null;
}

/** Purchases debit, top-ups credit; a refund or an adjustment carries its own
 *  sign (reversing a top-up is a charge). A POS refund with no audit row gives
 *  a purchase back. */
export function movementDirection(tx: MovementLike): MovementDirection {
  const signed = tx.signed_amount != null ? parseFloat(tx.signed_amount) : NaN;
  if (Number.isFinite(signed) && signed !== 0) return signed < 0 ? 'debit' : 'credit';
  if (tx.transaction_type === 'purchase') return 'debit';
  if (tx.adjustment_amount != null && (tx.transaction_type === 'adjustment' || tx.transaction_type === 'refund')) {
    return parseFloat(tx.adjustment_amount) < 0 ? 'debit' : 'credit';
  }
  return tx.transaction_type === 'adjustment' ? 'neutral' : 'credit';
}

export function movementLabel(type: string): string {
  if (type === 'topup') return 'Recarga';
  if (type === 'refund') return 'Devolución';
  if (type === 'adjustment') return 'Ajuste';
  return 'Compra';
}

const SIGN: Record<MovementDirection, string> = { credit: '+', debit: '−', neutral: '' };

/** «+$200.00», «−$60.00» or «$5.00». */
export function signedMXN(amount: string | number, direction: MovementDirection): string {
  return `${SIGN[direction]}${formatMXN(Math.abs(Number(amount) || 0))}`;
}
