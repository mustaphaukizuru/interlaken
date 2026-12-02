"""
portal/analytics.py — Aggregated staff analytics endpoint (IK-ADMIN item 6).

One GET for the /staff dashboard: staff/admin-gated, cached 60 seconds,
aggregated entirely at the DB (no per-row loops → no N+1). Every section is
empty-safe: with zero data the shapes are intact (zero-filled funnels, a full
30-day series of zeros) so the dashboard always renders meaningfully.

Read-only analytics are deliberately exempt from audit logging — the audit
trail records mutations, not reads.
"""
from datetime import timedelta
from decimal import Decimal

from django.core.cache import cache
from django.db.models import Count, Q, Sum
from django.db.models.functions import TruncDate
from django.utils import timezone
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.models import User
from apps.core.permissions import IsAdmin

CACHE_KEY_PREFIX = 'staff-analytics-v6'  # v6: income = the «Ingresos» report (A14, 2026-12-02)
CACHE_TTL_SECONDS = 60
# Whitelisted trend windows for ?days= (default 30).
ALLOWED_RANGE_DAYS = (7, 30, 90)


def _zero_filled(choices, counted):
    """Every status key present, missing ones at 0 (empty-safe funnels)."""
    return {value: counted.get(value, 0) for value, _label in choices}


