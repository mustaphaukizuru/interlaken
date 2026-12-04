"""Card payment reliability (2026-12-04, after the controlNumber incident).

* The Banorte result endpoint is safe to replay: every callback shape seen in
  production (117 card payments) is replayed and never credits twice; a replay
  on a final payment writes nothing at all.
* 3-D Secure stops (status3D 423/451/438/102 as ``onSuccess`` without
  ``data``) close at once as soft failures with their own reason.
* A result that arrives 16 minutes later, after the access token was
  refreshed, still settles once.
* ``Idempotency-Key`` on both card start endpoints: a replay never creates a
  second payment or top-up and never hands out the control number again.
* ``retry_hint`` for «Intentar de nuevo».
* The hourly card success-rate alert and ``check_banorte``'s dry run.
"""

import socket
import uuid
from datetime import datetime, timedelta
from decimal import Decimal
from io import StringIO
from unittest.mock import patch

import pytest
from django.core.management import CommandError, call_command
from django.forms.models import model_to_dict
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient
from rest_framework_simplejwt.tokens import AccessToken

from apps.accounts.factories import AdminFactory
from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction, TopUpRequest
from apps.cafeteria.services import payment_topups
from apps.core.models import OpsStatus
from apps.payments import idempotency, ops_alerts
from apps.payments import test_banorte as tb
from apps.payments.gateways.banorte import STATUS_3D_OUTCOMES, dry_run_checkouts
from apps.payments.models import FAILURE_LABELS, RETRY_HINTS, BanorteCheckout, Payment
from apps.payments.services import expire_stale_checkouts
from apps.payments.test_banorte import BILLING, _bank_answer, _family, _report, _start
from apps.portal.models import Notification

# The Banorte fixtures (fake configuration, certificate).
banorte = tb.banorte
cert_bundle = tb.cert_bundle

pytestmark = pytest.mark.django_db

MULTI = "cafeteria-topup-multi"
OPERATION_ERROR = (
    "operationError : Revise parámetros de envío El campo controlNumber debe contener datos "
    " alfanumérico"
)


def _no_data(status_3d):
    """``onSuccess`` without the encrypted Payworks result, as production saw it."""
    return lambda c: {
        "status3D": status_3d,
        "id": 2,
        "message": "operationSuccessfully",
        "numeroControl": c.control_number,
    }


# (mode PRD) event, response, and what the payment must become.
SHAPES = {
    "approved": ("success", lambda c: _bank_answer(c), "success", ""),
    "operation_error": (
        "error", lambda c: {"id": 3, "message": OPERATION_ERROR}, "failed", "config_error"),
    "cancel": ("cancel", lambda c: {"id": 1, "message": "operationCancel"}, "failed", "cancelled"),
    "rejected_R": (
        "success",
        lambda c: _bank_answer(c, resultadoPayw="R", codigoAut=None, codigoPayw="PAYW-3008",
                               texto="Terminal no existe"),
        "failed", "config_error"),
    "declined_D": (
        "success", lambda c: _bank_answer(c, resultadoPayw="D", codigoAut=None, texto="Declinada"),
        "failed", "declined"),
    "3ds_423": ("success", _no_data("423"), "failed", "auth_3ds"),
    "3ds_451": ("success", _no_data("451"), "failed", "billing_incomplete"),
    "3ds_438": ("success", _no_data("438"), "failed", "card_invalid"),
    "3ds_102": ("success", _no_data("102"), "failed", "card_invalid"),
}
SOFT = ["operation_error", "cancel", "3ds_423", "3ds_451", "3ds_438", "3ds_102"]
HARD = ["rejected_R", "declined_D"]


@pytest.fixture
def live(api_client, banorte):
    """Real-money mode, like production: PRD checkouts."""
    banorte.PAYMENTS_LIVE = True
    return banorte


def _open(api_client, amount="200.00"):
    parent, student = _family()
    resp = _start(api_client, parent, student, amount=amount)
    assert resp.status_code == 201, resp.data
    checkout = BanorteCheckout.objects.get(payment_id=resp.data["payment_id"])
    assert checkout.mode == "PRD"
    return parent, student, checkout


