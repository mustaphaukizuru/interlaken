import { describe, it, expect } from 'vitest';
import { periodLabel, presetPeriod } from './reportPeriod';

describe('presetPeriod (owner 2026-12-01, D2)', () => {
  it('«Hoy» is the school day', () => {
    expect(presetPeriod('hoy', '2026-12-01')).toEqual({ from: '2026-12-01', to: '2026-12-01' });
  });

  it('«Esta semana» runs from Monday to today, Sunday included', () => {
    expect(presetPeriod('semana', '2026-12-01')).toEqual({ from: '2026-11-30', to: '2026-12-01' }); // Tuesday
    expect(presetPeriod('semana', '2026-11-30')).toEqual({ from: '2026-11-30', to: '2026-11-30' }); // Monday
    expect(presetPeriod('semana', '2026-12-06')).toEqual({ from: '2026-11-30', to: '2026-12-06' }); // Sunday
  });

  it('«Este mes» is the 1st to today; «Mes anterior» the whole previous month', () => {
    expect(presetPeriod('mes', '2026-12-17')).toEqual({ from: '2026-12-01', to: '2026-12-17' });
    expect(presetPeriod('mes_anterior', '2026-12-17')).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(presetPeriod('mes_anterior', '2027-01-05')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(presetPeriod('mes_anterior', '2028-03-01')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });

  it('«Rango de fechas» keeps the dates typed, in order', () => {
    expect(presetPeriod('rango', '2026-12-01', { from: '2026-11-20', to: '2026-11-25' })).toEqual({ from: '2026-11-20', to: '2026-11-25' });
    expect(presetPeriod('rango', '2026-12-01', { from: '2026-11-25', to: '2026-11-20' })).toEqual({ from: '2026-11-20', to: '2026-11-25' });
  });
});

describe('periodLabel', () => {
  it('reads like a sentence', () => {
    expect(periodLabel({ from: '2026-12-01', to: '2026-12-01' })).toBe('1 de diciembre de 2026');
    expect(periodLabel({ from: '2026-12-01', to: '2026-12-07' })).toBe('Del 1 al 7 de diciembre de 2026');
    expect(periodLabel({ from: '2026-11-30', to: '2026-12-06' })).toBe('Del 30 de noviembre de 2026 al 6 de diciembre de 2026');
  });
});
