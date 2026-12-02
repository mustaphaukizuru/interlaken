// Words a cut placeholder should not end on («correo o…» reads broken).
const DANGLING = /[\s,;:]+(?:o|u|y|e|de|del|la|el|los|las|por|con|en|a)?$/i;

/**
 * The longest start of `text` that fits `width`, cut between words with «…»
 * (B9, live check 2026-12-02: «Buscar por nombre, matrícula, correo o gr»).
 * The full text stays the field's accessible name and its tooltip.
 */
export function fitPlaceholder(text: string, width: number, measure: (t: string) => number): string {
  if (measure(text) <= width) return text;
  const base = text.replace(/(?:…|\.\.\.)\s*$/, '');
  const words = base.split(/\s+/);
  for (let k = words.length - 1; k >= 1; k -= 1) {
    let head = words.slice(0, k).join(' ');
    while (DANGLING.test(head) && head.replace(DANGLING, '') !== head) head = head.replace(DANGLING, '');
    const candidate = `${head}…`;
    if (head && measure(candidate) <= width) return candidate;
  }
  return 'Buscar…';
}
