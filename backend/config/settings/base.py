"""
Colegio Interlaken — Base Django Settings
"""
from datetime import timedelta
from pathlib import Path

import environ
from corsheaders.defaults import default_headers

BASE_DIR = Path(__file__).resolve().parent.parent.parent
env = environ.Env(DEBUG=(bool, False))
environ.Env.read_env(BASE_DIR.parent / '.env')

SECRET_KEY = env('SECRET_KEY')
DEBUG = env('DEBUG')
# Staging prefixes every outbound subject (deploy/docker-compose.staging.yml).
EMAIL_SUBJECT_PREFIX = env('EMAIL_SUBJECT_PREFIX', default='')
ALLOWED_HOSTS = env.list('ALLOWED_HOSTS', default=['localhost'])

# ── APPLICATIONS ──────────────────────────────────────────
DJANGO_APPS = [
    'unfold',
    'django.contrib.admin',
    'django.contrib.auth',
    'django.contrib.contenttypes',
    'django.contrib.sessions',
    'django.contrib.messages',
    'django.contrib.staticfiles',
]

THIRD_PARTY_APPS = [
    'rest_framework',
    'rest_framework_simplejwt',
    'rest_framework_simplejwt.token_blacklist',
    'corsheaders',
    'django_filters',
    'drf_spectacular',
    'axes',
]

LOCAL_APPS = [
    'apps.core',
    'apps.content',
    'apps.accounts',
    'apps.admissions',
    'apps.cafeteria',
    'apps.payments',
    'apps.portal',
    'apps.bookings',
    'apps.whatsapp',
    'apps.finance',
    'apps.legal',
]

INSTALLED_APPS = DJANGO_APPS + THIRD_PARTY_APPS + LOCAL_APPS

# ── MIDDLEWARE ────────────────────────────────────────────
MIDDLEWARE = [
    # FIRST: behind a reverse proxy, REMOTE_ADDR is the proxy, so every visitor
    # looks like one client and axes lockout + all key='ip' rate limits collapse
    # into a single global bucket. Restores the real IP before anything reads it.
    # Inert unless TRUST_PROXY_IP_HEADER is on (see apps/core/client_ip.py).
    'apps.core.client_ip.RealClientIPMiddleware',
    'django.middleware.security.SecurityMiddleware',
    # Generates/propagates X-Request-ID and injects it into log records so one
    # request's log lines can be correlated (apps/core/request_id.py). First so
    # every later middleware/view log line carries the id.
    'apps.core.request_id.RequestIDMiddleware',
    # CSP + Permissions-Policy on every response (apps/core/security_headers.py).
    'apps.core.security_headers.SecurityHeadersMiddleware',
    'whitenoise.middleware.WhiteNoiseMiddleware',
    # A HEAD request gets the GET's headers and no body (apps/core/head_requests.py).
    'apps.core.head_requests.HeadWithoutBodyMiddleware',
    'corsheaders.middleware.CorsMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
    # Turns axes lockout signals into a 429 response (brute-force protection).
    'axes.middleware.AxesMiddleware',
    # Exposes the request so audit records can attribute the acting user (IK-SEC A3).
    'apps.core.audit.AuditActorMiddleware',
]

ROOT_URLCONF = 'config.urls'
WSGI_APPLICATION = 'config.wsgi.application'

# ── TEMPLATES ─────────────────────────────────────────────
TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [BASE_DIR / 'templates'],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
            ],
        },
    },
]

# ── DATABASE ──────────────────────────────────────────────
# A remote Postgres needs SSL — default sslmode=require; override
# with DB_SSLMODE=disable for a local Postgres. Local dev uses SQLite
# (development.py); no MySQL driver is installed.
_DB_ENGINE = env('DB_ENGINE', default='django.db.backends.postgresql')
if 'postgresql' in _DB_ENGINE or 'postgres' in _DB_ENGINE:
    _DB_OPTIONS = {
        'sslmode': env('DB_SSLMODE', default='require'),
        # TCP keepalives: a connection the network or the pooler dropped while
        # idle is noticed by the operating system instead of on the next query.
        'keepalives': 1,
        'keepalives_idle': 30,
        'keepalives_interval': 10,
        'keepalives_count': 3,
    }
else:
    _DB_OPTIONS = {}
DATABASES = {
    'default': {
        'ENGINE': _DB_ENGINE,
        'NAME': env('DB_NAME'),
        'USER': env('DB_USER', default=''),
        'PASSWORD': env('DB_PASSWORD', default=''),
        'HOST': env('DB_HOST', default='localhost'),
        'PORT': env('DB_PORT', default='5432'),
        # Persistent DB connections (seconds). Safe with Supabase's SESSION-mode
        # pooler on port 5432 (each Django connection maps to one pooler session).
        # If you ever switch to the TRANSACTION-mode pooler (port 6543), set
        # CONN_MAX_AGE=0 and DISABLE_SERVER_SIDE_CURSORS=True — transaction mode
        # can hand each query a different server connection, so persistent
        # connections and server-side cursors both break.
        'CONN_MAX_AGE': env.int('CONN_MAX_AGE', default=60),
        # Before a request reuses a persistent connection, check it still works
        # and open a new one if not. Without it, a connection the remote side had
        # closed failed the request: «SSL connection has been closed unexpectedly»
        # (a 500 on /api/v1/core/badges/ on 2026-12-16, a 503 from /healthz on
        # 2026-12-17). The check costs nothing on a fresh connection.
        'CONN_HEALTH_CHECKS': True,
        'OPTIONS': _DB_OPTIONS,
    }
}

# ── AUTH ──────────────────────────────────────────────────
AUTH_USER_MODEL = 'accounts.User'

AUTHENTICATION_BACKENDS = [
    # Axes must come first: it raises on locked-out credentials before any
    # real backend sees them (brute-force protection, IK-SEC C2/C6).
    'axes.backends.AxesStandaloneBackend',
    'django.contrib.auth.backends.ModelBackend',
]

