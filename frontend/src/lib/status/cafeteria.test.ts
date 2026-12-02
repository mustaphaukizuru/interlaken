import { describe, it, expect } from 'vitest';
import { isCardTopUp, isCardTopUpPart, movementSign } from './cafeteria';

const tx = (over: Record<string, unknown>) => ({ id: 1, transaction_type: 'adjustment', amount: '12.50', balance_after: null, ...over });

describe('movementSign (QA 2026-11-24: a «Descontar» read like a credit)', () => {
  it('purchases debit and top-ups credit', () => {
    expect(movementSign(tx({ transaction_type: 'purchase' }))).toBe(-1);
    expect(movementSign(tx({ transaction_type: 'topup' }))).toBe(1);
  });

  it('an adjustment or a refund takes the sign of its audit row', () => {
    expect(movementSign(tx({ adjustment_amount: '-12.50' }))).toBe(-1);
    expect(movementSign(tx({ transaction_type: 'refund', adjustment_amount: '40.00' }))).toBe(1);
    expect(movementSign(tx({}), { trail: new Map([[1, '-12.50']]) })).toBe(-1);
  });

  it('the signed amount from the console API wins: a POS refund with no audit row credits (C5)', () => {
    expect(movementSign(tx({ transaction_type: 'refund', signed_amount: '15.00' }))).toBe(1);
    expect(movementSign(tx({ signed_amount: '-12.50', adjustment_amount: '-12.50' }))).toBe(-1);
    expect(movementSign(tx({ signed_amount: null }))).toBeNull();
  });

  it('else the step from the next older balance, only when it equals the amount', () => {
    expect(movementSign(tx({ balance_after: '107.50' }), { olderBalance: '120.00' })).toBe(-1);
    expect(movementSign(tx({ balance_after: '132.50' }), { olderBalance: '120.00' })).toBe(1);
    // A gap (another movement in between, or a history-only row): unknown.
    expect(movementSign(tx({ balance_after: '100.00' }), { olderBalance: '120.00' })).toBeNull();
    expect(movementSign(tx({}), { olderBalance: '120.00' })).toBeNull();
    expect(movementSign(tx({}))).toBeNull();
  });
});

describe('isCardTopUp (review 2026-12-02: a child of several could not be refunded)', () => {
  const topup = (ref: string) => ({ transaction_type: 'topup', loyverse_receipt_id: ref });

  it('matches a single-child card top-up and one child of a several-children payment', () => {
    expect(isCardTopUp(topup('topup-payment-12'))).toBe(true);
    expect(isCardTopUp(topup('topup-payment-12-34'))).toBe(true);
  });

  it('leaves out POS recargas, other rows and other references', () => {
    expect(isCardTopUp(topup('pos-topup-5-1700000000'))).toBe(false);
    expect(isCardTopUp(topup('topup-desk-4'))).toBe(false);
    expect(isCardTopUp({ transaction_type: 'refund', loyverse_receipt_id: 'topup-payment-12' })).toBe(false);
  });

  it("tells a child's part of one payment for several children", () => {
    expect(isCardTopUpPart(topup('topup-payment-12-34'))).toBe(true);
    expect(isCardTopUpPart(topup('topup-payment-12'))).toBe(false);
  });
});
