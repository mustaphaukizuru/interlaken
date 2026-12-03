/** dd/mm/aaaa text <-> ISO dates for the admin date fields (B7). */

const SEG_MAX = [2, 2, 4] as const;

/** Keep digits, add a slash between day, month and year; a typed separator ends a segment early. */
export function maskDate(raw: string): string {
  let out = '';
  let seg = 0;
  let len = 0;
  for (const ch of raw) {
    if (ch >= '0' && ch <= '9') {
      if (len === SEG_MAX[seg]) {
        if (seg === 2) break;
        out += '/';
        seg += 1;
        len = 0;
      }
      out += ch;
      len += 1;
    } else if ('/-. '.includes(ch) && len > 0 && seg < 2) {
      out += '/';
      seg += 1;
      len = 0;
    }
  }
  return out;
}

/** dd/mm/aaaa (day and month may be one digit) to ISO; '' for empty; null while incomplete or impossible. */
export function parseDate(text: string): string | null {
  const t = text.trim();
  if (!t) return '';
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** ISO to dd/mm/aaaa; anything else comes back as it is. */
export function formatDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso || '';
}
