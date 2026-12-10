import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scrollStepFor, shouldForwardScrollKey, type ScrollKeyEvent } from './keyboardScroll';

describe('scrollStepFor', () => {
  it('scrolls a line for the arrows and most of a view for the page keys', () => {
    expect(scrollStepFor('ArrowDown', false, 800, 3000)).toEqual({ by: 40 });
    expect(scrollStepFor('ArrowUp', false, 800, 3000)).toEqual({ by: -40 });
    expect(scrollStepFor('PageDown', false, 800, 3000)).toEqual({ by: 700 });
    expect(scrollStepFor('PageUp', false, 800, 3000)).toEqual({ by: -700 });
  });

  it('Space is a page down, Shift+Space a page up', () => {
    expect(scrollStepFor(' ', false, 800, 3000)).toEqual({ by: 700 });
    expect(scrollStepFor(' ', true, 800, 3000)).toEqual({ by: -700 });
  });

  it('Home and End go to the ends', () => {
    expect(scrollStepFor('Home', false, 800, 3000)).toEqual({ to: 0 });
    expect(scrollStepFor('End', false, 800, 3000)).toEqual({ to: 3000 });
    expect(scrollStepFor('End', false, 800, -4)).toEqual({ to: 0 });
  });

  it('leaves every other key, and Shift with the arrows (selecting text), alone', () => {
    for (const key of ['a', 'Enter', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight']) expect(scrollStepFor(key, false, 800, 3000)).toBeNull();
    for (const key of ['ArrowDown', 'ArrowUp', 'PageDown', 'Home', 'End']) expect(scrollStepFor(key, true, 800, 3000)).toBeNull();
  });
});

describe('shouldForwardScrollKey', () => {
  let root: HTMLElement;
  const key = (target: EventTarget | null, init: Partial<ScrollKeyEvent> = {}): ScrollKeyEvent => ({
    key: 'ArrowDown', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, defaultPrevented: false, target, ...init,
  });
  const add = (html: string, into: HTMLElement = document.body) => {
    into.insertAdjacentHTML('beforeend', html);
    return into.lastElementChild as HTMLElement;
  };
  /** jsdom lays nothing out: say that this element scrolls. */
  const scrolls = (el: HTMLElement) => {
    el.style.overflowY = 'auto';
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
    return el;
  };

  beforeEach(() => {
    document.body.innerHTML = '';
    root = scrolls(add('<div id="column"><h1 tabindex="-1">Alumnos</h1><button id="row">Editar</button></div>'));
  });
  afterEach(() => { document.body.innerHTML = ''; });

  it('takes the key when nothing has the focus (a page just loaded)', () => {
    expect(shouldForwardScrollKey(key(document.body), root)).toBe(true);
    expect(shouldForwardScrollKey(key(document.body, { key: ' ' }), root)).toBe(true);
    expect(shouldForwardScrollKey(key(null), root)).toBe(true);
  });

  it('takes it from a button outside the column (top bar, the sidebar’s account card)', () => {
    const bell = add('<header><button>Avisos</button></header>').querySelector('button')!;
    expect(shouldForwardScrollKey(key(bell), root)).toBe(true);
    expect(shouldForwardScrollKey(key(bell, { key: 'PageDown' }), root)).toBe(true);
    // Space presses the button, it does not scroll.
    expect(shouldForwardScrollKey(key(bell, { key: ' ' }), root)).toBe(false);
  });

  it('leaves the browser alone when the focus is inside the column: it scrolls it itself', () => {
    expect(shouldForwardScrollKey(key(root.querySelector('h1')), root)).toBe(false);
    expect(shouldForwardScrollKey(key(root.querySelector('#row')), root)).toBe(false);
    expect(shouldForwardScrollKey(key(root), root)).toBe(false);
  });

  it('leaves it alone inside anything else that scrolls (the menu’s list)', () => {
    const list = scrolls(add('<nav><a href="/admin">Inicio</a></nav>'));
    expect(shouldForwardScrollKey(key(list.querySelector('a')), root)).toBe(false);
  });

  it('never takes a key from a field or from a control that uses the arrows', () => {
    for (const html of [
      '<input type="search">', '<textarea></textarea>', '<select><option>a</option></select>', '<div contenteditable="true"></div>',
      '<div role="menu"><button role="menuitem">Editar</button></div>', '<div role="tablist"><button role="tab">Activas</button></div>',
      '<div role="listbox"><div role="option" tabindex="0">a</div></div>', '<div role="radiogroup"><span tabindex="0">a</span></div>',
      '<div role="dialog"><button>Cerrar</button></div>',
    ]) {
      const el = add(html);
      const target = (el.querySelector('[role="menuitem"], [role="tab"], [role="option"], span, button') ?? el) as HTMLElement;
      for (const k of ['ArrowDown', 'Home', 'End', ' ']) expect(shouldForwardScrollKey(key(target, { key: k }), root), `${html} ${k}`).toBe(false);
    }
  });

  it('never while a dialog is open, with a shortcut, or after a control used the key', () => {
    expect(shouldForwardScrollKey(key(document.body, { ctrlKey: true }), root)).toBe(false);
    expect(shouldForwardScrollKey(key(document.body, { metaKey: true }), root)).toBe(false);
    expect(shouldForwardScrollKey(key(document.body, { altKey: true }), root)).toBe(false);
    expect(shouldForwardScrollKey(key(document.body, { defaultPrevented: true }), root)).toBe(false);
    add('<div aria-modal="true" role="dialog"></div>');
    expect(shouldForwardScrollKey(key(document.body), root)).toBe(false);
  });
});
