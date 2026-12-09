"""
payments/retry.py: «Reintento seguro», the server side of a card payment retry.

The platform never charges by itself: the card is typed in Banorte's window
and 3-D Secure needs the cardholder. A retry is always a NEW payment (new
``Idempotency-Key``, new control number, new checkout) that the family
completes in a new window. The portal may open that window by itself after a
temporary failure (``auto``); this module makes the limits hold on the server,
not only in the browser.

Both start endpoints (``POST /cafeteria/topup/`` and ``/cafeteria/topup/multi/``)
accept, optionally:

- ``retry_of``: the payment this one retries. It must be visible to the
  caller (their family's), FAILED, failed for a reason where nothing can have
  been charged (never ``expired``, ``superseded`` or ``bank_timeout``, whose
  hint is ``check_statement``), and for the same children and amounts.
- ``auto``: ``true`` when the portal started it by itself (a countdown, or
  «Reintentar ahora» on it). At most ``AUTO_RETRY_MAX`` automatic retries in
  one chain of retries, and at most ``CHILD_ATTEMPTS_MAX`` payments per child
  in ``CHILD_WINDOW``; beyond that ``429 retry_limit``. ``auto`` without
  ``retry_of`` is a window that never opened (nothing reached Banorte, so
  there is nothing to link): the per-child cap still applies. Manual retries
  (``auto`` false or absent) are not capped here.

The link is kept in ``Payment.gateway_raw`` (``retry_of``, ``auto_retry``; no
migration), which ``Payment.save`` preserves across every settlement.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal, InvalidOperation

from django.db.models import Q
from django.utils import timezone
from rest_framework.response import Response

from apps.core.exceptions import error_body

from .models import RETRY_HINTS, Payment

AUTO_RETRY_MAX = 2
CHILD_ATTEMPTS_MAX = 3
CHILD_WINDOW = timedelta(minutes=15)
# A payment whose card may have been charged is never retried in one tap.
MAY_BE_CHARGED = frozenset(r for r, hint in RETRY_HINTS.items() if hint == "check_statement")
_CHAIN_LIMIT = 25


@dataclass
class RetryRequest:
    previous: Payment | None
    auto: bool

    def link(self) -> dict:
        """What the new payment records in ``gateway_raw``."""
        if self.previous is None and not self.auto:
            return {}
        link = {"auto_retry": self.auto}
        if self.previous is not None:
            link["retry_of"] = self.previous.pk
        return link


class RetryRefused(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message

    def response(self) -> Response:
        return Response(error_body(self.message, code=self.code), status=self.status)


def _flag(value) -> bool | None:
    if value in (None, ""):
        return False
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in ("true", "1", "yes", "si", "sí"):
        return True
    if text in ("false", "0", "no"):
        return False
    return None


def _amount(value) -> Decimal | None:
    try:
        return Decimal(str(value)).quantize(Decimal("0.01"))
    except (InvalidOperation, TypeError, ValueError):
        return None


def parts_of(payment: Payment) -> list[tuple[int, Decimal]]:
    """The children and amounts a payment was for, sorted."""
    if payment.related_topup_id is not None:
        topup = payment.related_topup
        return [(topup.student_id, _amount(topup.amount))] if topup is not None else []
    return sorted((t.student_id, _amount(t.amount)) for t in payment.group_topups.all())


def auto_retries_in_chain(payment: Payment) -> int:
    """Automatic retries in the chain that ends at ``payment`` (itself included)."""
    count, seen, current = 0, set(), payment
    for _ in range(_CHAIN_LIMIT):
        if current is None or current.pk in seen:
            break
        seen.add(current.pk)
        if current.is_auto_retry:
            count += 1
        previous_id = current.retry_of_id
        current = Payment.objects.filter(pk=previous_id).first() if previous_id else None
    return count


def recent_attempts(student_id: int, now=None) -> int:
    """Card payments started for this child in the last ``CHILD_WINDOW``."""
    since = (now or timezone.now()) - CHILD_WINDOW
    return (
        Payment.objects.filter(payment_type=Payment.Type.CAFETERIA, created_at__gte=since)
        .filter(Q(related_topup__student_id=student_id) | Q(group_topups__student_id=student_id))
        .distinct()
        .count()
    )


def check(request, parts) -> RetryRequest:
    """Validate ``retry_of``/``auto`` of a start request for ``parts``
    (``[(student, amount), ...]``). Raises ``RetryRefused``."""
    from .services import payments_visible_to

    data = request.data if hasattr(request.data, "get") else {}
    auto = _flag(data.get("auto"))
    if auto is None:
        raise RetryRefused(400, "retry_invalid", "El campo «auto» debe ser verdadero o falso.")
    raw_id = data.get("retry_of")
    previous = None
    if raw_id not in (None, ""):
        if not str(raw_id).isdigit():
            raise RetryRefused(400, "retry_invalid", "El pago a reintentar no es válido.")
        previous = (
            payments_visible_to(request.user)
            .filter(pk=int(raw_id), payment_type=Payment.Type.CAFETERIA)
            .select_related("related_topup")
            .first()
        )
        if previous is None:
            raise RetryRefused(
                400, "retry_not_found", "No encontramos el pago que se quiere reintentar."
            )
        if previous.status != Payment.Status.FAILED:
            raise RetryRefused(
                400,
                "retry_not_failed",
                "Ese pago no terminó con error, así que no se puede reintentar. Revise su estado.",
            )
        if previous.failure_reason() in MAY_BE_CHARGED:
            raise RetryRefused(
                400,
                "retry_may_be_charged",
                "Es posible que ese pago sí se haya cobrado: no pague de nuevo todavía. Revise su "
                "estado de cuenta o espere a que el colegio lo confirme con el banco.",
            )
        wanted = sorted((getattr(s, "pk", s), _amount(a)) for s, a in parts)
        if parts_of(previous) != wanted:
            raise RetryRefused(
                400,
                "retry_mismatch",
                "El reintento debe ser para los mismos alumnos y montos del pago anterior.",
            )

    if auto:
        if previous is not None and auto_retries_in_chain(previous) >= AUTO_RETRY_MAX:
            raise RetryRefused(
                429,
                "retry_limit",
                "Ya intentamos de nuevo este pago dos veces por usted. Si desea, inténtelo usted "
                "mismo o recargue en efectivo en la caja de cafetería.",
            )
        now = timezone.now()
        for student, _ in parts:
            if recent_attempts(getattr(student, "pk", student), now) >= CHILD_ATTEMPTS_MAX:
                raise RetryRefused(
                    429,
                    "retry_limit",
                    "Hubo varios intentos de pago para este alumno en los últimos 15 minutos. Espere "
                    "unos minutos e inténtelo usted mismo, o recargue en efectivo en la caja de "
                    "cafetería.",
                )
    return RetryRequest(previous=previous, auto=bool(auto))
