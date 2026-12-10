"""
payments/probe.py: the daily probe of Banorte (``manage.py probe_banorte``).

It proves, from the server, as much as can be proven WITHOUT a transaction:

1. ``config``: every Banorte setting is present (``BanorteConfig.missing``).
2. ``certificate``: the merchant certificate loads, is not expired and is not
   within ``warn_days`` of expiring.
3. ``encryption``: the request Banorte would receive for a synthetic one-child
   and several-children payment passes ``check_params`` and is encrypted with
   the configured certificate (``gateways.banorte.dry_run_checkouts``: unsaved
   objects, no database, no network, nothing sent).
4. ``tls``: Banorte's host answers a TLS handshake with a certificate that
   verifies for that name. No HTTP request is made.
5. ``jquery`` and ``lightbox``: the two static script files the family's
   browser loads before the payment window opens answer ``200`` with script
   content. A plain ``GET`` of a public file, exactly what any browser does.

HARD RULE (docs/BANORTE-INTEGRATION.md, section 10): nothing here may create,
authorize, capture, refund or leave pending a transaction, and it never calls
an endpoint that takes a card or an amount. This integration never talks to
Banorte from the server (the result reaches us through the family's browser,
docs sections 1 and 2) and the VCE manual documents only the browser window,
so no live call is known to be safe: the probe stays at reachability,
certificate, configuration and local encryption. The network
side is two functions, ``_tls_handshake`` and ``_get_static``; the second
refuses any path that is not one of ``STATIC_PATHS`` and can only ``GET``.
``test_probe_banorte.py`` holds that line.

A network error never raises: every check turns its own failure into a
result. Timeouts are short (``CONNECT_TIMEOUT``, ``READ_TIMEOUT``) and a
failed network check is tried once more after ``RETRY_PAUSE`` seconds, so one
dropped connection at 06:25 is not an alert.
"""

from __future__ import annotations

import socket
import ssl
import time
from datetime import datetime
from datetime import timezone as dt_timezone
from urllib.parse import urlsplit

import requests
from django.utils import timezone

from apps.core.models import OpsStatus
from apps.core.plurals import count as n_of

from . import ops_alerts
from .gateways.banorte import BanorteConfig, dry_run_checkouts
from .gateways.base import LiveCheckoutNotConfigured
from .health import CERT_WARN_DAYS, PROBE_KEY, is_live

ALERT_KEY = "banorte_probe_alert"
# ``check_banorte --notify`` keeps its "already told them" stamp here.
CONFIG_CHECK_ALERT_KEY = "banorte_check"

CONNECT_TIMEOUT = 5  # seconds
READ_TIMEOUT = 8  # seconds
RETRY_PAUSE = 3  # seconds before the one retry of a failed network check
MAX_BYTES = 64 * 1024  # enough of a script to tell it from an error page

# The files ``BanorteGateway.start_checkout`` hands to the browser
# (``script_url`` and ``jquery_url``); a test keeps the two in step.
LIGHTBOX_PATH = "/lightbox/checkoutV2.js"
JQUERY_PATH = "/resources/js/jquery-3.3.1.js"
STATIC_PATHS = (LIGHTBOX_PATH, JQUERY_PATH)

USER_AGENT = "Mozilla/5.0 (compatible; payments-health-probe/1.0)"

CHECK_LABELS = {
    "config": "Configuración de Banorte",
    "certificate": "Certificado de Banorte",
    "encryption": "Cifrado de una solicitud de prueba",
    "tls": "Conexión segura con Banorte",
    "jquery": "Archivo que prepara la ventana de pago",
    "lightbox": "Ventana de pago de Banorte",
}
LOCAL_CHECKS = ("config", "certificate", "encryption")
NETWORK_CHECKS = ("tls", "jquery", "lightbox")


class ProbeRefused(Exception):
    """The probe was asked for something it must never do."""


def _result(key, ok, detail, *, skipped=False) -> dict:
    return {"key": key, "ok": bool(ok), "detail": str(detail)[:300], "skipped": skipped}


# ── local checks: no network, no database ───────────────────────────────────


def check_config(config: BanorteConfig) -> dict:
    missing = config.missing()
    if not missing:
        return _result("config", True, "Completa.")
    if not is_live():
        # Before go-live a server without credentials uses the mock page.
        return _result(
            "config",
            True,
            "Sin credenciales completas: la recarga usa la página simulada.",
            skipped=True,
        )
    return _result("config", False, "Faltan: " + ", ".join(missing) + ".")