def _send(api_client, checkout, shape):
    event, response, _, _ = SHAPES[shape]
    return _report(api_client, checkout.payment_id, event, response(checkout))


def _credits(payment_id):
    return CafeteriaTransaction.objects.filter(
        loyverse_receipt_id__startswith=f"topup-payment-{payment_id}",
        transaction_type=CafeteriaTransaction.TxType.TOPUP,
    ).count()


def _balance(student):
    row = CafeteriaBalance.objects.filter(student=student).first()
    return row.balance if row else Decimal("0")


def _snapshot(checkout):
    checkout.refresh_from_db()
    payment = Payment.objects.get(pk=checkout.payment_id)
    return (
        model_to_dict(checkout),
        (payment.status, payment.gateway_raw, payment.gateway_tx_id, payment.gateway_ref),
        [(t.status, t.processed_at) for t in payment_topups(payment)],
    )


@pytest.mark.usefixtures("instant_topups")
class TestResultReplays:
    @pytest.mark.parametrize("shape", list(SHAPES))
    def test_every_production_shape_is_safe_to_replay(self, api_client, live, shape, mailoutbox):
        AdminFactory(email="direccion@example.mx")
        parent, student, checkout = _open(api_client)
        event, build, status, reason = SHAPES[shape]
        callback = build(checkout)  # the browser holds it and may send it again

        first = _report(api_client, checkout.payment_id, event, callback)
        assert first.status_code == 200, first.data
        assert (first.data["status"], first.data["failure_reason"]) == (status, reason)
        assert first.data["retry_hint"] == RETRY_HINTS.get(reason, "")
        state = _snapshot(checkout)
        credits = _credits(checkout.payment_id)
        assert credits == (1 if status == "success" else 0)
        notices = Notification.objects.filter(user=parent).count()
        emails = len(mailoutbox)

        for _ in range(2):  # the frontend retries the POST (lost answer, refreshed token)
            again = _report(api_client, checkout.payment_id, event, callback)
            assert again.status_code == 200
            assert (again.data["status"], again.data["failure_reason"]) == (status, reason)
        assert _snapshot(checkout) == state  # nothing moved, nothing rewritten
        assert _credits(checkout.payment_id) == credits
        assert _balance(student) == (Decimal("200.00") if status == "success" else 0)
        assert Notification.objects.filter(user=parent).count() == notices
        assert len(mailoutbox) == emails  # alerts are once per problem, too

    @pytest.mark.parametrize("shape", HARD + ["approved"])
    def test_a_replay_on_a_final_payment_writes_nothing(self, api_client, live, shape):
        _, _, checkout = _open(api_client)
        _send(api_client, checkout, shape)
        checkout.refresh_from_db()
        assert checkout.key_material == ""  # final: key wiped
        before = model_to_dict(checkout)
        # Any later callback, whatever it says, leaves the evidence alone.
        for event, response in (("closed", {}), ("error", {"id": 9, "message": "x"}),
                                ("success", {"status3D": "423"}), ("cancel", {})):
            resp = _report(api_client, checkout.payment_id, event, response)
            assert resp.status_code == 200 and resp.data["detail"] == "already_processed"
        checkout.refresh_from_db()
        assert model_to_dict(checkout) == before

    @pytest.mark.parametrize("shape", SOFT)
    def test_a_soft_failure_then_a_genuine_approval_credits_once(self, api_client, live, shape):
        _, student, checkout = _open(api_client)
        assert _send(api_client, checkout, shape).data["status"] == "failed"
        payment = Payment.objects.get(pk=checkout.payment_id)
        assert payment.is_soft_failed()
        checkout.refresh_from_db()
        assert checkout.key_material  # kept for a late answer
        approval = _bank_answer(checkout)
        for _ in range(3):
            resp = _report(api_client, checkout.payment_id, "success", approval)
            assert resp.data["status"] == "success"
        assert _credits(checkout.payment_id) == 1
        assert _balance(student) == Decimal("200.00")
        assert payment_topups(payment)[0].status == TopUpRequest.Status.COMPLETED

    @pytest.mark.parametrize("shape", HARD)
    def test_an_approval_after_a_final_failure_never_credits(self, api_client, live, shape):
        _, student, checkout = _open(api_client)
        _send(api_client, checkout, shape)
        resp = _report(api_client, checkout.payment_id, "success", {"data": "AAAA", "status3D": "200"})
        assert resp.data["status"] == "failed"
        assert _credits(checkout.payment_id) == 0 and _balance(student) == 0

    def test_opened_never_reported_then_expired_still_credits_a_late_approval(
        self, api_client, live
    ):
        _, student, checkout = _open(api_client)
        Payment.objects.filter(pk=checkout.payment_id).update(
            created_at=timezone.now() - timedelta(minutes=50))
        assert expire_stale_checkouts() == 1
        assert Payment.objects.get(pk=checkout.payment_id).failure_reason() == "expired"
        answer = _bank_answer(checkout)
        assert _report(api_client, checkout.payment_id, "success", answer).data["status"] == "success"
        _report(api_client, checkout.payment_id, "success", answer)
        assert _credits(checkout.payment_id) == 1 and _balance(student) == Decimal("200.00")

    def test_a_superseded_tab_and_the_new_one_each_credit_once(self, api_client, live):
        parent, student = _family()
        first = _start(api_client, parent, student).data["payment_id"]
        second = _start(api_client, parent, student).data["payment_id"]
        assert Payment.objects.get(pk=first).failure_reason() == "superseded"
        for pk in (first, second, first, second):  # both tabs paid, both replayed
            checkout = BanorteCheckout.objects.get(payment_id=pk)
            if checkout.key_material:
                _report(api_client, pk, "success", _bank_answer(checkout))
            else:
                assert _report(api_client, pk, "success", {}).data["status"] == "success"
        assert _credits(first) == 1 and _credits(second) == 1
        assert _balance(student) == Decimal("400.00")

    def test_a_result_16_minutes_later_with_a_refreshed_token_settles_once(
        self, api_client, live
    ):
        """Seconds from opening Banorte to the answer: p90 264, max 954 (longer
        than the 15-minute access token). The frontend refreshes and retries."""
        parent, student, checkout = _open(api_client)
        sixteen = timezone.now() - timedelta(minutes=16)
        Payment.objects.filter(pk=checkout.payment_id).update(created_at=sixteen)
        BanorteCheckout.objects.filter(pk=checkout.pk).update(created_at=sixteen)
        answer = _bank_answer(checkout)
        client = APIClient()

        stale = AccessToken.for_user(parent)
        stale.set_exp(from_time=sixteen)  # issued when the window opened: expired now
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {stale}")
        assert _report(client, checkout.payment_id, "success", answer).status_code == 401
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.PENDING

        for _ in range(2):  # refreshed token, then a second retry of the same POST
            client.credentials(HTTP_AUTHORIZATION=f"Bearer {AccessToken.for_user(parent)}")
            resp = _report(client, checkout.payment_id, "success", answer)
            assert resp.status_code == 200 and resp.data["status"] == "success"
        assert _credits(checkout.payment_id) == 1 and _balance(student) == Decimal("200.00")


