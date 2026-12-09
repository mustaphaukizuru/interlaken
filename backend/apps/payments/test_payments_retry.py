"""«Reintento seguro» (2026-12-07): the server side of a card payment retry.

A retry is always a NEW payment the family completes in a new Banorte window;
the portal may open that window by itself after a temporary failure. The
start endpoints check ``retry_of``/``auto`` so the limits hold on the server:
same family, FAILED, never a reason where the card may have been charged,
same children and amounts, and at most 2 automatic retries per chain and 3
attempts per child in 15 minutes for automatic ones. Manual retries are not
capped. The link survives every settlement.
"""

from datetime import timedelta

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import AdminFactory, ParentFactory, StudentProfileFactory
from apps.payments import test_banorte as tb
from apps.payments.models import BanorteCheckout, Payment
from apps.payments.serializers import AdminPaymentSerializer
from apps.payments.test_banorte import BILLING, _bank_answer, _family, _report

banorte = tb.banorte
cert_bundle = tb.cert_bundle

pytestmark = pytest.mark.django_db

TEMPORARY = {
    "id": 3,
    "message": "operationError : Por el momento no se pudo realizar la operación. "
    "Intente más tarde",
}


def _start(client, parent, student, amount="200.00", **extra):
    client.force_authenticate(user=parent)
    body = {
        "student": student.pk,
        "amount": amount,
        "method": "online",
        "billing": BILLING,
        **extra,
    }
    return client.post(reverse("cafeteria-topup"), body, format="json")


def _start_multi(client, parent, kids, amounts=("100.00", "150.00"), **extra):
    client.force_authenticate(user=parent)
    body = {
        "children": [{"student": k.pk, "amount": a} for k, a in zip(kids, amounts, strict=True)],
        "billing": BILLING,
        **extra,
    }
    return client.post(reverse("cafeteria-topup-multi"), body, format="json")


def _failed(client, parent, student, response=None, event="error", amount="200.00"):
    """A started payment that Banorte's window closed with ``response``."""
    resp = _start(client, parent, student, amount=amount)
    assert resp.status_code == 201, resp.data
    answer = _report(client, resp.data["payment_id"], event, response or TEMPORARY)
    assert answer.data["status"] == "failed", answer.data
    return Payment.objects.get(pk=resp.data["payment_id"])


def _age(payment, minutes):
    Payment.objects.filter(pk=payment.pk).update(
        created_at=timezone.now() - timedelta(minutes=minutes)
    )


