/**
 * api.ts — Axios instance & all API calls for Interlaken.
 *
 * AUTH MODEL (see AUTH.md): the access token is held in memory (authStore), the
 * refresh token is an httpOnly cookie the browser sends automatically with
 * `withCredentials`. Refresh/logout are protected by a double-submit CSRF token
 * (a JS-readable cookie echoed in the `X-CSRF-Token` header). No token is ever
 * read from localStorage or a URL.
 */
import axios from 'axios';
import type { PaymentAttemptsReport } from '@/types/paymentAttempts';
import type { BulkRequest, BulkResult, ExportParams, ImportFormat, ListParams } from './dataOps';
import type { AuditLogEntry, CheckoutStart } from '@/types';
import type { CaseRow } from '@/hooks/queries/cases';

// Data Operations contracts (lists, exports, imports, bulk actions) live in
// ./dataOps. Only the TYPES are re-exported here: a runtime `export *` would
// make this module (loaded by every public route) depend on whichever chunk
// the bundler puts dataOps in, and it dragged ExportMenu + Dropdown + icons
// into the public entry (+15 kB gz). Import the helpers (`idsParam`,
// `exportFilename`, `validateImportFile`, …) from '@/services/dataOps'.
export type * from './dataOps';

/** «Correo para avisos»: a personal address confirmed by a signed link. */
export interface NotifyEmailState { email: string; verified: boolean; sent?: boolean }

/** What the emailed confirmation link confirms (public page, no sign-in). */
export type NotifyEmailLinkState = 'ready' | 'confirmed' | 'expired' | 'invalid' | 'superseded';
export interface NotifyEmailLink {
  state: NotifyEmailLinkState;
  /**
   * Who the avisos are about: «Carla R.» + «1° Secundaria · Grupo A» for a pupil,
   * «Personal del colegio» for a staff cafetería account. `kind` (since
   * 2026-11-24) says which; `is_student` stays for older answers.
   */
  account?: { name: string; detail: string; is_student: boolean; kind?: 'alumno' | 'personal' | 'cuenta' };
  /** Masked: «mu…@gmail.com». */
  email?: string;
  expires_at?: string | null;
  /** The address also has its own portal login (they stay separate). */
  separate_account?: boolean;
  detail?: string;
}

export interface StaffUser {
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  role: 'admin' | 'staff';
  is_active: boolean;
  is_superuser: boolean;
  last_login: string | null;
  date_joined: string;
  has_password: boolean;
  /** Job title and console areas of a staff account (empty for an admin: it has all). */
  staff_title?: string;
  staff_areas?: string[];
  /** Set when the account was archived: off the list, cannot sign in (Restaurar). */
  archived_at?: string | null;
  /** The login also holds a «Personal del colegio» cafetería account («Mi cafetería»). */
  has_cafeteria?: boolean;
}

/**
 * «Nuevo usuario» with an address that already belongs to a staff cafetería
 * login (409 `staff_cafeteria_login`, 2026-11-25): that same login can get the
 * console (`grantConsoleAccess`) instead of a second account.
 */
export interface StaffCafeteriaPerson {
  id: number;
  full_name: string;
  email: string;
  puesto_label: string;
}

export interface PasswordRequest {
  id: number;
  user: number | null;
  user_name: string;
  user_email: string;
  requested_email: string;
  requester_name: string;
  channel: string;
  note: string;
  status: 'open' | 'resolved' | 'rejected';
  created_by_name: string;
  created_at: string;
  resolved_by_name: string;
  resolved_at: string | null;
  delivered_via: string;
}

export interface PasswordRequestResolved extends PasswordRequest {
  temporary_password: string;
  templates: { whatsapp_text: string; email_subject: string; email_body: string };
  whatsapp_number: string;
}

export interface PaymentSummary {
  month_total: string;
  month_count: number;
  pending_count: number;
  last_success: import('@/types').Payment | null;
  per_child: { student_id: number; name: string; total: string; count: number }[];
}

export interface AdminPaymentsSummary {
  days: number;
  since: string;
  by_status: Record<string, { count: number; total: string }>;
  series: { date: string; total: string; count: number }[];
  /** FAILED split by cause (`PAYMENT_FAILURE` keys). */
  failed_by_reason?: Record<string, number>;
  stuck_pending: number;
}

/** One period of «Salud de pagos» (backend `payments/health.py` `summarize`). */
export interface PaymentsHealthWindow {
  attempts: number;
  approved: number;
  /** Ended with a real «no»: declined, 3-D Secure, set-up error, Banorte unavailable. */
  failed: number;
  /** The family never finished: cancelled, expired, replaced, or closed as not charged. */
  abandoned: number;
  /** Still pending: not a result yet. */
  open: number;
  approved_amount: string;
  /** Whole percent of the payments that got an answer; null when none did. */
  approval_rate: number | null;
  reasons: { reason: string; label: string; count: number; group: 'failed' | 'abandoned' }[];
  auto_retries: number;
  auto_retries_approved: number;
}

/** A daily job's last run (`probe_banorte`, `check_banorte`). */
export interface PaymentsHealthJob {
  state: 'never' | 'ok' | 'failed';
  at: string | null;
  /** Its last run is more than a day and a half old. */
  stale: boolean;
}

export interface PaymentsHealthIssue {
  key: string;
  level: 'warning' | 'problem';
  /** What is wrong. */
  text: string;
  /** What to do. */
  action: string;
}

/** `GET /payments/admin/health/`: are card payments healthy right now? */
export interface PaymentsHealth {
  generated_at: string;
  /** false before go-live: every payment is a simulation, no card is charged. */
  live: boolean;
  configured: boolean;
  windows: { day: PaymentsHealthWindow; week: PaymentsHealthWindow };
  last_approved_at: string | null;
  open_over_hour: { count: number; oldest_at: string | null };
  certificate: {
    state: 'missing' | 'unreadable' | 'expired' | 'expiring' | 'ok';
    days_left: number | null;
    expires_at: string | null;
  };
  probe: PaymentsHealthJob & { failed: { key: string; label: string; detail: string }[]; network_only: boolean };
  config_check: PaymentsHealthJob & { problems: string[] };
  verdict: { level: 'ok' | 'warning' | 'problem'; title: string; issues: PaymentsHealthIssue[] };
}

export interface DocumentsListing {
  registration: number;
  child_name: string;
  required: { code: string; label: string }[];
  documents: { id: number; doc_type: string; filename: string; file_size: number; uploaded_at: string; is_verified: boolean; status: 'pending' | 'approved' | 'rejected'; review_note: string; download_url: string }[];
}

export interface DeliveryReport {
  announcement: number;
  recipients: number;
  pending_dispatch: number;
  read: number;
  acknowledged?: number;
  requires_ack?: boolean;
  email: Record<string, number>;
  push: Record<string, number>;
  /** The emergency broadcast's WhatsApp blast (sent after the response); null without one. */
  whatsapp?: Record<string, number> | null;
  failed: { id: number; user: string; email: string; attempts: number; error: string }[];
}

/** What the emergency broadcast answers: the WhatsApp blast is only recorded, then sent in the background. */
export interface EmergencyBroadcastResult {
  announcement_id: number;
  notified: number;
  dispatched: number;
  whatsapp_queued: number;
  whatsapp_configured: boolean;
}

export interface GuardianWrite {
  first_name: string;
  last_name: string;
  email: string;
  whatsapp: string;
  phone: string;
  relationship: string;
}

export interface StudentWrite {
  first_name: string;
  last_name: string;
  email?: string;
  /** «Matrícula o código Loyverse», kept as typed (A6). */
  student_id: string;
  /** Pupils only; empty for staff (tipo `personal`). */
  grade: string;
  group?: string;
  tipo?: import('@/types').PersonTipo;
  puesto?: import('@/types').StaffPuesto | '';
  enrollment_date?: string | null;
  is_active?: boolean;
  status?: StudentStatus;
  birth_date?: string | null;
  curp?: string;
  emergency_name?: string;
  emergency_phone?: string;
  emergency_rel?: string;
  blood_type?: string;
  allergies?: string;
  medical_notes?: string;
  /** Set when medical fields were masked (P5-6): 'consent_required' | 'role'. */
  medical_masked?: 'consent_required' | 'role';
}

export type StudentStatus = 'active' | 'on_leave' | 'graduated' | 'withdrawn';

import { useAuthStore, type User as AuthUser } from '@/store/authStore';

// Relative by default so the SPA is same-origin with the API (prod: served by
// Django; dev: via the Vite proxy) — required for the auth cookies to be sent.
// VITE_API_BASE_URL may override with an absolute host for split deployments.
const API_BASE = import.meta.env.VITE_API_BASE_URL || '';
const BASE_URL = `${API_BASE}/api/v1`;
const CSRF_COOKIE = 'interlaken_csrf';

function getCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return match ? decodeURIComponent(match[1]) : null;
}

export const api = axios.create({
  baseURL: BASE_URL,
  withCredentials: true,
  headers: { 'Content-Type': 'application/json' },
});

// Attach the in-memory access token + the double-submit CSRF header.
api.interceptors.request.use((config) => {
  const token = useAuthStore.getState().accessToken;
  if (token) config.headers.Authorization = `Bearer ${token}`;
  const csrf = getCookie(CSRF_COOKIE);
  if (csrf) config.headers['X-CSRF-Token'] = csrf;
  // The instance default is JSON, and axios 1.x serialises a FormData body to
  // JSON when the Content-Type says so: every C4 import upload reached the
  // server as application/json and got a 415 (caught by the Alumnos E2E).
  // Multipart lets axios hand the FormData to the browser, which sets the
  // boundary itself.
  if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
    config.headers['Content-Type'] = 'multipart/form-data';
  }
  return config;
});

/** The status of a failed request's answer; undefined when there was no answer. */
function statusOf(error: unknown): number | undefined {
  return axios.isAxiosError(error) ? error.response?.status : undefined;
}

/**
 * The refresh's answer says the session is over (expired, revoked, signed out
 * in another tab): the only case that signs the person out. A 429, a server
 * error or no signal at all keep the session (live check 2026-12-02, A5).
 */
export function isSessionGone(error: unknown): boolean {
  const status = statusOf(error);
  return status === 401 || status === 403;
}

// A rate-limited refresh (429) is tried again, after the server's Retry-After
// (capped, so a page never waits long), a few times before giving up quietly.
export const REFRESH_RETRIES = 3;
const REFRESH_RETRY_CAP_MS = 10_000;

