import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';

/**
 * The way back from a record to its list (C3, live check 2026-12-02: back
 * links came purple and underlined on one page, grey on the next, «Volver a
 * cafetería» here and «Expedientes» there). Always this: an arrow and the
 * name of the place it goes back to.
 */
export function BackLink({ to, label, className = '' }: { to: string; label: string; className?: string }) {
  return (
    <Link to={to} className={`back-link ${className}`.trim()}>
      <ArrowLeft size={16} aria-hidden="true" className="shrink-0" />
      {label}
    </Link>
  );
}

export default BackLink;
