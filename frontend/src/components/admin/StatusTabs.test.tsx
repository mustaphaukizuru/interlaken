import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { StatusTabs } from './StatusTabs';

function Probe() {
  const { search } = useLocation();
  return <output data-testid="url">{search}</output>;
}

const OPTIONS = [
  { value: 'pending', label: 'Pendientes', count: 3 },
  { value: 'confirmed', label: 'Confirmadas', count: 12 },
];

const mount = (route: string) =>
  render(
    <MemoryRouter initialEntries={[route]}>
      <StatusTabs options={OPTIONS} allCount={15} label="Filtrar por estado" />
      <Probe />
    </MemoryRouter>,
  );

describe('StatusTabs (filter chips, C2)', () => {
  it('renders a radio group of chips with counts and checks the URL value', () => {
    mount('/x?estado=confirmed');
    expect(screen.getByRole('radiogroup', { name: 'Filtrar por estado' })).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('radio', { name: /Confirmadas 12/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /Todos 15/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('looks like a filter, not a tab: outlined chip, a check only on the chosen one', () => {
    mount('/x?estado=confirmed');
    const on = screen.getByRole('radio', { name: /Confirmadas/ });
    const off = screen.getByRole('radio', { name: /Pendientes/ });
    expect(on).toHaveClass('filter-chip');
    expect(on).toHaveAttribute('data-on');
    expect(on.querySelector('svg')).not.toBeNull();
    expect(off).not.toHaveAttribute('data-on');
    expect(off.querySelector('svg')).toBeNull();
    expect(on.className).not.toMatch(/bg-purple\b/);
  });

  it('keeps every chip on one row that scrolls (never wraps)', () => {
    mount('/x');
    const group = screen.getByRole('radiogroup');
    expect(group).toHaveClass('overflow-x-auto');
    expect(group.className).not.toMatch(/flex-wrap/);
  });

  it('writes the param on click, resets the page, and clears it on "Todos"', async () => {
    mount('/x?page=4');
    await userEvent.click(screen.getByRole('radio', { name: /Pendientes/ }));
    expect(screen.getByTestId('url')).toHaveTextContent('?estado=pending');
    await userEvent.click(screen.getByRole('radio', { name: /Todos/ }));
    expect(screen.getByTestId('url')).toHaveTextContent('');
  });

  it('arrow keys move and choose, like any radio group (roving tabindex)', async () => {
    mount('/x');
    const all = screen.getByRole('radio', { name: /Todos/ });
    expect(all).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('radio', { name: /Pendientes/ })).toHaveAttribute('tabindex', '-1');
    all.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: /Pendientes/ })).toHaveFocus();
    expect(screen.getByTestId('url')).toHaveTextContent('?estado=pending');
    await userEvent.keyboard('{End}');
    expect(screen.getByRole('radio', { name: /Confirmadas/ })).toHaveFocus();
    expect(screen.getByTestId('url')).toHaveTextContent('?estado=confirmed');
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: /Todos/ })).toHaveFocus();
    expect(screen.getByTestId('url')).toHaveTextContent('');
  });
});
