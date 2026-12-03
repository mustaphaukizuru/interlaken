import { describe, expect, it } from 'vitest';
import { longDate, shortDate, shortDateTime, shortTime } from './tableFormat';

// C25 (live check 2026-12-02): one date and time format across the console.
describe('tableFormat', () => {
  it('dates read «2 dic 2026», a date-only value never moves a day', () => {
    expect(shortDate('2026-12-02')).toBe('2 dic 2026');
    expect(shortDate(new Date(2026, 11, 2, 23, 59))).toBe('2 dic 2026');
  });

  it('times are 24-hour «13:23», never «01:23 p.m.»', () => {
    const afternoon = new Date(2026, 11, 2, 13, 23);
    expect(shortTime(afternoon)).toBe('13:23');
    expect(shortDateTime(afternoon)).toBe('2 dic 2026, 13:23');
    expect(shortDateTime(afternoon)).not.toMatch(/[ap]\.\s?m\./);
    expect(shortTime(new Date(2026, 11, 2, 7, 5))).toBe('07:05');
    expect(shortTime(new Date(2026, 11, 2, 0, 30))).toBe('00:30');
  });

  it('long dates for sentences', () => {
    expect(longDate('2026-12-02')).toBe('2 de diciembre de 2026');
  });

  it('empty or invalid input gives an empty string (the table shows its dash)', () => {
    for (const fn of [shortDate, shortDateTime, shortTime, longDate]) {
      expect(fn(null)).toBe('');
      expect(fn(undefined)).toBe('');
      expect(fn('')).toBe('');
      expect(fn('no es fecha')).toBe('');
    }
  });
});
