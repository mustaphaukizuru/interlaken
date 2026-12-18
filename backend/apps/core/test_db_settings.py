"""A persistent database connection the remote side closed must not fail a
request (2026-12-16: a 500 on the sidebar counters; 2026-12-17: a 503 from
/healthz, both «SSL connection has been closed unexpectedly»)."""

import importlib
import os
from unittest import mock


def _production_db(**env):
    """DATABASES['default'] as base settings build it for a Postgres server."""
    values = {
        "DB_ENGINE": "django.db.backends.postgresql",
        "DB_NAME": "x",
        "DB_HOST": "db.example",
        # Pinned: CI's PostgreSQL job sets DB_SSLMODE=disable for its local server.
        "DB_SSLMODE": "require",
        **env,
    }
    with mock.patch.dict(os.environ, values):
        import config.settings.base as base

        try:
            return importlib.reload(base).DATABASES["default"]
        finally:
            importlib.reload(base)


def test_a_reused_connection_is_checked_before_a_request_uses_it():
    db = _production_db()
    assert db["CONN_HEALTH_CHECKS"] is True
    assert db["CONN_MAX_AGE"] == 60


def test_postgres_connections_send_tcp_keepalives():
    opts = _production_db()["OPTIONS"]
    assert opts["keepalives"] == 1 and opts["keepalives_idle"] == 30
    assert opts["sslmode"] == "require"
