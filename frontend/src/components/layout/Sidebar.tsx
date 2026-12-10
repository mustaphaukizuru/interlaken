import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { NavLink, useLocation, Link } from 'react-router-dom';
import { useAuthStore } from '@/store/authStore';
import { authApi } from '@/services/api';
import Logo from '@/components/ui/Logo';
import { Users, LogOut, PanelLeftClose, PanelLeftOpen, ChevronUp, ChevronDown, ChevronRight, BarChart3, LayoutDashboard, Coffee } from 'lucide-react';
import { accountEntries, navGroupsByRole, type NavGroup, type Role } from './navConfig';
import { canOpen, consoleHome, homePath, myCafeteriaPath } from '@/lib/areas';
import { useBadges } from '@/hooks/useBadges';
import { Avatar } from '@/components/ui/Avatar';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useMobileNav } from './PortalLayout';
import { setPointerScrollTarget } from '@/lib/keyboardScroll';

interface SidebarProps {
  role: Role;
  /** Drawer open state (mobile only). */
  open?: boolean;
  onNavigate?: () => void;
}

const FOLD_KEY = 'sidebar.folded';
function readFolded(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]') as string[]); } catch { return new Set(); }
}
const COLLAPSE_KEY = 'portal.sidebar.collapsed';
const ROLE_LABEL: Record<string, string> = { admin: 'Administración', staff: 'Personal', student: 'Familia', parent: 'Familia' };

const panelIdOf = (heading: string) => `nav-group-${heading.replace(/\W+/g, '-').toLowerCase()}`;

function readCollapsed(): boolean {
  try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
}

/**
 * Portal sidebar: grouped navigation with live badges (BACKLOG P1-E2/E3), a
 * collapsible icon rail on desktop (E1) and a user card that opens the account
 * actions (E5). On phones it is the off-canvas drawer (swipe-left closes).
 */

/** On screen: not inside a folded group, nor hidden at this window size. */
function isShown(el: HTMLElement): boolean {
  return typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0;
}

/** Scrolls `nav` just enough to show `el`, clear of the fades at its edges. */
function keepInView(nav: HTMLElement, el: HTMLElement): void {
  const top = el.getBoundingClientRect().top - nav.getBoundingClientRect().top + nav.scrollTop;
  const bottom = top + el.offsetHeight;
  if (top < nav.scrollTop + 8) nav.scrollTop = Math.max(0, top - 32);
  else if (bottom > nav.scrollTop + nav.clientHeight - 44) nav.scrollTop = bottom - nav.clientHeight + 56;
}