# ── LOGIN LOCKOUT (django-axes) ───────────────────────────
# Counts failures on both the Django admin login and the JWT email/password
# endpoint (simplejwt calls authenticate() with the DRF request). Lockout is
# per username+IP pair, so an attacker can't lock a user out globally and a
# shared school NAT doesn't lock out everyone at once.
# Trust the reverse proxy's client-IP header (see apps/core/client_ip.py).
# MUST stay False unless a proxy that OVERWRITES this header sits in front and
# the app port is not otherwise reachable, or clients can forge their own IP and
# bypass every rate limit. Enabled in the VPS deployment (Caddy sets the header).
TRUST_PROXY_IP_HEADER = env.bool('TRUST_PROXY_IP_HEADER', default=False)
PROXY_IP_HEADER = env('PROXY_IP_HEADER', default='X-Real-IP')

AXES_FAILURE_LIMIT = 5
AXES_COOLOFF_TIME = timedelta(minutes=15)
AXES_LOCKOUT_PARAMETERS = [['username', 'ip_address']]
AXES_RESET_ON_SUCCESS = True

# ── SECURITY HEADERS (IK-SEC C4) ──────────────────────────
# CSP + Permissions-Policy via apps.core.security_headers; policies are
# path-scoped (public/API strict; /admin relaxed for unfold's Alpine.js).
CSP_ENABLED = env.bool('CSP_ENABLED', default=True)
CSP_REPORT_ONLY = env.bool('CSP_REPORT_ONLY', default=False)
SECURE_REFERRER_POLICY = 'strict-origin-when-cross-origin'

# Google OAuth (read by apps/accounts/views.py). Redirect URI MUST end with '/'
# to match the Django route /auth/google/callback/ and Google Cloud Console.
GOOGLE_CLIENT_ID = env('GOOGLE_CLIENT_ID', default='')
GOOGLE_CLIENT_SECRET = env('GOOGLE_CLIENT_SECRET', default='')
GOOGLE_REDIRECT_URI = env('GOOGLE_REDIRECT_URI', default='http://localhost:8000/auth/google/callback/')
# Domains allowed to self-provision a PARENT on first Google login. Empty
# (default) = invite-only: the email must already exist (admin import / guardian
# link / CSV). Example: GOOGLE_AUTO_CREATE_DOMAINS=interlaken.edu.mx
GOOGLE_AUTO_CREATE_DOMAINS = env.list('GOOGLE_AUTO_CREATE_DOMAINS', default=[])
FRONTEND_URL = env('FRONTEND_URL', default='http://localhost:3000')

LOGIN_URL = '/login'
LOGIN_REDIRECT_URL = '/portal/'
LOGOUT_REDIRECT_URL = '/'

# ── PASSWORD POLICY ───────────────────────────────────────
# Every endpoint that accepts a password (self-service reset/activation,
# authenticated set-password, admin-managed family reset) calls
# ``validate_password``. Without this list Django's default is EMPTY, so those
# calls were no-ops and "1234" was an acceptable family password. The stock
# four validators are the floor: 10 characters (the school hands out 16-char
# generated ones), not similar to the account's own email/name, not in the
# 20k-common list, not all digits.
AUTH_PASSWORD_VALIDATORS = [
    {'NAME': 'django.contrib.auth.password_validation.UserAttributeSimilarityValidator'},
    {'NAME': 'django.contrib.auth.password_validation.MinimumLengthValidator',
     'OPTIONS': {'min_length': 10}},
    {'NAME': 'django.contrib.auth.password_validation.CommonPasswordValidator'},
    {'NAME': 'django.contrib.auth.password_validation.NumericPasswordValidator'},
]

# ── REST FRAMEWORK ────────────────────────────────────────
REST_FRAMEWORK = {
    'DEFAULT_AUTHENTICATION_CLASSES': [
        # SimpleJWT's bearer JWT plus the «Cree su contraseña» gate: an account
        # with a temporary password gets 403 password_change_required.
        'apps.accounts.authentication.JWTAuthentication',
    ],
    'DEFAULT_PERMISSION_CLASSES': [
        'rest_framework.permissions.IsAuthenticated',
    ],
    # Data Ops C1: NO implicit backends. The implicit OrderingFilter used to run
    # after apps.core.ordering.apply_ordering, accept any serializer field and
    # drop the -pk tiebreak; SearchFilter gave every list a different param.
    # Lists opt in through apps.core.listing.AdminListMixin (q, whitelisted
    # ordering, FilterSet) instead.
    'DEFAULT_FILTER_BACKENDS': [],
    'DEFAULT_PAGINATION_CLASS': 'apps.core.listing.ListPagination',
    'PAGE_SIZE': 20,
    'DEFAULT_RENDERER_CLASSES': [
        'rest_framework.renderers.JSONRenderer',
    ],
    # JSON bodies must be objects: a top-level array was a 500 (request.data.get).
    'DEFAULT_PARSER_CLASSES': [
        'apps.core.parsers.ObjectJSONParser',
        'rest_framework.parsers.FormParser',
        'rest_framework.parsers.MultiPartParser',
    ],
    'DEFAULT_SCHEMA_CLASS': 'drf_spectacular.openapi.AutoSchema',
    # Keeps DRF's {detail} / field-dict shapes, converts Django ValidationError
    # to a 400 and folds any stray {'error': ...} body into {'detail'}.
    'EXCEPTION_HANDLER': 'apps.core.exceptions.handler',
    # Scoped throttles for money-initiation endpoints (per-user; anonymous
    # abuse-prone public forms are covered by django-ratelimit decorators).
    # Views opt in with apps.core.throttling.SharedScopedRateThrottle, which
    # counts in the shared 'ratelimit' cache alias in production and honours
    # RATELIMIT_ENABLE=False so the test suite isn't throttled by default.
    'DEFAULT_THROTTLE_RATES': {
        'payment-initiate': '10/min',
        # Admin-managed family password reset: a front-desk admin resets a
        # handful per minute; the ceiling blunts scripted mass-rewriting of
        # every family credential from one compromised admin session.
        'admin-set-password': '20/min',
        # Data Ops round: every export, import and bulk action (and the
        # sync-roster pass) runs inside one request (no workers), so the
        # ceilings bound how much synchronous work one admin session can queue
        # on the 3 gunicorn workers.
        'admin-export': '30/min',
        'admin-import': '10/min',
        'admin-bulk': '30/min',
        # Family portal downloads (Pagos, movimientos de cafetería), per user:
        # one family session cannot queue export work on the workers either.
        'portal-export': '30/min',
    },
}

