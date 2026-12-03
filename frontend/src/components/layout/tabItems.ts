import { canOpen, isAdmin } from '@/lib/areas';
import type { User } from '@/types';
import { mobileNavByRole, navByRole, type NavEntry, type Role } from './navConfig';

/**
 * The bottom tab bar's destinations for a role and account. Staff in the
 * console get their own sections (first five), not the admin's; every role's
 * tabs pass the same check, so a staff account never gets the admin-only
 * /staff tabs (QA 2026-11-24).
 */
export function tabItemsFor(role: Role, user: User | null | undefined): NavEntry[] {
  return (role === 'admin' && user && !isAdmin(user)
    ? navByRole.admin.filter((item) => canOpen(user, item.to)).slice(0, 5)
    : mobileNavByRole[role] ?? mobileNavByRole.parent
  ).filter((item) => canOpen(user, item.to));
}

/** The tab or menu entry a path belongs to (`end` = exact, else the path or below it); longest match wins. */
export function entryFor(items: NavEntry[], pathname: string): NavEntry | undefined {
  const path = pathname.replace(/\/+$/, '').toLowerCase() || '/';
  return items
    .filter(({ to, end }) => {
      const target = to.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase() || '/';
      return path === target || (!end && path.startsWith(`${target}/`));
    })
    .sort((a, b) => b.to.length - a.to.length)[0];
}
