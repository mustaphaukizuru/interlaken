"""
core/system_status.py — «Estado del sistema», the console card for accounts
with «Acceso total» (2026-12-17).

One read of what the site already records: the database answers, the nightly
backups, the copy outside the server (a bucket, or the encrypted daily copy in
GitHub: apps/core/offsite_github.py) and the monthly restore test, the
scheduled jobs that leave a marker in ``OpsStatus`` (cafetería sync, Banorte's
daily check and probe, the wallet check, Loyverse's webhook), and the errors
counted in ``ErrorEvent`` over the last 7 days. Every line is in plain Spanish
and holds no personal data.

Read-only. Thresholds are the ones the scheduled checks themselves use. The
only request outside the site is the cached one to GitHub.
"""

from __future__ import annotations

from datetime import datetime, timedelta

from django.db import connection
from django.db.models import Sum
from django.utils import timezone

OK, WARNING, PROBLEM = "ok", "warning", "problem"
ERROR_DAYS = 7
RECENT = 6
# The GitHub copy is daily, and GitHub starts scheduled runs hours late at times.
GITHUB_COPY_HOURS = 36


def _parse(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    return dt if timezone.is_aware(dt) else timezone.make_aware(dt)


def _hours(at: datetime | None, now) -> float | None:
    return None if at is None else (now - at).total_seconds() / 3600


def _item(key, label, level, text, at=None) -> dict:
    return {
        "key": key,
        "label": label,
        "level": level,
        "text": text,
        "at": at.isoformat() if at else None,
    }


def _database() -> dict:
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            ok = cursor.fetchone() is not None
    except Exception:  # noqa: BLE001 - the card reports it, it does not raise
        ok = False
    return _item(
        "database",
        "Base de datos",
        OK if ok else PROBLEM,
        "Responde con normalidad." if ok else "No respondió. Avise a soporte técnico.",
    )


def _github_copy(now) -> dict:
    """The encrypted daily copy in GitHub Actions, when no bucket is set."""
    from apps.core.offsite_github import newest_copy

    label = "Copia fuera del servidor"
    found = newest_copy()
    if found is None:
        return _item(
            "offsite", label, WARNING, "Sin copia externa: las copias solo están en el servidor."
        )
    checked, at = found
    if not checked:
        return _item("offsite", label, WARNING, "No se pudo comprobar la copia cifrada en GitHub.")
    if at is None:
        return _item(
            "offsite", label, WARNING, "Sin copia externa: no hay ninguna copia cifrada en GitHub."
        )
    if _hours(at, now) > GITHUB_COPY_HOURS:
        return _item(
            "offsite", label, WARNING, "La última copia cifrada en GitHub tiene más de un día.", at
        )
    return _item("offsite", label, OK, "Copia cifrada en GitHub.", at)


def _backups(data, now) -> list[dict]:
    from apps.core.backups import offsite_configured

    items = []
    backup = data.get("backup") or {}
    at = _parse(backup.get("at"))
    age = _hours(at, now)
    if at is None:
        items.append(
            _item(
                "backup",
                "Copia de seguridad nocturna",
                PROBLEM,
                "No hay registro de ninguna copia.",
            )
        )
    elif backup.get("ok") is False:
        items.append(
            _item("backup", "Copia de seguridad nocturna", PROBLEM, "La última copia falló.", at)
        )
    elif age > 30:
        items.append(
            _item(
                "backup",
                "Copia de seguridad nocturna",
                PROBLEM,
                "No se ha hecho la copia de anoche.",
                at,
            )
        )
    else:
        items.append(
            _item("backup", "Copia de seguridad nocturna", OK, "Hecha la última noche.", at)
        )

    if not offsite_configured(backup):
        items.append(_github_copy(now))

    drill = data.get("restore_drill") or {}
    dat = _parse(drill.get("at"))
    if dat is None:
        items.append(
            _item(
                "restore",
                "Prueba de recuperación",
                WARNING,
                "Aún no hay ninguna prueba registrada.",
            )
        )
    elif drill.get("ok") is False:
        items.append(
            _item("restore", "Prueba de recuperación", PROBLEM, "La última prueba falló.", dat)
        )
    elif _hours(dat, now) > 40 * 24:
        items.append(
            _item(
                "restore",
                "Prueba de recuperación",
                WARNING,
                "La prueba de este mes no se ha hecho.",
                dat,
            )
        )
    else:
        items.append(
            _item("restore", "Prueba de recuperación", OK, "La copia se pudo recuperar.", dat)
        )
    return items


def _jobs(data, now) -> list[dict]:
    items = []

    sync = data.get("sync_check") or {}
    at = _parse(sync.get("at"))
    if at is None:
        items.append(
            _item("sync", "Sincronización con Loyverse", WARNING, "Sin revisión registrada.")
        )
    elif _hours(at, now) > 1:
        items.append(
            _item("sync", "Sincronización con Loyverse", PROBLEM, "La revisión dejó de correr.", at)
        )
    elif sync.get("stale"):
        items.append(
            _item(
                "sync",
                "Sincronización con Loyverse",
                PROBLEM,
                "Las compras dejaron de sincronizarse.",
                at,
            )
        )
    elif sync.get("roster_stale"):
        items.append(
            _item(
                "sync",
                "Sincronización con Loyverse",
                WARNING,
                "La lista de alumnos no se actualizó esta mañana.",
                at,
            )
        )
    else:
        items.append(
            _item("sync", "Sincronización con Loyverse", OK, "Funciona con normalidad.", at)
        )

    hook = data.get("loyverse_webhook") or {}
    hat = _parse(hook.get("at"))
    if hat is not None and (hook.get("receipts_enabled") is False or hook.get("strays")):
        items.append(
            _item(
                "webhook",
                "Aviso de compras de Loyverse",
                WARNING,
                "El aviso de compras no está bien configurado.",
                hat,
            )
        )

    probe = data.get("banorte_probe") or {}
    pat = _parse(probe.get("at"))
    if pat is None:
        items.append(_item("probe", "Prueba diaria de Banorte", WARNING, "Aún no se ha ejecutado."))
    elif _hours(pat, now) > 26:
        items.append(
            _item(
                "probe",
                "Prueba diaria de Banorte",
                WARNING,
                "La prueba de hoy no se ha ejecutado.",
                pat,
            )
        )
    elif probe.get("ok") is False:
        items.append(
            _item(
                "probe",
                "Prueba diaria de Banorte",
                PROBLEM,
                "La prueba falló: vea «Salud de pagos».",
                pat,
            )
        )
    else:
        items.append(_item("probe", "Prueba diaria de Banorte", OK, "Banorte responde.", pat))

    drift = data.get("wallet_drift_check") or {}
    wat = _parse(drift.get("at"))
    problems = drift.get("problems") if isinstance(drift.get("problems"), int) else 0
    if wat is not None and problems:
        items.append(
            _item(
                "wallets",
                "Saldos de cafetería",
                WARNING,
                f"{problems} {'saldo no coincide' if problems == 1 else 'saldos no coinciden'} con Loyverse.",
                wat,
            )
        )
    elif wat is not None:
        items.append(_item("wallets", "Saldos de cafetería", OK, "Coinciden con Loyverse.", wat))
    return items


def _errors(now) -> dict:
    from apps.core.models import ErrorEvent

    since = (timezone.localtime(now) - timedelta(days=ERROR_DAYS - 1)).date()
    rows = ErrorEvent.objects.filter(day__gte=since)
    totals = {
        s: rows.filter(source=s).aggregate(n=Sum("count"))["n"] or 0 for s in ("server", "browser")
    }
    recent = [
        {
            "summary": e.summary,
            "where": e.where,
            "source": e.source,
            "count": e.count,
            "last_at": e.last_at.isoformat(),
        }
        for e in rows.order_by("-last_at")[:RECENT]
    ]
    return {
        "days": ERROR_DAYS,
        "server": totals["server"],
        "browser": totals["browser"],
        "recent": recent,
    }


def snapshot(now=None) -> dict:
    from apps.core.models import OpsStatus

    now = now or timezone.now()
    data = OpsStatus.objects.filter(pk=1).values_list("data", flat=True).first() or {}
    items = [_database(), *_backups(data, now), *_jobs(data, now)]
    errors = _errors(now)
    levels = {i["level"] for i in items}
    if errors["server"] >= 20:
        levels.add(WARNING)
    level = PROBLEM if PROBLEM in levels else WARNING if WARNING in levels else OK
    title = {
        OK: "Todo funciona con normalidad",
        WARNING: "Funciona, con algo por revisar",
        PROBLEM: "Hay un problema que atender",
    }[level]
    return {
        "level": level,
        "title": title,
        "checked_at": now.isoformat(),
        "items": items,
        "errors": errors,
    }
