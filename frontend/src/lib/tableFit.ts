/**
 * «Fit to the box» for DataTable (A6, live check 2026-12-02): when the table is
 * wider than its box the low-priority columns leave, and they come back when
 * there is room again.
 *
 * The room is not independent of the answer. With the low columns the rows are
 * taller, so the page may need a scroll bar, and the scroll bar takes its width
 * from the box. On 2026-12-09 that made «Usuarios» change between both states
 * without end at one window size: with the columns the bar appeared and they no
 * longer fitted, without them the bar left and they fitted again. React stops
 * such a loop with «Maximum update depth exceeded», and the whole page fell.
 *
 * Two rules end it, whatever the cause of the feedback:
 *  - the columns come back only with FIT_SLACK px to spare, more than any
 *    scroll bar takes;
 *  - if they leave again right after coming back, the room seen then was not
 *    enough: it becomes the floor. Every bounce raises the bar, so the changes
 *    stop after one.
 */

/** Spare room the columns need to come back: wider than a classic scroll bar (17 px). */
export const FIT_SLACK = 24;

/** Leaving this soon after coming back is a bounce, not a person resizing the window. */
export const BOUNCE_MS = 400;

export interface FitMemory {
  /** Width the table needed with every column, when they last left. */
  needed: number;
  /** Room that was already tried and was not enough. */
  floor: number;
  /** When, and with how much room, the columns last came back. */
  grewAt: number;
  grewAvail: number;
}

export const newFitMemory = (): FitMemory => ({ needed: 0, floor: 0, grewAt: Number.NEGATIVE_INFINITY, grewAvail: 0 });

export interface FitMeasure {
  /** The low columns are out now. */
  squeezed: boolean;
  /** A low column is on screen and could still make room. */
  canSqueeze: boolean;
  /** Width of the box (px). */
  avail: number;
  /** Width of the table as laid out (px). */
  width: number;
  /** `performance.now()`. */
  now: number;
}

/** What to do after a measure: take the low columns out, bring them back, or nothing. Updates `memory`. */
export function decideFit(memory: FitMemory, m: FitMeasure): 'squeeze' | 'grow' | null {
  if (!m.squeezed) {
    if (!m.canSqueeze || m.width <= m.avail + 1) return null;
    // Other content, other widths: what was learnt before no longer applies.
    if (Math.abs(m.width - memory.needed) > 1) memory.floor = 0;
    if (m.now - memory.grewAt < BOUNCE_MS) memory.floor = Math.max(memory.floor, memory.grewAvail + 1);
    memory.needed = m.width;
    return 'squeeze';
  }
  if (m.avail >= Math.max(memory.needed + FIT_SLACK, memory.floor)) {
    memory.grewAt = m.now;
    memory.grewAvail = m.avail;
    return 'grow';
  }
  return null;
}
