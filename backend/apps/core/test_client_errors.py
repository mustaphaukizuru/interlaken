"""Browser error reports (apps/core/client_errors.py): public, small, masked, rate-limited."""

import json
import logging
import time

import pytest
from django.core import mail
from django.test import override_settings

from apps.core import error_alerts, spa
from apps.core.error_alerts import ErrorAlertHandler

URL = "/api/v1/core/client-errors/"

REPORT = {
    "kind": "render",
    "message": "Error: Maximum update depth exceeded.",
    "stack": "Error: Maximum update depth exceeded.\n"
    "    at Bs (https://interlaken.edu.mx/static/assets/index-BqX3f9aL.js:40:1234)\n"
    "    at ht (https://interlaken.edu.mx/static/assets/DataTable-CxErx4nn.js:1:5678)",
    "component_stack": "\n    at ht (https://interlaken.edu.mx/static/assets/DataTable-CxErx4nn.js:1:900)\n"
    "    at ee (https://interlaken.edu.mx/static/assets/AdminStaffUsers-D1PrKw5N.js:1:77)",
    "path": "/admin/usuarios",
    "build": "index-BqX3f9aL.js",
    "viewport": "1381x900@1.25",
    "online": True,
    "user_id": 7,
    "role": "admin",
}


class _Records(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.records: list[logging.LogRecord] = []

    def emit(self, record):
        self.records.append(record)


@pytest.fixture
def records():
    """The `apps` loggers do not propagate, so caplog never sees them: listen on the logger itself."""
    logger = logging.getLogger("apps.core.client_errors")
    handler = _Records()
    previous = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    yield handler.records
    logger.removeHandler(handler)
    logger.setLevel(previous)


def _post(client, body, **extra):
    return client.post(URL, data=json.dumps(body), content_type="application/json", **extra)


@pytest.mark.django_db
def test_a_page_crash_is_logged_as_an_error_with_what_is_needed_to_find_it(client, records):
    response = _post(
        client, REPORT, HTTP_USER_AGENT="Mozilla/5.0 (Windows NT 10.0) Chrome/158.0.0.0"
    )

    assert response.status_code == 204
    assert len(records) == 1
    record = records[0]
    assert record.levelno == logging.ERROR
    text = record.getMessage()
    assert text.startswith(
        "Error en el navegador (render) en /admin/usuarios: Error: Maximum update depth exceeded."
    )
    assert "ventana 1381x900@1.25" in text
    assert "cuenta según el navegador: 7 (admin)" in text
    assert "Chrome/158" in text
    # where it broke, without the site's address or the asset folder
    assert (
        "componentes: at ht (DataTable-CxErx4nn.js:1:900) < at ee (AdminStaffUsers-D1PrKw5N.js:1:77)"
        in text
    )
    assert "https://interlaken.edu.mx" not in text


@pytest.mark.django_db
def test_needs_no_session_and_a_stale_token_does_not_stop_it(client, records):
    response = _post(client, REPORT, HTTP_AUTHORIZATION="Bearer caducado.o.falso")
    assert response.status_code == 204
    assert len(records) == 1


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("kind", "level"),
    [
        ("render", logging.ERROR),
        ("chunk", logging.ERROR),
        ("unhandled", logging.WARNING),
        ("reload", logging.INFO),
    ],
)
def test_only_what_a_person_saw_is_an_error(client, records, kind, level):
    assert _post(client, {**REPORT, "kind": kind}).status_code == 204
    assert records[0].levelno == level


@pytest.mark.django_db
@pytest.mark.parametrize(
    "body",
    [
        {**REPORT, "kind": "otra-cosa"},
        {**REPORT, "kind": None},
        {**REPORT, "message": ""},
        {**REPORT, "message": {"x": 1}},
        {"message": "sin tipo"},
        ["no", "es", "un", "objeto"],
    ],
)
def test_refuses_what_is_not_a_report(client, records, body):
    assert _post(client, body).status_code == 400
    assert records == []


@pytest.mark.django_db
def test_refuses_a_large_body_before_reading_it(client, records):
    response = _post(client, {**REPORT, "stack": "x" * 20_000})
    assert response.status_code == 413
    assert records == []


