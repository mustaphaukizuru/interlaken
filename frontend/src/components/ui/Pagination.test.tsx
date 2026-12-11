import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Pagination } from './Pagination';

describe('Pagination', () => {
  it('renders nothing when one page holds every row', () => {
    const { container } = render(<Pagination page={1} pageSize={20} count={20} onChange={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps the page count on a phone (summary line) and on a computer (between the buttons)', () => {
    render(<Pagination page={2} pageSize={20} count={424} onChange={() => {}} itemLabel="alumnos" />);
    const nav = screen.getByRole('navigation', { name: 'Paginación' });
    expect(nav.querySelector('p')).toHaveTextContent('21–40 de 424 alumnos · Página 2 de 22');
    const between = nav.querySelector('div > span');
    expect(between).toHaveTextContent('Página 2 de 22');
    expect(between).toHaveClass('hidden', 'sm:inline');
  });

  it('lets the two buttons share the card width on a phone so the bar never sticks out', () => {
    const onChange = vi.fn();
    render(<Pagination page={2} pageSize={20} count={424} onChange={onChange} />);
    const prev = screen.getByRole('button', { name: 'Página anterior' });
    const next = screen.getByRole('button', { name: 'Página siguiente' });
    for (const b of [prev, next]) expect(b).toHaveClass('flex-1', 'sm:flex-none');
    expect(prev.parentElement).toHaveClass('w-full', 'sm:w-auto');
    fireEvent.click(prev);
    fireEvent.click(next);
    expect(onChange.mock.calls).toEqual([[1], [3]]);
  });

  it('disables the buttons at the ends of the range', () => {
    const { rerender } = render(<Pagination page={1} pageSize={20} count={45} onChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'Página anterior' })).toBeDisabled();
    rerender(<Pagination page={3} pageSize={20} count={45} onChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'Página siguiente' })).toBeDisabled();
  });
});
