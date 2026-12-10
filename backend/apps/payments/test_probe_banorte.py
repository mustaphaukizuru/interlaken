"""``probe_banorte`` (2026-12-10): the daily probe of Banorte.

It proves what can be proven WITHOUT a transaction: configuration, the
merchant certificate, a locally encrypted sample request, a TLS handshake
with Banorte's host and the two static script files the browser loads.

The hard rule held here: nothing the probe does can create, authorize,
capture, refund or leave pending a transaction, and it never calls an
endpoint that takes a card or an amount. The network is always mocked: no
test in this file may reach Banorte (``no_real_network``).
"""

import ast
import re
import socket
import ssl
from datetime import datetime, timedelta
from datetime import timezone as dt_timezone
from io import StringIO
from pathlib import Path

import pytest
import requests
from django.core.management import call_command
from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.accounts.factories import AdminFactory
from apps.cafeteria.models import TopUpRequest
from apps.core.models import OpsStatus
from apps.payments import health, probe
from apps.payments import test_banorte as tb
from apps.payments.models import BanorteCheckout, Payment

banorte = tb.banorte
cert_bundle = tb.cert_bundle

pytestmark = pytest.mark.django_db

BASE = "https://multicobros.banorte.com/orquestador"
JQUERY = f"{BASE}/resources/js/jquery-3.3.1.js"
LIGHTBOX = f"{BASE}/lightbox/checkoutV2.js"
SCRIPT = b"/* script */ var Payment = { startPayment: function (o) { return o; } };" + b" " * 400


class FakeResponse:
    def __init__(self, status=200, body=SCRIPT):
        self.status_code = status
        self._body = body

    def iter_content(self, chunk_size=8192):
        for start in range(0, len(self._body), chunk_size):
            yield self._body[start : start + chunk_size]

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class Net:
    """The mocked network: records every call the probe makes."""

    def __init__(self):
        self.handshakes = []
        self.gets = []
        self.tls = lambda host, port: ("TLSv1.3", 200)
        self.http = lambda url: FakeResponse()

    def handshake(self, host, port=443):
        self.handshakes.append((host, port))
        return self.tls(host, port)

    def get(self, url, **kwargs):
        self.gets.append((url, kwargs))
        return self.http(url)


@pytest.fixture(autouse=True)
def no_real_network(monkeypatch):
    """Whatever a test forgets to mock fails here instead of reaching Banorte."""

    def refuse(*args, **kwargs):
        raise AssertionError("a test tried to open a real network connection")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(probe, "RETRY_PAUSE", 0)


@pytest.fixture
def net(monkeypatch):
    net = Net()
    monkeypatch.setattr(probe, "_tls_handshake", net.handshake)
    monkeypatch.setattr(probe.requests, "get", net.get)
    return net


@pytest.fixture
def live(banorte):
    banorte.PAYMENTS_LIVE = True
    return banorte


def run(*args):
    out = StringIO()
    call_command("probe_banorte", *args, stdout=out)
    return out.getvalue()


def by_key(result):
    return {c["key"]: c for c in result["checks"]}


def failed_keys():
    return [c["key"] for c in OpsStatus.get(health.PROBE_KEY)["checks"] if not c["ok"]]


# ── healthy ──────────────────────────────────────────────────