@pytest.mark.usefixtures("instant_topups")
class TestThreeDSecure:
    def test_codes_follow_the_manual(self):
        assert {code for code, stage in STATUS_3D_OUTCOMES.items() if stage == "auth_3ds"} == {
            "422", "423", "424", "425", "499"}
        assert STATUS_3D_OUTCOMES["451"] == "billing_incomplete"
        assert {"102", "202", "438"} <= {
            c for c, s in STATUS_3D_OUTCOMES.items() if s == "card_invalid"}
        assert all(stage in FAILURE_LABELS and stage in Payment.SOFT_FAIL_STAGES
                   for stage in STATUS_3D_OUTCOMES.values())

    @pytest.mark.parametrize("event", ["success", "error", "closed"])
    def test_423_closes_at_once_whatever_the_event(self, api_client, live, event):
        parent, _, checkout = _open(api_client)
        resp = _report(api_client, checkout.payment_id, event, {"status3D": "423"})
        assert resp.data["status"] == "failed" and resp.data["failure_reason"] == "auth_3ds"
        payment = Payment.objects.get(pk=checkout.payment_id)
        assert payment.failure_label() == "Autenticación 3-D Secure no completada"
        assert payment.related_topup.status == TopUpRequest.Status.FAILED
        checkout.refresh_from_db()
        assert "status3D 423" in checkout.last_error and checkout.result_at

    def test_an_unknown_code_still_waits_for_a_multicobros_check(self, api_client, live):
        _, _, checkout = _open(api_client)
        resp = _report(api_client, checkout.payment_id, "success", {"status3D": "201"})
        assert resp.data["status"] == "pending"
        checkout.refresh_from_db()
        assert "status3D 201" in checkout.last_error

    def test_the_family_hears_nothing_was_charged_not_to_wait(self, api_client, live):
        parent, _, checkout = _open(api_client)
        _send(api_client, checkout, "3ds_438")
        [note] = Notification.objects.filter(user=parent)
        assert note.title == "Recarga de cafetería no completada"
        assert "No se realizó ningún cargo" in note.message

    def test_451_tells_the_admins_once(self, api_client, live, mailoutbox):
        AdminFactory(email="direccion@example.mx")
        _, _, checkout = _open(api_client)
        _send(api_client, checkout, "3ds_451")
        _, _, other = _open(api_client)
        _send(api_client, other, "3ds_451")
        alerts = [m for m in mailoutbox if "ventana de pago" in m.subject]
        assert len(alerts) == 1 and "status3D 451" in alerts[0].body

    def test_not_listed_for_a_multicobros_check(self, api_client, live):
        from apps.payments.multicobros import review_reason

        _, _, checkout = _open(api_client)
        _send(api_client, checkout, "3ds_423")
        checkout.refresh_from_db()
        assert review_reason(checkout.payment, checkout) is None


