import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';
import { ChunkLoadError } from '@/lib/chunkRetry';
import { setClientErrorTransport, type ClientErrorReport } from '@/lib/clientErrors';

let sent: ClientErrorReport[];
let failures: number;
const quiet = (event: Event) => event.preventDefault();

/**
 * Breaks while `failures` is above zero, one less on every mount. In an effect,
 * so it is exactly once per mount: React calls a component that throws while
 * rendering several times before it gives the error to a boundary.
 */
function Page({ error = new Error('Maximum update depth exceeded.') }: { error?: Error }) {
  useLayoutEffect(() => {
    if (failures > 0) {
      failures -= 1;
      throw error;
    }
  }, [error]);
  return <p>Usuarios del personal</p>;
}

beforeEach(() => {
  sent = [];
  failures = 0;
  sessionStorage.clear();
  setClientErrorTransport((report) => { sent.push(report); });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // React reports a caught error to the window as well: keep the test output readable.
  window.addEventListener('error', quiet);
});

afterEach(() => {
  window.removeEventListener('error', quiet);
  setClientErrorTransport(null);
  vi.restoreAllMocks();
});

describe('ErrorBoundary', () => {
  it('shows the page when nothing breaks', () => {
    render(<ErrorBoundary variant="page"><Page /></ErrorBoundary>);
    expect(screen.getByText('Usuarios del personal')).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('mounts a page that broke once again by itself: the person sees the page, not an error', () => {
    failures = 1;
    render(<ErrorBoundary variant="page"><Page /></ErrorBoundary>);
    expect(screen.getByText('Usuarios del personal')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // a trace in the log (a warning there), not an alarm
    expect(sent.map((r) => r.kind)).toEqual(['unhandled']);
  });

  it('a page that keeps breaking shows «Reintentar» inside the layout and is reported once', () => {
    failures = 99;
    render(<ErrorBoundary variant="page"><Page /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'No pudimos mostrar esta página' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reintentar/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Recargar página/ })).toBeInTheDocument();
    // the menu is still there for that: no «Ir al inicio» on a page
    expect(screen.queryByRole('link', { name: /Ir al inicio/ })).not.toBeInTheDocument();
    expect(sent.map((r) => [r.kind, r.message])).toEqual([
      ['unhandled', 'Error: Maximum update depth exceeded.'],
      ['render', 'Error: Maximum update depth exceeded.'],
    ]);
    expect(sent[1].component_stack).toContain('Page');

    // still broken: the screen stays, and no second report for the same error
    fireEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(sent).toHaveLength(2);

    // fixed: «Reintentar» brings the page back
    failures = 0;
    fireEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(screen.getByText('Usuarios del personal')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('«Recargar página» loads the page again', () => {
    failures = 99;
    const reload = vi.fn();
    render(<ErrorBoundary variant="page" reload={reload}><Page /></ErrorBoundary>);
    fireEvent.click(screen.getByRole('button', { name: /Recargar página/ }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('around the whole app it also offers the way home', () => {
    failures = 99;
    render(<ErrorBoundary><Page /></ErrorBoundary>);
    expect(screen.getByRole('link', { name: /Ir al inicio/ })).toHaveAttribute('href', '/');
    expect(screen.getByRole('button', { name: /Reintentar/ })).toBeInTheDocument();
  });

  describe('code that could not be loaded', () => {
    const gone = new ChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /static/assets/AdminStaffUsers-D1PrKw5N.js'));

    it('loads the new version once, and says so while it does', () => {
      failures = 99;
      const reload = vi.fn();
      render(<ErrorBoundary variant="page" reload={reload}><Page error={gone} /></ErrorBoundary>);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('Cargando la versión nueva');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(sent.map((r) => r.kind)).toEqual(['reload']);
    });

    it('does not reload twice within a minute: it shows «Reintentar» and reports it', () => {
      sessionStorage.setItem('interlaken.reloadedAt', String(Date.now()));
      failures = 99;
      const reload = vi.fn();
      render(<ErrorBoundary variant="page" reload={reload}><Page error={gone} /></ErrorBoundary>);
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByRole('heading', { name: 'No se pudo cargar esta página' })).toBeInTheDocument();
      expect(sent.map((r) => r.kind)).toEqual(['chunk']);
      expect(sent[0].message).toContain('AdminStaffUsers-D1PrKw5N.js');
      fireEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('without signal it does not reload into the browser’s offline page', () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      failures = 99;
      const reload = vi.fn();
      render(<ErrorBoundary variant="page" reload={reload}><Page error={gone} /></ErrorBoundary>);
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByRole('heading', { name: 'No se pudo cargar esta página' })).toBeInTheDocument();
      expect(screen.getByText(/se cargará sola cuando vuelva la conexión/)).toBeInTheDocument();
    });

    it('loads the page by itself when the signal comes back, once', () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      failures = 99;
      const reload = vi.fn();
      const { unmount } = render(<ErrorBoundary variant="page" reload={reload}><Page error={gone} /></ErrorBoundary>);
      expect(reload).not.toHaveBeenCalled();
      window.dispatchEvent(new Event('online'));
      expect(reload).toHaveBeenCalledTimes(1);
      unmount();
      window.dispatchEvent(new Event('online'));
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('a page that broke for another reason does not reload when the signal comes back', () => {
      failures = 99;
      const reload = vi.fn();
      render(<ErrorBoundary variant="page" reload={reload}><Page /></ErrorBoundary>);
      window.dispatchEvent(new Event('online'));
      expect(reload).not.toHaveBeenCalled();
    });

    it('is never mounted again by itself: a failed import stays failed', () => {
      sessionStorage.setItem('interlaken.reloadedAt', String(Date.now()));
      failures = 1;
      render(<ErrorBoundary variant="page" reload={vi.fn()}><Page error={gone} /></ErrorBoundary>);
      expect(screen.getByRole('heading', { name: 'No se pudo cargar esta página' })).toBeInTheDocument();
    });
  });
});
