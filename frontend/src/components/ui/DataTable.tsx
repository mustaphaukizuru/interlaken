import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { MoreHorizontal, SearchX } from 'lucide-react';
import { SortableTh, type SortState } from '@/components/ui/SortableTh';
import { TableSkeleton } from '@/components/ui/TableSkeleton';
import { ErrorState } from '@/components/ui/ErrorState';
import { EmptyState } from '@/components/ui/EmptyState';
import { Button } from '@/components/ui/Button';
import { Pagination } from '@/components/ui/Pagination';
import { Dropdown } from '@/components/ui/Dropdown';
import { ColumnControls } from '@/components/admin/ColumnControls';
import { ADMIN_PAGE_SIZE } from '@/lib/pagination';
import { decideFit, newFitMemory } from '@/lib/tableFit';
import { plural, singularOf } from '@/lib/plural';
import { useTablePrefs } from '@/hooks/useTablePrefs';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useReturnHighlight } from '@/hooks/useReturnHighlight';
import type { DataTableSelection, RowKey } from '@/hooks/useRowSelection';
import { TableToolbarSlot, type TableToolbarSlotValue } from './tableToolbarSlot';

export type { DataTableSelection, RowKey } from '@/hooks/useRowSelection';

export interface Column<Row> {
  /** Stable key for prefs (visibility, widths). Falls back to `header`. */
  id?: string;
  /** Header text and the `data-label` phones show next to each value. */
  header: string;
  /** Text for the columns popover when `header` is an abbreviation or icon. */
  label?: string;
  cell: (row: Row) => ReactNode;
  /** Present = sortable; the key the API whitelists for `?ordering=`. */
  sortKey?: string;
  align?: 'left' | 'right';
  /** Extra classes for the td (e.g. "whitespace-nowrap text-muted"). */
  className?: string;
  /** Extra classes for the th. */
  headerClassName?: string;
  /** Can be hidden from the columns popover (default true). */
  hideable?: boolean;
  /** Hidden until the person shows it. */
  defaultHidden?: boolean;
  /** Initial width in px (resizable tables); persisted widths win. */
  width?: number;
  minWidth?: number;
  /** Cut a text cell to this many px with an ellipsis; the full text shows as a tooltip. */
  truncate?: number;
  /** `low`: left out of the phone cards (below md), and the first to go when
   *  the table does not fit its box at wider sizes (A6); «Columnas» lists it
   *  as «sin espacio» and brings it back on request. Default: always shown. */
  priority?: 'high' | 'low';
  /**
   * The part this column plays in a record card on phones (below md). When any
   * column of a table declares one, the card is real markup with fixed places
   * instead of the table's cells restyled into a grid of labelled values
   * (review of 2026-12-12: labels outweighed the data, and a blank field made
   * the ones after it change place from one record to the next):
   *
   *  - `title`: who or what the record is (one per table; first line);
   *  - `meta`: an identifier that needs no label («6° Primaria A», a
   *    matrícula). All of them read as one line joined by « · »; a blank one
   *    is left out and nothing else moves;
   *  - `status`: the record's one status, always bottom left;
   *  - `figure`: its one number, always bottom right, after `cardLabel`;
   *  - `detail`: a value that needs its label, written «Etiqueta: valor»;
   *  - `hidden` (and any column with no role): not on the card.
   */
  card?: 'title' | 'meta' | 'status' | 'figure' | 'detail' | 'hidden';
  /** The short label before a `figure` or `detail` on the card (default: `header`; `''` writes a detail with no label). */
  cardLabel?: string;
  /** What the card shows when it differs from the table cell (plain text for a `meta`). */
  cardCell?: (row: Row) => ReactNode;
  /** A `figure` with no value: `dash` (default) keeps its place with a muted
   *  dash, for a number every record has (a balance); `none` leaves the place
   *  empty, for one that only some records have (days waiting, attendees). */
  cardEmpty?: 'dash' | 'none';
}

