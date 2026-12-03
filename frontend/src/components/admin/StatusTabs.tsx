import { useRef, type KeyboardEvent } from 'react';
import { useUrlFilters } from '@/hooks/useUrlFilters';
import { ChipRow } from '@/components/ui/TabStrip';
import { FilterChip } from '@/components/ui/FilterChip';

export interface StatusTabOption {
  value: string;
  label: string;
  count?: number;
}

export interface StatusTabsProps {
  /** URL param the active chip writes to (`estado`, `accion`, `tipo`, …). */
  paramKey?: string;
  options: StatusTabOption[];
  /** Label of the "no filter" chip; `null` hides it (one option is always on). */
  allLabel?: string | null;
  /** The chip that is on while the URL has no value (it keeps the URL clean when picked). */
  defaultValue?: string;
  allCount?: number;
  /** Accessible name of the group. */
  label?: string;
  className?: string;
}

/**
 * One-of-a-set filter over one URL param (Data Ops round, C6): "Todos ·
 * Pendientes 3 · Confirmadas …". Since the live check of 2026-12-02 (C2) these
 * are filter chips, not tabs: outlined, a check on the chosen one, one row that
 * scrolls instead of wrapping, and a radio group for assistive technology
 * (arrow keys move and choose, like any radio group). Choosing resets the page.
 */
export function StatusTabs({ paramKey = 'estado', options, allLabel = 'Todos', defaultValue = '', allCount, label = 'Filtrar por estado', className = '' }: StatusTabsProps) {
  const { get, set } = useUrlFilters();
  const active = get(paramKey) || defaultValue;
  const rowRef = useRef<HTMLDivElement>(null);
  const chips: StatusTabOption[] = allLabel === null ? options : [{ value: '', label: allLabel, count: allCount }, ...options];

  const select = (value: string) => set({ [paramKey]: value && value !== defaultValue ? value : null, page: null });

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const keys = ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    const items = Array.from(rowRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (i === -1) return;
    e.preventDefault();
    const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown';
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (forward ? 1 : items.length - 1)) % items.length;
    items[next]?.focus();
    select(chips[next].value);
  };

  return (
    <div ref={rowRef} className={className || undefined}>
      <ChipRow label={label} activeKey={active}>
        {chips.map((c) => {
          const on = active === c.value;
          return (
            <FilterChip
              key={c.value || '__all'}
              on={on}
              count={c.count}
              tabIndex={on ? 0 : -1}
              onClick={() => select(c.value)}
              onKeyDown={onKeyDown}
            >
              {c.label}
            </FilterChip>
          );
        })}
      </ChipRow>
    </div>
  );
}

export default StatusTabs;
