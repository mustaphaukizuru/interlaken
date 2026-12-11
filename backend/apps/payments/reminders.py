"""
payments/reminders.py — a gentle notice to a family that left a card top-up unfinished.

Most card attempts that do not end in a charge are the family leaving
Banorte's window: closing it, letting it expire, or opening another attempt
(``payments.attempts``). Those endings tell the family nothing: the parent was
looking at the screen. Some of them never come back that day, and the child
has no balance.

With ``UNFINISHED_PAYMENT_REMINDERS=true``, ``send_unfinished_reminders`` tells
the family once, some time later: the top-up was not completed, nothing was
charged, and where to try again. OFF by default: the school decides whether
families get this message.

Each rule below is a guard against bothering a family wrongly:

* only an attempt the family left (cancelled, expired, replaced), that ended
  between ``WAIT`` and ``MAX_AGE`` ago. An attempt the bank refused or could
  not confirm already has its own message;
* nothing since: no top-up of any kind for that child (another card attempt,
  a payment at the front desk) was started after it;
* one notice per attempt, and at most one per child every ``PER_CHILD`` days;
* only between 08:00 and 20:00 school time;
* never for an attempt made during a known outage, and never while «Salud de
  pagos» reports a problem: no invitation to a payment that will fail;
* never for a bank simulation once payments are live.

Read-only for money: it never writes a ``Payment`` or a ``TopUpRequest``. What
was already sent is kept in ``OpsStatus`` (``unfinished_payment_reminders``).
"""

from __future__ import annotations

import logging
from datetime import datetime, time, timedelta

from django.conf import settings
from django.db.models import Q
from django.utils import timezone

from apps.core.models import OpsStatus

from . import health
from .attempts import _in_outage
from .models import Payment
from .ops_alerts import SCHOOL_TZ

logger = logging.getLogger(__name__)

STATE_KEY = "unfinished_payment_reminders"

#: The endings that are the family leaving the bank's window.
LEFT_REASONS = frozenset({"cancelled", "expired", "superseded"})

WAIT = timedelta(minutes=45)  # after the attempt ended: the family may still be trying
MAX_AGE = timedelta(hours=20)  # an evening attempt is still told the next morning
PER_CHILD = timedelta(days=7)
KEEP_STATE = timedelta(days=30)
QUIET_BEFORE, QUIET_FROM = time(8, 0), time(20, 0)

TITLE = "Recarga de cafetería sin terminar"


def enabled() -> bool:
    return bool(getattr(settings, "UNFINISHED_PAYMENT_REMINDERS", False))


def _ended_at(payment: Payment) -> datetime:
    return payment.completed_at or payment.updated_at or payment.created_at


def _reason(payment: Payment) -> str:
    try:
        return payment.failure_reason()
    except Exception:  # noqa: BLE001 - an odd stored answer is simply not reminded
        return ""


def _load_state(now) -> dict:
    """``{"payments": {id: iso}, "children": {id: iso}}`` without what is too old to matter."""
    raw = OpsStatus.get(STATE_KEY) or {}
    floor = (now - KEEP_STATE).isoformat()
    return {
        group: {
            k: v for k, v in (raw.get(group) or {}).items() if isinstance(v, str) and v >= floor
        }
        for group in ("payments", "children")
    }


def _payments_broken(now) -> bool:
    """True when «Salud de pagos» reports a problem. Unknown counts as broken:
    without a verdict nobody is invited to pay."""
    try:
        return health.snapshot(now)["verdict"]["level"] == health.PROBLEM
    except Exception:  # noqa: BLE001
        logger.exception("unfinished reminders: could not read the payments health")
        return True


def message_for(student, amount) -> dict:
    """The notice, as ``portal.services.notify`` takes it."""
    from apps.cafeteria.schedule import format_amount
    from apps.cafeteria.services import family_cafeteria_path
    from apps.portal.emailing import person_initial

    name = student.user.full_name
    paid = format_amount(amount)
    text = (
        f"Inició una recarga de {paid} para la cafetería de {name} y no se completó. "
        f"No se realizó ningún cargo a su tarjeta. Si aún desea recargar, puede hacerlo "
        f"desde el portal. Si ya recargó de otra forma o ya no la necesita, no tiene que "
        f"hacer nada."
    )
    return {
        "title": TITLE,
        "message": text,
        "details": [
            ("Alumno", person_initial(student.user)),
            ("Monto", paid),
            ("Cargo", "No se realizó ningún cargo"),
        ],
        "cta_label": "Recargar saldo",
        "url": family_cafeteria_path(student),
    }


