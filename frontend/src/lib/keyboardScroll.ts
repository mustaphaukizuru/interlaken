/**
 * Scrolling with the keyboard when the page is not what scrolls.
 *
 * The portal and the console scroll one content column (lib/scrollRoot), so
 * the menu and the top bar stay put. A browser sends ↑ ↓, Page Up/Down, Space,
 * Home and End to whatever scrolls around the focused element, and when
 * nothing is focused, to the document. Here the document never scrolls: after
 * a page load, after signing in, or with the focus on a button of the top bar,
 * those keys did nothing at all until the person clicked inside the content
 * (owner, 2026-12-09). ScrollManager now hands them to the content column in
 * exactly those cases, and only those: wherever the browser would scroll
 * something by itself, or a control uses the key, it is left alone.
 */

/** One line of text, as browsers scroll for an arrow key. */
const LINE = 40;
/** Page keys leave a strip of the old view on screen, as browsers do. */
const PAGE = 0.875;

export type ScrollStep = { by: number } | { to: number };

/** How far a key scrolls a view `view` px tall whose last position is `max`. Null: not a scroll key. */
export function scrollStepFor(key: string, shift: boolean, view: number, max: number): ScrollStep | null {
  const page = Math.max(LINE, Math.round(view * PAGE));
  switch (key) {
    case 'ArrowDown': return shift ? null : { by: LINE };
    case 'ArrowUp': return shift ? null : { by: -LINE };
    case 'PageDown': return shift ? null : { by: page };
    case 'PageUp': return shift ? null : { by: -page };
    case ' ': return { by: shift ? -page : page };
    case 'Home': return shift ? null : { to: 0 };
    case 'End': return shift ? null : { to: Math.max(0, max) };
    default: return null;
  }
}

const FIELDS = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
/** Space presses these. */
const PRESSABLE = 'a[href], button, summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"]';
/** These move inside themselves with the arrows, Home and End. */
const WIDGETS = '[role="menu"], [role="menubar"], [role="listbox"], [role="tablist"], [role="radiogroup"], [role="grid"], [role="tree"], [role="slider"], [role="spinbutton"], [role="combobox"], [role="dialog"], video, audio';

function scrollsVertically(el: Element): boolean {
  const overflow = getComputedStyle(el).overflowY;
  return (overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight + 1;
}

export interface ScrollKeyEvent {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  target: EventTarget | null;
}

/** A scroll key nothing else has a use for: no shortcut, no dialog, no field, no control that moves with it. */
export function isFreeScrollKey(e: ScrollKeyEvent): boolean {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (document.querySelector('[aria-modal="true"]')) return false;
  const target = e.target instanceof Element ? e.target : document.body;
  if (target.closest(FIELDS) || target.closest(WIDGETS)) return false;
  return !(e.key === ' ' && target.closest(PRESSABLE));
}

/**
 * True when `root` (the content column) should take this key: the browser
 * would scroll nothing for it and no control uses it.
 */
export function shouldForwardScrollKey(e: ScrollKeyEvent, root: HTMLElement): boolean {
  if (!isFreeScrollKey(e)) return false;
  const target = e.target instanceof Element ? e.target : document.body;
  // The browser scrolls the nearest thing that scrolls around the focus: the
  // content column itself (focus inside it), the menu's list, a long panel.
  for (let el: Element | null = target; el && el !== document.documentElement; el = el.parentElement) {
    if (el === root) return false;
    if (el !== document.body && scrollsVertically(el)) return false;
  }
  return true;
}

/**
 * A list the mouse pointer is browsing (the sidebar's menu). While it is set,
 * the scroll keys move that list, as the wheel does: the pointer says where
 * the person is looking. The sidebar arms it only when the pointer MOVES over
 * it, and drops it on any click and when the pointer leaves, so after opening
 * a page from the menu the keys read the page, not the menu the pointer was
 * left on.
 */
let pointerList: HTMLElement | null = null;

export function setPointerScrollTarget(el: HTMLElement | null): void {
  pointerList = el;
}

export function pointerScrollTarget(): HTMLElement | null {
  return pointerList && pointerList.isConnected ? pointerList : null;
}