def _start_multi(client, parent, kids, amounts=("100.00", "150.00"), *, key=None):
    client.force_authenticate(user=parent)
    body = {"children": [{"student": k.pk, "amount": a} for k, a in zip(kids, amounts, strict=True)],
            "billing": BILLING}
    headers = {"HTTP_IDEMPOTENCY_KEY": key} if key else {}
    return client.post(reverse(MULTI), body, format="json", **headers)


def _family_of(n):
    from apps.accounts.factories import ParentFactory, StudentProfileFactory

    parent = ParentFactory()
    return parent, [StudentProfileFactory(parents=[parent]) for _ in range(n)]


@pytest.mark.usefixtures("instant_topups")
class TestSeveralChildren:
    def test_approval_and_replays_credit_each_child_its_part_once(self, api_client, live):
        parent, kids = _family_of(2)
        resp = _start_multi(api_client, parent, kids)
        assert resp.status_code == 201, resp.data
        checkout = BanorteCheckout.objects.get(payment_id=resp.data["payment_id"])
        assert checkout.mode == "PRD" and "MULTI" in checkout.control_number
        answer = _bank_answer(checkout)
        for _ in range(3):
            assert _report(api_client, checkout.payment_id, "success", answer).data["status"] == \
                "success"
        assert _credits(checkout.payment_id) == 2
        assert [_balance(k) for k in kids] == [Decimal("100.00"), Decimal("150.00")]

    def test_a_3ds_stop_fails_every_child_and_a_late_approval_credits_each_once(
        self, api_client, live
    ):
        parent, kids = _family_of(2)
        payment_id = _start_multi(api_client, parent, kids).data["payment_id"]
        checkout = BanorteCheckout.objects.get(payment_id=payment_id)
        _send(api_client, checkout, "3ds_423")
        payment = Payment.objects.get(pk=payment_id)
        assert all(t.status == TopUpRequest.Status.FAILED for t in payment_topups(payment))
        detail = api_client.get(reverse("payment-detail", args=[payment_id])).data
        assert detail["retry_hint"] == "another_card"
        # What «Intentar de nuevo» needs: each child and its amount.
        assert [(c["student_id"], c["amount"]) for c in detail["children"]] == [
            (kids[0].pk, "100.00"), (kids[1].pk, "150.00")]
        answer = _bank_answer(checkout)
        _report(api_client, payment_id, "success", answer)
        _report(api_client, payment_id, "success", answer)
        assert _credits(payment_id) == 2
        assert [_balance(k) for k in kids] == [Decimal("100.00"), Decimal("150.00")]


