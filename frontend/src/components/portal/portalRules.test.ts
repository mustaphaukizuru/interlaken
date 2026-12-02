import { describe, expect, it } from 'vitest';
import { gradeLine, holderLine } from './gradeLabel';
import { movementDirection, movementLabel, signedMXN } from './movementRules';
import { topUpBlock, topUpBlockText, topUpHref } from './topUpRules';
import { applyNotice } from '@/lib/topupApply';

describe('gradeLine / holderLine (D10: one grade format)', () => {
  it('writes «2° Primaria · Grupo A», and copes with a missing part', () => {
    expect(gradeLine('2° Primaria', 'A')).toBe('2° Primaria · Grupo A');
    expect(gradeLine('2° Primaria', '')).toBe('2° Primaria');
    expect(gradeLine('', 'B')).toBe('Grupo B');
    expect(gradeLine(null, null)).toBe('');
  });

  it('a staff account shows its puesto instead of a grade', () => {
    expect(holderLine({ tipo: 'personal', puesto_label: 'Docente' })).toBe('Docente');
    expect(holderLine({ tipo: 'personal', puesto_label: '' })).toBe('Personal del colegio');
    expect(holderLine({ tipo: 'alumno', grade: '1° Secundaria', group: 'B' })).toBe('1° Secundaria · Grupo B');
  });
});

describe('movement convention (shared with the console)', () => {
  it('purchases are charges, top-ups money in; refunds and adjustments carry their own sign', () => {
    expect(movementDirection({ transaction_type: 'purchase' })).toBe('debit');
    expect(movementDirection({ transaction_type: 'topup' })).toBe('credit');
    expect(movementDirection({ transaction_type: 'refund', adjustment_amount: '-50.00' })).toBe('debit');
    expect(movementDirection({ transaction_type: 'refund', adjustment_amount: null })).toBe('credit');
    expect(movementDirection({ transaction_type: 'adjustment', adjustment_amount: '10.00' })).toBe('credit');
    expect(movementDirection({ transaction_type: 'adjustment' })).toBe('neutral');
    // The API's signed effect wins when it is sent (shared with the console, C5).
    expect(movementDirection({ transaction_type: 'topup', signed_amount: '-200.00' })).toBe('debit');
    expect(movementDirection({ transaction_type: 'refund', signed_amount: '25.00' })).toBe('credit');
  });

  it('says it in words and with a real minus sign', () => {
    expect(movementLabel('topup')).toBe('Recarga');
    expect(movementLabel('purchase')).toBe('Compra');
    expect(signedMXN('200', 'credit')).toBe('+$200.00');
    expect(signedMXN('-60', 'debit')).toBe('−$60.00');
    expect(signedMXN('5', 'neutral')).toBe('$5.00');
  });
});

describe('top-up links and reasons (D3, A12)', () => {
  it('opens the dialog for one child, with or without an amount', () => {
    expect(topUpHref()).toBe('/portal/cafeteria?recarga=');
    expect(topUpHref(3)).toBe('/portal/cafeteria?hijo=3&recarga=');
    expect(topUpHref(3, 200)).toBe('/portal/cafeteria?hijo=3&recarga=200');
  });

  it('names why a wallet takes no online top-up, in the families\' words', () => {
    expect(topUpBlock({ student: { loyverse_id: 'x', is_active: true } })).toBeNull();
    expect(topUpBlock({ student: { loyverse_id: '', is_active: true } })).toBe('not_linked');
    expect(topUpBlock({ student: { loyverse_id: 'x', is_active: false } })).toBe('inactive');
    const text = topUpBlockText('not_linked', 'Ana');
    expect(text).toBe('Recarga en línea no disponible: la caja de cafetería aún no tiene dado de alta a Ana. Contacte al colegio para activarla.');
    expect(text).not.toMatch(/Loyverse|POS/);
    expect(topUpBlockText('inactive', 'Ana', true)).toMatch(/esta cuenta ya no está activa/);
  });
});

describe('applyNotice (D15)', () => {
  it('speaks of «sus hijos» when one payment covers several children', () => {
    const policy = { apply_time: '07:30', whatsapp: '5553791188' };
    expect(applyNotice(policy)).toContain('su hijo use');
    expect(applyNotice(policy, true)).toContain('sus hijos usen');
    expect(applyNotice(policy, true)).not.toContain('su hijo use');
  });
});