SPECTACULAR_SETTINGS = {
    'TITLE': 'Colegio Interlaken API',
    'DESCRIPTION': 'REST API del portal escolar: admisiones, cafetería, '
                   'reservas de visitas, portal y legal (colegiaturas: próximamente).',
    'VERSION': '1.0.0',
    'SERVE_INCLUDE_SCHEMA': False,
    'SCHEMA_PATH_PREFIX': '/api/v1',
}

SIMPLE_JWT = {
    # Access token is short-lived and kept in memory on the client (never in
    # localStorage); the httpOnly refresh cookie mints a fresh one silently.
    'ACCESS_TOKEN_LIFETIME': timedelta(minutes=15),
    'REFRESH_TOKEN_LIFETIME': timedelta(days=7),
    'ROTATE_REFRESH_TOKENS': True,
    'BLACKLIST_AFTER_ROTATION': True,
    'AUTH_HEADER_TYPES': ('Bearer',),
}

# ── AUTH COOKIES (httpOnly refresh + double-submit CSRF) ───
# The refresh token lives ONLY in an httpOnly cookie (never readable by JS, never
# in a URL). A second, JS-readable CSRF cookie is echoed back in the X-CSRF-Token
# header on refresh/logout (double-submit) so a cross-site page can't drive them.
# See AUTH.md.
AUTH_REFRESH_COOKIE = env('AUTH_REFRESH_COOKIE', default='interlaken_refresh')
AUTH_CSRF_COOKIE = env('AUTH_CSRF_COOKIE', default='interlaken_csrf')
AUTH_COOKIE_SECURE = env.bool('AUTH_COOKIE_SECURE', default=not env.bool('DEBUG', default=False))
AUTH_COOKIE_SAMESITE = env('AUTH_COOKIE_SAMESITE', default='Lax')
AUTH_COOKIE_DOMAIN = env('AUTH_COOKIE_DOMAIN', default=None)
AUTH_COOKIE_PATH = env('AUTH_COOKIE_PATH', default='/')

# ── FIELD ENCRYPTION (at-rest, e.g. medical data — IK-LEGAL B4) ───
# Dedicated Fernet key (urlsafe base64, 32 bytes). If blank, derived from
# SECRET_KEY (dev/test). Set a real key in prod; see apps/core/fields.py.
FIELD_ENCRYPTION_KEY = env('FIELD_ENCRYPTION_KEY', default='')

# ── CORS ──────────────────────────────────────────────────
CORS_ALLOWED_ORIGINS = env.list('CORS_ALLOWED_ORIGINS', default=['http://localhost:5173'])
CORS_ALLOW_CREDENTIALS = True
# The card top-up start endpoints honour ``Idempotency-Key`` (payments.idempotency).
CORS_ALLOW_HEADERS = (*default_headers, 'idempotency-key')

# HTTPS origins Django trusts for unsafe (POST) requests — needed by the Django
# admin form on the deployed domain (the same-origin SPA + JWT API don't need
# it). Comma-separated, full scheme, e.g. https://interlaken.edu.mx
CSRF_TRUSTED_ORIGINS = env.list('CSRF_TRUSTED_ORIGINS', default=[])

# ── STATIC & MEDIA ────────────────────────────────────────
STATIC_URL = '/static/'
STATIC_ROOT = BASE_DIR / 'staticfiles'
STATICFILES_DIRS = [BASE_DIR / 'static']
# Django 5.1 REMOVED STATICFILES_STORAGE and DEFAULT_FILE_STORAGE. On Django 6.1
# both names are silently INERT -- Django ignores unknown settings, so assigning
# them looks correct, raises nothing, and does nothing. The STORAGES dict is the
# only way to select a backend. (This is exactly how the S3 media backend below
# sat dead while uploaded documents went to the container's ephemeral disk.)
STORAGES = {
    'default': {'BACKEND': 'django.core.files.storage.FileSystemStorage'},
    'staticfiles': {'BACKEND': 'whitenoise.storage.CompressedManifestStaticFilesStorage'},
}

MEDIA_URL = env('MEDIA_URL', default='/media/')
MEDIA_ROOT = env('MEDIA_ROOT', default=str(BASE_DIR / 'media'))

# ── OBJECT STORAGE FOR MEDIA (uploaded documents) ─────────
# The container filesystem is EPHEMERAL — anything written to MEDIA_ROOT
# (admissions documents: birth certificates, CURP, proof of address — legally
# retained, ARCO-scoped) is wiped on every deploy/restart/spin-down. Set the
# S3-compatible env vars below to store uploads in durable object storage.
# Supabase Storage is S3-compatible: create a PRIVATE bucket + S3 access keys in
# the Supabase dashboard (Storage → S3 Connection) and point AWS_S3_ENDPOINT_URL
# at https://<project-ref>.supabase.co/storage/v1/s3. Empty bucket name → local
# disk (dev/test/CI). Files stay private; DocumentDownloadView proxies them
# behind the existing role + MEDICAL_DATA consent checks.
AWS_STORAGE_BUCKET_NAME = env('AWS_STORAGE_BUCKET_NAME', default='')
if AWS_STORAGE_BUCKET_NAME:
    STORAGES['default'] = {'BACKEND': 'storages.backends.s3boto3.S3Boto3Storage'}
    AWS_ACCESS_KEY_ID = env('AWS_ACCESS_KEY_ID', default='')
    AWS_SECRET_ACCESS_KEY = env('AWS_SECRET_ACCESS_KEY', default='')
    AWS_S3_ENDPOINT_URL = env('AWS_S3_ENDPOINT_URL', default='')
    AWS_S3_REGION_NAME = env('AWS_S3_REGION_NAME', default='')
    # Custom S3-compatible endpoints (Supabase / MinIO) need path-style addressing.
    AWS_S3_ADDRESSING_STYLE = env('AWS_S3_ADDRESSING_STYLE', default='path')
    AWS_DEFAULT_ACL = None            # rely on the bucket's private policy
    AWS_S3_FILE_OVERWRITE = False     # never clobber a same-named upload
    AWS_QUERYSTRING_AUTH = True       # signed, expiring URLs for private objects
    AWS_QUERYSTRING_EXPIRE = env.int('AWS_QUERYSTRING_EXPIRE', default=3600)

