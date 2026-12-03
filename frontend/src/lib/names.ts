/**
 * names.ts: how a person's name is SHOWN in the console lists (C26, live
 * check 2026-12-02: «ARMANDO», «alexander de alba maya», «Rene PErez», as
 * typed). Display only: the stored name never changes, and an edit form
 * always gets the name as it is.
 *
 * Conservative on purpose:
 * - a name typed all in capitals or all in small letters is set in title
 *   case, with the Spanish particles (de, del, la, las, los, y, e) in small
 *   letters after the first word;
 * - in a name that already mixes cases, only words that are clearly wrong
 *   change: a word all in capitals («PÉREZ»), all in small letters
 *   («perez»), or with stray capitals at its start («PErez», «pErez»).
 *   «McDonald», «DeLeón», «O'Neil» and «María-José» stay as typed;
 * - roman numerals (II, III, IV) and one-letter initials stay as they are;
 * - an email address is returned untouched.
 */

const PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e']);
const ROMAN = /^(?:i{1,3}|iv|vi{0,3}|ix|x{1,3})$/i;
const LOCALE = 'es-MX';

const lower = (s: string) => s.toLocaleLowerCase(LOCALE);
const upper = (s: string) => s.toLocaleUpperCase(LOCALE);
const hasLetters = (s: string) => lower(s) !== upper(s);
const isAllUpper = (s: string) => hasLetters(s) && s === upper(s);
const isAllLower = (s: string) => hasLetters(s) && s === lower(s);

/** «MARÍA-JOSÉ» → «María-José», «o'neil» → «O'Neil»: each part after - or ' starts with a capital. */
function titleWord(word: string): string {
  return word
    .split(/([-'’])/)
    .map((part) => (/^[-'’]$/.test(part) || !part ? part : upper(part.charAt(0)) + lower(part.slice(1))))
    .join('');
}

/** «PErez», «GOnzalez», «pErez»: stray capitals at the start of a word, not «McDonald» or «DeLeón». */
const STRAY_CAPS = /^(?:\p{Lu}{2,}\p{Ll}|\p{Ll}+\p{Lu})/u;

function fixWord(word: string, index: number, wholeName: 'upper' | 'lower' | 'mixed'): string {
  const bare = word.replace(/[.,]/g, '');
  if (ROMAN.test(bare) && bare.length > 1 && index > 0) return upper(word);
  if (index > 0 && PARTICLES.has(lower(word))) {
    // «DE LA CRUZ» → «de la Cruz»; a particle already in title case («De») is left as typed.
    return wholeName !== 'mixed' || isAllUpper(word) || isAllLower(word) ? lower(word) : word;
  }
  if (wholeName !== 'mixed') return titleWord(word);
  if (bare.length <= 1) return word; // an initial («J.»)
  if (isAllUpper(word) || isAllLower(word) || STRAY_CAPS.test(word)) return titleWord(word);
  return word;
}

/** The name as the console lists show it; see the module note. `''` for empty input. */
export function displayName(name: string | null | undefined): string {
  if (!name) return '';
  const text = name.trim().replace(/\s+/g, ' ');
  if (!text || text.includes('@') || !hasLetters(text)) return text;
  const whole = isAllUpper(text) ? 'upper' : isAllLower(text) ? 'lower' : 'mixed';
  return text.split(' ').map((w, i) => fixWord(w, i, whole)).join(' ');
}

export default displayName;