function retryAfterHeader(error: unknown): string | undefined {
  if (!axios.isAxiosError(error)) return undefined;
  const headers = error.response?.headers as
    | (Record<string, unknown> & { get?: (name: string) => unknown })
    | undefined;
  const value = typeof headers?.get === 'function'
    ? headers.get('retry-after')
    : headers?.['retry-after'] ?? headers?.['Retry-After'];
  return value == null ? undefined : String(value);
}

function refreshRetryDelay(error: unknown, attempt: number): number {
  const header = retryAfterHeader(error);
  const seconds = Number(header);
  const fromDate = header ? Date.parse(header) - Date.now() : NaN;
  const wanted = Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : Number.isFinite(fromDate) && fromDate > 0 ? fromDate : 1000 * 2 ** attempt;
  // A little jitter so the tabs and devices behind one school IP do not retry in step.
  return Math.min(wanted, REFRESH_RETRY_CAP_MS) + Math.floor(Math.random() * 250);
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Exchange the httpOnly refresh cookie for a new access token (no body token). */
async function refreshAccess(): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    // Read at the moment of each try: a refresh in another tab rotates it.
    const csrf = getCookie(CSRF_COOKIE);
    try {
      const { data } = await axios.post(
        `${BASE_URL}/accounts/token/refresh/`,
        {},
        { withCredentials: true, headers: csrf ? { 'X-CSRF-Token': csrf } : {} },
      );
      return data.access as string;
    } catch (err) {
      if (statusOf(err) !== 429 || attempt >= REFRESH_RETRIES) throw err;
      await pause(refreshRetryDelay(err, attempt));
    }
  }
}

// Coalesce concurrent refreshes so a burst of 401s — or a StrictMode/boot double
// mount — triggers a single network call. Critical with refresh-token rotation +
// blacklisting: two concurrent refreshes would rotate once and 401 the loser,
// spuriously logging the user out. Every caller MUST go through this, including
// bootstrapSession (a direct refreshAccess there was the source of that race).
let refreshing: Promise<string> | null = null;

function coalescedRefresh(): Promise<string> {
  if (!refreshing) {
    refreshing = refreshAccess().finally(() => { refreshing = null; });
  }
  return refreshing;
}

/** The server's refusal while a temporary password is in use (accounts/authentication.py). */
export const PASSWORD_CHANGE_REQUIRED = 'password_change_required';

export function isPasswordChangeRequired(error: unknown): boolean {
  const res = (error as { response?: { status?: number; data?: { code?: unknown } } } | undefined)?.response;
  return res?.status === 403 && res.data?.code === PASSWORD_CHANGE_REQUIRED;
}

// Silent refresh on 401.
api.interceptors.response.use(
  (res) => res,
  async (error) => {
    const original = error.config;
    const url: string = original?.url || '';
    // An administrator gave this account a temporary password (maybe while it
    // was signed in): flag it, and ProtectedRoute swaps the page for «Cree su
    // contraseña». The request stays pending instead of failing, so the page
    // that asked shows no error toast on its way out (CreatePasswordScreen
    // resets those queries once the password is saved).
    if (isPasswordChangeRequired(error)) {
      const { user, setUser } = useAuthStore.getState();
      if (user) {
        if (!user.password_change_required) setUser({ ...user, password_change_required: true });
        return new Promise(() => {});
      }
    }
    if (
      error.response?.status === 401 &&
      !original._retry &&
      !url.includes('/token/refresh') &&
      // A 401 from the login endpoint is a wrong password / TOTP challenge,
      // not an expired session: refreshing there would reload /login and wipe
      // the form (and make the TOTP step unreachable in a fresh browser).
      !url.includes('/accounts/token/') &&
      useAuthStore.getState().isAuthenticated
    ) {
      original._retry = true;
      try {
        const access = await coalescedRefresh();
        useAuthStore.getState().setAccess(access);
        original.headers.Authorization = `Bearer ${access}`;
        return api(original);
      } catch (refreshError) {
        // Only a refused refresh ends the session. Rate-limited past the retries
        // (429), a server error or no signal: this request fails as usual and the
        // person stays signed in; the next one tries the refresh again.
        if (isSessionGone(refreshError)) {
          useAuthStore.getState().logout();
          if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
            window.location.href = '/login';
          }
        }
      }
    }
    return Promise.reject(error);
  }
);

/**
 * Tell the server to close this browser's session: the refresh cookie is
 * blacklisted and both cookies cleared. Resolves true once the server has
 * answered for good (signed out, or nothing left to sign out), false when it
 * could not be reached (no signal, a server error) and it must be tried again.
 *
 * No Authorization header: the server identifies the session by its cookie,
 * and a Bearer that expired on an idle tab used to make it answer 401 before
 * revoking anything (live check 2026-12-02, A1). The CSRF cookie is read for
 * each try, never before an await: a refresh rotates it.
 */
async function closeServerSession(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const csrf = getCookie(CSRF_COOKIE);
    try {
      await axios.post(`${API_BASE}/auth/logout/`, {}, {
        withCredentials: true,
        timeout: 10_000,
        headers: csrf ? { 'X-CSRF-Token': csrf } : {},
      });
      return true;
    } catch (err) {
      const status = statusOf(err);
      // The CSRF cookie changed between reading and sending (another tab
      // refreshed): once more with the current one.
      if (status === 403 && attempt === 0) continue;
      return status !== undefined && status < 500 && status !== 429;
    }
  }
  return true;
}

// One close at a time, shared by the page load and the Google button.
let closingPending: Promise<void> | null = null;

/**
 * A «Salir» that never reached the server (pendingLogout): close that session
 * there now, before anything may restore it from the cookie. Otherwise
 * /login?login=ok or a reload would bring the account back on a shared PC.
 */
export function finishPendingLogout(): Promise<void> {
  if (!useAuthStore.getState().pendingLogout) return Promise.resolve();
  if (!closingPending) {
    closingPending = closeServerSession()
      .then((done) => { if (done) useAuthStore.getState().setPendingLogout(false); })
      .finally(() => { closingPending = null; });
  }
  return closingPending;
}

/** Restore a session on page load from the httpOnly refresh cookie. */
export async function bootstrapSession(): Promise<boolean> {
  await finishPendingLogout();
  // Still unconfirmed (no signal): never revive the session that was closed.
  if (useAuthStore.getState().pendingLogout) return false;
  try {
    useAuthStore.getState().setAccess(await coalescedRefresh());
  } catch (err) {
    // A definite answer (expired, revoked) logs out. No answer at all (no
    // signal) keeps the saved session, so the card and the other pages the
    // phone keeps open work offline; so does a 429 past the retries or a
    // server error (A5). The first request back gets a 401 and refreshes.
    if (isSessionGone(err)) useAuthStore.getState().logout();
    return false;
  }
  // The persisted user can be stale (an admin changed this account's role or
  // console areas): refresh it, best-effort. The API enforces access anyway.
  try {
    const { data } = await api.get('/accounts/me/');
    // Not if «Salir» was pressed meanwhile: the user would come back signed out.
    const { isAuthenticated, setUser } = useAuthStore.getState();
    if (isAuthenticated && data && typeof data === 'object' && 'role' in data) setUser(data);
  } catch {
    /* keep the persisted user; the next request re-checks */
  }
  return true;
}

let restoring: Promise<boolean> | null = null;
let restoreSettled = false;

/**
 * The page-load restore of a remembered sign-in, once per load (live check
 * 2026-12-02, A4). App starts it at once; ProtectedRoute (useSessionReady)
 * holds the console until it settles, so the first data requests carry the
 * access token instead of each getting a 401, waiting for the refresh and
 * trying again.
 */
export function restoreSession(): Promise<boolean> {
  if (!restoring) {
    restoring = bootstrapSession()
      .catch(() => false)
      .finally(() => { restoreSettled = true; });
  }
  return restoring;
}

/** True once the page-load restore has finished, whatever its outcome. */
export const sessionRestoreSettled = (): boolean => restoreSettled;

// ── AUTH ──────────────────────────────────────────────────
export interface SessionsInfo { active_sessions: number; totp_enabled: boolean; history: { at: string; method: string; success: boolean; reason: string; ip: string | null; device: string }[] }
const csrfHeader = () => { const c = getCookie(CSRF_COOKIE); return c ? { 'X-CSRF-Token': c } : {}; };

export const authApi = {
  googleLogin: async () => {
    // Close a «Salir» the server never heard first; then the flag goes, so the
    // new Google session restores on its way back (/login?login=ok).
    await finishPendingLogout();
    useAuthStore.getState().setPendingLogout(false);
    window.location.href = `${API_BASE}/auth/google/`;
  },
  me: () => api.get('/accounts/me/'),
  /**
   * Replace one's own password, proving the current one (a temporary one first:
   * «Cree su contraseña»). Other sessions close; this one stays. 400 answers
   * carry `current_password` / `new_password` messages (Django's rules).
   */
  changePassword: (currentPassword: string, newPassword: string) =>
    api.post<{ detail: string; sessions_revoked: number; user: AuthUser }>(
      '/accounts/me/password/', { current_password: currentPassword, new_password: newPassword }),
  /** Security (BACKLOG P4-7). */
  sessions: () => api.get<SessionsInfo>('/accounts/me/sessions/'),
  closeOtherSessions: () => api.post<{ closed: number }>('/accounts/me/sessions/close-others/', {}, { headers: csrfHeader() }),
  totpSetup: () => api.post<{ secret: string; otpauth_url: string }>('/accounts/me/totp/setup/', {}),
  totpEnable: (code: string) => api.post('/accounts/me/totp/enable/', { code }),
  totpDisable: (code: string) => api.post('/accounts/me/totp/disable/', { code }),
  /** Profile photo (BACKLOG P1-F2). */
  uploadAvatar: (blob: Blob) => { const fd = new FormData(); fd.append('file', blob, 'avatar.webp'); return api.post('/accounts/me/avatar/', fd, { headers: { 'Content-Type': 'multipart/form-data' } }); },
  deleteAvatar: () => api.delete('/accounts/me/avatar/'),
  getNotifyEmail: () => api.get<NotifyEmailState>('/accounts/me/notify-email/'),
  setNotifyEmail: (email: string) => api.put<NotifyEmailState>('/accounts/me/notify-email/', { email }),
  deleteNotifyEmail: () => api.delete<NotifyEmailState>('/accounts/me/notify-email/'),
  updateMe: (data: { first_name?: string; last_name?: string; whatsapp?: string; avatar?: string }) =>
    api.patch('/accounts/me/', data),
  updateNotifPrefs: (data: Partial<{ email_enabled: boolean; in_app_enabled: boolean; push_enabled: boolean; cat_cafeteria: boolean; cat_payment: boolean; cat_info: boolean }>) =>
    api.patch('/accounts/notification-preferences/', data),
  logout: async () => {
    // A refresh in flight would rotate the cookies under this call: let it land.
    if (refreshing) await refreshing.catch(() => undefined);
    // No refresh first and no Bearer (closeServerSession): the old code sent
    // the expired token (401), refreshed, then resent the CSRF value read
    // before the refresh had rotated it (403), so the session stayed alive.
    const closed = await closeServerSession();
    const store = useAuthStore.getState();
    store.logout();
    // Not confirmed (no signal): closed on the next page load instead.
    store.setPendingLogout(!closed);
    // Runtime caches keyed by URL only: a later login on the same device must
    // never be served this account's JSON while offline/slow.
    if (typeof caches !== 'undefined') {
      try { await Promise.all(['api', 'offline-essentials'].map((c) => caches.delete(c))); } catch { /* ignore */ }
    }
    window.location.href = '/';
  },
};

