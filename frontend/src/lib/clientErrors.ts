import { useAuthStore } from '@/store/authStore';
import { isChunkLoadError } from './chunkRetry';

/**
 * The browser tells the server when the app breaks on someone's screen.
 *
 * On 2026-12-09 «Usuarios» fell for the school's admin at one window size and
 * nothing reached the server: no request failed, so the logs were clean and
 * the cause took a morning to find. A report carries what was missing then:
 * the message, the code location, the page, the window size and the version.
 * The server logs it and emails the people who maintain the site
 * (backend/apps/core/client_errors.py).
 *
 * What is sent: no form values, no query string, no token; the account's id
 * and role only. The server masks emails and CURPs again before it logs.
 */

export type ClientErrorKind =
  /** A page fell to the error screen. */
  | 'render'
  /** A page's code could not be loaded and the person is looking at «Reintentar». */
  | 'chunk'
  /** The app loaded itself again because its code files changed (counted, not an alarm). */
  | 'reload'
  /** An error no screen showed: outside rendering (a click handler, a timer), or a page that recovered by itself. */
  | 'unhandled';

export interface ClientErrorReport {
  kind: ClientErrorKind;
  message: string;
  stack: string;
  component_stack: string;
  path: string;
  build: string;
  viewport: string;
  online: boolean;
  user_id: number | null;
  role: string;
}

const ENDPOINT = `${import.meta.env.VITE_API_BASE_URL || ''}/api/v1/core/client-errors/`;
const MAX_PER_PAGE_LOAD = 5;
const LIMITS = { message: 300, stack: 3000, component_stack: 1500 } as const;

/** File name of the app's entry script: says which version this tab is running. */
export function entryBuild(doc: Document = document): string {
  const src = doc.querySelector('script[type="module"][src]')?.getAttribute('src') ?? '';
  return (src.split('?')[0].split('/').pop() ?? '').slice(0, 80);
}

const messageOf = (error: unknown): string => {
  const original = (error as { original?: unknown } | null)?.original;
  const own = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return original instanceof Error ? `${own} (${original.name}: ${original.message})` : own;
};

export function buildReport(kind: ClientErrorKind, error: unknown, componentStack?: string | null): ClientErrorReport {
  const user = useAuthStore.getState().user;
  const scale = Math.round((window.devicePixelRatio || 1) * 100) / 100;
  return {
    kind,
    message: messageOf(error).slice(0, LIMITS.message),
    stack: (error instanceof Error ? error.stack ?? '' : '').slice(0, LIMITS.stack),
    component_stack: (componentStack ?? '').slice(0, LIMITS.component_stack),
    // The address without its query: links carry one-time tokens there.
    path: window.location.pathname.slice(0, 200),
    build: entryBuild(),
    viewport: `${window.innerWidth}x${window.innerHeight}@${scale}`,
    online: navigator.onLine !== false,
    user_id: typeof user?.id === 'number' ? user.id : null,
    role: typeof user?.role === 'string' ? user.role : '',
  };
}

function post(report: ClientErrorReport): void {
  // Development and tests log to the console only (VITE_REPORT_CLIENT_ERRORS=1 sends from a dev server, to try it).
  if (!import.meta.env.PROD && import.meta.env.VITE_REPORT_CLIENT_ERRORS !== '1') return;
  try {
    // No cookies and no Authorization: an expired session must not turn the
    // report into a 401, and the endpoint needs neither. `keepalive` lets it
    // leave while the page reloads.
    void fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      credentials: 'omit',
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    /* a report must never break anything */
  }
}

let transport: (report: ClientErrorReport) => void = post;
const sent = new Set<string>();
/** Messages an error screen already reported: the window hears some of them too. */
const onScreen = new Set<string>();

/** Tests: replace the sender and forget what was sent. */
export function setClientErrorTransport(next: ((report: ClientErrorReport) => void) | null): void {
  transport = next ?? post;
  sent.clear();
  onScreen.clear();
}

/** Report once per distinct error, at most five per page load. Never throws. */
export function reportClientError(kind: ClientErrorKind, error: unknown, componentStack?: string | null): void {
  try {
    const report = buildReport(kind, error, componentStack);
    if (kind !== 'unhandled') onScreen.add(report.message);
    const key = `${kind}|${report.message.slice(0, 120)}`;
    if (sent.has(key) || sent.size >= MAX_PER_PAGE_LOAD) return;
    sent.add(key);
    transport(report);
  } catch {
    /* a report must never break anything */
  }
}

const NOISE = /ResizeObserver loop|Script error\.?$/i;
const NOT_OURS = new Set(['AxiosError', 'CanceledError', 'AbortError']);

/** Errors from this app's own code, not a browser extension or a third-party script. */
function ours(error: unknown, filename?: string): error is Error {
  if (!(error instanceof Error) || NOT_OURS.has(error.name) || NOISE.test(error.message)) return false;
  if (isChunkLoadError(error)) return false; // lib/chunkRetry and the error boundary deal with those
  const origin = window.location.origin;
  return `${filename ?? ''}\n${error.stack ?? ''}`.includes(origin);
}

/** A moment later: an error screen reports the same error itself, with more detail. */
const SETTLE_MS = 1000;

/** Errors that no screen shows (a click handler, a timer, a forgotten promise) leave a trace too. */
export function installGlobalErrorReports(target: Window = window): void {
  const later = (error: Error) => {
    window.setTimeout(() => {
      if (!onScreen.has(messageOf(error).slice(0, LIMITS.message))) reportClientError('unhandled', error);
    }, SETTLE_MS);
  };
  target.addEventListener('error', (event) => {
    if (ours(event.error, event.filename)) later(event.error);
  });
  target.addEventListener('unhandledrejection', (event) => {
    if (ours(event.reason)) later(event.reason);
  });
}
