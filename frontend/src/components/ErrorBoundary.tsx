import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, Home, RefreshCw, RotateCw, WifiOff } from 'lucide-react';
import { isChunkLoadError, reloadForNewVersion } from '@/lib/chunkRetry';
import { reportClientError } from '@/lib/clientErrors';

interface Props {
  children: ReactNode;
  /**
   * `page`: around one page, inside a layout (RouteTransition). The menu and
   * the header stay, so the person can go on somewhere else.
   * `app`: around everything, the last line of defence (a layout itself broke).
   */
  variant?: 'app' | 'page';
  /** How the page is loaded again (tests). */
  reload?: () => void;
}

interface State {
  error: Error | null;
  /** Times the content was mounted again after an error. */
  attempt: number;
  /** The app is loading its new version: nothing to read, nothing to press. */
  reloading: boolean;
}

/** The «No se pudo cargar esta página» screen is up: the signal coming back loads the page again. */
const waitingForSignal = (s: State): boolean => Boolean(s.error && !s.reloading && isChunkLoadError(s.error));

/**
 * What a person sees when a page breaks, instead of a blank screen.
 *
 * Before 2026-12-09 there was one boundary around the whole app: one page that
 * broke replaced everything, menu included, and the only ways out were a
 * reload (which broke again) or the home page. Now:
 *
 *  - a page that breaks is mounted again once by itself (a passing error never
 *    reaches the person);
 *  - if it breaks again, the screen stays inside the layout and offers
 *    «Reintentar»; the menu still works, and opening another page clears it
 *    (RouteTransition gives every page its own boundary);
 *  - code that could not be loaded is not a broken page: the new version is
 *    loaded once (a deploy removed the old files), or, without signal,
 *    «Reintentar» loads the page again, and so does the signal coming back;
 *  - every error that reaches the screen is reported to the server
 *    (lib/clientErrors), so it does not depend on someone sending a photo.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, attempt: 0, reloading: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('ErrorBoundary atrapó un error:', error, info.componentStack);
    if (isChunkLoadError(error)) {
      if (navigator.onLine !== false && reloadForNewVersion(this.reload)) {
        reportClientError('reload', error, info.componentStack);
        this.setState({ reloading: true });
        return;
      }
      reportClientError('chunk', error, info.componentStack);
      return;
    }
    if (this.state.attempt === 0) {
      // In the log, not an alarm: if the second mount works nobody saw anything.
      reportClientError('unhandled', error, info.componentStack);
      this.setState({ error: null, attempt: 1 });
      return;
    }
    reportClientError('render', error, info.componentStack);
  }

  componentDidUpdate(_prevProps: Props, prevState: State) {
    const waiting = waitingForSignal(this.state);
    if (waiting === waitingForSignal(prevState)) return;
    if (waiting) window.addEventListener('online', this.reload);
    else window.removeEventListener('online', this.reload);
  }

  componentWillUnmount() {
    window.removeEventListener('online', this.reload);
  }

  private reload = () => (this.props.reload ?? (() => window.location.reload()))();

  private retry = () => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  render() {
    const { error, attempt, reloading } = this.state;
    if (!error) return <Fragment key={attempt}>{this.props.children}</Fragment>;

    const app = (this.props.variant ?? 'app') === 'app';
    const frame = app
      ? 'flex min-h-screen items-center justify-center bg-cream-2 px-4 py-16'
      : 'flex min-h-[50vh] items-center justify-center px-4 py-12';

    if (reloading) {
      return (
        <div role="status" aria-live="polite" className={frame}>
          <div className="flex flex-col items-center gap-4 text-center">
            <div className="h-10 w-10 animate-spin rounded-full border-4 border-brand-100 border-t-brand-600" aria-hidden="true" />
            <p className="text-muted">Cargando la versión nueva…</p>
          </div>
        </div>
      );
    }

    const chunk = isChunkLoadError(error);
    const Icon = chunk ? WifiOff : AlertTriangle;
    return (
      <div role="alert" className={frame}>
        <div className="mx-auto flex max-w-xl flex-col items-center text-center">
          {app ? (
            <img src="/assets/logo-isotipo.webp" alt="" width={72} height={72} className="mb-6 h-[72px] w-[72px]" />
          ) : (
            <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-md bg-danger-bg">
              <Icon size={28} className="text-danger" aria-hidden="true" />
            </div>
          )}
          <h1 className="font-head text-fluid-xl font-bold text-ink">
            {chunk ? 'No se pudo cargar esta página' : 'No pudimos mostrar esta página'}
          </h1>
          <p className="mt-3 text-muted">
            {chunk
              ? navigator.onLine === false
                ? 'No hay conexión a internet. La página se cargará sola cuando vuelva la conexión.'
                : 'Puede ser la conexión. Revise su internet e intente de nuevo.'
              : app
                ? 'Ocurrió un error inesperado. Intente de nuevo; si vuelve a pasar, avise al colegio.'
                : 'Ocurrió un error inesperado. Intente de nuevo; si vuelve a pasar, puede seguir en otra sección del menú y avisar al colegio.'}
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            {chunk ? (
              <button type="button" onClick={this.reload} className="btn-pink">
                <RefreshCw size={16} aria-hidden="true" /> Reintentar
              </button>
            ) : (
              <>
                <button type="button" onClick={this.retry} className="btn-pink">
                  <RotateCw size={16} aria-hidden="true" /> Reintentar
                </button>
                <button type="button" onClick={this.reload} className="btn-outline">
                  <RefreshCw size={16} aria-hidden="true" /> Recargar página
                </button>
              </>
            )}
            {app && (
              <a href="/" className="btn-outline">
                <Home size={16} aria-hidden="true" /> Ir al inicio
              </a>
            )}
          </div>
        </div>
      </div>
    );
  }
}
