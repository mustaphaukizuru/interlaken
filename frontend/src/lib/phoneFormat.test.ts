import { describe, it, expect } from 'vitest';
import { formatMxPhone, mxNational, toDialNumber, toWhatsAppNumber } from './phoneFormat';

describe('phoneFormat (C30: one format for every phone)', () => {
  it('reads the 10-digit number inside every saved shape', () => {
    expect(mxNational('(55) 5379-1188')).toBe('5553791188');
    expect(mxNational('+525553791188')).toBe('5553791188');
    expect(mxNational('5215553791188')).toBe('5553791188');
    expect(mxNational('52 155 ext')).toBeNull();
    expect(mxNational('')).toBeNull();
  });

  it('shows them all as «(55) 5379-1188»', () => {
    expect(formatMxPhone('+525553791188')).toBe('(55) 5379-1188');
    expect(formatMxPhone('5215553791188')).toBe('(55) 5379-1188');
    expect(formatMxPhone('2221234567')).toBe('(222) 123-4567');
    // Not a Mexican number (or a legacy value): left as it is.
    expect(formatMxPhone('+1 415 555 0100')).toBe('+1 415 555 0100');
    expect(formatMxPhone(undefined)).toBe('');
  });

  it('stores the dialled number with +52', () => {
    expect(toDialNumber('(55) 1234-5678')).toBe('+525512345678');
    expect(toDialNumber(' +1 415 555 0100 ')).toBe('+1 415 555 0100');
  });

  it('stores WhatsApp as digits and keeps the saved value for the same number', () => {
    expect(toWhatsAppNumber('55 1234 5678')).toBe('5215512345678');
    expect(toWhatsAppNumber('(55) 5379-1188', '5215553791188')).toBe('5215553791188');
    expect(toWhatsAppNumber('(55) 5379-1188', '525553791188')).toBe('525553791188');
  });
});