/** What a cell renders when it has nothing to show: one muted dash, everywhere. */
const BLANK = '—';
const isBlank = (v: ReactNode) => v === null || v === undefined || v === false || v === '' || v === BLANK;

function renderCell(value: ReactNode, truncate?: number): { content: ReactNode; blank: boolean } {
  if (isBlank(value)) return { content: <span className="text-subtle">{BLANK}</span>, blank: true };
  if (truncate && (typeof value === 'string' || typeof value === 'number')) {
    return {
      content: <span className="block truncate" style={{ maxWidth: truncate }} title={String(value)}>{value}</span>,
      blank: false,
    };
  }
  return { content: value, blank: false };
}

interface Props<Row> {
  columns: Column<Row>[];
  rows: Row[] | undefined;
  rowKey: (row: Row) => RowKey;
  /** Server-side sort state; omit both to render plain headers. */
  sort?: SortState;
  onSort?: (next: SortState) => void;
  /** Server-side paging; omit to render no pager. */
  page?: number;
  count?: number;
  onPage?: (page: number) => void;
  pageSize?: number;
  /** Plural noun of the rows («alumnos»): the pager and the count heading use it. */
  itemLabel?: string;
  /**
   * The count heading above the list («231 alumnos», C25, live check
   * 2026-12-02: some lists said how many records they had, most did not).
   * On by default for console lists (those with a `tableId`), worded from
   * `itemLabel`; pass both forms for a longer noun, or `false` for a table
   * that is part of something else (an import preview).
   */
  countLabel?: readonly [one: string, many: string] | false;
  isLoading?: boolean;
  isError?: boolean;
  onRetry?: () => void;
  empty?: { icon: LucideIcon; title: string; description?: string; action?: ReactNode };
  /** Pass while filters or a search are active: an empty result then reads
   *  «Sin resultados» with a «Limpiar filtros» action instead of the
   *  first-use `empty` state (which says there is nothing at all). */
  noResults?: { onClear?: () => void; title?: string; description?: string };
  /** Row-level className, e.g. to dim cancelled rows. */
  rowClassName?: (row: Row) => string;
  /** Extra classes on the scroll wrapper: `hidden md:block` for a desktop-only
   *  table that sits next to a phone card list, or `border-0` inside a card. */
  wrapClassName?: string;

  // ── v2 (Data Ops round, C6) ─────────────────────────────────────────────
  /** Persisted prefs key (`interlaken:table:<id>`); required for column controls to persist. */
  tableId?: string;
  /** Row selection; pass the result of `useRowSelection` directly. */
  selection?: DataTableSelection;
  /** Rows that can take part in the selection (default: all); the others show no checkbox. */
  isRowSelectable?: (row: Row) => boolean;
  /** Search + filters + export live here, above the table; stays visible in every state. */
  toolbar?: ReactNode;
  /** Rendered between the toolbar and the table (BulkActionBar). */
  bulkBar?: ReactNode;
  /** Column visibility popover + density toggle + reset. */
  columnControls?: boolean;
  /** First data column stays visible while scrolling sideways (≥ md). */
  pinFirstColumn?: boolean;
  /** The row actions stay visible at the right edge while scrolling sideways (≥ lg). */
  pinActions?: boolean;
  /** Pointer-drag column widths, persisted per table (≥ md). */
  resizable?: boolean;
  onRowClick?: (row: Row) => void;
  stickyHeader?: boolean;
  /** Per-row actions in a last column; collapses to an overflow menu below lg. */
  rowActions?: (row: Row) => ReactNode;
  /** Accessible name of a row, used by the selection checkbox and the actions menu. */
  rowLabel?: (row: Row) => string;
  /** Screen-reader caption for the table. */
  caption?: string;
  /** Key of the record shown beside the table (a side panel that is not a
   *  dialog); when it goes back to null, its row is pointed at again. Detail
   *  routes and dialogs opened from a row are noticed without it. */
  openKey?: RowKey | null;
}

const MIN_WIDTH = 56;

