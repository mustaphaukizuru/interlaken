/**
 * Counts that agree in number («1 compra», «3 compras»). The console used to
 * write «3 compra(s)»: Spanish has no neutral form and the «(s)» reads as a
 * form letter. Mirrors backend/apps/core/plurals.py `count`.
 */

/** The word for `n`: `one` when n is 1, else `many`. */
export function pluralWord(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** «1 compra nueva», «1,250 compras nuevas» (es-MX thousands). */
export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('es-MX')} ${pluralWord(n, one, many)}`;
}

/** Plural nouns whose singular is not «drop the final s» or a rule below. */
const SINGULAR: Record<string, string> = {
  imágenes: 'imagen',
  meses: 'mes',
};

/**
 * The singular of a console list noun («alumnos» → «alumno», «solicitudes» →
 * «solicitud», «inscripciones» → «inscripción», «imágenes» → «imagen»), so a
 * list can say «1 alumno» from the plural it already names its pager with
 * (C25). One word only: pass both forms for anything longer.
 */
export function singularOf(many: string): string {
  const word = many.trim();
  if (SINGULAR[word]) return SINGULAR[word];
  if (/iones$/.test(word)) return `${word.slice(0, -5)}ión`;
  if (/udes$/.test(word)) return word.slice(0, -2);
  if (/s$/.test(word)) return word.slice(0, -1);
  return word;
}