# ── OFF-SITE DATABASE BACKUPS (dedicated, private) ────────
# deploy/backup-db.sh encrypts each nightly dump to deploy/backup-public-key.asc
# and `manage.py offsite_backup` uploads ONLY that ciphertext to this bucket.
# A bucket of its own on purpose, never the media bucket above (AWS_*): the
# site serves media, so that bucket may be public. Nothing here falls back to
# AWS_* or to default_storage (apps/core/backup_storage.py). Empty bucket = no
# bucket copy; the console then looks for the GitHub copy (below). Setup
# (Cloudflare R2 or Backblaze B2): docs/DEPLOY_HOSTINGER_VPS.md, "Off-site copy".
BACKUP_S3_BUCKET = env('BACKUP_S3_BUCKET', default='')
BACKUP_S3_ENDPOINT_URL = env('BACKUP_S3_ENDPOINT_URL', default='')
BACKUP_S3_ACCESS_KEY_ID = env('BACKUP_S3_ACCESS_KEY_ID', default='')
BACKUP_S3_SECRET_ACCESS_KEY = env('BACKUP_S3_SECRET_ACCESS_KEY', default='')
BACKUP_S3_REGION = env('BACKUP_S3_REGION', default='')
BACKUP_S3_PREFIX = env('BACKUP_S3_PREFIX', default='interlaken-db')
# Encrypted dumps kept in the bucket (newest by name); older ones are deleted.
BACKUP_S3_KEEP = env.int('BACKUP_S3_KEEP', default=30)
# The encrypted daily copy GitHub Actions makes (.github/workflows/db-backup.yml).
# «Estado del sistema» asks GitHub for the newest one (apps/core/offsite_github.py).
# Empty = do not ask (tests, development); production names the repository. The
# token is needed only for a private repository: fine-grained, read-only
# "Actions" on that one repository.
BACKUP_GITHUB_REPO = env('BACKUP_GITHUB_REPO', default='')
BACKUP_GITHUB_TOKEN = env('BACKUP_GITHUB_TOKEN', default='')

# ── EMAIL ─────────────────────────────────────────────────
# Env-driven so the documented EMAIL_BACKEND key works (development.py still
# forces the console backend locally).
EMAIL_BACKEND = env('EMAIL_BACKEND', default='django.core.mail.backends.smtp.EmailBackend')
EMAIL_HOST = env('EMAIL_HOST', default='localhost')
EMAIL_PORT = env.int('EMAIL_PORT', default=587)
EMAIL_USE_TLS = env.bool('EMAIL_USE_TLS', default=True)
EMAIL_HOST_USER = env('EMAIL_HOST_USER', default='')
EMAIL_HOST_PASSWORD = env('EMAIL_HOST_PASSWORD', default='')
DEFAULT_FROM_EMAIL = env('DEFAULT_FROM_EMAIL', default='noreply@interlaken.edu.mx')
# Seconds before an SMTP connect/read gives up. Without it a hung mail server
# blocks the caller for good: a publish request inside a 60 s gunicorn worker,
# or the dispatcher holding a notification's row lock.
EMAIL_TIMEOUT = env.int('EMAIL_TIMEOUT', default=10)

# ── WEB PUSH (VAPID) ──────────────────────────────────────
# Inert until keys are set. Generate once (see apps/portal/push.py docstring);
# the public key is also exposed to the SPA as VITE_VAPID_PUBLIC_KEY.
VAPID_PUBLIC_KEY = env('VAPID_PUBLIC_KEY', default='')
VAPID_PRIVATE_KEY = env('VAPID_PRIVATE_KEY', default='')
VAPID_ADMIN_EMAIL = env('VAPID_ADMIN_EMAIL', default='info@interlaken.com.mx')
# Seconds per push-service request (same reason as EMAIL_TIMEOUT).
WEBPUSH_TIMEOUT = env.int('WEBPUSH_TIMEOUT', default=5)

# ── SCHOOL MAILBOXES ──────────────────────────────────────
# interlaken.edu.mx has NO MX records: it can send (noreply@) but never receive.
# Every human-monitored inbox lives on interlaken.com.mx (addresses given by the
# school, 2026-08-21). Per-feature so replies land with the right team.
CONTACT_EMAIL = env('CONTACT_EMAIL', default='info@interlaken.com.mx')          # contacto / general
ADMISSIONS_EMAIL = env('ADMISSIONS_EMAIL', default=CONTACT_EMAIL)               # pre-registro, inscripción, visitas
BILLING_EMAIL = env('BILLING_EMAIL', default='facturas@interlaken.com.mx')      # facturación (CFDI)
# Buzón del formulario «Envíenos un mensaje» de /contacto (bitácora 13/10/2026, ref. 3).
CONTACT_FORM_EMAIL = env('CONTACT_FORM_EMAIL', default='pmaya@interlaken.com.mx')
PRIVACY_EMAIL = env('PRIVACY_EMAIL', default='privacidad@interlaken.com.mx')  # ARCO intake (docs/RETENTION.md)
SUPPORT_EMAIL = env('SUPPORT_EMAIL', default=CONTACT_EMAIL)                     # portal access / passwords
OPS_EMAIL = env('OPS_EMAIL', default='sistemas@interlaken.com.mx')             # delivery failures, cron alerts
# A notification is retried by the dispatcher until this many attempts failed.
NOTIFICATION_MAX_ATTEMPTS = env.int('NOTIFICATION_MAX_ATTEMPTS', default=3)

