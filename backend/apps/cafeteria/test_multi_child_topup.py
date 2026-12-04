"""«Recargar a varios hijos en un solo pago» (owner points 2026-12-01, D3).

Banorte held a sibling's same-amount payment made minutes after the first, as
a duplicate. The family now pays ONE card charge for several children: one
``Payment`` for the total, one online ``TopUpRequest`` per child for its own
part (``TopUpRequest.group_payment``; ``Payment.related_topup`` stays empty).

Every money guarantee is proven here, child by child:

* the parts add up to the payment (nothing is recorded when they do not);
* each child's top-up goes into Loyverse first through the existing push path
  and is credited exactly once (``topup-payment-<payment>-<topup>``);
* one child that cannot be written waits in «Por aplicar» without blocking
  or double-crediting the others;
* a decline or an expiry credits nothing; a late approval credits once;
* MultiCobros: verification marks every child, «Conciliar» settles each child
  once, «No cobrado» never touches a wallet;
* a refund returns the whole payment;
* Ingresos counts the money once, under Portal;
* a single-child payment is exactly what it was (the rest of the suite).
"""

from decimal import Decimal
from unittest.mock import patch

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import AdminFactory, ParentFactory, StudentProfileFactory
from apps.cafeteria import loyverse_push, services
from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction, TopUpRequest
from apps.cafeteria.services import (
    LoyverseError,
    TopUpApplyError,
    customer_write_body,
    paid_topups_pending,
    payment_topups,
    refund_paid_topup,
    refund_transaction,
)
from apps.payments.gateways.banorte import (
    CONTROL_NUMBER_RE,
    BanorteConfig,
    BanorteGateway,
    check_params,
    new_control_number,
)
from apps.payments.gateways.base import PaymentEvent
from apps.payments.models import BanorteCheckout, Payment
from apps.payments.multicobros import (
    ReconcileError,
    paid_topups_awaiting_verification,
    reconcile_approved,
    reconcile_not_charged,
    verify_approval,
)
from apps.payments.serializers import PaymentSerializer
from apps.payments.services import expire_stale_checkouts, payments_visible_to
from apps.payments.settlement import settle
from apps.portal.models import Notification

pytestmark = pytest.mark.django_db

GET = "apps.cafeteria.services.get_customer_by_id"
SET = "apps.cafeteria.services.set_customer_points"
RECEIPTS = "apps.cafeteria.services.get_receipts"
SEND = "apps.portal.services.send_email"
MULTI = "cafeteria-topup-multi"


class FakeCards:
    """Several Loyverse customers (one card per child), like the real API."""

    def __init__(self):
        self.customers = {}
        self.writes = []
        self.read_fails = set()  # customer ids whose read fails (Loyverse busy for that card)

    def add(self, customer_id, points):
        self.customers[customer_id] = {
            "id": customer_id,
            "name": f"ALUMNO {customer_id}",
            "customer_code": customer_id,
            "note": "",
            "email": None,
            "total_points": float(points),
            "total_spent": 0,
            "total_visits": 0,
            "first_visit": None,
            "created_at": "2026-08-01T12:00:00.000Z",
            "updated_at": "2026-11-20T12:00:00.000Z",
            "deleted_at": None,
        }

    def points(self, customer_id):
        return Decimal(str(self.customers[customer_id]["total_points"]))

    def get(self, customer_id):
        if customer_id in self.read_fails:
            raise LoyverseError("Loyverse is down for this card")
        return dict(self.customers[customer_id])

    def write(self, customer, points):
        body = customer_write_body(customer, points)  # the real body builder
        self.writes.append(body)
        computed = {
            k: v
            for k, v in self.customers[body["id"]].items()
            if k in services.CUSTOMER_READ_ONLY_FIELDS
        }
        self.customers[body["id"]] = {
            "customer_code": None,
            "note": None,
            "email": None,
            **body,
            **computed,
        }
        return dict(self.customers[body["id"]])


@pytest.fixture
def cards():
    fake = FakeCards()
    with (
        patch(GET, side_effect=fake.get),
        patch(SET, side_effect=fake.write),
        patch(RECEIPTS, return_value=[]),
        patch(SEND, return_value=True),
    ):
        yield fake


@pytest.fixture
def instant_push(settings):
    """Production since 2026-11-21: live payments, written into Loyverse on approval."""
    settings.PAYMENTS_LIVE = True
    settings.CAFETERIA_TOPUP_LOYVERSE_PUSH = "instant"
    settings.CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX = "1000"
    return settings


