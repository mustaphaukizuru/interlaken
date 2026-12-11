"""How card payment attempts end (apps/payments/attempts.py): the numbers behind the Pagos charts."""

from datetime import datetime, timedelta
from datetime import timezone as dt_timezone
from decimal import Decimal

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import AdminFactory, UserFactory
from apps.payments.attempts import KNOWN_OUTAGES, attempts_report, clamp_days, outcome_of
from apps.payments.models import Payment

pytestmark = pytest.mark.django_db

NOW = datetime(2026, 11, 26, 18, 0, tzinfo=dt_timezone.utc)  # Thursday noon in Mexico City
_seq = iter(range(1, 10_000))


def attempt(user, *, days_ago=1.0, status="failed", stage=None, minutes=2.0, banorte=None):
    created = NOW - timedelta(days=days_ago)
    raw = {}
    if stage:
        raw["stage"] = stage
    if banorte:
        raw["banorte"] = banorte
    payment = Payment.objects.create(
        user=user,
        payment_type="cafeteria",
        amount=Decimal("100.00"),
        status=status,
        gateway="banorte",
        gateway_tx_id=f"IKTEST{next(_seq)}",
        gateway_raw=raw,
        created_at=created,
        completed_at=(
            created + timedelta(minutes=minutes) if status in ("success", "failed") else None
        ),
    )
    # `updated_at` is auto_now: set it like the row had been closed then.
    Payment.objects.filter(pk=payment.pk).update(updated_at=created + timedelta(minutes=minutes))
    payment.refresh_from_db()
    return payment


@pytest.fixture
def families():
    return [UserFactory(role="student") for _ in range(4)]


def test_each_way_an_attempt_can_end(families):
    a = families[0]
    assert outcome_of(attempt(a, status="success")) == "approved"
    assert outcome_of(attempt(a, status="refunded")) == "approved"
    assert outcome_of(attempt(a, status="pending")) == "open"
    assert outcome_of(attempt(a, stage="supersede")) == "reopened"
    assert outcome_of(attempt(a, stage="cancel")) == "cancelled"
    assert outcome_of(attempt(a, stage="expire")) == "expired"
    assert outcome_of(attempt(a)) == "refused"  # a bank answer with no local stage is a decline
    assert outcome_of(attempt(a, stage="bank_unavailable")) == "unavailable"
    # Staff found no charge in MultiCobros: the family did not finish. Not a refusal.
    assert outcome_of(attempt(a, stage="not_found")) == "not_charged"


def test_every_failure_reason_has_a_group_chosen_for_it():
    """A new reason must be placed on purpose: the fallback group is «refused»,
    and a reason that lands there by default would blame the bank wrongly (as
    «not_found» did on 2026-12-10)."""
    from apps.payments.attempts import _REASON_TO_OUTCOME, OUTCOMES, WALKED_AWAY

    assert set(Payment.FAILURE_LABELS) <= set(_REASON_TO_OUTCOME)
    groups = {key for key, _label in OUTCOMES}
    assert set(_REASON_TO_OUTCOME.values()) <= groups and set(WALKED_AWAY) <= groups


def test_an_attempt_verified_as_not_charged_counts_as_the_family_leaving(families):
    a, b = families[:2]
    attempt(a, status="success", days_ago=3)
    attempt(b, stage="not_found", days_ago=2)
    attempt(b, stage="expire", days_ago=1)
    report = attempts_report(45, now=NOW)
    assert report["refused"] == 0 and report["walked_away"] == 2
    assert ("not_charged", 1) in [(o["key"], o["count"]) for o in report["outcomes"]]


def test_two_attempts_at_the_same_instant_keep_the_order_they_were_made_in(families):
    """A cancelled try and the approved one after it can carry the same
    timestamp; the family still paid at the SECOND try, on every database."""
    a = families[0]
    for _ in range(6):  # several pairs: an unordered read would flip at least one
        attempt(a, days_ago=4, stage="cancel")
    attempt(a, days_ago=4, status="success")
    report = attempts_report(45, now=NOW)
    assert {t["key"]: t["count"] for t in report["tries"]}["third_or_more"] == 1
    assert "order_by(\"created_at\", \"id\")" in __import__("inspect").getsource(attempts_report)


