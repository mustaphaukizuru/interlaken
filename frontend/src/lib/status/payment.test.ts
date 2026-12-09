import { describe, it, expect } from 'vitest';
import {
  PAYMENT_FAILURE, REASON_RETRY_HINT, RETRY_HINT_COPY, familyReasonInline, quickRetryAllowed, retryAdvice, retryHintFor,
} from './payment';

// The backend's table (payments/models.py RETRY_HINTS, 2026-12-07).
const BACKEND_RETRY_HINTS: Record<string, string> = {
  cancelled: 'try_again', expired: 'check_statement', superseded: 'check_statement', declined: 'another_card',
  card_not_accepted: 'visa_or_mastercard', bank_timeout: 'check_statement', config_error: 'try_later',
  not_found: 'try_again', auth_3ds: 'another_card', card_invalid: 'another_card', billing_incomplete: 'check_billing',
  // Banorte «Por el momento no se pudo realizar la operación»: temporary, not a set-up error.
  bank_unavailable: 'try_again',
};

describe('payment failure copy and retry advice', () => {
  it('every failure_reason the backend sends has family copy, and the same default hint', () => {
    for (const reason of Object.keys(BACKEND_RETRY_HINTS)) {
      expect(PAYMENT_FAILURE[reason]?.family, reason).toBeTruthy();
      expect(PAYMENT_FAILURE[reason]?.help, reason).toBeTruthy();
    }
    expect(REASON_RETRY_HINT).toEqual(BACKEND_RETRY_HINTS);
    for (const hint of [...Object.values(BACKEND_RETRY_HINTS), 'one_payment_for_siblings']) {
      expect(RETRY_HINT_COPY[hint], hint).toBeTruthy();
    }
  });

  it('the server’s hint wins when known; an unknown or missing one falls back to the reason', () => {
    expect(retryHintFor('declined', 'one_payment_for_siblings')).toBe('one_payment_for_siblings');
    expect(retryHintFor('declined', 'brand_new')).toBe('another_card');
    expect(retryHintFor('declined', '')).toBe('another_card');
    expect(retryHintFor('', '')).toBe('');
    expect(retryAdvice('card_not_accepted')).toBe('Use una tarjeta Visa o Mastercard: American Express no se acepta.');
    expect(retryAdvice(undefined, undefined)).toBeNull();
  });

  it('no one-tap retry when the card may have been charged (check_statement)', () => {
    for (const reason of ['expired', 'superseded', 'bank_timeout']) expect(quickRetryAllowed(reason, ''), reason).toBe(false);
    expect(quickRetryAllowed('declined', 'check_statement')).toBe(false);
    for (const reason of ['cancelled', 'declined', 'auth_3ds', 'card_invalid', 'billing_incomplete', 'config_error', 'not_found']) {
      expect(quickRetryAllowed(reason, ''), reason).toBe(true);
    }
    expect(RETRY_HINT_COPY.check_statement).toMatch(/no pague de nuevo todavía/);
  });

  it('a reason inside a sentence keeps «3-D Secure»', () => {
    expect(familyReasonInline(PAYMENT_FAILURE.auth_3ds.family)).toBe('autenticación 3-D Secure no completada');
    expect(familyReasonInline(PAYMENT_FAILURE.declined.family)).toBe('rechazado por el banco');
  });
});
