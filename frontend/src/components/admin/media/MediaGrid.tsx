import type { ReactNode } from 'react';
import { AlertCircle, Image as ImageIcon, Pencil, SearchX } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { Pagination } from '@/components/ui/Pagination';
import { parseSort, serializeSort, type SortState } from '@/components/ui/SortableTh';
import type { RowSelection } from '@/hooks/useRowSelection';
import { ADMIN_PAGE_SIZE } from '@/lib/pagination';
import { formatBytes } from '@/lib/status/AdminContentStatus';
import type { MediaAsset } from '@/services/api';

/** Shown on a card whose image has no alternative text (C24: it said «Sin alt»). */
const MISSING_ALT = 'Sin texto alternativo';

/** The orders the media API whitelists (`ordering`), in words. */
const MEDIA_SORTS: { value: string; label: string }[] = [
  { value: '', label: 'Más recientes primero' },
  { value: 'created', label: 'Más antiguas primero' },
  { value: 'filename', label: 'Nombre (A a Z)' },
  { value: '-filename', label: 'Nombre (Z a A)' },
  { value: 'alt', label: 'Sin texto alternativo primero' },
  { value: '-size', label: 'Más pesadas primero' },
  { value: 'type', label: 'Tipo de archivo' },
];

/**
 * A light checkerboard behind each thumbnail, so white logos and transparent
 * PNGs stay visible (on a white card they vanished).
 */
const CHECKER = {
  backgroundColor: 'var(--cream)',
  backgroundImage:
    'linear-gradient(45deg, var(--purple-xlight) 25%, transparent 25%), linear-gradient(-45deg, var(--purple-xlight) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--purple-xlight) 75%), linear-gradient(-45deg, transparent 75%, var(--purple-xlight) 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
} as const;

function MediaTile({ asset, selected, onToggle, onOpen }: {
  asset: MediaAsset; selected: boolean; onToggle: () => void; onOpen: () => void;
}) {
  const type = asset.content_type.replace('image/', '').toUpperCase();
  return (
    <li
      className={`relative flex flex-col overflow-hidden rounded-md bg-white ring-1 transition-shadow ${selected ? 'ring-2 ring-purple' : 'ring-line hover:shadow-card'}`}
      data-testid="media-tile"
    >
      <button
        type="button"
        onClick={onOpen}
        className="block aspect-[4/3] w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple"
        style={CHECKER}
        aria-label={`Abrir ${asset.filename}`}
        tabIndex={-1}
      >
        <img
          src={asset.urls.thumb ?? asset.urls.md ?? asset.urls.original}
          alt=""
          loading="lazy"
          className="h-full w-full object-contain"
        />
      </button>
      {/* 44 px tap target over the corner of the thumbnail. */}
      <label className="absolute left-1 top-1 flex h-11 w-11 cursor-pointer items-center justify-center">
        <span className="flex h-6 w-6 items-center justify-center rounded-sm bg-white/90 shadow-sm">
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggle}
            aria-label={`Seleccionar imagen ${asset.filename}`}
            className="h-4 w-4 cursor-pointer accent-purple"
          />
        </span>
      </label>
      {/* Compact on a phone (B12): name, alt text or its warning, one meta line, «Editar». */}
      <div className="flex flex-1 flex-col gap-1 p-2.5">
        <p className="truncate text-sm font-medium text-ink" title={asset.filename}>{asset.filename}</p>
        {asset.alt
          ? <p className="line-clamp-2 text-xs text-muted" title={asset.alt}>{asset.alt}</p>
          : (
            <p className="flex items-start gap-1 text-xs font-semibold text-danger">
              <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {MISSING_ALT}
            </p>
          )}
        <p className="mt-auto truncate pt-1 text-xs text-muted">
          {asset.referenced ? <span className="font-semibold text-info">En uso</span> : 'Sin usar'}
          <span className="tabular-nums"> · {type} · {formatBytes(asset.size)}</span>
        </p>
        <Button
          size="sm"
          variant="secondary"
          onClick={onOpen}
          aria-label={`Editar ${asset.filename}`}
          className="mt-1.5 w-full"
        >
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Editar
        </Button>
      </div>
    </li>
  );
}

