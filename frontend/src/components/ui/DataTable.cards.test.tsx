import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, type Column, type DataTableSelection } from './DataTable';
import { stubViewport } from '@/test/viewport';

/**
 * Phones: a record card with fixed places (`Column.card`).
 *
 * Review of 2026-12-12: the card was the table's cells restyled into a grid of
 * labelled values. The capitals outweighed the data, and a blank field made
 * the ones after it change place («Estado» and «Saldo» sat elsewhere on the
 * card of a pupil with no group).
 */
interface Row { id: number; name: string; grade: string; code: string; status: string; balance: string | null; note?: string }

const ROWS: Row[] = [
  { id: 1, name: 'Regina González Flores', grade: '6° Primaria A', code: 'DEMO-502', status: 'Activo', balance: '$15.00' },
  // No grade: the line simply has one part less.
  { id: 2, name: 'Emilia Ramírez Cruz', grade: '', code: 'DEMO-401', status: 'Activo', balance: '$410.00', note: 'Alergia al cacahuate' },
  // No status, no balance: the two slots stay where they are.
  { id: 3, name: 'Leonardo Pérez', grade: '2° Preescolar A', code: 'DEMO-601', status: '', balance: null },
];

const COLUMNS: Column<Row>[] = [
  { id: 'name', header: 'Nombre', hideable: false, card: 'title', cell: (r) => <a href={`/x/${r.id}`}>{r.name}</a> },
  { id: 'grade', header: 'Grado y grupo', card: 'meta', cell: (r) => r.grade },
  { id: 'code', header: 'Matrícula', card: 'meta', cell: (r) => <b>{r.code}</b>, cardCell: (r) => r.code },
  { id: 'status', header: 'Estado', card: 'status', cell: (r) => r.status },
  { id: 'balance', header: 'Saldo', align: 'right', card: 'figure', cell: (r) => r.balance ?? '—' },
  { id: 'note', header: 'Nota', card: 'detail', cardLabel: 'Aviso', cell: (r) => r.note },
  { id: 'email', header: 'Correo', cell: () => 'x@y.mx' },
];

const table = (extra: Partial<Parameters<typeof DataTable<Row>>[0]> = {}) => (
  <DataTable<Row> columns={COLUMNS} rows={ROWS} rowKey={(r) => r.id} rowLabel={(r) => r.name} {...extra} />
);
const cardOf = (name: string) => screen.getByRole('link', { name }).closest('tr') as HTMLElement;
/** The card's text in reading order, one entry per line of the card. */
const lines = (card: HTMLElement) => ['.record-card__title', '.record-card__meta', '.record-card__detail', '.record-card__foot']
  .map((sel) => card.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null);