@pytest.mark.django_db
def test_personal_data_and_secrets_do_not_reach_the_log(client, records):
    response = _post(
        client,
        {
            **REPORT,
            "message": "No se pudo leer ana.perez@gmail.com con CURP PEPA100101HDFRRN09 "
            + "x" * 600,
            "path": "/inscripcion/documentos?rid=5&token=SECRETO#paso",
            "stack": "Error\n    at f (https://interlaken.edu.mx/static/assets/A-1.js:1:1) ana.perez@gmail.com\n"
            + "\n".join(
                f"    at g{i} (https://interlaken.edu.mx/static/assets/B-2.js:1:{i})"
                for i in range(40)
            ),
            "build": "../../etc/passwd",
            "viewport": "<script>",
            "role": "superadmin",
            "user_id": "7; DROP",
        },
    )

    assert response.status_code == 204
    text = records[0].getMessage()
    assert "ana.perez@gmail.com" not in text and "[email]" in text
    assert "PEPA100101HDFRRN09" not in text and "[CURP]" in text
    assert "SECRETO" not in text and "rid=5" not in text
    assert "en /inscripcion/documentos:" in text
    assert "etc/passwd" not in text and "<script>" not in text
    assert "superadmin" not in text and "DROP" not in text
    assert "cuenta según el navegador: sin sesión" in text
    assert "versión desconocida" in text and "ventana ?" in text
    # the message is cut, and so is the stack (8 lines)
    assert "x" * 301 not in text
    assert "g6 " not in text and "g5 " in text


@pytest.mark.django_db
def test_says_whether_the_tab_runs_the_version_being_served(client, records, monkeypatch):
    monkeypatch.setattr(
        spa,
        "_index_html",
        lambda: '<script type="module" src="/static/assets/index-NUEVO.js"></script>',
    )
    _post(client, {**REPORT, "build": "index-NUEVO.js"})
    _post(client, {**REPORT, "build": "index-VIEJO.js"})
    assert "versión actual (index-NUEVO.js)" in records[0].getMessage()
    assert "versión anterior (index-VIEJO.js)" in records[1].getMessage()


@pytest.mark.django_db
def test_is_rate_limited_per_address(client, records, settings):
    # The limiter's clock is frozen for every test (conftest.py): without that
    # this failed in CI on 2026-12-09, when the hour's window ended mid-test.
    settings.RATELIMIT_ENABLE = True
    statuses = [_post(client, {**REPORT, "message": f"Error {i}"}).status_code for i in range(32)]
    assert statuses[:30] == [204] * 30
    assert statuses[30:] == [429, 429]
    assert len(records) == 30


@pytest.mark.django_db
def test_only_post(client):
    assert client.get(URL).status_code == 405


VISITOR_CHUNK = {
    **REPORT,
    "kind": "chunk",
    "message": "ChunkLoadError: No se pudo cargar el código de la página: Importing a module script failed.",
    "path": "/",
    "user_id": None,
    "role": "",
}


@pytest.mark.django_db
def test_one_visitors_failed_download_is_counted_without_an_alarm(client, records):
    """2026-12-27: one iPhone's signal dropped and the maintainers got an email."""
    assert _post(client, VISITOR_CHUNK).status_code == 204
    assert _post(client, VISITOR_CHUNK).status_code == 204
    assert [r.levelno for r in records] == [logging.WARNING, logging.WARNING]
    assert all(r.error_count for r in records)
    assert "fallas de visitantes en la última hora: 2" in records[1].getMessage()


@pytest.mark.django_db
def test_the_third_visitor_failure_within_the_hour_is_an_error_again(client, records):
    for _ in range(3):
        _post(client, VISITOR_CHUNK)
    assert [r.levelno for r in records] == [logging.WARNING, logging.WARNING, logging.ERROR]
    assert any("Es la falla número 3" in line for line in records[2].alert_lines)


@pytest.mark.django_db
def test_a_signed_in_persons_failed_download_is_an_error_at_once(client, records):
    assert _post(client, {**VISITOR_CHUNK, "user_id": 7, "role": "parent"}).status_code == 204
    assert records[0].levelno == logging.ERROR
    assert "fallas de visitantes" not in records[0].getMessage()


@pytest.mark.django_db
def test_without_a_count_a_visitor_failure_alerts_rather_than_stays_silent(client, records, monkeypatch):
    from django.core.cache import cache

    def broken(*_a, **_k):
        raise RuntimeError("sin caché")

    monkeypatch.setattr(cache, "incr", broken)
    _post(client, VISITOR_CHUNK)
    assert records[0].levelno == logging.ERROR


# ── the email ──────────────────────────────────────────────────────────────


class _SyncThread:
    def __init__(self, target, args=(), **_kwargs):
        self._target, self._args = target, args

    def start(self):
        self._target(*self._args)


