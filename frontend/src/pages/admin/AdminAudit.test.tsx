import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-hot-toast', () => ({ default: { loading: vi.fn(() => 't1'), success: vi.fn(), error: vi.fn() } }));
vi.mock('@/services/api', async () => ({
  ...(await vi.importActual<typeof import('@/services/dataOps')>('@/services/dataOps')),
  downloadBlob: vi.fn(),
  coreApi: { getAuditLog: vi.fn(), exportAuditLog: vi.fn() },
}));

import { coreApi, downloadBlob } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { stubViewport } from '@/test/viewport';
import AdminAudit from './AdminAudit';

const getAuditLog = vi.mocked(coreApi.getAuditLog);
const exportAuditLog = vi.mocked(coreApi.exportAuditLog);

const entries = [
  { id: 1, actor: 1, actor_label: 'ana@x.mx', action: 'update', action_display: 'Modificación', object_type: 'StudentProfile', object_id: '9', changes: { grade: ['1°', '2°'] }, context: 'import:students', created_at: '2026-09-20T10:00:00Z' },
  { id: 2, actor: null, actor_label: '', action: 'create', action_display: 'Creación', object_type: 'Payment', object_id: '4', changes: {}, context: '', created_at: '2026-09-21T10:00:00Z' },
  { id: 3, actor: 9, actor_label: 'ada@interlaken.mx', action: 'update', action_display: 'Modificación', object_type: 'cafeteria.balanceadjustment', object_id: '42', changes: { reason: 'Pago en caja', amount: '150.00' }, context: 'cafeteria.adjust', created_at: '2026-08-14T10:30:00Z' },
];

beforeEach(() => {
  vi.clearAllMocks();
  stubViewport(1280);
  getAuditLog.mockResolvedValue({ data: { count: 42, next: null, previous: null, results: entries } } as never);
  exportAuditLog.mockResolvedValue({ data: new Blob(['x']) } as never);
});

