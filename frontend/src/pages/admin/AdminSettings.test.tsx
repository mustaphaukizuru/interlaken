import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/services/api', () => ({
  contentApi: {
    adminGetSettings: vi.fn(),
    adminUpdateSettings: vi.fn(),
  },
  admissionsApi: {
    getTemplates: vi.fn().mockResolvedValue({ data: { missing_docs: 'x', default_missing_docs: 'x', placeholders: [] } }),
    updateTemplates: vi.fn(),
  },
}));

vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

import toast from 'react-hot-toast';
import AdminSettings from './AdminSettings';
import { contentApi } from '@/services/api';

const mockedGet = vi.mocked(contentApi.adminGetSettings);
const mockedPatch = vi.mocked(contentApi.adminUpdateSettings);
const toastError = vi.mocked(toast.error);

const SAMPLE = {
  phone_display: '(55) 5379-1188',
  phone_e164: '+525553791188',
  whatsapp_number: '5215553791188',
  contact_email: 'colegio@interlaken.edu.mx',
  address: 'Av. de los Reyes 67, Tlalnepantla',
  maps_url: 'https://maps.app.goo.gl/example',
  office_hours: 'Lunes–Viernes 8:00–16:00 hrs',
  video_url: '',
  facebook_url: 'https://www.facebook.com/colegiointerlaken',
  instagram_url: '',
  youtube_url: '',
  billing_emails: ['facturas@interlaken.com.mx'],
};

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AdminSettings />
    </QueryClientProvider>,
  );
}

const loadedPage = async () => {
  renderPage();
  await waitFor(() => expect(screen.getByLabelText('Correo de contacto')).toHaveValue(SAMPLE.contact_email));
};