export default function Sidebar({ role, open = false, onNavigate }: SidebarProps) {
  const { user } = useAuthStore();
  const badges = useBadges();
  // Staff in the console see only the sections of their areas (lib/areas.ts),
  // and a way between the console and their staff dashboard.
  const home = consoleHome(user);
  const bridge: NavGroup[] = user?.role !== 'staff' || !home ? [] : role === 'admin'
    ? [{ heading: 'Personal', items: [{ icon: BarChart3, label: 'Analítica', to: '/staff', end: true }] }]
    : role === 'staff'
      ? [{ heading: 'Consola', items: [{ icon: LayoutDashboard, label: user.staff_title || 'Mi consola', to: home }] }]
      : [];
  // A console user who also eats at the cafetería (their own staff wallet),
  // opened inside the console so the admin menu stays (owner, 2026-11-25).
  const myCafePath = myCafeteriaPath(user);
  const myCafe: NavGroup[] = myCafePath
    ? [{ heading: 'Mi cuenta', items: [{ icon: Coffee, label: 'Mi cafetería', to: myCafePath }] }]
    : [];
  // A staff member whose only login is the portal one (a «Personal del
  // colegio» cafetería account): the portal reads «Personal», not «Familia».
  // (The family portal renders with role «parent» for every family login.)
  const staffPortal = (role === 'parent' || role === 'student')
    && user?.role === 'student' && user.cafeteria_account?.tipo === 'personal';
  // Only what the account may open: the «Panel de Dirección» and the site
  // content (/staff) are for administrators (QA 2026-11-24).
  const allowed = (gs: NavGroup[]) => gs
    .map((g) => ({ ...g, items: g.items.filter((item) => canOpen(user, item.to)) }))
    .filter((g) => g.items.length > 0);
  const groups = [
    ...(role === 'staff' ? allowed(bridge) : []),
    ...allowed(navGroupsByRole[role] ?? navGroupsByRole.parent)
      .map((g) => (!staffPortal ? g : {
        heading: g.heading === 'Familia' ? 'Personal' : g.heading,
        items: g.items.map((item) => (item.to === '/portal/cafeteria' ? { ...item, label: 'Mi cafetería' } : item)),
      })),
    ...(role === 'admin' ? allowed(bridge) : []),
    ...myCafe,
  ];
  const asideRef = useRef<HTMLElement>(null);
  const touchX = useRef<number | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname, search } = useLocation();
  // Folded group headings, persisted per browser. The admin menu is 23 entries
  // in five groups; an office that lives in Cafetería should not scroll past
  // Contenido del sitio every time.
  const [folded, setFolded] = useState<Set<string>>(readFolded);
  // A group opened near the bottom scrolls into view, so its entries never
  // open below the fold of the menu.
  const reveal = useRef<string | null>(null);
  const toggleGroup = (heading: string) => {
    if (folded.has(heading)) reveal.current = panelIdOf(heading);
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(heading)) next.delete(heading); else next.add(heading);
      try { localStorage.setItem(FOLD_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
      return next;
    });
  };
  useEffect(() => {
    const id = reveal.current;
    reveal.current = null;
    if (!id) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(id)?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [folded]);

  // Scroll cues: the list scrolls inside the sidebar (the header and the user
  // card stay put), and a soft fade at an edge says there is more that way.
  const navRef = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  // The list has no scroll bar of its own (it would take 7 px from every
  // entry): a thin handle in the sidebar's margin shows where the list is and
  // can be dragged. It appears with the pointer on the sidebar or the focus
  // in it, and only when there is more menu than fits.
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragThumb = (e: ReactPointerEvent<HTMLDivElement>) => {
    const nav = navRef.current;
    const thumb = thumbRef.current;
    if (!nav || !thumb || e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startTop = nav.scrollTop;
    const track = nav.clientHeight - thumb.offsetHeight;
    const max = nav.scrollHeight - nav.clientHeight;
    thumb.setPointerCapture?.(e.pointerId);
    thumb.dataset.dragging = '';
    const onMove = (ev: PointerEvent) => { if (track > 0) nav.scrollTop = startTop + ((ev.clientY - startY) / track) * max; };
    const onUp = () => {
      delete thumb.dataset.dragging;
      thumb.removeEventListener('pointermove', onMove);
      thumb.removeEventListener('pointerup', onUp);
      thumb.removeEventListener('pointercancel', onUp);
    };
    thumb.addEventListener('pointermove', onMove);
    thumb.addEventListener('pointerup', onUp);
    thumb.addEventListener('pointercancel', onUp);
  };
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = () => {
      setEdges((prev) => {
        const top = nav.scrollTop > 4;
        const bottom = nav.scrollTop + nav.clientHeight < nav.scrollHeight - 4;
        return prev.top === top && prev.bottom === bottom ? prev : { top, bottom };
      });
      // The scroll bar's handle, moved on the node itself (no render per scroll step).
      const thumb = thumbRef.current;
      if (!thumb) return;
      const max = nav.scrollHeight - nav.clientHeight;
      if (max <= 1 || nav.clientHeight <= 0) { thumb.style.display = 'none'; return; }
      const height = Math.max(32, Math.round((nav.clientHeight * nav.clientHeight) / nav.scrollHeight));
      thumb.style.display = '';
      thumb.style.height = `${height}px`;
      thumb.style.transform = `translateY(${Math.round((nav.scrollTop / max) * (nav.clientHeight - height))}px)`;
    };
    measure();
    nav.addEventListener('scroll', measure, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(nav);
    if (nav.firstElementChild) ro?.observe(nav.firstElementChild);
    return () => { nav.removeEventListener('scroll', measure); ro?.disconnect(); };
  }, [folded, open]);

  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try { localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1'); } catch { /* private mode */ }
      return !c;
    });
  };

  // Mobile drawer (BACKLOG P1-B5): move focus in when it opens so keyboard and
  // screen-reader users land on the menu, and let a leftward swipe close it.
  useEffect(() => {
    if (!open) return;
    if (window.matchMedia?.('(min-width: 1024px)').matches) return;
    asideRef.current?.querySelector<HTMLElement>('a, button')?.focus();
  }, [open]);
  const onTouchStart = (e: React.TouchEvent) => { touchX.current = e.touches[0]?.clientX ?? null; };
  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchX.current;
    touchX.current = null;
    if (start === null) return;
    const dx = (e.changedTouches[0]?.clientX ?? start) - start;
    if (dx < -60) onNavigate?.();
  };

  // The icon rail: the person's choice at lg+, and the console's tablet
  // layout from md (B3, live check 2026-12-02: iPad portrait got the phone
  // layout, Caja, Visitas and Pagos only in the drawer). The menu button
  // opens the full drawer over it. The phone drawer is always full width.
  const isMd = useMediaQuery('(min-width: 768px)');
  const isLg = useMediaQuery('(min-width: 1024px)');
  const tabletRail = role === 'admin' && isMd && !isLg;
  const rail = (collapsed && isLg) || (tabletRail && !open);
  const { toggle: toggleDrawer } = useMobileNav();

  // Labels of the rail on hover and on keyboard focus (a fixed tooltip, so
  // the scrolling list does not clip it).
  const [tip, setTip] = useState<{ label: string; top: number; left: number } | null>(null);
  const showTip = (label: string) => (e: ReactMouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
    if (!rail) return;
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ label, top: r.top + r.height / 2, left: r.right + 10 });
  };
  const hideTip = () => setTip(null);

  // «You are here» (B10): the current entry is scrolled into the list's view,
  // clear of the bottom fade, on every navigation and when the rail opens.
  useLayoutEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector<HTMLElement>('a[aria-current="page"]');
    if (nav && current) keepInView(nav, current);
  }, [pathname, rail, open, folded]);

  // The wheel scrolls the menu from anywhere on the sidebar. Only the list
  // scrolls, so with the pointer on the logo, the role badge or the account
  // card the wheel did nothing (owner, 2026-12-09).
  useEffect(() => {
    const aside = asideRef.current;
    const nav = navRef.current;
    if (!aside || !nav) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !e.deltaY) return; // pinch zoom, sideways
      const target = e.target instanceof Element ? e.target : null;
      if (!target || nav.contains(target) || target.closest('[role="menu"]')) return; // the list scrolls by itself
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? nav.clientHeight : 1;
      nav.scrollTop += e.deltaY * unit;
    };
    aside.addEventListener('wheel', onWheel, { passive: true });
    return () => aside.removeEventListener('wheel', onWheel);
  }, []);

  // With the mouse pointer moving over the sidebar, the scroll keys move the
  // menu, as the wheel does (lib/keyboardScroll). Moving is what counts: a
  // click drops it, so after opening a page from the menu the keys read that
  // page even though the pointer still rests on the menu; moving it again
  // (more than a jitter) or coming back in picks the menu up again.
  useEffect(() => {
    const aside = asideRef.current;
    const nav = navRef.current;
    if (!aside || !nav) return undefined;
    let armed = false;
    let from: { x: number; y: number } | null = null;
    const arm = (on: boolean) => { if (armed !== on) { armed = on; setPointerScrollTarget(on ? nav : null); } };
    const onEnter = (e: PointerEvent) => { if (e.pointerType !== 'touch') arm(true); };
    const onLeave = () => { from = null; arm(false); };
    const onDown = (e: PointerEvent) => { from = { x: e.clientX, y: e.clientY }; arm(false); };
    const onMove = (e: PointerEvent) => {
      if (armed || e.pointerType === 'touch' || e.buttons) return;
      if (!from || Math.hypot(e.clientX - from.x, e.clientY - from.y) > 12) arm(true);
    };
    const onDocDown = (e: PointerEvent) => { if (!aside.contains(e.target as Node)) arm(false); };
    aside.addEventListener('pointerenter', onEnter);
    aside.addEventListener('pointerleave', onLeave);
    aside.addEventListener('pointerdown', onDown);
    aside.addEventListener('pointermove', onMove);
    document.addEventListener('pointerdown', onDocDown);
    return () => {
      aside.removeEventListener('pointerenter', onEnter);
      aside.removeEventListener('pointerleave', onLeave);
      aside.removeEventListener('pointerdown', onDown);
      aside.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerdown', onDocDown);
      setPointerScrollTarget(null);
    };
  }, []);

  // ↑ ↓ move through the sidebar's entries (the logo, the menu, the account
  // card), Home and End reach its ends, → and ← open and fold a group from its
  // heading. Tab works as before.
  useEffect(() => {
    const aside = asideRef.current;
    const nav = navRef.current;
    if (!aside || !nav) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const from = document.activeElement as HTMLElement | null;
      if (!from || !aside.contains(from) || from.closest('[role="menu"]')) return; // the account menu has its own keys
      const entries = [...aside.querySelectorAll<HTMLElement>('a[href], button')].filter((el) => !el.closest('[role="menu"]') && isShown(el));
      const at = entries.indexOf(from);
      if (at < 0) return;
      let to: HTMLElement | undefined;
      if (e.key === 'ArrowDown') to = entries[Math.min(entries.length - 1, at + 1)];
      else if (e.key === 'ArrowUp') to = entries[Math.max(0, at - 1)];
      else if (e.key === 'Home') [to] = entries;
      else if (e.key === 'End') to = entries[entries.length - 1];
      else if (nav.contains(from) && ((e.key === 'ArrowRight' && from.getAttribute('aria-expanded') === 'false') || (e.key === 'ArrowLeft' && from.getAttribute('aria-expanded') === 'true'))) {
        e.preventDefault();
        from.click();
        return;
      } else return;
      e.preventDefault();
      if (!to || to === from) return;
      to.focus({ preventScroll: true });
      if (nav.contains(to)) keepInView(nav, to);
    };
    aside.addEventListener('keydown', onKeyDown);
    return () => aside.removeEventListener('keydown', onKeyDown);
  }, []);

  // The account menu: the first entry takes the focus, ↑ ↓ Home End move in
  // it, Escape or a click elsewhere closes it and the focus goes back.
  const accountRef = useRef<HTMLDivElement>(null);
  const accountButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuOpen) return undefined;
    accountRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      if (!accountRef.current?.parentElement?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);
  const onAccountKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [...(accountRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      setMenuOpen(false);
      accountButtonRef.current?.focus();
    } else if (e.key === 'ArrowDown') { e.preventDefault(); items[(at + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
    else if (e.key === 'Tab') setMenuOpen(false);
  };

  return (
    <aside
      ref={asideRef}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      aria-label="Navegación del portal"
      data-collapsed={rail || undefined}
      className={`group/side fixed inset-y-0 left-0 z-drawer flex h-[100dvh] flex-shrink-0 flex-col gap-3 overflow-hidden border-r border-line bg-white pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] transition-[transform,width] duration-300 ease-out print:hidden lg:static lg:h-auto lg:translate-x-0 ${
        open || tabletRail ? 'translate-x-0' : '-translate-x-full'
      } ${rail ? 'w-[76px] px-2.5 [padding-left:max(0.625rem,env(safe-area-inset-left))]' : 'w-[264px] px-4 [padding-left:max(1rem,env(safe-area-inset-left))]'} ${
        tabletRail && open ? 'shadow-raised' : ''
      }`}
    >
      {/* Logo + collapse toggle */}
      <div className={`flex items-center ${rail ? 'flex-col gap-2' : 'justify-between'}`}>
        {/* The horizontal lockup: the stacked one took ~150 px of height from the menu on a phone. */}
        <Link to="/" className="flex justify-center px-1" aria-label="Colegio Interlaken, ir al inicio">
          <Logo variant={rail ? 'icon' : 'horizontal'} size={rail ? 40 : 38} theme="light" eager />
        </Link>
        {/* Laptop: fold to the rail and back. Tablet: open the full menu over the rail. */}
        <button
          type="button"
          onClick={tabletRail ? toggleDrawer : toggleCollapsed}
          aria-label={tabletRail ? (open ? 'Cerrar el menú completo' : 'Abrir el menú completo') : rail ? 'Expandir menú' : 'Contraer menú'}
          aria-pressed={tabletRail ? undefined : rail}
          aria-expanded={tabletRail ? open : undefined}
          className={`h-11 w-11 items-center justify-center rounded-sm text-subtle hover:bg-cream hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 lg:flex ${tabletRail ? 'flex' : 'hidden'}`}
        >
          {rail ? <PanelLeftOpen size={20} aria-hidden="true" /> : <PanelLeftClose size={20} aria-hidden="true" />}
        </button>
      </div>

      {/* Role badge */}
      {!rail && (
        <div className="flex items-center gap-2.5 rounded-md bg-purple-light px-3 py-2">
          <Users size={18} className="text-purple" aria-hidden="true" />
          <div>
            <div className="font-head text-xs font-bold uppercase tracking-[1.2px] text-purple">Portal</div>
            <div className="font-head text-[13px] font-bold tracking-[0.5px] text-ink">{staffPortal ? 'Personal' : (ROLE_LABEL[role] ?? role)}</div>
          </div>
        </div>
      )}

      {/* Navigation */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <nav ref={navRef} aria-label="Menú del portal" className="scrollbar-none relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
        {groups.map((group) => {
          // The group holding the current page is always open: folding it would
          // hide the highlighted "you are here" entry.
          const holdsCurrent = group.items.some((i) => (i.end ? pathname === i.to : pathname.startsWith(i.to)));
          const isFolded = !rail && folded.has(group.heading) && !holdsCurrent;
          const panelId = panelIdOf(group.heading);
          // A folded group still says how much is waiting inside it.
          const waiting = isFolded ? group.items.reduce((n, i) => n + (i.badgeKey ? badges[i.badgeKey] ?? 0 : 0), 0) : 0;
          return (
          <div key={group.heading}>
            {!rail && (
              <button
                type="button"
                aria-expanded={!isFolded}
                aria-controls={panelId}
                aria-label={waiting > 0 ? `${group.heading}, ${waiting} pendientes` : undefined}
                onClick={() => toggleGroup(group.heading)}
                className="flex min-h-[36px] w-full items-center gap-2 rounded-sm px-3.5 py-1 text-left font-head text-xs font-bold uppercase tracking-[1.2px] text-subtle hover:bg-cream-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
              >
                <span className="flex-1">{group.heading}</span>
                {waiting > 0 && (
                  <span aria-hidden="true" className="flex h-5 min-w-[20px] items-center justify-center rounded-full bg-coral px-1.5 text-xs font-bold normal-case tracking-normal text-white">
                    {waiting > 99 ? '99+' : waiting}
                  </span>
                )}
                <ChevronDown size={16} aria-hidden="true" className={`shrink-0 transition-transform ${isFolded ? '-rotate-90' : ''}`} />
              </button>
            )}
            {rail && <div className="mx-auto mb-1 h-px w-8 bg-line" aria-hidden="true" />}
            <div id={panelId} className={`${isFolded ? 'hidden' : 'flex'} flex-col gap-0.5`}>
              {group.items.map(({ icon: Icon, label, to, end, badgeKey, subBadge }) => {
                const count = badgeKey ? badges[badgeKey] ?? 0 : 0;
                const sub = subBadge ? badges[subBadge.key] ?? 0 : 0;
                // A sub-badge with its own address (owner, 2026-11-25: «Por
                // verificar» opens exactly those top-ups) is a separate link
                // under the entry: an anchor inside the entry's anchor is
                // invalid HTML and unreachable by keyboard.
                const subLink = sub > 0 && subBadge?.to ? { ...subBadge, to: subBadge.to } : null;
                const name = [label, count ? `${count} pendientes` : '', sub && subBadge && !subLink ? `${subBadge.label.toLowerCase()}: ${sub}` : '']
                  .filter(Boolean).join(', ');
                const entry = (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    onClick={onNavigate}
                    onMouseEnter={showTip(label)}
                    onMouseLeave={hideTip}
                    onFocus={showTip(label)}
                    onBlur={hideTip}
                    aria-label={name}
                    className={({ isActive }) =>
                      `relative flex min-h-[44px] items-center gap-3 rounded-sm px-3.5 py-2 text-[14px] font-medium no-underline transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${
                        rail ? 'justify-center px-0' : ''
                      } ${
                        isActive
                          ? 'bg-purple text-white'
                          : 'text-muted hover:bg-cream hover:text-ink'
                      }`
                    }
                  >
                    {({ isActive }) => (
                      <>
                        <Icon size={20} className="flex-shrink-0" aria-hidden="true" />
                        <span className={`flex-1 ${rail ? 'hidden' : ''}`}>
                          {label}
                          {sub > 0 && subBadge && !subLink && (
                            <span aria-hidden="true" className={`block text-xs font-semibold leading-tight ${isActive ? 'text-white/85' : 'text-amber'}`}>
                              {subBadge.label}: {sub > 99 ? '99+' : sub}
                            </span>
                          )}
                        </span>
                        {count > 0 && (
                          <span className={`flex h-5 min-w-[20px] items-center justify-center rounded-full bg-coral px-1.5 text-xs font-bold text-white ${rail ? 'absolute right-0 top-0 h-[18px] min-w-[18px] px-1' : ''}`}>
                            {count > 99 ? '99+' : count}
                          </span>
                        )}
                      </>
                    )}
                  </NavLink>
                );
                if (!subLink) return entry;
                return (
                  <div key={to} className="flex flex-col">
                    {entry}
                    {/* Lined up with the entry's label (14px padding + 20px icon + 12px gap). */}
                    <Link
                      to={subLink.to}
                      onClick={onNavigate}
                      aria-current={`${pathname}${search}` === subLink.to ? 'page' : undefined}
                      aria-label={`${subLink.label}: ${sub}. Ver la lista`}
                      className={`ml-10 inline-flex min-h-[32px] items-center gap-1 self-start rounded-sm px-1.5 text-[12px] font-semibold leading-tight text-amber no-underline hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${rail ? 'hidden' : ''}`}
                    >
                      {subLink.label}: {sub > 99 ? '99+' : sub}
                      <ChevronRight size={14} aria-hidden="true" />
                    </Link>
                  </div>
                );
              })}
            </div>
          </div>
          );
        })}
      </nav>
        {/* The list's scroll bar: a handle in the margin, shown with the pointer on the sidebar or the focus in it. */}
        <div
          ref={thumbRef}
          aria-hidden="true"
          onPointerDown={dragThumb}
          style={{ display: 'none' }}
          className="absolute -right-2 top-0 z-10 w-1.5 cursor-grab touch-none rounded-full bg-purple/30 opacity-0 transition-opacity duration-200 hover:bg-purple/50 data-[dragging]:cursor-grabbing data-[dragging]:bg-purple/60 data-[dragging]:opacity-100 group-hover/side:opacity-100 group-focus-within/side:opacity-100"
        />
        {/* Scroll cues (decorative): fade where more of the menu is hidden. */}
        <div aria-hidden="true" className={`pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-white to-transparent transition-opacity duration-200 ${edges.top ? 'opacity-100' : 'opacity-0'}`} />
        <div aria-hidden="true" className={`pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-white to-transparent transition-opacity duration-200 ${edges.bottom ? 'opacity-100' : 'opacity-0'}`} />
      </div>

      {/* User card → account actions (P1-E5) */}
      <div className="relative">
        {menuOpen && (
          // The same entries as the header's account menu (navConfig.accountEntries).
          <div ref={accountRef} role="menu" tabIndex={-1} aria-label="Opciones de la cuenta" onKeyDown={onAccountKeyDown} className="absolute bottom-full left-0 right-0 z-10 mb-2 overflow-hidden rounded-md bg-white p-1.5 shadow-raised">
            {accountEntries(user?.role, homePath(user)).map(({ icon: Icon, label, to }) => (
              <Link key={to} role="menuitem" to={to} onClick={() => { setMenuOpen(false); onNavigate?.(); }} className="flex min-h-[44px] items-center gap-3 rounded-sm px-3 text-sm font-medium text-ink hover:bg-cream focus-visible:bg-cream focus-visible:outline-none">
                <Icon size={20} className="text-muted" aria-hidden="true" /> {label}
              </Link>
            ))}
            <button role="menuitem" type="button" onClick={() => { void authApi.logout(); }} className="flex min-h-[44px] w-full items-center gap-3 rounded-sm px-3 text-left text-sm font-semibold text-danger hover:bg-danger-bg focus-visible:bg-danger-bg focus-visible:outline-none">
              <LogOut size={20} aria-hidden="true" /> Cerrar sesión
            </button>
          </div>
        )}
        <button
          ref={accountButtonRef}
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="Opciones de la cuenta"
          className={`flex min-h-[56px] w-full items-center gap-2.5 rounded-md bg-cream-2 px-3 py-2 text-left transition-colors hover:bg-cream focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${rail ? 'justify-center px-0' : ''}`}
        >
          <Avatar user={user} size={36} />
          <div className={`min-w-0 flex-1 ${rail ? 'hidden' : ''}`}>
            <div className="truncate text-[13px] font-semibold text-ink">{user?.first_name} {user?.last_name}</div>
            <div className="truncate text-[12px] text-subtle">{user?.email}</div>
          </div>
          <ChevronUp size={16} aria-hidden="true" className={`text-subtle transition-transform ${menuOpen ? 'rotate-180' : ''} ${rail ? 'hidden' : ''}`} />
        </button>
      </div>
      {tip && rail && createPortal(
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-toast -translate-y-1/2 whitespace-nowrap rounded-sm bg-ink px-2.5 py-1.5 text-[13px] font-semibold text-white shadow-raised"
          style={{ top: tip.top, left: tip.left }}
        >
          {tip.label}
        </div>,
        document.body,
      )}
    </aside>
  );
}
