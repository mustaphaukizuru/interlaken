"""
core/client_errors.py — the browser tells the server when the app breaks on someone's screen.

On 2026-12-09 «Usuarios» fell to the error screen for the school's admin, at
one window size, every time. Nothing failed on the server, so its logs were
clean, the error alerts stayed silent and the cause took a morning and a
WhatsApp photo to find. The front end now posts a short report here whenever a
page reaches its error screen (frontend/src/lib/clientErrors.ts), and this
view turns it into a log record:

* ``render`` and ``chunk`` (the person is looking at an error) are ERROR, so
  with ``ERROR_ALERT_EMAILS`` set they reach the maintainers by email
  (apps/core/error_alerts.py), through a handler of their own: reports come
  from the public internet and must never use up the hourly budget of the
  server's own alerts (config/settings/production.py);
* ``unhandled`` (an error no screen showed) is WARNING and ``reload`` (a tab
  loaded the new version by itself after a deploy) is INFO: in the log, no email.

A ``chunk`` report from a browser with no session (a visitor of the public
site) is WARNING too, as long as it is one of the first two within about an
hour: on 2026-12-27 a visitor's iPhone dropped its downloads for a moment and
the maintainers got an email for one phone's signal. It is still counted in
«Estado del sistema» (``error_count``). The third such report within the hour
is ERROR again, with the count, because several visitors failing at once is a
problem of the site, not of one phone.

Public on purpose: a page can break for a visitor, or with an expired session.
So nothing here trusts the body. It is size-limited, rate-limited per address,
reduced to a few short strings, and emails and CURPs are masked. No IP is
logged. The account id and role are what the browser says, shown as such.
"""

from __future__ import annotations

import logging
import re

from django.utils.decorators import method_decorator
from drf_spectacular.utils import extend_schema
from rest_framework import permissions
from rest_framework.parsers import JSONParser
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.ratelimit import ratelimit

logger = logging.getLogger("apps.core.client_errors")

KIND_LEVELS = {
    "render": logging.ERROR,
    "chunk": logging.ERROR,
    "unhandled": logging.WARNING,
    "reload": logging.INFO,
}
ROLES = {"admin", "staff", "parent", "student"}
VISITOR_CHUNK_ALERT_AT = 3
VISITOR_CHUNK_KEY = "client-errors:visitor-chunk"
MAX_BODY_BYTES = 16_000
MESSAGE_LIMIT = 300
STACK_LINES = 8
LINE_LIMIT = 200

_BUILD = re.compile(r"^[\w.-]{1,80}\Z")
_VIEWPORT = re.compile(r"^\d{1,5}x\d{1,5}(@\d(\.\d{1,2})?)?\Z")
_ORIGIN = re.compile(r"https?://[^/\s)]+")
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def _clean(value, limit: int) -> str:
    """A short, single-purpose string: masked, no control characters, cut."""
    if not isinstance(value, str):
        return ""
    from apps.core.sentry import _mask_strings

    return _mask_strings(_CONTROL.sub(" ", value)).strip()[:limit]


def _frames(value, limit: int = STACK_LINES) -> list[str]:
    """The first lines of a stack, without the site's own address or asset folder."""
    if not isinstance(value, str):
        return []
    lines = []
    for raw in value.splitlines():
        line = _ORIGIN.sub("", raw).replace("/static/assets/", "").strip()
        line = _clean(line, LINE_LIMIT)
        if line:
            lines.append(line)
        if len(lines) >= limit:
            break
    return lines


def _path(value) -> str:
    """The page's path: no query string, secret route segments named."""
    if not isinstance(value, str) or not value.startswith("/"):
        return ""
    from apps.core.sentry import mask_url

    return _clean(mask_url(value.split("?", 1)[0].split("#", 1)[0]), 200)


def _visitor_chunk_failures() -> int:
    """Failed page downloads of browsers with no session, this one included.

    Kept in the rate limiter's cache, a file cache the gunicorn workers share in
    production (config/settings/production.py), so the count is the site's and
    not one worker's. It starts again from 1 about an hour after the last one.
    """
    from django.conf import settings
    from django.core.cache import caches

    cache = caches[getattr(settings, "RATELIMIT_USE_CACHE", "default")]
    try:
        cache.add(VISITOR_CHUNK_KEY, 0, 3600)
        return int(cache.incr(VISITOR_CHUNK_KEY))
    except Exception:  # noqa: BLE001 - no count: alert rather than stay silent
        return VISITOR_CHUNK_ALERT_AT