describe('AdminSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockResolvedValue({ data: SAMPLE } as never);
  });

  it('renders form fields and a live public chrome preview', async () => {
    await loadedPage();
    expect(screen.getByText('Vista previa del sitio')).toBeInTheDocument();
    expect(screen.getByText('Barra superior')).toBeInTheDocument();
    expect(screen.getByText('Pie de contacto')).toBeInTheDocument();
    // A10: the WhatsApp mock is a named picture, not a plain div with an aria-label.
    expect(screen.getByRole('img', { name: 'Vista previa del botón de WhatsApp' })).toBeInTheDocument();
    expect(screen.getAllByText(SAMPLE.phone_display).length).toBeGreaterThanOrEqual(1);
  });

  it('shows every phone number in one format, whatever shape is saved (C30)', async () => {
    await loadedPage();
    expect(screen.getByLabelText('Teléfono que se muestra')).toHaveValue('(55) 5379-1188');
    expect(screen.getByLabelText('Teléfono para llamar')).toHaveValue('(55) 5379-1188');
    expect(screen.getByLabelText('WhatsApp')).toHaveValue('(55) 5379-1188');
  });

  it('hides WhatsApp float preview when number is cleared', async () => {
    await loadedPage();
    await userEvent.clear(screen.getByLabelText('WhatsApp'));
    await waitFor(() => {
      expect(screen.queryByRole('img', { name: 'Vista previa del botón de WhatsApp' })).toBeNull();
    });
    expect(screen.getByText(/Sin número de WhatsApp/i)).toBeInTheDocument();
  });

  it('has no page-wide Guardar: each section says «Sin cambios» until edited (C7, C29)', async () => {
    await loadedPage();
    expect(screen.queryByRole('button', { name: /^guardar$/i })).toBeNull();
    for (const what of ['contacto', 'redes sociales', 'videos', 'incorporaciones', 'correos de factura']) {
      expect(screen.getByRole('button', { name: `Sin cambios en ${what}` })).toBeDisabled();
    }
    await userEvent.type(screen.getByLabelText('Horario de oficina'), ' y sábados');
    expect(screen.getByRole('button', { name: /guardar contacto/i })).toBeEnabled();
    // The other sections still have nothing to save.
    expect(screen.getByRole('button', { name: 'Sin cambios en redes sociales' })).toBeDisabled();
  });

  it('saves only the changed fields of its own section', async () => {
    mockedPatch.mockResolvedValueOnce({ data: { ...SAMPLE, office_hours: 'Lunes a viernes 7:30 a 15:00' } } as never);
    await loadedPage();
    await userEvent.type(screen.getByLabelText('Instagram'), 'https://instagram.com/interlaken');
    const hours = screen.getByLabelText('Horario de oficina');
    await userEvent.clear(hours);
    await userEvent.type(hours, 'Lunes a viernes 7:30 a 15:00');
    await userEvent.click(screen.getByRole('button', { name: /guardar contacto/i }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
    expect(mockedPatch.mock.calls[0][0]).toEqual({ office_hours: 'Lunes a viernes 7:30 a 15:00' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sin cambios en contacto' })).toBeDisabled());
    // The Instagram edit is still there, waiting for its own button.
    expect(screen.getByLabelText('Instagram')).toHaveValue('https://instagram.com/interlaken');
    expect(screen.getByRole('button', { name: /guardar redes sociales/i })).toBeEnabled();
  });

  it('stores a typed phone in the shape its link needs', async () => {
    mockedPatch.mockResolvedValueOnce({ data: SAMPLE } as never);
    await loadedPage();
    const dial = screen.getByLabelText('Teléfono para llamar');
    await userEvent.clear(dial);
    await userEvent.type(dial, '55 1234 5678');
    const wa = screen.getByLabelText('WhatsApp');
    await userEvent.clear(wa);
    await userEvent.type(wa, '(55) 1234-5678');
    await userEvent.click(screen.getByRole('button', { name: /guardar contacto/i }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
    expect(mockedPatch.mock.calls[0][0]).toEqual({ phone_e164: '+525512345678', whatsapp_number: '5215512345678' });
  });

  it('retyping the saved number in another shape is not a change', async () => {
    await loadedPage();
    const wa = screen.getByLabelText('WhatsApp');
    await userEvent.clear(wa);
    await userEvent.type(wa, '55 5379 1188');
    expect(screen.getByRole('button', { name: 'Sin cambios en contacto' })).toBeDisabled();
  });

  it('surfaces DRF field errors under the matching inputs', async () => {
    mockedPatch.mockRejectedValueOnce({
      response: { status: 400, data: { contact_email: ['Introduzca una dirección de correo electrónico válida.'] } },
    });
    await loadedPage();
    await userEvent.type(screen.getByLabelText('Correo de contacto'), 'x');
    await userEvent.click(screen.getByRole('button', { name: /guardar contacto/i }));
    expect(await screen.findByText('Introduzca una dirección de correo electrónico válida.')).toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith('Revise los campos marcados e intente de nuevo.');

    await userEvent.type(screen.getByLabelText('Correo de contacto'), 'y');
    await waitFor(() => {
      expect(screen.queryByText('Introduzca una dirección de correo electrónico válida.')).not.toBeInTheDocument();
    });
  });

  it('never saves after a failed load (no blanks over the public data)', async () => {
    mockedGet.mockReset();
    mockedGet.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    expect(await screen.findByText('No se pudieron cargar los ajustes')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /guardar/i })).toBeNull();
    expect(mockedPatch).not.toHaveBeenCalled();
  });

  it('lists every section, «Ciclo escolar» included, in the index and the jump menu', async () => {
    await loadedPage();
    const nav = screen.getByRole('navigation', { name: 'Secciones de Ajustes' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '#contacto', '#redes', '#video', '#sep', '#vista-previa',
      '#ciclo', '#ficha', '#plantillas', '#mensajes',
      '#avisos', '#facturas', '#credencial', '#alergias',
    ]);
    // Each link has its target on the page.
    for (const a of links) expect(document.getElementById(a.getAttribute('href')!.slice(1))).not.toBeNull();
    const jump = screen.getByLabelText('Ir a la sección');
    expect(within(jump).getByRole('option', { name: 'Ciclo escolar' })).toHaveValue('ciclo');
  });

  it('marks a section with unsaved changes in the index and the jump menu', async () => {
    await loadedPage();
    await userEvent.type(screen.getByLabelText('YouTube'), 'https://youtube.com/interlaken');
    const nav = screen.getByRole('navigation', { name: 'Secciones de Ajustes' });
    expect(within(nav).getByRole('link', { name: /redes sociales sin guardar/i })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Redes sociales (sin guardar)' })).toBeInTheDocument();
    expect(screen.getByText('Cambios sin guardar en Redes sociales.')).toBeInTheDocument();
  });

  it('shows saved e-mail lists as ordinary text that does not wrap mid-address (C30)', async () => {
    await loadedPage();
    const list = screen.getByLabelText(/correos que reciben las solicitudes de factura/i);
    await waitFor(() => expect(list).toHaveValue('facturas@interlaken.com.mx'));
    expect(list).toHaveAttribute('wrap', 'off');
    expect(list.className).not.toMatch(/font-mono/);
    expect(list.className).toMatch(/text-base/);
    expect(list.getAttribute('placeholder')).toMatch(/^Ej\. /);
  });
});
