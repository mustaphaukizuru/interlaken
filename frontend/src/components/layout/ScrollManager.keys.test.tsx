/**
 * In the portal and the console a content column scrolls, not the page. The
 * scroll keys must reach it also when nothing inside it has the focus: after
 * a page load they did nothing until the person clicked (owner, 2026-12-09).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { entryKey, ScrollManager } from './ScrollManager';
import { releaseScrollRoot, setScrollRoot } from '@/lib/scrollRoot';
import { setPointerScrollTarget } from '@/lib/keyboardScroll';

let column: HTMLDivElement;
let scrollBy: ReturnType<typeof vi.fn>;
let scrollTo: ReturnType<typeof vi.fn>;

beforeEach(() => {
  column = document.createElement('div');
  column.innerHTML = '<h1 tabindex="-1">Alumnos</h1>';
  column.style.overflowY = 'auto';
  Object.defineProperty(column, 'clientHeight', { configurable: true, value: 800 });
  Object.defineProperty(column, 'scrollHeight', { configurable: true, value: 3800 });
  scrollBy = vi.fn();
  scrollTo = vi.fn();
  column.scrollBy = scrollBy as unknown as typeof column.scrollBy;
  column.scrollTo = scrollTo as unknown as typeof column.scrollTo;
  document.body.appendChild(column);
  setScrollRoot(column);
  render(<MemoryRouter initialEntries={['/admin/alumnos']}><ScrollManager /></MemoryRouter>);
});

afterEach(() => {
  releaseScrollRoot(column);
  column.remove();
});

describe('ScrollManager: scroll keys', () => {
  it('with nothing focused, the keys scroll the content column', () => {
    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown' })).toBe(false); // handled: default prevented
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 40, behavior: 'auto' });
    fireEvent.keyDown(document.body, { key: 'PageDown' });
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 700, behavior: 'smooth' });
    fireEvent.keyDown(document.body, { key: ' ', shiftKey: true });
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -700, behavior: 'smooth' });
    fireEvent.keyDown(document.body, { key: 'End' });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 3000, behavior: 'smooth' });
    fireEvent.keyDown(document.body, { key: 'Home' });
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('a held key does not queue smooth scrolls', () => {
    fireEvent.keyDown(document.body, { key: 'PageDown', repeat: true });
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 700, behavior: 'auto' });
  });

  it('with the focus inside the column the browser scrolls it itself: nothing is added', () => {
    const h1 = column.querySelector('h1')!;
    h1.focus();
    expect(fireEvent.keyDown(h1, { key: 'ArrowDown' })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('a key a control already used, a field and other keys are left alone', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'Home' });
    fireEvent.keyDown(document.body, { key: 'Enter' });
    fireEvent.keyDown(document.body, { key: 'ArrowDown', ctrlKey: true });
    const used = (e: Event) => e.preventDefault();
    document.body.addEventListener('keydown', used);
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    document.body.removeEventListener('keydown', used);
    input.remove();
    expect(scrollBy).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('on the public site the window scrolls and the browser handles the keys', () => {
    releaseScrollRoot(column);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown' })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });
});

describe('ScrollManager: the list under the pointer', () => {
  let menu: HTMLElement;
  let menuBy: ReturnType<typeof vi.fn>;
  let menuTo: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    menu = document.createElement('nav');
    Object.defineProperty(menu, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(menu, 'scrollHeight', { configurable: true, value: 1700 });
    menuBy = vi.fn();
    menuTo = vi.fn();
    menu.scrollBy = menuBy as unknown as typeof menu.scrollBy;
    menu.scrollTo = menuTo as unknown as typeof menu.scrollTo;
    document.body.appendChild(menu);
    setPointerScrollTarget(menu);
  });
  afterEach(() => {
    setPointerScrollTarget(null);
    menu.remove();
  });

  it('takes the scroll keys, also when the focus is inside the page', () => {
    const h1 = column.querySelector('h1')!;
    h1.focus();
    expect(fireEvent.keyDown(h1, { key: 'ArrowDown' })).toBe(false);
    expect(menuBy).toHaveBeenLastCalledWith({ top: 40, behavior: 'auto' });
    fireEvent.keyDown(document.body, { key: 'End' });
    expect(menuTo).toHaveBeenLastCalledWith({ top: 1200, behavior: 'smooth' });
    expect(scrollBy).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('never from a field, and the page takes the keys again once the pointer has left', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(fireEvent.keyDown(input, { key: 'Home' })).toBe(true);
    expect(menuTo).not.toHaveBeenCalled();
    input.remove();
    setPointerScrollTarget(null);
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(menuBy).not.toHaveBeenCalled();
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 40, behavior: 'auto' });
  });

  it('a list that left the page is forgotten', () => {
    menu.remove();
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(menuBy).not.toHaveBeenCalled();
    expect(scrollBy).toHaveBeenCalled();
  });
});

describe('entryKey', () => {
  it('keeps the key of an entry made inside the app', () => {
    expect(entryKey({ key: 'k3x9', pathname: '/admin/alumnos', search: '?q=ana' })).toBe('k3x9');
  });

  it('tells the first entry of one page load from another page’s: a reload returns to its spot, a typed address starts at the top', () => {
    const alumnos = entryKey({ key: 'default', pathname: '/admin/alumnos', search: '' });
    expect(alumnos).toBe(entryKey({ key: 'default', pathname: '/admin/alumnos', search: '' }));
    expect(alumnos).not.toBe(entryKey({ key: 'default', pathname: '/admin/pagos', search: '' }));
    expect(alumnos).not.toBe(entryKey({ key: 'default', pathname: '/admin/alumnos', search: '?page=2' }));
  });
});
