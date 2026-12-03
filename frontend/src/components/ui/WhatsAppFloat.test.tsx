/**
 * «Volver arriba» shares the WhatsApp button's column (owner, 2026-11-23):
 * right edges on one vertical line whatever their sizes, out of the way while
 * the quick contact actions are open.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';

vi.mock('@/hooks/useSiteSettings', () => ({ useSiteSettings: () => ({ whatsapp_number: '5215550000000', chrome: {} }) }));

import { WhatsAppFloat } from './WhatsAppFloat';
import { BackToTop } from '@/components/layout/BackToTop';

describe('WhatsAppFloat with «Volver arriba» above', () => {
  it('stacks it over the bubble, right edges aligned; the column lets clicks through', () => {
    renderWithProviders(<WhatsAppFloat stickyCtaVisible={false} above={<BackToTop inline />} />);
    const bubble = screen.getByRole('button', { name: 'Contactar al colegio' });
    const top = document.querySelector<HTMLButtonElement>('[data-back-to-top]')!;
    const column = bubble.parentElement!;
    expect(column).toHaveClass('flex-col', 'items-end');
    expect(column.firstElementChild).toBe(top);
    // In the column, not fixed on its own.
    expect(top).not.toHaveClass('fixed');
    expect(column.parentElement).toHaveClass('pointer-events-none', 'fixed');
    expect(bubble).toHaveClass('pointer-events-auto');
  });

  it('steps aside while the quick contact actions are open', async () => {
    renderWithProviders(<WhatsAppFloat stickyCtaVisible={false} above={<BackToTop inline />} />);
    await userEvent.click(screen.getByRole('button', { name: 'Contactar al colegio' }));
    expect(screen.getByRole('list', { name: 'Contacto rápido' })).toBeInTheDocument();
    expect(document.querySelector('[data-back-to-top]')).toBeNull();
  });

  describe('steps aside below 1280 px while the page is read (E7)', () => {
    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
    });
    const scrollTo = (y: number) => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
      act(() => { document.dispatchEvent(new Event('scroll')); vi.advanceTimersByTime(120); });
    };

    it('tucks on the way down, comes back on the way up', () => {
      vi.useFakeTimers();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
      renderWithProviders(<WhatsAppFloat stickyCtaVisible={false} />);
      const column = document.querySelector<HTMLElement>('[data-whatsapp-float]')!;
      expect(column).not.toHaveAttribute('data-tucked');
      scrollTo(300); // still near the top
      expect(column).not.toHaveAttribute('data-tucked');
      scrollTo(1400);
      expect(column).toHaveAttribute('data-tucked');
      expect(column.className).toContain('max-xl:opacity-0');
      expect(column.className).toContain('max-xl:focus-within:opacity-100');
      scrollTo(1100);
      expect(column).not.toHaveAttribute('data-tucked');
    });

    it('tucks while a form field has the focus, not for a button', () => {
      vi.useFakeTimers();
      renderWithProviders(<><input aria-label="Nombre" /><button type="button">Ok</button><WhatsAppFloat stickyCtaVisible={false} /></>);
      const column = document.querySelector<HTMLElement>('[data-whatsapp-float]')!;
      act(() => { screen.getByLabelText('Nombre').focus(); vi.advanceTimersByTime(10); });
      expect(column).toHaveAttribute('data-tucked');
      act(() => { screen.getByRole('button', { name: 'Ok' }).focus(); vi.advanceTimersByTime(10); });
      expect(column).not.toHaveAttribute('data-tucked');
    });
  });
});
