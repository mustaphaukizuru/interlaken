"""
payments/attempts.py — how card payment attempts end (the Pagos page's charts).

A payment that fails at the bank is rare here. Most attempts that do not end
in a charge are a family leaving Banorte's window: closing it, letting it
expire, or opening a second attempt (review of 2026-12-10: 76 attempts in 45
days, 35 approved, 3 refused by the bank or the card). The office could not
see that anywhere; the ledger lists attempts one by one.

``attempts_report`` reads the attempts of a period and answers, in numbers the
page draws as they are:

* how each attempt ended, in a few plain groups (``OUTCOMES``);
* how many tries each family needed before its first approved payment;
* attempts and approvals week by week;
* how long people stay in the bank's window before each ending.

Read-only: nothing here writes or calls the bank. Identities never leave: the
report holds counts, times and labels only.

Known outages are left out and counted apart (``KNOWN_OUTAGES``): on those days
no family could pay whatever it did, so they say nothing about how families
behave, and with them in the totals every share on the page would be wrong.
"""

from __future__ import annotations

import statistics
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from datetime import timezone as dt_timezone

from django.utils import timezone

from .models import Payment

#: Periods when paying was impossible because of a failure on our side or the
#: bank's: (start, end, what happened, in the words shown on the page).
KNOWN_OUTAGES = (
    (
        datetime(2026, 12, 3, 6, 0, tzinfo=dt_timezone.utc),
        datetime(2026, 12, 4, 23, 0, tzinfo=dt_timezone.utc),
        "del 3 y 4 de diciembre de 2026, cuando una falla del sistema impedía pagar",
    ),
)

#: The groups an attempt can end in, in the order used when counts tie.
OUTCOMES = (
    ("approved", "Aprobados"),
    ("reopened", "La familia abrió otro intento"),
    ("cancelled", "Cancelados por la familia"),
    ("expired", "Ventana de pago sin terminar"),
    ("not_charged", "Sin terminar: no aparece en MultiCobros"),
    ("refused", "Rechazados por el banco o la tarjeta"),
    ("unavailable", "Falla del banco o del sistema"),
    ("open", "En curso"),
)

_REASON_TO_OUTCOME = {
    "superseded": "reopened",
    "cancelled": "cancelled",
    "expired": "expired",
    "declined": "refused",
    "card_not_accepted": "refused",
    "card_invalid": "refused",
    "auth_3ds": "refused",
    "billing_incomplete": "refused",
    # Staff (or an uploaded report) checked MultiCobros and found no charge: the
    # family never finished. The check replaces the stage the attempt first ended
    # with (expired, reopened), so it is its own group, and never a refusal.
    "not_found": "not_charged",
    "bank_timeout": "unavailable",
    "bank_unavailable": "unavailable",
    "config_error": "unavailable",
}

#: The endings that are the family leaving the bank's window (no bank answer).
WALKED_AWAY = ("reopened", "cancelled", "expired", "not_charged")

#: How many tries a family needed before its first approved payment.
TRIES = (
    ("first", "Al primer intento"),
    ("second", "Al segundo intento"),
    ("third_or_more", "Al tercero o después"),
    ("never", "Aún no han pagado"),
)

MIN_DAYS, MAX_DAYS, DEFAULT_DAYS = 7, 365, 45


def outcome_of(payment: Payment) -> str:
    """The ``OUTCOMES`` key of one attempt."""
    if payment.status in (Payment.Status.SUCCESS, Payment.Status.REFUNDED):
        return "approved"  # it was charged; what happened afterwards is not this page's subject
    if payment.status in (Payment.Status.PENDING, Payment.Status.PROCESSING):
        return "open"
    try:
        reason = payment.failure_reason()
    except Exception:  # noqa: BLE001 - an odd stored answer must not break the report
        reason = ""
    return _REASON_TO_OUTCOME.get(reason, "refused")


def _in_outage(moment) -> bool:
    return any(start <= moment <= end for start, end, _text in KNOWN_OUTAGES)


def _minutes(payment: Payment) -> float | None:
    end = payment.completed_at or payment.updated_at
    if not end or end < payment.created_at:
        return None
    return (end - payment.created_at).total_seconds() / 60


