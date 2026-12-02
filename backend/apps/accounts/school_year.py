"""
New school year wizard (BACKLOG P4-5).

GET  /accounts/admin/school-year/preview/   what would happen: per-grade moves,
                                            graduates, skipped (on leave / withdrawn),
                                            current cycle, the cycles it may apply
                                            (``cycle_options``) and the suggested one.
POST /accounts/admin/school-year/run/       {"confirm": "AVANZAR", "new_cycle": "2027-2028",
                                            "reset_threshold": 20 | null}
     Atomic: promotes every active student one grade, graduates 3° Secundaria,
     optionally resets every cafetería low-balance threshold, stamps the new
     cycle on SiteSettings and writes one AuditLog entry. Refuses to run twice
     for the same cycle, to go back to an older one, or to jump past the next.

The cycles on offer (2026-12-02, LIVE-CHECK C23): the one running now (August
rule, admissions/cycles.py) and the next one, newer than the cycle already
applied. The suggestion is the one after the applied cycle; with none applied,
the cycle that starts next August (the running one in August and September,
when it has just started). It was the calendar year before, which in December
offered the cycle already running.
"""
from __future__ import annotations

import re
from decimal import Decimal

from django.db import transaction
from django.utils import timezone
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.permissions import IsAdmin

from .models import StudentProfile

GRADE_SEQUENCE = [
    'Maternal', '1° Preescolar', '2° Preescolar', '3° Preescolar',
    '1° Primaria', '2° Primaria', '3° Primaria', '4° Primaria', '5° Primaria', '6° Primaria',
    '1° Secundaria', '2° Secundaria', '3° Secundaria',
]
CYCLE_RE = re.compile(r'^(\d{4})-(\d{4})$')


def next_grade(grade: str) -> str | None:
    """Next grade in the sequence; None = graduates. Unknown grades stay put."""
    g = (grade or '').strip()
    if g not in GRADE_SEQUENCE:
        return g
    i = GRADE_SEQUENCE.index(g)
    return GRADE_SEQUENCE[i + 1] if i + 1 < len(GRADE_SEQUENCE) else None


def cycle_start(value: str) -> int | None:
    """First year of a well-formed «AAAA-AAAA» cycle (consecutive years), else None."""
    m = CYCLE_RE.match((value or '').strip())
    return int(m.group(1)) if m and int(m.group(2)) == int(m.group(1)) + 1 else None


def cycle_options(applied: str = '', today=None) -> list[str]:
    """The cycles the rollover may apply today, oldest first (see the module docstring)."""
    from apps.admissions.cycles import cycle_start_year, format_cycle

    running, done = cycle_start_year(today), cycle_start(applied)
    return [format_cycle(y) for y in (running, running + 1) if done is None or y > done]


def suggested_cycle(applied: str = '', today=None) -> str:
    options = cycle_options(applied, today)
    if not options:
        return ''
    if cycle_start(applied) is not None or len(options) == 1:
        return options[0]
    return options[0] if (today or timezone.localdate()).month in (8, 9) else options[-1]


def grades_from_loyverse(active_qs=None) -> bool:
    """True when (nearly) every active student is linked to a Loyverse customer."""
    qs = active_qs if active_qs is not None else _pupils().filter(status=StudentProfile.Status.ACTIVE)
    total = qs.count()
    if total == 0:
        return False
    linked = qs.exclude(loyverse_id='').count()
    return linked / total >= 0.9


def _pupils():
    """The cycle rollover is for pupils: a staff cafetería account
    (``tipo='personal'``) is never promoted, graduated or counted here."""
    return StudentProfile.objects.filter(tipo=StudentProfile.Tipo.ALUMNO)


def build_preview() -> dict:
    from apps.content.models import SiteSettings
    active = _pupils().filter(status=StudentProfile.Status.ACTIVE)
    moves: dict[str, dict] = {}
    graduates = 0
    for grade in active.values_list('grade', flat=True):
        nxt = next_grade(grade)
        if nxt is None:
            graduates += 1
        m = moves.setdefault(grade, {'from': grade, 'to': nxt or 'Egresado', 'count': 0})
        m['count'] += 1
    skipped = _pupils().exclude(status=StudentProfile.Status.ACTIVE).count()
    settings_obj = SiteSettings.load()
    applied = settings_obj.school_year or ''
    done = cycle_start(applied)
    options = cycle_options(applied)
    return {
        # When the roster is linked to Loyverse, grades come from the import
        # (Alumnos → Importar desde Loyverse) and are already current. The
        # wizard's own promotion would then move everyone up a SECOND time, so
        # the run defaults to leaving grades alone in that case.
        'grades_from_loyverse': grades_from_loyverse(active),
        'moves': sorted(moves.values(), key=lambda m: GRADE_SEQUENCE.index(m['from']) if m['from'] in GRADE_SEQUENCE else 99),
        'graduates': graduates,
        'active_total': active.count(),
        'skipped': skipped,
        'current_cycle': applied,
        'cycle_options': options,
        'suggested_cycle': suggested_cycle(applied),
        # Every cycle on offer is applied already (the rollover ran early): the next one opens on 1 August.
        'next_available_from': f'{done}-08-01' if not options and done is not None else None,
        'last_rollover_at': settings_obj.last_rollover_at.isoformat() if settings_obj.last_rollover_at else None,
    }


