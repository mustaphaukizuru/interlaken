import { SquareCheckBig, ChevronDown, RotateCcw, Rows3, SlidersHorizontal } from 'lucide-react';
import { Dropdown } from '@/components/ui/Dropdown';
import type { TablePrefsApi } from '@/hooks/useTablePrefs';

export interface ColumnControlOption {
  id: string;
  /** Text shown in the popover (the column header, or `Column.label`). */
  label: string;
  hideable: boolean;
}

interface Props {
  columns: ColumnControlOption[];
  prefs: TablePrefsApi;
  className?: string;
  /** Low-priority columns the table left out for lack of room (A6). They read
   *  as unticked «sin espacio» and ticking one brings it back. */
  autoHidden?: ReadonlySet<string>;
  /** Low-priority columns the person brought back although there is no room. */
  forced?: ReadonlySet<string>;
  onForce?: (columnId: string, shown: boolean) => void;
  /** Phones: one «Opciones de la tabla» button instead of two controls. */
  compact?: boolean;
  /** Phones with row selection: the «Seleccionar varios» switch (B12). */
  selectMode?: { on: boolean; toggle: () => void };
  /** Leave out the columns list (phones without column controls). */
  columnsList?: boolean;
}

/**
 * Column visibility + density + reset for a DataTable (Data Ops round, C6).
 *
 * Two controls: a compact-rows toggle (one tap, the thing people flip most)
 * and a "Columnas" popover with one checkbox per hideable column and the
 * "Restablecer" escape hatch. State lives in `useTablePrefs`, so the choice
 * survives a reload per table. On phones (`compact`) it is one button that
 * opens the same popover, with «Seleccionar varios» on top when the table
 * has row selection.
 */
