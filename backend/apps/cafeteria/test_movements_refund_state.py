"""Movimientos in the console (C5, 2026-12-02): every row says which way it
moved the balance (``signed_amount``) and whether «Devolver» applies
(``refund_state``), by the same rules ``services.refund_transaction`` checks,
so the button only shows where the server accepts it. Every name is invented.
"""

from datetime import timedelta
from decimal import Decimal

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import AdminFactory, StudentProfileFactory
from apps.cafeteria import services
from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

pytestmark = pytest.mark.django_db
D = Decimal


def _tx(student, kind, amount, ref, *, when=None, **extra):
    return CafeteriaTransaction.objects.create(
        student=student,
        transaction_type=kind,
        amount=D(amount),
        loyverse_receipt_id=ref,
        date=when or timezone.now(),
        **extra,
    )


@pytest.fixture
def student():
    # Not linked to Loyverse: the live POS guard has nothing to read.
    s = StudentProfileFactory(loyverse_id="")
    CafeteriaBalance.objects.create(student=s, balance=D("100.00"))
    return s


@pytest.fixture
def admin_api(api_client):
    api_client.force_authenticate(user=AdminFactory())
    return api_client


def _rows(admin_api, student):
    resp = admin_api.get(reverse("admin-transactions"), {"student": student.pk})
    assert resp.status_code == 200
    return {r["id"]: r for r in resp.data["results"]}


def test_every_row_says_which_way_it_moved_the_balance(admin_api, student):
    buy = _tx(student, "purchase", "60", "r-buy")
    top = _tx(student, "topup", "200", "r-top")
    pos_refund = _tx(student, "refund", "15", "r-pos-refund")  # a POS receipt: gives back
    services.adjust_balance(student, D("-12.50"), "Cobro duplicado", notify=False)
    services.adjust_balance(student, D("20.00"), "Cortesía", notify=False)
    rows = _rows(admin_api, student)

    assert rows[buy.pk]["signed_amount"] == "-60.00"
    assert rows[top.pk]["signed_amount"] == "200.00"
    assert rows[pos_refund.pk]["signed_amount"] == "15.00"
    adjustments = sorted(
        r["signed_amount"] for r in rows.values() if r["transaction_type"] == "adjustment"
    )
    assert adjustments == ["-12.50", "20.00"]


def test_an_adjustment_without_its_audit_row_has_no_direction(admin_api, student):
    orphan = _tx(student, "adjustment", "5", "r-orphan")
    assert _rows(admin_api, student)[orphan.pk]["signed_amount"] is None


def test_refund_state_follows_the_server_rules(admin_api, student):
    now = timezone.now()
    open_buy = _tx(student, "purchase", "60", "r-open")
    console_buy = _tx(student, "purchase", "25", "r-console")
    services.refund_transaction(console_buy, "Error de cobro")
    exact_buy = _tx(student, "purchase", "30", "r-exact")
    _tx(student, "refund", "30", "r-pos-1", refund_of="r-exact")
    legacy_buy = _tx(student, "purchase", "44", "r-legacy", when=now - timedelta(days=3))
    _tx(student, "refund", "44", "r-pos-2", when=now - timedelta(days=1))  # same amount, after
    old_buy = _tx(student, "purchase", "44", "r-old", when=now - timedelta(days=60))
    history = _tx(student, "purchase", "9", "r-history", applied=False)
    small_top = _tx(student, "topup", "50", "r-top-50")
    big_top = _tx(student, "topup", "900", "r-top-900")
    rows = _rows(admin_api, student)
    state = {pk: rows[pk]["refund_state"] for pk in rows}

    assert state[open_buy.pk] == "available"
    assert state[console_buy.pk] == "refunded"
    assert state[exact_buy.pk] == "pos_refunded"
    assert state[legacy_buy.pk] == "pos_refunded"
    assert state[old_buy.pk] == "available"  # the POS refund came > 30 days later
    assert state[history.pk] is None  # never moved the balance
    balance = CafeteriaBalance.objects.get(student=student).balance
    assert balance == D("125.00")  # 100 + the console refund of 25
    assert state[small_top.pk] == "available"
    assert state[big_top.pk] == "spent"  # the wallet holds less than 900
    reversal = CafeteriaTransaction.objects.get(loyverse_receipt_id=f"refund-tx-{console_buy.pk}")
    assert state[reversal.pk] is None  # a reversal is never reversed


def test_the_server_agrees_with_every_state(admin_api, student):
    """What the console offers is exactly what the POST accepts."""
    buy = _tx(student, "purchase", "60", "r-a")
    pos_buy = _tx(student, "purchase", "30", "r-b")
    _tx(student, "refund", "30", "r-c", refund_of="r-b")
    big_top = _tx(student, "topup", "900", "r-d")
    rows = _rows(admin_api, student)
    assert [rows[t.pk]["refund_state"] for t in (buy, pos_buy, big_top)] == [
        "available",
        "pos_refunded",
        "spent",
    ]

    def post(tx):
        return admin_api.post(reverse("admin-refund", args=[tx.pk]), {}, format="json")

    assert post(pos_buy).status_code == 400
    assert post(big_top).status_code == 400
    assert post(buy).status_code in (200, 201)
    assert _rows(admin_api, student)[buy.pk]["refund_state"] == "refunded"
    assert post(buy).status_code == 400  # a second time is refused


def test_the_list_stays_one_query_per_page(admin_api, student, django_assert_max_num_queries):
    for i in range(20):
        _tx(student, "purchase", "10", f"r-bulk-{i}")
    with django_assert_max_num_queries(8):
        assert admin_api.get(reverse("admin-transactions")).status_code == 200
