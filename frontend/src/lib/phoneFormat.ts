/**
 * One way to show a Mexican phone number in the console (LIVE-CHECK
 * 2026-12-02, C30): Ajustes showed the same school number three ways
 * («(55) 5379-1188», «+525553791188», «5215553791188»), so staff could not
 * tell what each field wanted. Every field now shows «(55) 5379-1188» and
 * accepts any of those shapes; on save each one is stored the way its use
 * needs it (a tel: link, a wa.me link).
 */

/** Area codes written with two digits (CDMX and metro area, Guadalajara, Monterrey). */
const TWO_DIGIT_AREAS = new Set(['55', '56', '33', '81']);

/** The 10-digit national number inside any of the usual shapes, or null when it is not a Mexican number. */
export function mxNational(value: string | null | undefined): string | null {
  const d = (value ?? '').replace(/\D/g, '');
  if (d.length === 10) return d;
  if (d.length === 12 && d.startsWith('52')) return d.slice(2);
  if (d.length === 13 && d.startsWith('521')) return d.slice(3);
  return null;
}

/** «(55) 5379-1188» / «(222) 123-4567»; anything else (foreign, incomplete) is returned as it is. */
export function formatMxPhone(value: string | null | undefined): string {
  const n = mxNational(value);
  if (!n) return value ?? '';
  return TWO_DIGIT_AREAS.has(n.slice(0, 2))
    ? `(${n.slice(0, 2)}) ${n.slice(2, 6)}-${n.slice(6)}`
    : `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`;
}

/** The dialled number (tel: link): «+525553791188». Not a Mexican number: kept as typed. */
export function toDialNumber(value: string): string {
  const n = mxNational(value);
  return n ? `+52${n}` : value.trim();
}

/**
 * The wa.me number: digits only, «5215553791188» (the shape the school has
 * always saved). The same number as `saved` keeps the saved value exactly.
 */
export function toWhatsAppNumber(value: string, saved?: string | null): string {
  const n = mxNational(value);
  if (!n) return value.trim();
  if (saved && mxNational(saved) === n) return saved;
  return `521${n}`;
}
