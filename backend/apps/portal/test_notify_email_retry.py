"""A notice whose immediate email fails goes back to the dispatcher (2026-12-08).

``notify`` sends its email inside the request. When the school's SMTP server
dropped the connection on the send and on its one retry, the row was stamped
delivered anyway and the family never got the email («Compra en cafetería»,
2026-12-07 11:02). The row is now left pending with one attempt counted, and
``dispatch_notifications`` retries it like any queued notice.
"""
from datetime import timedelta
from unittest.mock import patch

import pytest
from django.core import mail
from django.utils import timezone

from apps.accounts.factories import ParentFactory
from apps.accounts.models import NotificationPreference
from apps.portal.models import Notification
from apps.portal.services import dispatch_pending_notifications, notify, send_email

pytestmark = pytest.mark.django_db

SMTP_DOWN = TimeoutError('The read operation timed out')


def _notify_while_smtp_is_down(user, **kwargs):
    with patch('django.core.mail.EmailMultiAlternatives.send', side_effect=SMTP_DOWN), \
         patch('apps.portal.services.time.sleep'):
        return notify(user, 'cafeteria', 'Compra en cafetería',
                      'Ana: Compra en cafetería: $36.00 (2× Tacos). Saldo actual: $120.00.', **kwargs)


def _age(row, minutes):
    """Make the row ``minutes`` old (the dispatcher waits ``RETRY_AFTER`` from its creation)."""
    Notification.objects.filter(pk=row.pk).update(created_at=timezone.now() - timedelta(minutes=minutes))


def test_a_failed_email_leaves_the_row_pending_with_one_attempt():
    parent = ParentFactory(email='fam@test.mx')
    row = _notify_while_smtp_is_down(parent)
    row.refresh_from_db()
    assert row.delivered_at is None
    assert row.email_status == 'failed' and row.attempts == 1 and row.last_error == 'Intento 1 falló'
    # The notice itself is in the bell at once: only the email waits.
    assert row.in_app is True and row.is_read is False


def test_the_dispatcher_waits_thirty_minutes_then_delivers_the_email():
    parent = ParentFactory(email='fam@test.mx')
    row = _notify_while_smtp_is_down(parent)
    mail.outbox.clear()

    assert dispatch_pending_notifications() == 0  # too early: the SMTP server may still be down
    row.refresh_from_db()
    assert row.delivered_at is None and row.attempts == 1 and not mail.outbox

    _age(row, 31)
    assert dispatch_pending_notifications() == 1
    row.refresh_from_db()
    assert row.delivered_at is not None and row.email_status == 'sent'
    assert row.attempts == 2 and row.last_error == ''
    assert [m.to for m in mail.outbox] == [['fam@test.mx']]
    assert 'Compra en cafetería' in mail.outbox[0].subject and '$36.00' in mail.outbox[0].body

    mail.outbox.clear()
    assert dispatch_pending_notifications() == 0  # delivered rows are never sent twice
    assert not mail.outbox


def test_a_push_that_went_out_is_not_repeated_by_the_retry():
    parent = ParentFactory(email='fam@test.mx')
    with patch('apps.portal.push.send_web_push', return_value=1) as push:
        row = _notify_while_smtp_is_down(parent)
        assert push.call_count == 1
        row.refresh_from_db()
        assert row.push_status == 'sent' and row.delivered_at is None
        _age(row, 31)
        assert dispatch_pending_notifications() == 1
        assert push.call_count == 1
    row.refresh_from_db()
    assert row.push_status == 'sent' and row.email_status == 'sent'


def test_an_account_without_in_app_notices_gets_a_hidden_row_for_the_retry():
    parent = ParentFactory(email='fam@test.mx')
    NotificationPreference.objects.update_or_create(user=parent, defaults={'in_app_enabled': False})
    assert _notify_while_smtp_is_down(parent) is None  # as before: no notice in the app
    row = Notification.objects.get(user=parent)
    assert row.in_app is False and row.is_read is True
    assert row.delivered_at is None and row.email_status == 'failed' and row.attempts == 1

    mail.outbox.clear()
    _age(row, 31)
    assert dispatch_pending_notifications() == 1
    assert [m.to for m in mail.outbox] == [['fam@test.mx']]


