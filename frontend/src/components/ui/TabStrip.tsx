import { forwardRef, useEffect, useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';

interface Props {
  /** Accessible name of the tab list. */
  label: string;
  /** Changes when another tab is chosen: the strip brings that tab into view. */
  activeKey?: string;
  /** Classes on the outer box (margins). The underline under the row is built in. */
  className?: string;
  /** Classes on the scrolling tab list (gap, padding). */
  listClassName?: string;
  children: ReactNode;
}

interface RowProps extends Props {
  role: 'tablist' | 'radiogroup' | 'group';
}

/**
 * One row that never wraps and never hides an item without saying so (A7/B15,
 * live check 2026-12-02: Cafetería put «Clientes Loyverse» alone on a second
 * row at iPad width and hid the active tab off-screen on phones).
 *
 * The list scrolls sideways; a fade at an edge says there is more that way,
 * and on pointer devices a small arrow there scrolls it. The chosen item
 * (`aria-selected`, `aria-checked` or `aria-pressed` true) is brought into
 * view whenever `activeKey` changes.
 */
function ScrollRow({ role, label, activeKey, className = '', listClassName = '', children }: RowProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const list = listRef.current;
    if (!box || !list) return;
    const measure = () => {
      const max = list.scrollWidth - list.clientWidth;
      box.toggleAttribute('data-more-left', list.scrollLeft > 1);
      box.toggleAttribute('data-more-right', list.scrollLeft < max - 1);
    };
    measure();
    list.addEventListener('scroll', measure, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(list);
    return () => {
      list.removeEventListener('scroll', measure);
      ro?.disconnect();
    };
  }, []);

  // Centre the chosen item in the row (only the row scrolls, never the page).
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>('[aria-selected="true"], [aria-checked="true"], [aria-pressed="true"]');
    if (!list || !item || list.scrollWidth <= list.clientWidth) return;
    const left = item.offsetLeft - list.offsetLeft - (list.clientWidth - item.offsetWidth) / 2;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    list.scrollTo?.({ left: Math.max(0, left), behavior: reduce ? 'auto' : 'smooth' });
  }, [activeKey]);

  const nudge = (dir: -1 | 1) => {
    const list = listRef.current;
    if (list) list.scrollBy?.({ left: dir * Math.max(120, list.clientWidth * 0.6), behavior: 'smooth' });
  };

  return (
    <div ref={boxRef} className={`tab-strip relative ${className}`.trim()}>
      <div ref={listRef} role={role} aria-label={label} className={`tab-strip__list scrollbar-none flex overflow-x-auto ${listClassName}`.trim()}>
        {children}
      </div>
      {/* Pointer help only: keyboard users move with Tab and the list follows focus. */}
      <button type="button" tabIndex={-1} aria-hidden="true" onClick={() => nudge(-1)} className="tab-strip__arrow tab-strip__arrow--left">
        <ChevronLeft size={16} />
      </button>
      <button type="button" tabIndex={-1} aria-hidden="true" onClick={() => nudge(1)} className="tab-strip__arrow tab-strip__arrow--right">
        <ChevronRight size={16} />
      </button>
    </div>
  );
}

/**
 * Navigation between the sections of one page (C2, live check 2026-12-02:
 * the console had four tab styles, and the filter chips looked exactly like
 * the pill tabs). Tabs are always this: a row of labels on a hairline, the
 * chosen one underlined in purple (`Tab`). Filters are `ChipRow` + `FilterChip`.
 */
export function TabStrip({ className = '', listClassName = '', ...props }: Props) {
  return <ScrollRow role="tablist" className={`tab-strip--line ${className}`.trim()} listClassName={`gap-1 ${listClassName}`.trim()} {...props} />;
}

/**
 * A row of filter chips (`FilterChip`) on one line that scrolls, like the
 * tabs (C2: at iPad width the Movimientos types left «Ajuste» alone on a
 * second row). `radiogroup` when exactly one chip is on (StatusTabs),
 * `group` for independent toggles.
 */
export function ChipRow({ kind = 'radiogroup', listClassName = '', ...props }: Props & { kind?: 'radiogroup' | 'group' }) {
  return <ScrollRow role={kind} listClassName={`gap-2 p-0.5 ${listClassName}`.trim()} {...props} />;
}

interface TabProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  selected: boolean;
  icon?: LucideIcon;
}

/** One tab of a `TabStrip`: the shared underline style (index.css `.tab`). */
export const Tab = forwardRef<HTMLButtonElement, TabProps>(({ selected, icon: Icon, className = '', children, ...props }, ref) => (
  <button ref={ref} type="button" role="tab" aria-selected={selected} className={`tab ${className}`.trim()} {...props}>
    {Icon && <Icon size={16} aria-hidden="true" className="shrink-0" />}
    {children}
  </button>
));
Tab.displayName = 'Tab';

export default TabStrip;
