import { describe, it, expect, beforeEach, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';

vi.mock('@/services/api', () => ({
  portalApi: {
    getNotifications: vi.fn(),
    markNotificationRead: vi.fn(),
    markAllNotificationsRead: vi.fn(),
    getDashboard: vi.fn(),
  },
}));

import NotificationsPage from './NotificationsPage';
import { portalApi } from '@/services/api';
import { renderWithProviders } from '@/test/renderWithProviders';
import { useAuthStore } from '@/store/authStore';

const getNotifications = vi.mocked(portalApi.getNotifications);
const markAll = vi.mocked(portalApi.markAllNotificationsRead);
const getDashboard = vi.mocked(portalApi.getDashboard);

function LocationProbe() {
  const { search } = useLocation();
  return <output data-testid="location">{search}</output>;
}
const urlParams = () => new URLSearchParams(screen.getByTestId('location').textContent ?? '');

const notif = {
  id: 1, title: 'Saldo bajo', message: 'El saldo de Emma es bajo', notif_type: 'cafeteria',
  is_read: false, created_at: '2026-09-10T12:00:00Z', link: '',
};

describe('NotificationsPage (Data Ops Phase 9)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads type, unread and page from the URL', async () => {
    getNotifications.mockResolvedValue({ data: { count: 41, results: [notif] } } as never);
    renderWithProviders(<NotificationsPage />, { route: '/portal/notificaciones?tipo=cafeteria&sin_leer=1&page=2' });
    await waitFor(() => expect(getNotifications).toHaveBeenCalledWith({ page: 2, type: 'cafeteria', unread: '1' }));
  });

  it('«Marcar todo como leído» still calls the API and refreshes the list', async () => {
    getNotifications.mockResolvedValue({ data: { count: 1, results: [notif] } } as never);
    markAll.mockResolvedValue({ data: {} } as never);
    renderWithProviders(<NotificationsPage />, { route: '/portal/notificaciones' });
    await screen.findByText('Saldo bajo');
    await userEvent.click(screen.getByRole('button', { name: 'Marcar todo como leído' }));
    await waitFor(() => expect(markAll).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(2));
  });

  it('a filtered empty list offers "Ver todas", which clears the filters', async () => {
    getNotifications.mockResolvedValue({ data: { count: 0, results: [] } } as never);
    renderWithProviders(<><NotificationsPage /><LocationProbe /></>, { route: '/portal/notificaciones?sin_leer=1&page=2' });
    expect(await screen.findByText('Está al día')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ver todos los avisos' }));
    await waitFor(() => expect(urlParams().get('sin_leer')).toBeNull());
    expect(urlParams().get('page')).toBeNull();
  });

  it('«Marcar todo como leído» is hidden when nothing is unread (D11)', async () => {
    getNotifications.mockResolvedValue({ data: { count: 1, results: [{ ...notif, is_read: true }] } } as never);
    renderWithProviders(<NotificationsPage />, { route: '/portal/notificaciones' });
    await screen.findByText('Saldo bajo');
    expect(screen.queryByRole('button', { name: 'Marcar todo como leído' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Avisos' })).toBeInTheDocument();
  });

  it('an empty account shows the empty state alone: no filters, no «Marcar todo» (D11)', async () => {
    getNotifications.mockResolvedValue({ data: { count: 0, results: [] } } as never);
    renderWithProviders(<NotificationsPage />, { route: '/portal/notificaciones' });
    expect(await screen.findByText('Sin avisos')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Filtrar avisos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Marcar todo como leído' })).toBeNull();
  });

  it('lists the same «Saldo bajo» Inicio shows, per child, so it never says «Sin avisos» while Inicio warns (D11)', async () => {
    useAuthStore.setState({ user: { id: 1, role: 'parent' } as never, isAuthenticated: true });
    getNotifications.mockResolvedValue({ data: { count: 0, results: [] } } as never);
    getDashboard.mockResolvedValue({ data: { children: [], cafeteria_balances: [
      { student: 3, student_name: 'Ana López', balance: '12.00', low: true },
      { student: 4, student_name: 'Diego López', balance: '300.00', low: false },
    ] } } as never);
    renderWithProviders(<NotificationsPage />, { route: '/portal/notificaciones' });
    const now = await screen.findByRole('region', { name: 'Ahora' });
    expect(now).toHaveTextContent('Saldo bajo de Ana');
    expect(now).toHaveTextContent('Quedan $12.00.');
    expect(now).not.toHaveTextContent('Diego');
    expect(screen.getByText('Sin otros avisos')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ver la cafetería de Ana López' })).toHaveAttribute('href', '/portal/cafeteria?hijo=3');
    useAuthStore.setState({ user: null, isAuthenticated: false });
  });

  it('shows the shared error state with a retry', async () => {
    getNotifications.mockRejectedValue(new Error('down'));
    renderWithProviders(<NotificationsPage />, { route: '/portal/notificaciones' });
    expect(await screen.findByRole('button', { name: /Reintentar/i })).toBeInTheDocument();
  });
});
