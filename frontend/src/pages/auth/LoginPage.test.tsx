import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import { HelmetProvider } from 'react-helmet-async';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Mock the API module so no real HTTP happens and we can drive both paths.
vi.mock('@/hooks/useSiteSettings', () => ({
  useSiteSettings: () => ({ whatsapp_number: '5215553791188', contact_email: 'info@interlaken.com.mx' }),
}));

vi.mock('@/services/api', () => ({
  api: { post: vi.fn() },
  authApi: { me: vi.fn(), googleLogin: vi.fn() },
  bootstrapSession: vi.fn(),
  // ProtectedRoute's page-load restore (A4): a sign-in already has its token.
  restoreSession: vi.fn(() => Promise.resolve(true)),
  sessionRestoreSettled: vi.fn(() => true),
}));

// Silence toast side-effects.
vi.mock('react-hot-toast', () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

import LoginPage from './LoginPage';
import { ProtectedRoute } from '@/components/layout/ProtectedRoute';
import { api, authApi, bootstrapSession } from '@/services/api';
import { useAuthStore } from '@/store/authStore';

const mockedPost = vi.mocked(api.post);
const mockedMe = vi.mocked(authApi.me);
const mockedBootstrap = vi.mocked(bootstrapSession);

// /login is a CMS page now (cms/sections/acceso): it reads its copy through
// react-query and sets its title with Helmet. No published copy here (the API
// mock has no contentApi), so the built-in texts render.
function providers(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <HelmetProvider><QueryClientProvider client={client}>{children}</QueryClientProvider></HelmetProvider>;
}

type Entry = string | { pathname: string; search?: string; state?: unknown };

function renderLogin(entry: Entry = '/login') {
  return render(providers(
    <MemoryRouter initialEntries={[entry]}>
      <LoginPage />
    </MemoryRouter>,
  ));
}

/** The administrators' screen: the only one with the email and password form. */
const PASSWORD_SCREEN = '/login?acceso=contrasena';

async function fillAndSubmit() {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Correo electrónico'), 'parent@test.mx');
  await user.type(screen.getByLabelText('Contraseña'), 's3cret');
  await user.click(screen.getByRole('button', { name: /^ingresar$/i }));
}

const signedOut = () => {
  localStorage.clear();
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
  vi.clearAllMocks();
};

describe('LoginPage: the Google screen for families and staff, the password screen for administrators', () => {
  beforeEach(signedOut);

  it('opens on Google alone: one button, the steps, the help line, no email or password field', async () => {
    renderLogin();
    expect(await screen.findByRole('button', { name: 'Continuar con Google' })).toBeEnabled();
    expect(screen.getByText('Familias y personal del colegio')).toBeInTheDocument();
    // Nothing a browser could autofill, and nothing that invites typing a password here.
    expect(screen.queryByLabelText('Correo electrónico')).toBeNull();
    expect(screen.queryByLabelText('Contraseña')).toBeNull();
    expect(screen.queryByRole('button', { name: /^ingresar$/i })).toBeNull();
    expect(document.querySelector('form')).toBeNull();

    const steps = within(screen.getByRole('region', { name: 'Cómo ingresar' })).getAllByRole('listitem');
    // Each item: the number badge (decoration; the list itself numbers them), then the text.
    expect(steps.map((li) => li.firstElementChild?.textContent)).toEqual(['1', '2', '3']);
    expect(steps.map((li) => li.lastElementChild?.textContent)).toEqual([
      'Presione «Continuar con Google».',
      'Elija el correo escolar de su hijo o hija.ci01234@interlaken.com.mx',
      'Si la cuenta ya está abierta en su dispositivo, ingresará sin contraseña. Si Google la solicita, use la de ese correo.',
    ]);
    expect(within(steps[0]).getByText('«Continuar con Google»').tagName).toBe('STRONG');
    expect(screen.getByText('use su correo institucional.')).toBeInTheDocument();

    // Help goes to the school with the request already written.
    const wa = screen.getByRole('link', { name: 'WhatsApp' });
    expect(wa).toHaveAttribute('href', expect.stringMatching(/^https:\/\/wa\.me\/5215553791188\?text=/));
    expect(decodeURIComponent(wa.getAttribute('href') ?? '')).toContain('necesito ayuda para ingresar al portal');
    expect(screen.getByRole('link', { name: 'correo' })).toHaveAttribute('href', expect.stringMatching(/^mailto:info@interlaken\.com\.mx\?subject=/));
    expect(screen.getByRole('link', { name: 'Conozca el proceso de admisión' })).toHaveAttribute('href', '/admisiones');
  });

  it('«Continuar con Google» starts the Google sign-in', async () => {
    renderLogin();
    await userEvent.click(await screen.findByRole('button', { name: 'Continuar con Google' }));
    expect(authApi.googleLogin).toHaveBeenCalledTimes(1);
  });

  it('«Acceso para administradores» opens the password screen, and its button leads back', async () => {
    renderLogin();
    await userEvent.click(await screen.findByRole('button', { name: 'Acceso para administradores' }));
    expect(await screen.findByLabelText('Correo electrónico')).toBeInTheDocument();
    expect(screen.getByLabelText('Contraseña')).toBeInTheDocument();
    expect(screen.getByText('Consola del colegio')).toBeInTheDocument();
    expect(screen.getByText('ADMINISTRADORES: CON CONTRASEÑA')).toBeInTheDocument();
    // Google stays on top for staff who land here; the family steps do not.
    expect(screen.getByRole('button', { name: 'Continuar con Google' })).toBeEnabled();
    expect(screen.queryByRole('region', { name: 'Cómo ingresar' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Acceso para familias y personal' }));
    expect(await screen.findByRole('region', { name: 'Cómo ingresar' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Contraseña')).toBeNull();
  });

  it('someone on their way into the console gets the password screen at once', async () => {
    renderLogin({ pathname: '/login', state: { from: { pathname: '/admin/pagos', search: '?estado=pendiente' } } });
    expect(await screen.findByLabelText('Contraseña')).toBeInTheDocument();
    // …and can still choose the Google screen (staff sign in with Google).
    await userEvent.click(screen.getByRole('button', { name: 'Acceso para familias y personal' }));
    expect(await screen.findByRole('region', { name: 'Cómo ingresar' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Contraseña')).toBeNull();
  });

  it.each(['/portal/cafeteria', '/staff', '/administracion'])('a deep link to %s keeps the Google screen', async (pathname) => {
    renderLogin({ pathname: '/login', state: { from: { pathname, search: '' } } });
    expect(await screen.findByRole('region', { name: 'Cómo ingresar' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Contraseña')).toBeNull();
  });

  it('a Google account the school does not know: says so and offers another account', async () => {
    renderLogin('/login?error=not_invited');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Esta cuenta no está registrada. Por favor, elija el correo escolar.');
    await userEvent.click(within(alert).getByRole('button', { name: 'Usar otra cuenta' }));
    expect(authApi.googleLogin).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Contraseña')).toBeNull();
  });

  it('other Google errors carry no «Usar otra cuenta» button', async () => {
    renderLogin('/login?error=inactive');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/esta cuenta está desactivada/i);
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('switching screens clears a Google error left in the address', async () => {
    renderLogin('/login?error=not_invited');
    await userEvent.click(await screen.findByRole('button', { name: 'Acceso para administradores' }));
    expect(await screen.findByLabelText('Contraseña')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('LoginPage and old «correo para avisos» links', () => {
  it('a signed-out visitor from an old link goes to the public confirmation, not the form', async () => {
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
    render(providers(
      <MemoryRouter initialEntries={[{ pathname: '/login', state: { from: { pathname: '/portal/perfil', search: '?tab=avisos&verificar_correo=old-tok' } } }]}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/confirmar-correo" element={<div>confirmar</div>} />
        </Routes>
      </MemoryRouter>,
    ));
    expect(await screen.findByText('confirmar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continuar con Google' })).toBeNull();
  });
});

describe('LoginPage email/password submit (administrators)', () => {
  beforeEach(signedOut);

  it('logs in on valid credentials and stores the session in memory', async () => {
    // The server returns only an access token; the refresh token is an httpOnly cookie.
    mockedPost.mockResolvedValueOnce({ data: { access: 'acc' } } as never);
    mockedMe.mockResolvedValueOnce({
      data: { id: 1, email: 'parent@test.mx', role: 'parent', full_name: 'P P' },
    } as never);

    renderLogin(PASSWORD_SCREEN);
    await fillAndSubmit();

    await waitFor(() => expect(mockedMe).toHaveBeenCalled());
    expect(mockedPost).toHaveBeenCalledWith('/accounts/token/', {
      email: 'parent@test.mx',
      password: 's3cret',
    });
    // Access token is in memory (store), never localStorage.
    expect(useAuthStore.getState().accessToken).toBe('acc');
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  // 2026-11-24: an admin-invited account with a temporary password that also
  // turned on TOTP: the code first, then «Cree su contraseña» before the console.
  it('temporary password + TOTP: the code step, then «Cree su contraseña» instead of the console', async () => {
    mockedPost
      .mockRejectedValueOnce({ response: { status: 401, data: { totp_required: true, detail: 'Ingrese el código de su app de autenticación.' } } })
      .mockResolvedValueOnce({ data: { access: 'acc', password_change_required: true } } as never);
    mockedMe.mockResolvedValueOnce({ data: {
      id: 5, email: 'parent@test.mx', role: 'admin', full_name: 'Nueva Admin', first_name: 'Nueva', last_name: 'Admin',
      avatar: '', whatsapp: '', staff_areas: [], password_change_required: true,
    } } as never);
    render(providers(
      <MemoryRouter initialEntries={[PASSWORD_SCREEN]}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/admin" element={<ProtectedRoute roles={['admin']}><div>ADMIN CONSOLE</div></ProtectedRoute>} />
        </Routes>
      </MemoryRouter>,
    ));
    await fillAndSubmit();
    const code = await screen.findByLabelText(/Código de verificación/);
    await userEvent.type(code, '123456');
    await userEvent.click(screen.getByRole('button', { name: /^ingresar$/i }));
    await waitFor(() => expect(mockedPost).toHaveBeenLastCalledWith('/accounts/token/', {
      email: 'parent@test.mx', password: 's3cret', totp: '123456',
    }));
    expect(await screen.findByRole('heading', { name: 'Cree su contraseña' })).toBeInTheDocument();
    expect(screen.queryByText('ADMIN CONSOLE')).toBeNull();
  });

  it('shows an error message on invalid credentials', async () => {
    mockedPost.mockRejectedValueOnce({ response: { status: 401, data: { detail: 'No active account' } } });

    renderLogin(PASSWORD_SCREEN);
    await fillAndSubmit();

    // The message also says where families and staff sign in, for anyone who ended up here.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Correo o contraseña incorrectos. Las familias y el personal ingresan con «Continuar con Google».');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it.each([
    ['no response (offline / DNS down)', new Error('Network Error'), /no hay conexión con el servidor/i],
    ['a server error', { response: { status: 502, data: {} } }, /el servicio no está disponible/i],
    ['a lockout', { response: { status: 429, data: {} } }, /demasiados intentos/i],
  ])('does not blame the password on %s', async (_label, error, message) => {
    mockedPost.mockRejectedValueOnce(error);

    renderLogin(PASSWORD_SCREEN);
    await fillAndSubmit();

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/contraseña incorrectos/i)).not.toBeInTheDocument();
  });

  it('has no self-service reset; a forgotten password is requested by WhatsApp or email', async () => {
    renderLogin(PASSWORD_SCREEN);
    await screen.findByRole('button', { name: /^ingresar$/i });
    expect(screen.getByText(/¿Olvidó su contraseña\? Solicítela por/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /activar \/ restablecer/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /whatsapp/i })).toHaveAttribute('href', expect.stringMatching(/^https:\/\/wa\.me\//));
    expect(screen.getByRole('link', { name: /^correo$/i })).toHaveAttribute('href', expect.stringMatching(/^mailto:/));
  });
});

describe('LoginPage Google OAuth return (?login=ok)', () => {
  beforeEach(signedOut);

  it('shows a bootstrapping status and disables the buttons while the session settles', async () => {
    let resolveBootstrap: (v: boolean) => void = () => {};
    mockedBootstrap.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveBootstrap = resolve;
      }),
    );
    mockedMe.mockResolvedValueOnce({
      data: { id: 2, email: 'parent@gmail.com', role: 'parent', full_name: 'G P' },
    } as never);

    renderLogin('/login?login=ok');

    expect(await screen.findByRole('status')).toHaveTextContent(/completando acceso con google/i);
    expect(screen.getByRole('button', { name: /continuar con google/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Acceso para administradores' })).toBeDisabled();
    expect(screen.queryByLabelText('Contraseña')).toBeNull();

    resolveBootstrap(true);
    await waitFor(() => expect(mockedMe).toHaveBeenCalled());
  });
});
