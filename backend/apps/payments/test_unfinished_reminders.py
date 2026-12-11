"""A family that left a card top-up unfinished is told once, gently, and only
when every guard agrees (``apps.payments.reminders``). Off by default."""

from datetime import datetime, timedelta
from datetime import timezone as dt_timezone
from decimal import Decimal
from io import StringIO

import pytest
from django.core.management import call_command

from apps.accounts.factories import ParentFactory, StudentProfileFactory
from apps.cafeteria.models import TopUpRequest
from apps.core.models import OpsStatus
from apps.payments import reminders
from apps.payments.models import Payment
from apps.portal.models import Notification

pytestmark = pytest.mark.django_db

NOW = datetime(2026, 12, 14, 16, 0, tzinfo=dt_timezone.utc)  # Monday 10:00 in Mexico City


@pytest.fixture(autouse=True)
def healthy_payments(monkeypatch):
    """«Salud de pagos» says OK unless a test says otherwise."""
    monkeypatch.setattr(reminders, "_payments_broken", lambda now: False)


@pytest.fixture
def on(settings):
    settings.UNFINISHED_PAYMENT_REMINDERS = True


def family(first="Valentina", last="Hernández"):
    parent = ParentFactory()
    child = StudentProfileFactory(parents=[parent], loyverse_id="")
    child.user.first_name, child.user.last_name = first, last
    child.user.save(update_fields=["first_name", "last_name"])
    return parent, child


def attempt(parent, child, *, stage="cancel", ended_ago=timedelta(hours=2), amount="200.00"):
    """A card top-up that ended ``ended_ago`` before NOW (it began 2 minutes earlier)."""
    ended = NOW - ended_ago
    created = ended - timedelta(minutes=2)
    topup = TopUpRequest.objects.create(
        student=child,
        amount=Decimal(amount),
        method=TopUpRequest.Method.ONLINE,
        status=TopUpRequest.Status.FAILED if stage else TopUpRequest.Status.PENDING,
        created_at=created,
    )
    payment = Payment.objects.create(
        user=parent,
        payment_type=Payment.Type.CAFETERIA,
        gateway=Payment.Gateway.BANORTE,
        amount=Decimal(amount),
        related_topup=topup,
        status=Payment.Status.FAILED if stage is not None else Payment.Status.PENDING,
        gateway_raw={"stage": stage} if stage else {},
        created_at=created,
    )
    Payment.objects.filter(pk=payment.pk).update(updated_at=ended)
    payment.refresh_from_db()
    return payment


def notices(user):
    return Notification.objects.filter(user=user, title=reminders.TITLE)


def test_off_by_default_nothing_is_sent(mailoutbox):
    parent, child = family()
    attempt(parent, child)
    result = reminders.send_unfinished_reminders(NOW)
    assert result["sent"] == 0 and result["skipped"] == {"off": 1}
    assert not notices(parent).exists() and not mailoutbox
    assert OpsStatus.get(reminders.STATE_KEY) is None


def test_a_family_that_left_is_told_once(on, mailoutbox):
    parent, child = family()
    payment = attempt(parent, child)
    result = reminders.send_unfinished_reminders(NOW)
    assert result["sent"] == 1 and result["people"] >= 1 and result["payments"] == [payment.pk]

    notice = notices(parent).get()
    assert (
        "Inició una recarga de $200.00 para la cafetería de Valentina Hernández" in notice.message
    )
    assert "No se realizó ningún cargo a su tarjeta" in notice.message
    assert "no tiene que hacer nada" in notice.message
    assert "—" not in notice.message
    [mail] = [m for m in mailoutbox if parent.email in m.to]
    assert f"/portal/cafeteria?alumno={child.pk}" in mail.body

    # The next run, half an hour later, says nothing more.
    again = reminders.send_unfinished_reminders(NOW + timedelta(minutes=30))
    assert again["sent"] == 0 and again["skipped"] == {"already_told": 1}
    assert notices(parent).count() == 1


@pytest.mark.parametrize("stage", ["cancel", "expire", "supersede"])
def test_every_way_of_leaving_counts(on, stage):
    parent, child = family()
    attempt(parent, child, stage=stage)
    assert reminders.send_unfinished_reminders(NOW)["sent"] == 1


@pytest.mark.parametrize("stage", ["", "bank_timeout", "not_found", "card_invalid", "auth_3ds"])
def test_an_attempt_the_bank_answered_or_staff_checked_is_not_reminded(on, stage):
    """A refusal, an unconfirmed payment and a staff check have their own messages."""
    parent, child = family()
    attempt(parent, child, stage=stage)
    assert reminders.send_unfinished_reminders(NOW)["sent"] == 0
    assert not notices(parent).exists()


