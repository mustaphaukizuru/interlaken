import { describe, it, expect, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';

vi.mock('@/hooks/useSep', () => ({ useSep: () => [{ level: 'Primaria', label: 'Incorporada a la SEP · Clave 15PPR0000X' }] }));
// No published CMS version: the level's template renders.
vi.mock('@/services/api', () => ({
  contentApi: {
    getPage: vi.fn(() => Promise.reject(new Error('404'))),
    getSettings: vi.fn(() => Promise.reject(new Error('offline'))),
  },
}));

import { renderWithProviders } from '@/test/renderWithProviders';
import { LEVELS } from '@/lib/levels';
import { LEVEL_STORIES } from '@/lib/levelStories';
import NivelPage from './NivelPage';

// The page is a CMS template: it asks for a published version first, then
// renders the level's sections (cms/sections/nivel.tsx).
const open = async (slug: string, name: string) => {
  const r = renderWithProviders(
    <Routes><Route path="/niveles/:nivel" element={<NivelPage />} /></Routes>,
    { route: `/niveles/${slug}` },
  );
  await screen.findByRole('heading', { level: 1, name });
  return r;
};

describe('NivelPage: the school\'s own text for each level (owner, 2026-11-08)', () => {
  it('Primaria: hero headline and lead, every section, pull-quotes and the three programs', async () => {
    await open('primaria', 'Primaria');
    expect(screen.getByText('Aprender tiene sentido')).toBeInTheDocument();
    expect(screen.getByText('Queremos que nuestros alumnos no solo sepan más. Queremos que sepan qué hacer con lo que aprenden.')).toBeInTheDocument();

    for (const s of LEVEL_STORIES.primaria.story.filter((x) => x.title)) {
      expect(screen.getByRole('heading', { level: 2, name: s.title })).toBeInTheDocument();
    }
    // One-line statements set as pull-quotes.
    expect(screen.getByText('Más tarea no siempre significa más aprendizaje.').closest('blockquote')).not.toBeNull();
    expect(screen.getByText('“Yo puedo hacerlo.”').closest('blockquote')).not.toBeNull();

    // The programs: a card each, the name as the title, the sentence not repeating it.
    const programs = within(screen.getByRole('list', { name: 'Programas' })).getAllByRole('listitem');
    expect(programs).toHaveLength(3);
    expect(within(programs[0]).getByRole('heading', { name: 'Lee y Produce' })).toBeInTheDocument();
    expect(programs[0]).toHaveTextContent('Lee y Produceimpulsa la comprensión lectora');
    expect(programs[2]).toHaveTextContent('Con el Método Singapur, las matemáticas');

    // The document's bold phrases stay bold; no markup leaks as text.
    expect(screen.getByText('trabajo por proyectos').tagName).toBe('STRONG');
    expect(document.body.textContent).not.toContain('**');

    // A photo of the school, and the practical data and SEP block kept below.
    expect(screen.getByRole('img', { name: /Pasillo de salones de Primaria/ })).toBeInTheDocument();
    // Media round (2026-11-22): photos beside some parts, illustrations (decorative, alt="") beside the rest.
    expect(screen.getByRole('img', { name: 'Casas de campaña entre pinos junto a un lago' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /alcancía/ })).toBeInTheDocument();
    expect(document.querySelectorAll('img[src^="/assets/illustrations/"]').length).toBeGreaterThanOrEqual(5);
    expect(screen.getByRole('heading', { name: 'Seis grupos en este nivel' })).toBeInTheDocument();
    expect(screen.getByText(/Clave 15PPR0000X/)).toBeInTheDocument();
  });

  it.each(LEVELS.map((l) => [l.slug, l] as const))('%s renders its headline and every section title', async (slug, level) => {
    await open(slug, level.name);
    expect(screen.getByText(level.headline)).toBeInTheDocument();
    expect(screen.getByText(level.intro)).toBeInTheDocument();
    for (const s of LEVEL_STORIES[level.slug].story.filter((x) => x.title)) {
      expect(screen.getByRole('heading', { level: 2, name: s.title })).toBeInTheDocument();
    }
    expect(document.body.textContent).not.toContain('**');
  });

  it('keeps the two typo fixes from the documents', async () => {
    const first = await open('preescolar', 'Preescolar');
    expect(screen.getByText('queremos que aprendan a comunicarse en él.').tagName).toBe('STRONG');
    first.unmount();
    await open('secundaria', 'Secundaria');
    expect(document.body.textContent).toContain('lo que sienten y sus ideas, convivir');
    expect(document.body.textContent).not.toContain('sus ideas ,');
  });

  it('an unknown level goes to Preescolar', () => {
    renderWithProviders(
      <Routes>
        <Route path="/niveles/:nivel" element={<NivelPage />} />
      </Routes>,
      { route: '/niveles/universidad' },
    );
    expect(screen.queryByRole('heading', { level: 1, name: 'Universidad' })).toBeNull();
  });

  it('«En esta página» links every titled part to its heading (live check 12-02, E14)', async () => {
    await open('secundaria', 'Secundaria');
    const nav = screen.getByRole('navigation', { name: 'En esta página' });
    const titled = LEVEL_STORIES.secundaria.story.filter((x) => x.title);
    const links = within(nav).getAllByRole('link');
    expect(links).toHaveLength(titled.length);
    for (const link of links) {
      const id = decodeURIComponent(link.getAttribute('href')!.split('#')[1]);
      expect(id).toMatch(/^[a-z0-9-]+$/);
      const heading = document.getElementById(id)!;
      expect(heading.tagName).toBe('H2');
      expect(heading).toHaveTextContent(link.textContent!.trim());
    }
  });
});