def check_certificate(config: BanorteConfig, warn_days: int = CERT_WARN_DAYS, now=None) -> dict:
    if not (config.cert_raw or config.cert_path):
        live = is_live()
        return _result("certificate", not live, "No hay certificado configurado.", skipped=not live)
    try:
        cert = config.certificate()
    except LiveCheckoutNotConfigured as exc:
        return _result("certificate", False, str(exc))
    now = now or timezone.now()
    days = cert.days_left(now)
    if cert.is_expired(now):
        return _result("certificate", False, f"Venció el {cert.not_after:%d/%m/%Y}.")
    expiry = f"el {cert.not_after:%d/%m/%Y} (en {n_of(days, 'día', 'días')})"
    if days < warn_days:
        return _result("certificate", False, f"Vence {expiry}.")
    return _result("certificate", True, f"Vigente: vence {expiry}.")


def check_encryption(config: BanorteConfig) -> dict:
    if config.missing():
        return _result("encryption", True, "No se probó: configuración incompleta.", skipped=True)
    try:
        problems = dry_run_checkouts(config)
    except Exception as exc:  # noqa: BLE001 (every failure is a finding)
        problems = [f"{type(exc).__name__}"]
    if problems:
        return _result("encryption", False, " | ".join(problems))
    return _result("encryption", True, "Un alumno y varios alumnos: correcto.")


# ── network checks: a handshake and two static files, nothing else ──────────


def static_urls(config: BanorteConfig) -> dict[str, str]:
    """The two script files the browser loads, as ``start_checkout`` builds them."""
    return {
        "jquery": f"{config.script_base}{JQUERY_PATH}",
        "lightbox": f"{config.script_base}{LIGHTBOX_PATH}",
    }


def _tls_handshake(host: str, port: int = 443) -> tuple[str, int | None]:
    """Open a verified TLS connection and close it. Sends no HTTP request.

    Returns ``(protocol, days left on the server certificate)``."""
    context = ssl.create_default_context()
    with socket.create_connection((host, port), timeout=CONNECT_TIMEOUT) as raw:
        with context.wrap_socket(raw, server_hostname=host) as tls:
            protocol = tls.version() or "TLS"
            cert = tls.getpeercert() or {}
    days = None
    if cert.get("notAfter"):
        expires = datetime.fromtimestamp(
            ssl.cert_time_to_seconds(cert["notAfter"]), dt_timezone.utc
        )
        days = (expires - datetime.now(dt_timezone.utc)).days
    return protocol, days


def _get_static(url: str) -> tuple[int, bytes]:
    """``GET`` one of Banorte's public script files. Nothing else can be
    fetched through here: no other path, no query, no body, no redirect."""
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.query or parts.fragment:
        raise ProbeRefused("Solo se consultan archivos públicos por https, sin parámetros.")
    if not parts.path.endswith(STATIC_PATHS):
        raise ProbeRefused(f"La prueba no consulta «{parts.path}».")
    with requests.get(
        url,
        timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
        allow_redirects=False,
        stream=True,
        headers={"User-Agent": USER_AGENT, "Accept": "*/*"},
    ) as response:
        body = b""
        if response.status_code == 200:
            for chunk in response.iter_content(chunk_size=8192):
                body += chunk
                if len(body) >= MAX_BYTES:
                    break
        return response.status_code, body[:MAX_BYTES]


def _network_error(exc: Exception) -> str:
    """A network failure in plain words (never the raw exception text)."""
    if isinstance(exc, ProbeRefused):
        return str(exc)
    if isinstance(exc, (requests.exceptions.Timeout, socket.timeout, TimeoutError)):
        return "Banorte no respondió a tiempo."
    if isinstance(exc, ssl.SSLCertVerificationError):
        return "El certificado de seguridad del sitio de Banorte no se pudo validar."
    if isinstance(exc, (requests.exceptions.SSLError, ssl.SSLError)):
        return "La conexión segura con el sitio de Banorte falló (certificado o cifrado)."
    if isinstance(exc, socket.gaierror):
        return "No se encontró la dirección del sitio de Banorte."
    if isinstance(exc, (requests.exceptions.RequestException, OSError)):
        return "No se pudo conectar con Banorte."
    return f"Error inesperado ({type(exc).__name__})."


def check_tls(config: BanorteConfig) -> dict:
    parts = urlsplit(config.script_base)
    host = parts.hostname or ""
    if parts.scheme != "https" or not host:
        return _result("tls", False, "BANORTE_SCRIPT_BASE debe ser una dirección https.")
    try:
        protocol, days = _tls_handshake(host, parts.port or 443)
    except Exception as exc:  # noqa: BLE001 (a network error never raises)
        return _result("tls", False, f"{host}: {_network_error(exc)}")
    if days is not None and days < 0:
        return _result("tls", False, f"{host}: el certificado del sitio venció.")
    return _result("tls", True, f"{host} responde ({protocol}).")