class TestHealthy:
    def test_every_check_passes_and_the_result_is_recorded(self, live, net, mailoutbox):
        AdminFactory()
        text = run()
        assert "Prueba de Banorte: OK" in text
        marker = OpsStatus.get(health.PROBE_KEY)
        assert marker["ok"] is True
        assert [c["key"] for c in marker["checks"]] == [
            "config",
            "certificate",
            "encryption",
            "tls",
            "jquery",
            "lightbox",
        ]
        assert all(c["ok"] and not c["skipped"] for c in marker["checks"])
        assert datetime.fromisoformat(marker["at"])
        # Quiet on success.
        assert mailoutbox == []
        # What the panel reads.
        status = health.probe_status()
        assert status["state"] == "ok" and status["failed"] == [] and status["stale"] is False

    def test_exactly_what_goes_over_the_network(self, live, net):
        run()
        assert net.handshakes == [("multicobros.banorte.com", 443)]
        assert [url for url, _ in net.gets] == [JQUERY, LIGHTBOX]
        for _, kwargs in net.gets:
            # A plain GET: no body, no parameters, no credentials, no redirect.
            assert set(kwargs) == {"timeout", "allow_redirects", "stream", "headers"}
            assert kwargs["allow_redirects"] is False
            assert kwargs["timeout"] == (probe.CONNECT_TIMEOUT, probe.READ_TIMEOUT)
            assert max(kwargs["timeout"]) <= 10
            assert set(kwargs["headers"]) == {"User-Agent", "Accept"}

    def test_the_files_are_the_ones_the_checkout_hands_to_the_browser(self, live, api_client):
        """``start_checkout`` builds the two URLs; the probe must fetch the same."""
        parent, student = tb._family()
        start = tb._start(api_client, parent, student)
        assert start.status_code == 201, start.data
        checkout = start.data["checkout"]
        urls = probe.static_urls(probe.BanorteConfig.from_settings())
        assert urls == {"jquery": checkout["jquery_url"], "lightbox": checkout["script_url"]}
        assert (urls["jquery"], urls["lightbox"]) == (JQUERY, LIGHTBOX)

    def test_never_prints_or_stores_a_credential(self, live, net):
        text = run() + str(OpsStatus.get(health.PROBE_KEY))
        for secret in ("Ab12$#cd!?", "EJECUCION01", tb.MERCHANT_ID):
            assert secret not in text

    def test_dry_run_records_nothing_and_sends_nothing(self, live, net, mailoutbox):
        AdminFactory()
        net.tls = lambda host, port: (_ for _ in ()).throw(OSError("down"))
        text = run("--dry-run")
        assert "[FALLA] Conexión segura con Banorte" in text
        assert "nothing recorded" in text
        assert OpsStatus.get(health.PROBE_KEY) is None
        assert OpsStatus.get(probe.ALERT_KEY) is None
        assert mailoutbox == []

    def test_before_go_live_without_credentials_the_local_checks_are_skipped(self, net):
        text = run()
        marker = OpsStatus.get(health.PROBE_KEY)
        checks = by_key(marker)
        assert marker["ok"] is True
        assert all(checks[key]["skipped"] for key in probe.LOCAL_CHECKS)
        assert "[omitida] Configuración de Banorte" in text


# ── each kind of failure ─────────────────────────────────────


