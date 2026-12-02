"""
payments/services.py — checkout reuse + stale PENDING expiry.

Concurrent initiate calls (double-tab, retry) must not leave two open
checkouts that can both be charged. A gateway whose checkout can be reopened
reuses a fresh one; a single-use checkout (Banorte: one controlNumber per
attempt) supersedes every open one. Stale ones are always failed before a
replacement is created. Superseded/expired payments are *soft* failures: a late
approval for them is still credited.
"""
from __future__ import annotations

import logging
from datetime import timedelta
from decimal import Decimal

from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from .models import Payment

logger = logging.getLogger(__name__)

# Default window for considering an open checkout still usable.
DEFAULT_OPEN_CHECKOUT_MINUTES = 45


def open_checkout_ttl_minutes() -> int:
    return int(getattr(
        settings, 'OPEN_CHECKOUT_TTL_MINUTES', DEFAULT_OPEN_CHECKOUT_MINUTES))


def _fresh_cutoff(minutes: int | None = None):
    return timezone.now() - timedelta(minutes=minutes or open_checkout_ttl_minutes())


def _open_pending_qs():
    """PENDING payments that never advanced past checkout (no gateway tx id)."""
    return Payment.objects.filter(status=Payment.Status.PENDING).filter(
        Q(gateway_tx_id__isnull=True) | Q(gateway_tx_id=''),
    )


def fail_checkout_if_still_open(pk, *, reason: str, stage: str) -> bool:
    """Soft-fail one checkout row — but ONLY if it is still an open checkout.

    The expire/supersede sweeps snapshot open PENDING payments without a lock,
    then write FAILED. A SUCCESS webhook can commit between that snapshot and
    the write; a blind ``mark_failed`` would then overwrite SUCCESS while the
    cafeteria ledger keeps the credit — books that
    disagree until the gateway happens to replay. This guard re-reads the row
    under ``select_for_update`` and re-checks the open-checkout condition
    (PENDING and no gateway tx id) before failing it, so a payment finalized —
    or even just advanced by a non-terminal gateway notification — since the
    snapshot is left untouched.

    Returns True when the payment was failed, False when it was skipped.
    """
    with transaction.atomic():
        payment = Payment.objects.select_for_update().filter(pk=pk).first()
        if payment is None:
            return False
        if payment.status != Payment.Status.PENDING or (payment.gateway_tx_id or ''):
            return False
        payment.mark_failed(reason, stage=stage)
        _cascade_fail_linked_topup(payment)
        return True


def reuse_or_clear_cafeteria_checkout(
    student, *, amount: Decimal, gateway_name: str, allow_reuse: bool = True,
) -> Payment | None:
    """Return a matching fresh cafeteria checkout, or clear incompatible/stale ones.

    Match requires same student, amount, and gateway (and ``allow_reuse``). A
    mismatched, stale or non-reusable open checkout is failed so a new
    TopUpRequest + Payment can be created.
    """
    open_payments = list(
        _open_pending_qs()
        .filter(
            payment_type=Payment.Type.CAFETERIA,
            related_topup__student=student,
            related_topup__isnull=False,
        )
        .select_related('related_topup')
        .order_by('-created_at')
    )
    # An open payment for several children that includes this student (D3) is
    # never reused for one child: a new attempt supersedes it.
    supersede_group_checkouts([student])
    if not open_payments:
        return None

    cutoff = _fresh_cutoff()
    amount = Decimal(amount)
    reusable = None
    for payment in open_payments:
        same = (
            allow_reuse
            and payment.amount == amount
            and payment.gateway == gateway_name
            and payment.created_at >= cutoff
        )
        if same and reusable is None:
            reusable = payment
        else:
            if payment.amount != amount or payment.gateway != gateway_name:
                reason = 'checkout superseded — amount/gateway change'
            elif not allow_reuse:
                reason = 'checkout superseded — new single-use attempt'
            else:
                reason = 'checkout superseded — stale open session'

            if fail_checkout_if_still_open(payment.pk, reason=reason, stage='supersede'):
                logger.info(
                    'Superseded cafeteria checkout payment=%s student=%s (%s)',
                    payment.id, student.id, reason,
                )
    return reusable


def supersede_group_checkouts(students) -> int:
    """Soft-fail every open payment for several children (``group_topups``)
    that includes one of ``students``: Banorte checkouts are single-use, so a
    new attempt for any of those children replaces it. Returns how many."""
    pks = list(
        _open_pending_qs()
        .filter(payment_type=Payment.Type.CAFETERIA, related_topup__isnull=True,
                group_topups__student__in=list(students))
        .values_list('pk', flat=True).distinct())
    count = 0
    for pk in pks:
        if fail_checkout_if_still_open(
                pk, reason='checkout superseded — new single-use attempt', stage='supersede'):
            count += 1
    return count


def _cascade_fail_linked_topup(payment: Payment) -> None:
    """Mark the linked cafeteria top-up(s) failed when their Payment soft-fails
    (one child's ``related_topup``, or every child of a several-children payment)."""
    from apps.cafeteria.services import fail_online_topup, payment_topups

    if not payment_topups(payment):
        return
    fail_online_topup(payment)


def expire_stale_checkouts(*, older_than_minutes: int | None = None) -> int:
    """Mark stale open PENDING payments as FAILED. Returns count updated.

    Two-phase on purpose: an unlocked pk snapshot, then a per-row locked
    re-check (``fail_checkout_if_still_open``) so a payment captured between
    the snapshot and the write is never clobbered. ``created_at`` is immutable,
    so re-checking only status/tx-id under the lock is sufficient.
    """
    minutes = older_than_minutes if older_than_minutes is not None else open_checkout_ttl_minutes()
    cutoff = timezone.now() - timedelta(minutes=minutes)
    pks = list(
        _open_pending_qs().filter(created_at__lt=cutoff).values_list('pk', flat=True))
    count = 0
    for pk in pks:
        if fail_checkout_if_still_open(
            pk,
            reason=f'checkout expired after {minutes}m without capture',
            stage='expire',
        ):
            count += 1
    if count:
        logger.info('expire_stale_checkouts: marked %s payments FAILED', count)
    return count


def payments_visible_to(user):
    """Payments the family portal actor may list/poll.

    Includes the caller's own rows plus cafeteria top-up payments for the
    family's students (``accounts.family.family_students``: linked children,
    the school-email login's own profile, siblings of its Family). Admins see
    everything.
    """
    from django.db.models import Q

    from apps.accounts.family import family_students
    from apps.core.areas import has_area

    # Admins, and "Cafetería y pagos" staff (receipts from the admin ledger).
    if has_area(user, 'cafeteria'):
        return Payment.objects.all()

    # Resolve the family's student ids once — filtering on id lists keeps the
    # guardian M2M join (which multiplied rows and forced DISTINCT over a wide
    # join) out of every history/detail query. Linked children, the login's
    # own profile and its Family's siblings (accounts.family.family_students).
    student_ids = list(family_students(user).values_list('pk', flat=True))

    # A payment for several children (D3) belongs to the family of each child
    # it pays for (subquery: no join that multiplies rows).
    from apps.cafeteria.models import TopUpRequest

    group_ids = (TopUpRequest.objects.filter(student_id__in=student_ids, group_payment__isnull=False)
                 .values('group_payment_id'))
    q = Q(user=user) | Q(related_topup__student_id__in=student_ids) | Q(pk__in=group_ids)

    # related_topup is a forward FK, so the join never multiplies rows;
    # DISTINCT kept so the money-path query result shape stays provably stable.
    return Payment.objects.filter(q).distinct()
