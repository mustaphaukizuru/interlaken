import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';

/**
 * A family history's toolbar (D4, live check 2026-12-02): one simple filter in
 * sight, the dates and the order behind «Más filtros», the files behind a
 * small «Descargar» menu. The console keeps its full toolbars; a family looks
 * at «this month» and, now and then, downloads it.
 */
export function HistoryToolbar({ primary, more, moreActive = false, download, className = '' }: {
  /** The one control always in sight (the movement type, the payment status). */
  primary?: ReactNode;
  /** Dates and order, folded away until asked for. */
  more?: ReactNode;
  /** A folded filter is in use: start unfolded and mark the toggle. */
  moreActive?: boolean;
  /** The «Descargar» menu. */
  download?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(moreActive);
  const panelId = useId();
  return (
    <div className={`print:hidden ${className}`}>
      <div className="flex flex-wrap items-center gap-2">
        {primary}
        {more && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls={panelId}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-sm px-3 text-sm font-semibold text-muted transition-colors hover:bg-ink/5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
          >
            <SlidersHorizontal size={16} aria-hidden="true" /> Más filtros
            {moreActive && <span className="h-2 w-2 rounded-full bg-purple" aria-hidden="true" />}
            {moreActive && <span className="sr-only"> (en uso)</span>}
            <ChevronDown size={16} aria-hidden="true" className={`transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        )}
        {download && <div className="ml-auto">{download}</div>}
      </div>
      {more && open && (
        <div id={panelId} className="mt-3 space-y-3 rounded-md bg-cream-2/70 p-3">
          {more}
        </div>
      )}
    </div>
  );
}

export default HistoryToolbar;