def due_reminders(now=None) -> tuple[list[dict], dict]:
    """``(reminders, skipped)``: what would be sent now, and why the rest is not.

    A reminder is ``{"payment", "topup", "student", "amount"}``. Nothing is
    written and nobody is told here.
    """
    from apps.cafeteria.models import TopUpRequest
    from apps.cafeteria.services import payment_topups, topup_amount

    now = now or timezone.now()
    skipped: dict[str, int] = {}

    def skip(why: str) -> None:
        skipped[why] = skipped.get(why, 0) + 1

    local = timezone.localtime(now, SCHOOL_TZ).time()
    if not (QUIET_BEFORE <= local < QUIET_FROM):
        return [], {"quiet_hours": 1}
    if _payments_broken(now):
        return [], {"payments_health": 1}

    state = _load_state(now)
    child_floor = (now - PER_CHILD).isoformat()
    candidates = (
        health.card_payments(now - MAX_AGE - timedelta(hours=2), now)
        .filter(status=Payment.Status.FAILED)
        .order_by("created_at", "id")
    )
    reminders: list[dict] = []
    told_now: set[int] = set()
    for payment in candidates:
        ended = _ended_at(payment)
        if not (WAIT <= now - ended <= MAX_AGE):
            continue  # too soon or too old: not a decision worth counting
        if _reason(payment) not in LEFT_REASONS:
            continue  # refused, unconfirmed or checked by staff: it has its own message
        if str(payment.pk) in state["payments"]:
            skip("already_told")
            continue
        if _in_outage(payment.created_at):
            skip("outage")
            continue
        for topup in payment_topups(payment):
            student = topup.student
            if student is None or getattr(student.user, "is_active", True) is False:
                skip("no_student")
                continue
            later_topup = TopUpRequest.objects.filter(
                student=student, created_at__gt=topup.created_at
            ).exists()
            # A new attempt can also reuse the same top-up row: look at payments too.
            later_payment = (
                Payment.objects.filter(
                    payment_type=Payment.Type.CAFETERIA, created_at__gt=payment.created_at
                )
                .filter(Q(related_topup__student=student) | Q(group_topups__student=student))
                .exists()
            )
            if later_topup or later_payment:
                skip("tried_again_or_paid")
                continue
            if student.pk in told_now or state["children"].get(str(student.pk), "") >= child_floor:
                skip("told_this_week")
                continue
            told_now.add(student.pk)
            reminders.append(
                {
                    "payment": payment,
                    "topup": topup,
                    "student": student,
                    "amount": topup_amount(payment, topup),
                }
            )
    return reminders, skipped


def send_unfinished_reminders(now=None, *, dry_run: bool = False) -> dict:
    """Send what ``due_reminders`` finds. ``{"sent", "people", "skipped", "payments"}``.

    Does nothing unless ``UNFINISHED_PAYMENT_REMINDERS`` is on; ``dry_run``
    reports what it would send, on or off, and sends and records nothing.
    """
    from apps.accounts.family import family_notify_recipients
    from apps.portal.models import Notification
    from apps.portal.services import copy_to_family, notify

    now = now or timezone.now()
    if not enabled() and not dry_run:
        return {"sent": 0, "people": 0, "skipped": {"off": 1}, "payments": []}

    reminders, skipped = due_reminders(now)
    result = {
        "sent": 0,
        "people": 0,
        "skipped": skipped,
        "payments": [r["payment"].pk for r in reminders],
    }
    if dry_run or not reminders:
        result["sent"] = len(reminders) if dry_run else 0
        return result

    state = _load_state(now)
    stamp = now.isoformat()
    for reminder in reminders:
        student = reminder["student"]
        notice = message_for(student, reminder["amount"])
        people = 0
        for person in family_notify_recipients(student):
            notify(
                person,
                Notification.NotifType.PAYMENT,
                notice["title"],
                notice["message"],
                fanout=False,
                details=notice["details"],
                cta_label=notice["cta_label"],
                url=notice["url"],
            )
            people += 1
        copy_to_family(student, Notification.NotifType.PAYMENT, notice["title"], notice["message"])
        # Recorded even when nobody could be reached: asking again every half
        # hour would not find a recipient either.
        state["payments"][str(reminder["payment"].pk)] = stamp
        state["children"][str(student.pk)] = stamp
        OpsStatus.set(STATE_KEY, state)
        result["sent"] += 1
        result["people"] += people
    logger.info(
        "unfinished reminders: %s sent to %s people (payments %s)",
        result["sent"],
        result["people"],
        result["payments"],
    )
    return result