def test_a_family_member_copy_is_retried_to_the_same_mailbox_only():
    """``fanout=False`` (the purchase notice: one ``notify`` per family member)."""
    mother, father = ParentFactory(email='mama@test.mx'), ParentFactory(email='papa@test.mx')
    failed = _notify_while_smtp_is_down(mother, fanout=False)
    notify(father, 'cafeteria', failed.title, failed.message, fanout=False)  # SMTP back: sent at once
    mail.outbox.clear()
    _age(failed, 31)
    assert dispatch_pending_notifications() == 1
    assert [m.to for m in mail.outbox] == [['mama@test.mx']]


def test_the_retry_gives_up_after_the_usual_attempts(settings, monkeypatch):
    monkeypatch.setattr('apps.portal.services.RETRY_AFTER', ())  # each run stands for a due retry
    settings.NOTIFICATION_MAX_ATTEMPTS = 3
    parent = ParentFactory(email='fam@test.mx')
    row = _notify_while_smtp_is_down(parent)
    with patch('django.core.mail.EmailMultiAlternatives.send', side_effect=SMTP_DOWN), \
         patch('apps.portal.services.time.sleep'):
        dispatch_pending_notifications()
        row.refresh_from_db()
        assert row.delivered_at is None and row.attempts == 2
        dispatch_pending_notifications()
    row.refresh_from_db()
    assert row.delivered_at is not None and row.email_status == 'failed'
    assert row.attempts == 3 and 'intentos' in row.last_error


def test_an_email_that_goes_out_is_stamped_delivered_as_before():
    parent = ParentFactory(email='fam@test.mx')
    row = notify(parent, 'cafeteria', 'Compra en cafetería', 'Ana: Compra en cafetería: $36.00.')
    row.refresh_from_db()
    assert row.delivered_at is not None and row.email_status == 'sent' and row.attempts == 1
    assert dispatch_pending_notifications() == 0


def test_a_notice_without_email_is_not_queued():
    parent = ParentFactory(email='fam@test.mx')
    with patch('django.core.mail.EmailMultiAlternatives.send', side_effect=SMTP_DOWN) as send:
        row = notify(parent, 'cafeteria', 'Compra en cafetería', 'Ana: $36.00.', email=False)
    row.refresh_from_db()
    assert not send.called
    assert row.delivered_at is not None and row.email_status == 'skipped'


class TestSendFailureLogLevel:
    def test_a_failure_that_will_be_retried_is_a_warning(self, caplog):
        with patch('django.core.mail.EmailMultiAlternatives.send', side_effect=SMTP_DOWN), \
             patch('apps.portal.services.time.sleep'), caplog.at_level('WARNING'):
            assert send_email('Compra en cafetería', 'Cuerpo', ['a@test.mx'], retry_later=True) is False
        failed = [r for r in caplog.records if 'Email send failed' in r.message]
        assert [r.levelname for r in failed] == ['WARNING']
        assert 'queued for the next dispatch' in failed[0].message

    def test_a_final_failure_is_still_an_error(self, caplog):
        with patch('django.core.mail.EmailMultiAlternatives.send', side_effect=SMTP_DOWN), \
             patch('apps.portal.services.time.sleep'), caplog.at_level('WARNING'):
            assert send_email('Compra en cafetería', 'Cuerpo', ['a@test.mx']) is False
        failed = [r for r in caplog.records if 'Email send failed' in r.message]
        assert [r.levelname for r in failed] == ['ERROR']

    def test_the_dispatcher_retry_that_fails_raises_the_error_alert(self, caplog):
        parent = ParentFactory(email='fam@test.mx')
        row = _notify_while_smtp_is_down(parent)
        _age(row, 31)
        with patch('django.core.mail.EmailMultiAlternatives.send', side_effect=SMTP_DOWN), \
             patch('apps.portal.services.time.sleep'), caplog.at_level('ERROR'):
            dispatch_pending_notifications()
        assert any('Email send failed' in r.message and r.levelname == 'ERROR' for r in caplog.records)
