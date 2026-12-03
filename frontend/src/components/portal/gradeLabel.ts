/**
 * The one way the family portal writes a child's grade (D10, live check
 * 2026-12-02): «2° Primaria · Grupo A». The API sends the grade and the group
 * apart; pages used to join them three ways («2° Primaria · A», «2° Primaria A»,
 * «2° Primaria · Grupo A»).
 */
export function gradeLine(grade?: string | null, group?: string | null): string {
  const g = (grade ?? '').trim();
  const gr = (group ?? '').trim();
  return [g, gr && `Grupo ${gr}`].filter(Boolean).join(' · ');
}

/** A staff cafetería account shows its puesto instead of a grade. */
export function holderLine(s: {
  tipo?: string | null; puesto_label?: string | null; grade?: string | null; group?: string | null;
}): string {
  if (s.tipo === 'personal') return s.puesto_label || 'Personal del colegio';
  return gradeLine(s.grade, s.group);
}