class TestWhatMayBeRetried:
    def test_a_temporary_banorte_error_may_be_retried_automatically_and_the_link_is_kept(
        self, api_client, banorte
    ):
        parent, student = _family()
        previous = _failed(api_client, parent, student)
        assert previous.failure_reason() == "bank_unavailable"

        resp = _start(api_client, parent, student, retry_of=previous.pk, auto=True)

        assert resp.status_code == 201, resp.data
        retry = Payment.objects.get(pk=resp.data["payment_id"])
        assert retry.pk != previous.pk
        assert retry.retry_of_id == previous.pk and retry.is_auto_retry
        # A new checkout, never the old control number.
        assert (
            BanorteCheckout.objects.get(payment=retry).control_number
            != BanorteCheckout.objects.get(payment=previous).control_number
        )
        assert AdminPaymentSerializer(retry).data["retry_of"] == previous.pk
        assert AdminPaymentSerializer(retry).data["auto_retry"] is True

    @pytest.mark.parametrize(
        "event, response, reason",
        [
            ("cancel", {"id": 1, "message": "operationCancel"}, "cancelled"),
            ("error", {"status3D": "423"}, "auth_3ds"),
        ],
    )
    def test_other_no_charge_reasons_may_be_retried(
        self, api_client, banorte, event, response, reason
    ):
        parent, student = _family()
        previous = _failed(api_client, parent, student, response, event=event)
        assert previous.failure_reason() == reason
        assert _start(api_client, parent, student, retry_of=previous.pk).status_code == 201

    @pytest.mark.parametrize(
        "stage, reason",
        [
            ("expire", "expired"),
            ("supersede", "superseded"),
            ("bank_timeout", "bank_timeout"),
        ],
    )
    def test_never_when_the_card_may_have_been_charged(self, api_client, banorte, stage, reason):
        parent, student = _family()
        resp = _start(api_client, parent, student)
        previous = Payment.objects.get(pk=resp.data["payment_id"])
        previous.mark_failed("prueba", stage=stage)
        assert previous.failure_reason() == reason

        for auto in (True, False):
            refused = _start(api_client, parent, student, retry_of=previous.pk, auto=auto)
            assert refused.status_code == 400
            assert refused.data["code"] == "retry_may_be_charged"
            assert "no pague de nuevo todavía" in refused.data["detail"]

    @pytest.mark.parametrize("status", [Payment.Status.PENDING, Payment.Status.SUCCESS])
    def test_only_a_failed_payment(self, api_client, banorte, status):
        parent, student = _family()
        resp = _start(api_client, parent, student)
        Payment.objects.filter(pk=resp.data["payment_id"]).update(status=status)
        refused = _start(api_client, parent, student, retry_of=resp.data["payment_id"], auto=True)
        assert refused.status_code == 400 and refused.data["code"] == "retry_not_failed"

    def test_only_the_callers_family(self, api_client, banorte):
        parent, student = _family()
        previous = _failed(api_client, parent, student)
        other, other_child = _family()
        refused = _start(api_client, other, other_child, retry_of=previous.pk, auto=True)
        assert refused.status_code == 400 and refused.data["code"] == "retry_not_found"
        # And nothing was started for it.
        assert not Payment.objects.filter(related_topup__student=other_child).exists()

    def test_the_same_child_and_amount(self, api_client, banorte):
        parent, student = _family()
        sibling = StudentProfileFactory(parents=[parent])
        previous = _failed(api_client, parent, student)
        refused = _start(api_client, parent, student, amount="150.00", retry_of=previous.pk)
        assert refused.status_code == 400 and refused.data["code"] == "retry_mismatch"
        refused = _start(api_client, parent, sibling, retry_of=previous.pk)
        assert refused.status_code == 400 and refused.data["code"] == "retry_mismatch"

    def test_several_children_the_same_children_and_amounts(self, api_client, banorte):
        parent = ParentFactory()
        kids = [StudentProfileFactory(parents=[parent]) for _ in range(2)]
        resp = _start_multi(api_client, parent, kids)
        assert resp.status_code == 201, resp.data
        _report(api_client, resp.data["payment_id"], "error", TEMPORARY)
        previous = resp.data["payment_id"]

        assert (
            _start_multi(api_client, parent, kids, ("100.00", "120.00"), retry_of=previous).data[
                "code"
            ]
            == "retry_mismatch"
        )
        # One child alone is not the same top-up.
        assert (
            _start(api_client, parent, kids[0], amount="100.00", retry_of=previous).data["code"]
            == "retry_mismatch"
        )
        ok = _start_multi(
            api_client,
            parent,
            list(reversed(kids)),
            ("150.00", "100.00"),
            retry_of=previous,
            auto=True,
        )
        assert ok.status_code == 201, ok.data
        retry = Payment.objects.get(pk=ok.data["payment_id"])
        assert retry.retry_of_id == previous and retry.is_auto_retry

    @pytest.mark.parametrize(
        "body, code",
        [
            ({"retry_of": "abc"}, "retry_invalid"),
            ({"retry_of": 99999999}, "retry_not_found"),
            ({"auto": "quizás"}, "retry_invalid"),
        ],
    )
    def test_bad_input(self, api_client, banorte, body, code):
        parent, student = _family()
        refused = _start(api_client, parent, student, **body)
        assert refused.status_code == 400 and refused.data["code"] == code


