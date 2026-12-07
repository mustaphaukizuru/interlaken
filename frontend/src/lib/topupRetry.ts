/**
 * «Intentar de nuevo» after a card payment that failed or was never
 * confirmed: an address that re-opens the top-up with the same child and
 * amount (or the same children and amounts). It only fills the form: the
 * family presses «Ir a pagar» again, which starts a new Payment. A charge is
 * never retried by the app.
 *
 *   one child   /portal/cafeteria?recarga=200&hijo=10
 *   several     /portal/cafeteria?recarga=varios&hijos=10:100,12:150
 *   and why     &motivo=<failure_reason | sin_confirmar>&consejo=<retry_hint>
 *   linked      &de=<payment_id> (a failed payment retried by hand: `retry_of`)
 *
 * CafeteriaPage reads and removes these parameters (see its ?recarga= effect).
 */
import type { Payment } from '@/types';

export interface RetryChild {
  student: number;
  amount: number;
}

/** `?recarga=varios`: the amounts are per child, in `?hijos=`. */
export const RETRY_MULTI = 'varios';
/** `?motivo=` of a payment the bank never confirmed (not a failure_reason). */
export const UNCONFIRMED = 'sin_confirmar';
const MAX_CHILDREN = 10;

const amountText = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/**
 * The query string (with `?`) that re-opens the top-up for these children.
 * `retryOf` (`&de=`): the failed payment this retries, sent to the server as
 * `retry_of` while the dialog still holds the same children and amounts.
 */
export function retrySearch(
  children: RetryChild[], why: { reason?: string; hint?: string; retryOf?: number } = {},
): string {
  const params = new URLSearchParams();
  if (children.length === 1) {
    params.set('recarga', amountText(children[0].amount));
    params.set('hijo', String(children[0].student));
  } else if (children.length > 1) {
    params.set('recarga', RETRY_MULTI);
    params.set('hijos', children.map((c) => `${c.student}:${amountText(c.amount)}`).join(','));
  } else {
    params.set('recarga', '');
  }
  if (why.reason) params.set('motivo', why.reason);
  if (why.hint) params.set('consejo', why.hint);
  if (why.retryOf) params.set('de', String(why.retryOf));
  return `?${params.toString()}`;
}

/** The same children with the same amounts, in any order. */
export function sameChildren(a: RetryChild[], b: RetryChild[]): boolean {
  if (a.length !== b.length) return false;
  const key = (c: RetryChild) => `${c.student}:${Math.round(c.amount * 100)}`;
  const left = a.map(key).sort();
  return b.map(key).sort().every((k, i) => k === left[i]);
}

/** Who and how much a payment was for, from the payment API (one child, or `children`). */
export function retryChildrenFromPayment(
  p: Pick<Payment, 'student_id' | 'amount' | 'children'> | null | undefined,
): RetryChild[] {
  if (!p) return [];
  const kids = (p.children ?? [])
    .map((c) => ({ student: Number(c.student_id), amount: Number(c.amount) }))
    .filter((c) => Number.isInteger(c.student) && c.student > 0 && Number.isFinite(c.amount) && c.amount > 0);
  if (kids.length) return kids;
  const student = Number(p.student_id);
  const amount = Number(p.amount);
  return Number.isInteger(student) && student > 0 && Number.isFinite(amount) && amount > 0
    ? [{ student, amount }]
    : [];
}

/** `?hijos=10:100,12:150` → the children and amounts (malformed pairs and repeats dropped). */
export function parseRetryChildren(raw: string | null): RetryChild[] {
  if (!raw) return [];
  const seen = new Set<number>();
  const out: RetryChild[] = [];
  for (const pair of raw.split(',')) {
    const [s, a] = pair.split(':');
    const student = Number(s);
    const amount = Number(a);
    if (!Number.isInteger(student) || student <= 0 || !Number.isFinite(amount) || amount <= 0) continue;
    if (seen.has(student)) continue;
    seen.add(student);
    out.push({ student, amount });
    if (out.length >= MAX_CHILDREN) break;
  }
  return out;
}