class TestIdempotencyKey:
    def test_a_replayed_start_never_creates_a_second_payment(self, api_client, banorte):
        parent, student = _family()
        key = str(uuid.uuid4())
        api_client.force_authenticate(user=parent)
        body = {"student": student.id, "amount": "200.00", "method": "online", "billing": BILLING}
        first = api_client.post(reverse("cafeteria-topup"), body, format="json",
                                HTTP_IDEMPOTENCY_KEY=key)
        assert first.status_code == 201, first.data
        again = api_client.post(reverse("cafeteria-topup"), body, format="json",
                                HTTP_IDEMPOTENCY_KEY=key)
        assert again.status_code == 409
        assert again.data["code"] == "idempotent_replay"
        assert again.data["payment_id"] == first.data["payment_id"]
        assert again.data["status"] == "pending"
        assert "checkout" not in again.data  # the control number is never handed out twice
        assert Payment.objects.count() == 1 and TopUpRequest.objects.count() == 1
        assert BanorteCheckout.objects.count() == 1
        # The original is not superseded by its own replay.
        assert Payment.objects.get().status == Payment.Status.PENDING

    def test_the_same_for_several_children(self, api_client, banorte):
        parent, kids = _family_of(2)
        key = str(uuid.uuid4())
        first = _start_multi(api_client, parent, kids, key=key)
        assert first.status_code == 201, first.data
        again = _start_multi(api_client, parent, kids, key=key)
        assert again.status_code == 409 and again.data["payment_id"] == first.data["payment_id"]
        assert Payment.objects.count() == 1 and TopUpRequest.objects.count() == 2
        assert Payment.objects.get().status == Payment.Status.PENDING

    def test_a_new_key_is_a_new_attempt_that_supersedes(self, api_client, banorte):
        parent, kids = _family_of(2)
        first = _start_multi(api_client, parent, kids, key=str(uuid.uuid4()))
        second = _start_multi(api_client, parent, kids, key=str(uuid.uuid4()))
        assert second.status_code == 201
        assert Payment.objects.get(pk=first.data["payment_id"]).failure_reason() == "superseded"

    def test_a_concurrent_replay_rolls_back_and_answers_409(self, api_client, banorte):
        """Two requests with one key at the same moment: the pre-check of the
        second saw nothing, so the unique index decides. Everything the second
        did (a top-up, superseding the first) is rolled back."""
        parent, student = _family()
        key = str(uuid.uuid4())
        api_client.force_authenticate(user=parent)
        body = {"student": student.id, "amount": "200.00", "method": "online", "billing": BILLING}
        first = api_client.post(reverse("cafeteria-topup"), body, format="json",
                                HTTP_IDEMPOTENCY_KEY=key)
        real_find, calls = idempotency.find, []

        def racing_find(scoped):
            calls.append(scoped)
            return None if len(calls) == 1 else real_find(scoped)

        with patch.object(idempotency, "find", side_effect=racing_find):
            again = api_client.post(reverse("cafeteria-topup"), body, format="json",
                                    HTTP_IDEMPOTENCY_KEY=key)
        assert again.status_code == 409 and again.data["payment_id"] == first.data["payment_id"]
        assert Payment.objects.count() == 1 and TopUpRequest.objects.count() == 1
        assert Payment.objects.get().status == Payment.Status.PENDING  # supersede rolled back

    def test_keys_are_per_person(self, api_client, banorte):
        key = str(uuid.uuid4())
        for _ in range(2):
            parent, student = _family()
            api_client.force_authenticate(user=parent)
            resp = api_client.post(
                reverse("cafeteria-topup"),
                {"student": student.id, "amount": "200.00", "method": "online", "billing": BILLING},
                format="json", HTTP_IDEMPOTENCY_KEY=key)
            assert resp.status_code == 201  # never another family's payment
        assert Payment.objects.count() == 2

    def test_a_malformed_key_is_refused_before_anything_is_created(self, api_client, banorte):
        parent, kids = _family_of(2)
        resp = _start_multi(api_client, parent, kids, key="not-a-uuid")
        assert resp.status_code == 400 and resp.data["code"] == "idempotency_key_invalid"
        assert not Payment.objects.exists()

    def test_a_replay_of_a_start_that_failed_reports_the_failure(self, api_client, banorte):
        banorte.BANORTE_TERMINAL_ID = "7069-217"  # Banorte would refuse it: never opens
        parent, student = _family()
        key = str(uuid.uuid4())
        api_client.force_authenticate(user=parent)
        body = {"student": student.id, "amount": "200.00", "method": "online", "billing": BILLING}
        first = api_client.post(reverse("cafeteria-topup"), body, format="json",
                                HTTP_IDEMPOTENCY_KEY=key)
        assert first.status_code == 502
        again = api_client.post(reverse("cafeteria-topup"), body, format="json",
                                HTTP_IDEMPOTENCY_KEY=key)
        assert again.status_code == 409
        assert (again.data["status"], again.data["failure_reason"], again.data["retry_hint"]) == (
            "failed", "config_error", "try_later")

    def test_without_the_header_nothing_changes(self, api_client, banorte):
        parent, student = _family()
        assert _start(api_client, parent, student).status_code == 201
        assert _start(api_client, parent, student).status_code == 201
        assert Payment.objects.count() == 2

    def test_browsers_may_send_it_cross_origin(self, settings):
        assert "idempotency-key" in settings.CORS_ALLOW_HEADERS


