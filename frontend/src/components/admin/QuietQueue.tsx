import type { ReactNode } from 'react';
import { CheckCircle2 } from 'lucide-react';

/**
 * A work queue with nothing in it, as one short line (C33, live check
 * 2026-12-02): the POS tab showed four empty sections of 450 to 500 px each,
 * so a quiet day was 3.5 phone screens of nothing. The queue's title stays (it
 * is still a place to look), the long how-to text and the big empty
 * illustration go; they come back with the first item.
 */
export function QuietQueue({ title, message, actions, children }: {
  title: string;
  /** What «empty» means here, in one sentence. */
  message: string;
  /** Buttons that still make sense with nothing listed (e.g. «Subir reporte de MultiCobros»). */
  actions?: ReactNode;
  /** A note that must not be hidden (money filtered out of view, for instance). */
  children?: ReactNode;
}) {
  return (
    <section aria-label={title} className="card !py-3.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <CheckCircle2 className="h-5 w-5 shrink-0 text-green-700" aria-hidden="true" />
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="font-head text-[15px] font-semibold leading-snug text-ink">{title}</h2>
          <p className="text-sm text-muted">{message}</p>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export default QuietQueue;