describe('AdminAudit (reference page)', () => {
  it('renders audit rows in plain Spanish: actor, action, context, record and the reason-first summary (C6)', async () => {
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria' });
    expect(await screen.findByText('ada@interlaken.mx')).toBeInTheDocument();
    expect(screen.getByText('Sistema')).toBeInTheDocument();
    expect(screen.getByText('Ajuste de saldo')).toBeInTheDocument();
    expect(screen.getByText('Motivo: Pago en caja · Monto: $150.00')).toBeInTheDocument();
    expect(screen.getByText('Ajuste de saldo #42')).toBeInTheDocument();
    expect(screen.getByText('Grado: 1° → 2°')).toBeInTheDocument();
    expect(screen.queryByText(/cafeteria\.|balanceadjustment/)).toBeNull();
    // How many rows match, as a heading.
    expect(screen.getByRole('heading', { name: '42 registros' })).toBeInTheDocument();
    expect(getAuditLog).toHaveBeenCalledWith({ page: 1, actor: undefined, action: undefined, from: undefined, to: undefined, ordering: undefined });
  });

  it('shows the empty state, and "Sin resultados" when filters are active', async () => {
    getAuditLog.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    const { unmount } = renderWithProviders(<AdminAudit />, { route: '/admin/auditoria' });
    expect(await screen.findByText('Sin registros de auditoría')).toBeInTheDocument();
    unmount();
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria?actor=ada&desde=2026-08-01' });
    expect(await screen.findByText('Sin resultados')).toBeInTheDocument();
    // The toolbar stays usable in the empty state so the filters can be changed.
    expect(screen.getByRole('textbox', { name: 'Buscar por usuario' })).toHaveValue('ada');
  });

  it('maps the URL filters and sort onto the list request and renders the rows', async () => {
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria?actor=ana&accion=update&desde=2026-09-01&hasta=2026-09-24&orden=-date&page=2' });
    expect(await screen.findByText('ana@x.mx')).toBeInTheDocument();
    expect(screen.getByText('Sistema')).toBeInTheDocument();
    expect(screen.getByText('Alumno #9')).toBeInTheDocument();
    expect(getAuditLog).toHaveBeenCalledWith({ page: 2, actor: 'ana', action: 'update', from: '2026-09-01', to: '2026-09-24', ordering: '-date' });
    expect(screen.getByRole('columnheader', { name: 'Fecha' })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('radio', { name: 'Modificación' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Quitar filtro: Usuario: “ana”' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Columnas/ })).toBeInTheDocument();
  });

  it('exports the current view through the audit export endpoint (CSV, Excel and PDF)', async () => {
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria?accion=create&orden=actor' });
    await screen.findByText('ana@x.mx');
    await userEvent.click(screen.getByRole('button', { name: /^Exportar$/ }));
    expect(screen.getByRole('menuitem', { name: /PDF/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: /Excel/ }));
    await waitFor(() => expect(exportAuditLog).toHaveBeenCalledWith({ action: 'create', ordering: 'actor', fmt: 'xlsx' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalled());
    expect(vi.mocked(downloadBlob).mock.calls[0][1]).toMatch(/^auditoria_\d{4}-\d{2}-\d{2}\.xlsx$/);
  });

  it('sorting a column writes ?orden= and resets the page', async () => {
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria?page=3' });
    await screen.findByText('ana@x.mx');
    await userEvent.click(screen.getByRole('button', { name: 'Usuario' }));
    await waitFor(() => expect(getAuditLog).toHaveBeenLastCalledWith({ page: 1, ordering: '-actor' }));
  });

  it('maps the context and object filters from the URL onto the request', async () => {
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria?contexto=cafeteria&objeto=accounts.studentprofile&id=9' });
    await screen.findByText('ana@x.mx');
    expect(getAuditLog).toHaveBeenCalledWith({
      page: 1, actor: undefined, action: undefined, from: undefined, to: undefined, ordering: undefined,
      context: 'cafeteria', object_type: 'accounts.studentprofile', object_id: '9',
    });
    // An active technical filter opens «Más filtros» on its own.
    expect(screen.getByRole('button', { name: /Más filtros \(3\)/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox', { name: 'Filtrar por contexto' })).toHaveValue('cafeteria');
    expect(screen.getByRole('combobox', { name: 'Filtrar por tipo de registro' })).toHaveValue('accounts.studentprofile');
    expect(screen.getByRole('button', { name: 'Quitar filtro: Registro: Alumno' })).toBeInTheDocument();
  });

  it('keeps context, record type and number behind «Más filtros» (C6)', async () => {
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria' });
    await screen.findByText('ana@x.mx');
    const more = screen.getByRole('button', { name: 'Más filtros' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('textbox', { name: 'Filtrar por contexto' })).toBeNull();
    await userEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Filtrar por tipo de registro' }), 'Movimiento de cafetería');
    await waitFor(() => expect(getAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ object_type: 'cafeteria.cafeteriatransaction', page: 1 })));
  });

  it('automated rows («system», «system:<job>») read «Sistema» (C6)', async () => {
    getAuditLog.mockResolvedValue({ data: { count: 2, next: null, previous: null, results: [
      { ...entries[1], id: 7, actor_label: 'system' },
      { ...entries[1], id: 8, actor_label: 'system:banorte', object_type: 'payments.payment', object_id: '5' },
    ] } } as never);
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria' });
    expect(await screen.findAllByText('Sistema')).toHaveLength(2);
    expect(screen.queryByText(/^system/)).toBeNull();
    expect(screen.getByText('Pago #5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '2 registros' })).toBeInTheDocument();
  });

  it('opens a row drawer with the before/after diff, the details and "Historial de este objeto"', async () => {
    const rows = [
      { ...entries[0], object_type: 'accounts.studentprofile', changes: { grade: ['1°', '2°'], group: ['A', 'A'], note: 'Cambio de grupo' } },
      entries[2],
    ];
    getAuditLog.mockResolvedValue({ data: { count: 2, next: null, previous: null, results: rows } } as never);
    renderWithProviders(<AdminAudit />, { route: '/admin/auditoria' });
    await userEvent.click(await screen.findByText('Alumno #9'));
    const dialog = await screen.findByRole('dialog', { name: 'Registro #1' });
    const diff = within(dialog).getByRole('table', { name: 'Cambios: valor anterior y nuevo' });
    const grade = within(diff).getByRole('row', { name: /Grado/ });
    expect(grade).toHaveTextContent('Antes: 1°');
    expect(grade).toHaveTextContent('Después: 2°');
    expect(within(dialog).getByText('Cambio de grupo')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /Abrir ficha del alumno/ })).toHaveAttribute('href', '/admin/alumnos/9');
    await userEvent.click(within(dialog).getByRole('button', { name: /Historial de este objeto/ }));
    await waitFor(() => expect(getAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ object_type: 'accounts.studentprofile', object_id: '9', page: 1 })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
