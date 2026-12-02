import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/hooks/useSiteSettings', () => ({
  useSiteSettings: () => ({ whatsapp_number: '5215553791188', contact_email: 'info@interlaken.com.mx' }),
}));

vi.mock('@/services/api', () => ({
  authApi: {
    updateMe: vi.fn(),
    updateNotifPrefs: vi.fn(),
    me: vi.fn(),
  },
}));

import toast from 'react-hot-toast';
import ProfilePage from './ProfilePage';
import { authApi } from '@/services/api';
import { useAuthStore, type User } from '@/store/authStore';

const updateMe = vi.mocked(authApi.updateMe);
const toastSuccess = vi.mocked(toast.success);

const SAMPLE_USER: User = {
  id: 7,
  email: 'padre@example.com',
  first_name: 'Ana',
  last_name: 'López',
  full_name: 'Ana López',
  role: 'parent',
  avatar: '',
  whatsapp: '5512345678',
  has_usable_password: true,
  notif_prefs: {
    email_enabled: true,
    in_app_enabled: true,
    push_enabled: false,
  },
};

function renderPage(route = "/portal/perfil") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <ProfilePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ProfilePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({
      user: { ...SAMPLE_USER },
      accessToken: 'test',
      isAuthenticated: true,
    });
  });

  // Staff and admins still edit their own profile; families cannot (bitácora 10).
  it('PATCHes name and WhatsApp when the form is dirty and saved (staff)', async () => {
    useAuthStore.setState({ user: { ...SAMPLE_USER, role: 'staff' } });
    const user = userEvent.setup();
    updateMe.mockResolvedValue({
      data: {
        ...SAMPLE_USER,
        first_name: 'Ana María',
        last_name: 'García',
        whatsapp: '5599999999',
        full_name: 'Ana María García',
      },
    } as never);

    renderPage();

    await user.clear(screen.getByLabelText('Nombre'));
    await user.type(screen.getByLabelText('Nombre'), 'Ana María');
    await user.clear(screen.getByLabelText('Apellidos'));
    await user.type(screen.getByLabelText('Apellidos'), 'García');
    await user.clear(screen.getByLabelText('WhatsApp'));
    await user.type(screen.getByLabelText('WhatsApp'), '5599999999');

    const save = screen.getByRole('button', { name: /guardar cambios/i });
    expect(save).not.toBeDisabled();
    await user.click(save);

    await waitFor(() => expect(updateMe).toHaveBeenCalledTimes(1));
    expect(updateMe).toHaveBeenCalledWith({
      first_name: 'Ana María',
      last_name: 'García',
      whatsapp: '5599999999',
    });
    expect(toastSuccess).toHaveBeenCalledWith('Información actualizada correctamente.');
    expect(useAuthStore.getState().user?.first_name).toBe('Ana María');
  });

  it('keeps Guardar disabled when the form is unchanged (staff)', () => {
    useAuthStore.setState({ user: { ...SAMPLE_USER, role: 'staff' } });
    renderPage();
    expect(screen.getByRole('button', { name: /guardar cambios/i })).toBeDisabled();
    expect(updateMe).not.toHaveBeenCalled();
  });

  it('shows a read-only profile to families: text, not boxes; no save, no photo upload, a correction link', () => {
    renderPage(); // SAMPLE_USER is a parent
    // D12 (live check 2026-12-02): the school's data reads as text, never a grey input.
    expect(screen.queryByRole('textbox')).toBeNull();
    const term = (t: string) => screen.getByText(t, { selector: 'dt' }).parentElement!;
    expect(term('Nombre')).toHaveTextContent('Ana López');
    expect(term('Correo')).toHaveTextContent('padre@example.com');
    expect(term('WhatsApp')).toHaveTextContent('5512345678');
    expect(term('Tipo de cuenta')).toHaveTextContent('Padre, madre o tutor');
    expect(screen.queryByRole('button', { name: /guardar cambios/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Sus datos los actualiza el colegio/)).toBeInTheDocument();
    // One wording for every correction link.
    const fixes = screen.getAllByRole('link', { name: 'Solicitar corrección' });
    expect(fixes[0]).toHaveAttribute('href', expect.stringContaining('mailto:info@interlaken.com.mx'));
    expect(screen.queryByText(/Solicite la corrección/)).toBeNull();
    expect(updateMe).not.toHaveBeenCalled();
  });

  it('a pupil login reads as the school account it is, and the privacy card has no acronyms (A3, D5)', () => {
    useAuthStore.setState({ user: { ...SAMPLE_USER, role: 'student' } });
    const { unmount } = renderPage();
    expect(screen.getByText('Tipo de cuenta', { selector: 'dt' }).parentElement).toHaveTextContent('Correo escolar del alumno');
    unmount();
    renderPage('/portal/perfil?tab=privacidad');
    expect(screen.getByRole('heading', { name: 'Privacidad y sus datos' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Abrir Privacidad' })).toHaveAttribute('href', '/portal/privacidad');
    expect(screen.queryByText(/LFPDPPP|ARCO/)).toBeNull();
  });
});
