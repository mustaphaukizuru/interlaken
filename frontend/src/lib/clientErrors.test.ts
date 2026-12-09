import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/authStore';
import { ChunkLoadError } from './chunkRetry';
import { buildReport, entryBuild, installGlobalErrorReports, reportClientError, setClientErrorTransport, type ClientErrorReport } from './clientErrors';

let sent: ClientErrorReport[];

beforeEach(() => {
  sent = [];
  setClientErrorTransport((report) => { sent.push(report); });
  useAuthStore.setState({ user: null, isAuthenticated: false });
  window.history.replaceState({}, '', '/admin/usuarios?token=SECRETO&q=ana');
});

afterEach(() => setClientErrorTransport(null));

describe('buildReport', () => {
  it('says what broke, where, in which window and for whom, and nothing else', () => {
    useAuthStore.setState({ user: { id: 7, role: 'admin', email: 'colegio@interlaken.com.mx' } as any });
    const report = buildReport('render', new Error('Maximum update depth exceeded.'), '\n    at DataTable\n    at Card');
    expect(report.kind).toBe('render');
    expect(report.message).toBe('Error: Maximum update depth exceeded.');
    expect(report.component_stack).toContain('DataTable');
    expect(report.path).toBe('/admin/usuarios');
    expect(report.viewport).toMatch(/^\d+x\d+@[\d.]+$/);
    expect(report.user_id).toBe(7);
    expect(report.role).toBe('admin');
    expect(JSON.stringify(report)).not.toContain('SECRETO');
    expect(JSON.stringify(report)).not.toContain('colegio@');
  });

  it('keeps the browser’s reason for code that would not load', () => {
    const report = buildReport('chunk', new ChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /static/assets/A-1.js')));
    expect(report.message).toContain('ChunkLoadError');
    expect(report.message).toContain('A-1.js');
  });

  it('cuts long texts and accepts things that are not errors', () => {
    const big = new Error('x'.repeat(5000));
    big.stack = 's'.repeat(9000);
    const report = buildReport('unhandled', big, 'c'.repeat(9000));
    expect(report.message.length).toBe(300);
    expect(report.stack.length).toBe(3000);
    expect(report.component_stack.length).toBe(1500);
    expect(buildReport('unhandled', 'solo texto').message).toBe('solo texto');
    expect(buildReport('unhandled', 'solo texto').user_id).toBeNull();
  });
});

describe('entryBuild', () => {
  it('reads the file name of the entry script', () => {
    const doc = document.implementation.createHTMLDocument('x');
    doc.head.innerHTML = '<script type="module" crossorigin src="/static/assets/index-BqX3f9aL.js?v=1"></script>';
    expect(entryBuild(doc)).toBe('index-BqX3f9aL.js');
    expect(entryBuild(document.implementation.createHTMLDocument('y'))).toBe('');
  });
});

describe('reportClientError', () => {
  it('sends each distinct error once', () => {
    reportClientError('render', new Error('uno'));
    reportClientError('render', new Error('uno'));
    reportClientError('render', new Error('dos'));
    expect(sent.map((r) => r.message)).toEqual(['Error: uno', 'Error: dos']);
  });

  it('stops after five per page load (a loop of errors is not a loop of requests)', () => {
    for (let i = 0; i < 12; i += 1) reportClientError('unhandled', new Error(`error ${i}`));
    expect(sent).toHaveLength(5);
  });

  it('never throws, even when the sender does', () => {
    setClientErrorTransport(() => { throw new Error('sin red'); });
    expect(() => reportClientError('render', new Error('x'))).not.toThrow();
  });
});

describe('installGlobalErrorReports', () => {
  const fire = (target: EventTarget, type: string, init: Record<string, unknown>) => {
    const event = new Event(type);
    Object.assign(event, init);
    target.dispatchEvent(event);
  };
  const ours = (message: string, name = 'Error') => {
    const error = new Error(message);
    error.name = name;
    error.stack = `${name}: ${message}\n    at save (${window.location.origin}/static/assets/AdminCaja-CUBdGKOO.js:1:2)`;
    return error;
  };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reports errors from the app’s own code and leaves the rest alone', () => {
    const target = new EventTarget() as unknown as Window;
    installGlobalErrorReports(target);
    fire(target, 'error', { error: ours('no se pudo leer total'), filename: `${window.location.origin}/static/assets/AdminCaja-CUBdGKOO.js` });
    fire(target, 'unhandledrejection', { reason: ours('promesa sin atender') });
    // a browser extension, a request that failed, layout noise, code that would not load, a non-error
    const foreign = new Error('extensión'); foreign.stack = 'Error: extensión\n    at chrome-extension://abc/content.js:1:1';
    fire(target, 'error', { error: foreign, filename: 'chrome-extension://abc/content.js' });
    fire(target, 'unhandledrejection', { reason: ours('Network Error', 'AxiosError') });
    fire(target, 'error', { error: ours('ResizeObserver loop completed with undelivered notifications.') });
    fire(target, 'unhandledrejection', { reason: ours('Failed to fetch dynamically imported module: /static/assets/A.js', 'TypeError') });
    fire(target, 'unhandledrejection', { reason: 'cancelado' });
    fire(target, 'error', { error: null, filename: '' });
    expect(sent).toEqual([]); // a moment later, see the next test
    vi.advanceTimersByTime(1000);
    expect(sent.map((r) => [r.kind, r.message])).toEqual([
      ['unhandled', 'Error: no se pudo leer total'],
      ['unhandled', 'Error: promesa sin atender'],
    ]);
  });

  it('does not repeat what an error screen already reported', () => {
    const target = new EventTarget() as unknown as Window;
    installGlobalErrorReports(target);
    const error = ours('Maximum update depth exceeded.');
    fire(target, 'error', { error, filename: `${window.location.origin}/static/assets/DataTable-CxErx4nn.js` });
    reportClientError('render', error, 'at DataTable');
    vi.advanceTimersByTime(1000);
    expect(sent.map((r) => r.kind)).toEqual(['render']);
  });
});