class TestRetryHint:
    def test_every_reason_has_a_hint(self):
        assert set(RETRY_HINTS) == set(FAILURE_LABELS)

    def test_a_decline_right_after_a_sibling_was_paid_suggests_one_payment(
        self, api_client, live
    ):
        parent, student = _family()
        from apps.accounts.factories import StudentProfileFactory

        sibling = StudentProfileFactory(parents=[parent])
        paid = BanorteCheckout.objects.get(payment_id=_start(api_client, parent, student).data[
            "payment_id"])
        _report(api_client, paid.payment_id, "success", _bank_answer(paid))
        declined = BanorteCheckout.objects.get(payment_id=_start(api_client, parent, sibling).data[
            "payment_id"])
        resp = _send(api_client, declined, "declined_D")
        assert resp.data["retry_hint"] == "one_payment_for_siblings"
        detail = api_client.get(reverse("payment-detail", args=[declined.payment_id]))
        assert detail.data["retry_hint"] == "one_payment_for_siblings"
        assert detail.data["student_id"] == sibling.pk and detail.data["amount"] == "200.00"
        # The history list never runs the extra query: the plain hint.
        rows = api_client.get(reverse("payment-history")).data
        rows = rows["results"] if isinstance(rows, dict) else rows
        assert {r["id"]: r["retry_hint"] for r in rows}[declined.payment_id] == "another_card"

    def test_a_lone_decline_suggests_another_card(self, api_client, live):
        _, _, checkout = _open(api_client)
        assert _send(api_client, checkout, "declined_D").data["retry_hint"] == "another_card"


# ── the hourly card success-rate alert ───────────────────────────────────────

NOON = timezone.make_aware(datetime(2026, 12, 3, 12, 0), ops_alerts.SCHOOL_TZ)


def _attempt(minutes_ago=10, *, status=Payment.Status.FAILED, stage="", resultado="",
             event="", last_error="", mode="PRD", now=NOON):
    when = now - timedelta(minutes=minutes_ago)
    payment = Payment.objects.create(
        payment_type=Payment.Type.CAFETERIA, amount=Decimal("100.00"), status=status,
        gateway_raw={"stage": stage} if stage else {}, created_at=when)
    BanorteCheckout.objects.create(
        payment=payment, control_number=f"IK{payment.pk}T", mode=mode, created_at=when,
        resultado_payw=resultado, event=event, last_error=last_error)
    return payment


