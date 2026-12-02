"""
admissions/eligibility.py — the minimum age for Maternal and Preescolar.

School rule (WhatsApp, 2026-12-01, owner points C3): only Maternal and
Preescolar have an age rule, and it is a MINIMUM. The child must have
turned, by **31 December of the cycle's first year**:

    Maternal      2 years
    1° Preescolar 3
    2° Preescolar 4
    3° Preescolar 5

An older child is allowed (the office decides). Primaria and Secundaria have
no age rule: children of different ages join every grade. The same rule
applies on the ficha (the family's submit), the old public pre-registro, the
imports (a warning) and the form's hint.
"""
from __future__ import annotations

import re
from datetime import date

from django.utils import timezone

MATERNAL_AGE = 2
PREESCOLAR_BASE = 2  # 1° Preescolar = 3, 2° = 4, 3° = 5


def required_age(grade: str) -> int | None:
    """Minimum age for a grade label ('Maternal', '1° Preescolar', 'Preescolar 2°');
    None for Primaria, Secundaria or an unknown grade."""
    g = (grade or '').lower()
    if 'maternal' in g:
        return MATERNAL_AGE
    if 'preescolar' in g:
        m = re.search(r'([1-3])', g)
        return PREESCOLAR_BASE + (int(m.group(1)) if m else 1)
    return None


def age_on_dec31(dob: date, year: int | None = None) -> int:
    year = year or timezone.localdate().year
    ref = date(year, 12, 31)
    return ref.year - dob.year - ((ref.month, ref.day) < (dob.month, dob.day))


def eligibility_error(dob: date, grade: str, year: int | None = None) -> str | None:
    """None when the child may apply; otherwise a Spanish message for the form.

    ``year`` is the year whose 31 December counts (default: this year). The
    ficha passes the first year of the cycle applied for, so a family that
    applies in November for the next cycle is measured on that cycle's date.
    """
    need = required_age(grade)
    if need is None or dob is None:
        return None
    year = year or timezone.localdate().year
    have = age_on_dec31(dob, year)
    if have >= need:
        return None
    return (f'Para {grade} el alumno debe tener al menos {need} años cumplidos al 31 de diciembre '
            f'de {year} (tendrá {have}). Elija el grado que corresponde a su edad o llame a '
            f'admisiones.')
