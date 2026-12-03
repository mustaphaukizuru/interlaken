import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/services/api', () => ({
  legalApi: {
    getConsent: vi.fn(),
    recordConsent: vi.fn(),
    listArco: vi.fn(),
    createArco: vi.fn(),
    exportMyData: vi.fn(),
  },
  contentApi: { getSettings: vi.fn() },
}));

import toast from 'react-hot-toast';
import PrivacyPage from './PrivacyPage';
import { contentApi, legalApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';

const getConsent = vi.mocked(legalApi.getConsent);
const recordConsent = vi.mocked(legalApi.recordConsent);
const listArco = vi.mocked(legalApi.listArco);
const createArco = vi.mocked(legalApi.createArco);
const toastSuccess = vi.mocked(toast.success);

describe('PrivacyPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getConsent.mockResolvedValue({
      data: {
        state: {
          academic_processing: false,
          cafeteria: true,
          photos_media: false,
          communications_marketing: false,
          medical_data: false,
        },
        needs_acceptance: true,
        notice_version: '2026.1',
      },
    } as never);
    listArco.mockResolvedValue({ data: { results: [], count: 0 } } as never);
    recordConsent.mockResolvedValue({
      data: { state: { academic_processing: true }, needs_acceptance: false },
    } as never);
    createArco.mockResolvedValue({
      data: { id: 1, request_type: 'access', status: 'received' },
    } as never);
    vi.mocked(contentApi.getSettings).mockResolvedValue({ data: { cafeteria_shows_allergies: false } } as never);
  });

  it('says who sees the health data, following the school\'s cafetería switch', async () => {
    const { unmount } = renderWithProviders(<PrivacyPage />, { route: '/portal/privacidad' });
    const medical = await screen.findByLabelText('Datos de salud');
    expect(medical).toHaveAccessibleDescription('Alergias, tipo de sangre y notas médicas de sus hijos. La cafetería no los ve.');
    unmount();

    vi.mocked(contentApi.getSettings).mockResolvedValue({ data: { cafeteria_shows_allergies: true } } as never);
    renderWithProviders(<PrivacyPage />, { route: '/portal/privacidad' });
    expect(await screen.findByText(/Con esta autorización, la cafetería ve sus alergias \(solo las alergias\) al atenderlos\./)).toBeInTheDocument();
    expect(screen.queryByText(/La cafetería no los ve/)).toBeNull();
  });

  it('shows needs_acceptance banner and saves consent toggles', async () => {
    const user = userEvent.setup();
    renderWithProviders(<PrivacyPage />, { route: '/portal/privacidad' });

    expect(await screen.findByText(/acepte el uso de sus datos para fines escolares/i)).toBeInTheDocument();
    // D5 (live check 2026-12-02): no version tag or legal acronyms on the family
    // page; the legally required notice link stays.
    expect(screen.queryByText(/v2026\.1/)).toBeNull();
    expect(screen.queryByText(/LFPDPPP|ARCO/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Ver Aviso de Privacidad' })).toHaveAttribute('href', '/aviso-de-privacidad');
    expect(screen.getByText(/Nunca incluye datos de tarjetas/)).toBeInTheDocument();

    const academic = await screen.findByLabelText('Tratamiento académico');
    await user.click(academic);
    await user.click(screen.getByRole('button', { name: /Guardar consentimientos/i }));

    await waitFor(() => {
      expect(recordConsent).toHaveBeenCalledWith(
        expect.objectContaining({ academic_processing: true, cafeteria: true }),
      );
    });
    expect(toastSuccess).toHaveBeenCalledWith('Consentimientos actualizados.');
  });

  it('submits an ARCO request', async () => {
    const user = userEvent.setup();
    renderWithProviders(<PrivacyPage />, { route: '/portal/privacidad' });

    await screen.findByText('Solicitud sobre sus datos');
    await user.type(screen.getByLabelText('Detalle'), 'Quiero una copia de mis datos.');
    await user.click(screen.getByRole('button', { name: /Enviar solicitud/i }));

    await waitFor(() => {
      expect(createArco).toHaveBeenCalledWith('access', 'Quiero una copia de mis datos.');
    });
    expect(toastSuccess).toHaveBeenCalledWith('Solicitud enviada. El colegio le responderá por correo.');
  });

  it('a double click files one ARCO request, and the button waits meanwhile (QA 2026-11-24)', async () => {
    let done: (v: unknown) => void = () => {};
    createArco.mockImplementationOnce(() => new Promise((r) => { done = r; }) as never);
    const user = userEvent.setup();
    renderWithProviders(<PrivacyPage />, { route: '/portal/privacidad' });

    await screen.findByText('Solicitud sobre sus datos');
    await user.type(screen.getByLabelText('Detalle'), 'Quiero una copia de mis datos.');
    const send = screen.getByRole('button', { name: /Enviar solicitud/i });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(send).toBeDisabled());
    expect(createArco).toHaveBeenCalledTimes(1);
    await act(async () => done({ data: { id: 1, request_type: 'access', status: 'received' } }));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
  });
});
