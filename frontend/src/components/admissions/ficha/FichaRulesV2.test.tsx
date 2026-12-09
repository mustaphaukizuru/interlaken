/**
 * Ficha rules v2 (owner points 2026-12-01): a CURP that looks wrong is an
 * amber warning that never blocks (C2); the age hint is a minimum, for
 * Maternal and Preescolar only (C3); «Entre calles», «Estatura», «Peso» and
 * «Escuela anterior» are required, the last one unless «Primer ingreso
 * escolar» (C4-C6); a parent block only requires the name (C1).
 *
 * Synthetic people only (fixtures/wizardKit.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/services/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  contentApi: { getSettings: vi.fn(() => new Promise(() => {})) },
}));
vi.mock('@/lib/inviteExchange', () => ({ exchangeOnce: vi.fn() }));
vi.mock('@/services/analytics', () => ({
  trackEvent: vi.fn(),
  FunnelEvent: { SubmitPreRegister: 'funnel_submit_pre_registro', SubmitFicha: 'funnel_submit_ficha' },
}));

import { api } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useAuthStore } from '@/store/authStore';
import { FichaWizard } from './FichaWizard';
import { defaultCopy } from './copy';
import { ALUMNO_START, CONTACT, CURP, RID, SECTIONS, completeness, fail, payload, schema } from './fixtures/wizardKit';
import type { FichaPayload, Values } from './types';

const get = vi.mocked(api.get);
const patch = vi.mocked(api.patch);

const ALUMNO: Values = {
  ...ALUMNO_START, child_curp: CURP, child_dob: '2020-05-01', child_sex: 'femenino',
  child_birth_country: 'México', child_birth_state: 'Ciudad de México', level: 'primaria',
  previous_school: 'Kínder Arcoíris',
};
const WRONG_DIGIT = `${CURP.slice(0, 17)}${(Number(CURP[17]) + 1) % 10}`;

function openWith(ficha: FichaPayload) {
  get.mockImplementation((url: string) => {
    if (url === '/admissions/ficha/schema/') return Promise.resolve({ data: schema }) as never;
    if (url === `/admissions/register/${RID}/ficha/`) return Promise.resolve({ data: ficha }) as never;
    return fail(404, {}) as never;
  });
  sessionStorage.setItem('interlaken:ficha-session', JSON.stringify({ id: RID, token: 'S1', expires: '2099-01-01T00:00:00Z' }));
  return renderWithProviders(<FichaWizard copy={defaultCopy} />, { route: '/pre-registro' });
}

const savesAs = (section: string) => patch.mockImplementation((_url: string, body: unknown) => Promise.resolve({ data: {
  section, data: body as Values, completeness: completeness(SECTIONS.filter((k) => k !== 'emergencia')),
  status: 'draft', ficha_version: 2, updated_at: '2026-12-01T10:00:00Z',
} }) as never);

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  useAuthStore.getState().logout();
});

describe('the step heading takes the focus with the step', () => {
  // It used to take it a moment later (an effect after paint). A field focused
  // in that gap lost the focus to the heading: on a slow machine the first
  // «clear the CURP» of this file failed with «The element to be cleared could
  // not be focused» (CI, 2026-12-09, twice).
  it('holds the focus at the instant it enters the page', async () => {
    let focusedThen: Element | null | undefined;
    const seen = new MutationObserver(() => {
      if (focusedThen === undefined && document.querySelector('h1')?.textContent?.includes('Paso 1 de 7')) {
        focusedThen = document.activeElement;
      }
    });
    seen.observe(document.body, { childList: true, subtree: true });
    openWith(payload({ contacto: CONTACT, alumno: ALUMNO }));
    const heading = await screen.findByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' });
    seen.disconnect();
    expect(focusedThen).toBe(heading);
  });
});

describe('C2 · the CURP warns, never blocks', () => {
  it('a wrong check digit shows «Revise la CURP: …» in amber and the step still saves', async () => {
    const user = userEvent.setup();
    openWith(payload({ contacto: CONTACT, alumno: ALUMNO }));
    await screen.findByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' });
    const input = screen.getByLabelText('CURP');
    await user.clear(input);
    await user.type(input, WRONG_DIGIT.toLowerCase());
    const warning = screen.getByTestId('curp-warning');
    expect(warning).toHaveTextContent('Revise la CURP: el último dígito no corresponde a los demás.');
    expect(warning).toHaveTextContent('Puede guardar y continuar así; admisiones la revisará.');
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveValue(WRONG_DIGIT);

    savesAs('alumno');
    await user.click(screen.getByRole('button', { name: /^Guardar y continuar$/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith(
      `/admissions/register/${RID}/ficha/alumno/`, expect.objectContaining({ child_curp: WRONG_DIGIT }), { headers: { 'X-Session-Token': 'S1' } },
    ));
    await screen.findByRole('heading', { level: 1, name: 'Paso 2 de 7: Domicilio' });
  });

  it('a CURP that disagrees with the typed sex warns too; a good one says nothing', async () => {
    const user = userEvent.setup();
    openWith(payload({ contacto: CONTACT, alumno: { ...ALUMNO, child_sex: 'masculino' } }));
    await screen.findByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' });
    expect(screen.getByTestId('curp-warning')).toHaveTextContent('Revise la CURP: indica un sexo distinto del que eligió.');
    await user.click(within(screen.getByRole('group', { name: 'Nacimiento' })).getByRole('radio', { name: 'Femenino' }));
    expect(screen.queryByTestId('curp-warning')).not.toBeInTheDocument();
  });
});

describe('C3 · the age hint is a minimum, for Maternal and Preescolar only', () => {
  it('1° Preescolar for a two-year-old shows the hint', async () => {
    openWith(payload({ contacto: CONTACT, alumno: { ...ALUMNO, grade_applying: '1° Preescolar', child_dob: '2024-05-01' } }));
    await screen.findByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' });
    expect(screen.getByText(
      'Para 1° Preescolar el alumno debe tener al menos 3 años cumplidos al 31 de diciembre de 2026 (tendrá 2). Revise el grado y la fecha de nacimiento, o llame a admisiones.',
    )).toBeInTheDocument();
  });

  it('2° Primaria for a nine-year-old, or an older child in Preescolar, shows nothing', async () => {
    const { unmount } = openWith(payload({ contacto: CONTACT, alumno: { ...ALUMNO, grade_applying: '2° Primaria', child_dob: '2017-05-01' } }));
    await screen.findByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' });
    expect(screen.queryByText(/años cumplidos/)).not.toBeInTheDocument();
    unmount();
    openWith(payload({ contacto: CONTACT, alumno: { ...ALUMNO, grade_applying: '1° Preescolar', child_dob: '2022-05-01' } }));
    await screen.findByRole('heading', { level: 1, name: 'Paso 1 de 7: Información del alumno' });
    expect(screen.queryByText(/años cumplidos/)).not.toBeInTheDocument();
  });
});

describe('C4-C6 · the new required fields', () => {
  it('«Escuela anterior» is required, and «Primer ingreso escolar» puts it away', async () => {
    const user = userEvent.setup();
    openWith(payload({ contacto: CONTACT, alumno: ALUMNO }));
    const escuela = await screen.findByRole('group', { name: 'Escuela' });
    expect(within(escuela).getByLabelText('Escuela anterior')).toHaveAttribute('aria-required', 'true');
    await user.click(within(escuela).getByRole('checkbox', { name: 'Primer ingreso escolar (no tiene escuela anterior)' }));
    expect(within(escuela).queryByLabelText('Escuela anterior')).not.toBeInTheDocument();
    savesAs('alumno');
    await user.click(screen.getByRole('button', { name: /^Guardar y continuar$/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith(
      `/admissions/register/${RID}/ficha/alumno/`, expect.objectContaining({ no_previous_school: true }), expect.anything(),
    ));
  });

  it('«Entre calles» is required on Domicilio', async () => {
    openWith(payload({ contacto: CONTACT, alumno: ALUMNO }, ['contacto', 'alumno']));
    await screen.findByRole('heading', { level: 1, name: 'Paso 2 de 7: Domicilio' });
    expect(screen.getByLabelText('Entre calles')).toHaveAttribute('aria-required', 'true');
  });

  it('«Estatura» and «Peso» are required on Salud', async () => {
    openWith(payload({ contacto: CONTACT, alumno: ALUMNO }, ['contacto', 'alumno', 'domicilio']));
    await screen.findByRole('heading', { level: 1, name: 'Paso 3 de 7: Información de salud' });
    expect(screen.getByLabelText('Estatura')).toHaveAttribute('aria-required', 'true');
    expect(screen.getByLabelText('Peso')).toHaveAttribute('aria-required', 'true');
  });
});

describe('C1 · a parent block only requires the name', () => {
  it('everything but «Apellido paterno» and «Nombre(s)» says «(opcional)»', async () => {
    openWith(payload({ contacto: CONTACT, alumno: ALUMNO }, ['contacto', 'alumno', 'domicilio', 'salud']));
    await screen.findByRole('heading', { level: 1, name: 'Paso 4 de 7: Información del padre' });
    expect(screen.getByLabelText('Apellido paterno')).toHaveAttribute('aria-required', 'true');
    expect(screen.getByLabelText('Nombre(s)')).toHaveAttribute('aria-required', 'true');
    for (const label of ['Celular (opcional)', 'Correo electrónico (opcional)', 'Fecha de nacimiento (opcional)', 'CURP (opcional)']) {
      expect(screen.getByLabelText(label)).not.toHaveAttribute('aria-required');
    }
  });
});
