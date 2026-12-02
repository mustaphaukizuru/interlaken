import { describe, it, expect, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProtectedRoute } from './ProtectedRoute';
import { ConsoleAreaGuard } from './ConsoleAreaGuard';
import { useAuthStore, type User } from '@/store/authStore';

const adminUser: User = {
  id: 1,
  email: 'admin@test.mx',
  first_name: 'Ada',
  last_name: 'Admin',
  full_name: 'Ada Admin',
  role: 'admin',
  avatar: '',
  whatsapp: '',
};

function renderAt(path: string, roles?: User['role'][]) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<div>LOGIN PAGE</div>} />
        <Route path="/portal" element={<div>PORTAL HOME</div>} />
        <Route
          path="/admin"
          element={
            <ProtectedRoute roles={roles}>
              <div>ADMIN CONTENT</div>
            </ProtectedRoute>
          }
        />
        <Route
          path="/staff"
          element={
            <ProtectedRoute roles={['staff', 'admin']}>
              <div>STAFF DASHBOARD</div>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProtectedRoute', () => {
  beforeEach(() => {
    useAuthStore.setState({
      user: null,
      accessToken: null,
      isAuthenticated: false,
    });
  });

  it('redirects unauthenticated users to /login', () => {
    renderAt('/admin', ['admin']);
    expect(screen.getByText('LOGIN PAGE')).toBeInTheDocument();
    expect(screen.queryByText('ADMIN CONTENT')).not.toBeInTheDocument();
  });

  it('renders children when the role is allowed', () => {
    useAuthStore.setState({ user: adminUser, accessToken: 't', isAuthenticated: true });
    renderAt('/admin', ['admin']);
    expect(screen.getByText('ADMIN CONTENT')).toBeInTheDocument();
  });

  it('redirects to the role home when the role is not allowed', () => {
    useAuthStore.setState({
      user: { ...adminUser, role: 'parent' },
      accessToken: 't',
      isAuthenticated: true,
    });
    renderAt('/admin', ['admin']);
    // A parent hitting an admin-only route is sent to their portal, not the content.
    expect(screen.getByText('PORTAL HOME')).toBeInTheDocument();
    expect(screen.queryByText('ADMIN CONTENT')).not.toBeInTheDocument();
  });

  it('renders children when no roles are required and the user is authenticated', () => {
    useAuthStore.setState({ user: adminUser, accessToken: 't', isAuthenticated: true });
    renderAt('/admin');
    expect(screen.getByText('ADMIN CONTENT')).toBeInTheDocument();
  });

  // /staff guard (IK-ADMIN item 9): staff and admin in, everyone else out.
  it('lets staff into /staff', () => {
    useAuthStore.setState({
      user: { ...adminUser, role: 'staff' },
      accessToken: 't',
      isAuthenticated: true,
    });
    renderAt('/staff');
    expect(screen.getByText('STAFF DASHBOARD')).toBeInTheDocument();
  });

  it('lets admin into /staff', () => {
    useAuthStore.setState({ user: adminUser, accessToken: 't', isAuthenticated: true });
    renderAt('/staff');
    expect(screen.getByText('STAFF DASHBOARD')).toBeInTheDocument();
  });

  it('redirects a parent away from /staff to their portal', () => {
    useAuthStore.setState({
      user: { ...adminUser, role: 'parent' },
      accessToken: 't',
      isAuthenticated: true,
    });
    renderAt('/staff');
    expect(screen.getByText('PORTAL HOME')).toBeInTheDocument();
    expect(screen.queryByText('STAFF DASHBOARD')).not.toBeInTheDocument();
  });

  it('redirects anonymous visitors of /staff to /login', () => {
    renderAt('/staff');
    expect(screen.getByText('LOGIN PAGE')).toBeInTheDocument();
    expect(screen.queryByText('STAFF DASHBOARD')).not.toBeInTheDocument();
  });

  // A temporary password from the school (2026-11-24): «Cree su contraseña» first.
  it('shows «Cree su contraseña» instead of the page while a temporary password is in use', () => {
    useAuthStore.setState({ user: { ...adminUser, password_change_required: true }, accessToken: 't', isAuthenticated: true });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/admin']}>
          <Routes>
            <Route path="/admin" element={<ProtectedRoute roles={['admin']}><div>ADMIN CONTENT</div></ProtectedRoute>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('heading', { name: 'Cree su contraseña' })).toBeInTheDocument();
    expect(screen.queryByText('ADMIN CONTENT')).not.toBeInTheDocument();
    // Once saved (the flag clears), the same route shows the page it was going to.
    act(() => useAuthStore.setState({ user: { ...adminUser, password_change_required: false } }));
    expect(screen.getByText('ADMIN CONTENT')).toBeInTheDocument();
  });
});

describe('ConsoleAreaGuard (staff with console areas)', () => {
  const staff = (areas: string[]): User => ({ ...adminUser, id: 7, role: 'staff', staff_areas: areas });

  function renderConsole(path: string) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/staff" element={<div>STAFF DASHBOARD</div>} />
          <Route path="/admin/*" element={<ConsoleAreaGuard><Routes>
            <Route path="cafeteria" element={<div>CAFETERIA</div>} />
            <Route path="alumnos" element={<div>ALUMNOS</div>} />
            <Route path="usuarios" element={<div>USUARIOS</div>} />
          </Routes></ConsoleAreaGuard>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('opens a section of the account’s areas', () => {
    useAuthStore.setState({ user: staff(['cafeteria']), accessToken: 't', isAuthenticated: true });
    renderConsole('/admin/cafeteria');
    expect(screen.getByText('CAFETERIA')).toBeInTheDocument();
  });

  it('says which area a section outside its areas needs, with a way back', () => {
    useAuthStore.setState({ user: staff(['cafeteria']), accessToken: 't', isAuthenticated: true });
    renderConsole('/admin/usuarios');
    expect(screen.queryByText('USUARIOS')).not.toBeInTheDocument();
    expect(screen.getByText('Sin acceso a esta sección')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ir a mi consola' })).toHaveAttribute('href', '/admin/cafeteria');
  });

  it('sends the console landing (/admin) to the account’s first section', () => {
    useAuthStore.setState({ user: staff(['cafeteria']), accessToken: 't', isAuthenticated: true });
    renderConsole('/admin');
    expect(screen.getByText('CAFETERIA')).toBeInTheDocument();
  });

  it('sends staff without areas to the staff dashboard', () => {
    useAuthStore.setState({ user: staff([]), accessToken: 't', isAuthenticated: true });
    renderConsole('/admin/alumnos');
    expect(screen.getByText('STAFF DASHBOARD')).toBeInTheDocument();
  });

  it('lets an admin through', () => {
    useAuthStore.setState({ user: adminUser, accessToken: 't', isAuthenticated: true });
    renderConsole('/admin/usuarios');
    expect(screen.getByText('USUARIOS')).toBeInTheDocument();
  });
});