def family(n=2, *, balance=None, cards=None):
    """A parent with ``n`` linked children on Loyverse (wallets seeded when ``balance``)."""
    parent = ParentFactory()
    kids = []
    for i in range(n):
        lv = f"lv-{i + 1}-{parent.pk}"
        kid = StudentProfileFactory(parents=[parent], loyverse_id=lv)
        if balance is not None:
            CafeteriaBalance.objects.create(
                student=kid, balance=Decimal(str(balance)), last_synced=timezone.now()
            )
        if cards is not None:
            cards.add(lv, balance or 0)
        kids.append(kid)
    return parent, kids


def group_payment(parent, kids, amounts, *, checkout=None):
    """A PENDING several-children payment the way the endpoint creates it."""
    total = sum((Decimal(a) for a in amounts), Decimal("0"))
    payment = Payment.objects.create(
        user=parent,
        payment_type=Payment.Type.CAFETERIA,
        amount=total,
        gateway=Payment.Gateway.BANORTE,
        status=Payment.Status.PENDING,
        description="Recarga cafetería · varios alumnos",
    )
    for kid, amount in zip(kids, amounts, strict=True):
        TopUpRequest.objects.create(
            student=kid,
            amount=Decimal(amount),
            method=TopUpRequest.Method.ONLINE,
            group_payment=payment,
        )
    if checkout:
        BanorteCheckout.objects.create(
            payment=payment,
            control_number=f"IK{payment.pk}-MULTI-T",
            mode=checkout,
            resultado_payw="A",
            referencia="654321",
        )
    return payment


def _settle(payment, status, *, tx=None, stage=""):
    return settle(
        PaymentEvent(payment.pk, status, tx or f"IK-{payment.pk}", {"test": status}, stage=stage),
        actor_label="test",
    )


def topups_of(payment):
    return {t.student_id: t for t in payment_topups(payment)}


def wallet(student):
    return CafeteriaBalance.objects.get(student=student).balance


def credits(payment):
    return CafeteriaTransaction.objects.filter(
        loyverse_receipt_id__startswith=f"topup-payment-{payment.pk}",
        transaction_type=CafeteriaTransaction.TxType.TOPUP,
    )


# ── starting the payment ─────────────────────────────────────────────────────
class TestStart:
    def test_one_payment_for_the_total_and_one_top_up_per_child(self, api_client):
        parent, (ana, luis) = family()
        api_client.force_authenticate(user=parent)
        resp = api_client.post(
            reverse(MULTI),
            {
                "children": [
                    {"student": ana.pk, "amount": "100.00"},
                    {"student": luis.pk, "amount": "150.00"},
                ]
            },
            format="json",
        )
        assert resp.status_code == 201, resp.data
        payment = Payment.objects.get(pk=resp.data["payment_id"])
        assert payment.amount == Decimal("250.00") and resp.data["amount"] == "250.00"
        assert payment.related_topup_id is None and payment.status == Payment.Status.PENDING
        assert payment.user == parent
        assert ana.user.full_name in payment.description and "2 alumnos" in payment.description
        parts = topups_of(payment)
        assert parts[ana.pk].amount == Decimal("100.00") and parts[luis.pk].amount == Decimal(
            "150.00"
        )
        assert all(t.status == TopUpRequest.Status.PENDING for t in parts.values())
        assert all(t.method == TopUpRequest.Method.ONLINE for t in parts.values())
        assert services.group_parts_add_up(payment)
        assert [c["student"] for c in resp.data["children"]] == [ana.pk, luis.pk]
        # No credit before the bank answers.
        assert not CafeteriaTransaction.objects.filter(student__in=[ana, luis]).exists()

    @pytest.mark.parametrize(
        "children,code",
        [
            ([], "children_required"),
            ([{"student": 0, "amount": "100"}], "children_required"),
        ],
    )
    def test_needs_at_least_two_children(self, api_client, children, code):
        parent, _ = family()
        api_client.force_authenticate(user=parent)
        resp = api_client.post(reverse(MULTI), {"children": children}, format="json")
        assert resp.status_code == 400 and resp.data["code"] == code
        assert not Payment.objects.exists()

    def test_each_amount_follows_the_per_child_limits(self, api_client):
        parent, (ana, luis) = family()
        api_client.force_authenticate(user=parent)
        resp = api_client.post(
            reverse(MULTI),
            {
                "children": [
                    {"student": ana.pk, "amount": "10.00"},
                    {"student": luis.pk, "amount": "1500.00"},
                ]
            },
            format="json",
        )
        assert resp.status_code == 400 and resp.data["code"] == "children_invalid"
        assert set(resp.data["children"]) == {"0", "1"}
        assert not Payment.objects.exists() and not TopUpRequest.objects.exists()

    def test_the_same_child_twice_is_refused(self, api_client):
        parent, (ana, _) = family()
        api_client.force_authenticate(user=parent)
        resp = api_client.post(
            reverse(MULTI),
            {
                "children": [
                    {"student": ana.pk, "amount": "100"},
                    {"student": ana.pk, "amount": "100"},
                ]
            },
            format="json",
        )
        assert resp.status_code == 400 and "1" in resp.data["children"]
        assert not Payment.objects.exists()

    def test_another_familys_child_is_forbidden(self, api_client):
        parent, (ana,) = family(1)
        stranger = StudentProfileFactory(loyverse_id="lv-x")
        api_client.force_authenticate(user=parent)
        resp = api_client.post(
            reverse(MULTI),
            {
                "children": [
                    {"student": ana.pk, "amount": "100"},
                    {"student": stranger.pk, "amount": "100"},
                ]
            },
            format="json",
        )
        assert resp.status_code == 403
        assert not Payment.objects.exists()

    def test_a_child_not_on_loyverse_is_refused(self, api_client):
        parent, (ana, luis) = family()
        luis.loyverse_id = ""
        luis.save(update_fields=["loyverse_id"])
        api_client.force_authenticate(user=parent)
        resp = api_client.post(
            reverse(MULTI),
            {
                "children": [
                    {"student": ana.pk, "amount": "100"},
                    {"student": luis.pk, "amount": "100"},
                ]
            },
            format="json",
        )
        assert resp.status_code == 400 and "1" in resp.data["children"]

    def test_a_new_attempt_supersedes_the_open_ones_of_those_children(self, api_client):
        parent, (ana, luis) = family()
        api_client.force_authenticate(user=parent)
        first = api_client.post(
            reverse("cafeteria-topup"),
            {"student": ana.pk, "amount": "100.00", "method": "online"},
            format="json",
        )
        single = Payment.objects.get(pk=first.data["payment_id"])
        resp = api_client.post(
            reverse(MULTI),
            {
                "children": [
                    {"student": ana.pk, "amount": "100"},
                    {"student": luis.pk, "amount": "100"},
                ]
            },
            format="json",
        )
        group = Payment.objects.get(pk=resp.data["payment_id"])
        single.refresh_from_db()
        assert single.status == Payment.Status.FAILED and single.failure_stage() == "supersede"
        # And a later single-child attempt for Luis supersedes the group one.
        api_client.post(
            reverse("cafeteria-topup"),
            {"student": luis.pk, "amount": "100.00", "method": "online"},
            format="json",
        )
        group.refresh_from_db()
        assert group.status == Payment.Status.FAILED and group.is_soft_failed()
        assert all(t.status == TopUpRequest.Status.FAILED for t in payment_topups(group))


