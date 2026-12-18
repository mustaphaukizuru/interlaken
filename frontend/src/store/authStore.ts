/**
 * authStore.ts — Global auth state (Zustand).
 *
 * SECURITY: the access token lives in memory ONLY (never localStorage) and is
 * short-lived. The refresh token is an httpOnly cookie the browser manages — it
 * is never visible to JS. Only `user` + `isAuthenticated` are persisted (for a
 * snappy reload); the access token is re-minted via a silent cookie refresh on
 * load (see services/api.ts `bootstrapSession`). See AUTH.md.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface User {
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  role: 'admin' | 'parent' | 'student' | 'staff';
  avatar: string;
  has_custom_avatar?: boolean;
  whatsapp: string;
  has_usable_password?: boolean;
  /**
   * Still on a temporary password an administrator handed out: «Cree su
   * contraseña» comes before any portal or console page (ProtectedRoute), and
   * the API refuses everything else with 403 `password_change_required`.
   */
  password_change_required?: boolean;
  last_login?: string | null;
  notif_prefs?: {
    email_enabled: boolean;
    in_app_enabled: boolean;
    push_enabled: boolean;
    cat_cafeteria?: boolean;
    cat_payment?: boolean;
    cat_info?: boolean;
  };
  /** Admin-console areas this account may use (every one for an admin; lib/areas.ts). */
  staff_areas?: string[];
  /** «Acceso total»: also sees «Estado del sistema» on Inicio. */
  is_superuser?: boolean;
  /** Job title of a staff account ("Secretaría", "Recepción"...). */
  staff_title?: string;
  /** The caller's own staff cafetería account (drives «Mi cafetería»), else null. */
  cafeteria_account?: import('@/types').CafeteriaAccount | null;
}

interface AuthState {
  user: User | null;
  accessToken: string | null;
  isAuthenticated: boolean;
  /**
   * «Salir» could not reach the server (no signal), so the session cookie may
   * still be valid there. Kept across reloads: the next page load closes it on
   * the server before anything may restore a session (services/api.ts
   * `finishPendingLogout`). Every sign-in clears it.
   */
  pendingLogout: boolean;

  /** Set after login: user + fresh in-memory access token. */
  setAuth: (user: User, access: string) => void;
  /** Update just the in-memory access token (silent refresh). */
  setAccess: (access: string) => void;
  setUser: (user: User) => void;
  logout: () => void;
  setPendingLogout: (pending: boolean) => void;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      user: null,
      accessToken: null,
      isAuthenticated: false,
      pendingLogout: false,

      setAuth: (user, access) =>
        set({ user, accessToken: access, isAuthenticated: true, pendingLogout: false }),

      setAccess: (access) => set({ accessToken: access, isAuthenticated: true }),

      setUser: (user) => set({ user }),

      logout: () => set({ user: null, accessToken: null, isAuthenticated: false }),

      setPendingLogout: (pendingLogout) => set({ pendingLogout }),
    }),
    {
      name: 'interlaken-auth',
      // Never persist the access token — memory only.
      partialize: (state) => ({
        user: state.user,
        isAuthenticated: state.isAuthenticated,
        pendingLogout: state.pendingLogout,
      }),
    }
  )
);
