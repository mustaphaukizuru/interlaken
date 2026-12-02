/**
 * Live check 12-02: colours that read on the dark bands (A9), AA faces under
 * white digits (A9) and time ranges that never split over two lines (E17).
 */
import { describe, expect, it } from 'vitest';
import { cmsColorOnDark, cmsSolidFace, keepTimesTogether } from './runtime';

describe('cmsColorOnDark', () => {
  it('swaps the deep purples for the light twin and keeps the rest', () => {
    expect(cmsColorOnDark('var(--purple-mid)')).toBe('var(--purple-on-dark)');
    expect(cmsColorOnDark('var(--purple)')).toBe('var(--purple-on-dark)');
    expect(cmsColorOnDark('var(--green)')).toBe('var(--green)');
    expect(cmsColorOnDark('#ff0000')).toBe('#ff0000');
    expect(cmsColorOnDark(undefined)).toBe('var(--purple-on-dark)');
  });
});

describe('cmsSolidFace', () => {
  it('gives the wordmark greens their AA face under white text', () => {
    expect(cmsSolidFace('var(--green)')).toBe('var(--green-strong)');
    expect(cmsSolidFace('var(--green-mid)')).toBe('var(--green-strong)');
    expect(cmsSolidFace('var(--pink)')).toBe('var(--pink)');
  });
});

describe('keepTimesTogether', () => {
  it('joins a time range with non-breaking spaces', () => {
    expect(keepTimesTogether('Lunes a Viernes 7:30 - 15:00')).toBe('Lunes a Viernes 7:30 - 15:00');
    expect(keepTimesTogether('8:00 – 14:30 h')).toBe('8:00 – 14:30 h');
    expect(keepTimesTogether('8:00–14:30 h')).toBe('8:00–⁠14:30 h');
    expect(keepTimesTogether('7-15')).toBe('7-15');
  });

  it('leaves text without a range alone', () => {
    expect(keepTimesTogether('Lunes a Viernes')).toBe('Lunes a Viernes');
    expect(keepTimesTogether('')).toBe('');
  });
});
