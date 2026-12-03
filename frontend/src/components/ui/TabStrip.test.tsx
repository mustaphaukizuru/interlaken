import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Coffee } from 'lucide-react';
import { ChipRow, Tab, TabStrip } from './TabStrip';
import { FilterChip } from './FilterChip';

// C2 (live check 2026-12-02): navigation is an underlined tab row, filters are chips.
describe('TabStrip and Tab', () => {
  it('is a tablist on a hairline; the chosen tab is underlined (shared .tab style)', () => {
    render(
      <TabStrip label="Secciones" activeKey="b">
        <Tab selected={false} icon={Coffee}>Saldos</Tab>
        <Tab selected>Movimientos</Tab>
      </TabStrip>,
    );
    const list = screen.getByRole('tablist', { name: 'Secciones' });
    expect(list.parentElement).toHaveClass('tab-strip--line');
    expect(list.className).not.toMatch(/flex-wrap/);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    tabs.forEach((t) => {
      expect(t).toHaveClass('tab');
      expect(t.className).not.toMatch(/bg-purple|rounded/);
    });
  });
});

describe('ChipRow and FilterChip', () => {
  it('a radio group of outlined chips with a check on the chosen one', () => {
    render(
      <ChipRow label="Tipo">
        <FilterChip on>Todos</FilterChip>
        <FilterChip on={false} count={4}>Ajuste</FilterChip>
      </ChipRow>,
    );
    expect(screen.getByRole('radiogroup', { name: 'Tipo' })).toHaveClass('overflow-x-auto');
    const [on, off] = screen.getAllByRole('radio');
    expect(on).toHaveAttribute('aria-checked', 'true');
    expect(on.querySelector('svg')).not.toBeNull();
    expect(off).toHaveAttribute('aria-checked', 'false');
    expect(off).toHaveTextContent('Ajuste 4');
    expect(off.querySelector('svg')).toBeNull();
  });

  it('a toggle chip uses aria-pressed in a plain group', () => {
    render(
      <ChipRow label="Resultado" kind="group">
        <FilterChip kind="toggle" on>Errores</FilterChip>
      </ChipRow>,
    );
    expect(screen.getByRole('group', { name: 'Resultado' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Errores' })).toHaveAttribute('aria-pressed', 'true');
  });
});
