import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QuickActions } from './QuickActions';

describe('QuickActions (header «Nuevo»)', () => {
  it('names each entry for what it does, in plain Spanish (QA 2026-11-24)', async () => {
    render(<MemoryRouter><QuickActions /></MemoryRouter>);
    await userEvent.click(screen.getByRole('button', { name: 'Crear' }));
    // It opens the cafetería list: the adjustment is made on the person.
    expect(screen.getByRole('menuitem', { name: 'Ajustar saldo (elegir alumno)' })).toHaveAttribute('href', '/admin/cafeteria');
    expect(screen.queryByRole('menuitem', { name: /Recarga manual/ })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Emergencia (a todos)' })).toHaveAttribute('href', '/admin/comunicados?emergencia=1');
    expect(screen.queryByText(/broadcast/i)).toBeNull();
  });
});

describe('QuickActions is a quiet shortcut (C4, live check 2026-12-02)', () => {
  it('is not a filled button: the page\'s own create button is the only primary', () => {
    render(<MemoryRouter><QuickActions /></MemoryRouter>);
    const trigger = screen.getByRole('button', { name: 'Crear' });
    expect(trigger.className).not.toMatch(/\bbg-purple\b/);
    expect(trigger.className).not.toMatch(/text-white/);
    expect(trigger.className).not.toMatch(/shadow-/);
    // Same family as the other header controls: muted icon, 44 px target.
    expect(trigger.className).toMatch(/text-muted/);
    expect(trigger.className).toMatch(/h-11/);
  });
});
