import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '@/store/authStore';
import { useSessionReady } from '@/hooks/useSessionReady';
import { CreatePasswordScreen } from '@/components/portal/CreatePasswordScreen';
import type { ReactNode } from 'react';
import type { User } from '@/types';

interface Props {
  children: ReactNode;
  roles?: User['role'][];
}

export function ProtectedRoute({ children, roles }: Props) {
  const { isAuthenticated, user } = useAuthStore();
  const sessionReady = useSessionReady();
  const location = useLocation();

  if (!isAuthenticated || !user) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // A full page load: the access token is being restored from the session
  // cookie. Nothing of the console renders (so no data request leaves) until
  // it is done; the same spinner as a page chunk loading.
  if (!sessionReady) {
    return (
      <div role="status" aria-live="polite" className="min-h-[60vh] flex items-center justify-center">
        <div className="w-10 h-10 rounded-full border-4 border-brand-100 border-t-brand-600 animate-spin" />
        <span className="sr-only">Abriendo su sesión…</span>
      </div>
    );
  }

  // A temporary password from the school: «Cree su contraseña» before any
  // portal or console page. Once saved, this same route renders the page the
  // person was going to (the login's destination or a deep link).
  if (user.password_change_required) {
    return <CreatePasswordScreen />;
  }

  if (roles && !roles.includes(user.role)) {
    // Redirect to the user's home portal based on role
    const rolePaths: Record<User['role'], string> = {
      parent:  '/portal',
      student: '/portal', // student == family login → the shared family portal
      admin:   '/admin',
      staff:   '/staff',
    };
    return <Navigate to={rolePaths[user.role]} replace />;
  }

  return <>{children}</>;
}
