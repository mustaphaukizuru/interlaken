/**
 * The shared popover with a keyboard (2026-12-10: the arrows did nothing in
 * «Exportar» and «Crear»). ↑ ↓ walk its entries and wrap, Home and End reach
 * the ends, a menu opens on its first entry, Escape returns the focus.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dropdown } from './Dropdown';

const press = (key: string, init: Record<string, unknown> = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
const focused = () => document.activeElement as HTMLElement;

function Menu({ disabledMiddle = false }: { disabledMiddle?: boolean }) {
  return (
    <Dropdown trigger={({ open, toggle }) => <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>Exportar</button>}>
      {({ close }) => (
        <div role="menu" aria-label="Formatos">
          <button role="menuitem" type="button" onClick={close}>CSV</button>
          <button role="menuitemcheckbox" aria-checked="false" type="button" disabled={disabledMiddle}>Excel</button>
          <button role="menuitem" type="button" onClick={close}>PDF</button>
        </div>
      )}
    </Dropdown>
  );
}

function Panel() {
  return (
    <Dropdown trigger={({ open, toggle }) => <button type="button" aria-haspopup="true" aria-expanded={open} onClick={toggle}>Columnas</button>}>
      {() => (
        <div>
          <input type="search" aria-label="Buscar columna" />
          <label><input type="checkbox" /> Correo</label>
          <label><input type="checkbox" /> Alta</label>
          <button type="button">Restablecer</button>
        </div>
      )}
    </Dropdown>
  );
}

describe('Dropdown: a menu', () => {
  it('opens on its first entry', async () => {
    render(<Menu />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Exportar' }));
    expect(focused()).toHaveTextContent('CSV');
  });

  it('↓ and ↑ walk the entries and wrap, Home and End reach the ends', async () => {
    render(<Menu />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Exportar' }));
    press('ArrowDown');
    expect(focused()).toHaveTextContent('Excel');
    press('End');
    expect(focused()).toHaveTextContent('PDF');
    press('ArrowDown');
    expect(focused()).toHaveTextContent('CSV');
    press('ArrowUp');
    expect(focused()).toHaveTextContent('PDF');
    press('Home');
    expect(focused()).toHaveTextContent('CSV');
  });

  it('skips an entry that is disabled', async () => {
    render(<Menu disabledMiddle />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Exportar' }));
    press('ArrowDown');
    expect(focused()).toHaveTextContent('PDF');
  });

  it('Escape closes it and returns the focus to its button', async () => {
    render(<Menu />);
    const trigger = screen.getByRole('button', { name: 'Exportar' });
    await userEvent.setup().click(trigger);
    press('ArrowDown');
    press('Escape');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(focused()).toBe(trigger);
  });

  it('leaves shortcuts alone', async () => {
    render(<Menu />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Exportar' }));
    press('ArrowDown', { ctrlKey: true });
    press('ArrowDown', { shiftKey: true });
    expect(focused()).toHaveTextContent('CSV');
  });
});

describe('Dropdown: a plain panel', () => {
  it('keeps the focus on its button when it opens, and ↓ steps into it', async () => {
    render(<Panel />);
    const trigger = screen.getByRole('button', { name: 'Columnas' });
    await userEvent.setup().click(trigger);
    expect(focused()).toBe(trigger);
    // Home and End on the button belong to the page.
    expect(fireEvent.keyDown(trigger, { key: 'End' })).toBe(true);
    expect(focused()).toBe(trigger);
    press('ArrowDown');
    expect(focused()).toBe(screen.getByRole('checkbox', { name: 'Correo' }));
    press('ArrowDown');
    press('ArrowDown');
    expect(focused()).toHaveTextContent('Restablecer');
    press('ArrowDown');
    expect(focused()).toBe(screen.getByRole('checkbox', { name: 'Correo' }));
  });

  it('a field inside the panel keeps its arrows, Home and End', async () => {
    render(<Panel />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Columnas' }));
    const field = screen.getByRole('searchbox', { name: 'Buscar columna' });
    field.focus();
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) expect(fireEvent.keyDown(field, { key })).toBe(true);
    expect(focused()).toBe(field);
  });

  it('does nothing while it is closed', () => {
    render(<Panel />);
    const trigger = screen.getByRole('button', { name: 'Columnas' });
    trigger.focus();
    expect(fireEvent.keyDown(trigger, { key: 'ArrowDown' })).toBe(true);
    expect(focused()).toBe(trigger);
  });
});
