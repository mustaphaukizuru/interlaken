import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

/**
 * Pages load their code on demand. A request for that code can fail for two
 * very different reasons, and before 2026-12-09 both ended the same way (a
 * page reload at once, then the whole-app error screen):
 *
 *  - a moment without signal (school wifi): trying again a second later works,
 *    and a reload there can land on the browser's «sin conexión» page;
 *  - the file is gone because a new version was deployed while the page was
 *    open: only loading the app again helps.
 *
 * So a page import is tried up to three times first. If it still fails, the
 * error boundary (components/ErrorBoundary) loads the new version once, or
 * shows «Reintentar» when there is no signal.
 */

const RELOAD_KEY = 'interlaken.reloadedAt';
const RELOAD_EVERY_MS = 60_000;
const DELAYS_MS: readonly number[] = [400, 1200];

let retrying = 0;

/** True while a page import is still trying: the `vite:preloadError` listener in main.tsx leaves it alone. */
export const importRetryInProgress = (): boolean => retrying > 0;

/** A page's code could not be loaded, after every try. */
export class ChunkLoadError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super(`No se pudo cargar el código de la página: ${original instanceof Error ? original.message : String(original)}`);
    this.name = 'ChunkLoadError';
    this.original = original;
  }
}

const CHUNK_MESSAGE = /dynamically imported module|importing a module script failed|unable to preload css/i;

/** Also true for the browsers' own wording, when the import was not wrapped. */
export function isChunkLoadError(error: unknown): boolean {
  const e = error as { name?: unknown; message?: unknown } | null | undefined;
  if (!e) return false;
  return e.name === 'ChunkLoadError' || CHUNK_MESSAGE.test(String(e.message ?? ''));
}

const sleep = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

/** `load()` with two more tries (after 0.4 s and 1.2 s). Rejects with ChunkLoadError. */
export async function retryImport<T>(
  load: () => Promise<T>,
  delays: readonly number[] = DELAYS_MS,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  retrying += 1;
  try {
    let last: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        const loaded = await load();
        // A listener that cancels `vite:preloadError` turns the failure into `undefined`.
        if (loaded == null) throw new Error('El módulo llegó vacío');
        return loaded;
      } catch (error) {
        last = error;
        if (attempt < delays.length) await wait(delays[attempt]);
      }
    }
    throw new ChunkLoadError(last);
  } finally {
    retrying -= 1;
  }
}

/** `React.lazy` that tries the import again before giving up. */
export function lazyWithRetry<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): LazyExoticComponent<T> {
  return lazy(() => retryImport(load));
}

/**
 * `lazyWithRetry` for an extra the page works without (the cookie banner, a
 * notice, the account menu, an icon). When its code cannot be loaded after
 * every try, `fallback` is shown in its place (nothing by default): a banner
 * that did not arrive must not take the page down with it.
 */
export function lazyOptional<T extends ComponentType<any>>(load: () => Promise<{ default: T }>, fallback?: T): LazyExoticComponent<T> {
  const Nothing = (() => null) as unknown as T;
  return lazy(() => retryImport(load).catch(() => ({ default: fallback ?? Nothing })));
}

/**
 * Load the app again because its code files changed (a deploy). At most once a
 * minute, so a real outage cannot loop. True when the reload was started.
 */
export function reloadForNewVersion(reload: () => void = () => window.location.reload(), now: number = Date.now()): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
    if (now - last < RELOAD_EVERY_MS) return false;
    sessionStorage.setItem(RELOAD_KEY, String(now));
  } catch {
    return false; // no storage, no way to stop a loop: stay
  }
  reload();
  return true;
}
