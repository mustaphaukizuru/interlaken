import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/renderWithProviders';
import AdminSchoolYear from './AdminSchoolYear';

const { run } = vi.hoisted(() => ({ run: vi.fn().mockResolvedValue({ data: { promoted: 40, graduated: 12, thresholds_reset: 0, school_year: '2027-2028' } }) }));
vi.mock('@/services/api', () => ({
  portalApi: {
    schoolYearPreview: vi.fn().mockResolvedValue({ data: { moves: [{ from: '1° Primaria', to: '2° Primaria', count: 40 }, { from: '3° Secundaria', to: 'Egresado', count: 12 }], graduates: 12, active_total: 52, skipped: 3, current_cycle: '2026-2027', cycle_options: ['2027-2028'], suggested_cycle: '2027-2028', next_available_from: null, grades_from_loyverse: false, last_rollover_at: null } }),
    schoolYearRun: (...a: unknown[]) => run(...a),
  },
}));

describe('AdminSchoolYear', () => {
  it('offers the allowed cycles, says what will happen, requires AVANZAR, then shows the result', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AdminSchoolYear />, { route: '/admin/nuevo-ciclo' });
    expect(await screen.findByText(/52 alumnos activos · 12 egresan/)).toBeInTheDocument();
    expect(screen.getByText(/Ciclo de los alumnos hoy: 2026–2027/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ajustes › Ciclo escolar' })).toHaveAttribute('href', '/admin/ajustes#ciclo');
    expect(screen.getByRole('heading', { name: 'Acción de una vez al año' })).toBeInTheDocument();
    // No free text: the suggested cycle is chosen, shown with an en dash.
    expect(screen.queryByRole('textbox', { name: /Nuevo ciclo/ })).toBeNull();
    const radio = screen.getByRole('radio', { name: /2027–2028/ });
    expect(radio).toBeChecked();
    expect(screen.getByText('empieza en agosto de 2027 · sugerido')).toBeInTheDocument();
    // The cafetería threshold is apart and off by default.
    expect(screen.queryByLabelText('Nuevo aviso de saldo bajo')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Revisar y confirmar/ }));
    expect(screen.getByText('40 alumnos pasan al grado siguiente.')).toBeInTheDocument();
    expect(screen.getByText(/12 alumnos de 3° de Secundaria quedan como egresados/)).toBeInTheDocument();
    expect(screen.getByText(/El ciclo de los alumnos pasa de/).closest('li')).toHaveTextContent('El ciclo de los alumnos pasa de 2026–2027 a 2027–2028.');
    const apply = screen.getByRole('button', { name: 'Aplicar el ciclo 2027–2028' });
    expect(apply).toBeDisabled();
    await user.type(screen.getByLabelText(/Escriba AVANZAR/), 'avanzar');
    expect(apply).toBeEnabled();
    await user.click(apply);
    expect(await screen.findByText('Ciclo 2027–2028 aplicado')).toBeInTheDocument();
    expect(run).toHaveBeenCalledWith({ confirm: 'AVANZAR', new_cycle: '2027-2028', reset_threshold: null });
  });

  it('sends the threshold only when asked for, and lists it', async () => {
    const user = userEvent.setup();
    run.mockClear();
    renderWithProviders(<AdminSchoolYear />, { route: '/admin/nuevo-ciclo' });
    await user.click(await screen.findByRole('checkbox', { name: /Reiniciar también el aviso de saldo bajo/ }));
    await user.type(screen.getByLabelText('Nuevo aviso de saldo bajo'), '30');
    await user.click(screen.getByRole('button', { name: /Revisar y confirmar/ }));
    expect(screen.getByText('El aviso de saldo bajo de todos los alumnos queda en $30.')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Escriba AVANZAR/), 'AVANZAR');
    await user.click(screen.getByRole('button', { name: 'Aplicar el ciclo 2027–2028' }));
    await screen.findByText('Ciclo 2027–2028 aplicado');
    expect(run).toHaveBeenCalledWith({ confirm: 'AVANZAR', new_cycle: '2027-2028', reset_threshold: 30 });
  });
});
