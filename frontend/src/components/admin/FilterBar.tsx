import { useId, useRef, useState, type ReactNode } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { useUrlFilters } from '@/hooks/useUrlFilters';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { DateRangeFilter } from '@/components/ui/DateRangeFilter';
import { formatDate } from '@/lib/dateText';
import { useTableToolbarSlot } from '@/components/ui/tableToolbarSlot';
import { ActiveFilterChips, type FilterChip } from '@/components/admin/ActiveFilterChips';
import { SearchInput } from '@/components/admin/SearchInput';
import { StatusTabs, type StatusTabsProps } from '@/components/admin/StatusTabs';

export interface FilterSelect {
  /** URL param. */
  key: string;
  /** Accessible name and chip prefix. */
  label: string;
  options: { value: string; label: string }[];
  allLabel?: string;
}

export interface FilterBarProps {
  search?: { paramKey?: string; placeholder: string; label?: string; /** Chip prefix, default "Búsqueda". */ chipLabel?: string };
  tabs?: Omit<StatusTabsProps, 'className'>;
  selects?: FilterSelect[];
  dateRange?: { idPrefix: string; fromKey?: string; toKey?: string; label?: string };
  /** Chips for filters the page owns (e.g. `alumno` set from a link). */
  extraChips?: FilterChip[];
  /** Extra controls rendered in the first row, after the selects (on phones,
   *  at the foot of the «Filtros» panel). */
  children?: ReactNode;
  className?: string;
}

/**
 * The toolbar of an admin list (Data Ops round, C6): search, status tabs,
 * selects, date range and the active-filter chips, every piece URL-synced
 * through `useUrlFilters`, so a page declares its filters instead of wiring
 * each one. "Limpiar todo" clears every param the bar knows about.
 *
 * Phones (B1, live check 2026-12-02): the search stays in view and every
 * other filter goes behind one «Filtros» button that carries how many are on,
 * with a one-line summary under it, so the first records show on the first
 * screen (Admisiones put its first record at about 1,220 px). Short laptop
 * screens (720 px tall or less) get the same row (B2).
 */
