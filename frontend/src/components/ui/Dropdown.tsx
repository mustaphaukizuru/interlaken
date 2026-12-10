import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/** Gap kept between an open panel and the screen edges (px). */
const EDGE = 12;

interface DropdownProps {
  /** Renders the trigger button; receives current open state + a toggle handler. */
  trigger: (args: { open: boolean; toggle: () => void }) => ReactNode;
  /** Panel body; receives a close handler for menu items to call on select. */
  children: (args: { close: () => void }) => ReactNode;
  /** Which edge of the panel aligns to the trigger. Default 'right'. */
  align?: 'left' | 'right';
  /** Preferred panel width (px); capped to the viewport so it never overflows on phones. */
  width?: number;
}

/** What the arrows walk: the menu's items, or every link, button and checkbox of a plain panel. */
function entriesOf(panel: HTMLElement): HTMLElement[] {
  const menu = panel.querySelector('[role="menu"]');
  const found = menu
    ? menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')
    : panel.querySelectorAll<HTMLElement>('a[href], button, input[type="checkbox"]');
  return Array.from(found).filter((el) => !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true');
}

const TYPING = 'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]), textarea, select, [contenteditable="true"]';

/**
 * Lightweight headless popover for header menus (notifications, account).
 * Handles outside-click, Escape, and viewport-safe width — no external dep.
 * Plain popover semantics: the trigger carries `aria-expanded` +
 * `aria-haspopup="true"` (set by the caller); the panel itself has no ARIA
 * role. Escape and outside-click both close and return focus to the trigger.
 *
 * Keyboard (2026-12-10: the arrows did nothing in «Exportar» and «Crear»):
 * ↑ ↓ move through the panel's entries and wrap, Home and End reach its
 * ends, ↓ on the trigger steps into the panel. A panel that holds a
 * `role="menu"` is a menu: its first entry takes the focus when it opens.
 * A field inside a panel keeps its own keys.
 */
export function Dropdown({ trigger, children, align = 'right', width = 320 }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Keep the panel on screen: anchored to its trigger, but shifted sideways
  // when that edge would cross the viewport (a «+» button that sits left of
  // the bell on a 375 px phone pushed a 280 px menu 17 px off-screen). Uses the
  // `translate` property so the open animation's `transform` is untouched.
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!open || !el) return;
    const place = () => {
      el.style.translate = '';
      const r = el.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const shift = r.left < EDGE ? EDGE - r.left : r.right > vw - EDGE ? vw - EDGE - r.right : 0;
      if (shift) el.style.translate = `${Math.round(shift)}px 0`;
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // The trigger is the first button inside the wrapper (the panel renders after it).
    const focusTrigger = () => ref.current?.querySelector<HTMLElement>('button')?.focus();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        focusTrigger();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        focusTrigger();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
      const panel = panelRef.current;
      const active = document.activeElement as HTMLElement | null;
      // Only with the focus on the trigger or in the panel, and never from a field.
      if (!panel || !active || !ref.current?.contains(active) || active.matches(TYPING)) return;
      const entries = entriesOf(panel);
      if (!entries.length) return;
      const at = entries.indexOf(active);
      if (at < 0) {
        // Some other control of the panel keeps its keys; on the trigger, Home and End belong to the page.
        if (panel.contains(active) || e.key === 'Home' || e.key === 'End') return;
      }
      const last = entries.length - 1;
      const next = e.key === 'Home' ? 0
        : e.key === 'End' ? last
        : e.key === 'ArrowDown' ? (at < 0 ? 0 : (at + 1) % entries.length)
        : at < 0 ? last : (at - 1 + entries.length) % entries.length;
      e.preventDefault();
      entries[next]?.focus();
    };
    // A menu starts on its first entry, like the row menus.
    if (panelRef.current?.querySelector('[role="menu"]')) entriesOf(panelRef.current)[0]?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen((v) => !v) })}
      {open && (
        <div
          ref={panelRef}
          style={{ width: `min(${width}px, calc(100vw - ${EDGE * 2}px))` }}
          className={`absolute top-[calc(100%+10px)] z-dropdown origin-top animate-[dropdown-in_0.16s_ease-out] overflow-hidden rounded-md bg-white shadow-raised ${ align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {children({ close: () => setOpen(false) })}
        </div>
      )}
    </div>
  );
}

export default Dropdown;