def _build_state(build: str) -> str:
    """Is this the version the server serves now, or a tab opened before the last deploy?"""
    if not build:
        return "desconocida"
    from apps.core.spa import _index_html

    index = _index_html()
    if not index:
        return f"desconocida ({build})"
    return f"actual ({build})" if build in index else f"anterior ({build})"


@extend_schema(exclude=True)
@method_decorator(ratelimit("client-error", "30/h", method="POST"), name="dispatch")
class ClientErrorView(APIView):
    """POST /api/v1/core/client-errors/ — a browser error report. Answers 204."""

    # No authentication at all: an expired token must not turn a report into a
    # 401, and with no session there is no CSRF to check either.
    authentication_classes: list = []
    permission_classes = [permissions.AllowAny]
    throttle_classes: list = []
    parser_classes = [JSONParser]

    def post(self, request):
        try:
            declared = int(request.META.get("CONTENT_LENGTH") or 0)
        except (TypeError, ValueError):
            declared = 0
        if declared > MAX_BODY_BYTES:
            return Response(status=413)
        data = request.data if isinstance(request.data, dict) else {}

        kind = data.get("kind")
        message = _clean(data.get("message"), MESSAGE_LIMIT)
        if kind not in KIND_LEVELS or not message:
            return Response(status=400)

        path = _path(data.get("path"))
        build = data.get("build") if isinstance(data.get("build"), str) else ""
        build = build if _BUILD.match(build) else ""
        viewport = data.get("viewport") if isinstance(data.get("viewport"), str) else ""
        viewport = viewport if _VIEWPORT.match(viewport) else ""
        user_id = data.get("user_id")
        user_id = (
            user_id
            if isinstance(user_id, int) and not isinstance(user_id, bool) and 0 < user_id < 10**9
            else None
        )
        role = data.get("role") if data.get("role") in ROLES else ""
        online = data.get("online") is not False
        browser = _clean(request.META.get("HTTP_USER_AGENT", ""), LINE_LIMIT)
        stack = _frames(data.get("stack"))
        components = _frames(data.get("component_stack"))

        who = f"{user_id} ({role or 'sin rol'})" if user_id else "sin sesión"
        level = KIND_LEVELS[kind]
        visitor_failures = 0
        if kind == "chunk" and not user_id:
            visitor_failures = _visitor_chunk_failures()
            if visitor_failures < VISITOR_CHUNK_ALERT_AT:
                level = logging.WARNING
        version = _build_state(build)
        head = f"Error en el navegador ({kind}) en {path or '?'}: {message}"
        detail = [
            f"ventana {viewport or '?'}",
            f"versión {version}",
            f"cuenta según el navegador: {who}",
            f"navegador: {browser or '?'}",
        ]
        if not online:
            detail.append("sin conexión")
        if visitor_failures:
            detail.append(f"fallas de visitantes en la última hora: {visitor_failures}")
        if components:
            detail.append("componentes: " + " < ".join(components))
        if stack:
            detail.append("pila: " + " < ".join(stack))

        lines = [
            f"Página: {path or '?'}",
            f"Ventana: {viewport or '?'} (ancho x alto @ escala de pantalla)",
            f"Versión de la app: {version}",
            f"Cuenta (según el navegador): {who}",
            f"Navegador: {browser or '?'}",
        ]
        if not online:
            lines.append("El navegador dijo que no tenía conexión.")
        if visitor_failures >= VISITOR_CHUNK_ALERT_AT:
            lines.append(
                f"Es la falla número {visitor_failures} de visitantes sin sesión en la última hora: "
                "ya no parece la señal de un solo teléfono."
            )
        if components:
            lines += [
                "",
                "Componentes (del más interno al más externo):",
                *(f"  {c}" for c in components),
            ]
        if stack:
            lines += ["", "Pila:", *(f"  {s}" for s in stack)]

        logger.log(
            level,
            # One line, no arguments: the text is the record (logging skips `%` formatting).
            head + " | " + " | ".join(detail),
            extra={
                "alert_subject": f"Interlaken: error en el navegador ({kind})",
                # Same error = one email per hour, whoever hits it and wherever.
                "alert_fingerprint": f"{kind}|{message[:120]}",
                "alert_summary": head,
                "alert_lines": lines,
                # For «Estado del sistema» (error_log.py): the kind and the page only.
                "error_kind": kind,
                "error_page": path or "",
                # Counted there even as a WARNING (a visitor's failed download).
                "error_count": kind == "chunk",
            },
        )
        return Response(status=204)