class SchoolYearPreviewView(APIView):
    permission_classes = [IsAdmin]

    def get(self, request):
        return Response(build_preview())


class SchoolYearRunView(APIView):
    permission_classes = [IsAdmin]

    def post(self, request):
        from apps.cafeteria.models import CafeteriaBalance
        from apps.content.models import SiteSettings
        from apps.core.audit import record

        if request.data.get('confirm') != 'AVANZAR':
            return Response({'confirm': ['Escriba AVANZAR para confirmar.']}, status=status.HTTP_400_BAD_REQUEST)
        new_cycle = str(request.data.get('new_cycle') or '').strip()
        m = CYCLE_RE.match(new_cycle)
        if not m or int(m.group(2)) != int(m.group(1)) + 1:
            return Response({'new_cycle': ['Use el formato AAAA-AAAA, p. ej. 2027-2028.']}, status=status.HTTP_400_BAD_REQUEST)
        settings_obj = SiteSettings.load()
        if settings_obj.school_year == new_cycle:
            return Response({'new_cycle': [f'El ciclo {new_cycle} ya fue aplicado.']}, status=status.HTTP_400_BAD_REQUEST)
        from apps.admissions.cycles import cycle_start_year

        start, done = int(m.group(1)), cycle_start(settings_obj.school_year)
        if done is not None and start < done:
            return Response({'new_cycle': [f'El ciclo {new_cycle} es anterior al aplicado ({settings_obj.school_year}).']},
                            status=status.HTTP_400_BAD_REQUEST)
        if start > cycle_start_year() + 1:
            offered = ' o '.join(cycle_options(settings_obj.school_year)) or 'el siguiente cuando empiece'
            return Response({'new_cycle': [f'El ciclo {new_cycle} todavía no es el siguiente. Elija {offered}.']},
                            status=status.HTTP_400_BAD_REQUEST)
        reset_threshold = request.data.get('reset_threshold')
        if reset_threshold not in (None, ''):
            from apps.cafeteria.serializers import low_balance_threshold_max, threshold_max_message

            try:
                reset_threshold = Decimal(str(reset_threshold))
                if reset_threshold < 0:
                    raise ValueError
            except Exception:  # noqa: BLE001
                return Response({'reset_threshold': ['Monto no válido.']}, status=status.HTTP_400_BAD_REQUEST)
            # The same ceiling as the family's own alert (was $5,000).
            top = low_balance_threshold_max()
            if reset_threshold > top:
                return Response({'reset_threshold': [threshold_max_message(top)]},
                                status=status.HTTP_400_BAD_REQUEST)
        else:
            reset_threshold = None

        synced = grades_from_loyverse()
        raw = request.data.get('promote_grades')
        promote = (not synced) if raw in (None, '') else bool(raw) and raw not in ('false', 'False', '0', 0)
        promoted = graduated = 0
        with transaction.atomic():
            for sp in (_pupils().select_for_update().filter(status=StudentProfile.Status.ACTIVE)
                       .select_related('user')):
                nxt = next_grade(sp.grade)
                if nxt is None:
                    # Graduation is always applied: it is the status change the
                    # cycle rollover exists for, and Loyverse deletes graduates
                    # rather than marking them.
                    fields = sp.apply_status(StudentProfile.Status.GRADUATED)
                    sp.save(update_fields=fields)
                    graduated += 1
                elif promote and nxt != sp.grade:
                    sp.grade = nxt
                    sp.save(update_fields=['grade'])
                    promoted += 1
            thresholds = 0
            if reset_threshold is not None:
                # Pupils' wallets: a staff member's own threshold is theirs.
                thresholds = CafeteriaBalance.objects.filter(
                    student__tipo=StudentProfile.Tipo.ALUMNO).update(low_balance_threshold=reset_threshold)
            previous = settings_obj.school_year
            settings_obj.school_year = new_cycle
            settings_obj.last_rollover_at = timezone.now()
            settings_obj.save()
            record('update', settings_obj,
                   {'school_year': {'from': previous, 'to': new_cycle}, 'promoted': promoted, 'graduated': graduated,
                    'thresholds_reset': thresholds, 'promote_grades': promote, 'grades_from_loyverse': synced},
                   actor=request.user, context='school-year.rollover')
        return Response({'promoted': promoted, 'graduated': graduated, 'thresholds_reset': thresholds,
                         'school_year': new_cycle, 'promote_grades': promote})
