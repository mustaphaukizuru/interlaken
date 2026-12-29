"""
core/error_log.py — keep a plain record of the errors the site logs, for
«Estado del sistema» (2026-12-17).

``ErrorRecordHandler`` sits beside the alert emails (error_alerts.py) on the
same loggers. For every ERROR it counts one ``ErrorEvent`` per kind of error
per day. It stores no personal data: the kind of error in plain words, the
page with secret segments named and no query string, the HTTP status, a count
and the first and last time. Never the message, the request, the traceback.

The write happens on one background thread with its own database connection:
an error inside a request (often inside a transaction that just failed) must
not be made worse by a write, and a database that is down must not make the
request slower. If the write fails the error is simply not counted; the email
and the server log still have it.
"""

from __future__ import annotations

import hashlib
import logging
import queue
import threading
from datetime import timedelta

#: Exceptions the office can read about in plain words.
KNOWN = {
    "OperationalError": "Se perdió la conexión con la base de datos",
    "InterfaceError": "Se perdió la conexión con la base de datos",
    "DatabaseError": "Error de la base de datos",
    "TimeoutError": "Un servicio tardó demasiado en responder",
    "ReadTimeout": "Un servicio externo tardó demasiado en responder",
    "ConnectTimeout": "No se pudo conectar con un servicio externo",
    "ConnectionError": "No se pudo conectar con un servicio externo",
    "SMTPException": "No se pudo enviar un correo",
    "SMTPServerDisconnected": "No se pudo enviar un correo",
}
#: Browser report kinds (client_errors.py).
BROWSER = {
    "chunk": "Una parte de una página no se descargó",
    "render": "Una página falló al mostrarse",
}
#: The part of the site that logged an error with no exception attached.
AREA = {
    "payments": "Pagos con tarjeta",
    "cafeteria": "Cafetería",
    "admissions": "Admisiones",
    "portal": "Avisos y correos",
    "bookings": "Visitas",
    "accounts": "Cuentas",
    "content": "Contenido del sitio",
    "core": "Sistema",
    "whatsapp": "WhatsApp",
}
QUEUE_LIMIT = 500
PURGE_EVERY = 200


def describe(record: logging.LogRecord) -> tuple[str, str, str, int | None]:
    """``(source, summary, where, status)`` of ``record``, in plain words and
    without personal data. ``where`` is a masked path or ''."""
    from apps.core.sentry import mask_url

    kind = getattr(record, "error_kind", None)
    if isinstance(kind, str) and kind:
        page = getattr(record, "error_page", "") or ""
        where = mask_url(page)[:160] if isinstance(page, str) else ""
        return "browser", BROWSER.get(kind, "Error en el navegador"), where, None

    status = getattr(record, "status_code", None)
    status = status if isinstance(status, int) else None
    request = getattr(record, "request", None)
    path = mask_url(getattr(request, "path", "") or "")[:160] if request is not None else ""

    if record.exc_info and record.exc_info[0] is not None:
        name = record.exc_info[0].__name__
        summary = KNOWN.get(name, f"Error del servidor ({name})")
    elif path == "/healthz" and status == 503:
        summary = "La revisión automática del sitio falló"
    elif status:
        summary = f"El servidor respondió con un error ({status})"
    else:
        parts = record.name.split(".")
        area = AREA.get(parts[1], "") if len(parts) > 1 and parts[0] == "apps" else ""
        summary = f"Error en una tarea de {area}" if area else "Error en una tarea del sistema"
    return "server", summary[:120], path, status


def write(source: str, summary: str, where: str, status: int | None, when) -> None:
    """Count one occurrence (one row per kind of error per day)."""
    from django.db.models import F
    from django.utils import timezone

    from apps.core.models import ErrorEvent

    day = timezone.localtime(when).date()
    fp = hashlib.sha1(f"{source}|{summary}|{where}|{status}".encode()).hexdigest()
    updated = ErrorEvent.objects.filter(day=day, fingerprint=fp).update(
        count=F("count") + 1, last_at=when
    )
    if not updated:
        _, created = ErrorEvent.objects.get_or_create(
            day=day,
            fingerprint=fp,
            defaults={
                "source": source,
                "summary": summary,
                "where": where,
                "status_code": status,
                "first_at": when,
                "last_at": when,
            },
        )
        if not created:  # written by another worker in between
            ErrorEvent.objects.filter(day=day, fingerprint=fp).update(
                count=F("count") + 1, last_at=when
            )


def purge(now) -> int:
    from apps.core.models import ErrorEvent

    cutoff = (now - timedelta(days=ErrorEvent.KEEP_DAYS)).date()
    return ErrorEvent.objects.filter(day__lt=cutoff).delete()[0]


class _Writer:
    """One background thread per process, fed by a bounded queue."""

    def __init__(self):
        self._queue: queue.Queue = queue.Queue(maxsize=QUEUE_LIMIT)
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._writes = 0

    def put(self, item) -> None:
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            return  # a flood of errors: the emails and the log still have them
        with self._lock:
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._run, name="error-log", daemon=True)
                self._thread.start()

    def _run(self) -> None:
        from django.db import close_old_connections, connection

        while True:
            item = self._queue.get()
            try:
                close_old_connections()
                write(*item)
                self._writes += 1
                if self._writes % PURGE_EVERY == 1:
                    purge(item[-1])
            except Exception:  # noqa: BLE001 - recording must never raise
                try:
                    connection.close()
                except Exception:  # noqa: BLE001
                    pass
            finally:
                self._queue.task_done()


_writer = _Writer()


class ErrorRecordHandler(logging.Handler):
    """Counts every ERROR record in ``ErrorEvent`` (see the module docstring),
    and the WARNING records marked ``error_count``: a visitor's page download
    that failed sends no email (apps/core/client_errors.py) but still counts.
    """

    def __init__(self, level=logging.WARNING):
        super().__init__(level)

    def emit(self, record: logging.LogRecord) -> None:
        if record.levelno < logging.ERROR and not getattr(record, "error_count", False):
            return
        try:
            from django.utils import timezone

            _writer.put((*describe(record), timezone.now()))
        except Exception:  # noqa: BLE001 - logging must never break the request
            self.handleError(record)