class TestFailures:
    def test_live_without_configuration(self, settings, net):
        settings.PAYMENTS_LIVE = True
        run()
        assert failed_keys() == ["config", "certificate"]
        detail = by_key(OpsStatus.get(health.PROBE_KEY))["config"]["detail"]
        assert detail.startswith("Faltan: BANORTE_MERCHANT_ID")

    def test_certificate_near_expiry(self, live, net):
        _, _, soon = tb._make_cert(days_valid=10)
        live.BANORTE_CERT = soon.decode()
        run()
        assert failed_keys() == ["certificate"]
        assert "Vence el" in by_key(OpsStatus.get(health.PROBE_KEY))["certificate"]["detail"]
        # A longer warning window is honoured too.
        live.BANORTE_CERT = tb._make_cert(days_valid=40)[2].decode()
        run()
        assert failed_keys() == []
        run("--warn-days", "45")
        assert failed_keys() == ["certificate"]

    def test_expired_certificate(self, live, net):
        _, _, old = tb._make_cert(days_valid=-1, start_days_ago=400)
        live.BANORTE_CERT = old.decode()
        run()
        assert failed_keys() == ["certificate"]
        assert "Venció el" in by_key(OpsStatus.get(health.PROBE_KEY))["certificate"]["detail"]

    def test_unreadable_certificate(self, live, net):
        live.BANORTE_CERT = "esto no es un certificado"
        run()
        assert failed_keys() == ["certificate"]

    def test_parameters_banorte_would_refuse(self, live, net):
        """The 2026-12-03 class of bug: a setting that fails ``check_params``."""
        live.BANORTE_TERMINAL_ID = "12-348"
        run()
        assert failed_keys() == ["encryption"]
        detail = by_key(OpsStatus.get(health.PROBE_KEY))["encryption"]["detail"]
        assert "terminalId" in detail and "12-348" not in detail

    def test_encryption_that_crashes_is_a_finding_not_a_crash(self, live, net, monkeypatch):
        def boom(config):
            raise RuntimeError("secret detail that must not be stored")

        monkeypatch.setattr(probe, "dry_run_checkouts", boom)
        run()
        assert failed_keys() == ["encryption"]
        assert "secret detail" not in str(OpsStatus.get(health.PROBE_KEY))

    def test_host_that_does_not_answer_tls(self, live, net):
        net.tls = lambda host, port: (_ for _ in ()).throw(ConnectionRefusedError("refused"))
        run()
        assert failed_keys() == ["tls"]
        detail = by_key(OpsStatus.get(health.PROBE_KEY))["tls"]["detail"]
        assert detail == "multicobros.banorte.com: No se pudo conectar con Banorte."

    def test_site_certificate_that_does_not_verify(self, live, net):
        net.tls = lambda host, port: (_ for _ in ()).throw(ssl.SSLCertVerificationError("bad"))
        run()
        assert "no se pudo validar" in by_key(OpsStatus.get(health.PROBE_KEY))["tls"]["detail"]
        net.tls = lambda host, port: (_ for _ in ()).throw(ssl.SSLError("handshake failure"))
        run()
        assert "certificado o cifrado" in by_key(OpsStatus.get(health.PROBE_KEY))["tls"]["detail"]
        net.tls = lambda host, port: ("TLSv1.3", -2)
        run()
        assert "venció" in by_key(OpsStatus.get(health.PROBE_KEY))["tls"]["detail"]

    def test_script_that_is_missing(self, live, net):
        net.http = lambda url: FakeResponse(404 if url == LIGHTBOX else 200)
        run()
        assert failed_keys() == ["lightbox"]
        detail = by_key(OpsStatus.get(health.PROBE_KEY))["lightbox"]["detail"]
        assert detail == "checkoutV2.js: Banorte respondió 404 en lugar de 200."

    def test_a_redirect_is_not_followed_and_is_a_failure(self, live, net):
        net.http = lambda url: FakeResponse(302, b"")
        run()
        assert failed_keys() == ["jquery", "lightbox"]

    def test_an_error_page_served_with_200_is_not_the_script(self, live, net):
        page = b"<html><body>Sitio en mantenimiento</body></html>" + b" " * 400
        net.http = lambda url: FakeResponse(200, page if url == JQUERY else SCRIPT)
        run()
        assert failed_keys() == ["jquery"]
        net.http = lambda url: FakeResponse(200, b"")
        run()
        assert failed_keys() == ["jquery", "lightbox"]

    def test_script_base_must_be_https(self, live, net):
        live.BANORTE_SCRIPT_BASE = "http://multicobros.banorte.com/orquestador"
        run()
        assert failed_keys() == ["tls", "jquery", "lightbox"]
        # Refused before any connection.
        assert net.handshakes == [] and net.gets == []

    def test_a_failed_network_check_is_tried_once_more(self, live, net):
        calls = []

        def flaky(url):
            calls.append(url)
            if calls.count(url) == 1 and url == LIGHTBOX:
                raise requests.exceptions.ConnectionError("reset")
            return FakeResponse()

        net.http = flaky
        text = run()
        assert "Prueba de Banorte: OK" in text
        assert calls == [JQUERY, LIGHTBOX, LIGHTBOX]


