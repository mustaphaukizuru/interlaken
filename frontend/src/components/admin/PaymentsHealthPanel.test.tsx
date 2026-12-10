import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';

vi.mock('@/services/api', () => ({ paymentsApi: { adminHealth: vi.fn() } }));

import { paymentsApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { healthWindow, paymentsHealth } from '@/test/paymentsHealth';
import { PaymentsHealthPanel } from './PaymentsHealthPanel';

const adminHealth = vi.mocked(paymentsApi.adminHealth);
const answer = (data: ReturnType<typeof paymentsHealth>) => adminHealth.mockResolvedValue({ data } as never);

/** The figure tile with this label: «Aprobados» → its 24 h number and its 7-day line. */
const figure = (label: string) => screen.getByText(label).closest('div') as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  answer(paymentsHealth());
});

describe('PaymentsHealthPanel («Salud de pagos»)', () => {
  it('opens with the verdict and the numbers of the last 24 hours and 7 days', async () => {
    renderWithProviders(<PaymentsHealthPanel />);
    const panel = await screen.findByRole('region', { name: 'Salud de pagos' });
    expect(await within(panel).findByRole('status')).toHaveTextContent('Los pagos con tarjeta funcionan con normalidad');

    expect(figure('Tasa de aprobación')).toHaveTextContent('90%');
    expect(figure('Tasa de aprobación')).toHaveTextContent('7 días: 88%');
    expect(figure('Intentos de pago')).toHaveTextContent('12');
    expect(figure('Intentos de pago')).toHaveTextContent('7 días: 81');
    expect(figure('Aprobados')).toHaveTextContent('9');
    expect(figure('Aprobados')).toHaveTextContent('7 días: 64');
    expect(figure('Fallidos')).toHaveTextContent('1');
    expect(figure('Fallidos')).toHaveTextContent('7 días: 7');
    expect(figure('Sin terminar')).toHaveTextContent('2');
    expect(figure('Sin terminar')).toHaveTextContent('7 días: 10');
    expect(adminHealth).toHaveBeenCalledTimes(1);
  });

  it('keeps the detail closed on a healthy day and opens it with the keyboard', async () => {
    renderWithProviders(<PaymentsHealthPanel />);
    const toggle = await screen.findByRole('button', { name: 'Ver detalle' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Certificado de Banorte')).not.toBeInTheDocument();

    toggle.focus();
    await userEvent.keyboard('{Enter}');
    const opened = screen.getByRole('button', { name: 'Ocultar detalle' });
    expect(opened).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(opened.getAttribute('aria-controls')!)).toBeInTheDocument();

    // Failures by reason for both periods, with the labels the ledger already uses.
    const reasons = screen.getByRole('table', { name: 'Pagos no aprobados por motivo' });
    expect(within(reasons).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Motivo', '24 horas', '7 días']);
    const rows = within(reasons).getAllByRole('row').slice(1).map((tr) => [
      within(tr).getByRole('rowheader').textContent,
      ...within(tr).getAllByRole('cell').map((c) => c.textContent),
    ]);
    expect(rows).toEqual([
      ['Cancelado por el usuario', '2', '6'],
      ['Rechazado por el banco', '1', '5'],
      ['Expirado', '0', '4'],
      ['Banorte no pudo procesar el pago en ese momento', '0', '2'],
    ]);

    // The checks.
    const checks = screen.getByRole('heading', { name: 'Revisiones' }).closest('section')!;
    expect(checks).toHaveTextContent(/Último pago aprobado.*10 dic 2026/);
    expect(checks).toHaveTextContent('Pagos abiertos desde hace más de una horaNinguno');
    expect(checks).toHaveTextContent('Reintentos automáticos (24 horas)Ninguno');
    expect(checks).toHaveTextContent('Reintentos automáticos (7 días)3 (2 terminaron aprobados)');
    expect(checks).toHaveTextContent(/Certificado de BanorteVigenteVence en 61 días \(9 feb 2027\)/);
    expect(checks).toHaveTextContent(/Prueba diaria de BanorteCorrecta10 dic 2026/);
    expect(checks).toHaveTextContent(/Revisión diaria de la configuraciónCorrecta10 dic 2026/);

    await userEvent.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Ver detalle' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('says what is wrong and what to do, and opens the detail by itself', async () => {
    answer(paymentsHealth({
      verdict: {
        level: 'problem',
        title: 'Un pago falló por un error de configuración y desde entonces no se ha aprobado ningún pago con tarjeta',
        issues: [{
          key: 'config_error', level: 'problem',
          text: 'Un pago falló por un error de configuración y desde entonces no se ha aprobado ningún pago con tarjeta.',
          action: 'Avise a soporte técnico. Mientras tanto las familias pueden recargar en la caja de cafetería.',
        }],
      },
    }));
    renderWithProviders(<PaymentsHealthPanel />);
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Un pago falló por un error de configuración');
    expect(status).toHaveTextContent('Avise a soporte técnico. Mientras tanto las familias pueden recargar en la caja de cafetería.');
    // One issue: said once, not repeated as a list.
    expect(within(status).queryByRole('list')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ocultar detalle' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Certificado de Banorte')).toBeInTheDocument();
  });

  it('lists every issue when there are several, problems and warnings told apart in words', async () => {
    answer(paymentsHealth({
      open_over_hour: { count: 2, oldest_at: '2026-12-10T13:05:00+00:00' },
      certificate: { state: 'expiring', days_left: 9, expires_at: '2026-12-19T18:00:00+00:00' },
      probe: {
        state: 'failed', at: '2026-12-10T12:25:00+00:00', stale: false, network_only: true,
        failed: [{ key: 'lightbox', label: 'Ventana de pago de Banorte', detail: 'checkoutV2.js: Banorte no respondió a tiempo.' }],
      },
      config_check: { state: 'failed', at: '2026-12-10T12:15:00+00:00', stale: false, problems: ['El certificado vence en 9 días; solicite el nuevo a Banorte.'] },
      verdict: {
        level: 'problem',
        title: 'Los pagos con tarjeta tienen un problema',
        issues: [
          { key: 'no_approvals', level: 'problem', text: 'Ningún pago con tarjeta fue aprobado en las últimas 24 horas (4 intentos con respuesta).', action: 'Revise el motivo de cada intento.' },
          { key: 'certificate_expiring', level: 'warning', text: 'El certificado de Banorte vence en 9 días.', action: 'Solicite el nuevo a su ejecutivo de Banorte.' },
        ],
      },
    }));
    renderWithProviders(<PaymentsHealthPanel />);
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Los pagos con tarjeta tienen un problema');
    const issues = within(status).getAllByRole('listitem');
    expect(issues).toHaveLength(2);
    expect(issues[0]).toHaveTextContent('Problema');
    expect(issues[0]).toHaveTextContent('Ningún pago con tarjeta fue aprobado en las últimas 24 horas (4 intentos con respuesta). Revise el motivo de cada intento.');
    expect(issues[1]).toHaveTextContent('Aviso');
    expect(issues[1]).toHaveTextContent('Solicite el nuevo a su ejecutivo de Banorte.');

    const checks = screen.getByRole('heading', { name: 'Revisiones' }).closest('section')!;
    expect(checks).toHaveTextContent(/Pagos abiertos desde hace más de una horaPor revisar2 \(el más antiguo: 10 dic 2026/);
    expect(checks).toHaveTextContent(/Certificado de BanorteVence prontoVence en 9 días/);
    expect(checks).toHaveTextContent('Prueba diaria de BanorteFalló');
    expect(checks).toHaveTextContent('Ventana de pago de Banorte: checkoutV2.js: Banorte no respondió a tiempo.');
    expect(checks).toHaveTextContent('El certificado vence en 9 días; solicite el nuevo a Banorte.');
  });

  it('an empty installation reads as «sin datos», never as 0% or as an alarm', async () => {
    answer(paymentsHealth({
      live: false,
      windows: { day: healthWindow(), week: healthWindow() },
      last_approved_at: null,
      certificate: { state: 'missing', days_left: null, expires_at: null },
      probe: { state: 'never', at: null, stale: false, failed: [], network_only: false },
      config_check: { state: 'never', at: null, stale: false, problems: [] },
    }));
    renderWithProviders(<PaymentsHealthPanel />);
    expect(await screen.findByRole('status')).toHaveTextContent('Los pagos con tarjeta funcionan con normalidad');
    expect(figure('Tasa de aprobación')).toHaveTextContent('Sin datos');
    expect(figure('Tasa de aprobación')).toHaveTextContent('7 días: Sin datos');
    expect(figure('Intentos de pago')).toHaveTextContent('0');
    expect(screen.getByText(/Modo de prueba: estos pagos son simulaciones/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Ver detalle' }));
    expect(screen.getByText('Ningún pago falló ni quedó sin terminar en los últimos 7 días.')).toBeInTheDocument();
    const checks = screen.getByRole('heading', { name: 'Revisiones' }).closest('section')!;
    expect(checks).toHaveTextContent('Último pago aprobadoAún no hay pagos aprobados');
    expect(checks).toHaveTextContent('Certificado de BanorteSin certificadoNo hay certificado configurado');
    expect(checks).toHaveTextContent('Prueba diaria de BanorteSin ejecutarAún no se ha ejecutado');
  });

  it('says how many payments are still in progress', async () => {
    const base = paymentsHealth();
    answer(paymentsHealth({ windows: { ...base.windows, day: { ...base.windows.day, open: 2 } } }));
    renderWithProviders(<PaymentsHealthPanel />);
    expect(await screen.findByText(/2 pagos siguen en curso y todavía no cuentan\./)).toBeInTheDocument();
  });

  it('shows an error with a retry, never invented numbers, when the request fails', async () => {
    adminHealth.mockRejectedValueOnce(new Error('boom'));
    renderWithProviders(<PaymentsHealthPanel />);
    expect(await screen.findByText('No se pudo consultar la salud de pagos')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText('Tasa de aprobación')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(await screen.findByRole('status')).toHaveTextContent('Los pagos con tarjeta funcionan con normalidad');
    expect(adminHealth).toHaveBeenCalledTimes(2);
  });

  it('«Actualizar» asks the server again', async () => {
    renderWithProviders(<PaymentsHealthPanel />);
    await screen.findByRole('status');
    await userEvent.click(screen.getByRole('button', { name: /Actualizar/ }));
    await waitFor(() => expect(adminHealth).toHaveBeenCalledTimes(2));
  });

  it('has no accessibility violations, open or closed, and no em-dashes', async () => {
    const { container } = renderWithProviders(<PaymentsHealthPanel />);
    await screen.findByRole('status');
    // `violations` directly: no custom matcher, and a failure prints the nodes.
    expect((await axe(container)).violations).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Ver detalle' }));
    expect((await axe(container)).violations).toEqual([]);
    expect(container.textContent).not.toMatch(/[—–]/);
  });
});
