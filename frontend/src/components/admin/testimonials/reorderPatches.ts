import type { Testimonial } from '@/services/api';

/**
 * The orders that put `rows` in this sequence with `from` moved to `to`:
 * positions 1..n, only the rows whose number changes (LIVE-CHECK 2026-12-02,
 * C22: every «Orden» input said 0, so the list order was the creation date).
 */
export function reorderPatches(rows: Pick<Testimonial, 'id' | 'order'>[], from: number, to: number): { id: number; order: number }[] {
  const next = [...rows];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next.map((t, i) => ({ id: t.id, order: i + 1 })).filter((p, i) => next[i].order !== p.order);
}
