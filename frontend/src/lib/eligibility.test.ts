import { describe, it, expect } from 'vitest';
import { ageOnDec31, eligibilityGap, eligibilityHint, requiredAge } from './eligibility';

describe('eligibility (owner points C3: Maternal and Preescolar only, a minimum)', () => {
  it('maps Maternal and Preescolar to their minimum age, and nothing else', () => {
    expect(requiredAge('Maternal')).toBe(2);
    expect(requiredAge('1° Preescolar')).toBe(3);
    expect(requiredAge('Preescolar 2°')).toBe(4);
    expect(requiredAge('Preescolar 3°')).toBe(5);
    expect(requiredAge('Primaria 1°')).toBeNull();
    expect(requiredAge('2° Primaria')).toBeNull();
    expect(requiredAge('Secundaria 3°')).toBeNull();
    expect(requiredAge('')).toBeNull();
  });

  it('computes the age on 31 Dec', () => {
    const y = new Date().getFullYear();
    expect(ageOnDec31(`${y - 6}-09-30`, y)).toBe(6);
  });

  it('hints only when the child is younger than the minimum', () => {
    const y = new Date().getFullYear();
    expect(eligibilityHint(`${y - 6}-09-30`, 'Primaria 1°')).toBeNull();
    expect(eligibilityHint(`${y - 9}-03-01`, '2° Primaria')).toBeNull(); // no rule in primaria
    expect(eligibilityHint(`${y - 6}-09-30`, '1° Preescolar')).toBeNull(); // older is allowed
    expect(eligibilityHint(`${y - 3}-05-01`, '1° Preescolar')).toBeNull(); // exactly 3
    expect(eligibilityHint(`${y - 2}-05-01`, '1° Preescolar')).toBe(
      `Para 1° Preescolar el alumno debe tener al menos 3 años cumplidos al 31 de diciembre de ${y} (tendrá 2).`,
    );
    expect(eligibilityGap('2025-12-31', 'Maternal', 2027)).toBeNull(); // turns 2 on 31 Dec 2027
    expect(eligibilityGap('2026-02-01', 'Maternal', 2027)).toEqual({ grado: 'Maternal', edad: 2, anio: 2027, tiene: 1 });
  });
});