# ── a network error never raises ─────────────────────────────


RAW = "RAW-ERROR-TEXT host=10.0.0.1"
NETWORK_ERRORS = [
    requests.exceptions.ConnectTimeout(RAW),
    requests.exceptions.ReadTimeout(RAW),
    requests.exceptions.ConnectionError(RAW),
    requests.exceptions.SSLError(RAW),
    requests.exceptions.ChunkedEncodingError(RAW),
    socket.gaierror(RAW),
    TimeoutError(RAW),
    OSError(RAW),
    ssl.SSLError(RAW),
    ValueError(RAW),
]


class TestNetworkErrors:
    @pytest.mark.parametrize("error", NETWORK_ERRORS, ids=lambda e: type(e).__name__)
    def test_no_exception_leaves_the_command(self, live, net, error):
        def fail(*args, **kwargs):
            raise error

        net.tls = fail
        net.http = fail
        text = run()  # must not raise
        assert failed_keys() == ["tls", "jquery", "lightbox"]
        assert "Prueba de Banorte: 3 con falla" in text
        # The raw exception text is never stored: plain words only.
        assert "RAW-ERROR-TEXT" not in str(OpsStatus.get(health.PROBE_KEY)) + text

    def test_the_real_socket_and_requests_layers_fail_softly_too(self, live, monkeypatch):
        """Not through the mocks: ``_tls_handshake`` and ``requests.get`` themselves."""

        def unreachable(*args, **kwargs):
            raise socket.gaierror("no such host")

        monkeypatch.setattr(socket, "create_connection", unreachable)
        monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", unreachable)
        run()
        assert failed_keys() == ["tls", "jquery", "lightbox"]
        detail = by_key(OpsStatus.get(health.PROBE_KEY))["tls"]["detail"]
        assert "No se encontró la dirección" in detail

    def test_timeouts_are_short(self):
        assert probe.CONNECT_TIMEOUT <= 5 and probe.READ_TIMEOUT <= 10

    def test_handshake_reads_the_site_certificate_and_sends_nothing(self, monkeypatch):
        sent = []
        expires = datetime.now(dt_timezone.utc) + timedelta(days=90, hours=1)

        class Tls:
            def version(self):
                return "TLSv1.3"

            def getpeercert(self):
                return {"notAfter": expires.strftime("%b %d %H:%M:%S %Y GMT")}

            def sendall(self, data):
                sent.append(data)

            send = write = sendall

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        class Raw(Tls):
            pass

        class Context:
            def wrap_socket(self, raw, server_hostname):
                assert server_hostname == "multicobros.banorte.com"
                return Tls()

        seen = {}

        def connect(address, timeout):
            seen.update(address=address, timeout=timeout)
            return Raw()

        monkeypatch.setattr(socket, "create_connection", connect)
        monkeypatch.setattr(ssl, "create_default_context", lambda: Context())
        assert probe._tls_handshake("multicobros.banorte.com") == ("TLSv1.3", 90)
        assert seen == {
            "address": ("multicobros.banorte.com", 443),
            "timeout": probe.CONNECT_TIMEOUT,
        }
        assert sent == []


# ── alerts ───────────────────────────────────────────────────


