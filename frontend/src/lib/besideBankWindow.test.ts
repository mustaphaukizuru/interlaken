import { describe, expect, it } from 'vitest';
import { GAP, assumedBankBox, bankWindowBox, marginWidth, noticeSpot, type Box } from './besideBankWindow';

/** A notice that wraps: about 130 px tall at 320 px wide, taller when narrower. */
const heightAt = (width: number) => Math.round(41_600 / width);

const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

describe('assumedBankBox', () => {
  it('is Banorte’s box as its stylesheet lays it out: at most 740 x 480, centred', () => {
    expect(assumedBankBox({ w: 1366, h: 650 })).toEqual({ left: 313, top: 85, right: 1053, bottom: 565 });
    const phone = assumedBankBox({ w: 390, h: 844 });
    expect(Math.round(phone.right - phone.left)).toBe(386);
    expect(phone.top).toBe(182);
  });
});

describe('bankWindowBox', () => {
  it('reads the real window when it is on the page', () => {
    document.body.innerHTML = '<div class="blocker"><div class="modal"></div></div>';
    const modal = document.querySelector<HTMLElement>('.modal')!;
    modal.getBoundingClientRect = () => ({ left: 100, top: 50, right: 800, bottom: 530, width: 700, height: 480, x: 100, y: 50, toJSON: () => ({}) });
    expect(bankWindowBox({ w: 1366, h: 650 })).toEqual({ left: 100, top: 50, right: 800, bottom: 530 });
    document.body.innerHTML = '';
    expect(bankWindowBox({ w: 1366, h: 650 })).toEqual(assumedBankBox({ w: 1366, h: 650 }));
  });
});

describe('noticeSpot', () => {
  it('the 1366 x 650 laptop: a narrower notice in the right margin, clear of the bank’s corner', () => {
    const view = { w: 1366, h: 650 };
    const bank = assumedBankBox(view);
    expect(marginWidth(view, bank)).toBe(281);
    const spot = noticeSpot(view, bank, heightAt)!;
    expect(spot).toEqual({ place: 'margin', top: GAP, left: 1069, width: 281 });
    // The old place (320 px wide, 16 px from the top right corner) covered the bank's corner.
    expect(overlaps({ left: 1366 - 16 - 320, top: 16, right: 1366 - 16, bottom: 16 + 130 }, bank)).toBe(true);
  });

  it('a wide screen: full width in the margin', () => {
    const view = { w: 1920, h: 950 };
    expect(noticeSpot(view, assumedBankBox(view), heightAt)).toMatchObject({ place: 'margin', width: 320, left: 1584 });
  });

  it('a tablet in portrait: above the window', () => {
    const view = { w: 820, h: 1180 };
    expect(noticeSpot(view, assumedBankBox(view), heightAt)).toMatchObject({ place: 'above', top: GAP });
  });

  it('below the window when only that band is free', () => {
    const view = { w: 820, h: 1000 };
    const bank = { left: 40, top: 20, right: 780, bottom: 500 };
    expect(noticeSpot(view, bank, heightAt)).toMatchObject({ place: 'below' });
  });

  it('a phone: no room, the notice stays in the page', () => {
    const view = { w: 390, h: 667 };
    expect(noticeSpot(view, assumedBankBox(view), heightAt)).toBeNull();
  });

  it('never touches the bank’s window, at any window size', () => {
    for (let w = 320; w <= 2000; w += 7) {
      for (let h = 400; h <= 1300; h += 9) {
        const view = { w, h };
        const bank = assumedBankBox(view);
        const spot = noticeSpot(view, bank, heightAt);
        if (!spot) continue;
        const box = { left: spot.left, top: spot.top, right: spot.left + spot.width, bottom: spot.top + heightAt(spot.width) };
        expect(overlaps(box, bank), `${w}x${h} ${spot.place}`).toBe(false);
        expect(box.left >= 0 && box.right <= w && box.top >= 0 && box.bottom <= h, `${w}x${h} on screen`).toBe(true);
      }
    }
  });
});