// ── ADMISSIONS ────────────────────────────────────────────
// The one-time invite token (returned by createRegistration) is exchanged via
// exchangeAccess() for a session token, which is passed on subsequent steps as
// the X-Session-Token header — never a URL. See AUTH.md / IK-SEC A2.
const sessionHeaders = (token?: string) =>
  token ? { headers: { 'X-Session-Token': token } } : {};

export interface PipelineCard { id: number; child_name: string; level: string; grade_applying: string; parent_name: string; parent_email: string; parent_phone: string; status: string; submitted_at: string | null; updated_at: string; docs_verified: number; docs_required: number; missing: string[]; student: number | null }
export interface ConvertResult {
  student: number; student_id?: string; already: boolean;
  credentials: { email: string; password: string | null; name: string }[];
  /** Applicant emails that belong to a non-family account (staff, admin, student): NOT linked as guardian. */
  unlinked?: { email: string; name: string; reason: string }[];
}

export const admissionsApi = {
  /** Admissions pipeline (BACKLOG P4-1). */
  pipeline: () => api.get<{ columns: { status: string; label: string; cards: PipelineCard[] }[]; templates: { missing_docs: string }; bounded?: boolean; complete_window_days?: number | null }>('/admissions/admin/pipeline/'),
  convert: (id: number, data: { student_id?: string; grade?: string; group?: string }) => api.post<ConvertResult>(`/admissions/admin/register/${id}/convert/`, data),
  getTemplates: () => api.get<{ missing_docs: string; default_missing_docs: string; placeholders: string[] }>('/admissions/admin/templates/'),
  updateTemplates: (data: { missing_docs: string }) => api.patch<{ missing_docs: string }>('/admissions/admin/templates/', data),
  preRegister: (data: unknown) =>
    api.post('/admissions/pre-register/', data),

  createRegistration: (data: unknown) =>
    api.post('/admissions/register/', data),

  /** Exchange the one-time invite token for a working session token. */
  exchangeAccess: (id: number, token: string) =>
    api.post(`/admissions/register/${id}/access/`, { token }),


  updateRegistration: (id: number, data: unknown, sessionToken?: string) =>
    api.patch(`/admissions/register/${id}/`, data, sessionHeaders(sessionToken)),

  submitRegistration: (id: number, sessionToken?: string, acceptPrivacy = true) =>
    api.post(`/admissions/register/${id}/submit/`, { accept_privacy: acceptPrivacy }, sessionHeaders(sessionToken)),

  /** Applicant's documents with review status (BACKLOG P1-G4). */
  listDocuments: (registrationId: number, sessionToken?: string) =>
    api.get(`/admissions/register/${registrationId}/documents/list/`, sessionHeaders(sessionToken)),

  uploadDocument: (registrationId: number, file: File, docType: string, sessionToken?: string) => {
    const form = new FormData();
    form.append('file', file);
    form.append('doc_type', docType);
    return api.post(`/admissions/register/${registrationId}/documents/`, form, {
      headers: {
        'Content-Type': 'multipart/form-data',
        ...(sessionToken ? { 'X-Session-Token': sessionToken } : {}),
      },
    });
  },

  /** Parent portal — registrations linked to the logged-in user's email. */
  getMyRegistrations: () =>
    api.get('/admissions/my-registrations/'),

  getOpenSchoolEvents: () =>
    api.get('/admissions/open-school/'),

};

// ── ADMISSIONS (admin console) ────────────────────────────
// Staff (JWT) actions for the Admisiones console: issue enrollment invites and
// review registrations + documents. Staff bypass the session-token gate.
export const admissionsAdminApi = {
  /** #2 — issue a pre-filled enrollment invite for a pre-registration. */
  invitePreRegistration: (preId: number) =>
    api.post(`/admissions/pre-register/${preId}/invite/`),

  /** #1 — paginated registrations list (legacy; the console uses hooks/queries/admissions). */
  listRegistrations: (page = 1) =>
    api.get('/admissions/register/', { params: { page } }),

  /** Full registration (medical gated on consent) — no session token as admin. */
  getRegistration: (id: number) =>
    api.get(`/admissions/register/${id}/`),

  /** Move a registration through review (approved / rejected / …) + notes. */
  updateRegistrationStatus: (id: number, data: { status: string; admin_notes?: string; note?: string; notify?: boolean }) =>
    api.patch(`/admissions/register/${id}/status/`, data),

  /** Mark an uploaded document verified (or clear it). */
  verifyDocument: (docId: number, isVerified: boolean) =>
    api.patch(`/admissions/documents/${docId}/verify/`, { is_verified: isVerified }),
  /** Approve / reject with a note (P1-G4). */
  reviewDocument: (docId: number, status: 'approved' | 'rejected' | 'pending', note = '') =>
    api.patch(`/admissions/documents/${docId}/verify/`, { status, review_note: note }),

  /** Download an uploaded document as a blob (prod serves no /media/, so this
   *  authenticated endpoint carries the JWT and streams the file). */
  downloadDocument: (docId: number) =>
    api.get(`/admissions/documents/${docId}/download/`, { responseType: 'blob' }),
};

// ── CAFETERIA ─────────────────────────────────────────────
export interface BulkTopUpPreview { count: number; total: string; students: { id: number; name: string; grade: string; group: string }[] }
/** One apply call of a bulk top-up; `remaining` > 0 means post the same body (same `batch_id`) again. */
export interface BulkTopUpResult { credited: number; skipped: number; remaining: number; total: string; batch_id: string; failed: { id: number; error: string }[] }

/** One row of the roster-sync preview: what a commit changes on one student. */
export interface RosterChange {
  matricula: string;
  name: string;
  field: 'nombre' | 'grado' | 'grupo' | 'codigo' | 'vinculo';
  before: string;
  after: string;
  action: 'crear' | 'actualizar';
}

/** POST /cafeteria/admin/sync-roster/ (and the import modal's `import` half). */
export interface RosterSyncReport {
  commit: boolean;
  detail: string;
  synced_at: string | null;
  stale_links: number;
  summary: {
    linked: number; conflicts: number; created: number; updated: number; unchanged: number;
    renamed: number; skipped: number; errors: number; replayed: number; absorbed: number;
    stale_links: number; unmatched_students: number; possible_leavers: number;
    unlinked_customers: number | null;
  };
  import: { created: number; updated: number; unchanged: number; renamed: number; changes: RosterChange[] };
  link: { linked: number; already_linked: number; possible_leavers: unknown[] };
}

export interface SyncHealth {
  loyverse_ok: boolean;
  loyverse_error: string;
  /** Newest receipt the poll has read; stale/null = nothing is polling. */
  last_purchases_cursor: string | null;
  last_full_fetch_at: string | null;
  active_students: number;
  linked_students: number;
  last_transaction_at: string | null;
  transactions_last_7d: number;
  purchases_last_7d: number;
  /** When the purchase poll last RAN (the cursor stands still over a weekend; this does not). */
  last_poll_at: string | null;
  /** When the daily roster sync (link → import → replay) last completed a written run. */
  last_roster_sync_at: string | null;
  /** Stamped on every authenticated Loyverse webhook delivery. */
  last_webhook_at: string | null;
  last_webhook_type: string;
  /** Reported in by deploy/backup-db.sh; null until the first run after this ships. */
  backup: {
    at: string; ok: boolean; path: string; size: number; target: string;
    /** Encrypted off-site copy (`offsite_backup`): where and when the last good one went. */
    offsite: string | null; offsite_at: string | null;
    /** Why the last off-site attempt failed; null after a good one. */
    offsite_error?: string | null; offsite_error_at?: string | null;
  } | null;
  /** False = «sin copia externa» (no BACKUP_S3_* bucket and no BACKUP_REMOTE). Older servers omit it. */
  backup_offsite_configured?: boolean;
  /** Monthly restore drill (deploy/restore-db.sh); null until the first one reports. */
  restore_drill?: { at: string; ok: boolean; dump: string; detail: string } | null;
  /** Roster-wide picture from the last full POS-mirror pass (cron / Sincronizar todos). */
  wallet_audit: WalletAudit | null;
  /** Active students whose Loyverse customer no longer exists (leavers to withdraw). */
  stale_links: number;
  /** Wallet receipts parked because their customer is linked to no student. */
  unmatched_receipts: number;
  /** The caller is a superuser: «Detalles técnicos» (server paths, settings, raw errors) may show. */
  show_technical?: boolean;
}

export type LoyverseCustomerKind = 'student' | 'staff' | 'test' | 'other';

export interface LoyverseCustomer {
  loyverse_id: string;
  kind: LoyverseCustomerKind;
  kind_display: string;
  customer_code: string;
  name: string;
  email: string;
  phone_number: string;
  address_code: string;
  note: string;
  first_visit: string | null;
  last_visit: string | null;
  total_visits: number;
  /** Loyverse's figure: cash/card paid at the register only (wallet purchases are points). */
  total_spent: string;
  total_points: string;
  loyverse_created_at: string | null;
  loyverse_updated_at: string | null;
  synced_at: string;
  /** Set when a full sync no longer found this card in Loyverse. */
  missing_since: string | null;
  student: { id: number; name: string; grade: string; group: string; student_id: string } | null;
  /** Parked wallet receipts for a card with no student. */
  receipts: number;
  /** The pupil's «Consumo registrado» from the ledger (sort key `spent`); null for a card with no student. */
  consumption: string | null;
}

export interface LoyverseCustomerPage {
  count: number;
  summary: Record<LoyverseCustomerKind | 'missing', number>;
  results: LoyverseCustomer[];
}