def build_payload(days=30):
    from apps.admissions.models import PreRegistration, Registration, RegistrationDocument
    from apps.cafeteria.models import CafeteriaTransaction
    from apps.legal.models import ArcoRequest
    from apps.portal.models import Announcement

    now = timezone.now()
    today = timezone.localdate()
    month_start = today.replace(day=1)
    prev_month_start = (month_start - timedelta(days=1)).replace(day=1)
    since = now - timedelta(days=days)

    # ── Admissions funnel + referral breakdown (3 queries) ──
    pre_counts = dict(
        PreRegistration.objects.values_list('status').annotate(n=Count('id')))
    reg_counts = dict(
        Registration.objects.values_list('status').annotate(n=Count('id')))
    referrals = [
        {'source': row['referral_source'], 'count': row['n']}
        for row in PreRegistration.objects.exclude(referral_source='')
        .values('referral_source').annotate(n=Count('id')).order_by('-n')[:8]
    ]
    prereg_by_day = dict(
        PreRegistration.objects.filter(created_at__gte=since)
        .annotate(day=TruncDate('created_at')).values_list('day')
        .annotate(n=Count('id')))
    admissions_series = [
        {'date': (today - timedelta(days=offset)).isoformat(),
         'count': prereg_by_day.get(today - timedelta(days=offset), 0)}
        for offset in range(days - 1, -1, -1)
    ]

    # ── Income: this month vs last (full + to-date) and the daily series ──
    # A14: the SAME definitions as the «Ingresos» report (apps.cafeteria.ingresos):
    # portal card top-ups (refunded and simulated ones out), front-desk top-ups
    # (cash, card, link, transfer; voided ones out) and POS cash top-ups (reversed
    # ones out). Each recarga counts once by the channel that took the money, so
    # a portal or desk top-up mirrored into Loyverse is never counted twice. One
    # report over the widest window needed (~5 queries), split in memory.
    from apps.cafeteria.ingresos import report as income_report

    series_start = today - timedelta(days=days - 1)
    income_rows = income_report(min(prev_month_start, series_start), today)['rows']

    def income_between(start, end):
        """Sum of the report rows with ``start <= day < end``."""
        picked = [r for r in income_rows if start <= r['day'] < end]
        return {'total': float(sum((r['total'] for r in picked), Decimal('0'))),
                'count': sum(r['count'] for r in picked)}

    payments_this = income_between(month_start, today + timedelta(days=1))
    payments_prev = income_between(prev_month_start, month_start)
    # Prev-month-to-date: the same number of days into last month as we are into
    # this one, so the month-over-month delta compares like for like. Without
    # it, MTD-vs-full-prior-month shows a false ~90% "decline" on the 3rd, etc.
    # Clamp the end at this month's start so a long month (day 31) never spills
    # a shorter prior month (Feb) into the current one.
    days_into_month = (today - month_start).days + 1
    prev_to_date_end = min(prev_month_start + timedelta(days=days_into_month),
                           month_start)
    payments_prev_to_date = income_between(prev_month_start, prev_to_date_end)
    payments_series = [
        {'date': r['day'].isoformat(), 'total': float(r['total'])}
        for r in income_rows if r['day'] >= series_start
    ]

    # ── Cafeteria: top-ups vs consumption, 30-day daily series (1 query) ──
    tx_rows = (
        CafeteriaTransaction.objects
        .filter(date__gte=since, transaction_type__in=[
            CafeteriaTransaction.TxType.TOPUP,
            CafeteriaTransaction.TxType.PURCHASE,
        ])
        .annotate(day=TruncDate('date'))
        .values('day', 'transaction_type')
        .annotate(total=Sum('amount'))
    )
    by_day = {}
    for row in tx_rows:
        bucket = by_day.setdefault(row['day'], {'topups': Decimal('0'),
                                                'purchases': Decimal('0')})
        key = ('topups' if row['transaction_type']
               == CafeteriaTransaction.TxType.TOPUP else 'purchases')
        bucket[key] += row['total'] or 0
    series = []
    for offset in range(days - 1, -1, -1):
        day = today - timedelta(days=offset)
        bucket = by_day.get(day, {})
        series.append({
            'date': day.isoformat(),
            'topups': float(bucket.get('topups', 0)),
            'purchases': float(bucket.get('purchases', 0)),
        })

    # ── Document review queue (1 query) ──
    docs_in_review = RegistrationDocument.objects.filter(is_verified=False).count()

    # ── Circulars: distinct eligible readers / eligible audience ──
    # Staff cafetería logins (role student, tipo personal: 2026-11-18) count
    # as «Personal», never as students (apps.accounts.people).
    from apps.accounts.people import personal_user_ids
    family_roles = (User.Role.PARENT, User.Role.STUDENT)
    with_wallet = Q(pk__in=personal_user_ids())
    n = User.objects.filter(is_active=True).aggregate(   # one query, as before
        parents=Count('id', filter=Q(role=User.Role.PARENT)),
        students=Count('id', filter=Q(role=User.Role.STUDENT)),
        staff=Count('id', filter=Q(role=User.Role.STAFF)),
        staff_logins=Count('id', filter=Q(role=User.Role.STUDENT) & with_wallet),
        family_staff=Count('id', filter=Q(role__in=family_roles) & with_wallet),
    )
    eligible_by_audience = {
        Announcement.Audience.ALL: n['parents'] + n['students'] + n['staff'],
        Announcement.Audience.PARENTS: n['parents'],
        Announcement.Audience.STUDENTS: n['students'] - n['staff_logins'],
        Announcement.Audience.STAFF: n['staff'] + n['family_staff'],
    }
    active_anns = list(Announcement.objects.filter(is_active=True)
                       .annotate(readers=Count('reads__user', distinct=True)))
    rates = []
    for ann in active_anns:
        eligible = eligible_by_audience.get(ann.audience, 0)
        if eligible:
            rates.append(min(ann.readers / eligible, 1.0))
    read_rate = round(sum(rates) / len(rates), 3) if rates else None
    active_circulars = len(active_anns)

    # ── ARCO (1 query) ──
    arco_row = ArcoRequest.objects.filter(status__in=[
        ArcoRequest.Status.RECEIVED, ArcoRequest.Status.IN_REVIEW,
    ]).aggregate(n=Count('id'),
                 overdue=Count('id', filter=Q(statutory_deadline__lt=today)))

    # ── Funnel (P4-10): one cohort, nested steps ──
    # The pre-registros created in the window, followed through. A lead counts
    # at a step when it reached that step OR a later one (a family may skip the
    # visit), so every step is a subset of the previous one and no rate passes
    # 100% (QA 2026-11-24: «Inscripciones enviadas 2 · 200%» then «Inscritos 4
    # · 200%», each step counted another population, and «Inscritos» added
    # Registration COMPLETE to PreRegistration ENROLLED). One query.
    from django.db.models import Exists, OuterRef

    from apps.accounts.models import StudentProfile
    from apps.bookings.models import Booking
    from apps.cafeteria.models import CafeteriaBalance
    from apps.cafeteria.services import low_balance_queryset

    lead = OuterRef('pk')
    cohort = PreRegistration.objects.filter(created_at__gte=since).annotate(
        _booked=Exists(Booking.objects.filter(pre_registration=lead)
                       .exclude(status=Booking.Status.CANCELLED)),
        _attended=Exists(Booking.objects.filter(pre_registration=lead,
                                                status=Booking.Status.ATTENDED)),
        _submitted=Exists(Registration.objects.filter(pre_registration=lead)
                          .exclude(status=Registration.Status.DRAFT)),
    )
    enrolled = (Q(status=PreRegistration.Status.ENROLLED)
                | Q(stage=PreRegistration.Stage.INSCRITO))
    # The school's order (2026-12): visit → becas → ficha → exam → inscripción,
    # so an accepted exam counts after a sent ficha (subset kept).
    accepted = (Q(exam_result=PreRegistration.ExamResult.ACEPTADO) & Q(_submitted=True)) | enrolled
    submitted = Q(_submitted=True) | enrolled
    attended = Q(_attended=True) | submitted
    visited = Q(_booked=True) | attended
    contacted = (~Q(status=PreRegistration.Status.PENDING)
                 | ~Q(stage=PreRegistration.Stage.INFORMES) | visited)
    steps = cohort.aggregate(
        pre=Count('id'), contacted=Count('id', filter=contacted),
        visited=Count('id', filter=visited), attended=Count('id', filter=attended),
        submitted=Count('id', filter=submitted), accepted=Count('id', filter=accepted),
        enrolled=Count('id', filter=enrolled),
    )
    funnel = [
        {'step': 'pre_registro', 'label': 'Pre-registros', 'count': steps['pre']},
        {'step': 'contactado', 'label': 'Contactados', 'count': steps['contacted']},
        {'step': 'visita', 'label': 'Visitas agendadas', 'count': steps['visited']},
        {'step': 'asistio', 'label': 'Asistieron', 'count': steps['attended']},
        {'step': 'inscripcion', 'label': 'Fichas de inscripción enviadas', 'count': steps['submitted']},
        {'step': 'examen', 'label': 'Exámenes aceptados', 'count': steps['accepted']},
        {'step': 'inscrito', 'label': 'Inscritos', 'count': steps['enrolled']},
    ]
    # ── Cafetería adoption: active students with a wallet, used in period, online top-ups ──
    # Pupils only: a staff wallet (tipo personal) is not a student adopting it.
    pupil = StudentProfile.Tipo.ALUMNO
    active_students = StudentProfile.objects.filter(status=StudentProfile.Status.ACTIVE, tipo=pupil).count()
    with_wallet = CafeteriaBalance.objects.filter(student__status=StudentProfile.Status.ACTIVE,
                                                  student__tipo=pupil).count()
    used = (CafeteriaTransaction.objects.filter(date__gte=since, transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                                                student__tipo=pupil)
            .values('student').distinct().count())
    topped_up = (CafeteriaTransaction.objects.filter(date__gte=since, transaction_type=CafeteriaTransaction.TxType.TOPUP,
                                                     student__tipo=pupil)
                 .values('student').distinct().count())
    # The dashboard's rule (at/below the threshold AND a movement lately):
    # a $0 wallet of a child who never buys is not «saldo bajo».
    low = low_balance_queryset().filter(student__tipo=pupil).count()
    adoption = {
        'active_students': active_students,
        'with_wallet': with_wallet,
        'used_in_period': used,
        'topped_up_in_period': topped_up,
        'low_balance': low,
        'wallet_rate': round(with_wallet / active_students, 3) if active_students else None,
        'usage_rate': round(used / with_wallet, 3) if with_wallet else None,
    }

    return {
        'funnel': funnel,
        'admissions': {
            'pre_funnel': _zero_filled(PreRegistration.Status.choices, pre_counts),
            'reg_funnel': _zero_filled(Registration.Status.choices, reg_counts),
            'referrals': referrals,
            'series': admissions_series,
        },
        'payments': {
            'this_month': payments_this,
            'last_month': payments_prev,
            'last_month_to_date': payments_prev_to_date,
            'series': payments_series,
        },
        'cafeteria': {'series': series, 'adoption': adoption},
        'documents': {'in_review': docs_in_review},
        'circulars': {'active': active_circulars, 'read_rate': read_rate},
        'arco': {'open': arco_row['n'] or 0, 'overdue': arco_row['overdue'] or 0},
        'range_days': days,
        'generated_at': now.isoformat(),
    }


class StaffAnalyticsView(APIView):
    """GET /api/v1/portal/analytics/?days=7|30|90 — aggregated dashboard payload.

    «Panel de Dirección»: whole-school numbers (admissions, ARCO, money), so
    admin-only (QA 2026-11-24: any staff account, a teacher included, read it).
    """
    permission_classes = [IsAdmin]

    def get(self, request):
        try:
            days = int(request.query_params.get('days', 30))
        except (TypeError, ValueError):
            days = 30
        if days not in ALLOWED_RANGE_DAYS:
            days = 30

        cache_key = f'{CACHE_KEY_PREFIX}:{days}'
        payload = cache.get(cache_key)
        if payload is None:
            payload = build_payload(days)
            cache.set(cache_key, payload, CACHE_TTL_SECONDS)
        return Response(payload)
