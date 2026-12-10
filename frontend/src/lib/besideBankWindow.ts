/**
 * Where a notice of ours can sit while Banorte's payment window is open,
 * without ever touching that window.
 *
 * Banorte's lightbox is a centred box, at most 740 x 480 px, over a dark layer
 * that covers the page (its own stylesheet, read 2026-12-10: the layer is
 * `z-index: 1`, the box `z-index: 2`). Anything of ours that is `fixed` with
 * one of the app's layers sits ABOVE both. The «¿Sigue en la ventana de
 * pago?» notice was pinned to the top right corner from 1024 px up: on a
 * 1366 x 650 laptop it covered the corner of the bank's window, where its
 * close button is. A notice left in the page instead is under the dark layer
 * and cannot be read.
 *
 * So the notice goes where there is room: the margin to the right of the
 * window, else the band above it, else the band below it. With no room (most
 * phones) it stays in the page, as before: never over the bank's window.
 */

export interface Box { left: number; top: number; right: number; bottom: number }
export interface Size { w: number; h: number }

const BANK_MAX_W = 740;
const BANK_H = 480;
/** Free space kept around the notice, and between it and the bank's window. */
export const GAP = 16;
export const NOTICE_MAX_W = 320;
export const NOTICE_MIN_W = 240;

/** The bank's window as its stylesheet lays it out, for when the element cannot be found. */
export function assumedBankBox(view: Size): Box {
  const w = Math.min(BANK_MAX_W, view.w * 0.99);
  const h = Math.min(BANK_H, view.h);
  const left = (view.w - w) / 2;
  const top = Math.max(0, (view.h - h) / 2);
  return { left, top, right: left + w, bottom: top + h };
}

/** The bank's window on screen (jquery.modal: `.blocker > .modal`), or what its stylesheet says. */
export function bankWindowBox(view: Size, doc: Document = document): Box {
  const el = doc.querySelector<HTMLElement>('.blocker .modal');
  const r = el?.getBoundingClientRect();
  if (r && r.width > 40 && r.height > 40) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  return assumedBankBox(view);
}

/** The widest the notice may be in the margin right of the bank's window (0: no margin worth using). */
export function marginWidth(view: Size, bank: Box): number {
  const room = Math.floor(view.w - bank.right - 2 * GAP);
  return room >= NOTICE_MIN_W ? Math.min(NOTICE_MAX_W, room) : 0;
}

export type Spot = { place: 'margin' | 'above' | 'below'; top: number; left: number; width: number };

/**
 * `heightAt(width)` is the notice's height at that width (it wraps).
 * Null: nowhere to put it without touching the bank's window.
 */
export function noticeSpot(view: Size, bank: Box, heightAt: (width: number) => number): Spot | null {
  const side = marginWidth(view, bank);
  if (side && heightAt(side) + 2 * GAP <= view.h) {
    return { place: 'margin', top: GAP, left: Math.round(view.w - side - GAP), width: side };
  }
  const width = Math.min(NOTICE_MAX_W * 1.5, view.w - 2 * GAP);
  if (width < NOTICE_MIN_W) return null;
  const height = heightAt(width);
  const left = Math.round((view.w - width) / 2);
  if (bank.top >= height + 2 * GAP) return { place: 'above', top: GAP, left, width };
  if (view.h - bank.bottom >= height + 2 * GAP) return { place: 'below', top: Math.round(view.h - height - GAP), left, width };
  return null;
}
