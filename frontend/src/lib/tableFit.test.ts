import { describe, expect, it } from 'vitest';
import { BOUNCE_MS, FIT_SLACK, decideFit, newFitMemory, type FitMemory } from './tableFit';

/**
 * A page where the box depends on the answer, as on 2026-12-09: with the low
 * columns the content is taller, a scroll bar of `bar` px appears and takes its
 * width from the box. Runs the measure/decide cycle as DataTable does (one
 * measure after every change) and returns what happened.
 */
function settle({ room, natural, bar, memory = newFitMemory(), squeezed = false, start = 0, limit = 200 }: {
  room: number; natural: number; bar: number; memory?: FitMemory; squeezed?: boolean; start?: number; limit?: number;
}) {
  let changes = 0;
  let now = start;
  for (let i = 0; i < limit; i += 1) {
    const avail = squeezed ? room : room - bar;
    const width = squeezed ? Math.min(avail, natural - 300) : Math.max(avail, natural);
    const step = decideFit(memory, { squeezed, canSqueeze: true, avail, width, now });
    if (!step) return { squeezed, changes, settled: true };
    squeezed = step === 'squeeze';
    changes += 1;
    now += 0.2; // a layout effect: well inside one frame
  }
  return { squeezed, changes, settled: false };
}

describe('decideFit', () => {
  it('takes the low columns out when the table is wider than its box', () => {
    const memory = newFitMemory();
    expect(decideFit(memory, { squeezed: false, canSqueeze: true, avail: 900, width: 1005, now: 0 })).toBe('squeeze');
    expect(memory.needed).toBe(1005);
  });

  it('leaves a table that fits, or one with nothing left to take out, alone', () => {
    expect(decideFit(newFitMemory(), { squeezed: false, canSqueeze: true, avail: 1005, width: 1005, now: 0 })).toBeNull();
    expect(decideFit(newFitMemory(), { squeezed: false, canSqueeze: true, avail: 1004, width: 1005, now: 0 })).toBeNull();
    expect(decideFit(newFitMemory(), { squeezed: false, canSqueeze: false, avail: 600, width: 1005, now: 0 })).toBeNull();
  });

  it('brings them back only with room to spare', () => {
    const memory = newFitMemory();
    decideFit(memory, { squeezed: false, canSqueeze: true, avail: 900, width: 1005, now: 0 });
    const at = (avail: number) => decideFit(memory, { squeezed: true, canSqueeze: true, avail, width: avail, now: 5000 });
    expect(at(1005)).toBeNull();
    expect(at(1005 + FIT_SLACK - 1)).toBeNull();
    expect(at(1005 + FIT_SLACK)).toBe('grow');
  });

  // The crash: Usuarios at 1381 px. Box 1005 without the bar, 998 with it; the table needs 1005.
  it('settles when a 7 px scroll bar comes and goes with the columns (2026-12-09)', () => {
    const result = settle({ room: 1005, natural: 1005, bar: 7 });
    expect(result).toEqual({ squeezed: true, changes: 1, settled: true });
  });

  it('never loops, at any box width, with any scroll bar', () => {
    for (const bar of [0, 7, 11, 15, 17]) {
      for (let room = 940; room <= 1100; room += 1) {
        for (const squeezed of [false, true]) {
          const memory = newFitMemory();
          if (squeezed) memory.needed = 1005;
          const result = settle({ room, natural: 1005, bar, memory, squeezed });
          expect(result.settled, `bar ${bar}, room ${room}, squeezed ${squeezed}`).toBe(true);
          expect(result.changes, `bar ${bar}, room ${room}, squeezed ${squeezed}`).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('ends a feedback wider than the spare room too: a bounce raises the floor', () => {
    // 60 px lost with the columns in (more than FIT_SLACK): they come back once, leave, and stay out.
    const memory = newFitMemory();
    memory.needed = 1005;
    const result = settle({ room: 1040, natural: 1005, bar: 60, memory, squeezed: true });
    expect(result).toEqual({ squeezed: true, changes: 2, settled: true });
    expect(memory.floor).toBe(1041);
    // One more pixel is one more try, never a loop.
    expect(settle({ room: 1041, natural: 1005, bar: 60, memory, squeezed: true, start: 10 }).changes).toBe(2);
    expect(settle({ room: 1041, natural: 1005, bar: 60, memory, squeezed: true, start: 20 }).changes).toBe(0);
    // With real room they come back and stay.
    expect(settle({ room: 1070, natural: 1005, bar: 60, memory, squeezed: true, start: 30 })).toEqual({ squeezed: false, changes: 1, settled: true });
  });

  it('a person narrowing the window later is not a bounce', () => {
    const memory = newFitMemory();
    memory.needed = 1005;
    expect(decideFit(memory, { squeezed: true, canSqueeze: true, avail: 1100, width: 700, now: 0 })).toBe('grow');
    expect(decideFit(memory, { squeezed: false, canSqueeze: true, avail: 950, width: 1005, now: BOUNCE_MS + 1 })).toBe('squeeze');
    expect(memory.floor).toBe(0);
  });

  it('forgets the floor when the content changes', () => {
    const memory = newFitMemory();
    memory.needed = 1005;
    settle({ room: 1040, natural: 1005, bar: 60, memory, squeezed: true });
    expect(memory.floor).toBe(1041);
    // Another page of rows needs another width: measured again from scratch.
    expect(decideFit(memory, { squeezed: false, canSqueeze: true, avail: 900, width: 980, now: 9000 })).toBe('squeeze');
    expect(memory.floor).toBe(0);
    expect(memory.needed).toBe(980);
  });
});