class TestBanorteFields:
    def test_control_number_has_the_matricula_or_multi_and_fits_banorte(self):
        parent, (ana, luis) = family()
        ana.student_id = "ci09938"
        ana.save(update_fields=["student_id"])
        topup = TopUpRequest.objects.create(
            student=ana, amount=Decimal("100"), method=TopUpRequest.Method.ONLINE
        )
        single = Payment.objects.create(
            user=parent,
            payment_type=Payment.Type.CAFETERIA,
            amount=Decimal("100"),
            related_topup=topup,
        )
        group = group_payment(parent, [ana, luis], ["100", "100"])
        one = new_control_number(single)
        many = new_control_number(group)
        assert one.startswith(f"IK{single.pk}CI09938") and many.startswith(f"IK{group.pk}MULTI")
        numbers = {new_control_number(group) for _ in range(50)}
        assert len(numbers) == 50  # never reused
        # Letters and digits ONLY: a hyphen made Banorte refuse every card
        # payment (operationError «controlNumber debe contener datos
        # alfanumérico», 2026-12-02 to 12-04). This test used to strip the
        # hyphens before checking, which is how that shipped.
        for number in (one, many, *numbers):
            assert CONTROL_NUMBER_RE.match(number), number
            assert "-" not in number and len(number) <= 30

    def test_a_long_matricula_is_cut_to_fit_30_characters(self):
        parent, (ana,) = family(1)
        ana.student_id = "Nombre-Muy-Largo-1PR"  # 20 = the longest matrícula the column holds
        ana.save(update_fields=["student_id"])
        topup = TopUpRequest.objects.create(
            student=ana, amount=Decimal("100"), method=TopUpRequest.Method.ONLINE
        )
        payment = Payment.objects.create(
            pk=987654,
            user=parent,
            payment_type=Payment.Type.CAFETERIA,
            amount=Decimal("100"),
            related_topup=topup,
        )
        number = new_control_number(payment)
        # IK987654 (8) + the matrícula's first 12 + 6 random = 26.
        assert len(number) == 26 and number.startswith("IK987654NOMBREMUYLAR")
        assert CONTROL_NUMBER_RE.match(number), number

    def test_customer_ref2_is_varios_for_several_children(self, settings):
        settings.BANORTE_MERCHANT_ID = "7000002"
        settings.BANORTE_TERMINAL_ID = "12348"
        settings.BANORTE_MERCHANT_NAME = "Colegio Interlaken"
        settings.BANORTE_MERCHANT_CITY = "Ciudad de Mexico"
        parent, kids = family()
        group = group_payment(parent, kids, ["100", "120"])
        config = BanorteConfig.from_settings()
        params = BanorteGateway.build_params(
            group, config, mode="AUT", control_number=new_control_number(group)
        )
        assert params["customerRef2"] == "VARIOS" and params["amount"] == "220.00"
        check_params(params)  # what Banorte accepts, for several children too


