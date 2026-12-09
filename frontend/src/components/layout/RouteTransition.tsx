import { type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { ErrorBoundary } from '@/components/ErrorBoundary';

/**
 * Fades + lifts route content in on each navigation. Keyed by pathname so the
 * wrapper remounts and replays the CSS entrance, while the surrounding layout
 * (nav, sidebar, top bar) stays put. Reduced-motion users get an instant swap —
 * the `.route-enter` keyframe is disabled under prefers-reduced-motion.
 *
 * Every page also gets its own error boundary here: a page that breaks shows
 * its error inside the layout (the menu keeps working), and because the
 * wrapper remounts on each navigation, opening another page clears it.
 */
export function RouteTransition({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <div key={pathname} className="route-enter">
      <ErrorBoundary variant="page">{children}</ErrorBoundary>
    </div>
  );
}

export default RouteTransition;