export interface LoyverseCustomerReceipts {
  customer: LoyverseCustomer;
  results: {
    receipt_number: string;
    receipt_date: string | null;
    points: string;
    items: string;
    receipt_type: string;
    resolved: boolean;
  }[];
}

export interface WalletAudit {
  at: string;
  profiles_total?: number;
  profiles_staff?: number;
  profiles_test?: number;
  profiles_other?: number;
  profiles_missing?: number;
  compared: number;
  in_sync: number;
  credited: number;
  /** Students whose local balance sits ABOVE Loyverse (a purchase we have not seen). */
  drifting: number;
  /** Signed sum of those gaps, as a decimal string (negative = local above). */
  drift_total: string;
  /** Deltas held back because that wallet moved seconds ago. */
  deferred: number;
  unseeded: number;
  stale_links: number;
  unlinked_customers: number;
  /** Unlinked customers that look like pupils (ci<digits>@ email). */
  unlinked_students: number;
  unmatched_receipts: number;
  unmatched_points: string;
}

// «Mi cafetería» (2026-11-18): `mine` asks for the caller's OWN cafetería
// account only, whatever its role (a console user who also eats there).
const MINE = { mine: 1 } as const;

export const cafeteriaApi = {
  getMyBalance: (mine?: boolean) =>
    mine ? api.get('/cafeteria/balance/', { params: MINE }) : api.get('/cafeteria/balance/'),

  getTransactions: (params?: {
    page?: number;
    student?: number;
    type?: 'purchase' | 'topup' | 'refund';
    from?: string;
    to?: string;
    /** `date` | `amount` | `type` | `balance`, `-` prefix = descending. */
    ordering?: string;
    mine?: 1;
  }) =>
    api.get('/cafeteria/transactions/', { params }),

  // Daily spending (purchases) time-series — optionally scoped to one child.
  getSpendingTrend: (days = 30, student?: number) =>
    api.get('/cafeteria/spending-trend/', {
      params: { days, ...(student ? { student } : {}) },
    }),

  // Spend grouped by coarse category (Bebidas / Comida / Snacks / Otros).
  getSpendingCategories: (days = 30, student?: number, mine?: boolean) =>
    api.get<{
      days: number;
      total: number;
      categories: { category: string; total: number; count: number; pct: number }[];
    }>('/cafeteria/spending-categories/', {
      params: { days, ...(student ? { student } : {}), ...(mine ? MINE : {}) },
    }),

  // Digital student card(s): identity + code (QR/barcode) + balance + Loyverse stats.
  /** Admin: one student's card (staff credencial view). */
  getStudentCard: (studentId: number) =>
    api.get<import('@/types').CafeteriaCard[]>('/cafeteria/cards/', { params: { student: studentId } }),
  getCards: (mine?: boolean) => mine
    ? api.get<import('@/types').CafeteriaCard[]>('/cafeteria/cards/', { params: MINE })
    : api.get<import('@/types').CafeteriaCard[]>('/cafeteria/cards/'),
  /** «Subir foto» on a child's credential (only while the school allows it). */
  uploadCardPhoto: (studentId: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.post<{ photo: string }>(`/cafeteria/cards/${studentId}/photo/`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  removeCardPhoto: (studentId: number) => api.delete<{ photo: string }>(`/cafeteria/cards/${studentId}/photo/`),

  // Read-only recent purchases pulled live from Loyverse (does not touch the ledger).
  getLoyverseHistory: (student?: number, limit = 20, mine?: boolean) =>
    api.get<{
      linked: boolean;
      error?: string;
      receipts: import('@/types').LoyverseHistoryReceipt[];
    }>('/cafeteria/loyverse-history/', {
      params: { limit, ...(student ? { student } : {}), ...(mine ? MINE : {}) },
    }),

  // Family sets the saldo-bajo warning level for one of their children.
  updateLowBalanceThreshold: (studentId: number, threshold: number) =>
    api.patch(`/cafeteria/balance/${studentId}/threshold/`, { threshold }),

  // Family sets daily/weekly spend caps (0 disables). Either field may be sent alone.
  updateSpendLimits: (
    studentId: number,
    limits: { daily_spend_limit?: number; weekly_spend_limit?: number },
  ) =>
    api.patch(`/cafeteria/balance/${studentId}/budget/`, limits),

  /**
   * Online answers carry `checkout` (Banorte lightbox, or the dev mock redirect).
   * `idempotencyKey`: one per «Ir a pagar» submission, sent as the
   * `Idempotency-Key` header, so the same submission sent twice creates one
   * Payment (a 409 carrying `payment_id` means that one is still running).
   */
  requestTopUp: (studentId: number, amount: number, method: string,
    extra: TopUpExtra = {},
    opts: { idempotencyKey?: string } = {}) =>
    api.post<{ id: number; payment_id?: number; checkout?: CheckoutStart; redirect_url?: string }>(
      '/cafeteria/topup/', { student: studentId, amount, method, ...extra }, idempotencyHeaders(opts)),

  /** «Recargar a varios hijos en un solo pago» (D3): one card payment, one top-up per child. */
  requestTopUpMulti: (children: { student: number; amount: number }[],
    extra: TopUpExtra = {},
    opts: { idempotencyKey?: string } = {}) =>
    api.post<{ payment_id: number; amount: string; checkout?: CheckoutStart; redirect_url?: string;
      children: { topup_id: number; student: number; amount: string }[] }>(
      '/cafeteria/topup/multi/', { children, ...extra }, idempotencyHeaders(opts)),

  /** On-demand Loyverse purchase poll (parents/staff). Rate-limited server-side. */
  refreshFromLoyverse: () =>
    api.post<{
      detail: string;
      receipts: number;
      created: number;
      notified: number;
      students: number;
    }>('/cafeteria/refresh/'),

  /** Family history file (CSV/Excel): same student/type/from/to/ordering as `getTransactions`. */
  exportMyTransactions: (params: { fmt: 'csv' | 'xlsx'; student?: number; type?: string; from?: string; to?: string; ordering?: string; mine?: 1 }) =>
    api.get<Blob>('/cafeteria/export/', { params, responseType: 'blob' }),
  /** Monthly statement PDF (BACKLOG P4-3). */
  statementPdf: (student: number, month: string, mine?: boolean) =>
    api.get('/cafeteria/statement/', { params: { student, month, ...(mine ? MINE : {}) }, responseType: 'blob' }),
  /** Admin bulk top-up by grado/grupo (BACKLOG P4-3). */
  bulkTopUp: (data: { amount: number; reason: string; grade?: string; group?: string; preview?: boolean; batch_id?: string }) => api.post('/cafeteria/admin/bulk-topup/', data),

  // Admin (the lists live in services/cafeteriaAdmin.ts, admin-only chunk)


  syncBalance: (studentId: number) =>
    api.post<{
      balance: string;
      /** false = the balance was already locally owned, so nothing was re-seeded. */
      seeded: boolean;
      loyverse_balance: string | null;
      drift: string | null;
      in_sync: boolean | null;
      purchases_created?: number;
      receipts?: number;
      unmatched?: number;
      skipped?: number;
    }>(`/cafeteria/admin/sync/${studentId}/`),

  /** "Is the cafeteria sync working?" — see components/admin/SyncHealthPanel. */
  syncHealth: () => api.get<SyncHealth>('/cafeteria/admin/sync-health/'),

  /** "Sincronizar roster ahora": the 06:07 cron's link → import → replay, on demand. */
  syncRoster: (dryRun = false) =>
    api.post<RosterSyncReport>('/cafeteria/admin/sync-roster/', { dry_run: dryRun }),

  /** Bring one student's local balance to Loyverse's points (audited adjustment). */
  reconcileFix: (studentId: number) =>
    api.post<{ detail: string; adjusted: boolean; delta?: string; balance: string }>(
      `/cafeteria/admin/reconcile/${studentId}/fix/`),

  syncAll: () =>
    api.post<{
      detail: string;
      balances_ok?: number;
      balances_failed?: number;
      receipts?: number;
      purchases_created?: number;
      notified?: number;
      /** Receipts whose customer is not a linked student. */
      unmatched?: number;
      /** Receipts that moved no wallet money (cash/card sales). */
      skipped?: number;
      /** Cash recargas loaded on the POS tablet and now credited locally. */
      pos_topups_credited?: number;
      pos_topups_total?: string;
      pos_topups_deferred?: number;
    }>('/cafeteria/admin/sync-all/'),

  // Admin console (Phase D)
  markTopUpPosLoaded: (topupId: number) =>
    api.post(`/cafeteria/admin/topup/${topupId}/pos-loaded/`),

  markTopUpPosUnloaded: (topupId: number) =>
    api.post(`/cafeteria/admin/topup/${topupId}/pos-unloaded/`),

  /** `ledger: 0` omits the capped lists; the console pages them via admin/transactions + admin/adjustments. */
  getStudentDetail: (studentId: number, params?: { ledger?: 0 | 1 }) =>
    api.get(`/cafeteria/admin/student/${studentId}/`, { params }),

  /** `requestId`: one per dialog opening; the same request sent twice is applied once (409 `already_applied`). */
  adjustBalance: (studentId: number, amount: number, reason: string, requestId?: string) =>
    api.post(`/cafeteria/admin/adjust/${studentId}/`, { amount, reason, ...(requestId ? { request_id: requestId } : {}) }),

  /** `bankRefundConfirmed`: staff already refunded the card charge in MultiCobros
   *  (required by the server for a real Banorte top-up). */
  refundTransaction: (txId: number, reason?: string, bankRefundConfirmed?: boolean) =>
    api.post(`/cafeteria/admin/refund/${txId}/`, {
      reason, ...(bankRefundConfirmed ? { bank_refund_confirmed: true } : {}),
    }),

  /** Wallet receipts of a card that has no student (staff meals). */
  getLoyverseCustomerReceipts: (loyverseId: string) =>
    api.get<LoyverseCustomerReceipts>(`/cafeteria/admin/customers/${encodeURIComponent(loyverseId)}/receipts/`),

  exportStudent: (studentId: number, fmt: 'csv' | 'pdf') =>
    api.get(`/cafeteria/admin/export/student/${studentId}/`, {
      params: { fmt }, responseType: 'blob',
    }),

};

/** Trigger a browser download for an axios blob response. */
export function downloadBlob(data: Blob, filename: string) {
  const url = window.URL.createObjectURL(data);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

/**
 * Body fields of a card top-up besides the children: the cardholder, and for
 * «Reintento seguro» the payment it retries (`retry_of`) and whether the
 * portal started it by itself (`auto`), checked by the server (payments/retry.py).
 */
export interface TopUpExtra {
  billing?: Record<string, string>;
  remember_billing?: boolean;
  retry_of?: number;
  auto?: boolean;
}

/**
 * A card-payment submission: its `Idempotency-Key` header, and a time limit,
 * so a stalled connection frees «Ir a pagar» instead of spinning for minutes
 * (the next tap resends the same key, see CafeteriaPage).
 */
function idempotencyHeaders(opts: { idempotencyKey?: string }) {
  return {
    timeout: 30_000,
    ...(opts.idempotencyKey ? { headers: { 'Idempotency-Key': opts.idempotencyKey } } : {}),
  };
}

// ── PAYMENTS ─────────────────────────────────────────────
// Bare POST /payments/initiate/ is fail-closed (no unlinked charge path).
// Real money starts from the cafeteria top-up.
export const paymentsApi = {
  getPaymentStatus: (paymentId: number) =>
    api.get(`/payments/${paymentId}/`),

  /** Whether the caller may pay by card now, and in which stage: Banorte test
   *  mode (no charge), certification (real charge, test accounts only) or open. */
  /** Saved cardholder data (Banorte requires it on every card payment) and the state codes. */
  getBillingProfile: () =>
    api.get<{ data: Partial<Record<string, string>>; states: { code: string; name: string }[] }>('/payments/billing-profile/'),
  getAvailability: () =>
    api.get<{
      online: boolean; test_mode: boolean; certification?: boolean; min_amount?: string; max_amount?: string;
      /** The largest total of one card payment for several children. */
      group_max_amount?: string;
      topup_policy?: import('@/types').TopUpPolicy;
    }>('/payments/availability/'),

  /**
   * Forward a Banorte lightbox callback; the server decrypts and decides. Goes
   * through `api`, so an expired access token is refreshed and the call sent
   * again. Idempotent server-side: a replay answers `detail: already_processed`.
   * Callers go through lib/banorteOutbox (stored first, retried with backoff).
   */
  reportBanorteResult: (paymentId: number, event: 'success' | 'error' | 'cancel' | 'closed', response: unknown,
    config: { timeout?: number } = {}) =>
    api.post<{ payment_id: number; status: string; failure_reason?: string; retry_hint?: string; detail: string }>(
      '/payments/banorte/result/', { payment_id: paymentId, event, response }, config),

  /** Staff confirm the approved operation appears in MultiCobros (before the POS load):
   *  the referencia and amount they read there must match the payment. */
  verifyBanorte: (paymentId: number, body: { referencia: string; amount: string }) =>
    api.post<import('@/types').BanorteVerifyResult>(`/payments/admin/${paymentId}/banorte-verify/`, body),

  /** "Conciliar con MultiCobros" for a pending or soft-failed Banorte payment. */
  reconcileBanorte: (paymentId: number, body:
    | { outcome: 'approved'; referencia: string; codigo_aut: string; amount: string; note?: string }
    | { outcome: 'not_found'; note: string }) =>
    api.post<{ detail: 'settled' | 'closed' | 'already_processed'; payment: import('@/types').Payment }>(
      `/payments/admin/${paymentId}/banorte-reconcile/`, body),

  getMyPayments: (params?: { page?: number; status?: string; student?: string; from?: string; to?: string; ordering?: string }) =>
    api.get('/payments/history/', { params }),
  /** Family history file (CSV/Excel): same filters and ordering as `getMyPayments`. */
  exportMyPayments: (params: { fmt: 'csv' | 'xlsx'; status?: string; student?: string; from?: string; to?: string; ordering?: string }) =>
    api.get<Blob>('/payments/history/export/', { params, responseType: 'blob' }),
  getSummary: () => api.get<PaymentSummary>('/payments/summary/'),
  getReceipt: (paymentId: number) => api.get(`/payments/${paymentId}/receipt/`, { responseType: 'blob' }),
  /** Admin ledger (BACKLOG P1-D9). */
  adminList: (params?: { page?: number; q?: string; status?: string; gateway?: string; type?: string; student?: string; from?: string; to?: string; ordering?: string }) =>
    api.get('/payments/admin/', { params }),
  adminSummary: (days = 30) => api.get<AdminPaymentsSummary>('/payments/admin/summary/', { params: { days } }),
  /** «Salud de pagos»: read-only counts, checks and one verdict. */
  adminHealth: () => api.get<PaymentsHealth>('/payments/admin/health/'),
  /** How card attempts ended in the last `days` days (the charts of the Pagos page). */
  adminAttempts: (days = 45) => api.get<PaymentAttemptsReport>('/payments/admin/attempts/', { params: { days } }),
  /**
   * Admin export of the current ledger view (Data Ops C3): honours `q`,
   * `status`, `gateway`, `student`, `from`, `to`, `ordering`, `fmt` and `ids`.
   * Replaces the family endpoint `/payments/history/export/` the console used
   * to call by mistake.
   */
  adminExport: (params: ExportParams) =>
    api.get<Blob>('/payments/admin/export/', { params, responseType: 'blob' }),
};

// Cafetería top-ups are the only money path; there is no tuition/finance API.

// ── CORE (audit trail) ────────────────────────────────────
export interface ContactMessage {
  id: number;
  name: string;
  email: string;
  subject: string;
  message: string;
  is_handled: boolean;
  created_at: string;
  /** Facturación requests: when the family got «Sus datos de facturación quedaron
   *  registrados» (sent once, on «Atendido»; owner 2026-11-26). */
  ack_sent_at?: string | null;
  /** Only in the «Atendido» answer of a facturación request: whether that email went out. */
  confirmation?: { sent: boolean; to: string; reason: '' | 'already_sent' | 'no_data' | 'failed' };
}

export type StatusLevel = 'ok' | 'warning' | 'problem';
/** apps/core/system_status.py: plain words, no personal data. */
export interface SystemStatus {
  level: StatusLevel;
  title: string;
  checked_at: string;
  items: { key: string; label: string; level: StatusLevel; text: string; at: string | null }[];
  errors: {
    days: number;
    server: number;
    browser: number;
    recent: { summary: string; where: string; source: 'server' | 'browser'; count: number; last_at: string }[];
  };
}

export const coreApi = {
  /** Audit export (Data Ops C3): same filters and ordering as the list, plus `fmt` and `ids`. */
  exportAuditLog: (params: ExportParams) =>
    api.get<Blob>('/core/admin/audit/export/', { params, responseType: 'blob' }),
  /** Website inbox (BACKLOG P1-G7) on the list contract: q, handled, from/to, ordering. */
  getContactMessages: (params?: { page?: number; q?: string; handled?: string; from?: string; to?: string; ordering?: string }) =>
    api.get('/core/admin/contact-messages/', { params }),
  setContactHandled: (id: number, is_handled: boolean) =>
    api.patch<ContactMessage>(`/core/admin/contact-messages/${id}/`, { is_handled }),
  /** Inbox export (C3): same filters and ordering as the list, plus `fmt` and `ids`. */
  exportContactMessages: (params: ExportParams) =>
    api.get<Blob>('/core/admin/contact-messages/export/', { params, responseType: 'blob' }),
  /** Inbox bulk actions (C5): `mark_handled`, `reopen`. */
  bulkContactMessages: (body: BulkRequest) =>
    api.post<BulkResult>('/core/admin/contact-messages/bulk/', body),
  /** Live sidebar counters (BACKLOG P1-E3). */
  getBadges: () => api.get<Record<string, number>>('/core/badges/'),
  /** «Estado del sistema» (accounts with «Acceso total»). */
  getSystemStatus: () => api.get<SystemStatus>('/core/admin/system-status/'),
  /** Read-only admin audit log (append-only), paginated + filterable. */
  getAuditLog: (params?: {
    page?: number;
    ordering?: string;
    q?: string;
    actor?: string;
    action?: string;
    context?: string;
    object_type?: string;
    object_id?: string | number;
    from?: string;
    to?: string;
  }) => api.get('/core/admin/audit/', { params }),
};

// ── LEGAL / CONSENT (LFPDPPP) ─────────────────────────────
export const legalApi = {
  /** Current Aviso de Privacidad (public). */
  getNotice: () => api.get('/legal/notice/'),

  /** The guardian's consent state + whether re-acceptance is needed. */
  getConsent: (student?: number) =>
    api.get('/legal/consent/', { params: student ? { student } : {} }),

  /** Record granular consent (grant/revoke) for the guardian, optionally per student. */
  recordConsent: (purposes: Record<string, boolean>, student?: number) =>
    api.post('/legal/consent/', { purposes, ...(student ? { student } : {}) }),

  // ARCO rights (Acceso, Rectificación, Cancelación, Oposición)
  listArco: () => api.get('/legal/arco/'),
  createArco: (requestType: string, details: string) =>
    api.post('/legal/arco/', { request_type: requestType, details }),
  /** Acceso: download everything held on the requesting household. */
  exportMyData: () => api.get('/legal/arco/export/'),
  // Staff console
  /** ARCO queue on the list contract: q, status (`open` = received + in review), type, overdue, from/to, ordering. */
  adminListArco: (params?: ArcoListParams) =>
    api.get<ArcoListResponse>('/legal/admin/arco/', { params }),
  /** ARCO export (C3): same filters and ordering as the list, plus `fmt` and `ids`. */
  adminExportArco: (params: ExportParams) =>
    api.get<Blob>('/legal/admin/arco/export/', { params, responseType: 'blob' }),
  /** ARCO bulk (C5): `in_review` only; resolve and reject stay single-row. */
  adminBulkArco: (body: BulkRequest) => api.post<BulkResult>('/legal/admin/arco/bulk/', body),
  adminSetArcoStatus: (id: number, status: string, resolutionNote?: string) =>
    api.post(`/legal/admin/arco/${id}/status/`, { status, resolution_note: resolutionNote }),
  /** Record a request received via privacidad@ / WhatsApp / in person (BACKLOG P5-5). */
  adminIntakeArco: (data: { requester_email: string; requester_name?: string; request_type: string; channel: string; details?: string }) =>
    api.post<ArcoRequest>('/legal/admin/arco/intake/', data),
};

// ── CONTACT ───────────────────────────────────────────────
export const contactApi = {
  send: (data: { name: string; email: string; subject: string; message: string }) =>
    api.post('/contact/', data),
  /** CFDI request (BACKLOG P1-G6). */
  requestInvoice: (data: Record<string, string>) => api.post('/facturacion/', data),
};

// ── BOOKINGS ──────────────────────────────────────────────
export interface WeekBooking { id: number; parent_name: string; child_name: string; status: string; outcome: string; num_attendees: number; parent_phone: string; /** Admission case (Expediente) of the visit. */ case?: number | null }
export interface WeekSlot { id: number; date: string; title: string; visit_type: string; start_time: string; end_time: string; capacity: number; is_active: boolean; booked: number; bookings: WeekBooking[] }

export const bookingsApi = {
  /** Weekly calendar, reschedule and outcome (BACKLOG P4-2). */
  adminWeek: (start: string) => api.get<{ start: string; end: string; days: { date: string; slots: WeekSlot[] }[] }>('/bookings/admin/week/', { params: { start } }),
  adminReschedule: (id: number, slot: number) => api.post(`/bookings/admin/bookings/${id}/reschedule/`, { slot }),
  adminOutcome: (id: number, data: { outcome: string; note?: string }) => api.post<{ pre_registration: { id: number; status: string; stage?: string; changed: boolean; skipped?: string } | null }>(`/bookings/admin/bookings/${id}/outcome/`, data),
  // Public
  getAvailability: (params?: { type?: string; from?: string; to?: string }) =>
    api.get('/bookings/availability/', { params }),

  createBooking: (data: {
    slot: number;
    parent_name: string;
    parent_email: string;
    parent_phone: string;
    child_name: string;
    child_grade: string;
    /** Maternal and Preescolar only (owner points A2), «AAAA-MM-DD». */
    child_dob?: string;
    num_attendees?: number;
    /** Signed token of the Expediente's visit link (`/agendar-visita?lead=…`). */
    lead_token?: string;
  }) => api.post('/bookings/', data),



  // Admin
  generateSlots: (data: {
    visit_type?: string;
    title?: string;
    start_date: string;
    end_date: string;
    weekdays: number[];
    window_start: string;
    window_end: string;
    interval_minutes?: number;
    capacity?: number;
    location?: string;
  }) => api.post('/bookings/availability/', data),

  /** Visitas list (Data Ops C1): `q` (tutor, correo, teléfono, alumno), `type`, `status`,
   *  `source`, `date`, `from`/`to` (slot date), `ordering`, `page`, `page_size`. */
  getAdminBookings: (params?: AdminBookingsParams) =>
    api.get('/bookings/admin/bookings/', { params }),

  /** CSV / Excel / PDF of the visits list (same filters, `q`, `ordering`; `ids` = selection). */
  exportBookings: (params: ExportParams) =>
    api.get<Blob>('/bookings/admin/bookings/export/', { params, responseType: 'blob' }),

  /** Single-row status move. `reopen` (cancelled → pending) and the attended ↔ no-show
   *  corrections need a `note`; `notify: false` skips the confirmation email. */
  bookingAction: (id: number, action: BookingAction, body?: { note?: string; notify?: boolean }) =>
    api.post(`/bookings/admin/bookings/${id}/${action}/`, body ?? {}),

  /** «Pasar a Admisiones»: the visit's case (or null), duplicates and the prefill. */
  getBookingAdmissions: (id: number) =>
    api.get<BookingAdmissions>(`/bookings/admin/bookings/${id}/admissions/`),
  /** Create the case from the visit, or `{ link_to }` an existing one (409 if it has one). */
  passToAdmissions: (id: number, body: PassToAdmissionsBody) =>
    api.post<{ case: CaseRow; created: boolean }>(`/bookings/admin/bookings/${id}/admissions/`, body),

  /** Bulk confirm / cancel / attended / no_show (Data Ops C5). */
  bulkBookings: (body: BulkRequest) =>
    api.post<BulkResult>('/bookings/admin/bookings/bulk/', body),

  // Slot management (view / edit / deactivate / delete published availability).
  getAdminSlots: (params?: AdminSlotsParams) =>
    api.get('/bookings/admin/slots/', { params }),
  updateSlot: (id: number, data: { capacity?: number; location?: string; title?: string; is_active?: boolean }) =>
    api.patch(`/bookings/admin/slots/${id}/`, data),
  deleteSlot: (id: number) =>
    api.delete(`/bookings/admin/slots/${id}/`),
  exportSlots: (params: ExportParams) =>
    api.get<Blob>('/bookings/admin/slots/export/', { params, responseType: 'blob' }),
  /** Bulk activate / deactivate / delete (a slot with bookings is skipped, never deleted). */
  bulkSlots: (body: BulkRequest) =>
    api.post<BulkResult>('/bookings/admin/slots/bulk/', body),
  /** Slot import (Data Ops C4): template + multipart upload (dry run, report or commit). */
  slotsImportTemplate: (fmt: ImportFormat) =>
    api.get<Blob>('/bookings/admin/slots/import/template/', { params: { fmt }, responseType: 'blob' }),
  slotsImportUpload: (body: FormData, responseType: 'json' | 'blob' = 'json') =>
    api.post('/bookings/admin/slots/import/', body, { responseType }),
};

/** `uncancel`: «Deshacer cancelación», a cancelled visit back to «Confirmada»
 *  (the family hears it is back unless `notify: false`). */
export type BookingAction = 'confirm' | 'cancel' | 'attended' | 'no_show' | 'reopen' | 'uncancel';

/** The admissions case a visit belongs to («Ver expediente»). */
export interface BookingCaseBrief { id: number; stage: string; stage_label: string; child_name?: string }

/** «Pasar a Admisiones» (owner 2026-11-26): what the dialog starts from. */
export interface BookingAdmissions {
  case: BookingCaseBrief | null;
  /** Cases with the family's phone or email: link one instead of a twin. */
  duplicates: CaseRow[];
  prefill: {
    child_name: string;
    /** '' when what the family wrote is not one of the admission grades. */
    grade_applying: string;
    /** What the family wrote when booking («1 de primaria»). */
    child_grade_text: string;
    /** Maternal / Preescolar bookings: «AAAA-MM-DD», '' otherwise; saved into the case. */
    child_dob?: string;
    parent_name: string;
    parent_email: string;
    parent_phone: string;
  };
}

export type PassToAdmissionsBody =
  | { link_to: number }
  | { child_name: string; parent_name: string; parent_phone: string; parent_email: string;
      grade_applying: string; cycle: string; notes?: string };

export interface AdminBookingsParams {
  q?: string;
  type?: string;
  status?: string;
  source?: string;
  date?: string;
  from?: string;
  to?: string;
  /** `upcoming` (standing visits from today on: Visitas' red dot) or `to_close`
   *  (past visits nobody marked attended or no-show: «Por cerrar»). */
  followup?: 'upcoming' | 'to_close';
  ordering?: string;
  page?: number;
  page_size?: number;
}

export interface AdminSlotsParams {
  q?: string;
  type?: string;
  active?: 'true' | 'false';
  from?: string;
  to?: string;
  ordering?: string;
  page?: number;
  page_size?: number;
}

export interface AdminSlot {
  id: number;
  visit_type: 'individual' | 'open_class';
  title: string;
  date: string;
  start_time: string;
  end_time: string;
  capacity: number;
  location: string;
  is_active: boolean;
  booked_count: number;
  spots_remaining: number;
  is_full: boolean;
}

// ── PORTAL ────────────────────────────────────────────────
export interface NotificationDetail {
  id: number;
  notif_type: 'info' | 'warning' | 'payment' | 'cafeteria';
  type_label: string;
  title: string;
  message: string;
  is_read: boolean;
  created_at: string;
  delivered_at: string | null;
  announcement: number | null;
  announcement_title: string;
}

export const portalApi = {
  getDashboard: () =>
    api.get('/portal/dashboard/'),

  /** Roster (Data Ops C1): `q`, `ordering`, `page_size` and the
   *  filters `status`, `access`, `level`, `grade`, `group`, `linked`, `enrolled_from/to`. */
  getStudents: (params?: ListParams) =>
    api.get('/accounts/students/', { params }),

  /** Roster bulk actions (Data Ops C5): status, grade, group, sync_loyverse. */
  studentsBulk: (body: BulkRequest) => api.post<BulkResult>('/accounts/admin/students/bulk/', body),
  /** Legacy shape kept for LinkLoyverseModal ("Dar de baja"): one value for many ids. */
  bulkStudents: async (data: { ids: number[]; action: 'status' | 'group' | 'grade'; value: string }) => {
    const res = await api.post<BulkResult>('/accounts/admin/students/bulk/', {
      action: data.action, ids: data.ids, payload: { value: data.value },
    });
    return { ...res, data: { ...res.data, updated: res.data.ok } };
  },
  /** Changes to a student's file and login, newest first (admin console). */
  getStudentHistory: (studentId: number) =>
    api.get<AuditLogEntry[]>(`/accounts/admin/students/${studentId}/history/`),
  /** One student profile (admin, or a family's own child). */
  getStudent: (studentId: number) =>
    api.get(`/accounts/students/${studentId}/`),

  /** Portal student editor (admin). Blank email = synthetic school login. */
  createStudent: (data: StudentWrite) => api.post('/accounts/admin/students/', data),
  updateStudent: (studentId: number, data: Partial<StudentWrite>) =>
    api.patch(`/accounts/admin/students/${studentId}/`, data),

  /** Roster export (Data Ops C3): same q, filters and ordering as the list, plus `fmt` and `ids`. */
  exportStudents: (params: ExportParams) =>
    api.get<Blob>('/accounts/admin/students/export/', { params, responseType: 'blob' }),

  // Aggregated staff analytics (staff/admin only; server-cached 60s per range).
  getStaffAnalytics: (days?: number) =>
    api.get('/portal/analytics/', { params: days ? { days } : undefined }),

  // Idempotent read receipts — feeds the circulars read-rate KPI.
  markAnnouncementsRead: (ids: number[]) =>
    api.post('/portal/announcements/mark-read/', { ids }),

  // Comunicados (announcements) for families — list, detail, and replies.
  getAnnouncements: (params?: { page?: number }) =>
    api.get('/portal/announcements/', { params }),
  getAnnouncement: (id: number) => api.get(`/portal/announcements/${id}/`),
  getAnnouncementComments: (id: number) =>
    api.get(`/portal/announcements/${id}/comments/`),
  postAnnouncementComment: (id: number, body: string) =>
    api.post(`/portal/announcements/${id}/comments/`, { body }),

  // Personal notifications (header bell menu).
  getNotifications: (params?: { page?: number; type?: string; unread?: string }) =>
    api.get('/portal/notifications/', { params }),
  getNotification: (id: number) => api.get<NotificationDetail>(`/portal/notifications/${id}/`),
  markNotificationRead: (id: number) => api.post(`/portal/notifications/${id}/read/`),
  markAllNotificationsRead: () => api.post('/portal/notifications/mark-all-read/'),

  // Admin comunicados (announcements) CRUD.
  adminListAnnouncements: (params?: { page?: number }) => api.get('/portal/admin/announcements/', { params }),
  /** Portal novedades feed (BACKLOG P4-11). */
  novedades: (since?: string) => api.get<{ since: string; unread: number; items: NovedadItem[] }>('/portal/novedades/', { params: since ? { since } : undefined }),
  /** Public avisos banner (BACKLOG P3-9). */
  getSiteNotices: () => api.get<SiteNotice[]>('/portal/avisos/'),
  getAnnouncementDelivery: (id: number) => api.get<DeliveryReport>(`/portal/admin/announcements/${id}/delivery/`),
  resendAnnouncementFailed: (id: number) =>
    api.post<{ requeued: number }>(`/portal/admin/announcements/${id}/delivery/`, { action: 'resend_failed' }),
  /** Guardian merge (BACKLOG P4-6). */
  guardianMergePreview: (keep: string, drop: string) => api.get<MergePreview>('/accounts/admin/guardians/merge/preview/', { params: { keep, drop } }),
  guardianMerge: (data: { keep: number; drop: number; confirm: string }) => api.post<MergeResult>('/accounts/admin/guardians/merge/', data),
  /** New school year wizard (BACKLOG P4-5). */
  schoolYearPreview: () => api.get<SchoolYearPreview>('/accounts/admin/school-year/preview/'),
  schoolYearRun: (data: { confirm: string; new_cycle: string; reset_threshold: number | null; promote_grades?: boolean }) => api.post<SchoolYearResult>('/accounts/admin/school-year/run/', data),
  adminCreateAnnouncement: (data: {
    title: string; body: string; audience: string;
    is_active?: boolean; push_enabled?: boolean; show_on_site?: boolean; site_until?: string | null; site_link?: string;
    publish_at?: string | null; requires_ack?: boolean; attachments?: AnnouncementAttachment[];
  }) => api.post('/portal/admin/announcements/', data),
  /** 'Enterado' on a comunicado (BACKLOG P4-4). */
  ackAnnouncement: (id: number) => api.post<{ acknowledged: boolean; at: string }>(`/portal/announcements/${id}/ack/`, {}),
  adminUpdateAnnouncement: (id: number, data: Record<string, unknown>) =>
    api.patch(`/portal/admin/announcements/${id}/`, data),
  adminDeleteAnnouncement: (id: number) =>
    api.delete(`/portal/admin/announcements/${id}/`),

  /** Composer preview: active accounts a comunicado with this audience notifies. */
  getAnnouncementRecipientCount: (audience: string) =>
    api.get<{ audience: string; count: number }>(
      '/portal/admin/announcements/recipient-count/', { params: { audience } }),

  /** Urgent school-wide broadcast (creates comunicado + fans out WARNING notifs). */
  adminEmergencyBroadcast: (data: {
    title: string;
    message: string;
    audience: string;
    whatsapp?: boolean;
  }) => api.post<EmergencyBroadcastResult>('/portal/admin/broadcast/', data),

  // Web push opt-in/out (subscription persisted per user+device).
  subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    api.post('/portal/push/subscribe/', sub),
  unsubscribePush: (endpoint: string) =>
    api.post('/portal/push/unsubscribe/', { endpoint }),

  // Roster ↔ Loyverse linking (admin): commit=false previews the plan, true persists.
  linkLoyverse: (commit: boolean) =>
    api.post('/accounts/admin/link-loyverse/', { commit: commit ? '1' : '0' }),

  // Import roster from Loyverse customers (admin): preview then commit (+ link).
  importLoyverse: (commit: boolean, seedBalances = true) =>
    api.post('/accounts/admin/import-loyverse/', {
      commit: commit ? '1' : '0',
      seed_balances: seedBalances ? '1' : '0',
    }),

  // Per-student parent/guardian linking (admin).
  listGuardians: (studentId: number, params?: { q?: string; ordering?: string }) =>
    api.get(`/accounts/admin/students/${studentId}/guardians/`, { params }),
  linkGuardian: (
    studentId: number,
    data: {
      email: string;
      full_name?: string;
      first_name?: string;
      last_name?: string;
      phone?: string;
      relationship?: string;
    },
  ) => api.post(`/accounts/admin/students/${studentId}/guardians/`, data),
  unlinkGuardian: (studentId: number, userId: number) =>
    api.delete(`/accounts/admin/students/${studentId}/guardians/${userId}/`),
  /** Staff user management (BACKLOG P1-H1). */
  listStaff: (params?: ListParams) =>
    api.get<{ results: StaffUser[]; count: number }>('/accounts/admin/staff/', { params }),
  exportStaff: (params: ExportParams) =>
    api.get<Blob>('/accounts/admin/staff/export/', { params, responseType: 'blob' }),
  staffBulk: (body: BulkRequest) => api.post<BulkResult>('/accounts/admin/staff/bulk/', body),
  /**
   * Creates the account with a temporary password (shown once, to hand over in
   * person) and emails the person where to sign in, never the password.
   * `invite_email_sent` says whether that email left.
   */
  inviteStaff: (data: { email: string; first_name: string; last_name?: string; role: StaffUser['role']; staff_title?: string; staff_areas?: string[] }) =>
    api.post<StaffUser & { temporary_password: string; invite_email_sent: boolean }>('/accounts/admin/staff/', data),
  updateStaff: (id: number, data: Partial<Pick<StaffUser, 'role' | 'is_active' | 'first_name' | 'last_name' | 'email' | 'staff_title' | 'staff_areas'>>) =>
    api.patch<StaffUser>(`/accounts/admin/staff/${id}/`, data),
  /** The account and its last 20 actions in Auditoría. */
  getStaffActivity: (id: number) =>
    api.get<{ user: StaffUser; total_actions: number; recent: AuditLogEntry[] }>(`/accounts/admin/staff/${id}/activity/`),
  resetStaffPassword: (id: number) =>
    api.post<{ temporary_password: string; sessions_revoked: number }>(`/accounts/admin/staff/${id}/reset-password/`, {}),
  /**
   * A staff cafetería login (role student, «Personal del colegio») gets the
   * console on that same login: wallet and history kept, no password (Google),
   * an email tells them. `userId` is the login's id (`student.user.id`).
   */
  grantConsoleAccess: (userId: number, data: { staff_title: string; staff_areas: string[] }) =>
    api.post<StaffUser & { invite_email_sent: boolean }>(`/accounts/admin/staff/${userId}/console-access/`, data),
  /** Back to a cafetería-only login (console sessions closed, wallet untouched). */
  removeConsoleAccess: (userId: number) =>
    api.delete<{ id: number; role: string; sessions_revoked: number }>(`/accounts/admin/staff/${userId}/console-access/`),
  /** Password request inbox (admin). */
  getPasswordRequests: (params?: ListParams) =>
    api.get<{ count: number; open_count: number; results: PasswordRequest[] }>('/accounts/admin/password-requests/', { params }),
  exportPasswordRequests: (params: ExportParams) =>
    api.get<Blob>('/accounts/admin/password-requests/export/', { params, responseType: 'blob' }),
  passwordRequestsBulk: (body: BulkRequest) => api.post<BulkResult>('/accounts/admin/password-requests/bulk/', body),
  createPasswordRequest: (data: { requested_email: string; requester_name?: string; channel: string; note?: string }) =>
    api.post<PasswordRequest>('/accounts/admin/password-requests/', data),
  updatePasswordRequest: (id: number, data: { action: 'resolve' | 'reject'; delivered_via?: string; note?: string }) =>
    api.patch<PasswordRequest | PasswordRequestResolved>(`/accounts/admin/password-requests/${id}/`, data),
  /** Edit a linked guardian's identity/contact (admin). */
  updateGuardian: (studentId: number, userId: number, data: Partial<GuardianWrite>) =>
    api.patch(`/accounts/admin/students/${studentId}/guardians/${userId}/`, data),

  // Admin-managed password reset (school policy: only an admin resets a family
  // password — imported accounts have no usable one and their synthetic
  // @alumnos address receives no mail). Omit `password` and the server mints a
  // temporary one, returned ONCE as `temporary_password`. Never targets another
  // admin. Setting the password kills the account's existing sessions.
  setUserPassword: (userId: number, data: { password?: string; reason?: string }) =>
    api.post(`/accounts/admin/users/${userId}/set-password/`, data),
};

// ── CONTENT (CMS) ─────────────────────────────────────────
export interface SchoolEvent {
  id: number;
  title: string;
  kind: 'holiday' | 'vacation' | 'exam' | 'event' | 'meeting' | 'deadline';
  kind_label: string;
  start_date: string;
  end_date: string | null;
  level: string;
  description: string;
  is_published: boolean;
}
export type FormFieldType = 'text' | 'email' | 'phone' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'date' | 'number';
export interface FormField {
  key: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
  options?: string[];
  placeholder?: string;
  help?: string;
  show_if?: { field: string; equals: string } | null;
}
export interface FormDefinitionPublic {
  slug: string;
  title: string;
  description: string;
  fields: FormField[];
  consent_text: string;
  success_message: string;
  submit_label: string;
}
export interface FormDefinitionAdmin extends FormDefinitionPublic {
  id: number;
  notify_to: string;
  is_published: boolean;
  submissions_count: number;
  pending_count: number;
  updated_at: string;
}
export interface FormSubmission {
  id: number;
  form: number;
  form_title: string;
  data: Record<string, string | boolean>;
  page: string;
  is_handled: boolean;
  reply_to: string;
  created_at: string;
}

export interface SiteRedirect { id: number; from_path: string; to_path: string; permanent: boolean; hits: number; created_at: string }

export interface AnnouncementAttachment { id: number; name: string; url?: string }
export interface NovedadItem { type: 'comunicado' | 'evento' | 'cafeteria' | 'pago' | 'sitio' | string; title: string; text: string; link: string; at: string; unread: boolean }
export interface ArcoRequest { id: number; requester_email: string; requester_name: string; channel: string; request_type: string; details: string; status: 'received' | 'in_review' | 'resolved' | 'rejected'; resolution_note: string; statutory_deadline: string; created_at: string; resolved_at: string | null; is_overdue: boolean; days_left: number }
export interface ArcoListParams { page?: number; q?: string; status?: string; type?: string; overdue?: string; from?: string; to?: string; ordering?: string }
/** The ARCO list adds `overdue_count` over the whole filtered set (not just the page). */
export interface ArcoListResponse { count: number; next: string | null; previous: string | null; results: ArcoRequest[]; overdue_count: number }
export interface SiteNotice { id: number; title: string; body: string; link: string; until: string | null }

export interface PageIssue {
  level: 'error' | 'warning'; code: string; message: string; block_id: string | null;
  /** Where, in the editor's words (backend checks.py): section index and label, field path and label, short text for the field. */
  block_index?: number; block_label?: string; field?: string; field_label?: string; field_message?: string;
}

export interface MergeUser { id: number; email: string; full_name: string; is_active: boolean; last_login: string | null; has_password: boolean; google: boolean; phone: string; children: { id: number; name: string; grade: string }[] }
export interface MergePreview { keep: MergeUser; drop: MergeUser; references: Record<string, number> }
export interface MergeResult { moved: Record<string, number>; skipped: Record<string, number>; keep: number; drop: number }
export interface SchoolYearPreview { moves: { from: string; to: string; count: number }[]; graduates: number; active_total: number; skipped: number; current_cycle: string; suggested_cycle: string; last_rollover_at: string | null; /** Grades come from the Loyverse import; the wizard skips promotion unless asked. */ grades_from_loyverse: boolean }
export interface SchoolYearResult { promoted: number; graduated: number; thresholds_reset: number; school_year: string }

export interface CmsPageAdmin {
  id: number;
  slug: string;
  title: string;
  template: 'home' | 'level' | 'simple' | 'landing';
  status: 'draft' | 'published';
  draft_blocks: { id: string; type: string; props: Record<string, unknown>; hidden?: boolean }[];
  seo: { title?: string; description?: string; og_image?: number | string; noindex?: boolean };
  published_version_number: number | null;
  has_unpublished_changes: boolean;
  published_at: string | null;
  review_requested_at?: string | null;
  review_requested_by_name?: string;
  review_note?: string;
  publish_at?: string | null;
  unpublish_at?: string | null;
  /** SEO fields that still hold the old seed_cms values; loading the design drops them. */
  seed_seo?: { title?: string; description?: string };
  updated_at: string;
  /** Contract C1 (optional until the backend ships it): the draft is one of the
   *  old generic seeds (seed_cms); publishing it would replace the designed page. */
  legacy_seed?: boolean;
  /** Contract C2 (optional until the backend ships it): draft revision for
   *  optimistic concurrency, sent back with every draft save, plus who saved
   *  the draft last and when. */
  draft_revision?: number;
  draft_updated_by?: string | null;
  draft_updated_at?: string | null;
  /** «Revisión antes de publicar»: since when the draft differs from the published version (null when equal). */
  unpublished_since?: string | null;
}

/** Contract C2: body of the HTTP 409 a draft save gets when someone else saved first. */
export interface CmsDraftConflict {
  code: 'draft_conflict';
  draft_revision: number;
  draft_updated_by?: string | null;
  draft_updated_at?: string | null;
}

export interface MediaAsset {
  id: number;
  filename: string;
  content_type: string;
  size: number;
  width: number;
  height: number;
  alt: string;
  caption: string;
  focal_x: number;
  focal_y: number;
  tags: string;
  urls: Record<string, string>;
  /** Used by a page (draft or published), a page SEO image or a comunicado attachment (admin list only). */
  referenced?: boolean | null;
  created_at: string;
}

export interface Testimonial {
  id: number;
  quote: string;
  author: string;
  role: string;
  level: string;
  is_published: boolean;
  order: number;
  created_at: string;
}
export type TestimonialWrite = Omit<Testimonial, 'id' | 'created_at'>;

export type SchoolEventWrite = Omit<SchoolEvent, 'id' | 'kind_label' | 'end_date'> & { end_date?: string | null };

export const contentApi = {
  // Public site settings — phone/social/contact data (server-cached 5 min).
  getSettings: () =>
    api.get('/content/settings/'),
  /** School calendar (BACKLOG P2-16). */
  getCalendar: (params?: { from?: string; to?: string; level?: string }) => api.get('/content/calendar/', { params }),
  adminListCalendar: () => api.get('/content/admin/calendar/'),
  adminCreateCalendar: (data: SchoolEventWrite) => api.post<SchoolEvent>('/content/admin/calendar/', data),
  adminUpdateCalendar: (id: number, data: Partial<SchoolEventWrite>) => api.patch<SchoolEvent>(`/content/admin/calendar/${id}/`, data),
  adminDeleteCalendar: (id: number) => api.delete(`/content/admin/calendar/${id}/`),
  /** CMS pages (BACKLOG P3-3). */
  getPage: (slug: string) => api.get(`/content/pages/${encodeURIComponent(slug)}/`),
  getPagePreviewBySlug: (_slug: string, token: string) => api.get('/content/pages/preview/', { params: { token } }),
  adminListPages: (params?: { page_size?: number; q?: string }) => api.get('/content/admin/pages/', { params }),
  adminGetPage: (id: number) => api.get<CmsPageAdmin>(`/content/admin/pages/${id}/`),
  adminCreatePage: (data: Partial<CmsPageAdmin>) => api.post<CmsPageAdmin>('/content/admin/pages/', data),
  adminUpdatePage: (id: number, data: Partial<CmsPageAdmin>) => api.patch<CmsPageAdmin>(`/content/admin/pages/${id}/`, data),
  adminDeletePage: (id: number) => api.delete(`/content/admin/pages/${id}/`),
  adminPublishPage: (id: number, action: 'publish' | 'unpublish' = 'publish') => api.post<CmsPageAdmin & { version?: number }>(`/content/admin/pages/${id}/publish/`, { action }),
  adminPageVersions: (id: number) => api.get<{ id: number; number: number; author_name: string; created_at: string; blocks: { id: string; type: string; props: Record<string, unknown> }[] }[]>(`/content/admin/pages/${id}/versions/`),
  /** Restores a version INTO THE DRAFT (never publishes; publish separately). Admin only. */
  adminRollbackPage: (id: number, version: number) => api.post<{ restored_from: number; page: CmsPageAdmin }>(`/content/admin/pages/${id}/versions/`, { version }),
  adminPageChecks: (id: number) => api.get<{ ok: boolean; issues: PageIssue[] }>(`/content/admin/pages/${id}/checks/`),
  adminReviewPage: (id: number, action: 'request' | 'reject', note?: string) => api.post<CmsPageAdmin>(`/content/admin/pages/${id}/review/`, { action, note }),
  adminPreviewToken: (id: number) => api.post<{ token: string; url: string }>(`/content/admin/pages/${id}/preview-token/`, {}),
  /** Navigation, redirects (BACKLOG P3-7). */
  getRedirects: () => api.get<Record<string, { to: string; permanent: boolean }>>('/content/redirects/'),
  hitRedirect: (from: string) => api.post('/content/redirects/hit/', { from }),
  adminListRedirects: () => api.get<SiteRedirect[]>('/content/admin/redirects/'),
  adminCreateRedirect: (data: Partial<SiteRedirect>) => api.post<SiteRedirect>('/content/admin/redirects/', data),
  adminDeleteRedirect: (id: number) => api.delete(`/content/admin/redirects/${id}/`),
  /** CMS forms builder (BACKLOG P3-6). */
  getForm: (slug: string) => api.get<FormDefinitionPublic>(`/content/forms/${encodeURIComponent(slug)}/`),
  submitForm: (slug: string, data: Record<string, unknown>) => api.post<{ ok: boolean; message: string }>(`/content/forms/${encodeURIComponent(slug)}/submit/`, data),
  adminListForms: () => api.get<FormDefinitionAdmin[]>('/content/admin/forms/'),
  /** One form by id (the submissions inbox deep link may point outside the current list page). */
  adminGetForm: (id: number) => api.get<FormDefinitionAdmin>(`/content/admin/forms/${id}/`),
  adminCreateForm: (data: Partial<FormDefinitionAdmin>) => api.post<FormDefinitionAdmin>('/content/admin/forms/', data),
  adminUpdateForm: (id: number, data: Partial<FormDefinitionAdmin>) => api.patch<FormDefinitionAdmin>(`/content/admin/forms/${id}/`, data),
  adminDeleteForm: (id: number) => api.delete(`/content/admin/forms/${id}/`),
  adminFormSubmissions: (id: number, params?: { handled?: '0' | '1' }) => api.get<FormSubmission[]>(`/content/admin/forms/${id}/submissions/`, { params }),
  adminHandleSubmission: (id: number, is_handled: boolean) => api.patch<FormSubmission>(`/content/admin/form-submissions/${id}/`, { is_handled }),
  /** CMS media library (BACKLOG P3-1). */
  adminListMedia: (params?: { page?: number; q?: string }) => api.get('/content/admin/media/', { params }),
  adminUploadMedia: (file: File, meta?: { alt?: string; caption?: string; tags?: string }) => {
    const form = new FormData();
    form.append('file', file);
    Object.entries(meta ?? {}).forEach(([k, v]) => { if (v) form.append(k, v); });
    return api.post<MediaAsset>('/content/admin/media/', form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  adminUpdateMedia: (id: number, data: Partial<Pick<MediaAsset, 'alt' | 'caption' | 'tags' | 'focal_x' | 'focal_y'>>) =>
    api.patch<MediaAsset>(`/content/admin/media/${id}/`, data),
  adminDeleteMedia: (id: number) => api.delete(`/content/admin/media/${id}/`),
  /** Testimonials (BACKLOG P2-15). */
  getTestimonials: () => api.get('/content/testimonials/'),
  adminListTestimonials: () => api.get('/content/admin/testimonials/'),
  adminCreateTestimonial: (data: TestimonialWrite) => api.post<Testimonial>('/content/admin/testimonials/', data),
  adminUpdateTestimonial: (id: number, data: Partial<TestimonialWrite>) => api.patch<Testimonial>(`/content/admin/testimonials/${id}/`, data),
  adminDeleteTestimonial: (id: number) => api.delete(`/content/admin/testimonials/${id}/`),

  // Costos por sección (editables por el colegio en el admin).

  // Paquete completo de precios 2026-2027: inscripción/reinscripción,
  // colegiaturas, seguros, extraescolares, estancia y políticas.
  getPricing: () =>
    api.get('/content/pricing/'),

  // Admin CMS — edit the public contact/social data.
  adminGetSettings: () => api.get('/content/admin/settings/'),
  adminUpdateSettings: (data: Record<string, unknown>) =>
    api.patch('/content/admin/settings/', data),
};
