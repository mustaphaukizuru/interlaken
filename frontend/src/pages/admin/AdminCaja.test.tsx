import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/services/caja', () => ({
  cajaApi: { lookup: vi.fn(), today: vi.fn(), create: vi.fn(), void: vi.fn(), verify: vi.fn(), get: vi.fn() },
  corteApi: { get: vi.fn(), people: vi.fn(), close: vi.fn(), reopen: vi.fn() },
  newIdempotencyKey: () => 'key-1',
}));
vi.mock('@/services/ingresos', () => ({ ingresosApi: { report: vi.fn(), export: vi.fn(), deskReport: vi.fn() } }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import AdminCaja from './AdminCaja';
import { cajaApi, corteApi } from '@/services/caja';
import { ingresosApi } from '@/services/ingresos';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useAuthStore } from '@/store/authStore';

const api = vi.mocked(cajaApi);
const ANA = {
  id: 7, name: 'Ana Prueba', tipo: 'alumno' as const, grade: '3° Primaria', group: 'A', puesto_label: '',
  student_id: '09999', code: 'ci09999', photo: '', balance: '100.00', linked: true, found_by: 'code' as const,
};
const OLIVIA_A = { ...ANA, id: 21, name: 'Olivia Núñez', grade: '5° Primaria', group: 'A', student_id: '04001', code: 'ci04001', balance: '35.00', found_by: 'name' as const };
const OLIVIA_B = { ...ANA, id: 22, name: 'Olivia Ramírez', grade: '2° Primaria', group: 'B', student_id: '04002', code: 'ci04002', balance: '120.00', found_by: 'name' as const };
const topup = (over: Record<string, unknown> = {}) => ({
  id: 11, folio: 'R-000011', student: { id: 7, name: 'Ana Prueba', grade: '3° Primaria', group: 'A', tipo: 'alumno' },
  amount: '200.00', desk_method: 'cash', desk_method_label: 'Efectivo', reference: '', note: '',
  received_by: 'Caja Prueba', created_at: '2026-11-27T14:00:00Z', status: 'completed', state: 'pushed',
  push_note: '', balance: '300.00', voided_at: null, voided_by: '', void_reason: '',
  needs_verification: false, verified_at: null, ...over,
});

async function scanAna() {
  const user = userEvent.setup();
  renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
  const field = screen.getByLabelText('Credencial, matrícula o nombre');
  expect(field).toHaveFocus(); // a USB scanner types straight into it
  await user.type(field, 'ci09999{Enter}');
  await screen.findByText('Ana Prueba');
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 3, email: 'caja@x.mx', role: 'staff', staff_areas: ['caja'] } as never });
  api.today.mockResolvedValue({ data: { results: [] } } as never);
  api.lookup.mockResolvedValue({ data: { results: [ANA] } } as never);
});