class TestAlerts:
    def _down(self, net):
        net.tls = lambda host, port: (_ for _ in ()).throw(OSError("down"))
        net.http = lambda url: (_ for _ in ()).throw(requests.exceptions.ConnectionError("down"))

    def test_a_long_outage_is_one_alert_then_weekly(self, live, net, mailoutbox):
        AdminFactory(email="direccion@interlaken.test")
        self._down(net)
        for _ in range(5):  # five mornings
            run()
        assert len(mailoutbox) == 1
        mail = mailoutbox[0]
        assert mail.to == ["direccion@interlaken.test"]
        assert "la prueba diaria de Banorte falló" in mail.subject
        assert "Conexión segura con Banorte" in mail.body
        assert "no hace ningún cargo" in mail.body
        assert "Ab12" not in mail.body and "—" not in mail.body

        # Still down a week later: one reminder.
        state = OpsStatus.get(probe.ALERT_KEY)
        old = datetime.now(dt_timezone.utc) - timedelta(days=8)
        OpsStatus.set(probe.ALERT_KEY, {**state, "alerted_at": old.isoformat()})
        run()
        run()
        assert len(mailoutbox) == 2

    def test_a_different_failure_is_a_new_alert(self, live, net, mailoutbox):
        AdminFactory()
        net.http = lambda url: FakeResponse(404 if url == LIGHTBOX else 200)
        run()
        self._down(net)
        run()
        assert len(mailoutbox) == 2

    def test_recovery_is_quiet_and_rearms_the_alert(self, live, net, mailoutbox):
        AdminFactory()
        self._down(net)
        run()
        net.tls = lambda host, port: ("TLSv1.3", 200)
        net.http = lambda url: FakeResponse()
        run()
        assert len(mailoutbox) == 1
        assert OpsStatus.get(probe.ALERT_KEY) == {}
        self._down(net)
        run()
        assert len(mailoutbox) == 2

    def test_without_an_admin_the_alert_stays_due(self, live, net, mailoutbox):
        self._down(net)
        assert "NOT sent" in run()
        AdminFactory()
        run()
        assert len(mailoutbox) == 1

    def test_what_check_banorte_already_emailed_is_not_emailed_twice(self, live, net, mailoutbox):
        AdminFactory()
        _, _, soon = tb._make_cert(days_valid=10)
        live.BANORTE_CERT = soon.decode()
        with pytest.raises(Exception, match="vence en"):
            call_command("check_banorte", "--notify", stdout=StringIO())
        assert len(mailoutbox) == 1
        assert "already alerted by check_banorte" in run()
        assert len(mailoutbox) == 1
        # A network failure on top of it is news.
        self._down(net)
        run()
        assert len(mailoutbox) == 2
        assert "Certificado de Banorte" in mailoutbox[1].body

    def test_a_local_failure_alone_alerts_when_check_banorte_has_not(self, live, net, mailoutbox):
        AdminFactory()
        live.BANORTE_CERT = "esto no es un certificado"
        run()
        assert len(mailoutbox) == 1


# ── the hard rule: no transaction, ever ──────────────────────


def _forbid(monkeypatch, target, name):
    def refuse(*args, **kwargs):
        raise AssertionError(f"the probe reached {name}")

    monkeypatch.setattr(target, name, refuse)


