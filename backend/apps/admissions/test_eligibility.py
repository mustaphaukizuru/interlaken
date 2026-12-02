"""Minimum age on 31 Dec for Maternal and Preescolar only (owner points C3,
2026-12-01) on the public pre-registro; wants_visit captured."""
from datetime import date

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.admissions.eligibility import age_on_dec31, eligibility_error, required_age
from apps.admissions.models import PreRegistration

pytestmark = pytest.mark.django_db


def test_required_age_table():
    assert required_age('Maternal') == 2
    assert required_age('Preescolar 1°') == 3 and required_age('2° Preescolar') == 4
    assert required_age('3° Preescolar') == 5
    # No age rule in Primaria and Secundaria.
    assert required_age('Primaria 1°') is None and required_age('6° Primaria') is None
    assert required_age('Secundaria 3°') is None
    assert required_age('otro') is None


def test_age_on_dec31_and_message():
    year = timezone.localdate().year
    dob = date(year - 3, 6, 1)  # turns 3 this year
    assert age_on_dec31(dob, year) == 3
    assert eligibility_error(dob, 'Preescolar 1°') is None
    assert eligibility_error(dob, 'Maternal') is None  # older is allowed: a minimum
    assert eligibility_error(dob, 'Primaria 1°') is None  # no rule in primaria
    msg = eligibility_error(dob, '2° Preescolar')
    assert msg == (
        f'Para 2° Preescolar el alumno debe tener al menos 4 años cumplidos al 31 de diciembre '
        f'de {year} (tendrá 3). Elija el grado que corresponde a su edad o llame a admisiones.'
    )


def test_minimum_is_measured_on_the_given_year():
    assert eligibility_error(date(2025, 12, 31), 'Maternal', 2027) is None
    assert 'tendrá 1' in eligibility_error(date(2026, 1, 1), 'Maternal', 2027)


def _payload(**over):
    year = timezone.localdate().year
    base = {
        'child_name': 'Ana Pérez', 'child_dob': f'{year - 6}-03-15', 'grade_applying': 'Primaria 1°',
        'parent_name': 'Luis Pérez', 'email': 'luis@test.mx', 'phone': '5512345678',
    }
    base.update(over)
    return base


def test_public_form_blocks_wrong_grade_and_accepts_right_one(api_client, settings):
    settings.RATELIMIT_ENABLE = False
    year = timezone.localdate().year
    young = _payload(child_dob=f'{year - 2}-03-15', grade_applying='Preescolar 1°')
    bad = api_client.post(reverse('pre-register'), young, format='json')
    assert bad.status_code == 400 and 'al menos 3 años' in str(bad.data['grade_applying'])
    # A six-year-old in Secundaria is not the form's call any more (no rule there).
    other = _payload(grade_applying='Secundaria 1°', email='otra@test.mx')
    assert api_client.post(reverse('pre-register'), other, format='json').status_code == 201
    ok = api_client.post(reverse('pre-register'), _payload(wants_visit=True), format='json')
    assert ok.status_code == 201, ok.data
    assert PreRegistration.objects.get(pk=ok.data['id']).wants_visit is True