describe('AdminCaja', () => {
  it('C12: «Buscar» is the primary button of the form and «Registrar recarga» shows once', async () => {
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    expect(screen.getByRole('button', { name: /Buscar/ })).toHaveClass('bg-purple', 'text-white');
    expect(screen.getAllByText('Registrar recarga')).toHaveLength(1); // the tab, no card title
    expect(await screen.findByLabelText('Totales de hoy')).toHaveTextContent('Total de hoy$0.000 recargas');
  });

  // 2026-12-11: on phones under 430 px the form ran off the screen, «Buscar»
  // included. The column needs a ceiling, and a long name wraps instead of
  // widening it or ending in «…»: the desk confirms the child by that name.
  it('fits a phone and never cuts the name of the child', async () => {
    await scanAna();
    expect(screen.getByRole('search').closest('.grid')).toHaveClass('grid-cols-1');
    expect(screen.getByText('Ana Prueba')).toHaveClass('break-words');
    expect(screen.getByText('Ana Prueba')).not.toHaveClass('truncate');
  });

  it('the list of matches shows each name whole', async () => {
    api.lookup.mockResolvedValue({ data: { results: [OLIVIA_A, OLIVIA_B] } } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    await user.type(screen.getByLabelText('Credencial, matrícula o nombre'), 'olivia{Enter}');
    for (const name of ['Olivia Núñez', 'Olivia Ramírez']) expect(await screen.findByText(name)).not.toHaveClass('truncate');
  });

  it('scans, confirms the child and records cash: Loyverse first, then the outcome', async () => {
    api.create.mockResolvedValue({ data: { topup: topup(), outcome: { state: 'pushed', reason: '', balance: '300.00' }, created: true } } as never);
    const user = await scanAna();
    expect(api.lookup).toHaveBeenCalledWith('ci09999');
    expect(screen.getByText(/Saldo actual:/)).toHaveTextContent('$100.00');
    await user.click(screen.getByRole('button', { name: '$200.00' }));
    await user.click(screen.getByRole('button', { name: 'Registrar recarga de $200.00' }));
    await waitFor(() => expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      student: 7, amount: '200', desk_method: 'cash', idempotency_key: 'key-1', confirm_duplicate: false,
    })));
    expect(await screen.findByText(/Cargada en Loyverse: Ana Prueba ya puede gastar \$200.00/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Imprimir recibo/ })).toHaveAttribute('href', '/admin/caja/recibo/11');
  });

  it('card needs the terminal authorisation and the maximum is $1,000', async () => {
    const user = await scanAna();
    await user.type(screen.getByLabelText('Monto de la recarga'), '1200');
    expect(screen.getByRole('alert')).toHaveTextContent('El máximo es $1,000.00 por recarga.');
    await user.clear(screen.getByLabelText('Monto de la recarga'));
    await user.type(screen.getByLabelText('Monto de la recarga'), '150');
    await user.click(screen.getByLabelText('Tarjeta en recepción'));
    const submit = screen.getByRole('button', { name: 'Registrar recarga de $150.00' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Número de autorización de la terminal'), '123456');
    expect(submit).toBeEnabled();
  });

  it('asks before recording the same amount twice', async () => {
    api.create
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: { code: 'possible_duplicate', detail: 'Hace unos minutos se registró una recarga igual para Ana Prueba (folio R-000010). ¿Es otra recarga?' } } })
      .mockResolvedValueOnce({ data: { topup: topup(), outcome: { state: 'pushed', reason: '', balance: '500.00' }, created: true } } as never);
    const user = await scanAna();
    await user.click(screen.getByRole('button', { name: '$200.00' }));
    await user.click(screen.getByRole('button', { name: 'Registrar recarga de $200.00' }));
    const dialog = await screen.findByRole('dialog', { name: '¿Es otra recarga?' });
    expect(dialog).toHaveTextContent('R-000010');
    await user.click(within(dialog).getByRole('button', { name: 'Sí, registrar otra' }));
    await waitFor(() => expect(api.create).toHaveBeenLastCalledWith(expect.objectContaining({ confirm_duplicate: true })));
  });

  it('a top-up Loyverse could not take yet says so and never says «cargada»', async () => {
    api.create.mockResolvedValue({ data: { topup: topup({ state: 'waiting', status: 'pending' }), outcome: { state: 'waiting', reason: 'busy', balance: '100.00' }, created: true } } as never);
    const user = await scanAna();
    await user.click(screen.getByRole('button', { name: '$100.00' }));
    await user.click(screen.getByRole('button', { name: 'Registrar recarga de $100.00' }));
    expect(await screen.findByText(/Pendiente de cargar en Loyverse/)).toBeInTheDocument();
    expect(screen.queryByText(/ya puede gastar/)).toBeNull();
  });

  it('voids with a required reason, and offers «Verificar» on card/link rows', async () => {
    api.today.mockResolvedValue({ data: { results: [
      topup(), topup({ id: 12, folio: 'R-000012', desk_method: 'link', desk_method_label: 'Liga de pago', reference: 'LIGA-1', needs_verification: true }),
    ] } } as never);
    api.void.mockResolvedValue({ data: { result: { state: 'voided', balance: '100.00' }, topup: topup({ state: 'voided' }) } } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    const list = await screen.findByRole('list', { name: 'Recargas de hoy' });
    expect(within(list).getByRole('button', { name: 'Verificar en MultiCobros la recarga R-000012' })).toBeInTheDocument();
    // C12: a small summary with the total first, then each method.
    const sums = screen.getByLabelText('Totales de hoy');
    expect(within(sums).getAllByRole('term').map((t) => t.textContent)).toEqual(['Total de hoy', 'Efectivo', 'Tarjeta', 'Liga de pago', 'Transferencia']);
    expect(sums).toHaveTextContent('Total de hoy$400.002 recargas');
    expect(sums).toHaveTextContent('Efectivo$200.00Tarjeta$0.00Liga de pago$200.00');
    await user.click(within(list).getByRole('button', { name: 'Anular la recarga R-000011' }));
    const dialog = await screen.findByRole('dialog', { name: 'Anular recarga' });
    const confirm = within(dialog).getByRole('button', { name: 'Anular recarga' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Motivo (obligatorio)'), 'Monto equivocado');
    await user.click(confirm);
    await waitFor(() => expect(api.void).toHaveBeenCalledWith(11, 'Monto equivocado'));
  });

  it('a name lists every match with what the desk needs and never chooses by itself (D1)', async () => {
    api.lookup.mockResolvedValue({ data: { results: [OLIVIA_A, OLIVIA_B], more: false } } as never);
    api.create.mockResolvedValue({ data: { topup: topup(), outcome: { state: 'pushed', reason: '', balance: '235.00' }, created: true } } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    const field = screen.getByLabelText('Credencial, matrícula o nombre');
    expect(field).toHaveAttribute('placeholder', 'Escanee la credencial, escriba la matrícula o el nombre');
    await user.type(field, 'olivia{Enter}');
    const group = await screen.findByRole('group', { name: 'Elija la cuenta' });
    expect(group).toHaveTextContent('2 cuentas coinciden: elija la correcta.');
    const choice = within(group).getByRole('button', { name: /Elegir a Olivia Ramírez, 2° Primaria B, matrícula 04002/ });
    expect(choice).toHaveTextContent('$120.00');
    expect(screen.queryByRole('form', { name: /Recarga para/ })).toBeNull(); // nothing chosen yet
    expect(screen.queryByRole('button', { name: /Registrar recarga/ })).toBeNull();
    await user.click(choice);
    await user.click(screen.getByRole('button', { name: '$100.00' }));
    await user.click(screen.getByRole('button', { name: 'Registrar recarga de $100.00' }));
    await waitFor(() => expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ student: 22, found_by: 'name' })));
  });

  it('a single name match still waits for the desk to choose it; staff are marked «Personal»', async () => {
    const staff = { ...OLIVIA_A, tipo: 'personal' as const, grade: '', group: '', puesto_label: 'Docente', name: 'Rosa Ledezma' };
    api.lookup.mockResolvedValue({ data: { results: [staff], more: true } } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    await user.type(screen.getByLabelText('Credencial, matrícula o nombre'), 'rosa{Enter}');
    const group = await screen.findByRole('group', { name: 'Elija la cuenta' });
    expect(within(group).getByText('Personal')).toBeInTheDocument();
    expect(group).toHaveTextContent('Hay más: escriba también el apellido.');
    expect(screen.queryByText(/Saldo actual:/)).toBeNull();
  });

  it('asks for 3 letters before a name search and says so when nothing matches', async () => {
    api.lookup.mockResolvedValue({ data: { results: [] } } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    await user.type(screen.getByLabelText('Credencial, matrícula o nombre'), 'zz{Enter}');
    expect(screen.getByText('Para buscar por nombre escriba al menos 3 letras.')).toHaveClass('text-ink');
    expect(await screen.findByText(/ninguna cuenta activa con ese código o nombre/)).toBeInTheDocument();
  });

  it('«Transferencia» needs its folio or clave de rastreo (Q15)', async () => {
    api.create.mockResolvedValue({ data: { topup: topup({ desk_method: 'transfer', desk_method_label: 'Transferencia' }), outcome: { state: 'pushed', reason: '', balance: '350.00' }, created: true } } as never);
    const user = await scanAna();
    await user.click(screen.getByRole('button', { name: '$200.00' }));
    await user.click(screen.getByLabelText('Transferencia'));
    const submit = screen.getByRole('button', { name: 'Registrar recarga de $200.00' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Folio o clave de rastreo'), 'BNET01001234');
    await user.click(submit);
    await waitFor(() => expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      desk_method: 'transfer', reference: 'BNET01001234', found_by: 'code',
    })));
  });

  it('an unlinked account cannot be recharged', async () => {
    api.lookup.mockResolvedValue({ data: { results: [{ ...ANA, linked: false }] } } as never);
    await scanAna();
    expect(screen.getByRole('alert')).toHaveTextContent('aún no está vinculada a Loyverse');
    expect(screen.getByRole('button', { name: 'Registrar recarga' })).toBeDisabled();
  });
});

