/**
 * The family portal's one «Recargar» (D3, live check 2026-12-02): where it
 * leads, how it looks, and why a child cannot take an online top-up (A12).
 * The components live in `TopUp.tsx`.
 */
export const TOPUP_CTA_CLASS =
  'btn-primary min-h-[44px] px-4 focus-visible:ring-2 focus-visible:ring-purple/40 print:hidden';

/** Opens Cafetería with the top-up dialog for this child (`?recarga=` with no
 *  amount opens it empty); without a child, for the child on screen. */
export function topUpHref(studentId?: number | null, amount?: number): string {
  const q = new URLSearchParams();
  if (studentId != null) q.set('hijo', String(studentId));
  q.set('recarga', amount != null ? String(amount) : '');
  return `/portal/cafeteria?${q.toString()}`;
}

export type TopUpBlock = 'inactive' | 'not_linked';

/** Why a wallet takes no online top-up (the same rule as `canTopUp`), or null. */
export function topUpBlock(b: { student: { loyverse_id?: string | null; is_active?: boolean } }): TopUpBlock | null {
  if (b.student.is_active === false) return 'inactive';
  if (!b.student.loyverse_id) return 'not_linked';
  return null;
}

export function topUpBlockText(block: TopUpBlock, name: string, staff = false): string {
  if (block === 'inactive') {
    return staff
      ? 'Recarga en línea no disponible: esta cuenta ya no está activa en el colegio. Para aclarar el saldo, contacte al colegio.'
      : `Recarga en línea no disponible: ${name} ya no está activo en el colegio. Para aclarar el saldo, contacte al colegio.`;
  }
  return staff
    ? 'Recarga en línea no disponible: la caja de cafetería aún no tiene dada de alta esta cuenta. Contacte al colegio para activarla.'
    : `Recarga en línea no disponible: la caja de cafetería aún no tiene dado de alta a ${name}. Contacte al colegio para activarla.`;
}
