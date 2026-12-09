/**
 * «Reintento seguro» (2026-12-07): what an automatic retry of a card payment
 * needs, kept for THIS TAB only.
 *
 * The platform never charges by itself: the card is typed in Banorte's window
 * and 3-D Secure needs the cardholder. An automatic retry starts a NEW payment
 * (new Idempotency-Key, new control number) with the same children, amounts
 * and cardholder data, and opens Banorte's window again for the family.
 *
 * Only when nothing was charged AND the cause is temporary: Banorte answered
 * «Por el momento no se pudo realizar la operación» (`bank_unavailable`), or
 * its window never opened here (`open_failed`, nothing reached Banorte). At
 * most two automatic retries per top-up (10 s, then 30 s); the server caps it
 * too (payments/retry.py). Never for `check_statement` reasons.
 *
 * Stored in sessionStorage (gone when the tab closes, never localStorage).
 * Without it (a reload in another tab, another device) the portal falls back
 * to the prefilled dialog and never submits by itself.
 */
import type { Cardholder } from '@/lib/cardholder';
import type { RetryChild } from '@/lib/topupRetry';

/** Banorte's window never opened here: no payment reached Banorte. */
export const OPEN_FAILED = 'open_failed';
/** Nothing charged and the cause is temporary: the only failures retried by themselves. */
export const AUTO_RETRY_REASONS: ReadonlySet<string> = new Set(['bank_unavailable', OPEN_FAILED]);
export const AUTO_RETRY_MAX = 2;
/** Seconds before the first and the second automatic retry. */
export const AUTO_RETRY_DELAYS_S: readonly number[] = [10, 30];

const PREFIX = 'interlaken.retryAttempt.';
// An attempt older than this is not retried by itself any more.
const TTL_MS = 60 * 60_000;

export interface RetryAttempt {
  paymentId: number;
  children: RetryChild[];
  /** The cardholder data typed for that attempt (no card data: that stays in Banorte's window). */
  billing: Cardholder;
  remember: boolean;
  /** Automatic retries made before this payment in its chain: 0 for a family's own attempt. */
  autoCount: number;
  /** «Cancelar» on its countdown: never retried by itself again. */
  cancelled?: boolean;
  at: number;
}

const memory = new Map<number, RetryAttempt>();

function store(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isAttempt(x: unknown): x is RetryAttempt {
  const a = x as Partial<RetryAttempt> | null;
  return !!a && typeof a === 'object' && Number.isInteger(a.paymentId) && Array.isArray(a.children)
    && a.children.length > 0 && !!a.billing && typeof a.billing === 'object'
    && typeof a.autoCount === 'number' && typeof a.at === 'number';
}

function write(attempt: RetryAttempt) {
  memory.set(attempt.paymentId, attempt);
  try {
    store()?.setItem(PREFIX + attempt.paymentId, JSON.stringify(attempt));
  } catch {
    /* full or blocked: this page keeps it in memory */
  }
}

/** Keep what a retry of this payment needs (when its Banorte window opens). */
export function rememberAttempt(attempt: Omit<RetryAttempt, 'at'>) {
  write({ ...attempt, at: Date.now() });
}

/** What an automatic retry of this payment would reuse, or null (another tab, a day later...). */
export function attemptFor(paymentId: number, now = Date.now()): RetryAttempt | null {
  let attempt: RetryAttempt | null = memory.get(paymentId) ?? null;
  if (!attempt) {
    try {
      const raw = store()?.getItem(PREFIX + paymentId);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      attempt = isAttempt(parsed) ? parsed : null;
    } catch {
      attempt = null;
    }
  }
  return attempt && now - attempt.at < TTL_MS ? attempt : null;
}

/** «Cancelar»: this payment is never retried by itself again (in this tab). */
export function cancelAutoRetry(paymentId: number) {
  const attempt = attemptFor(paymentId);
  if (attempt) write({ ...attempt, cancelled: true });
}

/** Retried by itself: a temporary no-charge reason, its data in this tab, not cancelled, under the cap. */
export function canAutoRetry(reason: string, attempt: RetryAttempt | null): attempt is RetryAttempt {
  return AUTO_RETRY_REASONS.has(reason) && !!attempt && !attempt.cancelled && attempt.autoCount < AUTO_RETRY_MAX;
}

/** Seconds before the next automatic retry of a payment with `autoCount` retries behind it. */
export const autoRetryDelay = (autoCount: number) =>
  AUTO_RETRY_DELAYS_S[Math.min(Math.max(autoCount, 0), AUTO_RETRY_DELAYS_S.length - 1)];

/** Tests only. */
export function resetSafeRetryForTests() {
  memory.clear();
  try {
    const s = store();
    if (!s) return;
    Object.keys(s).filter((k) => k.startsWith(PREFIX)).forEach((k) => s.removeItem(k));
  } catch {
    /* nothing to clear */
  }
}
