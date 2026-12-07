import { describe, it, expect, beforeEach } from 'vitest';
import {
  AUTO_RETRY_MAX, OPEN_FAILED, attemptFor, autoRetryDelay, canAutoRetry, cancelAutoRetry, rememberAttempt,
  resetSafeRetryForTests,
} from './safeRetry';
import { EMPTY_CARDHOLDER } from './cardholder';

const billing = { ...EMPTY_CARDHOLDER, first_name: 'Ana', last_name: 'Pérez', postal_code: '54000' };
const remember = (autoCount = 0) =>
  rememberAttempt({ paymentId: 55, children: [{ student: 10, amount: 200 }], billing, remember: true, autoCount });

describe('«Reintento seguro» attempt store', () => {
  beforeEach(() => resetSafeRetryForTests());

  it('keeps the attempt for this tab only: sessionStorage, never localStorage', () => {
    remember();
    expect(Object.keys(sessionStorage).some((k) => k.includes('55'))).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(attemptFor(55)).toEqual(expect.objectContaining({ children: [{ student: 10, amount: 200 }], autoCount: 0 }));
    // After a reload of the same tab (memory gone, sessionStorage kept).
    const kept = sessionStorage.getItem(Object.keys(sessionStorage)[0]);
    resetSafeRetryForTests();
    expect(attemptFor(55)).toBeNull();
    sessionStorage.setItem('interlaken.retryAttempt.55', kept!);
    expect(attemptFor(55)?.billing.postal_code).toBe('54000');
  });

  it('retries by itself only a temporary no-charge failure, under the cap, not cancelled', () => {
    remember();
    const attempt = attemptFor(55);
    expect(canAutoRetry('bank_unavailable', attempt)).toBe(true);
    expect(canAutoRetry(OPEN_FAILED, attempt)).toBe(true);
    for (const reason of ['expired', 'superseded', 'bank_timeout', 'cancelled', 'declined', 'auth_3ds',
      'card_invalid', 'card_not_accepted', 'billing_incomplete', 'not_found', 'config_error']) {
      expect(canAutoRetry(reason, attempt), reason).toBe(false);
    }
    expect(canAutoRetry('bank_unavailable', null)).toBe(false);

    remember(AUTO_RETRY_MAX);
    expect(canAutoRetry('bank_unavailable', attemptFor(55))).toBe(false);

    remember(1);
    cancelAutoRetry(55);
    expect(attemptFor(55)?.cancelled).toBe(true);
    expect(canAutoRetry('bank_unavailable', attemptFor(55))).toBe(false);
  });

  it('10 s before the first automatic retry, 30 s before the second', () => {
    expect(autoRetryDelay(0)).toBe(10);
    expect(autoRetryDelay(1)).toBe(30);
  });

  it('an hour later it is no longer retried by itself', () => {
    remember();
    expect(attemptFor(55, Date.now() + 61 * 60_000)).toBeNull();
  });
});