# ── LOYVERSE ──────────────────────────────────────────────
LOYVERSE_API_TOKEN = env('LOYVERSE_API_TOKEN', default='')
LOYVERSE_BASE_URL = 'https://api.loyverse.com/v1.0'
# Go-live watermark for cafeteria purchase polling. On the FIRST sync_purchases run
# (no purchases recorded yet) the poll starts here instead of backfilling all
# history — opening balances are seeded from Loyverse points, which already include
# past spend, so a backfill would double-debit. Set to the go-live moment as an
# ISO-8601 datetime (e.g. 2026-08-01T00:00:00Z); blank → start from "now".
CAFETERIA_SYNC_PURCHASES_SINCE = env('CAFETERIA_SYNC_PURCHASES_SINCE', default='')
# Shared secret guarding the near-real-time Loyverse receipts webhook. Sent by
# Loyverse in the X-Webhook-Token header; blank disables the endpoint (fail-closed),
# so the ~10-min poll stays the fallback until this is configured.
LOYVERSE_WEBHOOK_SECRET = env('LOYVERSE_WEBHOOK_SECRET', default='')
# When True, per-purchase cafeteria alerts are suppressed in favour of a single
# daily/weekly spending digest (send_spending_digest cron). Default False keeps
# the immediate per-purchase notification behaviour.
CAFETERIA_PURCHASE_DIGEST = env.bool('CAFETERIA_PURCHASE_DIGEST', default=False)
# When an online (card) top-up reaches the wallet. Until 2026-11-21 staff
# loaded every online top-up into the POS by hand (spec R1 said Loyverse points
# could not be written; a live test that day proved they can, see
# CAFETERIA_TOPUP_LOYVERSE_PUSH below). ``scheduled`` (the school's rule since 2026-10-18): a paid top-up waits
# as «pagada, por aplicar» and the wallet is credited only once the money is
# in the POS (staff load it at CAFETERIA_TOPUP_APPLY_TIME every school day, or
# right away when a family sends its comprobante by WhatsApp), so the portal
# never shows money the cashier does not have. ``instant``: credit on payment
# and load the POS afterwards (the behaviour before that date).
CAFETERIA_TOPUP_APPLY_MODE = env('CAFETERIA_TOPUP_APPLY_MODE', default='scheduled')
# Daily POS load time (HH:MM, school time zone) promised to families.
CAFETERIA_TOPUP_APPLY_TIME = env('CAFETERIA_TOPUP_APPLY_TIME', default='07:30')
# A payment made at least this many minutes before the load time on a school
# day goes into that same morning's load; later ones wait for the next one.
CAFETERIA_TOPUP_APPLY_CUTOFF_MINUTES = env.int('CAFETERIA_TOPUP_APPLY_CUTOFF_MINUTES', default=30)
# School WhatsApp (10-digit Mexican number) where families send the
# comprobante when the top-up must be applied the same day.
CAFETERIA_TOPUP_WHATSAPP = env('CAFETERIA_TOPUP_WHATSAPP', default='5553791188')
# The app writes a paid card top-up straight into the student's Loyverse
# points, so nobody types it into the POS (apps/cafeteria/loyverse_push.py).
# ``off`` (default): nothing is written, the scheduled flow above is unchanged.
# ``verified``: written as soon as the approval is verified in MultiCobros.
# ``instant``: written on approval when the amount is at most
# CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX; larger ones wait for the verification.
# Only with PAYMENTS_LIVE=true, never for a Payworks simulation.
CAFETERIA_TOPUP_LOYVERSE_PUSH = env('CAFETERIA_TOPUP_LOYVERSE_PUSH', default='off')
# ``instant`` mode: the largest approval written before it is verified (MXN).
# Equal to the top-up maximum (school, 2026-11-22): every card top-up loads at once.
CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX = env('CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX', default='1000')
# The largest single cafetería top-up a family or staff member may pay (MXN).
# School, 2026-11-22: $1,000 (was $2,000). The form reads it from
# /payments/availability/ (``max_amount``) and the top-up endpoint enforces it.
CAFETERIA_TOPUP_MAX = env('CAFETERIA_TOPUP_MAX', default='1000')
# The largest total of ONE card payment for several children (MXN, D3 review
# 2026-12-02; the owner may change it). Each child still follows
# CAFETERIA_TOPUP_MAX.
CAFETERIA_TOPUP_GROUP_MAX = env('CAFETERIA_TOPUP_GROUP_MAX', default='2000')

# ── PAYMENTS ──────────────────────────────────────────────
# Banorte "Ventana de Comercio Electrónico Cifrada" is the only gateway
# (docs/BANORTE-INTEGRATION.md). Card data never reaches this server: the
# parent pays inside Banorte's lightbox and we decrypt the result.

# Master live switch. true → every checkout is sent with mode=PRD (real money)
# and a checkout refuses to open unless the configuration below is complete.
# false → Payworks simulation (BANORTE_MODE) or, with no credentials at all,
# the local /pago/simulado mock.
PAYMENTS_LIVE = env.bool('PAYMENTS_LIVE', default=False)

# Public origin of this Django API (set by deploy/docker-compose.yml).
BACKEND_URL = env('BACKEND_URL', default='')