describe('DataTable record cards on a phone', () => {
  beforeEach(() => stubViewport(360));
  afterEach(() => stubViewport(1280));

  it('writes the record as a name, one line of identifiers, then status and figure', () => {
    render(table());
    const wrap = screen.getByRole('table').closest('.admin-table-wrap');
    expect(wrap).toHaveAttribute('data-cards', 'roles');
    const card = cardOf('Regina González Flores');
    // One cell holds the card: no grid of labelled cells.
    expect(card.querySelectorAll('td')).toHaveLength(1);
    expect(card.querySelector('td[data-label]')).toBeNull();
    expect(lines(card)).toEqual([
      'Regina González Flores',
      'Grado y grupo: 6° Primaria A · Matrícula: DEMO-502', // the labels are for screen readers only
      null,
      'Estado: ActivoSaldo$15.00',
    ]);
    // Visible text of the line: no labels, the two identifiers joined by a dot.
    const meta = card.querySelector('.record-card__meta') as HTMLElement;
    expect([...meta.querySelectorAll('.sr-only')].map((n) => n.textContent)).toEqual(['Grado y grupo: ', 'Matrícula: ']);
    // `cardCell` wins over the table's cell (plain text, not the table's markup).
    expect(meta.querySelector('b')).toBeNull();
  });

  it('leaves a blank identifier out, and nothing else moves', () => {
    render(table());
    const full = cardOf('Regina González Flores');
    const noGrade = cardOf('Emilia Ramírez Cruz');
    expect(noGrade.querySelector('.record-card__meta')?.textContent).toBe('Matrícula: DEMO-401');
    // Same parts in the same order on both cards: the foot is always the last line.
    const shape = (card: HTMLElement) => [...(card.querySelector('.record-card') as HTMLElement).children].map((n) => n.className);
    expect(shape(full)).toEqual(['record-card__title', 'record-card__meta', 'record-card__foot']);
    expect(shape(noGrade)).toEqual(['record-card__title', 'record-card__meta', 'record-card__detail', 'record-card__foot']);
    for (const card of [full, noGrade]) {
      const foot = card.querySelector('.record-card__foot') as HTMLElement;
      expect(foot.children).toHaveLength(2);
      expect(foot.lastElementChild).toHaveClass('record-card__figure');
    }
  });

  it('keeps the status and figure slots when they are empty', () => {
    render(table());
    const foot = cardOf('Leonardo Pérez').querySelector('.record-card__foot') as HTMLElement;
    expect(foot.firstElementChild?.textContent).toBe('');
    expect(within(foot).getByText('Saldo')).toHaveClass('record-card__figure-label');
    expect(foot.querySelector('.record-card__figure-value')?.textContent).toBe('—');
  });

  it('writes a detail with its label, and only when it has a value', () => {
    render(table());
    expect(cardOf('Emilia Ramírez Cruz').querySelector('.record-card__detail')?.textContent).toBe('Aviso: Alergia al cacahuate');
    expect(cardOf('Regina González Flores').querySelector('.record-card__detail')).toBeNull();
  });

  it('leaves the figure\'s place empty when the column says so, and writes a detail with no label', () => {
    const columns = COLUMNS.map((c) => (c.id === 'balance' ? { ...c, cardEmpty: 'none' as const } : c.id === 'note' ? { ...c, cardLabel: '' } : c));
    render(<DataTable<Row> columns={columns} rows={ROWS} rowKey={(r) => r.id} />);
    // A number only some records have (days waiting, attendees): no dash where there is none.
    expect(cardOf('Leonardo Pérez').querySelector('.record-card__figure')).toBeNull();
    expect(cardOf('Regina González Flores').querySelector('.record-card__figure-value')?.textContent).toBe('$15.00');
    expect(cardOf('Emilia Ramírez Cruz').querySelector('.record-card__detail')?.textContent).toBe('Alergia al cacahuate');
  });

  it('leaves a column with no role off the card', () => {
    render(table());
    expect(screen.queryByText('x@y.mx')).toBeNull();
  });

  it('still opens the row menu and picks cards', async () => {
    const onChange = vi.fn();
    const selection: DataTableSelection = { selected: new Set([1]), onChange, allMatching: false };
    render(table({ selection, rowActions: () => <button type="button">Editar</button> }));
    // Choosing: a tap on the card (its name included) picks it instead of opening it.
    await userEvent.click(screen.getByRole('link', { name: 'Emilia Ramírez Cruz' }));
    expect(onChange).toHaveBeenCalledWith(new Set([1, 2]));
    await userEvent.click(screen.getByRole('button', { name: 'Acciones de Leonardo Pérez' }));
    expect(await screen.findByRole('button', { name: 'Editar' })).toBeInTheDocument();
  });

  it('keeps the labelled cells for a table that declares no role', () => {
    const plain = COLUMNS.map(({ card: _card, cardLabel: _label, cardCell: _cell, ...c }) => c);
    render(<DataTable<Row> columns={plain} rows={ROWS} rowKey={(r) => r.id} />);
    const wrap = screen.getByRole('table').closest('.admin-table-wrap');
    expect(wrap).not.toHaveAttribute('data-cards');
    expect(screen.getByText('DEMO-502').closest('td')).toHaveAttribute('data-label', 'Matrícula');
  });
});

describe('DataTable with card roles on a wide screen', () => {
  beforeEach(() => stubViewport(1280));

  it('is the table it always was: one cell per column', () => {
    render(table());
    expect(screen.getByRole('table').closest('.admin-table-wrap')).not.toHaveAttribute('data-cards');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Nombre', 'Grado y grupo', 'Matrícula', 'Estado', 'Saldo', 'Nota', 'Correo']);
    expect(screen.getByText('DEMO-502').closest('td')).toHaveAttribute('data-label', 'Matrícula');
    expect(document.querySelector('.record-card')).toBeNull();
  });
});