class TestNoTransaction:
    def test_nothing_that_opens_or_settles_a_payment_is_reachable(self, live, monkeypatch):
        """Every door to a transaction is booby-trapped and the wire itself is
        watched (below ``requests``, at the adapter). Then the probe runs
        healthy, failing and in dry run: no door is touched, only GETs for the
        two public files leave, and nothing is written but the probe's markers."""
        from io import BytesIO

        from apps.payments import settlement
        from apps.payments.gateways import banorte as gateway

        AdminFactory()
        _forbid(monkeypatch, gateway.BanorteGateway, "start_checkout")
        _forbid(monkeypatch, gateway, "interpret_result")
        _forbid(monkeypatch, settlement, "settle")
        _forbid(monkeypatch, Payment, "save")
        _forbid(monkeypatch, Payment, "mark_success")
        _forbid(monkeypatch, BanorteCheckout, "save")
        _forbid(monkeypatch, TopUpRequest, "save")
        for verb in ("post", "put", "patch", "delete", "head", "options"):
            _forbid(monkeypatch, requests, verb)
            _forbid(monkeypatch, requests.Session, verb)

        wire, status = [], [200]

        def send(adapter, request, **kwargs):
            wire.append((request.method, request.url, request.body))
            response = requests.Response()
            response.status_code = status[0]
            response.raw = BytesIO(SCRIPT)
            response.url = request.url
            return response

        monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", send)
        monkeypatch.setattr(probe, "_tls_handshake", lambda host, port=443: ("TLSv1.3", 200))

        with CaptureQueriesContext(connection) as queries:
            assert "Prueba de Banorte: OK" in run()
            status[0] = 503
            assert "2 con falla" in run()
            run("--dry-run")
        writes = [
            q["sql"]
            for q in queries
            if q["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
        ]
        assert writes, "the probe records its result"
        # Its own marker row, plus what sending the alert email writes (the
        # school's contact row for the footer and its audit line). Never a
        # payment, a checkout, a top-up or a wallet.
        tables = {
            re.match(r'\s*(?:INSERT INTO|UPDATE|DELETE FROM)\s+"?(\w+)', sql, re.I).group(1)
            for sql in writes
        }
        assert "core_opsstatus" in tables
        assert not [t for t in tables if t.startswith(("payments_", "cafeteria_"))], tables
        assert tables <= {"core_opsstatus", "content_sitesettings", "core_auditlog"}, tables
        assert Payment.objects.count() == 0
        assert BanorteCheckout.objects.count() == 0
        assert TopUpRequest.objects.count() == 0
        # On the wire: GET, no body, the two public files and nothing else.
        assert len(wire) == 2 + 4 + 4  # healthy, then two failing runs tried once more
        assert {method for method, _, _ in wire} == {"GET"}
        assert {body for _, _, body in wire} == {None}
        assert {url for _, url, _ in wire} == {JQUERY, LIGHTBOX}

    def test_only_the_two_public_files_can_be_fetched(self, net):
        for url in (
            f"{BASE}/lightbox/checkoutV2.js?amount=100.00",
            f"{BASE}/lightbox/checkoutV2.js#x",
            f"{BASE}/api/payment",
            f"{BASE}/",
            "https://multicobros.banorte.com/orquestador/pagos",
            "http://multicobros.banorte.com/orquestador/lightbox/checkoutV2.js",
        ):
            with pytest.raises(probe.ProbeRefused):
                probe._get_static(url)
            assert probe.check_static("lightbox", url)["ok"] is False
        assert net.gets == []

    def test_the_source_can_only_get_and_imports_nothing_that_moves_money(self):
        """Static guard: a future edit that adds a POST or imports the checkout
        or the settlement into the probe fails here."""
        root = Path(probe.__file__).resolve().parent
        allowed_imports = {
            "ops_alerts",
            "BanorteConfig",
            "dry_run_checkouts",
            "LiveCheckoutNotConfigured",
            "CERT_WARN_DAYS",
            "PROBE_KEY",
            "is_live",
            "OpsStatus",
            "count",
            "timezone",
            "datetime",
            "urlsplit",
            "BaseCommand",
            "probe",
            "annotations",
        }
        forbidden_names = {
            "start_checkout",
            "BanorteGateway",
            "settle",
            "settlement",
            "mark_success",
            "interpret_result",
            "build_envelope",
            "TopUpRequest",
            "Payment",
            "BanorteCheckout",
            "refund_topup",
            "Session",
        }
        http_verbs = {"post", "put", "patch", "delete", "request", "head", "options"}
        for path in (root / "probe.py", root / "management" / "commands" / "probe_banorte.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom):
                    for alias in node.names:
                        assert alias.name in allowed_imports, f"{path.name} imports {alias.name}"
                elif isinstance(node, ast.Name):
                    assert node.id not in forbidden_names, f"{path.name} uses {node.id}"
                elif isinstance(node, ast.Attribute):
                    assert node.attr not in forbidden_names, f"{path.name} uses .{node.attr}"
                    if isinstance(node.value, ast.Name) and node.value.id == "requests":
                        assert (
                            node.attr not in http_verbs
                        ), f"{path.name} calls requests.{node.attr}"
        # And the one HTTP call is a GET.
        source = (root / "probe.py").read_text(encoding="utf-8")
        assert source.count("requests.get(") == 1
