"""
Root pytest configuration for the Interlaken backend.

Tests always run against SQLite with the *development* settings module and a set
of throwaway secrets. Environment defaults are established here — before Django
is configured — so the suite runs identically on a developer laptop (where a real
``.env`` exists) and in CI (where it does not). ``setdefault`` never clobbers a
value a developer or CI job has already exported.
"""

import os

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.development")
os.environ.setdefault("SQLITE_LOCAL", "1")
os.environ.setdefault("SECRET_KEY", "test-secret-key-not-for-production")
os.environ.setdefault("DB_NAME", "test_interlaken")
os.environ.setdefault("GOOGLE_CLIENT_ID", "test-client-id.apps.googleusercontent.com")
os.environ.setdefault("GOOGLE_CLIENT_SECRET", "test-client-secret")
# Ensure no test can accidentally reach a real Sentry project.
os.environ.pop("SENTRY_DSN", None)

import time

import pytest
from rest_framework.test import APIClient


class _FrozenLimiterClock:
    """Stand-in for the ``time`` module inside django_ratelimit.core.

    The limiter counts in wall-clock windows (a minute, an hour), each ending
    at its own second. A window that ends while a test runs resets the counter
    and the request the test expects to be refused goes through. It happened
    in CI on 2026-12-09 (apps/core/test_client_errors.py: seven requests before
    the hour's boundary, 25 after, none refused). Six test files switched the
    limiter on without this guard; now every test gets it. A test that needs
    the window to move patches ``django_ratelimit.core.time`` itself, as
    apps/accounts/test_throttle.py does.
    """

    _now = time.time()

    @staticmethod
    def time():
        return _FrozenLimiterClock._now


@pytest.fixture(autouse=True)
def _test_settings(settings, monkeypatch):
    """Neutralise environment-specific settings that would make tests flaky:

    * Rate limiting shares a process-wide cache across tests → disable it so
      repeated hits to login/webhook endpoints don't bleed into each other.
      (RATELIMIT_ENABLE=False also disables the DRF SharedScopedRateThrottle.)
    * The LocMem cache outlives each test's DB rollback → clear it so the
      public micro-caches (availability, open-school, legal notice, settings)
      never serve one test's data to the next.
    * Login lockout (django-axes) would trip on tests that intentionally send
      wrong credentials → disable globally; the dedicated lockout tests
      re-enable it with override_settings.
    * The manifest static-files storage raises on any missing asset; use the
      plain storage so views that render templates don't blow up in CI.
    * The rate limiter's clock is frozen (``_FrozenLimiterClock``), so a test
      that switches the limiter on never straddles the end of a window.
    * A developer's ``.env`` carries the REAL Loyverse token. Blank it so an
      unmocked call raises LoyverseError here exactly as it does in CI, instead
      of silently succeeding against the school's live POS account (which is
      how a suite went green locally and red in CI on 2026-09-16).
    """
    from django.core.cache import cache

    cache.clear()
    monkeypatch.setattr("django_ratelimit.core.time", _FrozenLimiterClock)
    settings.LOYVERSE_API_TOKEN = ""
    # Same for the Banorte merchant credentials: tests that need them set their
    # own fake ones; nothing may ever build a checkout with the real afiliación.
    settings.PAYMENTS_LIVE = False
    settings.PAYMENTS_OPEN_TO_ALL = False
    settings.PAYMENTS_TEST_EMAILS = []
    for name in ("BANORTE_MERCHANT_ID", "BANORTE_USER", "BANORTE_PASSWORD",
                 "BANORTE_TERMINAL_ID", "BANORTE_MERCHANT_CITY", "BANORTE_CERT",
                 "BANORTE_CERT_PATH"):
        setattr(settings, name, "")
    # And the off-site backup bucket: no test may ever reach a real one.
    for name in ("BACKUP_S3_BUCKET", "BACKUP_S3_ENDPOINT_URL", "BACKUP_S3_ACCESS_KEY_ID",
                 "BACKUP_S3_SECRET_ACCESS_KEY", "BACKUP_S3_REGION"):
        setattr(settings, name, "")
    settings.RATELIMIT_ENABLE = False
    settings.AXES_ENABLED = False
    settings.STORAGES = {
        **getattr(settings, "STORAGES", {}),
        "staticfiles": {"BACKEND": "django.contrib.staticfiles.storage.StaticFilesStorage"},
    }


@pytest.fixture
def api_client():
    return APIClient()


@pytest.fixture
def parent_user(db):
    from apps.accounts.models import User

    return User.objects.create_user(
        email="parent@test.mx",
        password="parent-pass-123",
        first_name="Paula",
        last_name="Padre",
        role=User.Role.PARENT,
    )


@pytest.fixture
def admin_user(db):
    from apps.accounts.models import User

    return User.objects.create_user(
        email="admin@test.mx",
        password="admin-pass-123",
        first_name="Ada",
        last_name="Admin",
        role=User.Role.ADMIN,
        is_staff=True,
    )


@pytest.fixture
def student_user(db):
    from apps.accounts.models import User

    return User.objects.create_user(
        email="student@test.mx",
        password="student-pass-123",
        first_name="Sam",
        last_name="Alumno",
        role=User.Role.STUDENT,
    )


@pytest.fixture
def auth_client(api_client, parent_user):
    api_client.force_authenticate(user=parent_user)
    return api_client


@pytest.fixture
def admin_client(api_client, admin_user):
    api_client.force_authenticate(user=admin_user)
    return api_client


@pytest.fixture
def instant_topups(settings):
    """Card top-ups credited on payment (``CAFETERIA_TOPUP_APPLY_MODE='instant'``),
    for tests written against that flow. The default, ``scheduled`` (credit only
    once the POS load is confirmed), is what production runs."""
    settings.CAFETERIA_TOPUP_APPLY_MODE = 'instant'