export function FilterBar({ search, tabs, selects = [], dateRange, extraChips = [], children, className = '' }: FilterBarProps) {
  const { get, set } = useUrlFilters();
  const phone = useMediaQuery('(max-width: 767px)');
  // Short laptop screens too (B2: 1536 x 639 at 125 %, the office laptop, put
  // the first row of Alumnos below the fold behind two rows of filters).
  const short = useMediaQuery('(max-height: 720px)');
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const searchKey = search?.paramKey ?? 'q';
  const fromKey = dateRange?.fromKey ?? 'desde';
  const toKey = dateRange?.toKey ?? 'hasta';
  const tabsKey = tabs?.paramKey ?? 'estado';
  const hasPanel = Boolean(tabs || selects.length || dateRange || children);
  const collapsed = (phone || short) && hasPanel;
  // The table's own options (columns, «Seleccionar varios») join this row on phones.
  const tableOptions = useTableToolbarSlot(collapsed && phone);

  const chips: FilterChip[] = [];
  const q = search ? get(searchKey) : '';
  if (q) chips.push({ key: searchKey, label: `${search?.chipLabel ?? 'Búsqueda'}: “${q}”`, onClear: () => set({ [searchKey]: null, page: null }) });
  if (tabs) {
    const v = get(tabsKey);
    const opt = tabs.options.find((o) => o.value === v);
    // "Filtrar por acción" → "Acción: Modificación".
    const noun = (tabs.label ?? 'Estado').replace(/^Filtrar por /i, '');
    const prefix = noun.charAt(0).toUpperCase() + noun.slice(1);
    if (v) chips.push({ key: tabsKey, label: `${prefix}: ${opt?.label ?? v}`, onClear: () => set({ [tabsKey]: null, page: null }) });
  }
  for (const s of selects) {
    const v = get(s.key);
    if (v) chips.push({ key: s.key, label: `${s.label}: ${s.options.find((o) => o.value === v)?.label ?? v}`, onClear: () => set({ [s.key]: null, page: null }) });
  }
  const from = dateRange ? get(fromKey) : '';
  const to = dateRange ? get(toKey) : '';
  // Dates read dd/mm/aaaa everywhere, like the tables (B7).
  if (from || to) chips.push({ key: 'fechas', label: `Fechas: ${formatDate(from) || '…'} a ${formatDate(to) || '…'}`, onClear: () => set({ [fromKey]: null, [toKey]: null, page: null }) });
  chips.push(...extraChips);

  // One URL update for everything (several `set` calls in a row would race).
  const clear = (withSearch: boolean) => {
    const updates: Record<string, null> = { page: null };
    if (search && withSearch) updates[searchKey] = null;
    if (tabs) updates[tabsKey] = null;
    for (const s of selects) updates[s.key] = null;
    if (dateRange) {
      updates[fromKey] = null;
      updates[toKey] = null;
    }
    set(updates);
    extraChips.forEach((c) => c.onClear());
  };
  const clearAll = () => clear(true);
  const clearFilters = () => clear(false);

  const selectEls = selects.map((s) => (
    <select
      key={s.key}
      className={collapsed ? 'input-field w-full' : 'input-field min-w-[160px] flex-[1_1_180px] lg:w-auto lg:flex-none'}
      aria-label={s.label}
      value={get(s.key)}
      onChange={(e) => set({ [s.key]: e.target.value || null, page: null })}
    >
      <option value="">{s.allLabel ?? `${s.label}: todos`}</option>
      {s.options.map((o) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  ));
  const dateEl = dateRange && (
    <DateRangeFilter
      idPrefix={dateRange.idPrefix}
      inputs="text"
      value={{ from, to }}
      onChange={(r) => set({ [fromKey]: r.from || null, [toKey]: r.to || null, page: null })}
    />
  );

  if (collapsed) {
    // The search is in view, so it is not counted or repeated in the summary.
    const filters = chips.filter((c) => c.key !== searchKey);
    const n = filters.length;
    return (
      <div className={`space-y-2 ${className}`.trim()}>
        <div className="flex items-center gap-2">
          {search ? (
            <SearchInput paramKey={searchKey} placeholder={search.placeholder} label={search.label} className="min-w-0 flex-1 md:max-w-md" />
          ) : (
            <div className="flex-1" />
          )}
          <button
            ref={toggleRef}
            type="button"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={n ? `Filtros, ${n} activos` : 'Filtros'}
            onClick={() => setOpen((v) => !v)}
            className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-sm border px-3 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${
              open || n ? 'border-purple bg-purple/10 text-purple' : 'border-line bg-white text-ink hover:border-purple/40'
            }`}
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
            Filtros
            {n > 0 && (
              <span aria-hidden="true" className="flex h-5 min-w-[20px] items-center justify-center rounded-full bg-purple px-1.5 text-[11px] font-bold text-white">
                {n}
              </span>
            )}
          </button>
          {tableOptions}
        </div>
        {!open && n > 0 && (
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-[13px] text-muted">
              <span className="sr-only">Filtros activos: </span>
              {filters.map((c) => c.label).join(' · ')}
            </p>
            <button
              type="button"
              onClick={clearFilters}
              className="inline-flex min-h-[44px] shrink-0 items-center rounded-sm px-2 text-[13px] font-semibold text-purple hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40"
            >
              Quitar filtros
            </button>
          </div>
        )}
        <div id={panelId} hidden={!open} className="space-y-3 rounded-md border border-line bg-white p-3">
          {selectEls.length > 0 && <div className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-2 lg:grid-cols-4">{selectEls}</div>}
          {tabs && <StatusTabs {...tabs} />}
          {dateEl}
          {children && <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">{children}</div>}
          <ActiveFilterChips chips={filters} onClearAll={clearFilters} />
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              toggleRef.current?.focus();
            }}
            className="btn-primary min-h-[44px] w-full md:w-auto"
          >
            Ver resultados
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`space-y-3 ${className}`.trim()}>
      {(search || selects.length > 0 || children) && (
        <div className="flex flex-wrap items-center gap-3">
          {search && <SearchInput paramKey={searchKey} placeholder={search.placeholder} label={search.label} className="min-w-[220px] flex-[2_1_280px] sm:max-w-md" />}
          {selectEls}
          {children}
        </div>
      )}
      {tabs && <StatusTabs {...tabs} />}
      {dateEl}
      <ActiveFilterChips chips={chips} onClearAll={clearAll} />
    </div>
  );
}

export default FilterBar;