# Afiliación (7 digits), the Nick of the Payworks "usuario de motor" and its password
# (created in MultiCobros → Usuarios), and the terminal id Banorte assigned.
BANORTE_MERCHANT_ID = env('BANORTE_MERCHANT_ID', default='')
BANORTE_USER = env('BANORTE_USER', default='')
BANORTE_PASSWORD = env('BANORTE_PASSWORD', default='')
BANORTE_TERMINAL_ID = env('BANORTE_TERMINAL_ID', default='')
# Shown on the lightbox and the card statement context (max 25 / 40 chars).
BANORTE_MERCHANT_NAME = env('BANORTE_MERCHANT_NAME', default='Colegio Interlaken')
BANORTE_MERCHANT_CITY = env('BANORTE_MERCHANT_CITY', default='')
# Payworks simulation used while PAYMENTS_LIVE=false: AUT (always approves),
# DEC (always declines) or RND (random). PRD is ignored unless live.
BANORTE_MODE = env('BANORTE_MODE', default='AUT')
# Banorte's yearly merchant certificate (renewed the first week of March):
# a path to the .cer file, or its Base64 body on one line in BANORTE_CERT.
BANORTE_CERT_PATH = env('BANORTE_CERT_PATH', default='')
BANORTE_CERT = env('BANORTE_CERT', default='')
# Byte offset the Payworks credentials are pushed to inside the encrypted
# JSON (Banorte reuses the AES keystream for its answer; see banorte_crypto).
BANORTE_CREDENTIAL_OFFSET = env.int('BANORTE_CREDENTIAL_OFFSET', default=2048)
BANORTE_SCRIPT_BASE = env('BANORTE_SCRIPT_BASE',
                          default='https://multicobros.banorte.com/orquestador')
BANORTE_LIGHTBOX_ENV = env('BANORTE_LIGHTBOX_ENV', default='pro')
# While PAYMENTS_LIVE=false a deployed server runs Banorte's simulation (every
# card approved), so only these accounts (comma-separated emails) may pay
# online there; everyone else sees "pago en caja". Ignored once live.
PAYMENTS_TEST_EMAILS = env.list('PAYMENTS_TEST_EMAILS', default=[])
# With PAYMENTS_LIVE=true, card payment stays limited to PAYMENTS_TEST_EMAILS
# (real charges: Banorte's certification payments) until this is true. Set it
# only after Banorte's certification letter: it opens card payment to every family.
PAYMENTS_OPEN_TO_ALL = env.bool('PAYMENTS_OPEN_TO_ALL', default=False)
# A gentle notice to a family that left a card top-up unfinished (closed the
# bank's window, let it expire): once, some time later, «no se completó, no se
# realizó ningún cargo». OFF until the school decides families should get it
# (apps/payments/reminders.py; preview with remind_unfinished_payments --dry-run).
UNFINISHED_PAYMENT_REMINDERS = env.bool('UNFINISHED_PAYMENT_REMINDERS', default=False)

# ── GOOGLE CALENDAR ───────────────────────────────────────
# Server-side calendar writes for confirmed bookings use a *service account*
# (NOT the OAuth login client). Both empty → calendar integration is a no-op and
# bookings still succeed (fail-soft, picked up later by `manage.py sync_calendar`).
# Setup: docs/GOOGLE_CALENDAR.md. Never commit the key file: GOOGLE_CALENDAR_SA_KEY
# is the PATH of the JSON key (in production /run/secrets/interlaken/google-calendar.json,
# mounted from deploy/secrets/), and GOOGLE_CALENDAR_ID the calendar's id
# (…@group.calendar.google.com), not the sign-in client's id or secret.
GOOGLE_CALENDAR_ID = env('GOOGLE_CALENDAR_ID', default='')
GOOGLE_CALENDAR_SA_KEY = env('GOOGLE_CALENDAR_SA_KEY', default='')
# Add the family as an attendee, so Google emails them its own invite. Off by
# default: families already get the school's confirmation email with an .ics,
# and a service account without domain-wide delegation may not invite anyone
# (the call fails first and is retried without the family).
GOOGLE_CALENDAR_INVITE_FAMILY = env.bool('GOOGLE_CALENDAR_INVITE_FAMILY', default=False)

# ── WHATSAPP ──────────────────────────────────────────────
# Tier 1 (deep link): WHATSAPP_NUMBER powers the wa.me "Reservar por WhatsApp"
# button — zero external setup. Tier 2 (conversational Cloud API bot) is behind
# the keys below; all empty → the webhook still verifies signatures and answers
# Meta's handshake, but outbound sends are no-ops (no crash). See
# BOOKING_CALENDAR_SPEC.md §5 for the Meta WABA setup.
WHATSAPP_NUMBER = env('WHATSAPP_NUMBER', default='')
# Meta WhatsApp Business (Cloud API) credentials — Tier 2 self-service booking.
WHATSAPP_TOKEN = env('WHATSAPP_TOKEN', default='')            # permanent/system-user access token
WHATSAPP_PHONE_ID = env('WHATSAPP_PHONE_ID', default='')      # the WABA phone number id
WHATSAPP_VERIFY_TOKEN = env('WHATSAPP_VERIFY_TOKEN', default='')  # GET handshake shared secret
WHATSAPP_APP_SECRET = env('WHATSAPP_APP_SECRET', default='')  # HMAC secret for X-Hub-Signature-256
# Graph API version used for outbound Cloud API calls.
WHATSAPP_API_VERSION = env('WHATSAPP_API_VERSION', default='v19.0')

# ── INTERNATIONALISATION ──────────────────────────────────
LANGUAGE_CODE = 'es-mx'
TIME_ZONE = 'America/Mexico_City'
USE_I18N = True
USE_TZ = True

# ── SECURITY ──────────────────────────────────────────────
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'

# ── ERROR MONITORING (Sentry) ─────────────────────────────
# Fully optional: without SENTRY_DSN set, this block is a no-op and the SDK is
# never even imported. What may leave the server (no request bodies, cookies,
# query strings, IPs, local variables; emails and CURPs masked; user = id only)
# is decided in apps/core/sentry.py. Activation guide: docs/SENTRY.md.
SENTRY_DSN = env('SENTRY_DSN', default='')
if SENTRY_DSN:
    from apps.core.sentry import init_sentry

    init_sentry(
        SENTRY_DSN,
        environment=env('SENTRY_ENVIRONMENT',
                        default='development' if DEBUG else 'production'),
        # Release tag: explicit SENTRY_RELEASE, else the deployed commit, which
        # deploy.sh exports as GIT_SHA and compose passes to the container.
        release=(env('SENTRY_RELEASE', default='')
                 or env('GIT_SHA', default='')
                 or None),
        # env.float('') raises at import: a blank line in .env must mean 0.
        traces_sample_rate=float(env('SENTRY_TRACES_SAMPLE_RATE', default='') or 0.0),
    )