export function ColumnControls({
  columns, prefs, className = '', autoHidden, forced, onForce, compact = false, selectMode, columnsList = true,
}: Props) {
  const dense = prefs.density === 'dense';
  const isAuto = (id: string) => !!autoHidden?.has(id);
  const hideable = columns.filter((c) => c.hideable || isAuto(c.id));
  const hiddenCount = hideable.filter((c) => prefs.isHidden(c.id) || isAuto(c.id)).length;
  const iconBtn =
    'inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-sm px-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 sm:min-h-[36px]';

  const toggle = (c: ColumnControlOption) => {
    if (isAuto(c.id)) {
      // Shown on request although there is no room: the table scrolls instead.
      if (prefs.isHidden(c.id)) prefs.setColumnHidden(c.id, false);
      onForce?.(c.id, true);
      return;
    }
    if (forced?.has(c.id)) {
      onForce?.(c.id, false);
      return;
    }
    prefs.toggleColumn(c.id);
  };

  // The popover closes itself once selection is switched on: the cards are what comes next.
  const panel = (close: () => void) => (
    <div className="p-2">
      {selectMode && (
        <div className="mb-2 border-b border-line pb-2">
          <button
            type="button"
            aria-pressed={selectMode.on}
            onClick={() => {
              selectMode.toggle();
              close();
            }}
            className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-sm px-2 text-left text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${
              selectMode.on ? 'bg-purple/10 text-purple' : 'text-ink hover:bg-cream-2'
            }`}
          >
            <SquareCheckBig size={18} aria-hidden="true" />
            {selectMode.on ? 'Terminar la selección' : 'Seleccionar varios'}
          </button>
        </div>
      )}
      {columnsList && (
        <>
          <p className="px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-subtle">Columnas visibles</p>
          <ul className="max-h-64 overflow-y-auto">
            {columns.map((c) => {
              const auto = isAuto(c.id);
              const enabled = c.hideable || auto || !!forced?.has(c.id);
              const checked = !enabled || (!prefs.isHidden(c.id) && !auto);
              return (
                <li key={c.id}>
                  <label className={`flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-sm px-2 text-sm text-ink hover:bg-cream-2 sm:min-h-[40px] ${enabled ? '' : 'cursor-default opacity-60'}`}>
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded-sm border-line text-purple focus:ring-purple/40"
                      checked={checked}
                      disabled={!enabled}
                      onChange={() => toggle(c)}
                    />
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    {auto && <span className="shrink-0 text-[11px] text-subtle">sin espacio</span>}
                  </label>
                </li>
              );
            })}
          </ul>
          {autoHidden && autoHidden.size > 0 && (
            <p className="px-2 pt-1 text-[11px] leading-snug text-subtle">
              Las marcadas «sin espacio» vuelven solas en una pantalla más ancha.
            </p>
          )}
        </>
      )}
      <div className={columnsList || selectMode ? 'mt-2 border-t border-line pt-2' : ''}>
        <p className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-subtle">Densidad</p>
        <div className="flex gap-1 px-1" role="group" aria-label="Densidad de filas">
          {(['normal', 'dense'] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={prefs.density === d}
              onClick={() => prefs.setDensity(d)}
              className={`min-h-[44px] flex-1 rounded-sm px-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 sm:min-h-[36px] ${
                prefs.density === d ? 'bg-purple text-white' : 'bg-cream-2 text-muted hover:text-ink'
              }`}
            >
              {d === 'dense' ? 'Compacta' : 'Normal'}
            </button>
          ))}
        </div>
      </div>
      <div className="mt-2 border-t border-line pt-2">
        <button
          type="button"
          onClick={() => {
            prefs.reset();
            forced?.forEach((id) => onForce?.(id, false));
          }}
          disabled={!prefs.dirty && !forced?.size}
          className="flex min-h-[44px] w-full items-center gap-2 rounded-sm px-2 text-sm text-muted hover:bg-cream-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[40px]"
        >
          <RotateCcw size={14} aria-hidden="true" /> Restablecer
        </button>
      </div>
    </div>
  );

  if (compact) {
    const on = !!selectMode?.on;
    return (
      <div className={className}>
        <Dropdown
          width={280}
          trigger={({ open, toggle: toggleOpen }) => (
            <button
              type="button"
              onClick={toggleOpen}
              aria-expanded={open}
              aria-haspopup="true"
              aria-label={`Opciones de la tabla${hiddenCount ? `, ${hiddenCount} columnas ocultas` : ''}${on ? ', selección activa' : ''}`}
              className={`relative inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-sm border bg-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple/40 ${
                on ? 'border-purple text-purple' : 'border-line text-muted hover:text-ink'
              }`}
            >
              {on ? <SquareCheckBig size={18} aria-hidden="true" /> : <Rows3 size={18} aria-hidden="true" />}
            </button>
          )}
        >
          {({ close }) => panel(close)}
        </Dropdown>
      </div>
    );
  }

  return (
    <div className={`flex items-center gap-1 ${className}`.trim()} role="group" aria-label="Opciones de la tabla">
      <button
        type="button"
        aria-pressed={dense}
        aria-label="Vista compacta"
        title="Vista compacta"
        onClick={prefs.toggleDensity}
        className={`${iconBtn} ${dense ? 'bg-purple/10 text-purple' : 'text-subtle hover:bg-cream hover:text-ink'}`}
      >
        <Rows3 size={16} aria-hidden="true" />
      </button>
      <Dropdown
        width={260}
        trigger={({ open, toggle: toggleOpen }) => (
          <button
            type="button"
            onClick={toggleOpen}
            aria-expanded={open}
            aria-haspopup="true"
            className={`${iconBtn} ${hiddenCount ? 'text-purple' : 'text-muted hover:bg-cream hover:text-ink'}`}
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
            <span>Columnas</span>
            {hiddenCount > 0 && (
              <span className="rounded-full bg-purple/10 px-1.5 text-[11px] font-semibold text-purple" aria-label={`${hiddenCount} ocultas`}>
                {hiddenCount}
              </span>
            )}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
      >
        {({ close }) => panel(close)}
      </Dropdown>
    </div>
  );
}

export default ColumnControls;
