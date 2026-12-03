import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Inbox } from 'lucide-react';
import { DataTable, type Column, type DataTableSelection } from './DataTable';
import { Modal } from './Modal';
import type { SortState } from './SortableTh';
import { stubViewport } from '@/test/viewport';
import { defaultsKey, prefsKey } from '@/hooks/useTablePrefs';
import { DIALOG_WAIT_MS, FLASH_MS } from '@/hooks/useReturnHighlight';
import { lastOpenedScope, peekOpened, rememberOpened } from '@/lib/lastOpened';

interface Row { id: number; name: string; amount: number }

const ROWS: Row[] = [
  { id: 1, name: 'Ana', amount: 10 },
  { id: 2, name: 'Beto', amount: 20 },
];

const COLUMNS: Column<Row>[] = [
  { id: 'name', header: 'Nombre', sortKey: 'name', hideable: false, cell: (r) => r.name },
  { id: 'amount', header: 'Monto', sortKey: 'amount', align: 'right', cell: (r) => r.amount },
  { id: 'notes', header: 'Notas', defaultHidden: true, cell: () => 'n' },
];

const noSort: SortState = { key: '', dir: 'desc' };

beforeEach(() => stubViewport(1280));

describe('DataTable v2', () => {
  it('renders headers, cells with data-label, and hides defaultHidden columns', () => {
    render(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.getByRole('columnheader', { name: 'Nombre' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Notas' })).not.toBeInTheDocument();
    const cell = screen.getByText('Ana').closest('td');
    expect(cell).toHaveAttribute('data-label', 'Nombre');
    expect(screen.getByText('20').closest('td')).toHaveClass('num');
  });

  it('cycles sort desc → asc → clear on the header button and exposes aria-sort', async () => {
    const onSort = vi.fn();
    const { rerender } = render(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} sort={noSort} onSort={onSort} />);
    await userEvent.click(screen.getByRole('button', { name: 'Monto' }));
    expect(onSort).toHaveBeenLastCalledWith({ key: 'amount', dir: 'desc' });

    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} sort={{ key: 'amount', dir: 'desc' }} onSort={onSort} />);
    expect(screen.getByRole('columnheader', { name: 'Monto' })).toHaveAttribute('aria-sort', 'descending');
    await userEvent.click(screen.getByRole('button', { name: 'Monto' }));
    expect(onSort).toHaveBeenLastCalledWith({ key: 'amount', dir: 'asc' });

    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} sort={{ key: 'amount', dir: 'asc' }} onSort={onSort} />);
    expect(screen.getByRole('columnheader', { name: 'Monto' })).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(screen.getByRole('button', { name: 'Monto' }));
    expect(onSort).toHaveBeenLastCalledWith({ key: '', dir: 'desc' });
    expect(screen.getByRole('columnheader', { name: 'Nombre' })).toHaveAttribute('aria-sort', 'none');
  });

  it('selects rows and the whole page, marks aria-selected, and offers select-all-matching', async () => {
    const onChange = vi.fn();
    const onSelectAllMatching = vi.fn();
    const onClear = vi.fn();
    const sel = (selected: Set<number>, allMatching = false): DataTableSelection => ({
      selected, onChange, allMatchingCount: 57, allMatching, onSelectAllMatching, onClear,
    });
    const { rerender } = render(
      <DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowLabel={(r) => `pago ${r.id}`} selection={sel(new Set())} />,
    );
    await userEvent.click(screen.getByRole('checkbox', { name: 'Seleccionar pago 1' }));
    expect(onChange).toHaveBeenLastCalledWith(new Set([1]));

    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowLabel={(r) => `pago ${r.id}`} selection={sel(new Set([1]))} />);
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveAttribute('aria-selected', 'true');
    expect(rows[1]).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText(/Seleccionar las 57 que coinciden/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('checkbox', { name: 'Seleccionar todas las filas de esta página' }));
    expect(onChange).toHaveBeenLastCalledWith(new Set([1, 2]));

    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowLabel={(r) => `pago ${r.id}`} selection={sel(new Set([1, 2]))} />);
    await userEvent.click(screen.getByRole('button', { name: /Seleccionar las 57 que coinciden/ }));
    expect(onSelectAllMatching).toHaveBeenCalled();

    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowLabel={(r) => `pago ${r.id}`} selection={sel(new Set([1, 2]), true)} />);
    expect(screen.getByRole('status')).toHaveTextContent('Las 57 filas que coinciden con los filtros están seleccionadas.');
    expect(screen.getByRole('checkbox', { name: 'Seleccionar pago 2' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Limpiar selección' }));
    expect(onClear).toHaveBeenCalled();
  });

  it('persists column visibility and density per tableId through the controls', async () => {
    const view = () => <DataTable<Row> tableId="t1" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} columnControls />;
    const { unmount } = render(view());
    await userEvent.click(screen.getByRole('button', { name: /Columnas/ }));
    const monto = screen.getByRole('checkbox', { name: 'Monto' });
    expect(monto).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Nombre' })).toBeDisabled();
    await userEvent.click(monto);
    expect(screen.queryByRole('columnheader', { name: 'Monto' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Notas' }));
    expect(screen.getByRole('columnheader', { name: 'Notas' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Compacta' }));
    expect(screen.getByRole('table')).toHaveClass('admin-table--dense');
    expect(screen.getByRole('button', { name: 'Vista compacta' })).toHaveAttribute('aria-pressed', 'true');

    expect(JSON.parse(localStorage.getItem(prefsKey('t1')) || 'null')).toEqual({ hidden: ['amount'], density: 'dense', widths: {} });

    unmount();
    render(view());
    expect(screen.queryByRole('columnheader', { name: 'Monto' })).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Notas' })).toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveClass('admin-table--dense');

    await userEvent.click(screen.getByRole('button', { name: /Columnas/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Restablecer' }));
    expect(screen.getByRole('columnheader', { name: 'Monto' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Notas' })).not.toBeInTheDocument();
    expect(localStorage.getItem(prefsKey('t1'))).toBeNull();
  });

  it('renders resize handles on desktop only and persists a width on drag', () => {
    const { unmount } = render(<DataTable<Row> tableId="t2" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} resizable />);
    const handle = screen.getByTestId('resize-name');
    expect(handle).toHaveAttribute('aria-hidden', 'true');
    unmount();

    stubViewport(375);
    render(<DataTable<Row> tableId="t2" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} resizable />);
    expect(screen.queryByTestId('resize-name')).not.toBeInTheDocument();
  });

  it('under 768 px renders cards: data-label everywhere, the checkbox and the row actions inside each card', async () => {
    stubViewport(375);
    const onAct = vi.fn();
    render(
      <DataTable<Row>
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.name}
        selection={{ selected: new Set(), onChange: vi.fn() }}
        rowActions={(r) => <button type="button" onClick={() => onAct(r.id)}>Editar</button>}
        resizable
      />,
    );
    const wrap = screen.getByRole('table').parentElement;
    expect(wrap).toHaveAttribute('data-layout', 'cards');
    const firstRow = screen.getAllByRole('row')[1];
    const cells = within(firstRow).getAllByRole('cell');
    expect(cells[0]).toHaveAttribute('data-label', 'Seleccionar');
    expect(within(cells[0]).getByRole('checkbox', { name: 'Seleccionar Ana' })).toBeInTheDocument();
    expect(cells[cells.length - 1]).toHaveAttribute('data-label', 'Acciones');
    // Narrow widths collapse the actions into an overflow menu.
    await userEvent.click(within(firstRow).getByRole('button', { name: 'Acciones de Ana' }));
    await userEvent.click(screen.getByRole('button', { name: 'Editar' }));
    expect(onAct).toHaveBeenCalledWith(1);
    expect(screen.queryByTestId('resize-name')).not.toBeInTheDocument();
  });

  it('renders row actions inline on wide screens', () => {
    render(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowActions={() => <button type="button">Editar</button>} />);
    expect(screen.getAllByRole('button', { name: 'Editar' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Acciones de/ })).not.toBeInTheDocument();
  });

  it('keeps the toolbar visible in the empty state and supports row click by pointer and keyboard', async () => {
    const onRowClick = vi.fn();
    const { rerender } = render(
      <DataTable<Row> columns={COLUMNS} rows={[]} rowKey={(r) => r.id} toolbar={<input aria-label="Buscar" />} empty={{ icon: Inbox, title: 'Nada' }} />,
    );
    expect(screen.getByRole('textbox', { name: 'Buscar' })).toBeInTheDocument();
    expect(screen.getByText('Nada')).toBeInTheDocument();

    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} onRowClick={onRowClick} />);
    await userEvent.click(screen.getByText('Beto'));
    expect(onRowClick).toHaveBeenLastCalledWith(ROWS[1]);
    const row = screen.getAllByRole('row')[1];
    row.focus();
    await userEvent.keyboard('{Enter}');
    expect(onRowClick).toHaveBeenLastCalledWith(ROWS[0]);
  });

  it('shows the error state with retry and a skeleton while loading', async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<DataTable<Row> columns={COLUMNS} rows={undefined} rowKey={(r) => r.id} isError onRetry={onRetry} />);
    await userEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(onRetry).toHaveBeenCalled();
    rerender(<DataTable<Row> columns={COLUMNS} rows={undefined} rowKey={(r) => r.id} isLoading />);
    expect(document.querySelector('.skeleton')).not.toBeNull();
  });
});

describe('DataTable · cell formatting', () => {
  interface Contact { id: number; name: string; email: string | null; note: string }
  const rows: Contact[] = [
    { id: 1, name: 'Ana', email: null, note: 'Una nota bastante larga que no cabe en la columna de la tabla' },
    { id: 2, name: 'Beto', email: 'beto@ejemplo.mx', note: '—' },
  ];
  const columns: Column<Contact>[] = [
    { id: 'name', header: 'Nombre', cell: (r) => r.name },
    { id: 'email', header: 'Correo', cell: (r) => r.email },
    { id: 'note', header: 'Nota', truncate: 160, cell: (r) => r.note },
  ];

  it('shows one muted dash for an empty value or a «—», and marks the cell blank for phones', () => {
    render(<DataTable<Contact> columns={columns} rows={rows} rowKey={(r) => r.id} />);
    const anaRow = screen.getByText('Ana').closest('tr') as HTMLElement;
    const emptyEmail = within(anaRow).getAllByRole('cell')[1];
    expect(emptyEmail).toHaveTextContent('—');
    expect(emptyEmail).toHaveClass('admin-table__blank');
    expect(within(emptyEmail).getByText('—')).toHaveClass('text-subtle');
    const betoRow = screen.getByText('Beto').closest('tr') as HTMLElement;
    expect(within(betoRow).getAllByRole('cell')[2]).toHaveClass('admin-table__blank');
    expect(within(betoRow).getAllByRole('cell')[1]).not.toHaveClass('admin-table__blank');
  });

  it('truncates a long text cell and keeps the full text as a tooltip', () => {
    render(<DataTable<Contact> columns={columns} rows={rows} rowKey={(r) => r.id} />);
    const note = screen.getByText(/Una nota bastante larga/);
    expect(note).toHaveClass('truncate');
    expect(note).toHaveAttribute('title', rows[0].note);
    expect(note).toHaveStyle({ maxWidth: '160px' });
  });

  it('keeps a 0 (a real value) instead of a dash', () => {
    render(<DataTable<Row> columns={[{ id: 'amount', header: 'Monto', align: 'right', cell: () => 0 }]} rows={ROWS.slice(0, 1)} rowKey={(r) => r.id} />);
    const cell = screen.getByRole('cell');
    expect(cell).toHaveTextContent('0');
    expect(cell).not.toHaveClass('admin-table__blank');
  });
});

describe('DataTable · a new default-hidden column reaches saved prefs', () => {
  it('hides it for a person who saved prefs before it existed, keeping their choices', () => {
    // Saved when the table had no default-hidden column at all.
    localStorage.setItem(prefsKey('t-new'), JSON.stringify({ hidden: [], density: 'dense', widths: {} }));
    localStorage.setItem(defaultsKey('t-new'), JSON.stringify([]));
    const cols: Column<Row>[] = [
      { id: 'name', header: 'Nombre', hideable: false, cell: (r) => r.name },
      { id: 'amount', header: 'Monto', align: 'right', cell: (r) => r.amount },
      { id: 'notes', header: 'Notas', defaultHidden: true, cell: () => 'n' },
    ];
    render(<DataTable<Row> tableId="t-new" columnControls columns={cols} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.queryByRole('columnheader', { name: 'Notas' })).not.toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveClass('admin-table--dense');
  });

  it('tells «no results» (with «Limpiar filtros») apart from a first-use empty table', async () => {
    const onClear = vi.fn();
    const empty = { icon: Inbox, title: 'Aún no hay pagos' };
    const { rerender } = render(<DataTable<Row> columns={COLUMNS} rows={[]} rowKey={(r) => r.id} empty={empty} />);
    expect(screen.getByText('Aún no hay pagos')).toBeInTheDocument();
    rerender(<DataTable<Row> columns={COLUMNS} rows={[]} rowKey={(r) => r.id} empty={empty} noResults={{ onClear }} />);
    expect(screen.queryByText('Aún no hay pagos')).not.toBeInTheDocument();
    expect(screen.getByText('Sin resultados')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Limpiar filtros' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('leaves low-priority columns out of the stacked phone rows only', () => {
    const cols: Column<Row>[] = [
      { id: 'name', header: 'Nombre', cell: (r) => r.name },
      { id: 'amount', header: 'Monto', priority: 'low', cell: (r) => r.amount },
    ];
    stubViewport(390);
    const { unmount } = render(<DataTable<Row> columns={cols} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.getByText('Ana')).toBeInTheDocument();
    expect(screen.queryByText('20')).not.toBeInTheDocument();
    unmount();
    stubViewport(1280);
    render(<DataTable<Row> columns={cols} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.getByText('20')).toBeInTheDocument();
  });

  it('counts pages with es-MX grouping', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, name: `N${i}`, amount: i }));
    render(<DataTable<Row> columns={COLUMNS} rows={many} rowKey={(r) => r.id} page={2} count={1234} onPage={() => {}} itemLabel="pagos" />);
    expect(screen.getByRole('navigation', { name: 'Paginación' })).toHaveTextContent('21–40 de 1,234 pagos');
  });
});

