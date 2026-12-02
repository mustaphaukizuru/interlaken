/**
 * eligibility.ts — mirror of backend apps/admissions/eligibility.py.
 *
 * Only Maternal and Preescolar have an age rule, and it is a MINIMUM (owner
 * points C3, 2026-12-01): by 31 December of the cycle's first year the child
 * must have turned 2 (Maternal), 3, 4 or 5 (1°, 2°, 3° Preescolar). An older
 * child is allowed; Primaria and Secundaria have no age rule.
 */
const MATERNAL_AGE = 2;
const PREESCOLAR_BASE = 2; // 1° Preescolar = 3, 2° = 4, 3° = 5

/** Minimum age for a grade label; null for Primaria, Secundaria or an unknown grade. */
export function requiredAge(grade: string): number | null {
  const g = (grade || '').toLowerCase();
  if (g.includes('maternal')) return MATERNAL_AGE;
  if (g.includes('preescolar')) return PREESCOLAR_BASE + Number(/([1-3])/.exec(g)?.[1] ?? 1);
  return null;
}

export function ageOnDec31(dobIso: string, year = new Date().getFullYear()): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dobIso || '');
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const before = mo < 12 || (mo === 12 && d <= 31);
  return year - y - (before ? 0 : 1);
}

/** Null when the child may apply (or unknown); otherwise the facts the hint under the grade states. */
export function eligibilityGap(dobIso: string, grade: string, year = new Date().getFullYear()): { grado: string; edad: number; anio: number; tiene: number } | null {
  const need = requiredAge(grade);
  const have = ageOnDec31(dobIso, year);
  if (need === null || have === null || have >= need) return null;
  return { grado: grade, edad: need, anio: year, tiene: have };
}

/** Null when the child may apply (or unknown); otherwise the Spanish hint shown under the grade. */
export function eligibilityHint(dobIso: string, grade: string): string | null {
  const gap = eligibilityGap(dobIso, grade);
  return gap && `Para ${gap.grado} el alumno debe tener al menos ${gap.edad} años cumplidos al 31 de diciembre de ${gap.anio} (tendrá ${gap.tiene}).`;
}