def check_static(key: str, url: str) -> dict:
    name = urlsplit(url).path.rsplit("/", 1)[-1]
    try:
        status, body = _get_static(url)
    except Exception as exc:  # noqa: BLE001 (a network error never raises)
        return _result(key, False, f"{name}: {_network_error(exc)}")
    if status != 200:
        return _result(key, False, f"{name}: Banorte respondió {status} en lugar de 200.")
    text = body.lstrip()
    if len(text) < 200 or text[:1] == b"<":
        # An error or maintenance page served with 200 is not the script.
        return _result(key, False, f"{name}: la respuesta no es el archivo esperado.")
    return _result(key, True, f"{name} responde.")


def _with_retry(check, *args) -> dict:
    result = check(*args)
    if not result["ok"]:
        time.sleep(RETRY_PAUSE)
        result = check(*args)
    return result


# ── the run, its marker and its alert ───────────────────────────────────────


def run(config: BanorteConfig | None = None, *, warn_days: int = CERT_WARN_DAYS, now=None) -> dict:
    """Run every check. Returns ``{at, ok, checks}``; never raises for a
    network or configuration problem."""
    now = now or timezone.now()
    config = config or BanorteConfig.from_settings()
    checks = []
    for check, args in (
        (check_config, (config,)),
        (check_certificate, (config, warn_days, now)),
        (check_encryption, (config,)),
    ):
        try:
            checks.append(check(*args))
        except Exception as exc:  # noqa: BLE001 (one broken check must not hide the rest)
            key = check.__name__.removeprefix("check_")
            checks.append(_result(key, False, f"Error inesperado ({type(exc).__name__})."))
    checks.append(_with_retry(check_tls, config))
    for key, url in static_urls(config).items():
        checks.append(_with_retry(check_static, key, url))
    return {
        "at": now.isoformat(),
        "ok": all(c["ok"] for c in checks),
        "checks": checks,
    }


def record(result: dict) -> None:
    """Leave the result where «Salud de pagos» reads it (``OpsStatus``)."""
    OpsStatus.set(PROBE_KEY, result)


def failed_checks(result: dict) -> list[dict]:
    return [c for c in result.get("checks", []) if not c["ok"]]


def notify(result: dict) -> str:
    """Email the admins about a failed probe; quiet on success.

    One email when a failure appears or changes, then at most weekly while it
    lasts (``ops_alerts.should_alert``): a long outage is one alert, not one
    per run. A failure of the local checks alone that ``check_banorte
    --notify`` already emailed about is not sent a second time. Returns what
    happened, for the command's output."""
    failed = failed_checks(result)
    if not failed:
        ops_alerts.clear_alert(ALERT_KEY)
        return "ok"
    keys = sorted(c["key"] for c in failed)
    local_only = all(key in LOCAL_CHECKS for key in keys)
    if local_only and (OpsStatus.get(CONFIG_CHECK_ALERT_KEY) or {}).get("alerted_at"):
        return "already alerted by check_banorte"
    fingerprint = ",".join(keys)
    if not ops_alerts.should_alert(ALERT_KEY, fingerprint):
        return "already alerted for this problem"
    lines = "\n".join(f"- {CHECK_LABELS.get(c['key'], c['key'])}: {c['detail']}" for c in failed)
    network = any(key in NETWORK_CHECKS for key in keys)
    body = (
        "La prueba diaria de los pagos con tarjeta (Banorte) encontró un problema. La "
        "prueba no hace ningún cargo ni abre ningún pago: solo revisa que el sitio de "
        "Banorte responda y que la configuración del colegio esté completa.\n\n"
        f"{lines}\n\n"
        + (
            "Si el problema es de conexión puede ser temporal: la prueba se repite cada "
            "mañana y este aviso no se vuelve a enviar mientras el problema sea el mismo. "
            "Si las familias reportan que la ventana de pago no abre, avise a soporte "
            "técnico con este correo.\n\n"
            if network
            else ""
        )
        + "Puede ver el estado actual en Pagos en línea, sección «Salud de pagos». "
        "Mientras tanto las familias pueden recargar en la caja de cafetería."
    )
    sent = ops_alerts.email_admins("Interlaken: la prueba diaria de Banorte falló", body)
    if sent:
        ops_alerts.mark_alerted(ALERT_KEY, fingerprint)
    return f'alert email {"sent" if sent else "NOT sent"} to {sent} admin(s)'