# ── the bank's answer ────────────────────────────────────────────────────────
class TestSettlement:
    def test_scheduled_mode_records_each_child_paid_for_its_own_part(self, cards):
        parent, (ana, luis) = family()
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        parts = topups_of(payment)
        assert all(t.status == TopUpRequest.Status.PAID and t.apply_due_at for t in parts.values())
        assert not credits(payment).exists()  # scheduled: credited once in the POS
        # Each child's guardians hear about that child's own part.
        messages = list(Notification.objects.filter(user=parent).values_list("message", flat=True))
        assert any("$100.00" in m and ana.user.full_name in m for m in messages)
        assert any("$150.00" in m and luis.user.full_name in m for m in messages)
        assert not any("$250.00" in m for m in messages)

    @pytest.mark.usefixtures("instant_topups")
    def test_instant_credit_each_child_its_part_exactly_once(self, cards):
        parent, (ana, luis) = family(balance=10)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        assert wallet(ana) == Decimal("110") and wallet(luis) == Decimal("160")
        refs = sorted(credits(payment).values_list("loyverse_receipt_id", "amount"))
        parts = topups_of(payment)
        assert refs == sorted(
            [
                (f"topup-payment-{payment.pk}-{parts[ana.pk].pk}", Decimal("100.00")),
                (f"topup-payment-{payment.pk}-{parts[luis.pk].pk}", Decimal("150.00")),
            ]
        )
        assert sum(r[1] for r in refs) == payment.amount
        # A replayed result (or a second settlement) moves nothing.
        _settle(payment, "success")
        for t in parts.values():
            services.complete_online_topup(payment)
            assert (
                services._credit_topup_locked(
                    t,
                    payment,
                    CafeteriaBalance.objects.get(student=t.student),
                    via=TopUpRequest.AppliedVia.INSTANT,
                )
                is None
            )
        assert credits(payment).count() == 2
        assert wallet(ana) == Decimal("110") and wallet(luis) == Decimal("160")

    @pytest.mark.usefixtures("instant_topups")
    def test_nothing_is_recorded_when_the_parts_do_not_add_up(self, cards):
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        Payment.objects.filter(pk=payment.pk).update(amount=Decimal("200"))  # tampered
        payment.refresh_from_db()
        _settle(payment, "success")
        assert not credits(payment).exists()
        assert all(t.status == TopUpRequest.Status.PENDING for t in payment_topups(payment))
        assert wallet(ana) == 0 and wallet(luis) == 0

    @pytest.mark.usefixtures("instant_topups")
    def test_a_decline_credits_nothing_and_fails_every_child(self, cards):
        parent, kids = family(balance=0)
        payment = group_payment(parent, kids, ["100", "100"])
        _settle(payment, "failed")
        assert not credits(payment).exists()
        assert all(t.status == TopUpRequest.Status.FAILED for t in payment_topups(payment))
        # A decline is final: a later "success" is ignored.
        _settle(payment, "success")
        assert not credits(payment).exists()

    @pytest.mark.usefixtures("instant_topups")
    def test_an_expired_checkout_credits_nothing_but_a_late_approval_credits_once(self, cards):
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "50"])
        Payment.objects.filter(pk=payment.pk).update(
            created_at=timezone.now() - timezone.timedelta(hours=2)
        )
        assert expire_stale_checkouts() == 1
        payment.refresh_from_db()
        assert payment.is_soft_failed()
        assert all(t.status == TopUpRequest.Status.FAILED for t in payment_topups(payment))
        assert not credits(payment).exists()
        _settle(payment, "success")  # the parent paid after all
        _settle(payment, "success")
        assert credits(payment).count() == 2
        assert wallet(ana) == Decimal("100") and wallet(luis) == Decimal("50")


