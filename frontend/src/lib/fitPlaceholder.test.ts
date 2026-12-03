import { describe, expect, it } from 'vitest';
import { fitPlaceholder } from './fitPlaceholder';

// 8 px per character is enough to test where the cut falls.
const measure = (t: string) => t.length * 8;

describe('fitPlaceholder (B9)', () => {
  it('keeps a placeholder that fits', () => {
    expect(fitPlaceholder('Buscar…', 200, measure)).toBe('Buscar…');
  });

  it('cuts between words, never on «o» or a comma', () => {
    const text = 'Buscar por nombre, matrícula, correo o grado…';
    const out = fitPlaceholder(text, 38 * 8, measure);
    expect(out).toBe('Buscar por nombre, matrícula, correo…');
    expect(fitPlaceholder(text, 20 * 8, measure)).toBe('Buscar por nombre…');
  });

  it('falls back to «Buscar…» when nothing fits', () => {
    expect(fitPlaceholder('Escanee la credencial', 5 * 8, measure)).toBe('Buscar…');
  });
});