describe('DataTable · back to the same row', () => {
  const scope = (id: string) => lastOpenedScope(id);
  const rowOf = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;
  const flashed = () => document.querySelectorAll('[data-last-opened]');

  beforeEach(() => sessionStorage.clear());
  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.clear();
  });

  it('points at the remembered row once, then forgets it', () => {
    rememberOpened(scope('t-back'), 2);
    const view = () => <DataTable<Row> tableId="t-back" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />;
    const { unmount } = render(view());
    expect(rowOf('Beto')).toHaveAttribute('data-last-opened', 'true');
    expect(rowOf('Beto').className).toMatch(/flash[AB]/);
    expect(rowOf('Ana')).not.toHaveAttribute('data-last-opened');
    // Spent: the memory is gone and a second visit points at nothing.
    expect(peekOpened(scope('t-back'))).toBeNull();
    unmount();
    render(view());
    expect(flashed()).toHaveLength(0);
  });

  it('points at nothing when no row was opened, nor at a row of another table', () => {
    rememberOpened(scope('another-table'), 1);
    render(<DataTable<Row> tableId="t-none" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(flashed()).toHaveLength(0);
    expect(peekOpened(scope('another-table'))).toBe('1');
  });

  it('waits for rows that load late', () => {
    rememberOpened(scope('t-late'), 2);
    const { rerender } = render(<DataTable<Row> tableId="t-late" columns={COLUMNS} rows={undefined} rowKey={(r) => r.id} isLoading />);
    expect(flashed()).toHaveLength(0);
    rerender(<DataTable<Row> tableId="t-late" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(rowOf('Beto')).toHaveAttribute('data-last-opened', 'true');
  });

  it('drops a row the loaded page does not have, so it does not flash on a later page', () => {
    rememberOpened(scope('t-gone'), 3);
    const { rerender } = render(<DataTable<Row> tableId="t-gone" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(flashed()).toHaveLength(0);
    rerender(<DataTable<Row> tableId="t-gone" columns={COLUMNS} rows={[{ id: 3, name: 'Caro', amount: 5 }]} rowKey={(r) => r.id} />);
    expect(rowOf('Caro')).not.toHaveAttribute('data-last-opened');
  });

  it('lets the tint go after about 2 s', () => {
    vi.useFakeTimers();
    rememberOpened(scope('t-fade'), 1);
    render(<DataTable<Row> tableId="t-fade" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(rowOf('Ana')).toHaveAttribute('data-last-opened', 'true');
    act(() => { vi.advanceTimersByTime(FLASH_MS); });
    expect(rowOf('Ana')).not.toHaveAttribute('data-last-opened');
    expect(rowOf('Ana').className).not.toMatch(/flash[AB]/);
  });

  it('remembers the row a link opened and points at it when the list comes back', async () => {
    const cols: Column<Row>[] = [
      ...COLUMNS.slice(0, 1),
      { id: 'open', header: 'Ficha', cell: (r) => <a href={`#ficha-${r.id}`} onClick={(e) => e.preventDefault()}>Ver ficha de {r.name}</a> },
    ];
    const view = () => <DataTable<Row> tableId="t-route" columns={cols} rows={ROWS} rowKey={(r) => r.id} />;
    const { unmount } = render(view());
    await userEvent.click(screen.getByRole('link', { name: 'Ver ficha de Beto' }));
    expect(peekOpened(scope('t-route'))).toBe('2');
    // The detail route replaces the list; the memory waits for the way back.
    unmount();
    expect(peekOpened(scope('t-route'))).toBe('2');
    render(view());
    expect(rowOf('Beto')).toHaveAttribute('data-last-opened', 'true');
  });

  it('remembers a row opened by row click or by Enter on the row', async () => {
    const onRowClick = vi.fn();
    render(<DataTable<Row> tableId="t-rowclick" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} onRowClick={onRowClick} />);
    await userEvent.click(screen.getByText('Beto'));
    expect(peekOpened(scope('t-rowclick'))).toBe('2');
    rowOf('Ana').focus();
    await userEvent.keyboard('{Enter}');
    expect(onRowClick).toHaveBeenLastCalledWith(ROWS[0]);
    expect(peekOpened(scope('t-rowclick'))).toBe('1');
  });

  it('forgets a click that opened nothing, and never counts the selection checkbox', () => {
    vi.useFakeTimers();
    render(
      <DataTable<Row>
        tableId="t-inplace"
        columns={COLUMNS}
        rows={ROWS}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.name}
        selection={{ selected: new Set(), onChange: vi.fn() }}
        rowActions={(r) => <button type="button">Marcar {r.name}</button>}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'Seleccionar Ana' }));
    expect(peekOpened(scope('t-inplace'))).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Marcar Ana' }));
    expect(peekOpened(scope('t-inplace'))).toBe('1');
    act(() => { vi.advanceTimersByTime(DIALOG_WAIT_MS); });
    expect(peekOpened(scope('t-inplace'))).toBeNull();
    expect(flashed()).toHaveLength(0);
  });

  it('points at the row when the dialog opened from it closes', async () => {
    function Page() {
      const [editing, setEditing] = useState<Row | null>(null);
      return (
        <>
          <DataTable<Row>
            tableId="t-dialog"
            columns={COLUMNS}
            rows={ROWS}
            rowKey={(r) => r.id}
            rowActions={(r) => <button type="button" onClick={() => setEditing(r)}>Editar {r.name}</button>}
          />
          <Modal open={!!editing} onClose={() => setEditing(null)} title="Editar">
            <p>Editando a {editing?.name}</p>
          </Modal>
        </>
      );
    }
    render(<Page />);
    await userEvent.click(screen.getByRole('button', { name: 'Editar Beto' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(flashed()).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    await waitFor(() => expect(rowOf('Beto')).toHaveAttribute('data-last-opened', 'true'));
    expect(rowOf('Ana')).not.toHaveAttribute('data-last-opened');
    expect(peekOpened(scope('t-dialog'))).toBeNull();
  });

  it('points at the row when the side panel beside the list closes (openKey)', () => {
    const view = (openKey: number | null) => (
      <DataTable<Row> tableId="t-panel" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} openKey={openKey} />
    );
    const { rerender } = render(view(1));
    expect(flashed()).toHaveLength(0);
    rerender(view(2));
    expect(flashed()).toHaveLength(0);
    rerender(view(null));
    expect(rowOf('Beto')).toHaveAttribute('data-last-opened', 'true');
  });

  it('restarts the fade when the same row is pointed at again', () => {
    const view = (openKey: number | null) => (
      <DataTable<Row> tableId="t-again" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} openKey={openKey} />
    );
    const { rerender } = render(view(1));
    rerender(view(null));
    const first = rowOf('Ana').className.match(/flash[AB]/)?.[0];
    rerender(view(1));
    rerender(view(null));
    const second = rowOf('Ana').className.match(/flash[AB]/)?.[0];
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });

  it('isRowSelectable: a row that cannot be picked has no checkbox and «select page» skips it', async () => {
    const onChange = vi.fn();
    const selection: DataTableSelection = { selected: new Set(), onChange };
    render(
      <DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowLabel={(r) => r.name}
        selection={selection} isRowSelectable={(r) => r.id !== 2} />,
    );
    expect(screen.getByRole('checkbox', { name: 'Seleccionar Ana' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Seleccionar Beto' })).toBeNull();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Seleccionar todas las filas de esta página' }));
    expect(onChange).toHaveBeenLastCalledWith(new Set([1]));
  });

  it('isRowSelectable: no select-all box when no row can be picked', () => {
    render(
      <DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id}
        selection={{ selected: new Set(), onChange: vi.fn() }} isRowSelectable={() => false} />,
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

// C25 (live check 2026-12-02): every console list says how many records it has.
describe('DataTable count heading', () => {
  it('a console list (tableId) says «N <itemLabel>», singular for one', () => {
    const { rerender } = render(<DataTable<Row> tableId="t-count" itemLabel="alumnos" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} count={231} page={1} onPage={() => {}} />);
    expect(screen.getByTestId('table-count')).toHaveTextContent('231 alumnos');
    rerender(<DataTable<Row> tableId="t-count" itemLabel="alumnos" columns={COLUMNS} rows={ROWS.slice(0, 1)} rowKey={(r) => r.id} count={1} page={1} onPage={() => {}} />);
    expect(screen.getByTestId('table-count')).toHaveTextContent('1 alumno');
    rerender(<DataTable<Row> tableId="t-count" itemLabel="solicitudes" columns={COLUMNS} rows={ROWS.slice(0, 1)} rowKey={(r) => r.id} count={1} />);
    expect(screen.getByTestId('table-count')).toHaveTextContent('1 solicitud');
  });

  it('counts the rows when the list is not paged, and says 0 when it is empty', () => {
    const { rerender } = render(<DataTable<Row> tableId="t-count2" itemLabel="familias" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.getByTestId('table-count')).toHaveTextContent('2 familias');
    rerender(<DataTable<Row> tableId="t-count2" itemLabel="familias" columns={COLUMNS} rows={[]} rowKey={(r) => r.id} empty={{ icon: Inbox, title: 'Sin familias' }} />);
    expect(screen.getByTestId('table-count')).toHaveTextContent('0 familias');
  });

  it('takes both forms for a longer noun, and can be turned off', () => {
    const { rerender } = render(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} countLabel={['persona del personal', 'personas del personal']} />);
    expect(screen.getByTestId('table-count')).toHaveTextContent('2 personas del personal');
    rerender(<DataTable<Row> tableId="t-count3" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} countLabel={false} />);
    expect(screen.queryByTestId('table-count')).toBeNull();
  });

  it('shows no number while the first page loads or after an error, and none for a plain table', () => {
    const { rerender } = render(<DataTable<Row> tableId="t-count4" itemLabel="pagos" columns={COLUMNS} rows={undefined} rowKey={(r) => r.id} isLoading />);
    expect(screen.queryByTestId('table-count')).toBeNull();
    rerender(<DataTable<Row> tableId="t-count4" itemLabel="pagos" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} isError />);
    expect(screen.queryByTestId('table-count')).toBeNull();
    rerender(<DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} />);
    expect(screen.queryByTestId('table-count')).toBeNull();
  });
});
