"""
payments/health.py: «Salud de pagos», the numbers behind one question:
are card payments healthy right now?

Read-only. Nothing here creates, changes or settles a payment: it counts the
``Payment`` rows the top-up flow wrote and reads the markers the daily jobs
leave in ``OpsStatus``. Three readers share it so they can never disagree:

- ``GET /api/v1/payments/admin/health/`` (the panel on top of «Pagos en línea»),
- ``payments_weekly_summary`` (the Monday email),
- ``probe_banorte`` (its result is one of the markers read here).

How an attempt is counted
-------------------------
Every card ``Payment`` is one attempt and falls in exactly one group:

- **approved**: the bank approved it (``success``, or ``refunded`` later).
- **failed**: it ended with an answer that is a real «no» (``FAILURE_LABELS``:
  declined, 3-D Secure, set-up error, Banorte unavailable…).
- **abandoned**: it never finished. The family closed the window, let it
  expire, started another attempt, or staff closed it as not charged
  (``ABANDONED_REASONS``).
- **open**: still pending. Not a result yet.

The approval rate is ``approved / (approved + failed)``: of the payments that
got an answer, how many were approved. An attempt the family never finished
says nothing about whether card payments work, so it is left out (the same
rule as ``ops_alerts.card_attempts_summary``).

In a live installation Payworks simulations (AUT/DEC/RND) are left out: no
money moved. Before go-live (``PAYMENTS_LIVE=false``) everything is a
simulation, so all of it is counted and the payload says ``live: false``.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from decimal import Decimal

from django.conf import settings
from django.db.models import Count, Max, Min, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone

from apps.core.models import OpsStatus
from apps.core.plurals import count as n_of

from .gateways.banorte import SIMULATION_MODES, BanorteConfig
from .gateways.base import LiveCheckoutNotConfigured
from .models import FAILURE_LABELS, BanorteCheckout, Payment
from .ops_alerts import _BANK_DECLINES

# FAILED for a reason that means "the family never finished", not "the bank
# or the platform said no".
ABANDONED_REASONS = frozenset({"cancelled", "expired", "superseded", "not_found"})
# Failures that point at the platform or at Banorte, not at one family's card.
SYSTEM_REASONS = frozenset({"config_error", "bank_unavailable", "bank_timeout"})

DAY = timedelta(hours=24)
WEEK = timedelta(days=7)
# The checkout window closes at 45 minutes and the expiry job runs every 15:
# a payment still open after an hour means something did not run.
OPEN_TOO_LONG = timedelta(hours=1)
# The certificate is renewed in the first three months of each year; the
# daily check starts to warn this many days ahead (``check_banorte``).
CERT_WARN_DAYS = 30
# Both daily jobs run once a day: a day and a half without one is a missed run.
DAILY_JOB_STALE = timedelta(hours=36)
# «Ningún pago aprobado»: as few attempts as ``ops_alerts`` asks for.
MIN_ATTEMPTS_FOR_ALARM = 3

# OpsStatus markers (free-form JSON, no migration).
PROBE_KEY = "banorte_probe"
CONFIG_CHECK_KEY = "banorte_check_last"

OK, WARNING, PROBLEM = "ok", "warning", "problem"
_APPROVED = (Payment.Status.SUCCESS, Payment.Status.REFUNDED)
_OPEN = (Payment.Status.PENDING, Payment.Status.PROCESSING)

DESK = "Mientras tanto las familias pueden recargar en la caja de cafetería."


def is_live() -> bool:
    return bool(getattr(settings, "PAYMENTS_LIVE", False))


def card_payments(since=None, until=None):
    """Card payments created in ``[since, until)``, with their Banorte
    operation loaded (``failure_reason`` then needs no extra query)."""
    qs = Payment.objects.filter(
        payment_type=Payment.Type.CAFETERIA, gateway=Payment.Gateway.BANORTE
    )
    if since is not None:
        qs = qs.filter(created_at__gte=since)
    if until is not None:
        qs = qs.filter(created_at__lt=until)
    if is_live():
        qs = qs.exclude(banorte__mode__in=sorted(SIMULATION_MODES))
    return qs.select_related("banorte")


def classify(payment) -> tuple[str, str]:
    """``(group, reason)``: group is ``approved``, ``failed``, ``abandoned``
    or ``open``; reason is the ``FAILURE_LABELS`` key of a FAILED payment."""
    if payment.status in _APPROVED:
        return "approved", ""
    if payment.status == Payment.Status.FAILED:
        reason = payment.failure_reason()
        return ("abandoned" if reason in ABANDONED_REASONS else "failed"), reason
    return "open", ""


def summarize(payments) -> dict:
    """The counts of a set of payments (see the module docstring)."""
    totals = {"approved": 0, "failed": 0, "abandoned": 0, "open": 0}
    approved_amount = Decimal("0.00")
    reasons: dict[str, int] = {}
    auto_retries = auto_retries_approved = 0
    attempts = 0
    for payment in payments:
        attempts += 1
        group, reason = classify(payment)
        totals[group] += 1
        if group == "approved":
            approved_amount += payment.amount
        if reason:
            reasons[reason] = reasons.get(reason, 0) + 1
        if payment.is_auto_retry:
            auto_retries += 1
            auto_retries_approved += group == "approved"
    judged = totals["approved"] + totals["failed"]
    return {
        "attempts": attempts,
        **totals,
        "approved_amount": f"{approved_amount:.2f}",
        # Whole percent, or None when no payment got an answer.
        "approval_rate": round(100 * totals["approved"] / judged) if judged else None,
        "reasons": [
            {
                "reason": key,
                "label": FAILURE_LABELS.get(key, key),
                "count": n,
                "group": "abandoned" if key in ABANDONED_REASONS else "failed",
            }
            for key, n in sorted(reasons.items(), key=lambda item: (-item[1], item[0]))
        ],
        "auto_retries": auto_retries,
        "auto_retries_approved": auto_retries_approved,
    }


def last_approved_at():
    """When the bank last approved a card payment (any date), or ``None``."""
    # Coalesce, not ORDER BY completed_at: PostgreSQL sorts NULL first in a
    # descending order, so an old row without ``completed_at`` would win.
    return (
        card_payments()
        .filter(status__in=_APPROVED)
        .aggregate(at=Max(Coalesce("completed_at", "created_at")))["at"]
    )


def open_too_long(now) -> dict:
    """Payments still pending more than an hour after they started."""
    found = (
        card_payments()
        .filter(status__in=_OPEN, created_at__lt=now - OPEN_TOO_LONG)
        .aggregate(count=Count("id"), oldest=Min("created_at"))
    )
    return {"count": found["count"] or 0, "oldest_at": _iso(found["oldest"])}


def to_verify() -> dict:
    """Approved real card payments staff have not matched in MultiCobros yet
    (``BanorteCheckout.needs_verification``), whatever their date."""
    found = BanorteCheckout.objects.filter(
        resultado_payw=BanorteCheckout.Result.APPROVED,
        mode="PRD",
        verified_at__isnull=True,
        payment__status=Payment.Status.SUCCESS,
    ).aggregate(count=Count("id"), total=Sum("payment__amount"))
    return {"count": found["count"] or 0, "total": f"{found['total'] or Decimal('0'):.2f}"}


def certificate_status(now=None, config: BanorteConfig | None = None) -> dict:
    """Days left on the Banorte merchant certificate, when the code can read it.

    ``state``: ``missing`` (none configured), ``unreadable``, ``expired``,
    ``expiring`` (fewer than ``CERT_WARN_DAYS`` days) or ``ok``."""
    now = now or timezone.now()
    config = config or BanorteConfig.from_settings()
    blank = {"days_left": None, "expires_at": None}
    if not (config.cert_raw or config.cert_path):
        return {"state": "missing", **blank}
    try:
        cert = config.certificate()
    except LiveCheckoutNotConfigured:
        return {"state": "unreadable", **blank}
    days = cert.days_left(now)
    if cert.is_expired(now):
        state = "expired"
    elif days < CERT_WARN_DAYS:
        state = "expiring"
    else:
        state = "ok"
    return {"state": state, "days_left": days, "expires_at": cert.not_after.isoformat()}


def _iso(value) -> str | None:
    return value.isoformat() if value else None


def _parse(value) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None
    return parsed if timezone.is_aware(parsed) else timezone.make_aware(parsed)


def _job_status(marker, now) -> dict:
    """``{state, at}`` of a daily job's marker: ``never``, ``ok``, ``failed``,
    plus ``stale`` when its last run is older than ``DAILY_JOB_STALE``."""
    marker = marker if isinstance(marker, dict) else {}
    at = _parse(marker.get("at"))
    if at is None:
        return {"state": "never", "at": None, "stale": False}
    return {
        "state": "ok" if marker.get("ok") else "failed",
        "at": at.isoformat(),
        "stale": now - at > DAILY_JOB_STALE,
    }


def probe_status(now=None, marker=None) -> dict:
    """The last ``probe_banorte`` run: when, whether every check passed, and
    the checks that failed (label and detail, never a credential)."""
    from .probe import CHECK_LABELS, NETWORK_CHECKS

    now = now or timezone.now()
    marker = OpsStatus.get(PROBE_KEY) if marker is None else marker
    status = _job_status(marker, now)
    checks = marker.get("checks") if isinstance(marker, dict) else None
    failed = [c for c in checks or [] if isinstance(c, dict) and not c.get("ok")]
    status["failed"] = [
        {
            "key": str(c.get("key", "")),
            "label": CHECK_LABELS.get(c.get("key"), str(c.get("key", ""))),
            "detail": str(c.get("detail", "")),
        }
        for c in failed
    ]
    # Only reachability failed: the set-up is fine, Banorte did not answer us.
    status["network_only"] = bool(failed) and all(c.get("key") in NETWORK_CHECKS for c in failed)
    return status


def config_check_status(now=None, marker=None) -> dict:
    """The last ``check_banorte`` run: when, the result and its problems."""
    now = now or timezone.now()
    marker = OpsStatus.get(CONFIG_CHECK_KEY) if marker is None else marker
    status = _job_status(marker, now)
    problems = marker.get("problems") if isinstance(marker, dict) else None
    status["problems"] = [str(p) for p in problems or []]
    return status


def _local(value) -> str:
    """«10 de diciembre de 2026, 06:25» in school time, as the emails write it."""
    from apps.portal.emailing import long_date

    return long_date(value, with_time=True)


def _issue(key, level, text, action) -> dict:
    return {"key": key, "level": level, "text": text, "action": action}


def build_verdict(data: dict, payments_day, now) -> dict:
    """The one line on top of the panel, and what is wrong when it is not
    «todo en orden». ``data`` is the snapshot so far; ``payments_day`` the
    payments of the last 24 hours (to find the last set-up failure)."""
    issues = []
    day = data["windows"]["day"]
    cert = data["certificate"]
    probe = data["probe"]
    check = data["config_check"]
    support = "Avise a soporte técnico."

    if data["live"] and not data["configured"]:
        issues.append(
            _issue(
                "config_missing",
                PROBLEM,
                "Falta configuración de Banorte: las familias no pueden pagar con tarjeta.",
                f"{support} {DESK}",
            )
        )
    if cert["state"] == "expired":
        issues.append(
            _issue(
                "certificate_expired",
                PROBLEM,
                "El certificado de Banorte venció: las familias no pueden pagar con tarjeta.",
                "Solicite el certificado vigente a su ejecutivo de Banorte y avise a soporte "
                f"técnico para instalarlo. {DESK}",
            )
        )
    elif cert["state"] == "unreadable":
        issues.append(
            _issue(
                "certificate_unreadable",
                PROBLEM,
                "El certificado de Banorte no se puede leer: las familias no pueden pagar "
                "con tarjeta.",
                f"{support} {DESK}",
            )
        )
    elif cert["state"] == "expiring":
        issues.append(
            _issue(
                "certificate_expiring",
                WARNING,
                f"El certificado de Banorte vence en {n_of(cert['days_left'], 'día', 'días')}.",
                "Solicite el nuevo a su ejecutivo de Banorte y avise a soporte técnico para "
                "instalarlo antes de esa fecha.",
            )
        )

    # A set-up failure with no approval after it: the 2026-12-03 incident
    # (every request refused for two days) on its first attempt.
    last_ok = _parse(data["last_approved_at"])
    config_errors = [
        p.created_at
        for p in payments_day
        if p.status == Payment.Status.FAILED and p.failure_reason() == "config_error"
    ]
    judged = day["approved"] + day["failed"]
    failed_reasons = {r["reason"] for r in day["reasons"] if r["group"] == "failed"}
    if config_errors and (last_ok is None or last_ok < max(config_errors)):
        issues.append(
            _issue(
                "config_error",
                PROBLEM,
                "Un pago falló por un error de configuración y desde entonces no se ha "
                "aprobado ningún pago con tarjeta.",
                f"{support} {DESK}",
            )
        )
    elif (
        judged >= MIN_ATTEMPTS_FOR_ALARM
        and day["approved"] == 0
        and any(reason not in _BANK_DECLINES for reason in failed_reasons)
    ):
        nothing = (
            f"Ningún pago con tarjeta fue aprobado en las últimas 24 horas ({judged} "
            "intentos con respuesta)."
        )
        if failed_reasons & SYSTEM_REASONS:
            issues.append(
                _issue(
                    "no_approvals",
                    PROBLEM,
                    nothing,
                    "Revise el motivo de cada intento en la lista de abajo y avise a soporte "
                    f"técnico. {DESK}",
                )
            )
        else:
            # 3-D Secure, card data: each family's own card. Worth a look,
            # not an outage.
            issues.append(
                _issue(
                    "no_approvals_cards",
                    WARNING,
                    nothing,
                    "Los motivos son de la tarjeta o de la verificación del banco de cada "
                    "familia. Si se repite con más familias, avise a soporte técnico.",
                )
            )

    if check["state"] == "failed" and not any(i["level"] == PROBLEM for i in issues):
        # Its own problems are the ones above when they are still true; this
        # is for what only the daily check can see (the dry run).
        detail = check["problems"][0] if check["problems"] else ""
        issues.append(
            _issue(
                "config_check_failed",
                PROBLEM,
                "La revisión diaria de la configuración de Banorte encontró un problema"
                + (f": {detail}" if detail else "."),
                support,
            )
        )
    if probe["state"] == "failed":
        if probe["network_only"]:
            issues.append(
                _issue(
                    "probe_network",
                    WARNING,
                    "La prueba diaria no pudo conectar con Banorte desde el servidor "
                    f"({_local(_parse(probe['at']))}). Puede ser temporal.",
                    "Si las familias reportan que la ventana de pago no abre, avise a "
                    "soporte técnico.",
                )
            )
        elif not any(i["level"] == PROBLEM for i in issues):
            detail = probe["failed"][0]["label"] if probe["failed"] else ""
            issues.append(
                _issue(
                    "probe_failed",
                    PROBLEM,
                    "La prueba diaria de Banorte encontró un problema"
                    + (f": {detail}." if detail else "."),
                    support,
                )
            )
    for job, name in (
        (probe, "La prueba diaria de Banorte"),
        (check, "La revisión diaria de la configuración"),
    ):
        if job["stale"]:
            issues.append(
                _issue(
                    "probe_stale" if job is probe else "config_check_stale",
                    WARNING,
                    f"{name} no se ejecuta desde el {_local(_parse(job['at']))}.",
                    support,
                )
            )

    stuck = data["open_over_hour"]["count"]
    if stuck:
        issues.append(
            _issue(
                "open_too_long",
                WARNING,
                (
                    "Hay 1 pago abierto desde hace más de una hora."
                    if stuck == 1
                    else f"Hay {stuck} pagos abiertos desde hace más de una hora."
                ),
                "Puede haberse cobrado sin que llegara la respuesta del banco: revíselo en "
                "Cafetería, Depósitos, con «Subir reporte de MultiCobros».",
            )
        )

    if not issues:
        level, title = OK, "Los pagos con tarjeta funcionan con normalidad"
    elif any(i["level"] == PROBLEM for i in issues):
        level, title = PROBLEM, "Los pagos con tarjeta tienen un problema"
    else:
        level, title = WARNING, "Los pagos con tarjeta tienen avisos por revisar"
    issues.sort(key=lambda i: i["level"] != PROBLEM)  # problems first, order kept
    if len(issues) == 1:
        title = issues[0]["text"].rstrip(".")
    return {"level": level, "title": title, "issues": issues}


def snapshot(now=None) -> dict:
    """Everything the «Salud de pagos» panel shows."""
    now = now or timezone.now()
    config = BanorteConfig.from_settings()
    week_rows = list(card_payments(since=now - WEEK))
    day_rows = [p for p in week_rows if p.created_at >= now - DAY]
    markers = OpsStatus.objects.filter(pk=1).values_list("data", flat=True).first() or {}
    data = {
        "generated_at": now.isoformat(),
        "live": is_live(),
        # Whether every Banorte setting is present. Never a name or a value.
        "configured": not config.missing(),
        "windows": {"day": summarize(day_rows), "week": summarize(week_rows)},
        "last_approved_at": _iso(last_approved_at()),
        "open_over_hour": open_too_long(now),
        "certificate": certificate_status(now, config),
        "probe": probe_status(now, markers.get(PROBE_KEY) or {}),
        "config_check": config_check_status(now, markers.get(CONFIG_CHECK_KEY) or {}),
    }
    data["verdict"] = build_verdict(data, day_rows, now)
    return data
