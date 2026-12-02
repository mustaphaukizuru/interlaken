"""
payments/bank_days.py: Mexican bank business days.

A card charge can reach MultiCobros' «Transacciones Payworks 2» report a little
after it happened (a held or retried authorization), so an unanswered Banorte
attempt is only closed as not charged once an uploaded report runs at least two
bank business days past its date (owner points 2026-12-01, D4).

Bank days skip weekends and the days banks close in Mexico (CNBV calendar):
1 January, the first Monday of February, the third Monday of March, Holy
Thursday and Good Friday, 1 May, 16 September, 2 November, the third Monday of
November, 12 December and 25 December. A day missing here only makes the wait
shorter by one day; an extra one only makes it longer, so the list errs on
the side of waiting.
"""

from __future__ import annotations

from datetime import date, timedelta
from functools import lru_cache


def _nth_monday(year: int, month: int, n: int) -> date:
    first = date(year, month, 1)
    offset = (7 - first.weekday()) % 7  # Monday is 0
    return first + timedelta(days=offset + 7 * (n - 1))


def _easter(year: int) -> date:
    """Gregorian Easter Sunday (anonymous Gregorian algorithm)."""
    a = year % 19
    b, c = divmod(year, 100)
    d, e = divmod(b, 4)
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l = (32 + 2 * e + 2 * i - h - k) % 7  # noqa: E741 (the algorithm's own name)
    m = (a + 11 * h + 22 * l) // 451
    month, day = divmod(h + l - 7 * m + 114, 31)
    return date(year, month, day + 1)


@lru_cache(maxsize=32)
def bank_holidays(year: int) -> frozenset[date]:
    easter = _easter(year)
    return frozenset(
        {
            date(year, 1, 1),
            _nth_monday(year, 2, 1),
            _nth_monday(year, 3, 3),
            easter - timedelta(days=3),  # Holy Thursday
            easter - timedelta(days=2),  # Good Friday
            date(year, 5, 1),
            date(year, 9, 16),
            date(year, 11, 2),
            _nth_monday(year, 11, 3),
            date(year, 12, 12),
            date(year, 12, 25),
        }
    )


def is_bank_day(day: date) -> bool:
    return day.weekday() < 5 and day not in bank_holidays(day.year)


def add_bank_days(day: date, n: int) -> date:
    """The ``n``-th bank business day after ``day`` (``day`` itself never counts)."""
    out = day
    while n > 0:
        out += timedelta(days=1)
        if is_bank_day(out):
            n -= 1
    return out
