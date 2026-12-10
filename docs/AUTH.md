# Authentication — Colegio Interlaken

How login, session, and logout work after the IK-SEC A1 hardening. The design
goal: **no token is ever readable by JavaScript or visible in a URL or log line.**

## Token model

| Token | Where it lives | Lifetime | Visible to JS? |
|-------|----------------|----------|----------------|
| **Access** (JWT) | Memory only — Zustand `authStore.accessToken` | 15 min | Yes (in-app only; never persisted) |
| **Refresh** (JWT) | `httpOnly` + `Secure` + `SameSite` cookie (`interlaken_refresh`) | 7 days, **rotated** on every refresh | **No** |
| **CSRF** (random) | JS-readable cookie (`interlaken_csrf`) | matches refresh | Yes (by design) |

The access token is short-lived and held in memory, so an XSS payload cannot
exfiltrate a long-lived credential from `localStorage` (there is none). The
refresh token is `httpOnly`, so JS cannot read it at all. Refresh/logout are
guarded by a **double-submit CSRF token**: the server issues a readable CSRF
cookie and requires the same value echoed in the `X-CSRF-Token` header. A
cross-site page cannot read that cookie (same-origin policy), so it cannot forge
the header.

## The login screen (`/login`)

Who signs in how: families (the student's school Google account) and staff
(their institutional Google account) use Google; only administrators use an
email and password, with TOTP when they turned it on.

`/login` has two screens in one card (`frontend/src/cms/sections/acceso.tsx`):

- **Google (default).** One button, «Continuar con Google», three steps
  («Cómo ingresar») and a help line. No email or password field is rendered, so
  a browser has nothing to autofill. A Google account the school does not know
  (`?error=not_invited`) gets a notice with «Usar otra cuenta», which opens
  Google's account chooser again.
- **Password (administrators).** The Google button, then the email, password
  and TOTP form. It opens with the button under the card («Acceso para
  administradores», address `/login?acceso=contrasena`) or by itself when a
  signed-out visitor was on their way into the console (`ProtectedRoute` sends
  `from: /admin/...`). «Acceso para familias y personal» leads back.

Why (2026-12-09): the old card showed both at once, with the password form as
the loudest thing on it. In the 30 days before the change the sign-in history
had 118 failed password attempts on family accounts that have no password at
all, 42 more on unknown addresses, and not one family signing in with a
password. Hiding the form is a matter of clarity, not of security: the token
endpoint still accepts any account that has a password.

Every word of both screens is edited in Contenido → Iniciar sesión.

## Flows

### Email / password login
1. `POST /api/v1/accounts/token/` `{email, password}`.
2. Server validates, sets `interlaken_refresh` (httpOnly) + `interlaken_csrf`
   cookies, returns `{access}` in the body (no refresh in the body).
3. SPA stores `access` in memory and calls `GET /api/v1/accounts/me/`.

### Google OAuth
1. Browser → `/auth/google/` → Google consent → `/auth/google/callback/`.
2. The **callback sets the session cookies and 302-redirects to
   `FRONTEND_URL/login?login=ok`** — no token in the URL. (It must land on
   `/login`, not `/auth/*`: the whole `/auth/*` prefix is reserved for the
   backend — the Vite dev proxy and Django's SPA catch-all both route it to
   Django, so an `/auth/callback` SPA route is unreachable.)
3. `LoginPage` sees `?login=ok` and calls the refresh endpoint (below) to mint an
   in-memory access token from the cookie, then `/me`.

### Silent refresh (access expiry & reload)
- On any `401`, the axios interceptor calls
  `POST /api/v1/accounts/token/refresh/` (cookie sent automatically, CSRF header
  echoed). The server **rotates** the refresh token (blacklisting the old one),
  re-sets both cookies, and returns a fresh `{access}`. The original request is
  retried once. Concurrent 401s share a single in-flight refresh.
- On reload, a persisted `isAuthenticated` user has no in-memory access token, so
  `App` starts `restoreSession()` (one `bootstrapSession()` per page load) at
  once, and `ProtectedRoute` shows a loader until it settles: no console page
  mounts, so no data request leaves without the token (live check 2026-12-02,
  A4). Offline, rate-limited or a server error: the saved session stays and the
  page opens anyway (the card works offline).
- The refresh view runs no authentication class (an expired Bearer sent along
  must not 401 the call that replaces it). It is limited **per account** at
  30/min (the verified refresh cookie's user; the IP when the cookie does not
  verify) under a per-IP ceiling of 600/min: the whole school reaches the site
  from one public IP (A5). A 429 carries `Retry-After`.
- Only a definite refusal of the refresh (401/403) signs the person out. A 429
  is retried up to 3 times after `Retry-After` (capped at 10 s); a 429 past the
  retries, a 5xx or no signal keep the session (A5).

### Logout
- `POST /auth/logout/` (CSRF only, no authentication class): **blacklists** the
  refresh token and clears both cookies. The cookie names the session; the
  client sends no Bearer, waits for a refresh in flight, and reads the CSRF
  cookie at send time (retrying once on a 403 if another tab rotated it).
  Before 2026-12-02 an idle tab sent its expired Bearer, got a 401, refreshed,
  then resent the pre-refresh CSRF value (403): the session stayed alive (A1).
- If the server cannot be reached, the client signs out locally and sets
  `pendingLogout` (persisted). The next page load closes that session on the
  server before anything may restore it, so `/login?login=ok` cannot bring it
  back on a shared PC. Every sign-in clears the flag.

### Admin-managed password reset (family accounts)
`POST /api/v1/accounts/admin/users/<id>/set-password/` — admin only.

Imported families (`import_students`, `loyverse_import`) are created with
`set_unusable_password()`, and their synthetic
`<matricula>@alumnos.interlaken.edu.mx` address receives no mail, so neither
self-service reset nor Google OAuth can bootstrap them. School policy is that
**only an administrator resets a family password**; this endpoint is that path
(UI: *Alumnos → ficha del alumno → Padres y tutores → Restablecer contraseña*).

| Body | Effect |
|------|--------|
| `{}` | Server generates a 16-char password over a look-alike-free alphabet and returns it **once** as `temporary_password`. |
| `{"password": "…"}` | Uses it, after `validate_password`; **never echoed back**. 400 + messages if it fails the policy. |
| `{"reason": "…"}` | Optional; stored on the audit row. |

Rails: refuses (403) when the target is `role == 'admin'` or `is_superuser` (an
admin rewriting a peer's password would be an account-takeover primitive —
admins use the normal flow); blacklists **every outstanding refresh token** for
the target, so sessions opened with the old credential die with the reset
(`sessions_revoked` in the response); throttled at `admin-set-password`
(20/min, per user); writes one append-only `AuditLog` row
(`action=permission`, `context=accounts.set_password`) with the actor, the
target and the reason — never the password.

### Password policy
`AUTH_PASSWORD_VALIDATORS` (base settings) applies to every endpoint that
accepts a password — self-service reset/activation, authenticated
`set-password`, and the admin reset above: minimum **10** characters, not
similar to the account's own email/name, not in Django's common-password list,
not all digits.

## Configuration

Backend (`config/settings/base.py`, overridable via env — see `.env.example`):

| Setting | Default | Notes |
|---------|---------|-------|
| `ACCESS_TOKEN_LIFETIME` | 15 min | short-lived by design |
| `REFRESH_TOKEN_LIFETIME` | 7 days | rotated each refresh |
| `AUTH_COOKIE_SECURE` | `not DEBUG` | force `True` in prod (HTTPS) |
| `AUTH_COOKIE_SAMESITE` | `Lax` | `None` (+Secure) only for split-origin |
| `AUTH_COOKIE_DOMAIN` | unset | e.g. `.interlaken.edu.mx` to share subdomains |

Frontend: leave `VITE_API_BASE_URL` **blank** so the SPA is same-origin with the
API (prod: served by Django; dev: via the Vite proxy for `/api` and `/auth`).
Same-origin is required for `SameSite=Lax` cookies to accompany XHR.

## Dev caveat (cross-origin)

Because the auth cookies are same-origin, the browser must reach the backend
through the **same origin it loads the SPA from**. In dev that is the Vite proxy
(`localhost:3000` → `:8000`). For the Google flow specifically, set
`GOOGLE_REDIRECT_URI` to the **proxied frontend origin**
(`http://localhost:3000/auth/google/callback/`) and register that URI in Google
Cloud Console, so the callback's `Set-Cookie` is stored under `localhost:3000`.
In production the SPA and API share one origin, so no special handling is needed.

## Threats addressed
- **Token theft via XSS** — no long-lived token in JS-reachable storage; access
  token is memory-only and expires in 15 min; refresh token is `httpOnly`.
- **Token leakage via URL/referrer/logs** — no token is ever placed in a URL.
- **CSRF on cookie endpoints** — double-submit token on refresh/logout.
- **Refresh-token replay** — rotation + blacklist invalidates a used token.
- **Second-factor guessing**: a wrong or reused sign-in code counts toward the
  django-axes lockout (5 tries per email + IP, 15 min) like a wrong password.
