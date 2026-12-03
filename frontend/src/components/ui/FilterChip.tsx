import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { Check } from 'lucide-react';

interface FilterChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role'> {
  /** The chip is applied. */
  on: boolean;
  /**
   * `radio`: one of a set where exactly one is on (inside a `ChipRow`, the
   * StatusTabs filters, a report period). `toggle`: a filter that turns on
   * and off by itself (`aria-pressed`).
   */
  kind?: 'radio' | 'toggle';
  /** How many records the chip would show. */
  count?: number;
}

/**
 * A filter, never a tab (C2, live check 2026-12-02: the filter chips looked
 * exactly like the pill tabs, so staff could not tell «show me only these»
 * from «go to another section»). Outlined, with a check while it is on; tabs
 * are an underlined row (`TabStrip`).
 */
export const FilterChip = forwardRef<HTMLButtonElement, FilterChipProps>(
  ({ on, kind = 'radio', count, className = '', children, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      role={kind === 'radio' ? 'radio' : undefined}
      aria-checked={kind === 'radio' ? on : undefined}
      aria-pressed={kind === 'toggle' ? on : undefined}
      data-on={on || undefined}
      className={`filter-chip ${className}`.trim()}
      {...props}
    >
      {on && <Check size={15} strokeWidth={2.5} aria-hidden="true" className="-ml-0.5 shrink-0" />}
      {children}
      {/* The space is for the accessible name («Crear 2»); between flex items it takes no room. */}
      {count !== undefined && <>{' '}<span className="filter-chip__count">{count.toLocaleString('es-MX')}</span></>}
    </button>
  ),
);
FilterChip.displayName = 'FilterChip';

export default FilterChip;
