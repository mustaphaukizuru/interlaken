import { useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAuthStore } from '@/store/authStore';
import { Breadcrumbs } from './Breadcrumbs';
import { BackLink } from './BackLink';
import type { Role } from './navConfig';

export interface PageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  /**
   * The page's one main action («Nuevo alumno», «Nuevo prospecto»): the only
   * filled button in the header. Top right on a laptop or tablet, full width
   * under the description on a phone.
   */
  primary?: ReactNode;
  /**
   * Everything else the page offers from its header: «Exportar», «Importar»,
   * «Más acciones», a link to a related page. Always beside the primary (to
   * its left) on a laptop or tablet, and one row under it on a phone. Pass the
   * buttons themselves (a fragment), not a wrapper, so they share the row.
   */
  secondary?: ReactNode;
  /** @deprecated Same as `secondary` (portal pages that have only secondary actions). */
  actions?: ReactNode;
  /** A record's page: the way back to its list, in place of the breadcrumbs. */
  back?: { to: string; label: string };
  /** Route-aware trail above the title (BACKLOG P1-E6); off for top-level pages. */
  breadcrumbs?: boolean;
}

/**
 * The title block of every console and portal page (C3, live check
 * 2026-12-02: the primary action sat top right on some pages, under the
 * description on others and inside the table card on Admisiones; «Exportar»
 * moved between the header and the filter card; back links varied).
 *
 * One pattern: back link or breadcrumbs, then title and description; the
 * primary action in one place (`primary`), the secondary ones always next to
 * it (`secondary`). The mobile nav lives in the shell AppHeader.
 */
export function PageHeader({ title, subtitle, primary, secondary, actions, back, breadcrumbs = true }: PageHeaderProps) {
  const role = (useAuthStore((s) => s.user?.role) ?? 'parent') as Role;
  const others = secondary ?? actions;
  return (
    <>
      {back ? <BackLink to={back.to} label={back.label} className="mb-1" /> : breadcrumbs && <Breadcrumbs role={role} current={title} />}
      <div className="page-header mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-[1_1_20rem]">
          <h1 className="font-head text-fluid-xl font-bold leading-tight tracking-[-0.3px] text-ink">
            {title}
          </h1>
          {subtitle && <p className="mt-1 max-w-[75ch] text-sm text-muted">{subtitle}</p>}
        </div>
        {(primary || others) && (
          <div className="page-header__actions" data-testid="page-header-actions">
            {primary && <div className="page-header__primary">{primary}</div>}
            {others && <div className="page-header__secondary">{others}</div>}
          </div>
        )}
      </div>
    </>
  );
}

/**
 * A place in the header that a list section below fills (`InPageHeader`):
 * the section owns the state («Nuevo prospecto» opens its dialog, «Exportar»
 * exports its filters and selection), the header shows the button where every
 * page has it. Put it inside `primary` or `secondary`.
 */
export function PageHeaderSlot({ name }: { name: string }) {
  return <span data-page-header-slot={name} className="contents" />;
}

/** Renders its children into the page header's `PageHeaderSlot` of that name. */
export function InPageHeader({ slot, children }: { slot: string; children: ReactNode }) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  // The header is above the section, so its slot is in the DOM by the time this runs.
  useLayoutEffect(() => {
    // The slot is another component's DOM node: it can only be found after the commit.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNode(document.querySelector<HTMLElement>(`[data-page-header-slot="${slot}"]`));
  }, [slot]);
  return node ? createPortal(children, node) : null;
}

export default PageHeader;
