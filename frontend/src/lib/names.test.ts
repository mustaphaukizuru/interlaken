import { describe, expect, it } from 'vitest';
import { displayName } from './names';

describe('displayName (C26: display capitalisation of person names)', () => {
  it('sets a name typed all in capitals in title case', () => {
    expect(displayName('ARMANDO')).toBe('Armando');
    expect(displayName('MARÍA JOSÉ GARCÍA LÓPEZ')).toBe('María José García López');
    expect(displayName('ÑOÑO IBÁÑEZ')).toBe('Ñoño Ibáñez');
  });

  it('sets a name typed all in small letters in title case, particles in small letters', () => {
    expect(displayName('alexander de alba maya')).toBe('Alexander de Alba Maya');
    expect(displayName('juan de la cruz y lópez')).toBe('Juan de la Cruz y López');
    expect(displayName('ANA DEL RÍO DE LOS SANTOS')).toBe('Ana del Río de los Santos');
  });

  it('fixes only the clearly wrong words of a mixed name', () => {
    expect(displayName('Rene PErez')).toBe('Rene Perez');
    expect(displayName('Rene pErez')).toBe('Rene Perez');
    expect(displayName('Rene perez')).toBe('Rene Perez');
    expect(displayName('Rene PÉREZ')).toBe('Rene Pérez');
    expect(displayName('Juan DE LA Cruz')).toBe('Juan de la Cruz');
  });

  it('leaves names that are already fine, and real inner capitals, alone', () => {
    expect(displayName('María Fernanda López')).toBe('María Fernanda López');
    expect(displayName('Ronald McDonald')).toBe('Ronald McDonald');
    expect(displayName('Ana DeLeón')).toBe('Ana DeLeón');
    expect(displayName('Juan De la Fuente')).toBe('Juan De la Fuente');
    expect(displayName("Liam O'Neil")).toBe("Liam O'Neil");
  });

  it('handles hyphens, apostrophes, initials and roman numerals', () => {
    expect(displayName('MARÍA-JOSÉ PÉREZ')).toBe('María-José Pérez');
    expect(displayName("liam o'neil")).toBe("Liam O'Neil");
    expect(displayName('Juan J. Pérez')).toBe('Juan J. Pérez');
    expect(displayName('CARLOS SLIM III')).toBe('Carlos Slim III');
  });

  it('never touches an email or an empty value, and tidies spaces', () => {
    expect(displayName('MAMA.LOPEZ@Demo.mx')).toBe('MAMA.LOPEZ@Demo.mx');
    expect(displayName('')).toBe('');
    expect(displayName(null)).toBe('');
    expect(displayName(undefined)).toBe('');
    expect(displayName('  ana   LÓPEZ  ')).toBe('Ana López');
    expect(displayName('—')).toBe('—');
  });

  it('keeps a particle that starts the name capitalised', () => {
    expect(displayName('DE LA ROSA MARTÍNEZ')).toBe('De la Rosa Martínez');
  });
});