def _rate_alerts(mailoutbox):
    return [m for m in mailoutbox if "ningún pago con tarjeta aprobado" in m.subject]


class TestCardSuccessRate:
    @pytest.fixture(autouse=True)
    def direccion(self, db):
        return AdminFactory(email="direccion@example.mx")

    def test_three_setup_errors_and_no_approval_email_the_admins_once_a_day(self, mailoutbox):
        for minutes in (10, 30, 50):
            _attempt(minutes, stage="create_checkout")
        result = ops_alerts.check_card_success_rate(NOON)
        assert result["triggered"] and result["sent"] == 1
        [mail] = _rate_alerts(mailoutbox)
        assert "3 pagos con tarjeta" in mail.body and "Error de configuración: 3" in mail.body
        assert ops_alerts.check_card_success_rate(NOON + timedelta(hours=1))["sent"] == 0
        _attempt(5, stage="create_checkout", now=NOON + timedelta(days=1))
        _attempt(6, stage="create_checkout", now=NOON + timedelta(days=1))
        _attempt(7, stage="create_checkout", now=NOON + timedelta(days=1))
        assert ops_alerts.check_card_success_rate(NOON + timedelta(days=1))["sent"] == 1

    def test_a_new_kind_of_failure_the_same_day_is_a_new_email(self, mailoutbox):
        for minutes in (10, 30, 50):
            _attempt(minutes, stage="create_checkout")
        ops_alerts.check_card_success_rate(NOON)
        _attempt(5, stage="auth_3ds", now=NOON + timedelta(minutes=30))
        ops_alerts.check_card_success_rate(NOON + timedelta(minutes=30))
        assert len(_rate_alerts(mailoutbox)) == 2

    def test_only_bank_declines_are_the_cards_not_us(self, mailoutbox):
        for minutes in (10, 30, 50):
            _attempt(minutes, resultado="D")
        assert not ops_alerts.check_card_success_rate(NOON)["triggered"]

    def test_one_approval_means_payments_work(self, mailoutbox):
        _attempt(5, status=Payment.Status.SUCCESS, resultado="A")
        for minutes in (10, 30, 50):
            _attempt(minutes, stage="create_checkout")
        assert not ops_alerts.check_card_success_rate(NOON)["triggered"]

    def test_superseded_cancelled_and_still_typing_do_not_count(self, mailoutbox):
        _attempt(10, stage="supersede")
        _attempt(20, stage="cancel")
        _attempt(30, status=Payment.Status.PENDING)  # still in Banorte's window
        _attempt(40, stage="create_checkout")
        _attempt(50, status=Payment.Status.PENDING, last_error="id 9: algo")  # answered
        summary = ops_alerts.card_attempts_summary(NOON)
        assert summary == {"attempts": 2, "approved": 0,
                           "reasons": {"config_error": 1, "pending": 1}}
        assert not ops_alerts.check_card_success_rate(NOON)["triggered"]

    def test_only_the_last_two_hours_and_real_money(self, mailoutbox):
        for minutes in (130, 150, 170):
            _attempt(minutes, stage="create_checkout")
        for minutes in (10, 20, 30):
            _attempt(minutes, stage="create_checkout", mode="AUT")
        assert ops_alerts.card_attempts_summary(NOON)["attempts"] == 0
        assert ops_alerts.card_attempts_summary(NOON, include_tests=True)["attempts"] == 3

    @pytest.mark.parametrize("hour,minute,expected", [(6, 29, False), (6, 30, True),
                                                      (19, 59, True), (20, 0, False)])
    def test_school_hours_only(self, mailoutbox, hour, minute, expected):
        now = timezone.make_aware(datetime(2026, 12, 3, hour, minute), ops_alerts.SCHOOL_TZ)
        for minutes in (10, 30, 50):
            _attempt(minutes, stage="create_checkout", now=now)
        assert ops_alerts.check_card_success_rate(now)["triggered"] is expected

    def test_the_hourly_report_runs_it(self, mailoutbox):
        now = timezone.now()
        for minutes in (10, 30, 50):
            _attempt(minutes, stage="create_checkout", now=now)
        out = StringIO()
        with patch.object(ops_alerts, "in_school_hours", return_value=True):
            call_command("banorte_pending_report", stdout=out)
        assert "ALERT" in out.getvalue()
        assert len(_rate_alerts(mailoutbox)) == 1
        assert OpsStatus.get(ops_alerts.SUCCESS_RATE_KEY)["fingerprint"] == "config_error"


