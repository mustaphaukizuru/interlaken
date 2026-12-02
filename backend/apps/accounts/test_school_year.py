import pytest
from django.urls import reverse

from apps.accounts.factories import StudentProfileFactory
from apps.accounts.models import StudentProfile
from apps.accounts.school_year import next_grade
from apps.content.models import SiteSettings
from apps.core.models import AuditLog


def test_next_grade_sequence():
    assert next_grade('Maternal') == '1° Preescolar'
    assert next_grade('6° Primaria') == '1° Secundaria'
    assert next_grade('3° Secundaria') is None
    assert next_grade('Otro') == 'Otro'


@pytest.mark.django_db
def test_preview_and_run(admin_client, parent_user):
    from rest_framework.test import APIClient
    auth_client = APIClient()
    auth_client.force_authenticate(parent_user)
    a = StudentProfileFactory(grade='1° Primaria')
    b = StudentProfileFactory(grade='3° Secundaria')
    c = StudentProfileFactory(grade='2° Primaria')
    c.apply_status(StudentProfile.Status.ON_LEAVE)
    c.save()
    assert auth_client.get(reverse('school-year-preview')).status_code == 403
    resp = admin_client.get(reverse('school-year-preview'))
    assert resp.status_code == 200, resp.data
    pv = resp.data
    assert pv['graduates'] == 1 and pv['active_total'] == 2 and pv['skipped'] == 1
    assert {m['from']: m['to'] for m in pv['moves']} == {'1° Primaria': '2° Primaria', '3° Secundaria': 'Egresado'}
    # confirmation + cycle format guards
    assert admin_client.post(reverse('school-year-run'), {'confirm': 'no', 'new_cycle': '2027-2028'}, format='json').status_code == 400
    assert admin_client.post(reverse('school-year-run'), {'confirm': 'AVANZAR', 'new_cycle': '2027-2029'}, format='json').status_code == 400
    # The factory links every student to Loyverse, so this roster counts as
    # "grades come from the import": promotion must now be asked for explicitly
    # (see test_school_year_guard.py for the default).
    r = admin_client.post(reverse('school-year-run'), {'confirm': 'AVANZAR', 'new_cycle': '2027-2028', 'reset_threshold': 80, 'promote_grades': True}, format='json')
    assert r.status_code == 200, r.data
    assert r.data['promoted'] == 1 and r.data['graduated'] == 1
    for sp in (a, b, c):
        sp.refresh_from_db()
    assert a.grade == '2° Primaria'
    assert b.status == 'graduated' and b.is_active is False
    assert c.grade == '2° Primaria' and c.status == 'on_leave'
    assert SiteSettings.load().school_year == '2027-2028'
    assert AuditLog.objects.filter(context='school-year.rollover').exists()
    # cannot apply the same cycle twice
    assert admin_client.post(reverse('school-year-run'), {'confirm': 'AVANZAR', 'new_cycle': '2027-2028'}, format='json').status_code == 400


@pytest.mark.django_db
def test_reset_threshold_has_the_family_alert_cap(admin_client):
    # Was up to $5,000; now the same ceiling as each family's alert (the
    # largest single top-up, $1,000). Nothing is applied when it is refused.
    resp = admin_client.post(reverse('school-year-run'), {
        'confirm': 'AVANZAR', 'new_cycle': '2027-2028', 'reset_threshold': 1500}, format='json')
    assert resp.status_code == 400
    assert resp.data['reset_threshold'] == ['El monto máximo de la alerta es $1,000.']
    assert SiteSettings.load().school_year != '2027-2028'
    resp = admin_client.post(reverse('school-year-run'), {
        'confirm': 'AVANZAR', 'new_cycle': '2027-2028', 'reset_threshold': 'abc'}, format='json')
    assert resp.status_code == 400 and resp.data['reset_threshold'] == ['Monto no válido.']


# ── which cycle (LIVE-CHECK 2026-12-02, C23) ─────────────────────────────────
@pytest.mark.parametrize('today,applied,options,suggested', [
    # December: the running cycle is 2026-2027; the one that starts next is 2027-2028.
    ((2026, 12, 2), '', ['2026-2027', '2027-2028'], '2027-2028'),
    ((2026, 12, 2), '2026-2027', ['2027-2028'], '2027-2028'),
    ((2026, 12, 2), '2025-2026', ['2026-2027', '2027-2028'], '2026-2027'),   # a year behind: catch up
    ((2026, 12, 2), '2027-2028', [], ''),                                     # already ran early
    # July, before the new cycle; August, just after it started.
    ((2027, 7, 15), '2026-2027', ['2027-2028'], '2027-2028'),
    ((2027, 8, 20), '2026-2027', ['2027-2028', '2028-2029'], '2027-2028'),
    ((2027, 8, 20), '', ['2027-2028', '2028-2029'], '2027-2028'),
])
def test_cycle_options_and_suggestion(today, applied, options, suggested):
    import datetime as dt

    from apps.accounts.school_year import cycle_options, suggested_cycle

    day = dt.date(*today)
    assert cycle_options(applied, day) == options
    assert suggested_cycle(applied, day) == suggested


@pytest.mark.django_db
def test_preview_offers_the_next_cycle_and_run_refuses_others(admin_client, monkeypatch):
    import datetime as dt

    from django.utils import timezone

    monkeypatch.setattr(timezone, 'localdate', lambda *a, **k: dt.date(2026, 12, 2))
    s = SiteSettings.load()
    s.school_year = '2026-2027'
    s.save()
    pv = admin_client.get(reverse('school-year-preview')).data
    assert pv['cycle_options'] == ['2027-2028'] and pv['suggested_cycle'] == '2027-2028'
    assert pv['next_available_from'] is None
    run = lambda cycle: admin_client.post(reverse('school-year-run'), {'confirm': 'AVANZAR', 'new_cycle': cycle}, format='json')  # noqa: E731
    older = run('2025-2026')
    assert older.status_code == 400 and older.data['new_cycle'] == ['El ciclo 2025-2026 es anterior al aplicado (2026-2027).']
    later = run('2029-2030')
    assert later.status_code == 400 and later.data['new_cycle'] == ['El ciclo 2029-2030 todavía no es el siguiente. Elija 2027-2028.']
    assert SiteSettings.load().school_year == '2026-2027'
    assert run('2027-2028').status_code == 200
    pv = admin_client.get(reverse('school-year-preview')).data
    assert pv['cycle_options'] == [] and pv['suggested_cycle'] == '' and pv['next_available_from'] == '2027-08-01'