@pytest.fixture
def alerts(monkeypatch):
    """The alert handler on the reports' logger, sending on the test's thread."""
    monkeypatch.setattr(error_alerts.threading, "Thread", _SyncThread)
    logger = logging.getLogger("apps.core.client_errors")
    handler = ErrorAlertHandler(max_per_hour=4)
    logger.addHandler(handler)
    yield handler
    logger.removeHandler(handler)


@pytest.mark.django_db
@override_settings(ERROR_ALERT_EMAILS=["dev@example.com"], FRONTEND_URL="https://interlaken.edu.mx")
def test_a_page_crash_emails_the_maintainers_once_per_error(client, alerts):
    _post(client, REPORT, HTTP_USER_AGENT="Mozilla/5.0 (Windows NT 10.0) Chrome/158.0.0.0")
    # the same error from someone else, somewhere else: no second email
    _post(client, {**REPORT, "path": "/admin/alumnos", "user_id": 9, "viewport": "1536x730@1.25"})
    # what no person saw sends nothing
    _post(client, {**REPORT, "kind": "unhandled", "message": "Error: otro"})
    _post(client, {**REPORT, "kind": "reload", "message": "ChunkLoadError: x"})

    assert len(mail.outbox) == 1
    message = mail.outbox[0]
    assert message.to == ["dev@example.com"]
    assert message.subject == "Interlaken: error en el navegador (render)"
    body = message.body
    assert (
        "Qué falló: Error en el navegador (render) en /admin/usuarios: Error: Maximum update depth exceeded."
        in body
    )
    assert "Página: /admin/usuarios" in body
    assert "Ventana: 1381x900@1.25" in body
    assert "Cuenta (según el navegador): 7 (admin)" in body
    assert "Navegador: Mozilla/5.0 (Windows NT 10.0) Chrome/158.0.0.0" in body
    assert "  at ee (AdminStaffUsers-D1PrKw5N.js:1:77)" in body
    assert "  at ht (DataTable-CxErx4nn.js:1:5678)" in body


@pytest.mark.django_db
@override_settings(ERROR_ALERT_EMAILS=["dev@example.com"])
def test_one_visitors_failed_download_sends_no_email(client, alerts):
    _post(client, VISITOR_CHUNK)
    _post(client, {**VISITOR_CHUNK, "message": "ChunkLoadError: otro archivo"})
    assert mail.outbox == []
    _post(client, VISITOR_CHUNK)
    assert len(mail.outbox) == 1
    assert "Es la falla número 3 de visitantes sin sesión" in mail.outbox[0].body


@pytest.mark.django_db
@override_settings(ERROR_ALERT_EMAILS=["dev@example.com"])
def test_a_flood_of_reports_stops_at_its_own_ceiling(client, alerts):
    for i in range(9):
        _post(client, {**REPORT, "message": f"Error distinto {i}"})
    assert len(mail.outbox) == 4


@override_settings(ERROR_ALERT_EMAILS=["dev@example.com"])
def test_the_reports_ceiling_is_not_the_servers(monkeypatch):
    """Two handlers, two budgets: reports that reach their ceiling leave the server's alerts alone."""
    monkeypatch.setattr(error_alerts.threading, "Thread", _SyncThread)
    reports, server = ErrorAlertHandler(max_per_hour=2), ErrorAlertHandler()

    def record(name, msg):
        r = logging.LogRecord(name, logging.ERROR, __file__, 1, msg, (), None)
        r.request_id = "-"
        return r

    for i in range(6):
        reports.emit(record("apps.core.client_errors", f"Error en el navegador {i}"))
    assert len(mail.outbox) == 2
    server.emit(record("apps.payments", "Banorte no respondió"))
    assert len(mail.outbox) == 3
    assert mail.outbox[-1].subject == "Interlaken: error en el servidor (ERROR)"


def test_production_gives_the_reports_their_own_alert_handler():
    """Read from the file: importing production settings needs the live environment."""
    from pathlib import Path

    source = (Path(__file__).resolve().parents[2] / "config/settings/production.py").read_text(
        encoding="utf-8"
    )
    assert "LOGGING['handlers']['client_error_alert']" in source
    assert "'max_per_hour': 4" in source
    assert "LOGGING['loggers']['apps.core.client_errors']" in source
    assert "'propagate': False" in source


def test_the_limiter_clock_does_not_move_during_a_test():
    """The guard itself: a window cannot end between two requests of one test."""
    import django_ratelimit.core as limiter

    first = limiter.time.time()
    time.sleep(0.01)
    assert limiter.time.time() == first
    assert limiter._get_window("127.0.0.1", 3600) == limiter._get_window("127.0.0.1", 3600)
