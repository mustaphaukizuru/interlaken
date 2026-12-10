/**
 * The sidebar with a keyboard and a wheel (owner, 2026-12-09: «the sidebar
 * scroll and the arrow keys do not work»). ↑ ↓ Home End walk its entries,
 * → ← open and fold a group, the wheel scrolls the list from anywhere on the
 * sidebar, and the account menu behaves like a menu.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/hooks/useBadges', () => ({ useBadges: () => ({}) }));
vi.mock('@/services/api', () => ({ authApi: { logout: vi.fn() } }));

import Sidebar from './Sidebar';
import { useAuthStore, type User } from '@/store/authStore';
import { renderWithProviders } from '@/test/renderWithProviders';
import { stubViewport } from '@/test/viewport';
import { pointerScrollTarget } from '@/lib/keyboardScroll';

const admin: User = {
  id: 1, email: 'admin@test.mx', first_name: 'Ana', last_name: 'Admin', full_name: 'Ana Admin',
  role: 'admin', avatar: '', whatsapp: '',
};

const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key, bubbles: true });
const focused = () => document.activeElement as HTMLElement;
const list = () => screen.getByRole('navigation', { name: 'Menú del portal' });

beforeEach(() => {
  localStorage.clear();
  stubViewport(1280);
  // jsdom lays nothing out: an entry is on screen unless a `hidden` class holds it (a folded group).
  Element.prototype.checkVisibility = function checkVisibility(this: Element) { return !this.closest('.hidden'); };
  Element.prototype.scrollIntoView = vi.fn(); // jsdom has none; an opened group is scrolled into view
  useAuthStore.setState({ user: admin, accessToken: 't', isAuthenticated: true });
});

afterEach(() => {
  // @ts-expect-error jsdom has no checkVisibility of its own
  delete Element.prototype.checkVisibility;
});

describe('Sidebar: arrow keys', () => {
  it('↓ and ↑ move through the entries, from the logo into the list', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    const logo = screen.getByRole('link', { name: 'Colegio Interlaken, ir al inicio' });
    logo.focus();
    press('ArrowDown');
    expect(focused()).not.toBe(logo);
    // «Contraer menú» sits between the logo and the list on a laptop.
    if (!list().contains(focused())) press('ArrowDown');
    expect(list()).toContainElement(focused());
    const first = focused();
    press('ArrowDown');
    expect(focused()).not.toBe(first);
    expect(list()).toContainElement(focused());
    press('ArrowUp');
    expect(focused()).toBe(first);
  });

  it('Home and End reach the ends of the sidebar and stop there', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    screen.getByRole('link', { name: /^Usuarios/ }).focus();
    press('End');
    expect(focused()).toHaveAccessibleName('Opciones de la cuenta');
    press('ArrowDown');
    expect(focused()).toHaveAccessibleName('Opciones de la cuenta');
    press('Home');
    expect(focused()).toHaveAccessibleName('Colegio Interlaken, ir al inicio');
    press('ArrowUp');
    expect(focused()).toHaveAccessibleName('Colegio Interlaken, ir al inicio');
  });

  it('→ opens a folded group from its heading, ← folds it, and ↓ skips what is folded', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    const heading = screen.getByRole('button', { name: /Contenido del sitio/i });
    heading.focus();
    expect(heading).toHaveAttribute('aria-expanded', 'true');
    press('ArrowLeft');
    expect(heading).toHaveAttribute('aria-expanded', 'false');
    press('ArrowDown');
    // straight to the next heading: nothing of the folded group takes the focus
    expect(focused().tagName).toBe('BUTTON');
    expect(focused()).not.toBe(heading);
    heading.focus();
    press('ArrowRight');
    expect(heading).toHaveAttribute('aria-expanded', 'true');
    press('ArrowDown');
    expect(focused().tagName).toBe('A');
  });

  it('leaves shortcuts and other keys alone', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    const link = screen.getByRole('link', { name: /^Usuarios/ });
    link.focus();
    fireEvent.keyDown(link, { key: 'ArrowDown', ctrlKey: true });
    fireEvent.keyDown(link, { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(link, { key: 'a' });
    expect(focused()).toBe(link);
  });
});

describe('Sidebar: wheel', () => {
  it('scrolls the list from the parts of the sidebar that do not scroll', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    const nav = list();
    fireEvent.wheel(screen.getByRole('link', { name: 'Colegio Interlaken, ir al inicio' }), { deltaY: 120 });
    expect(nav.scrollTop).toBe(120);
    fireEvent.wheel(screen.getByRole('button', { name: 'Opciones de la cuenta' }), { deltaY: -50 });
    expect(nav.scrollTop).toBe(70);
  });

  it('adds nothing over the list itself (the browser scrolls it), nor to a pinch zoom', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    const nav = list();
    fireEvent.wheel(screen.getByRole('link', { name: /^Usuarios/ }), { deltaY: 120 });
    fireEvent.wheel(screen.getByRole('link', { name: 'Colegio Interlaken, ir al inicio' }), { deltaY: 120, ctrlKey: true });
    expect(nav.scrollTop).toBe(0);
  });
});

describe('Sidebar: account menu', () => {
  it('opens on its first entry, moves with the arrows and wraps', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    await user.click(screen.getByRole('button', { name: 'Opciones de la cuenta' }));
    const items = screen.getAllByRole('menuitem');
    expect(focused()).toBe(items[0]);
    press('End');
    expect(focused()).toHaveTextContent('Cerrar sesión');
    press('ArrowDown');
    expect(focused()).toBe(items[0]);
    press('ArrowUp');
    expect(focused()).toHaveTextContent('Cerrar sesión');
    press('Home');
    expect(focused()).toBe(items[0]);
  });

  it('Escape closes it and gives the focus back to its button', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    const button = screen.getByRole('button', { name: 'Opciones de la cuenta' });
    await user.click(button);
    press('Escape');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(focused()).toBe(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes on a click elsewhere, and its arrows do not move the sidebar’s focus', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    await user.click(screen.getByRole('button', { name: 'Opciones de la cuenta' }));
    press('ArrowDown');
    expect(focused()).toHaveAttribute('role', 'menuitem');
    fireEvent.mouseDown(list());
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});

describe('Sidebar: the pointer hands the scroll keys to the menu', () => {
  const aside = () => screen.getByRole('complementary', { name: 'Navegación del portal' });

  it('while the pointer is on the sidebar, and not after it leaves', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    expect(pointerScrollTarget()).toBeNull();
    fireEvent.pointerEnter(aside());
    expect(pointerScrollTarget()).toBe(list());
    fireEvent.pointerLeave(aside());
    expect(pointerScrollTarget()).toBeNull();
  });

  it('a click drops it: after opening a page from the menu the keys read that page', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    fireEvent.pointerEnter(aside());
    fireEvent.pointerDown(screen.getByRole('link', { name: /^Usuarios/ }));
    expect(pointerScrollTarget()).toBeNull();
  });

  it('a click elsewhere drops it too, and so does leaving the page', () => {
    const { unmount } = renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    fireEvent.pointerEnter(aside());
    fireEvent.pointerDown(document.body);
    expect(pointerScrollTarget()).toBeNull();
    fireEvent.pointerEnter(aside());
    expect(pointerScrollTarget()).toBe(list());
    unmount();
    expect(pointerScrollTarget()).toBeNull();
  });

  it('a finger does not arm it', () => {
    renderWithProviders(<Sidebar role="admin" />, { route: '/admin' });
    fireEvent.pointerEnter(aside(), { pointerType: 'touch' });
    // jsdom's pointer events may not carry the type: only assert when they do.
    if (typeof PointerEvent !== 'undefined') expect(pointerScrollTarget()).toBeNull();
  });
});