/**
 * /admin/contenido/medios as a thumbnail grid (LIVE-CHECK 2026-12-02, C24):
 * the images are what staff look for, so they are the size of a card, not a
 * 48 px cell. The list contract stays the table's: the page's FilterBar,
 * server-side order and paging, selection with the bulk bar.
 */
export function MediaGrid({
  rows, count, page, onPage, sort, onSort, isLoading, isError, onRetry, selection, onOpen, toolbar, bulkBar, filtered, onClearFilters,
}: {
  rows: MediaAsset[] | undefined;
  count: number;
  page: number;
  onPage: (page: number) => void;
  sort: SortState;
  onSort: (next: SortState) => void;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  selection: RowSelection;
  onOpen: (asset: MediaAsset) => void;
  toolbar: ReactNode;
  bulkBar: ReactNode;
  /** A search or filter is on: an empty page means «no matches», not «no images». */
  filtered: boolean;
  onClearFilters: () => void;
}) {
  const keys = (rows ?? []).map((a) => a.id);
  const onPageCount = keys.filter((k) => selection.selected.has(k)).length;
  const allOnPage = keys.length > 0 && (selection.allMatching || onPageCount === keys.length);
  const sortValue = serializeSort(sort) ?? '';

  let body: ReactNode;
  if (isError) body = <ErrorState onRetry={onRetry} />;
  else if (isLoading && !rows) {
    body = (
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6" aria-hidden="true">
        {Array.from({ length: 10 }).map((_, i) => (
          <li key={i} className="overflow-hidden rounded-md ring-1 ring-line">
            <div className="skeleton aspect-[4/3] w-full" />
            <div className="space-y-2 p-2.5">
              <div className="skeleton h-3 w-3/4 rounded-sm" />
              <div className="skeleton h-3 w-1/2 rounded-sm" />
            </div>
          </li>
        ))}
      </ul>
    );
  } else if (!rows || rows.length === 0) {
    body = filtered ? (
      <EmptyState
        icon={SearchX}
        title="Sin resultados"
        description="Ninguna imagen coincide con la búsqueda o los filtros."
        action={<Button variant="secondary" size="sm" onClick={onClearFilters}>Limpiar filtros</Button>}
      />
    ) : (
      <EmptyState icon={ImageIcon} title="Sin imágenes" description="Suba las fotos del campus, niveles y galería para usarlas en las páginas." />
    );
  } else {
    body = (
      <ul
        className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
        aria-label="Imágenes de la biblioteca"
        aria-busy={isLoading || undefined}
      >
        {rows.map((a) => (
          <MediaTile
            key={a.id}
            asset={a}
            selected={selection.allMatching || selection.selected.has(a.id)}
            onToggle={() => selection.toggle(a.id)}
            onOpen={() => onOpen(a)}
          />
        ))}
      </ul>
    );
  }

  return (
    <div>
      {toolbar}
      <div className="mb-3 mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-ink">
          <input
            type="checkbox"
            className="h-4 w-4 cursor-pointer accent-purple"
            checked={allOnPage}
            disabled={keys.length === 0}
            onChange={() => selection.setPage(keys, !allOnPage)}
          />
          Seleccionar las de esta página
        </label>
        <div className="flex items-center gap-2">
          <label htmlFor="media-sort" className="text-sm text-muted">Ordenar</label>
          <select
            id="media-sort"
            className="input-field w-auto py-2"
            value={MEDIA_SORTS.some((s) => s.value === sortValue) ? sortValue : ''}
            onChange={(e) => onSort(parseSort(e.target.value))}
          >
            {MEDIA_SORTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </div>
      </div>
      {bulkBar}
      {body}
      <Pagination page={page} pageSize={ADMIN_PAGE_SIZE} count={count} onChange={onPage} itemLabel="imágenes" />
    </div>
  );
}

export default MediaGrid;