def test_the_report_counts_ranks_and_keeps_families_apart(families):
    a, b, c, d = families
    attempt(a, days_ago=10, status="success", minutes=2)  # paid at the first try
    attempt(b, days_ago=9, stage="cancel", minutes=1)
    attempt(b, days_ago=9, status="success", minutes=3)  # at the second
    attempt(c, days_ago=8, stage="expire", minutes=50)
    attempt(c, days_ago=8, stage="supersede", minutes=1)
    attempt(c, days_ago=7, status="success", minutes=2)  # at the third
    attempt(d, days_ago=6, stage="cancel", minutes=2)
    attempt(d, days_ago=6, stage="cancel", minutes=3)  # never
    attempt(d, days_ago=5)  # refused by the bank

    report = attempts_report(45, now=NOW)

    assert report["attempts"] == 9 and report["families"] == 4
    assert report["approved"] == 3 and report["refused"] == 1 and report["walked_away"] == 5
    assert [(o["key"], o["count"]) for o in report["outcomes"]] == [
        ("approved", 3),
        ("cancelled", 3),
        ("reopened", 1),
        ("expired", 1),
        ("refused", 1),
    ]
    assert {t["key"]: t["count"] for t in report["tries"]} == {
        "first": 1,
        "second": 1,
        "third_or_more": 1,
        "never": 1,
    }
    assert report["families_paid"] == 3
    assert report["median_minutes"] == {"approved": 2.0, "cancelled": 2.0, "expired": 50.0}
    assert sum(w["attempts"] for w in report["weekly"]) == 9
    assert sum(w["approved"] for w in report["weekly"]) == 3
    assert report["left_out"] == {"count": 0, "periods": []}


def test_weeks_start_on_monday_and_empty_weeks_are_there(families):
    attempt(families[0], days_ago=0.1, status="success")  # Thursday 26 November
    attempt(families[0], days_ago=10, stage="cancel")  # Monday 16 November
    report = attempts_report(21, now=NOW)
    weeks = {w["week"]: (w["attempts"], w["approved"]) for w in report["weekly"]}
    assert weeks == {
        "2026-11-02": (0, 0),
        "2026-11-09": (0, 0),
        "2026-11-16": (1, 0),
        "2026-11-23": (1, 1),
    }
    assert report["since"] == "2026-11-06" and report["until"] == "2026-11-26"


def test_a_known_outage_is_left_out_and_said(families):
    start, end, text = KNOWN_OUTAGES[0]
    now = end + timedelta(days=3)
    for hours in (2, 5, 20):
        p = attempt(families[0], stage="supersede")
        Payment.objects.filter(pk=p.pk).update(created_at=start + timedelta(hours=hours))
    ok = attempt(families[1], status="success")
    Payment.objects.filter(pk=ok.pk).update(created_at=end + timedelta(hours=5))

    report = attempts_report(30, now=now)

    assert report["attempts"] == 1 and report["approved"] == 1
    assert report["left_out"] == {"count": 3, "periods": [text]}
    assert (
        report["families"] == 1
    )  # the family that only tried during the outage is not counted as «never paid»


def test_a_family_with_an_attempt_still_open_is_not_counted_as_never_paid(families):
    attempt(families[0], days_ago=0.01, status="pending")
    report = attempts_report(7, now=NOW)
    assert {t["key"]: t["count"] for t in report["tries"]}["never"] == 0
    assert report["outcomes"] == [{"key": "open", "label": "En curso", "count": 1}]


def test_nothing_in_the_period():
    report = attempts_report(30, now=NOW)
    assert report["attempts"] == 0 and report["outcomes"] == [] and report["families"] == 0
    assert report["median_minutes"] == {"approved": None, "cancelled": None, "expired": None}
    assert all(t["count"] == 0 for t in report["tries"])


def test_other_gateways_and_older_attempts_are_out(families):
    attempt(families[0], days_ago=60, status="success")
    old = attempt(families[0], days_ago=1, status="success")
    Payment.objects.filter(pk=old.pk).update(gateway="global_payments")
    assert attempts_report(45, now=NOW)["attempts"] == 0


def test_days_are_kept_within_reason():
    assert clamp_days("30") == 30 and clamp_days(1) == 7 and clamp_days(9999) == 365
    assert clamp_days("abc") == 45 and clamp_days(None) == 45


def test_the_report_holds_no_identities(families):
    attempt(families[0], status="success")
    text = str(attempts_report(45, now=NOW))
    assert families[0].email not in text and "IKTEST" not in text


# ── the endpoint ───────────────────────────────────────────────────────────


def test_the_endpoint_gives_the_report_to_an_admin(api_client, families):
    attempt(families[0], status="success")
    Payment.objects.update(created_at=timezone.now() - timedelta(hours=3))
    api_client.force_authenticate(AdminFactory())
    response = api_client.get(reverse("admin-payments-attempts"), {"days": "30"})
    assert response.status_code == 200
    body = response.json()
    assert body["days"] == 30 and body["attempts"] == 1 and body["approved"] == 1
    assert set(body) == {
        "days",
        "since",
        "until",
        "attempts",
        "approved",
        "refused",
        "walked_away",
        "families",
        "families_paid",
        "outcomes",
        "tries",
        "weekly",
        "median_minutes",
        "left_out",
    }
    # a nonsense period falls back, it does not fail
    assert api_client.get(reverse("admin-payments-attempts"), {"days": "x"}).json()["days"] == 45


def test_the_endpoint_is_for_the_console_only(api_client, families):
    url = reverse("admin-payments-attempts")
    assert api_client.get(url).status_code in (401, 403)
    api_client.force_authenticate(families[0])
    assert api_client.get(url).status_code == 403
    assert api_client.post(url).status_code in (403, 405)
