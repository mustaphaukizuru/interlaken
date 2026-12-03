import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface Props {
  /** Accessible name of the tab list. */
  label: string;
  /** Changes when another tab is chosen: the strip brings that tab into view. */
  activeKey?: string;
  /** Classes on the outer box (borders, margins). */
  className?: string;
  /** Classes on the scrolling tab list (gap, padding, background). */
  listClassName?: string;
  children: ReactNode;
}

/**
 * One row of tabs that never wraps and never hides a tab without saying so
 * (A7/B15, live check 2026-12-02: Cafetería put «Clientes Loyverse» alone on a
 * second row at iPad width and hid the active tab off-screen on phones).
 *
 * The list scrolls sideways; a fade at an edge says there is more that way,
 * and on pointer devices a small arrow there scrolls it. The selected tab
 * (`aria-selected="true"`) is brought into view whenever `activeKey` changes.
 */
export function TabStrip({ label, activeKey, className = '', listClassName = '', children }: Props) {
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

  // Centre the selected tab in the strip (only the strip scrolls, never the page).
  useEffect(() => {
    const list = listRef.current;
    const tab = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !tab || list.scrollWidth <= list.clientWidth) return;
    const left = tab.offsetLeft - list.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    list.scrollTo?.({ left: Math.max(0, left), behavior: reduce ? 'auto' : 'smooth' });
  }, [activeKey]);

  const nudge = (dir: -1 | 1) => {
    const list = listRef.current;
    if (list) list.scrollBy?.({ left: dir * Math.max(120, list.clientWidth * 0.6), behavior: 'smooth' });
  };

  return (
    <div ref={boxRef} className={`tab-strip relative ${className}`.trim()}>
      <div ref={listRef} role="tablist" aria-label={label} className={`scrollbar-none flex overflow-x-auto ${listClassName}`.trim()}>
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

export default TabStrip;