def _median(values: list[float]) -> float | None:
    return round(statistics.median(values), 1) if values else None


def clamp_days(raw) -> int:
    try:
        return max(MIN_DAYS, min(int(raw), MAX_DAYS))
    except (TypeError, ValueError):
        return DEFAULT_DAYS


def attempts_report(days: int = DEFAULT_DAYS, now=None) -> dict:
    """How the card attempts of the last ``days`` days ended. See the module docstring."""
    now = now or timezone.now()
    days = clamp_days(days)
    today = timezone.localtime(now).date()
    since_day = today - timedelta(days=days - 1)
    since = timezone.make_aware(datetime.combine(since_day, datetime.min.time()))

    rows = list(
        Payment.objects.filter(
            created_at__gte=since, created_at__lte=now, gateway=Payment.Gateway.BANORTE
        )
        # ``id`` settles two attempts stamped at the same instant: without it
        # PostgreSQL may return them either way round, and «paid at the second
        # try» became «at the first» at random (seen in CI on 2026-12-11).
        .order_by("created_at", "id")
        .only("id", "user_id", "status", "gateway_raw", "created_at", "updated_at", "completed_at")
    )
    left_out = [p for p in rows if _in_outage(p.created_at)]
    attempts = [p for p in rows if not _in_outage(p.created_at)]
    outcome = {p.id: outcome_of(p) for p in attempts}

    counts = Counter(outcome.values())
    order = {key: i for i, (key, _label) in enumerate(OUTCOMES)}
    outcomes = sorted(
        (
            {"key": key, "label": label, "count": counts[key]}
            for key, label in OUTCOMES
            if counts[key]
        ),
        key=lambda o: (-o["count"], order[o["key"]]),
    )

    # Families: one account each (a family signs in with the student's login).
    by_family: dict[int | None, list[Payment]] = defaultdict(list)
    for p in attempts:
        if p.user_id is not None:
            by_family[p.user_id].append(p)
    tries = Counter()
    for family_attempts in by_family.values():
        first_approved = next(
            (i for i, p in enumerate(family_attempts) if outcome[p.id] == "approved"), None
        )
        if first_approved is None:
            # An attempt still in the bank's window is not «never paid» yet.
            if any(outcome[p.id] == "open" for p in family_attempts):
                continue
            tries["never"] += 1
        else:
            tries[
                ("first", "second")[first_approved] if first_approved < 2 else "third_or_more"
            ] += 1

    # Week by week (weeks start on Monday, in the school's time).
    weekly: dict = {}
    week = since_day - timedelta(days=since_day.weekday())
    while week <= today:
        weekly[week] = {"week": week.isoformat(), "attempts": 0, "approved": 0}
        week += timedelta(days=7)
    for p in attempts:
        day = timezone.localtime(p.created_at).date()
        bucket = weekly.get(day - timedelta(days=day.weekday()))
        if bucket is not None:
            bucket["attempts"] += 1
            bucket["approved"] += outcome[p.id] == "approved"

    minutes: dict[str, list[float]] = defaultdict(list)
    for p in attempts:
        spent = _minutes(p)
        if spent is not None and outcome[p.id] in ("approved", "cancelled", "expired"):
            minutes[outcome[p.id]].append(spent)

    total = len(attempts)
    families = len(by_family)
    paid = tries["first"] + tries["second"] + tries["third_or_more"]
    outages = [
        text
        for start, end, text in KNOWN_OUTAGES
        if any(start <= p.created_at <= end for p in left_out)
    ]
    return {
        "days": days,
        "since": since_day.isoformat(),
        "until": today.isoformat(),
        "attempts": total,
        "approved": counts["approved"],
        "refused": counts["refused"],
        "walked_away": sum(counts[key] for key in WALKED_AWAY),
        "families": families,
        "families_paid": paid,
        "outcomes": outcomes,
        "tries": [{"key": key, "label": label, "count": tries[key]} for key, label in TRIES],
        "weekly": list(weekly.values()),
        "median_minutes": {
            key: _median(minutes[key]) for key in ("approved", "cancelled", "expired")
        },
        "left_out": {"count": len(left_out), "periods": outages},
    }