# ── check_banorte's daily dry run ────────────────────────────────────────────


@pytest.fixture
def no_network(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the dry run must not use the network")

    monkeypatch.setattr(socket, "create_connection", refuse)
    monkeypatch.setattr(socket.socket, "connect", refuse)


class TestDryRun:
    def test_one_child_and_several_children_pass_without_db_or_network(
        self, banorte, no_network, django_assert_num_queries
    ):
        banorte.PAYMENTS_LIVE = True
        with django_assert_num_queries(0):
            assert dry_run_checkouts() == []

    def test_the_several_children_request_says_multi_and_varios(self, banorte, monkeypatch):
        seen = []
        real = tb.check_params

        def spy(params):
            seen.append(params)
            return real(params)

        monkeypatch.setattr("apps.payments.gateways.banorte.check_params", spy)
        assert dry_run_checkouts() == []
        one, several = seen
        assert one["customerRef2"] == "ci09628N" and "CI09628" in one["controlNumber"]
        assert several["customerRef2"] == "VARIOS" and "MULTI" in several["controlNumber"]
        assert one["amount"] == "1000.00" and several["amount"] == "2000.00"

    def test_a_staff_code_from_an_email_reaches_banorte_alphanumeric(
        self, api_client, banorte, cert_bundle
    ):
        """Staff accounts take their code from the email («jose.jaime»). Banorte
        types customerRef2 «Alfa-numérico» (manual v1.8 p. 10), like the
        controlNumber whose hyphens refused every payment on 2026-12-03."""
        parent, student = _family()
        student.student_id = "jose.jaime-2"
        student.save(update_fields=["student_id"])
        resp = _start(api_client, parent, student)
        assert resp.status_code == 201, resp.data
        _, plaintext = tb._decrypt_envelope(cert_bundle[0], resp.data["checkout"]["params"])
        import json

        params = json.loads(plaintext)
        assert params["customerRef2"] == "josejaime2"
        tb.check_params(params)
        with pytest.raises(tb.LiveCheckoutNotConfigured, match="customerRef2"):
            tb.check_params({**params, "customerRef2": "jose.jaime"})

    def test_check_banorte_reports_it(self, banorte):
        out = StringIO()
        call_command("check_banorte", stdout=out)
        assert "Prueba en seco (un alumno y varios alumnos): OK" in out.getvalue()
        assert not Payment.objects.exists() and not TopUpRequest.objects.exists()

    def test_a_request_banorte_would_refuse_fails_the_check_and_emails(
        self, banorte, monkeypatch, mailoutbox
    ):
        AdminFactory(email="direccion@example.mx")
        monkeypatch.setattr(
            "apps.payments.gateways.banorte.new_control_number", lambda payment: "IK1-BAD-1")
        with pytest.raises(CommandError, match="Prueba en seco"):
            call_command("check_banorte", "--notify", stdout=StringIO())
        [mail] = [m for m in mailoutbox if "pagos con tarjeta Banorte" in m.subject]
        assert "Prueba en seco (un alumno)" in mail.body
        assert "Prueba en seco (varios alumnos)" in mail.body
        assert "Ab12$#cd!?" not in mail.body  # never the password

    def test_skipped_without_configuration(self, settings):
        settings.BANORTE_MERCHANT_ID = ""
        settings.PAYMENTS_LIVE = False
        out = StringIO()
        call_command("check_banorte", stdout=out)
        assert "Prueba en seco" not in out.getvalue()