# ── written into Loyverse, child by child ────────────────────────────────────
class TestLoyverseFirst:
    def test_each_child_is_written_to_its_card_then_credited_once(
        self, instant_push, cards, django_capture_on_commit_callbacks
    ):
        parent, (ana, luis) = family(balance=20, cards=cards)
        payment = group_payment(parent, [ana, luis], ["100", "150"], checkout="PRD")
        with django_capture_on_commit_callbacks(execute=True):
            _settle(payment, "success")
        assert cards.points(ana.loyverse_id) == Decimal("120") == wallet(ana)
        assert cards.points(luis.loyverse_id) == Decimal("170") == wallet(luis)
        assert len(cards.writes) == 2
        parts = topups_of(payment)
        assert all(
            t.status == TopUpRequest.Status.COMPLETED
            and t.applied_via == TopUpRequest.AppliedVia.AUTO_POS
            and t.loyverse_push_state == TopUpRequest.PushState.PUSHED
            for t in parts.values()
        )
        assert credits(payment).count() == 2
        # The cron pass finds nothing left; nothing is written twice.
        assert loyverse_push.push_due_topups()["pushed"] == 0
        assert len(cards.writes) == 2 and credits(payment).count() == 2

    def test_one_child_that_cannot_be_written_waits_without_blocking_the_other(
        self, instant_push, cards, django_capture_on_commit_callbacks
    ):
        parent, (ana, luis) = family(balance=20, cards=cards)
        cards.read_fails.add(luis.loyverse_id)
        payment = group_payment(parent, [ana, luis], ["100", "150"], checkout="PRD")
        with django_capture_on_commit_callbacks(execute=True):
            _settle(payment, "success")
        parts = topups_of(payment)
        assert parts[ana.pk].status == TopUpRequest.Status.COMPLETED and wallet(ana) == Decimal(
            "120"
        )
        assert parts[luis.pk].status == TopUpRequest.Status.PAID and wallet(luis) == Decimal("20")
        assert parts[luis.pk].loyverse_push_state == TopUpRequest.PushState.WAITING
        assert cards.points(luis.loyverse_id) == Decimal("20")
        # Luis is in «Por aplicar»; Ana is not.
        pending = set(paid_topups_pending().values_list("pk", flat=True))
        assert parts[luis.pk].pk in pending and parts[ana.pk].pk not in pending
        # Loyverse answers again: the cron writes Luis once; Ana is never written again.
        cards.read_fails.clear()
        assert loyverse_push.push_due_topups()["pushed"] == 1
        assert cards.points(luis.loyverse_id) == Decimal("170") == wallet(luis)
        assert cards.points(ana.loyverse_id) == Decimal("120") == wallet(ana)
        assert credits(payment).count() == 2 and len(cards.writes) == 2

    def test_a_charge_over_the_unverified_maximum_waits_whole(
        self, instant_push, cards, django_capture_on_commit_callbacks
    ):
        instant_push.CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX = "200"
        parent, kids = family(balance=0, cards=cards)
        # Each part is under $200, the charge is not: the card risk is the charge.
        payment = group_payment(parent, kids, ["150", "150"], checkout="PRD")
        with django_capture_on_commit_callbacks(execute=True):
            _settle(payment, "success")
        assert cards.writes == []
        assert all(t.status == TopUpRequest.Status.PAID for t in payment_topups(payment))


# ── MultiCobros ──────────────────────────────────────────────────────────────
class TestMultiCobros:
    def test_one_verification_marks_every_child(self, settings, cards):
        settings.PAYMENTS_LIVE = True
        parent, kids = family()
        payment = group_payment(parent, kids, ["100", "120"], checkout="PRD")
        _settle(payment, "success")
        waiting = set(paid_topups_awaiting_verification().values_list("pk", flat=True))
        assert waiting == {t.pk for t in payment_topups(payment)}
        admin = AdminFactory()
        result = verify_approval(payment.pk, referencia="654321", amount="220.00", actor=admin)
        assert result.newly_verified
        assert not paid_topups_awaiting_verification().exists()

    def test_conciliar_settles_an_expired_attempt_crediting_each_child_once(
        self, settings, cards, instant_topups
    ):
        settings.PAYMENTS_LIVE = True
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "60"], checkout="PRD")
        BanorteCheckout.objects.filter(payment=payment).update(resultado_payw="", referencia="")
        _settle(payment, "failed", stage="expire")
        admin = AdminFactory()
        reconcile_approved(
            payment.pk, referencia="777001", codigo_aut="A12345", amount="160.00", actor=admin
        )
        assert wallet(ana) == Decimal("100") and wallet(luis) == Decimal("60")
        assert credits(payment).count() == 2
        # A second «Conciliar» (or the same report uploaded again) moves nothing.
        try:
            again = reconcile_approved(
                payment.pk, referencia="777001", codigo_aut="A12345", amount="160.00", actor=admin
            )
            assert again.detail == "already_processed"
        except ReconcileError:
            pass
        assert credits(payment).count() == 2
        assert wallet(ana) == Decimal("100") and wallet(luis) == Decimal("60")

    def test_no_cobrado_never_touches_a_wallet(self, settings, cards):
        settings.PAYMENTS_LIVE = True
        parent, kids = family(balance=40)
        payment = group_payment(parent, kids, ["100", "100"], checkout="PRD")
        BanorteCheckout.objects.filter(payment=payment).update(resultado_payw="", referencia="")
        _settle(payment, "failed", stage="supersede")
        reconcile_not_charged(payment.pk, actor=AdminFactory())
        payment.refresh_from_db()
        assert payment.status == Payment.Status.FAILED and payment.failure_stage() == "not_found"
        assert all(wallet(k) == Decimal("40") for k in kids)
        assert not credits(payment).exists()


