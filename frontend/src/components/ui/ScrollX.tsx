import { useLayoutEffect, useRef, type ReactNode } from 'react';

/**
 * A box that scrolls sideways and says so: the same edge shade as the admin
 * tables (`.admin-table-frame`, A6) wherever more of its content is hidden.
 * For report tables that keep a minimum width on phones (Ingresos).
 */
export function ScrollX({ children, className = '', innerClassName = '', label }: {
  children: ReactNode;
  className?: string;
  innerClassName?: string;
  /** Names the scroll area and lets the keyboard reach it (A10: arrow keys
   *  scroll a focused box; without a tab stop a keyboard user could not). */
  label?: string;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const box = boxRef.current;
    if (!frame || !box) return;
    const edges = () => {
      const max = box.scrollWidth - box.clientWidth;
      frame.toggleAttribute('data-more-left', box.scrollLeft > 1);
      frame.toggleAttribute('data-more-right', box.scrollLeft < max - 1);
    };
    edges();
    box.addEventListener('scroll', edges, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(edges) : null;
    ro?.observe(box);
    if (box.firstElementChild) ro?.observe(box.firstElementChild);
    return () => {
      box.removeEventListener('scroll', edges);
      ro?.disconnect();
    };
  }, []);
  return (
    <div ref={frameRef} className={`scroll-x-frame relative ${className}`.trim()}>
      <div
        ref={boxRef}
        className={`overflow-x-auto ${label ? 'rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-purple/40' : ''} ${innerClassName}`.trim()}
        {...(label ? { tabIndex: 0, role: 'region', 'aria-label': label } : {})}
      >
        {children}
      </div>
    </div>
  );
}

export default ScrollX;
