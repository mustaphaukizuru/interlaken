import { createContext, useContext, useEffect, type ReactNode } from 'react';

/**
 * The table's own controls (columns, density, «Seleccionar varios») offered to
 * the toolbar a DataTable renders. On phones the FilterBar puts them in its
 * first row, next to the search and «Filtros», instead of the table giving
 * them a row of their own (B8, live check 2026-12-02). A toolbar that takes
 * them calls `claim`; while claimed, the DataTable does not render them.
 */
export interface TableToolbarSlotValue {
  node: ReactNode;
  claim: () => () => void;
}

export const TableToolbarSlot = createContext<TableToolbarSlotValue | null>(null);

/** Take the table controls while `active`; returns them (or null). */
export function useTableToolbarSlot(active: boolean): ReactNode {
  const slot = useContext(TableToolbarSlot);
  const claim = slot?.claim;
  useEffect(() => (active && claim ? claim() : undefined), [active, claim]);
  return active && slot ? slot.node : null;
}