def test_too_soon_and_too_old_are_left_alone(on):
    parent, child = family()
    attempt(parent, child, ended_ago=timedelta(minutes=20))
    other_parent, other_child = family("Diego", "Ruiz")
    attempt(other_parent, other_child, ended_ago=timedelta(hours=26))
    assert reminders.send_unfinished_reminders(NOW)["sent"] == 0


def test_a_family_that_tried_again_is_not_reminded(on):
    parent, child = family()
    attempt(parent, child, ended_ago=timedelta(hours=3))
    # It came back an hour later and paid (any later top-up counts, also at the desk).
    TopUpRequest.objects.create(
        student=child,
        amount=Decimal("200.00"),
        method=TopUpRequest.Method.OFFICE,
        status=TopUpRequest.Status.COMPLETED,
        created_at=NOW - timedelta(hours=2),
    )
    result = reminders.send_unfinished_reminders(NOW)
    assert result["sent"] == 0 and result["skipped"] == {"tried_again_or_paid": 1}


def test_a_new_attempt_on_the_same_top_up_also_counts_as_trying_again(on):
    parent, child = family()
    first = attempt(parent, child, ended_ago=timedelta(hours=3))
    Payment.objects.create(
        user=parent,
        payment_type=Payment.Type.CAFETERIA,
        gateway=Payment.Gateway.BANORTE,
        amount=Decimal("200.00"),
        related_topup=first.related_topup,
        status=Payment.Status.PENDING,
        created_at=NOW - timedelta(minutes=50),
    )
    assert reminders.send_unfinished_reminders(NOW)["sent"] == 0


def test_one_notice_per_child_in_a_week(on):
    parent, child = family()
    attempt(parent, child)
    assert reminders.send_unfinished_reminders(NOW)["sent"] == 1
    # Three days later the same family leaves another attempt: not told again.
    later = NOW + timedelta(days=3)
    payment = attempt(parent, child, ended_ago=timedelta(hours=-70))  # 2 h before `later`
    assert payment.created_at < later
    result = reminders.send_unfinished_reminders(later)
    assert result["sent"] == 0 and result["skipped"] == {"told_this_week": 1}
    assert notices(parent).count() == 1


def test_quiet_hours(on):
    parent, child = family()
    night = datetime(2026, 12, 14, 3, 30, tzinfo=dt_timezone.utc)  # 21:30 on Sunday in Mexico City
    attempt(parent, child, ended_ago=NOW - night + timedelta(hours=2))  # ended 19:30
    assert reminders.send_unfinished_reminders(night) == {
        "sent": 0,
        "people": 0,
        "skipped": {"quiet_hours": 1},
        "payments": [],
    }


def test_nobody_is_invited_to_pay_while_payments_are_broken(on, monkeypatch):
    parent, child = family()
    attempt(parent, child)
    monkeypatch.setattr(reminders, "_payments_broken", lambda now: True)
    result = reminders.send_unfinished_reminders(NOW)
    assert result["sent"] == 0 and result["skipped"] == {"payments_health": 1}
    assert not notices(parent).exists()


def test_an_unreadable_health_counts_as_broken(monkeypatch):
    monkeypatch.undo()

    def boom(now=None):
        raise RuntimeError("no verdict")

    monkeypatch.setattr(reminders.health, "snapshot", boom)
    assert reminders._payments_broken(NOW) is True


def test_an_attempt_made_during_a_known_outage_is_not_reminded(on, monkeypatch):
    parent, child = family()
    payment = attempt(parent, child)
    monkeypatch.setattr(reminders, "_in_outage", lambda moment: moment == payment.created_at)
    result = reminders.send_unfinished_reminders(NOW)
    assert result["sent"] == 0 and result["skipped"] == {"outage": 1}


def test_money_rows_are_never_written(on):
    parent, child = family()
    payment = attempt(parent, child)
    before = (payment.status, payment.updated_at, dict(payment.gateway_raw))
    topup = payment.related_topup
    topup_before = (topup.status, topup.amount)
    reminders.send_unfinished_reminders(NOW)
    payment.refresh_from_db()
    topup.refresh_from_db()
    assert (payment.status, payment.updated_at, dict(payment.gateway_raw)) == before
    assert (topup.status, topup.amount) == topup_before


def test_dry_run_reports_and_does_nothing(mailoutbox):
    """Works with the switch off: it is how the school previews it."""
    parent, child = family()
    payment = attempt(parent, child)
    result = reminders.send_unfinished_reminders(NOW, dry_run=True)
    assert result["sent"] == 1 and result["payments"] == [payment.pk]
    assert not notices(parent).exists() and not mailoutbox
    assert OpsStatus.get(reminders.STATE_KEY) is None


def test_the_command_is_silent_while_off():
    out = StringIO()
    call_command("remind_unfinished_payments", stdout=out)
    assert out.getvalue() == ""


def test_the_command_dry_run_says_it_is_off():
    out = StringIO()
    call_command("remind_unfinished_payments", "--dry-run", stdout=out)
    assert "reminders are OFF" in out.getvalue()
