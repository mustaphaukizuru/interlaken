import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SafeRetry } from './SafeRetry';

function renderBlock(props: Partial<React.ComponentProps<typeof SafeRetry>> = {}) {
  const onRetryNow = vi.fn();
  const onCancel = vi.fn();
  render(
    <MemoryRouter>
      <SafeRetry auto delaySeconds={10} onRetryNow={onRetryNow} onCancel={onCancel} manualHref="/portal/cafeteria?recarga=200" {...props} />
    </MemoryRouter>,
  );
  return { onRetryNow, onCancel };
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('«Reintento seguro» block', () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('says nothing was charged and counts down, then opens the new window once', async () => {
    vi.useFakeTimers();
    const { onRetryNow } = renderBlock();
    expect(screen.getByText('No se hizo ningún cargo.')).toBeInTheDocument();
    expect(screen.getByText('Abriremos de nuevo la ventana de pago en 10 s.')).toBeInTheDocument();
    await tick(4_000);
    expect(screen.getByText('Abriremos de nuevo la ventana de pago en 6 s.')).toBeInTheDocument();
    expect(onRetryNow).not.toHaveBeenCalled();
    await tick(6_000);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
    await tick(30_000);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('is announced once, politely, and has no animation under reduced motion', () => {
    renderBlock({ delaySeconds: 30 });
    const live = document.querySelector('[aria-live="polite"]');
    expect(live).toHaveTextContent('Abriremos de nuevo la ventana de pago en 30 segundos. Puede reintentar ahora o cancelar.');
    expect(document.querySelector('.motion-reduce\\:transition-none')).not.toBeNull();
    expect(screen.getByRole('region', { name: 'Reintento seguro' })).toBeInTheDocument();
  });

  it('«Reintentar ahora» opens it at once', () => {
    const { onRetryNow } = renderBlock();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar ahora' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar ahora' }));
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('«Cancelar» stops it for good; the manual «Intentar de nuevo» stays', async () => {
    vi.useFakeTimers();
    const { onRetryNow, onCancel } = renderBlock();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Reintento automático cancelado. Puede intentarlo usted mismo cuando quiera.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reintentar ahora' })).toBeNull();
    await tick(120_000);
    expect(onRetryNow).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: /Intentar de nuevo/ })).toHaveAttribute('href', '/portal/cafeteria?recarga=200');
  });

  it('waits while the app is in the background', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const { onRetryNow } = renderBlock();
    await tick(60_000);
    expect(onRetryNow).not.toHaveBeenCalled();
    expect(screen.getByText('Abriremos de nuevo la ventana de pago en 10 s.')).toBeInTheDocument();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await tick(10_000);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('after two automatic retries: manual only, and the cafetería desk', async () => {
    vi.useFakeTimers();
    const { onRetryNow } = renderBlock({ limitReached: true });
    expect(screen.queryByText(/Abriremos de nuevo/)).toBeNull();
    expect(screen.getByText(/Ya intentamos de nuevo dos veces por usted\. Puede intentarlo usted mismo o recargar en efectivo en la caja de cafetería\./))
      .toBeInTheDocument();
    await tick(60_000);
    expect(onRetryNow).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: /Intentar de nuevo/ })).toBeInTheDocument();
  });

  it('without the attempt data (another tab, a reload elsewhere): no countdown, only the manual retry', () => {
    renderBlock({ auto: false });
    expect(screen.queryByText(/Abriremos de nuevo/)).toBeNull();
    expect(screen.queryByText(/cancelado/)).toBeNull();
    expect(screen.getByRole('link', { name: /Intentar de nuevo/ })).toBeInTheDocument();
  });
});
