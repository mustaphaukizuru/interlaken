import { render, screen, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { lazyOptional } from './chunkRetry';
import { lazySection } from '@/cms/sections/kit';

/**
 * 2026-12-11: a phone dropped one request for the home page's lower sections.
 * They were loaded with a bare `lazy(import)`: no second try, and the sections
 * sharing that request failed with «Cannot read properties of undefined
 * (reading 'HomeLevels')». Pages had retried since 2026-12-09; sections and
 * the small extras had not.
 */
const Hello = () => <p>hola</p>;
const failing = (times: number, module: Record<string, unknown>) => {
  let calls = 0;
  return vi.fn(() => (calls++ < times ? Promise.reject(new TypeError('Importing a module script failed.')) : Promise.resolve(module)));
};

describe('lazySection', () => {
  it('asks again when the request for the section drops, and then shows it', async () => {
    const load = failing(2, { HomeLevels: Hello });
    const Section = lazySection(load, 'HomeLevels');
    render(<Section />);
    expect(await screen.findByText('hola', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('asks again when the module arrives empty (a cancelled preload error)', async () => {
    let calls = 0;
    const load = vi.fn(() => Promise.resolve(calls++ === 0 ? (undefined as unknown as Record<string, unknown>) : { HomeLevels: Hello }));
    const Section = lazySection(load, 'HomeLevels');
    render(<Section />);
    expect(await screen.findByText('hola', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('lazyOptional', () => {
  it('shows the extra when its code arrives', async () => {
    const Extra = lazyOptional(() => Promise.resolve({ default: Hello }));
    render(<Extra />);
    expect(await screen.findByText('hola')).toBeInTheDocument();
  });

  it('shows nothing, and breaks nothing, when its code never arrives', async () => {
    // Four tries over about 5.5 s (lib/chunkRetry): the clock is moved on, not waited for.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const load = vi.fn(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')));
      const Extra = lazyOptional(load);
      const { container } = render(<div><p>la página</p><Extra /></div>);
      await vi.advanceTimersByTimeAsync(5_500);
      await waitFor(() => expect(load).toHaveBeenCalledTimes(4));
      await waitFor(() => expect(container.querySelectorAll('p')).toHaveLength(1));
      expect(screen.getByText('la página')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('every on-demand load', () => {
  it('retries: no bare lazy(import) or un-caught import() outside the retry helper', () => {
    const root = join(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const bare: string[] = [];
    for (const file of files) {
      const rel = relative(root, file).replace(/\\/g, '/');
      if (rel === 'lib/chunkRetry.ts' || rel.startsWith('test/')) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        // `lazy(() => import(` or `lazy(async () => … await import(` without a retry on the line
        if (/\blazy\(/.test(line) && /\bimport\(/.test(line) && !/retryImport\(/.test(line)) bare.push(`${rel}:${i + 1}`);
        if (/\bvoid import\(/.test(line) && !/\.catch\(/.test(line)) bare.push(`${rel}:${i + 1}`);
      });
    }
    expect(bare).toEqual([]);
  });
});
