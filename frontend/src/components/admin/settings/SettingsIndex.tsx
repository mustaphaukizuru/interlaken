import { useEffect, useState } from 'react';
import { ListTree } from 'lucide-react';
import { goToSection } from '@/lib/goToSection';

export type SettingsSection = { id: string; label: string };
export type SettingsGroup = { label: string; sections: SettingsSection[] };

/** The section at the top of the screen, for the index's «you are here». */
function useActiveSection(ids: string[]): string | null {
  const [active, setActive] = useState<string | null>(null);
  const key = ids.join(',');
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const seen = new Map<string, boolean>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting);
      const first = key.split(',').find((id) => seen.get(id));
      if (first) setActive(first);
    }, { rootMargin: '0px 0px -65% 0px' });
    for (const id of key.split(',')) {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    }
    return () => io.disconnect();
  }, [key]);
  return active;
}

/**
 * Ajustes «En esta página» (LIVE-CHECK 2026-12-02, C7): the page has a dozen
 * topics over several screens. On a wide screen the list sits in the right
 * column and stays in view; below that it is a «Ir a la sección» menu at the
 * top that stays in reach while scrolling. A section with unsaved changes
 * carries a dot and the words «sin guardar».
 */
export function SettingsIndex({ groups, unsaved }: { groups: SettingsGroup[]; unsaved: ReadonlySet<string> }) {
  const active = useActiveSection(groups.flatMap((g) => g.sections.map((s) => s.id)));
  return (
    <nav aria-label="Secciones de Ajustes" className="rounded-md bg-white p-4 shadow-card">
      <p className="flex items-center gap-1.5 text-sm font-semibold text-ink">
        <ListTree className="h-4 w-4 text-purple" aria-hidden="true" /> En esta página
      </p>
      {groups.map((g) => (
        <div key={g.label} className="mt-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-subtle">{g.label}</p>
          <ul className="mt-1 space-y-0.5">
            {g.sections.map((s) => {
              const here = active === s.id;
              const dirty = unsaved.has(s.id);
              return (
                <li key={s.id}>
                  <a
                    href={`#${s.id}`}
                    aria-current={here ? 'location' : undefined}
                    onClick={(e) => { e.preventDefault(); goToSection(s.id); }}
                    className={`flex items-center justify-between gap-2 rounded-sm border-l-2 px-2 py-1.5 text-sm transition-colors ${here ? 'border-purple bg-purple/5 font-semibold text-ink' : 'border-transparent text-muted hover:bg-cream hover:text-ink'}`}
                  >
                    <span>{s.label}</span>
                    {dirty && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-coral-700">
                        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-coral" /> sin guardar
                      </span>
                    )}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** Below 1280 px: one «Ir a la sección» menu, kept at the top while the page scrolls. */
export function SettingsJumpMenu({ groups, unsaved }: { groups: SettingsGroup[]; unsaved: ReadonlySet<string> }) {
  const labels = new Map(groups.flatMap((g) => g.sections.map((s) => [s.id, s.label] as const)));
  const pending = [...unsaved].map((id) => labels.get(id)).filter(Boolean) as string[];
  return (
    <div className="sticky top-0 z-sticky -mx-1 mb-4 bg-cream/95 px-1 py-2 backdrop-blur-sm">
      <label htmlFor="settings-jump" className="sr-only">Ir a la sección</label>
      <select
        id="settings-jump"
        className="input-field"
        value=""
        onChange={(e) => { if (e.target.value) goToSection(e.target.value); }}
      >
        <option value="" disabled>Ir a la sección…</option>
        {groups.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.sections.map((s) => (
              <option key={s.id} value={s.id}>{s.label}{unsaved.has(s.id) ? ' (sin guardar)' : ''}</option>
            ))}
          </optgroup>
        ))}
      </select>
      {pending.length > 0 && (
        <p className="mt-1.5 text-sm text-coral-700" role="status">
          Cambios sin guardar en {pending.join(', ')}.
        </p>
      )}
    </div>
  );
}