# ── refunds ──────────────────────────────────────────────────────────────────
class TestRefunds:
    def test_a_paid_payment_is_returned_whole(self, cards):
        parent, (ana, luis) = family()
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        refund_paid_topup(
            topups_of(payment)[ana.pk],
            actor=AdminFactory(),
            note="duplicado",
            bank_refund_confirmed=True,
            pos_not_loaded_confirmed=True,
        )
        payment.refresh_from_db()
        assert payment.status == Payment.Status.REFUNDED
        assert all(t.status == TopUpRequest.Status.REFUNDED for t in payment_topups(payment))
        assert not credits(payment).exists()
        assert not paid_topups_pending().filter(student__in=[ana, luis]).exists()

    def test_not_while_a_child_is_already_applied(self, cards):
        parent, (ana, luis) = family()
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        TopUpRequest.objects.filter(pk=topups_of(payment)[luis.pk].pk).update(
            status=TopUpRequest.Status.COMPLETED
        )
        with pytest.raises(TopUpApplyError) as err:
            refund_paid_topup(
                topups_of(payment)[ana.pk],
                actor=AdminFactory(),
                note="x",
                bank_refund_confirmed=True,
                pos_not_loaded_confirmed=True,
            )
        assert err.value.code == "group_partly_applied"
        payment.refresh_from_db()
        assert payment.status == Payment.Status.SUCCESS

    @pytest.mark.usefixtures("instant_topups")
    def test_a_provider_refund_reverses_every_childs_credit(self, cards):
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        _settle(payment, "refunded", tx=f"IK-{payment.pk}-R")
        payment.refresh_from_db()
        assert payment.status == Payment.Status.REFUNDED
        assert wallet(ana) == 0 and wallet(luis) == 0

    @pytest.mark.usefixtures("instant_topups")
    def test_one_childs_movement_refund_keeps_the_payment_while_a_sibling_has_money(self, cards):
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        ana_tx = credits(payment).get(student=ana)
        refund_transaction(ana_tx, reason="error", pos_guard=False)
        payment.refresh_from_db()
        assert payment.status == Payment.Status.SUCCESS  # Luis still has his part
        assert wallet(ana) == 0 and wallet(luis) == Decimal("150")
        refund_transaction(credits(payment).get(student=luis), reason="error", pos_guard=False)
        payment.refresh_from_db()
        assert payment.status == Payment.Status.REFUNDED


# ── what the family and the office read ─────────────────────────────────────
class TestReading:
    def test_the_payment_lists_each_child_and_every_guardian_sees_it(self, cards):
        parent, (ana, luis) = family()
        other_guardian = ParentFactory()
        luis.parents.add(other_guardian)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        data = PaymentSerializer(Payment.objects.get(pk=payment.pk)).data
        assert data["topup"] is None and data["student_id"] is None
        assert [c["student_id"] for c in data["children"]] == [ana.pk, luis.pk]
        assert [c["amount"] for c in data["children"]] == ["100.00", "150.00"]
        assert all(c["status"] == "paid" for c in data["children"])
        assert (
            ana.user.full_name in data["student_name"]
            and luis.user.full_name in data["student_name"]
        )
        assert payments_visible_to(other_guardian).filter(pk=payment.pk).exists()

    def test_a_single_child_payment_shows_no_children(self, cards):
        parent, (ana,) = family(1)
        topup = TopUpRequest.objects.create(
            student=ana, amount=Decimal("80"), method=TopUpRequest.Method.ONLINE
        )
        single = Payment.objects.create(
            user=parent,
            payment_type=Payment.Type.CAFETERIA,
            amount=Decimal("80"),
            related_topup=topup,
        )
        data = PaymentSerializer(single).data
        assert data["children"] == [] and data["student_id"] == ana.pk

    def test_family_summary_counts_each_childs_part(self, api_client, cards):
        parent, (ana, luis) = family()
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        api_client.force_authenticate(user=parent)
        per_child = {
            r["student_id"]: r for r in api_client.get(reverse("payment-summary")).data["per_child"]
        }
        assert per_child[ana.pk]["total"] == "100.00" and per_child[luis.pk]["total"] == "150.00"
        history = api_client.get(reverse("payment-history"), {"student": luis.pk}).data
        rows = history["results"] if isinstance(history, dict) else history
        assert [r["id"] for r in rows] == [payment.pk]

    @pytest.mark.usefixtures("instant_topups")
    def test_ingresos_counts_the_money_once_under_portal(self, cards):
        from apps.cafeteria import ingresos

        parent, kids = family(balance=0)
        payment = group_payment(parent, kids, ["100", "150"])
        _settle(payment, "success")
        today = timezone.localdate()
        totals = ingresos.report(today, today)["totals"]
        assert totals["portal"] == Decimal("250.00") == payment.amount
        assert totals["total"] == Decimal("250.00")


