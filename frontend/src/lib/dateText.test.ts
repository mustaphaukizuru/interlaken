import { describe, expect, it } from 'vitest';
import { formatDate, maskDate, parseDate } from './dateText';

describe('dd/mm/aaaa date text (B7)', () => {
  it('masks digits into day/month/year and honours a typed separator', () => {
    expect(maskDate('01122026')).toBe('01/12/2026');
    expect(maskDate('1/12/2026')).toBe('1/12/2026');
    expect(maskDate('01-12-2026')).toBe('01/12/2026');
    expect(maskDate('0112')).toBe('01/12');
    expect(maskDate('01/12/20261')).toBe('01/12/2026');
    expect(maskDate('ab')).toBe('');
  });

  it('parses complete, real dates to ISO and refuses the rest', () => {
    expect(parseDate('01/12/2026')).toBe('2026-12-01');
    expect(parseDate('1/2/2027')).toBe('2027-02-01');
    expect(parseDate('')).toBe('');
    expect(parseDate('31/02/2026')).toBeNull();
    expect(parseDate('01/12')).toBeNull();
  });

  it('formats ISO as dd/mm/aaaa', () => {
    expect(formatDate('2026-12-01')).toBe('01/12/2026');
    expect(formatDate('')).toBe('');
  });
});