describe('AdminCaja: reporte de ingresos (owner 2026-12-01, D2/Q13)', () => {
  const report = {
    start: '2026-12-01', end: '2026-12-01', user: { id: 3, name: 'Caja Prueba' },
    channels: [
      { key: 'desk_cash', label: 'Recepción · efectivo' }, { key: 'desk_card', label: 'Recepción · tarjeta' },
      { key: 'desk_link', label: 'Recepción · liga de pago' }, { key: 'desk_transfer', label: 'Recepción · transferencia' },
    ],
    rows: [{ day: '2026-12-01', desk_cash: '200.00', desk_card: '0.00', desk_link: '0.00', desk_transfer: '500.00', total: '700.00', count: 2, pending_load: '0.00', to_verify: '500.00' }],
    totals: { desk_cash: '200.00', desk_card: '0.00', desk_link: '0.00', desk_transfer: '500.00', total: '700.00', count: 2, pending_load: '0.00', to_verify: '500.00' },
  };

  it('«Caja» alone gets a desk-only report of what they received, printable', async () => {
    useAuthStore.setState({ user: { id: 3, email: 'caja@x.mx', role: 'staff', staff_areas: ['caja'], full_name: 'Caja Prueba' } as never });
    vi.mocked(ingresosApi.deskReport).mockResolvedValue({ data: report } as never);
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    expect(screen.queryByRole('link', { name: /Reporte de ingresos/ })).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Reporte de ingresos' }));
    const table = await screen.findByRole('table', { name: 'Ingresos en recepción por día' });
    expect(within(table).getByRole('columnheader', { name: 'Recepción · transferencia' })).toHaveTextContent('Transferencia');
    // All desk: no «Recepción» group heading over them.
    expect(within(table).queryByRole('columnheader', { name: 'Recepción' })).toBeNull();
    expect(screen.queryByText('Portal (tarjeta en línea)')).toBeNull();
    const call = vi.mocked(ingresosApi.deskReport).mock.calls[0][0];
    expect(call.from).toBe(call.to); // «Hoy» first: the day's money
    expect(screen.getByRole('radio', { name: 'Hoy' })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('button', { name: /Imprimir/ }));
    await waitFor(() => expect(print).toHaveBeenCalled());
    expect(screen.getByText('Recibió: Caja Prueba')).toBeInTheDocument();
    expect(screen.getByText(/Impreso por Caja Prueba el/)).toBeInTheDocument();
    print.mockRestore();
  });

  it('administrators and «Cafetería» get a link to the full report instead', async () => {
    useAuthStore.setState({ user: { id: 1, email: 'dir@x.mx', role: 'admin', full_name: 'Dirección' } as never });
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    expect(screen.getByRole('link', { name: /Reporte de ingresos/ })).toHaveAttribute('href', '/admin/ingresos');
    expect(screen.queryByRole('tab', { name: 'Reporte de ingresos' })).toBeNull();
  });
});

describe('AdminCaja: corte de caja tab (Part 2)', () => {
  it('opens the corte from its tab and keeps it in the address', async () => {
    vi.mocked(corteApi.get).mockResolvedValue({ data: {
      day: '2026-11-27', user: { id: 3, name: 'Caja Prueba' }, expected: { cash: '0.00', card: '0.00', link: '0.00', transfer: '0.00' },
      expected_total: '0.00', count: 0, pending_load: { count: 0, amount: '0.00' }, topups: [], voids: [],
      duplicates: [], close: null, is_today: true,
    } } as never);
    const user = userEvent.setup();
    renderWithProviders(<AdminCaja />, { route: '/admin/caja' });
    await user.click(screen.getByRole('tab', { name: 'Corte de caja' }));
    expect(await screen.findByText(/No hay recargas registradas ese día/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Credencial, matrícula o nombre')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Corte de caja' })).toHaveAttribute('aria-selected', 'true');
  });
});