# ── review fixes (2026-12-02) ────────────────────────────────────────────────
def _pos_recarga(student, amount):
    """An anonymous POS cash recarga the mirror wrote (``pos-topup-…``)."""
    cb, _ = CafeteriaBalance.objects.get_or_create(student=student)
    cb.balance = (cb.balance or Decimal("0")) + Decimal(amount)
    cb.save(update_fields=["balance"])
    now = timezone.now()
    return CafeteriaTransaction.objects.create(
        student=student,
        transaction_type=CafeteriaTransaction.TxType.TOPUP,
        amount=Decimal(amount),
        description="Recarga en caja de cafetería (POS Loyverse)",
        loyverse_receipt_id=f"pos-topup-{student.pk}-{int(now.timestamp())}",
        balance_after=cb.balance,
        date=now,
    )


class TestReviewFixes:
    def test_a_reversed_child_unblocks_returning_the_rest_and_the_sibling_is_never_credited(
        self, instant_push, cards, django_capture_on_commit_callbacks
    ):
        parent, (ana, luis) = family(balance=0, cards=cards)
        cards.read_fails.add(luis.loyverse_id)
        payment = group_payment(parent, [ana, luis], ["100", "150"], checkout="PRD")
        with django_capture_on_commit_callbacks(execute=True):
            _settle(payment, "success")
        parts = topups_of(payment)
        assert parts[ana.pk].status == TopUpRequest.Status.COMPLETED
        assert parts[luis.pk].status == TopUpRequest.Status.PAID
        admin = AdminFactory()
        refund_kwargs = dict(
            actor=admin,
            note="la familia lo pidió",
            bank_refund_confirmed=True,
            pos_not_loaded_confirmed=True,
        )
        with pytest.raises(TopUpApplyError) as err:
            refund_paid_topup(parts[luis.pk], **refund_kwargs)
        assert err.value.code == "group_partly_applied"
        assert "completo" not in str(err.value)  # only Ana's part goes back first
        # Staff return Ana's part from her movements: she is recorded as returned.
        refund_transaction(credits(payment).get(student=ana), reason="error", pos_guard=False)
        parts = topups_of(payment)
        assert parts[ana.pk].status == TopUpRequest.Status.REFUNDED
        # Now the rest of the charge (Luis) can be returned: no dead end.
        refund_paid_topup(parts[luis.pk], **refund_kwargs)
        payment.refresh_from_db()
        assert payment.status == Payment.Status.REFUNDED
        assert topups_of(payment)[luis.pk].status == TopUpRequest.Status.REFUNDED
        assert not paid_topups_pending().filter(student=luis).exists()
        # Loyverse answers again: nothing is written or credited for Luis.
        cards.read_fails.clear()
        assert loyverse_push.push_due_topups()["pushed"] == 0
        assert wallet(luis) == 0 and cards.points(luis.loyverse_id) == 0
        assert not credits(payment).filter(student=luis).exists()

    @pytest.mark.usefixtures("instant_topups")
    def test_a_returned_childs_part_is_not_income_nor_a_pos_load(self, api_client, cards):
        from apps.cafeteria import ingresos
        from apps.cafeteria.serializers import TopUpLogSerializer

        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        refund_transaction(credits(payment).get(student=ana), reason="error", pos_guard=False)
        payment.refresh_from_db()
        assert payment.status == Payment.Status.SUCCESS  # Luis still has his part
        today = timezone.localdate()
        assert ingresos.report(today, today)["totals"]["portal"] == Decimal("150.00")
        ana_topup = topups_of(payment)[ana.pk]
        assert ana_topup.pk not in set(services.pending_pos_loads().values_list("pk", flat=True))
        assert TopUpLogSerializer(ana_topup).data["needs_pos_load"] is False
        api_client.force_authenticate(user=AdminFactory())
        resp = api_client.post(reverse("admin-topup-pos-loaded", args=[ana_topup.pk]))
        assert resp.status_code == 400 and "reembolsada" in str(resp.data)

    def test_pending_paid_totals_count_each_childs_own_part(self, cards):
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        assert services.pending_paid_totals([ana.pk, luis.pk]) == {
            ana.pk: Decimal("100"),
            luis.pk: Decimal("150"),
        }

    def test_es_esta_misma_matches_the_childs_own_part(self, cards):
        from apps.cafeteria.hand_loads import HandLoadError, link_mirrored_topup

        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        parts = topups_of(payment)
        admin = AdminFactory()
        # The whole $250 charge typed on Luis's card is not Luis's part.
        whole = _pos_recarga(luis, "250")
        with pytest.raises(HandLoadError) as err:
            link_mirrored_topup(parts[luis.pk].pk, whole.pk, actor=admin)
        assert err.value.code == "mismatch"
        # Ana's own $100 is hers, and keeps her own per-child reference.
        own = _pos_recarga(ana, "100")
        link_mirrored_topup(parts[ana.pk].pk, own.pk, actor=admin)
        own.refresh_from_db()
        assert own.loyverse_receipt_id == f"topup-payment-{payment.pk}-{parts[ana.pk].pk}"
        assert topups_of(payment)[ana.pk].status == TopUpRequest.Status.COMPLETED
        assert topups_of(payment)[luis.pk].status == TopUpRequest.Status.PAID

    def test_a_child_waiting_for_a_manual_load_wins_over_an_applied_sibling(self, cards):
        parent, (ana, luis) = family(balance=0)
        payment = group_payment(parent, [ana, luis], ["100", "150"])
        _settle(payment, "success")
        TopUpRequest.objects.filter(pk=topups_of(payment)[ana.pk].pk).update(
            status=TopUpRequest.Status.COMPLETED
        )
        type(luis).objects.filter(pk=luis.pk).update(loyverse_id="")
        result = services.apply_after_verification(payment)
        assert result["apply_state"] == "waiting_pos"

    def test_the_total_of_one_payment_has_its_own_maximum(self, api_client):
        # The owner's limit (2026-12-02): $2,000 per payment, $1,000 per child.
        parent, kids = family(3)
        api_client.force_authenticate(user=parent)
        children = [{"student": k.pk, "amount": "1000.00"} for k in kids]
        resp = api_client.post(reverse(MULTI), {"children": children}, format="json")
        assert resp.status_code == 400 and resp.data["code"] == "group_total_over_max"
        assert not Payment.objects.exists()
        resp = api_client.post(reverse(MULTI), {"children": children[:2]}, format="json")
        assert resp.status_code == 201, resp.data

    def test_the_family_is_told_which_child_loads_by_itself(
        self, instant_push, cards, django_capture_on_commit_callbacks
    ):
        instant_push.CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX = "200"
        parent, (ana, luis) = family(balance=0, cards=cards)
        over = group_payment(parent, [ana, luis], ["150", "150"], checkout="PRD")
        with django_capture_on_commit_callbacks(execute=True):
            _settle(over, "success")
        data = PaymentSerializer(Payment.objects.get(pk=over.pk)).data
        # Over the unverified maximum: held for «Verificar», not «en unos minutos».
        assert [c["loyverse_auto"] for c in data["children"]] == [False, False]
        instant_push.CAFETERIA_TOPUP_PUSH_UNVERIFIED_MAX = "1000"
        data = PaymentSerializer(Payment.objects.get(pk=over.pk)).data
        assert [c["loyverse_auto"] for c in data["children"]] == [True, True]
        instant_push.CAFETERIA_TOPUP_LOYVERSE_PUSH = "off"
        data = PaymentSerializer(Payment.objects.get(pk=over.pk)).data
        assert [c["loyverse_auto"] for c in data["children"]] == [False, False]

    def test_staff_see_the_whole_charge_and_the_childs_part(self, cards):
        from apps.cafeteria.serializers import TopUpLogSerializer

        parent, (ana, luis) = family()
        payment = group_payment(parent, [ana, luis], ["100", "150"], checkout="PRD")
        _settle(payment, "success")
        data = TopUpLogSerializer(topups_of(payment)[ana.pk]).data
        assert data["amount"] == "100.00"
        assert data["banorte"]["charge_amount"] == "250.00"
        assert data["banorte"]["several_children"] is True