/**
 * The admin data table, once.
 *
 * Eight console pages each hand-rolled the same shape: `.admin-table-wrap` +
 * `.admin-table`, a thead, a tbody with `data-label` on every td (that is what
 * the <768px card layout in index.css reads), and around it the same
 * loading / error / empty / pagination branches in a slightly different order.
 *
 * v2 adds, all optional and off by default: selection with "select all
 * matching", a toolbar slot that survives the loading/empty/error states,
 * column visibility + density persisted per `tableId`, a pinned first column,
 * pointer-resizable widths, row click and a row-actions column. Sorting and
 * paging stay server-side (the props are the URL state the page already keeps).
 */
export function DataTable<Row>({
  columns, rows, rowKey, sort, onSort, page, count: countProp, onPage, pageSize = ADMIN_PAGE_SIZE, itemLabel = 'resultados',
  countLabel, isLoading, isError, onRetry, empty, noResults, rowClassName, wrapClassName = '',
  tableId, selection, toolbar, bulkBar, columnControls = false, pinFirstColumn = false, pinActions = false, resizable = false,
  onRowClick, stickyHeader = true, rowActions, isRowSelectable, rowLabel, caption, openKey,
}: Props<Row>) {
  const count = countProp ?? 0;
  const cols = useMemo(
    () => columns.map((c) => ({ ...c, id: c.id ?? c.header, hideable: c.hideable ?? true })),
    [columns],
  );
  const defaultHidden = useMemo(() => cols.filter((c) => c.defaultHidden).map((c) => c.id), [cols]);
  const prefs = useTablePrefs(tableId, { defaultHidden });
  const isMd = useMediaQuery('(min-width: 768px)');
  // ── fit to the box (A6, live check 2026-12-02) ──
  // Low-priority columns stay out of the phone cards, and leave the table
  // first when it is wider than its box (1,359 px of Alumnos in a 904 px
  // column at 1280). `fitRef` remembers the width they needed, so they come
  // back when there is room again, with some to spare: the room depends on the
  // answer (a scroll bar comes and goes), see lib/tableFit. «Columnas» can bring
  // one back anyway (`forced`, for this visit only); the table then scrolls,
  // with a cue.
  const [squeezed, setSqueezed] = useState(false);
  const fitRef = useRef(newFitMemory());
  const [forced, setForced] = useState<ReadonlySet<string>>(() => new Set());
  const force = useCallback((id: string, shown: boolean) => setForced((prev) => {
    const next = new Set(prev);
    if (shown) next.add(id); else next.delete(id);
    return next;
  }), []);
  const autoHidden = useMemo(
    () => new Set(cols.filter((c) => c.priority === 'low' && (!isMd || squeezed) && !forced.has(c.id)).map((c) => c.id)),
    [cols, isMd, squeezed, forced],
  );
  const visible = useMemo(
    () => cols.filter((c) => (!c.hideable || !prefs.isHidden(c.id)) && !autoHidden.has(c.id)),
    [cols, prefs, autoHidden],
  );
  // Phones: record cards with fixed places, for tables whose columns declare a role (`Column.card`).
  const roleCards = !isMd && cols.some((c) => c.card);
  const cardParts = (row: Row) => {
    const shown = cols.filter((c) => c.card && c.card !== 'hidden' && !(c.hideable && prefs.isHidden(c.id)));
    const value = (c: (typeof cols)[number]) => {
      const v = (c.cardCell ?? c.cell)(row);
      return isBlank(v) ? null : v;
    };
    const of = (role: Column<Row>['card']) => shown.filter((c) => c.card === role);
    const present = (list: typeof shown) => list.map((c) => ({ c, v: value(c) })).filter((x) => x.v !== null);
    const title = cols.find((c) => c.card === 'title') ?? cols[0];
    const [figure] = of('figure');
    return {
      title: (title.cardCell ?? title.cell)(row),
      meta: present(of('meta')),
      status: present(of('status'))[0],
      details: present(of('detail')),
      figure: figure ? { c: figure, v: value(figure) } : undefined,
    };
  };
  // A low column that is on screen and could still make room.
  const canSqueeze = cols.some((c) => c.priority === 'low' && !forced.has(c.id) && !(c.hideable && prefs.isHidden(c.id)));
  const isLg = useMediaQuery('(min-width: 1024px)');
  const canResize = resizable && isMd;

  // Live widths while dragging (persisted on pointer-up through prefs).
  const [dragWidths, setDragWidths] = useState<Record<string, number>>({});
  const widthOf = (id: string, fallback?: number) => dragWidths[id] ?? prefs.widths[id] ?? fallback;
  const anyWidth = canResize && visible.some((c) => widthOf(c.id, c.width) !== undefined);

  const startResize = (e: PointerEvent<HTMLSpanElement>, id: string, minWidth: number) => {
    const th = e.currentTarget.parentElement as HTMLElement | null;
    if (!th) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = th.getBoundingClientRect().width;
    const handle = e.currentTarget;
    handle.setPointerCapture?.(e.pointerId);
    handle.classList.add('admin-table__resizer--active');
    let last = startW;
    const onMove = (ev: globalThis.PointerEvent) => {
      last = Math.max(minWidth, Math.round(startW + ev.clientX - startX));
      setDragWidths((w) => ({ ...w, [id]: last }));
    };
    const onUp = () => {
      handle.classList.remove('admin-table__resizer--active');
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      prefs.setWidth(id, last);
      setDragWidths((w) => {
        const next = { ...w };
        delete next[id];
        return next;
      });
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  // ── selection ──
  const pageKeys = useMemo(
    () => (rows ?? []).filter((r) => !isRowSelectable || isRowSelectable(r)).map(rowKey),
    [rows, rowKey, isRowSelectable],
  );
  const selectedOnPage = selection ? pageKeys.filter((k) => selection.selected.has(k)).length : 0;
  const allOnPage = !!selection && pageKeys.length > 0 && (selection.allMatching || selectedOnPage === pageKeys.length);
  const someOnPage = !!selection && !allOnPage && selectedOnPage > 0;
  const headRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headRef.current) headRef.current.indeterminate = someOnPage;
  }, [someOnPage]);
  const togglePage = () => {
    if (!selection) return;
    const next = new Set(selection.selected);
    if (allOnPage) pageKeys.forEach((k) => next.delete(k));
    else pageKeys.forEach((k) => next.add(k));
    selection.onChange(next);
  };
  const toggleRow = (key: RowKey) => {
    if (!selection) return;
    const next = new Set(selection.allMatching ? pageKeys : selection.selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selection.onChange(next);
  };
  // Phones (B12): no checkbox row on every card; «Seleccionar varios» (in the
  // table options) turns selection on, and stays on while anything is picked.
  const [selectMode, setSelectMode] = useState(false);
  const selecting = !isMd && !!selection && (selectMode || selection.allMatching || selection.selected.size > 0);
  // «Terminar» also drops what was picked (the bulk bar goes with it).
  const toggleSelectMode = useCallback(() => {
    if (!selecting) {
      setSelectMode(true);
      return;
    }
    setSelectMode(false);
    if (selection?.allMatching && selection.onClear) selection.onClear();
    else if (selection?.selected.size) selection.onChange(new Set());
  }, [selecting, selection]);
  const matching = selection?.allMatchingCount ?? count;
  const showSelectAllMatching =
    !!selection?.onSelectAllMatching && allOnPage && !selection.allMatching && matching > selection.selected.size;

  // ── «volver a la misma fila» ──
  // The row a person opened (detail route, dialog, side panel) is tinted for
  // about 2 s when they come back, and scrolled into view only if hidden.
  const tableRef = useRef<HTMLTableElement>(null);
  const back = useReturnHighlight({
    listId: tableId ?? caption,
    keys: rows && !isError ? pageKeys : undefined,
    settled: !isLoading,
    openKey,
    rootRef: tableRef,
  });
  // A link, a button or the row itself may open the record: remember the row.
  // Form controls (the selection checkbox, inline edits) open nothing.
  const noteRowOpen = (key: RowKey) => (e: MouseEvent<HTMLTableRowElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('input,select,textarea,label')) return;
    if (!onRowClick && !target.closest('a[href],button,[role="menuitem"]')) return;
    back.noteOpen(key);
  };

  // Choosing cards on a phone: a tap anywhere on the card (its name link
  // included) picks it instead of opening it. The checkbox and the «⋯» menu
  // keep their own behaviour.
  const rowClickCapture = (key: RowKey) => (e: MouseEvent<HTMLTableRowElement>) => {
    if (!selecting) {
      noteRowOpen(key)(e);
      return;
    }
    if ((e.target as HTMLElement).closest('input,label,td.admin-table__actions')) return;
    e.preventDefault();
    e.stopPropagation();
    toggleRow(key);
  };

  // ── row click ──
  const rowClick = (row: Row) => (e: MouseEvent<HTMLTableRowElement>) => {
    // Interactive children keep their own behaviour (links, buttons, inputs, labels).
    if ((e.target as HTMLElement).closest('a,button,input,select,textarea,label,[role="menu"]')) return;
    // Choosing cards on a phone: a tap on the card picks it.
    if (selecting) {
      if (!isRowSelectable || isRowSelectable(row)) toggleRow(rowKey(row));
      return;
    }
    onRowClick?.(row);
  };
  const rowKeyDown = (row: Row) => (e: KeyboardEvent<HTMLTableRowElement>) => {
    if (!onRowClick || e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      back.noteOpen(rowKey(row));
      onRowClick(row);
    }
  };

  const labelOf = (row: Row) => rowLabel?.(row) ?? `fila ${String(rowKey(row))}`;
  const pinLeft = selection ? 44 : 0;

  // ── fit + scroll cues ──
  // Measured after every render that can change the widths; the cue lives in
  // data attributes on the frame (no re-render while scrolling).
  const frameRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const hasBody = !isError && !!rows && rows.length > 0;
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const wrap = wrapRef.current;
    const table = tableRef.current;
    if (!frame || !wrap || !table) return;
    const edges = () => {
      const max = wrap.scrollWidth - wrap.clientWidth;
      frame.toggleAttribute('data-more-left', isMd && wrap.scrollLeft > 1);
      frame.toggleAttribute('data-more-right', isMd && wrap.scrollLeft < max - 1);
    };
    const measure = () => {
      const avail = wrap.clientWidth;
      const width = table.offsetWidth;
      if (isMd && avail > 0) {
        const step = decideFit(fitRef.current, { squeezed, canSqueeze, avail, width, now: performance.now() });
        if (step) {
          setSqueezed(step === 'squeeze');
          return;
        }
      }
      // A table that fits stops being a scroll box (B2): the page scrolls it
      // and the sticky header holds on to the page, not to a 68vh box.
      wrap.toggleAttribute('data-fits', width <= avail + 1 && getComputedStyle(wrap).maxHeight === 'none');
      edges();
    };
    measure();
    wrap.addEventListener('scroll', edges, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(wrap);
    ro?.observe(table);
    return () => {
      wrap.removeEventListener('scroll', edges);
      ro?.disconnect();
    };
  }, [isMd, squeezed, canSqueeze, visible, rows, hasBody]);

  // ── table options (columns, density, «Seleccionar varios») ──
  // On phones a FilterBar takes them into its first row (tableToolbarSlot).
  const [claims, setClaims] = useState(0);
  const claim = useCallback(() => {
    setClaims((n) => n + 1);
    return () => setClaims((n) => n - 1);
  }, []);
  const colOptions = useMemo(
    () => cols.map((c) => ({ id: c.id, label: c.label ?? c.header, hideable: c.hideable || c.priority === 'low' })),
    [cols],
  );
  const hasSelection = !!selection;
  const phoneOptions = useMemo(() => (!isMd && (columnControls || hasSelection) ? (
    <ColumnControls
      compact
      prefs={prefs}
      columns={colOptions}
      columnsList={columnControls}
      autoHidden={autoHidden}
      forced={forced}
      onForce={force}
      selectMode={hasSelection ? { on: selecting, toggle: toggleSelectMode } : undefined}
    />
  ) : null), [isMd, columnControls, hasSelection, prefs, colOptions, autoHidden, forced, force, selecting, toggleSelectMode]);
  const slot = useMemo<TableToolbarSlotValue>(() => ({ node: phoneOptions, claim }), [phoneOptions, claim]);
  const ownOptions = isMd
    ? columnControls && (
      <ColumnControls className="ml-auto" prefs={prefs} columns={colOptions} autoHidden={autoHidden} forced={forced} onForce={force} />
    )
    : claims === 0 && phoneOptions && <div className="ml-auto">{phoneOptions}</div>;
  const hasToolbar = Boolean(toolbar) || Boolean(ownOptions);

  let body: ReactNode;
  if (isError) body = <ErrorState onRetry={onRetry} />;
  else if (isLoading && !rows) body = <TableSkeleton />;
  else if ((!rows || rows.length === 0) && noResults) {
    body = (
      <EmptyState
        icon={SearchX}
        title={noResults.title ?? 'Sin resultados'}
        description={noResults.description ?? 'Nada coincide con la búsqueda o los filtros.'}
        action={noResults.onClear ? (
          <Button variant="secondary" size="sm" onClick={noResults.onClear}>Limpiar filtros</Button>
        ) : undefined}
      />
    );
  } else if (!rows || rows.length === 0) {
    body = empty ? <EmptyState icon={empty.icon} title={empty.title} description={empty.description} action={empty.action} /> : null;
  } else {
    const sortable = sort && onSort;
    body = (
      <div ref={frameRef} className="admin-table-frame" data-pin-actions={pinActions && rowActions ? '' : undefined}>
      <div
        ref={wrapRef}
        className={`admin-table-wrap ${wrapClassName}`.trim()}
        data-layout={isMd ? 'table' : 'cards'}
        data-cards={roleCards ? 'roles' : undefined}
        data-selecting={selecting || undefined}
        aria-busy={isLoading || undefined}
      >
        <table
          ref={tableRef}
          className={[
            'admin-table',
            prefs.density === 'dense' ? 'admin-table--dense' : '',
            pinFirstColumn ? 'admin-table--pin-first' : '',
            pinActions ? 'admin-table--pin-actions' : '',
            stickyHeader ? '' : 'admin-table--static',
            onRowClick ? 'admin-table--clickable' : '',
          ].filter(Boolean).join(' ')}
          style={{
            tableLayout: anyWidth ? 'fixed' : undefined,
            ['--pin-left' as string]: `${pinLeft}px`,
          }}
        >
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead>
            <tr>
              {selection && (
                <th scope="col" className="admin-table__select" style={{ width: 44 }}>
                  {/* The label is the tap target: 32 px around a 16 px box (B5). None when no row can be picked. */}
                  {pageKeys.length > 0 && (
                    <label className="inline-flex h-8 w-8 cursor-pointer items-center justify-center align-middle">
                      <input
                        ref={headRef}
                        type="checkbox"
                        className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40"
                        aria-label={allOnPage ? 'Quitar la selección de esta página' : 'Seleccionar todas las filas de esta página'}
                        checked={allOnPage}
                        onChange={togglePage}
                      />
                    </label>
                  )}
                </th>
              )}
              {visible.map((c, i) => {
                const width = canResize ? widthOf(c.id, c.width) : undefined;
                const pin = pinFirstColumn && i === 0 ? 'admin-table__pin' : '';
                const style = width ? { width, minWidth: c.minWidth ?? MIN_WIDTH } : c.minWidth ? { minWidth: c.minWidth } : undefined;
                const resizer = canResize ? (
                  <span
                    className="admin-table__resizer"
                    data-testid={`resize-${c.id}`}
                    aria-hidden="true"
                    onPointerDown={(e) => startResize(e, c.id, c.minWidth ?? MIN_WIDTH)}
                    onDoubleClick={() => prefs.setWidth(c.id, null)}
                  />
                ) : null;
                return sortable && c.sortKey ? (
                  <SortableTh
                    key={c.id}
                    columnKey={c.sortKey}
                    sort={sort}
                    onSort={onSort}
                    align={c.align}
                    className={`${pin} ${c.headerClassName ?? ''}`.trim()}
                    style={style}
                    after={resizer}
                  >
                    {c.header}
                  </SortableTh>
                ) : (
                  <th
                    key={c.id}
                    scope="col"
                    style={style}
                    className={`${c.align === 'right' ? 'text-right' : ''} ${pin} ${c.headerClassName ?? ''}`.trim()}
                  >
                    {c.header}
                    {resizer}
                  </th>
                );
              })}
              {rowActions && (
                <th scope="col" className="admin-table__actions text-right">
                  <span className="sr-only">Acciones</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const key = rowKey(row);
              const canSelect = !isRowSelectable || isRowSelectable(row);
              const isSelected = !!selection && canSelect && (selection.allMatching || selection.selected.has(key));
              const flash = back.flashProps(key);
              return (
                // Row click is a pointer shortcut; the same target is always
                // reachable through a link/button in a cell, and the row itself
                // takes Enter/Space when focused.
                <tr
                  key={key}
                  className={[rowClassName?.(row), isSelected ? 'admin-table__row--selected' : '', flash?.className].filter(Boolean).join(' ') || undefined}
                  data-last-opened={flash?.['data-last-opened']}
                  aria-selected={selection ? isSelected : undefined}
                  onClickCapture={rowClickCapture(key)}
                  onClick={onRowClick || selecting ? rowClick(row) : undefined}
                  onKeyDown={onRowClick ? rowKeyDown(row) : undefined}
                  tabIndex={onRowClick ? 0 : undefined}
                >
                  {selection && (
                    <td className="admin-table__select" data-label="Seleccionar">
                      {canSelect && (
                        <label className="inline-flex h-8 w-8 cursor-pointer items-center justify-center align-middle">
                          <input
                            type="checkbox"
                            className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40"
                            aria-label={`Seleccionar ${labelOf(row)}`}
                            checked={isSelected}
                            onChange={() => toggleRow(key)}
                          />
                        </label>
                      )}
                    </td>
                  )}
                  {roleCards ? (() => {
                    const parts = cardParts(row);
                    return (
                      <td className="admin-table__card" colSpan={Math.max(1, visible.length)}>
                        <div className="record-card">
                          <div className="record-card__title">{parts.title}</div>
                          {parts.meta.length > 0 && (
                            <p className="record-card__meta">
                              {parts.meta.map(({ c, v }, i) => (
                                <Fragment key={c.id}>
                                  {i > 0 && <span aria-hidden="true"> · </span>}
                                  <span><span className="sr-only">{c.header}: </span>{v}</span>
                                </Fragment>
                              ))}
                            </p>
                          )}
                          {parts.details.map(({ c, v }) => (
                            <p key={c.id} className="record-card__detail">
                              {c.cardLabel !== '' && <span className="text-subtle">{c.cardLabel ?? c.header}: </span>}{v}
                            </p>
                          ))}
                          {(parts.status || parts.figure) && (
                            <div className="record-card__foot">
                              <div className="min-w-0">
                                {parts.status && <><span className="sr-only">{parts.status.c.header}: </span>{parts.status.v}</>}
                              </div>
                              {parts.figure && (parts.figure.v !== null || parts.figure.c.cardEmpty !== 'none') && (
                                <div className="record-card__figure">
                                  <span className="record-card__figure-label">{parts.figure.c.cardLabel ?? parts.figure.c.header}</span>
                                  <span className="record-card__figure-value">{parts.figure.v ?? <span className="font-normal text-subtle">{BLANK}</span>}</span>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </td>
                    );
                  })() : visible.map((c, i) => {
                    const { content, blank } = renderCell(c.cell(row), c.truncate);
                    return (
                      <td
                        key={c.id}
                        data-label={c.header}
                        className={[
                          c.align === 'right' ? 'num' : '',
                          pinFirstColumn && i === 0 ? 'admin-table__pin' : '',
                          // The card's title on phones (B12).
                          i === 0 ? 'admin-table__lead' : '',
                          blank ? 'admin-table__blank' : '',
                          c.className ?? '',
                        ].filter(Boolean).join(' ') || undefined}
                      >
                        {content}
                      </td>
                    );
                  })}
                  {rowActions && (
                    <td className="admin-table__actions" data-label="Acciones">
                      {isLg ? (
                        <div className="flex items-center justify-end gap-1">{rowActions(row)}</div>
                      ) : (
                        <Dropdown
                          width={220}
                          trigger={({ open, toggle }) => (
                            <button
                              type="button"
                              onClick={toggle}
                              aria-expanded={open}
                              aria-haspopup="true"
                              aria-label={`Acciones de ${labelOf(row)}`}
                              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm text-subtle hover:bg-cream hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 md:min-h-[36px] md:min-w-[36px]"
                            >
                              <MoreHorizontal size={18} aria-hidden="true" />
                            </button>
                          )}
                        >
                          {() => <div className="flex flex-col gap-1 p-2">{rowActions(row)}</div>}
                        </Dropdown>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      </div>
    );
  }

  // «231 alumnos» (C25): the server total on a paged list, the rows otherwise.
  const words = countLabel === false ? null : countLabel ?? (tableId ? [singularOf(itemLabel), itemLabel] as const : null);
  const total = countProp ?? rows?.length;
  const countHeading = words && !isError && rows && total !== undefined ? plural(total, words[0], words[1]) : null;

  return (
    <>
      {countHeading && (
        <h2 className="table-count" aria-live="polite" data-testid="table-count">{countHeading}</h2>
      )}
      {hasToolbar && (
        <TableToolbarSlot.Provider value={slot}>
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
            {toolbar && <div className="min-w-0 flex-1 basis-full md:basis-0">{toolbar}</div>}
            {ownOptions}
          </div>
        </TableToolbarSlot.Provider>
      )}
      {selecting && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-sm bg-brand-50 px-3 text-sm text-brand-700" role="status">
          <span>
            {selection?.allMatching
              ? `${matching.toLocaleString('es-MX')} seleccionadas`
              : selection?.selected.size
                ? `${selection.selected.size} seleccionadas: toque una tarjeta para quitarla o agregarla`
                : 'Toque las tarjetas que quiera seleccionar'}
          </span>
          <button type="button" onClick={toggleSelectMode} className="min-h-[44px] shrink-0 font-semibold underline underline-offset-2 hover:text-ink">
            Terminar
          </button>
        </div>
      )}
      {bulkBar}
      {/* The bulk bar carries the select-all-matching affordance itself; the
          inline banner is for tables that render selection without a bar. */}
      {selection && !bulkBar && (showSelectAllMatching || selection.allMatching) && (
        <p className="mb-2 rounded-sm bg-brand-50 px-3 py-2 text-sm text-brand-700" role="status">
          {selection.allMatching ? (
            <>
              Las <strong>{matching.toLocaleString('es-MX')}</strong> filas que coinciden con los filtros están seleccionadas.{' '}
              {selection.onClear && (
                <button type="button" onClick={selection.onClear} className="font-semibold underline underline-offset-2 hover:text-ink">
                  Limpiar selección
                </button>
              )}
            </>
          ) : (
            <>
              Las {pageKeys.length} filas de esta página están seleccionadas.{' '}
              <button type="button" onClick={selection.onSelectAllMatching} className="font-semibold underline underline-offset-2 hover:text-ink">
                Seleccionar las {matching.toLocaleString('es-MX')} que coinciden
              </button>
            </>
          )}
        </p>
      )}
      {body}
      {page !== undefined && onPage && rows && rows.length > 0 && (
        <Pagination page={page} pageSize={pageSize} count={count} onChange={onPage} itemLabel={itemLabel} />
      )}
    </>
  );
}

export default DataTable;