# ── ERROR ALERT EMAILS ────────────────────────────────────
# Comma-separated addresses that get a short, masked email when the live site
# logs an error (a 500, a failed job). Needs no third-party account; empty =
# off. production.py attaches the handler; what it sends and how it is
# throttled is in apps/core/error_alerts.py.
ERROR_ALERT_EMAILS = env.list('ERROR_ALERT_EMAILS', default=[])

# ── CACHE ─────────────────────────────────────────────────
# Per-process in-memory cache. Today it backs the 60s micro-cache on the
# staff analytics endpoint (apps/portal/analytics.py); each gunicorn worker
# keeps its own copy, which is acceptable for short-TTL read-only aggregates.
CACHES = {
    'default': {
        'BACKEND': 'django.core.cache.backends.locmem.LocMemCache',
        'LOCATION': 'interlaken-default',
    }
}

# ── LOGGING ───────────────────────────────────────────────
# Console-only (the container runtime captures stdout). Every record carries the request id
# injected by apps.core.request_id (RequestIDFilter); production.py swaps the
# console handler's formatter to the JSON one for machine-parseable logs.
LOG_LEVEL = env('LOG_LEVEL', default='INFO')
LOGGING = {
    'version': 1,
    'disable_existing_loggers': False,
    'filters': {
        'request_id': {'()': 'apps.core.request_id.RequestIDFilter'},
    },
    'formatters': {
        # Dev: human-readable single line.
        'console': {
            'format': '[{asctime}] {levelname} {name} [rid={request_id}] {message}',
            'style': '{',
        },
        # Prod: one JSON object per line (see production.py).
        'json': {'()': 'apps.core.request_id.JSONFormatter'},
    },
    'handlers': {
        'console': {
            'class': 'logging.StreamHandler',
            'filters': ['request_id'],
            'formatter': 'console',
        },
    },
    'root': {'handlers': ['console'], 'level': LOG_LEVEL},
    'loggers': {
        # 4xx/5xx summaries from Django's request handler.
        'django.request': {'handlers': ['console'], 'level': 'WARNING', 'propagate': False},
        # Project apps log at LOG_LEVEL (cron summaries, webhook processing, …).
        'apps': {'handlers': ['console'], 'level': LOG_LEVEL, 'propagate': False},
    },
}

# ── FILE UPLOAD ───────────────────────────────────────────
FILE_UPLOAD_MAX_MEMORY_SIZE = 10 * 1024 * 1024   # 10 MB (memory-vs-temp threshold)
DATA_UPLOAD_MAX_MEMORY_SIZE = 10 * 1024 * 1024
ALLOWED_DOCUMENT_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx']
# Hard cap on an admissions document upload. The *_MAX_MEMORY_SIZE settings
# above are NOT size limits (Django excludes file fields from DATA_UPLOAD and
# FILE_UPLOAD only picks memory vs temp file), so the upload view must enforce
# this itself — otherwise an invited applicant could fill the disk.
MAX_DOCUMENT_UPLOAD_SIZE = 10 * 1024 * 1024      # 10 MB per file

# ── UNFOLD ADMIN SKIN ─────────────────────────────────────
# django-unfold configuration. Every color below is a project design token
# (docs/DESIGN.md §1 / frontend/tailwind.config.js): the purple `brand` ramp
# drives `primary`, and the cream/line/ink/dark neutrals drive `base` surfaces
# in both light and dark mode. Each stop is annotated with its source token —
# no values exist here that are not already in the token layer.
from django.templatetags.static import static as _static  # noqa: E402
from django.urls import reverse_lazy  # noqa: E402

