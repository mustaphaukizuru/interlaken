import datetime as dt
from decimal import Decimal

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import StudentProfileFactory
from apps.cafeteria.models import CafeteriaTransaction
from apps.content.models import SchoolEvent
from apps.portal.models import Announcement, AnnouncementRead


@pytest.mark.django_db
def test_feed_merges_sources_and_respects_since(auth_client, parent_user, admin_user):
    child = StudentProfileFactory()
    child.parents.add(parent_user)
    old = Announcement.objects.create(title='Viejo', body='x', created_by=admin_user)
    Announcement.objects.filter(pk=old.pk).update(created_at=timezone.now() - dt.timedelta(days=20))
    new = Announcement.objects.create(title='Junta de padres', body='Viernes 9:00', created_by=admin_user)
    AnnouncementRead.objects.create(announcement=new, user=parent_user)
    Announcement.objects.create(title='Solo personal', body='x', created_by=admin_user, audience=Announcement.Audience.STAFF)
    SchoolEvent.objects.create(title='Festival', start_date=timezone.localdate() + dt.timedelta(days=3))
    SchoolEvent.objects.create(title='Lejano', start_date=timezone.localdate() + dt.timedelta(days=40))
    CafeteriaTransaction.objects.create(student=child, transaction_type=CafeteriaTransaction.TxType.PURCHASE, amount=Decimal('35'), loyverse_receipt_id='n1')

    r = auth_client.get(reverse('novedades'))
    assert r.status_code == 200
    titles = [i['title'] for i in r.data['items']]
    # Bitácora 10: comunicados are no longer part of the family feed.
    assert not any(i['type'] == 'comunicado' for i in r.data['items'])
    assert 'Junta de padres' not in titles and 'Solo personal' not in titles
    assert 'Festival' in titles and not any('Lejano' in t for t in titles)
    # No public calendar page to open any more: a school date is a plain row.
    assert all(i['link'] == '' for i in r.data['items'] if i['type'] == 'evento')
    # The portal's words and money format (live check 2026-12-02, D10).
    assert f'Compra de {child.user.first_name}: $35.00' in titles

    since = (timezone.now() + dt.timedelta(minutes=1)).isoformat()
    r2 = auth_client.get(reverse('novedades'), {'since': since})
    assert all(i['type'] == 'evento' for i in r2.data['items'])


@pytest.mark.django_db
def test_school_dates_are_whole_days_soonest_first(auth_client, parent_user):
    """D11 (live check 2026-12-02): no «12:00 a.m.» on a school date, and the
    coming dates read in calendar order, ahead of the family's movements."""
    child = StudentProfileFactory()
    child.parents.add(parent_user)
    today = timezone.localdate()
    SchoolEvent.objects.create(title='Posada', start_date=today + dt.timedelta(days=9))
    SchoolEvent.objects.create(title='Junta', start_date=today + dt.timedelta(days=2))
    CafeteriaTransaction.objects.create(student=child, transaction_type=CafeteriaTransaction.TxType.TOPUP,
                                        amount=Decimal('1200'), loyverse_receipt_id='n2')

    items = auth_client.get(reverse('novedades')).data['items']
    events = [i for i in items if i['type'] == 'evento']
    assert [e['title'] for e in events] == ['Junta', 'Posada']
    assert items[:2] == events
    assert all(e['all_day'] is True for e in events)
    assert events[0]['day'] == (today + dt.timedelta(days=2)).isoformat()
    assert any(i['title'].endswith(': $1,200.00') for i in items if i['type'] == 'cafeteria')


@pytest.mark.django_db
def test_requires_auth(client):
    assert client.get(reverse('novedades')).status_code == 401
