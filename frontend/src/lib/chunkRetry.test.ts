import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChunkLoadError, importRetryInProgress, isChunkLoadError, reloadForNewVersion, retryImport, untilOnline } from './chunkRetry';

const noWait = () => Promise.resolve();

describe('retryImport', () => {
  it('returns the module at once when the import works', async () => {
    const load = vi.fn().mockResolvedValue({ default: 'page' });
    await expect(retryImport(load, [400, 1200], noWait)).resolves.toEqual({ default: 'page' });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('tries again after a moment without signal, with the pauses asked for', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValue({ default: 'page' });
    const waits: number[] = [];
    const wait = (ms: number) => { waits.push(ms); return Promise.resolve(); };
    await expect(retryImport(load, [400, 1200], wait)).resolves.toEqual({ default: 'page' });
    expect(load).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([400, 1200]);
  });

  it('gives up with a ChunkLoadError that keeps the browser’s reason', async () => {
    const cause = new TypeError('Failed to fetch dynamically imported module: /static/assets/AdminStaffUsers-D1PrKw5N.js');
    const load = vi.fn().mockRejectedValue(cause);
    const failure = await retryImport(load, [400, 1200], noWait).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ChunkLoadError);
    expect((failure as ChunkLoadError).original).toBe(cause);
    expect((failure as ChunkLoadError).message).toContain('AdminStaffUsers-D1PrKw5N.js');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('treats an empty module as a failure (a cancelled preload error resolves with nothing)', async () => {
    const load = vi.fn().mockResolvedValue(undefined);
    await expect(retryImport(load, [1], noWait)).rejects.toBeInstanceOf(ChunkLoadError);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('says it is trying while it tries, and not after', async () => {
    let seen = false;
    const load = vi.fn().mockImplementation(() => { seen = importRetryInProgress(); return Promise.reject(new Error('x')); });
    expect(importRetryInProgress()).toBe(false);
    await retryImport(load, [], noWait).catch(() => undefined);
    expect(seen).toBe(true);
    expect(importRetryInProgress()).toBe(false);
  });
});

describe('isChunkLoadError', () => {
  it('knows its own error and each browser’s wording', () => {
    expect(isChunkLoadError(new ChunkLoadError(new Error('x')))).toBe(true);
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://interlaken.edu.mx/static/assets/A.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: https://x/A.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /static/assets/A.css'))).toBe(true);
  });

  it('is not fooled by other errors', () => {
    expect(isChunkLoadError(new Error('Maximum update depth exceeded.'))).toBe(false);
    expect(isChunkLoadError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError('texto')).toBe(false);
  });
});

describe('reloadForNewVersion', () => {
  beforeEach(() => sessionStorage.clear());

  it('reloads once, and not again within a minute', () => {
    const reload = vi.fn();
    expect(reloadForNewVersion(reload, 1_000_000)).toBe(true);
    expect(reloadForNewVersion(reload, 1_030_000)).toBe(false);
    expect(reloadForNewVersion(reload, 1_059_999)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForNewVersion(reload, 1_060_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('stays put when the browser gives no storage (nothing could stop a loop)', () => {
    const reload = vi.fn();
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(reloadForNewVersion(reload, 5)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('untilOnline', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not wait when the browser says it is online', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    let done = false;
    void untilOnline(15_000).then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it('without signal waits until it comes back', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    let done = false;
    void untilOnline(15_000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(false);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
  });

  it('tries anyway after the longest wait (the browser’s flag can be wrong)', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    let done = false;
    void untilOnline(15_000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});

describe('retryImport by default', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tries four times over about five and a half seconds before giving up', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const load = vi.fn().mockRejectedValue(new TypeError('Importing a module script failed.'));
    const result = retryImport(load).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(499);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(load).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(load).toHaveBeenCalledTimes(4);
    expect(await result).toBeInstanceOf(ChunkLoadError);
  });

  it('without signal holds the next try until the signal comes back', async () => {
    vi.useFakeTimers();
    let online = false;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    const load = vi.fn()
      .mockRejectedValueOnce(new TypeError('Importing a module script failed.'))
      .mockResolvedValue({ default: 'page' });
    const result = retryImport(load);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load).toHaveBeenCalledTimes(1);
    online = true;
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).resolves.toEqual({ default: 'page' });
    expect(load).toHaveBeenCalledTimes(2);
  });
});
