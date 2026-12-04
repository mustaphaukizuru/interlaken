"""
payments/idempotency.py: the optional ``Idempotency-Key`` header on the two
card top-up start endpoints (``POST /cafeteria/topup/`` and
``POST /cafeteria/topup/multi/``).

A Banorte sale is single-use per control number, so a start must never run
twice for one press of «Pagar»: a double tap, a network retry of the same
request or a request replayed after the answer was lost. The supersede logic
(``services.reuse_or_clear_cafeteria_checkout``) already keeps one open
checkout per child when the starts come one after the other, but two starts
that run AT THE SAME TIME both find nothing to supersede and both create a
payment. The key closes that gap:

- The client sends a fresh UUID per press of «Pagar» and the same UUID when it
  retries that same request.
- The key is stored, scoped to the caller (``<user id>:<uuid>``), on the
  ``Payment`` it created, under a unique index: a replay, even one running
  concurrently with the original, can never create a second payment or top-up.
- A replay answers ``409 {code: "idempotent_replay", payment_id, status,
  failure_reason, retry_hint}`` and never the checkout again: the control
  number may already have reached Banorte, so it is never handed out twice.
  The client polls ``GET /payments/<payment_id>/``, or starts over with a new
  key (a new attempt then supersedes the old one, as always).

Without the header nothing changes. Keys never expire (a UUID is never reused
by a sane client); the 30-minute replay window the frontend relies on is
therefore always met.
"""

from __future__ import annotations

import uuid

from rest_framework.response import Response

from apps.core.exceptions import error_body

from .models import Payment

HEADER = "Idempotency-Key"


class InvalidKey(ValueError):
    pass


def scoped_key(request) -> str | None:
    """The caller-scoped key from the header, ``None`` without one.

    Raises ``InvalidKey`` when the header is present but not a UUID."""
    raw = (request.headers.get(HEADER) or "").strip()
    if not raw:
        return None
    try:
        value = uuid.UUID(raw)
    except (ValueError, AttributeError, TypeError):
        raise InvalidKey(raw) from None
    return f"{request.user.pk}:{value}"


def invalid_key_response() -> Response:
    return Response(
        error_body(
            "El encabezado Idempotency-Key debe ser un UUID.", code="idempotency_key_invalid"
        ),
        status=400,
    )


def find(key: str | None) -> Payment | None:
    if not key:
        return None
    return Payment.objects.filter(idempotency_key=key).first()


def replay_response(payment: Payment) -> Response:
    """The answer to a replayed start: the original payment, never its checkout."""
    return Response(
        {
            **error_body(
                "Este pago ya se inició. Revise su estado antes de intentar de nuevo.",
                code="idempotent_replay",
            ),
            "payment_id": payment.pk,
            "status": payment.status,
            "failure_reason": payment.failure_reason(),
            "retry_hint": payment.retry_hint(),
        },
        status=409,
    )