class TestAutomaticRetryCaps:
    def test_at_most_two_automatic_retries_in_a_chain(self, api_client, banorte):
        parent, student = _family()
        first = _failed(api_client, parent, student)
        chain = [first]
        for _ in range(2):
            # Older than 15 minutes: only the chain cap is tested here.
            for p in chain:
                _age(p, 30)
            resp = _start(api_client, parent, student, retry_of=chain[-1].pk, auto=True)
            assert resp.status_code == 201, resp.data
            _report(api_client, resp.data["payment_id"], "error", TEMPORARY)
            chain.append(Payment.objects.get(pk=resp.data["payment_id"]))
        for p in chain:
            _age(p, 30)

        refused = _start(api_client, parent, student, retry_of=chain[-1].pk, auto=True)
        assert refused.status_code == 429
        assert refused.data["code"] == "retry_limit"
        assert "dos veces" in refused.data["detail"]
        # The family may still retry by themselves: manual retries are not capped.
        manual = _start(api_client, parent, student, retry_of=chain[-1].pk, auto=False)
        assert manual.status_code == 201, manual.data
        assert Payment.objects.get(pk=manual.data["payment_id"]).is_auto_retry is False

    def test_at_most_three_attempts_per_child_in_15_minutes(self, api_client, banorte):
        parent, student = _family()
        attempts = [_failed(api_client, parent, student) for _ in range(3)]

        refused = _start(api_client, parent, student, retry_of=attempts[-1].pk, auto=True)
        assert refused.status_code == 429 and refused.data["code"] == "retry_limit"
        assert "15 minutos" in refused.data["detail"]
        # A window that never opened (no retry_of) is capped the same way.
        assert _start(api_client, parent, student, auto=True).status_code == 429

        manual = _start(api_client, parent, student, retry_of=attempts[-1].pk)
        assert manual.status_code == 201, manual.data

        # Older than 15 minutes, they no longer count.
        for p in Payment.objects.filter(related_topup__student=student):
            _age(p, 20)
        last = Payment.objects.filter(related_topup__student=student).order_by("-pk").first()
        last.mark_failed("prueba", stage="cancel")
        assert _start(api_client, parent, student, retry_of=last.pk, auto=True).status_code == 201

    def test_an_automatic_retry_after_a_window_that_never_opened_has_no_link(
        self, api_client, banorte
    ):
        parent, student = _family()
        resp = _start(api_client, parent, student, auto=True)
        assert resp.status_code == 201, resp.data
        payment = Payment.objects.get(pk=resp.data["payment_id"])
        assert payment.is_auto_retry and payment.retry_of_id is None

    def test_a_plain_start_records_nothing(self, api_client, banorte):
        parent, student = _family()
        resp = _start(api_client, parent, student)
        payment = Payment.objects.get(pk=resp.data["payment_id"])
        assert payment.retry_of_id is None and not payment.is_auto_retry
        assert "retry_of" not in payment.gateway_raw and "auto_retry" not in payment.gateway_raw


@pytest.mark.usefixtures("instant_topups")
class TestTheLinkSurvivesSettlement:
    def test_an_approval_keeps_it(self, api_client, banorte):
        AdminFactory(email="direccion@example.mx")
        parent, student = _family()
        previous = _failed(api_client, parent, student)
        resp = _start(api_client, parent, student, retry_of=previous.pk, auto=True)
        checkout = BanorteCheckout.objects.get(payment_id=resp.data["payment_id"])

        assert (
            _report(api_client, checkout.payment_id, "success", _bank_answer(checkout)).data[
                "status"
            ]
            == "success"
        )
        retry = Payment.objects.get(pk=checkout.payment_id)
        assert retry.status == Payment.Status.SUCCESS
        assert retry.retry_of_id == previous.pk and retry.is_auto_retry
        assert AdminPaymentSerializer(retry).data["retry_of"] == previous.pk

    def test_a_failure_keeps_it(self, api_client, banorte):
        parent, student = _family()
        previous = _failed(api_client, parent, student)
        resp = _start(api_client, parent, student, retry_of=previous.pk)
        _report(
            api_client, resp.data["payment_id"], "cancel", {"id": 1, "message": "operationCancel"}
        )
        retry = Payment.objects.get(pk=resp.data["payment_id"])
        assert retry.status == Payment.Status.FAILED and retry.failure_reason() == "cancelled"
        assert retry.retry_of_id == previous.pk and retry.is_auto_retry is False
        retry.mark_failed("otra vez", stage="cancel")
        assert Payment.objects.get(pk=retry.pk).retry_of_id == previous.pk
