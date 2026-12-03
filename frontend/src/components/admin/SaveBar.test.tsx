import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SaveBar, SaveButton } from './SaveBar';

describe('SaveButton (C29: a disabled save says why)', () => {
  it('says «Sin cambios» and is disabled when nothing changed', () => {
    render(<SaveButton label="Guardar contacto" dirty={false} onClick={vi.fn()} />);
    const btn = screen.getByRole('button', { name: 'Sin cambios en contacto' });
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent('Sin cambios');
  });

  it('says what it saves once something changed', async () => {
    const onClick = vi.fn();
    render(<SaveBar note="Cambios sin guardar"><SaveButton label="Guardar contacto" dirty onClick={onClick} /></SaveBar>);
    expect(screen.getByText('Cambios sin guardar')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Guardar contacto' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('stays blocked for another reason (not loaded) even with changes', () => {
    render(<SaveButton label="Guardar contacto" dirty disabled onClick={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Guardar contacto' })).toBeDisabled();
  });
});
