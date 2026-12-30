"""«Estado del sistema» counts every ERROR the site logs, in plain words and
without personal data (apps/core/error_log.py, 2026-12-17)."""

import logging
import sys
from datetime import datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from apps.core import error_log
from apps.core.models import ErrorEvent

pytestmark = pytest.mark.django_db
NOW = datetime(2026, 12, 17, 18, 56, tzinfo=ZoneInfo("America/Mexico_City"))


def record(name="django.request", exc=None, **extra):
    exc_info = None
    if exc is not None:
        try:
            raise exc
        except type(exc):
            exc_info = sys.exc_info()
    r = logging.LogRecord(
        name, logging.ERROR, __file__, 1, "Fallo para ana@example.com", None, exc_info
    )
    for k, v in extra.items():
        setattr(r, k, v)
    return r


class OperationalError(Exception):
    pass


def test_a_lost_database_connection_reads_in_plain_words():
    req = SimpleNamespace(path="/api/v1/core/badges/")
    source, summary, where, status = error_log.describe(
        record(exc=OperationalError("SSL closed"), request=req, status_code=500)
    )
    assert (source, summary, where, status) == (
        "server",
        "Se perdió la conexión con la base de datos",
        "/api/v1/core/badges/",
        500,
    )


def test_the_health_probe_failing_says_so():
    req = SimpleNamespace(path="/healthz")
    assert (
        error_log.describe(record(request=req, status_code=503))[1]
        == "La revisión automática del sitio falló"
    )


def test_a_browser_report_keeps_only_its_kind_and_page():
    source, summary, where, status = error_log.describe(
        record(
            name="apps.core.client_errors", error_kind="chunk", error_page="/admin/alumnos?q=ana"
        )
    )
    assert (source, summary, where, status) == (
        "browser",
        "Una parte de una página no se descargó",
        "/admin/alumnos",
        None,
    )


def test_a_job_error_names_the_area_not_the_message():
    summary = error_log.describe(record(name="apps.payments.probe"))[1]
    assert summary == "Error en una tarea de Pagos con tarjeta"
    assert "@" not in summary


def test_nothing_personal_is_kept():
    req = SimpleNamespace(path="/admin/alumnos/12")
    error_log.write(
        *error_log.describe(record(exc=ValueError("ana@example.com CURP ABCD"), request=req)), NOW
    )
    event = ErrorEvent.objects.get()
    assert event.summary == "Error del servidor (ValueError)"
    for field in ("summary", "where"):
        assert "ana" not in getattr(event, field).lower()


def test_the_same_error_on_the_same_day_is_one_row_with_a_count():
    item = error_log.describe(record(request=SimpleNamespace(path="/healthz"), status_code=503))
    error_log.write(*item, NOW)
    error_log.write(*item, NOW + timedelta(minutes=5))
    error_log.write(*item, NOW + timedelta(days=1))
    rows = list(ErrorEvent.objects.order_by("day"))
    assert [r.count for r in rows] == [2, 1]
    assert rows[0].last_at == NOW + timedelta(minutes=5)


def test_rows_older_than_thirty_days_go():
    item = error_log.describe(record(request=SimpleNamespace(path="/healthz"), status_code=503))
    error_log.write(*item, NOW - timedelta(days=45))
    error_log.write(*item, NOW)
    assert error_log.purge(NOW) == 1
    assert ErrorEvent.objects.count() == 1


def test_the_handler_never_raises(monkeypatch):
    def boom(_item):
        raise RuntimeError("queue gone")

    monkeypatch.setattr(error_log._writer, "put", boom)
    handler = error_log.ErrorRecordHandler()
    monkeypatch.setattr(handler, "handleError", lambda _r: None)
    handler.emit(record())  # no exception


def test_a_warning_counts_only_when_marked(monkeypatch):
    """A visitor's failed download is a WARNING (no email) but is counted."""
    seen = []
    monkeypatch.setattr(error_log._writer, "put", seen.append)
    handler = error_log.ErrorRecordHandler()
    logger = logging.getLogger("apps.core.client_errors")
    marked = logger.makeRecord(
        logger.name, logging.WARNING, __file__, 1, "Error en el navegador (chunk) en /", None, None,
        extra={"error_kind": "chunk", "error_page": "/", "error_count": True},
    )
    plain = logger.makeRecord(logger.name, logging.WARNING, __file__, 1, "aviso", None, None)
    handler.handle(marked)
    handler.handle(plain)
    assert [item[:3] for item in seen] == [("browser", error_log.BROWSER["chunk"], "/")]


def test_production_counts_server_and_browser_errors():
    """Read from the file, like test_client_errors.py: importing production
    settings needs the live environment, and a module imported earlier in the
    run can hold another state."""
    from pathlib import Path

    source = (Path(__file__).resolve().parents[2] / "config/settings/production.py").read_text(
        encoding="utf-8"
    )
    assert "'class': 'apps.core.error_log.ErrorRecordHandler'" in source
    assert "for _logger in ('django.request', 'apps'):" in source
    assert "'error_record']" in source
    assert "_client['handlers'] = [*_client['handlers'], 'error_record']" in source
