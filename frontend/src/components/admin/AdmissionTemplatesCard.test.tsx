import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/services/api', () => ({
  admissionsApi: { getTemplates: vi.fn(), updateTemplates: vi.fn() },
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { AdmissionTemplatesCard } from './AdmissionTemplatesCard';
import { legacyNamesIn, withSpanishNames } from '@/lib/templatePlaceholders';
import { admissionsApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';

const LEGACY = {
  '{parent_name}': '{tutor}', '{child_name}': '{alumno}', '{missing_list}': '{faltantes}', '{upload_url}': '{liga}',
};
const DEFAULT = 'Hola {tutor}:\n\nFalta:\n{faltantes}\n\nSúbalos en {liga}';
const payload = (missing_docs: string) => ({
  data: { missing_docs, default_missing_docs: DEFAULT, placeholders: ['{tutor}', '{alumno}', '{faltantes}', '{liga}'], legacy_placeholders: LEGACY },
});

describe('AdmissionTemplatesCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(admissionsApi.updateTemplates).mockImplementation(async (body: { missing_docs: string }) => ({ data: { missing_docs: body.missing_docs } }) as never);
  });

  it('offers the Spanish data as chips, says «Sin cambios» until an edit and then «Guardar plantilla»', async () => {
    const user = userEvent.setup();
    vi.mocked(admissionsApi.getTemplates).mockResolvedValue(payload(DEFAULT) as never);
    renderWithProviders(<AdmissionTemplatesCard />);
    const box = await screen.findByLabelText('Documentos faltantes');
    expect(screen.getByRole('group', { name: 'Datos disponibles para «Documentos faltantes»' })).toHaveTextContent('{tutor}{alumno}{faltantes}{liga}');
    expect(screen.queryByText(/parent_name/)).not.toBeInTheDocument();
    expect(box).not.toHaveClass('font-mono');
    expect(screen.getByRole('button', { name: 'Sin cambios en plantilla' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Restaurar la predeterminada/ })).not.toBeInTheDocument();

    await user.clear(box);
    await user.type(box, 'Hola ');
    await user.click(screen.getByRole('button', { name: 'Insertar {tutor}' }));
    expect(box).toHaveValue('Hola {tutor}');
    await user.click(screen.getByRole('button', { name: 'Guardar plantilla' }));
    await waitFor(() => expect(admissionsApi.updateTemplates).toHaveBeenCalledWith({ missing_docs: 'Hola {tutor}' }));
    expect(await screen.findByRole('button', { name: 'Sin cambios en plantilla' })).toBeDisabled();
  });

  it('keeps a text saved with the English names as it is and switches it to the Spanish names on request', async () => {
    const user = userEvent.setup();
    const old = 'Estimado {parent_name}, a {child_name} le falta:\n{missing_list}\nSuba en {upload_url} {{parent_name}}';
    vi.mocked(admissionsApi.getTemplates).mockResolvedValue(payload(old) as never);
    renderWithProviders(<AdmissionTemplatesCard />);
    const box = await screen.findByLabelText('Documentos faltantes');
    expect(box).toHaveValue(old);
    expect(screen.getByText(/Siguen funcionando igual/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sin cambios en plantilla' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Cambiar a los nombres en español' }));
    // The escaped {{parent_name}} is literal text in the message: it stays.
    expect(box).toHaveValue('Estimado {tutor}, a {alumno} le falta:\n{faltantes}\nSuba en {liga} {{parent_name}}');
    expect(screen.queryByText(/Siguen funcionando igual/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Guardar plantilla' }));
    await waitFor(() => expect(admissionsApi.updateTemplates).toHaveBeenCalled());
  });

  it('«Restaurar la predeterminada» puts back the default text', async () => {
    const user = userEvent.setup();
    vi.mocked(admissionsApi.getTemplates).mockResolvedValue(payload('Texto propio {tutor}') as never);
    renderWithProviders(<AdmissionTemplatesCard />);
    const box = await screen.findByLabelText('Documentos faltantes');
    await user.click(screen.getByRole('button', { name: /Restaurar la predeterminada/ }));
    expect(box).toHaveValue(DEFAULT);
    expect(screen.getByRole('button', { name: 'Guardar plantilla' })).toBeEnabled();
  });

  it('shows the server message for an unknown datum', async () => {
    const user = userEvent.setup();
    vi.mocked(admissionsApi.getTemplates).mockResolvedValue(payload(DEFAULT) as never);
    vi.mocked(admissionsApi.updateTemplates).mockRejectedValueOnce({
      response: { status: 400, data: { missing_docs: ['Solo puede usar {tutor}, {alumno}, {faltantes} y {liga}.'] } },
    });
    renderWithProviders(<AdmissionTemplatesCard />);
    const box = await screen.findByLabelText('Documentos faltantes');
    await user.type(box, ' {{padre}');
    await user.click(screen.getByRole('button', { name: 'Guardar plantilla' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Solo puede usar {tutor}, {alumno}, {faltantes} y {liga}.');
    expect(box).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('withSpanishNames / legacyNamesIn', () => {
  it('swaps only plain English tokens', () => {
    expect(withSpanishNames('{parent_name} {{child_name}} {upload_url}', LEGACY)).toBe('{tutor} {{child_name}} {liga}');
    expect(legacyNamesIn('{tutor} {{child_name}} {missing_list}', LEGACY)).toEqual(['{missing_list}']);
    expect(legacyNamesIn(DEFAULT, LEGACY)).toEqual([]);
  });
});