UNFOLD = {
    'SITE_TITLE': 'Admin · Interlaken',
    'SITE_HEADER': 'Colegio Interlaken',
    'SITE_SUBHEADER': 'Panel de Administración',
    'SITE_URL': '/',
    # Official clock isotipo works on light and dark surfaces alike.
    'SITE_ICON': {
        'light': lambda request: _static('admin/logo-isotipo.png'),
        'dark': lambda request: _static('admin/logo-isotipo.png'),
    },
    'SITE_FAVICONS': [
        {'rel': 'icon', 'sizes': '32x32', 'type': 'image/png',
         'href': lambda request: _static('admin/logo-isotipo.png')},
    ],
    'SHOW_HISTORY': True,
    'SHOW_VIEW_ON_SITE': False,
    'STYLES': [
        # Brand typography (Poppins display / Inter body) — static asset, not a
        # template override; see backend/static/admin/unfold-interlaken.css.
        lambda request: _static('admin/unfold-interlaken.css'),
    ],
    'COLORS': {
        # Purple brand ramp = frontend `brand-*` scale (tailwind.config.js).
        'primary': {
            '50':  '#ede8f7',   # brand-50 / --purple-light
            '100': '#e7e2f7',   # brand-100 / --purple-xlight
            '200': '#d9cff0',   # brand-200
            '300': '#b9a5e0',   # brand-300
            '400': '#8f6fd0',   # brand-400
            '500': '#5e3aad',   # brand-500 / --purple-mid
            '600': '#401a8e',   # brand-600 / --purple (anchor)
            '700': '#37167a',   # brand-700
            '800': '#2c1163',   # brand-800
            '900': '#1f0c47',   # brand-900
            '950': '#1a1035',   # dark-3 (deep brand surface)
        },
        # Neutral/base ramp = cream, line, text and dark-surface tokens.
        'base': {
            '50':  '#FAF9FD',   # cream-2
            '100': '#F5F4FA',   # cream
            '200': '#EEEBF5',   # line-2 / --border-2
            '300': '#ECEAF3',   # line / --border
            # Dark-mode subtle text only (#9A93AE on #0f0a24 = 6.5:1); light mode
            # uses font.subtle-light below. Allow-listed in the parity test.
            '400': '#9A93AE',
            '500': '#6E6885',   # muted / --text-muted
            '600': '#2a2342',   # dark-card
            '700': '#1A1130',   # ink / --text-main
            '800': '#1a1035',   # dark-3
            '900': '#0f0a24',   # dark-2
            '950': '#080516',   # dark
        },
        # Text hierarchy mapped 1:1 to the text tokens.
        'font': {
            'subtle-light': '#6B6482',      # --text-light (AA on white and cream)
            'subtle-dark': 'var(--color-base-400)',
            'default-light': '#6E6885',     # --text-muted
            'default-dark': 'var(--color-base-300)',
            'important-light': '#1A1130',   # --text-main (ink)
            'important-dark': 'var(--color-base-100)',
        },
    },
    # D1: controls use radius-sm (8px), the same as the SPA's buttons and inputs.
    'BORDER_RADIUS': '8px',
    # KPI landing on the admin index (numbers + links only; charts live in the
    # staff dashboard app view). See apps/core/dashboard.py.
    'DASHBOARD_CALLBACK': 'apps.core.dashboard.dashboard_callback',
    # Dev/prod marker: colored label by the user links + tab-title prefix, so a
    # development admin can never be mistaken for production.
    'ENVIRONMENT': 'apps.core.environment.environment_callback',
    'ENVIRONMENT_TITLE_PREFIX': 'apps.core.environment.environment_title_prefix',
    'SIDEBAR': {
        'show_search': True,
        # Plumbing models (JWT token blacklist, sessions, axes) are
        # deliberately NOT listed below, which hides them from the default view.
        'show_all_applications': False,
        'navigation': [
            {
                'items': [
                    {'title': 'Inicio', 'icon': 'home',
                     'link': reverse_lazy('admin:index')},
                ],
            },
            {
                'title': 'Admisiones',
                'separator': True,
                'items': [
                    {'title': 'Pre-registros', 'icon': 'how_to_reg',
                     'badge': 'apps.core.badges.pending_preregistrations',
                     'badge_variant': 'primary',
                     'link': reverse_lazy('admin:admissions_preregistration_changelist')},
                    {'title': 'Inscripciones', 'icon': 'assignment_turned_in',
                     'link': reverse_lazy('admin:admissions_registration_changelist')},
                    {'title': 'Documentos', 'icon': 'folder_open',
                     'badge': 'apps.core.badges.documents_in_review',
                     'badge_variant': 'warning',
                     'link': reverse_lazy('admin:admissions_registrationdocument_changelist')},
                    # Visit slots/bookings are operated in the portal (/admin/visitas);
                    # their Django admin pages are read-only and reachable via search.
                ],
            },
            {
                'title': 'Familias',
                'separator': True,
                'items': [
                    {'title': 'Usuarios', 'icon': 'person',
                     'link': reverse_lazy('admin:accounts_user_changelist')},
                    {'title': 'Alumnos', 'icon': 'school',
                     'link': reverse_lazy('admin:accounts_studentprofile_changelist')},
                    {'title': 'Padres y tutores', 'icon': 'family_restroom',
                     'link': reverse_lazy('admin:accounts_parentprofile_changelist')},
                ],
            },
            {
                # Cafetería money (balances, top-ups, adjustments) is operated
                # only in the portal (/admin/cafeteria). The Django admin keeps
                # read-only ledgers under "Sistema" (see docs/ADMIN-VS-PORTAL.md).
                'title': 'Registros (solo lectura)',
                'separator': True,
                'items': [
                    {'title': 'Pagos en línea', 'icon': 'payments',
                     'link': reverse_lazy('admin:payments_payment_changelist')},
                    {'title': 'Ajustes de saldo', 'icon': 'published_with_changes',
                     'link': reverse_lazy('admin:cafeteria_balanceadjustment_changelist')},
                    {'title': 'Perfiles de Loyverse', 'icon': 'badge',
                     'link': reverse_lazy('admin:cafeteria_loyverseprofile_changelist')},
                ],
            },
            {
                'title': 'Contenido del sitio',
                'separator': True,
                'items': [
                    {'title': 'Ajustes del sitio', 'icon': 'tune',
                     'link': reverse_lazy('admin:content_sitesettings_changelist')},
                ],
            },
            {
                'title': 'Comunicaciones',
                'separator': True,
                'items': [
                    # Comunicados are authored/sent in the portal (/admin/comunicados).
                    {'title': 'Notificaciones', 'icon': 'notifications',
                     'link': reverse_lazy('admin:portal_notification_changelist')},
                    {'title': 'Comentarios (moderación)', 'icon': 'forum',
                     'link': reverse_lazy('admin:portal_announcementcomment_changelist')},
                    {'title': 'Mensajes de contacto', 'icon': 'mail',
                     'badge': 'apps.core.badges.unhandled_contact_messages',
                     'badge_variant': 'primary',
                     'link': reverse_lazy('admin:core_contactmessage_changelist')},
                ],
            },
            {
                'title': 'Legal y consentimientos',
                'separator': True,
                'items': [
                    {'title': 'Aviso de privacidad', 'icon': 'policy',
                     'link': reverse_lazy('admin:legal_privacynoticeversion_changelist')},
                    {'title': 'Consentimientos', 'icon': 'fact_check',
                     'link': reverse_lazy('admin:legal_consentrecord_changelist')},
                    {'title': 'Solicitudes ARCO', 'icon': 'gavel',
                     'badge': 'apps.core.badges.open_arco_requests',
                     'link': reverse_lazy('admin:legal_arcorequest_changelist')},
                ],
            },
            {
                'title': 'Sistema',
                'separator': True,
                'items': [
                    {'title': 'Auditoría', 'icon': 'history',
                     'link': reverse_lazy('admin:core_auditlog_changelist')},
                    {'title': 'Grupos de permisos', 'icon': 'group',
                     'link': reverse_lazy('admin:auth_group_changelist')},
                ],
            },
        ],
    },
}
