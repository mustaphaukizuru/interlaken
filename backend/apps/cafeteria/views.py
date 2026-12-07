"""
Cafeteria views: balance, transactions, top-up requests, admin sync operations.
"""
import hashlib
import hmac
import logging
import re
from datetime import timedelta
from decimal import Decimal

from django.conf import settings
from django.core.cache import cache
from django.db import IntegrityError, models
from django.db.models.functions import TruncDate
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.decorators import method_decorator
from django.views.decorators.csrf import csrf_exempt
from rest_framework import generics, permissions
from rest_framework.exceptions import ValidationError
from rest_framework.parsers import JSONParser
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.avatar import avatar_url
from apps.accounts.family import can_access_student, family_students
from apps.accounts.models import StudentProfile, User
from apps.core.audit import record
from apps.core.exceptions import error_body
from apps.core.flags import truthy
from apps.core.listing import apply_date_range, day_end_exclusive, day_start
from apps.core.ordering import apply_ordering
from apps.core.permissions import IsAdmin, IsParentOrAdminOrAccountHolder
from apps.core.ratelimit import ratelimit
from apps.core.throttling import SharedScopedRateThrottle

from .models import BalanceAdjustment, CafeteriaBalance, CafeteriaTransaction, TopUpRequest
from .schedule import format_amount
from .serializers import (
    NO_CONSUMPTION,
    AdjustmentInputSerializer,
    AdminCafeteriaBalanceSerializer,
    BalanceAdjustmentSerializer,
    CafeteriaBalanceSerializer,
    CafeteriaTransactionSerializer,
    LowBalanceThresholdSerializer,
    LoyverseCustomerSerializer,
    LoyverseProfileSerializer,
    RefundInputSerializer,
    SpendLimitsSerializer,
    TopUpRequestSerializer,
    build_consumption_map,
    build_pending_topups_map,
    build_spend_map,
    topup_group_max_amount,
)
from .services import (
    LoyverseError,
    add_points_to_customer,
    adjust_balance,
    get_all_customers,
    get_balance_from_customer,
    get_customer_by_id,
    loyverse_error_es,
    mirror_pos_topups,
    pending_covers_low_balance,
    record_receipts,
    refund_transaction,
    sync_all_balances,
    sync_health,
    sync_purchases,
    sync_student_balance,
)

logger = logging.getLogger(__name__)


def _alert_checkout_down(error, payment) -> None:
    """Card payments cannot open Banorte's window: the admins hear about it on
    the first family that tries, not days later (2026-12-04). Never raises."""
    try:
        from apps.payments.gateways import LiveCheckoutNotConfigured
        from apps.payments.ops_alerts import alert_checkout_unavailable

        problem = str(error) if isinstance(error, LiveCheckoutNotConfigured) \
            else f'{type(error).__name__}: {str(error)[:150]}'
        alert_checkout_unavailable(problem, payment_id=payment.id)
    except Exception:  # an alert must never fail the family's request
        logger.exception('checkout-down alert failed payment=%s', payment.id)


def _can_manage_student_cafeteria(user, student: StudentProfile) -> bool:
    """True if ``user`` may top up / manage cafeteria for ``student``.

    Admins always. A family login (parent, or the school-email student login)
    for any of its family's students: linked children, its own profile and the
    siblings of its ``Family`` (``accounts.family.family_students``).
    """
    if user.role == User.Role.ADMIN:
        return True
    if getattr(student, 'user_id', None) == user.pk:
        return True       # the caller's own cafetería account («Mi cafetería»)
    if user.role in (User.Role.PARENT, User.Role.STUDENT):
        return can_access_student(user, student)
    return False


def _mine(request) -> bool:
    """``?mine=1``: «Mi cafetería» (2026-11-18). The caller's OWN cafetería
    account only, whatever its role, so a console user (an admin, or staff
    with console areas) who also eats at the cafetería sees their own wallet
    instead of the admin-wide view. It narrows, never widens: it can only
    ever return the profile whose login is the caller."""
    return truthy(request.query_params.get('mine', ''))


def _own_accounts(user):
    """The cafetería account whose login is ``user`` (at most one)."""
    if user is None or not getattr(user, 'pk', None):
        return StudentProfile.objects.none()
    return StudentProfile.objects.filter(user_id=user.pk)


def _student_param(request):
    """``?student=`` as an int, ``None`` when absent. A non-numeric value is a
    client error (400), not an ORM ValueError surfacing as a 500."""
    raw = str(request.query_params.get('student') or '').strip()
    if not raw:
        return None
    if not raw.isdigit():
        raise ValidationError({'student': ['Debe ser el número de un alumno.']})
    return int(raw)


# Bound for the admin-facing preview that would otherwise grow with enrollment.
ADMIN_PREVIEW_LIMIT = 200


class MyBalanceView(APIView):
    """
    GET /api/v1/cafeteria/balance/
    Returns balance(s) for the authenticated user's children (parent, or a
    school-email student login with siblings in its ``Family``), or the
    student's own balance (a student login with no siblings: one object).
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        user = request.user

        if _mine(request):
            return self._balances(list(_own_accounts(user)), include_spend=True)

        if user.role == User.Role.STUDENT:
            family = list(family_students(user))
            if len(family) <= 1:
                # A login with one child keeps its single-object answer.
                try:
                    profile = user.student_profile
                except StudentProfile.DoesNotExist:
                    return Response(error_body('Perfil de alumno no encontrado.'), status=404)
                balance, _ = CafeteriaBalance.objects.get_or_create(student=profile)
                return Response(CafeteriaBalanceSerializer(
                    balance, context={'include_spend': True,
                                      'pending_topups': build_pending_topups_map([profile])}).data)

        if user.role == User.Role.ADMIN:
            # Admin wide view: skip the per-student spend aggregates so a
            # full-roster list stays cheap (matches AdminBalancesView).
            # Bounded: this endpoint answers "my balance", and an admin has no
            # children. Returning the whole roster made the response grow with
            # enrollment; the paginated /cafeteria/admin/balances/ is the real
            # admin view.
            students = list(StudentProfile.objects.all().order_by('student_id')[:ADMIN_PREVIEW_LIMIT])
            include_spend = False
        else:
            # Everyone else - parents, staff, and any role added later - sees
            # only the children they are a guardian of. Staff used to fall into
            # the wide branch through a bare else, which handed every teacher
            # the whole school's wallets from an endpoint called "my balance";
            # the staff dashboard reads aggregates, never per-child balances,
            # and admins have the paginated /cafeteria/admin/balances/.
            students = list(family_students(user))
            include_spend = True
        return self._balances(students, include_spend=include_spend)

    @staticmethod
    def _balances(students, *, include_spend):
        # Constant query count regardless of family size: create any missing
        # wallet rows in one INSERT … ON CONFLICT, then fetch them in one query.
        CafeteriaBalance.objects.bulk_create(
            [CafeteriaBalance(student=s) for s in students], ignore_conflicts=True)
        balances = (CafeteriaBalance.objects.filter(student__in=students)
                    .select_related('student__user', 'student__loyverse_profile')
                    .order_by('student_id'))
        context = {'include_spend': include_spend}
        if include_spend:
            context['spend_map'] = build_spend_map(students)
            context['pending_topups'] = build_pending_topups_map(students)
        return Response(CafeteriaBalanceSerializer(
            balances, many=True, context=context).data)


# Columns the movimientos tables can sort by (public key → ORM field).
TRANSACTION_ORDERING = {
    'date': 'date',
    'amount': 'amount',
    'type': 'transaction_type',
    'balance': 'balance_after',
}


class MyTransactionsView(generics.ListAPIView):
    """GET /api/v1/cafeteria/transactions/?student=&type=&from=&to=

    Paginated (global PageNumberPagination) and scoped by role: students see their
    own history, parents see their children's, admins see all. Optional filters:
    ``type`` (purchase|topup|refund), ``from``/``to`` (ISO date, inclusive).
    """
    serializer_class = CafeteriaTransactionSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_queryset(self):
        user = self.request.user
        params = self.request.query_params
        student_id = _student_param(self.request)

        if _mine(self.request):
            my_students = _own_accounts(user)
            if student_id:
                my_students = my_students.filter(id=student_id)
            qs = CafeteriaTransaction.objects.filter(student__in=my_students)
        elif user.role in (User.Role.PARENT, User.Role.STUDENT):
            my_students = family_students(user)
            if student_id:
                my_students = my_students.filter(id=student_id)
            qs = CafeteriaTransaction.objects.filter(student__in=my_students)
        elif user.role == User.Role.ADMIN:
            qs = CafeteriaTransaction.objects.all()
            if student_id:
                qs = qs.filter(student_id=student_id)
        else:
            return CafeteriaTransaction.objects.none()

        tx_type = params.get('type')
        if tx_type in CafeteriaTransaction.TxType.values:
            qs = qs.filter(transaction_type=tx_type)

        # Aware bounds (invalid dates ignored) so the (student, -date) index is usable.
        qs = apply_date_range(qs, 'date', params.get('from'), params.get('to'))

        # The signed amount of a refund or adjustment (credit or debit), from its audit row.
        from .services import with_signed_amounts
        qs = with_signed_amounts(qs)

        return apply_ordering(qs, self.request, TRANSACTION_ORDERING, '-date')


class MySpendingTrendView(APIView):
    """GET /api/v1/cafeteria/spending-trend/?days=30

    Daily cafeteria spending (purchases) for the caller's students over the last
    N days (clamped 7-90), zero-filled so the series is continuous. Powers the
    parent dashboard sparkline; scoped by role like the other 'my' endpoints.
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        user = request.user
        try:
            days = int(request.query_params.get('days', 30))
        except (TypeError, ValueError):
            days = 30
        days = max(7, min(days, 90))

        if _mine(request):
            students = _own_accounts(user)
        elif user.role in (User.Role.PARENT, User.Role.STUDENT):
            students = family_students(user)
        elif user.role == User.Role.ADMIN:
            students = StudentProfile.objects.all()
        else:
            students = StudentProfile.objects.none()

        # Optional per-child scoping (multi-kid families) — `students` is already
        # family-scoped, so an id outside the family yields an empty queryset
        # (no cross-family leakage).
        student_id = _student_param(request)
        if student_id:
            students = students.filter(id=student_id)

        today = timezone.localdate()
        start = today - timedelta(days=days - 1)

        rows = (
            CafeteriaTransaction.objects
            .filter(student__in=students,
                    transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                    date__gte=day_start(start))
            .annotate(day=TruncDate('date'))
            .values('day')
            .annotate(total=models.Sum('amount'))
        )
        by_day = {r['day']: float(r['total'] or 0) for r in rows}

        series, total = [], 0.0
        for i in range(days):
            d = start + timedelta(days=i)
            amt = round(by_day.get(d, 0.0), 2)
            total += amt
            series.append({'date': d.isoformat(), 'amount': amt})

        return Response({
            'days': days,
            'total': round(total, 2),
            'average': round(total / days, 2) if days else 0.0,
            'series': series,
        })


class UpdateLowBalanceThresholdView(APIView):
    """PATCH /api/v1/cafeteria/balance/<student_pk>/threshold/  ``{threshold}``

    Lets a family set the saldo-bajo warning level for their own child (default
    $50). Scoped: a parent/student may only change their own children's
    threshold; admins may change any.
    """
    permission_classes = [permissions.IsAuthenticated]

    def patch(self, request, student_pk):
        user = request.user
        student = get_object_or_404(StudentProfile, pk=student_pk)

        # Families for their children; anyone for their own cafetería account.
        if user.role in (User.Role.PARENT, User.Role.STUDENT) or student.user_id == user.pk:
            if not _can_manage_student_cafeteria(user, student):
                return Response(error_body('No autorizado para este alumno.'), status=403)
        elif user.role != User.Role.ADMIN:
            return Response(error_body('No autorizado.'), status=403)

        serializer = LowBalanceThresholdSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        balance, _ = CafeteriaBalance.objects.get_or_create(student=student)
        balance.low_balance_threshold = serializer.validated_data['threshold']
        balance.save(update_fields=['low_balance_threshold'])
        return Response(CafeteriaBalanceSerializer(
            balance, context={'include_spend': True}).data)


class UpdateSpendLimitsView(APIView):
    """PATCH /api/v1/cafeteria/balance/<student_pk>/budget/

    Body: ``{daily_spend_limit?, weekly_spend_limit?}`` (0 disables a cap). Lets a
    family cap how much a child spends per day / per week; guardians get one
    overspend alert per day when a purchase crosses the cap. Same scoping as the
    threshold endpoint: a parent/student may only manage their own children.
    """
    permission_classes = [permissions.IsAuthenticated]

    def patch(self, request, student_pk):
        user = request.user
        student = get_object_or_404(StudentProfile, pk=student_pk)

        # Families for their children; anyone for their own cafetería account.
        if user.role in (User.Role.PARENT, User.Role.STUDENT) or student.user_id == user.pk:
            if not _can_manage_student_cafeteria(user, student):
                return Response(error_body('No autorizado para este alumno.'), status=403)
        elif user.role != User.Role.ADMIN:
            return Response(error_body('No autorizado.'), status=403)

        # The wallet's current caps decide «daily ≤ weekly» for a field not sent.
        serializer = SpendLimitsSerializer(data=request.data, context={
            'balance': CafeteriaBalance.objects.filter(student=student).first()})
        serializer.is_valid(raise_exception=True)
        balance, _ = CafeteriaBalance.objects.get_or_create(student=student)
        updated = []
        for field in ('daily_spend_limit', 'weekly_spend_limit'):
            if field in serializer.validated_data:
                setattr(balance, field, serializer.validated_data[field])
                updated.append(field)
        # Re-arm the alert so a freshly raised budget can alert again today.
        balance.last_budget_alert_at = None
        updated.append('last_budget_alert_at')
        balance.save(update_fields=updated)
        return Response(CafeteriaBalanceSerializer(
            balance, context={'include_spend': True}).data)


class MySpendingCategoriesView(APIView):
    """GET /api/v1/cafeteria/spending-categories/?days=30&student=

    Spend grouped by coarse category (Bebidas / Comida / Snacks / Otros) over the
    last N days (clamped 7-90), for the caller's children. Powers the parent
    "¿en qué gasta?" donut. Categories come from the per-line ``category`` stamped
    at receipt time (see ``categorize_item``). Scoped by role like the other
    'my' endpoints; an out-of-family ``student`` id yields an empty result.
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        user = request.user
        try:
            days = int(request.query_params.get('days', 30))
        except (TypeError, ValueError):
            days = 30
        days = max(7, min(days, 90))

        if _mine(request):
            students = _own_accounts(user)
        elif user.role in (User.Role.PARENT, User.Role.STUDENT):
            students = family_students(user)
        elif user.role == User.Role.ADMIN:
            students = StudentProfile.objects.all()
        else:
            students = StudentProfile.objects.none()

        student_id = _student_param(request)
        if student_id:
            students = students.filter(id=student_id)

        start = timezone.localdate() - timedelta(days=days - 1)
        txns = (CafeteriaTransaction.objects
                .filter(student__in=students,
                        transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                        date__gte=day_start(start))
                .values_list('items', 'amount'))

        # Aggregate line totals by category. Fall back to the receipt total under
        # "Otros" when a receipt has no itemised lines (older rows / manual entries).
        from decimal import Decimal, InvalidOperation
        totals: dict[str, Decimal] = {}
        counts: dict[str, int] = {}
        for items, amount in txns:
            amount = amount or Decimal('0')
            if not items:
                totals['Otros'] = totals.get('Otros', Decimal('0')) + amount
                counts['Otros'] = counts.get('Otros', 0) + 1
                continue
            line_sum = Decimal('0')
            for li in items:
                cat = (li.get('category') or 'Otros') if isinstance(li, dict) else 'Otros'
                raw = li.get('total') if isinstance(li, dict) else None
                try:
                    line_total = Decimal(str(raw)) if raw not in (None, '') else Decimal('0')
                except (TypeError, ValueError, InvalidOperation):
                    line_total = Decimal('0')
                totals[cat] = totals.get(cat, Decimal('0')) + line_total
                counts[cat] = counts.get(cat, 0) + 1
                line_sum += line_total
            # Reconcile with the amount-based spend shown elsewhere (today_spend,
            # trend, CSV): attribute any shortfall from null/missing line totals
            # (combos, modifiers) to "Otros" so the grand total isn't under-stated.
            shortfall = amount - line_sum
            if shortfall > 0:
                totals['Otros'] = totals.get('Otros', Decimal('0')) + shortfall

        grand = sum(totals.values(), Decimal('0'))
        categories = [
            {
                'category': cat,
                'total': round(float(total), 2),
                'count': counts.get(cat, 0),
                'pct': round(float(total) / float(grand) * 100, 1) if grand else 0.0,
            }
            for cat, total in sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
            if total > 0
        ]
        return Response({
            'days': days,
            'total': round(float(grand), 2),
            'categories': categories,
        })


def _family_students_qs(user, *, mine=False):
    """StudentProfiles the caller may see: the family's students (parent or
    school-email student login), all (admin), or only the caller's own
    account with ``mine`` («Mi cafetería»). Same scoping as the other 'my'
    cafetería endpoints."""
    if mine:
        return _own_accounts(user)
    if user.role in (User.Role.PARENT, User.Role.STUDENT):
        return family_students(user)
    if user.role == User.Role.ADMIN:
        return StudentProfile.objects.all()
    return StudentProfile.objects.none()


class StudentPhotoView(APIView):
    """POST/DELETE /api/v1/cafeteria/cards/<student_pk>/photo/: a parent sets or
    removes their child's credential photo (multipart ``file``; square-cropped
    to 256 px WebP like any profile photo). Only while Ajustes «Las familias
    pueden subir la foto de la credencial» is on, only for the caller's own
    children (students, not staff accounts). Audited."""
    permission_classes = [permissions.IsAuthenticated]

    def _target(self, request, student_pk):
        from apps.content.models import SiteSettings
        if request.user.role != User.Role.PARENT or not SiteSettings.load().families_upload_photos:
            return None, Response(error_body('El colegio no tiene activada esta opción.'), status=403)
        student = family_students(request.user).filter(
            pk=student_pk, tipo=StudentProfile.Tipo.ALUMNO).select_related('user').first()
        if student is None:
            return None, Response(error_body('Alumno no encontrado.'), status=404)
        return student, None

    def post(self, request, student_pk):
        from apps.accounts.avatar import store_avatar
        student, refusal = self._target(request, student_pk)
        if refusal is not None:
            return refusal
        error = store_avatar(student.user, request.FILES.get('file'))
        if error is not None:
            return error
        record('update', student.user, {'avatar_file': ['', 'subida por la familia']}, actor=request.user,
               context='Credencial: foto subida por la familia')
        return Response({'photo': avatar_url(student.user)})

    def delete(self, request, student_pk):
        from apps.accounts.avatar import remove_avatar
        student, refusal = self._target(request, student_pk)
        if refusal is not None:
            return refusal
        remove_avatar(student.user)
        record('update', student.user, {'avatar_file': ['foto', '']}, actor=request.user,
               context='Credencial: foto quitada por la familia')
        return Response({'photo': avatar_url(student.user)})


class MyCardsView(APIView):
    """GET /api/v1/cafeteria/cards/ — digital cafetería card(s) for the caller's
    children: identity + the Loyverse code the POS scans (for the on-screen
    QR/barcode) + live balance + ``pending_topups`` (paid card top-ups not
    loaded into the POS yet, see ``build_pending_topups_map``) + ``consumption`` (``{total, since}``: the
    "Consumo registrado" from our ledger, see ``build_consumption_map``) + the
    Loyverse profile stats (visits, first/last visit; its ``total_spent`` is
    cash/card only, so the family page no longer shows it).

    ``is_low_balance`` stays the raw ``balance <= threshold``;
    ``low_balance_alert`` is the «Saldo bajo» the family should see: off while
    the paid top-ups on their way reach the alert level (same rule as the
    cafetería page, the dashboard and the alert e-mail), so the threshold
    never travels. ``student.tipo``/``puesto``/``puesto_label`` let a staff
    member's card read as their puesto, never «Alumno»."""
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        students = _family_students_qs(request.user, mine=_mine(request))
        # Staff credencial view (BACKLOG P1-A9): the console asks for one
        # student (admins, and staff with the Alumnos or Cafetería area).
        from apps.core.areas import has_area

        student_id = _student_param(request)
        if student_id and has_area(request.user, 'alumnos', 'cafeteria'):
            students = StudentProfile.objects.filter(pk=student_id)
        students = students.select_related('user', 'loyverse_profile')
        # One INSERT for whatever is missing, then one fetch: the previous
        # get_or_create ran per child (a write on a read path).
        CafeteriaBalance.objects.bulk_create(
            [CafeteriaBalance(student=s) for s in students], ignore_conflicts=True)
        balances = {b.student_id: b for b in CafeteriaBalance.objects.filter(student__in=students)}
        consumption = build_consumption_map(students)
        # Paid card top-ups still to load into the POS, so the card can show
        # where the balance is heading (one or two queries for any family).
        pending = build_pending_topups_map(students)
        # «Subir foto» (Ajustes switch, off by default): a parent, for their own
        # children only (never a sibling's login, staff or a console lookup).
        photo_ids = set()
        if request.user.role == User.Role.PARENT and not student_id:
            from apps.content.models import SiteSettings
            # One plain read (never get_or_create): the same single query on every
            # request, whatever the number of children (test_consumption budget).
            if SiteSettings.objects.filter(pk=1).values_list('families_upload_photos', flat=True).first():
                photo_ids = set(family_students(request.user).filter(
                    tipo=StudentProfile.Tipo.ALUMNO).values_list('pk', flat=True))
        cards = []
        for s in students:
            balance = balances.get(s.pk) or CafeteriaBalance(student=s)
            loyverse = getattr(s, 'loyverse_profile', None)
            code = ((loyverse.customer_code if loyverse else '')
                    or s.student_id or '')
            on_the_way = sum((Decimal(t['amount']) for t in pending.get(s.pk, [])), Decimal('0'))
            cards.append({
                'student': {
                    'id': s.id,
                    'name': s.user.full_name,
                    'grade': s.grade,
                    'group': s.group,
                    'student_id': s.student_id,
                    # A staff member's own cafetería account (2026-11-18).
                    'tipo': s.tipo,
                    'puesto': s.puesto,
                    'puesto_label': s.get_puesto_display(),
                    # The credential's photo: the account's uploaded photo,
                    # else the Google picture of its school Gmail, else ''
                    # (an empty frame on the card).
                    'photo': avatar_url(s.user),
                },
                'can_upload_photo': s.pk in photo_ids,
                'code': code,                       # QR/barcode payload
                'linked': bool(s.loyverse_id),
                'balance': str(balance.balance),
                'is_low_balance': balance.is_low_balance,
                'low_balance_alert': balance.is_low_balance
                and not pending_covers_low_balance(balance, on_the_way),
                'pending_topups': pending.get(s.pk, []),
                'points': str(loyverse.total_points) if loyverse else None,
                'consumption': consumption.get(s.pk, NO_CONSUMPTION),
                'loyverse': LoyverseProfileSerializer(loyverse).data if loyverse else None,
            })
        return Response(cards)


class MyLoyverseHistoryView(APIView):
    """GET /api/v1/cafeteria/loyverse-history/?student=&limit= — READ-ONLY recent
    purchases pulled live from Loyverse for display only. It does NOT touch the
    local wallet ledger (the ledger records purchases from go-live forward; this
    surfaces earlier history for the family). Cached ~2 min to spare the API and
    fail-soft (returns an empty list if Loyverse is unreachable)."""
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        students = _family_students_qs(request.user, mine=_mine(request))
        student_id = _student_param(request)
        if student_id:
            students = students.filter(id=student_id)
        student = students.select_related('user').first()
        if student is None:
            return Response({'linked': False, 'receipts': []})
        if not student.loyverse_id:
            return Response({'linked': False, 'receipts': []})

        try:
            limit = min(max(int(request.query_params.get('limit', 20)), 1), 50)
        except (TypeError, ValueError):
            limit = 20

        cache_key = f'loyverse-history:{student.loyverse_id}:{limit}'
        cached = cache.get(cache_key)
        if cached is not None:
            return Response(cached)

        from .services import _parse_receipt, get_recent_transactions
        try:
            raw = get_recent_transactions(student.loyverse_id, limit=limit)
        except Exception:  # noqa: BLE001 — fail-soft, never 500 the portal
            logger.warning('Loyverse read-only history fetch failed', exc_info=True)
            return Response({'linked': True, 'receipts': [], 'code': 'loyverse_unreachable'})

        receipts = []
        for r in raw or []:
            # Defensive: the /receipts customer_id filter is unofficial, so drop
            # any receipt that isn't this student's.
            cid = r.get('customer_id')
            if cid and cid != student.loyverse_id:
                continue
            amount, items, summary, is_refund, date = _parse_receipt(r)
            # ``amount`` is the wallet (points) portion — for a pure cash/card
            # sale it is 0, so fall back to the money total for display.
            if not amount:
                from .services import _to_decimal
                amount = _to_decimal(r.get('total_money')).copy_abs()
            receipts.append({
                'receipt_number': r.get('receipt_number'),
                'date': date.isoformat() if date else None,
                'type': 'refund' if is_refund else 'purchase',
                'amount': f'{amount:.2f}',
                'description': summary,
                'items': items,
            })
        result = {'linked': True, 'receipts': receipts}
        cache.set(cache_key, result, 120)  # 600→120 (P7b audit): fresher for parents, still spares the Loyverse API
        return Response(result)


# Secret-gated and idempotent already; the limit is belt-and-braces so a leaked
# URL cannot hammer the ledger path. A lunch rush is ~10 receipts/min, and
# Loyverse batches several receipts per delivery, so 120/min is generous.
def _stamp_webhook(event: str) -> None:
    """Record that Loyverse reached us. Cheap, and the one signal the health
    panel can use to tell "quiet afternoon" from "hook silently disabled"."""
    from apps.cafeteria.models import LoyverseSyncState
    LoyverseSyncState.objects.filter(pk=1).exists() or LoyverseSyncState.load()
    LoyverseSyncState.objects.filter(pk=1).update(
        last_webhook_at=timezone.now(), last_webhook_type=(event or '')[:40])


@method_decorator(ratelimit('loyverse-webhook', '120/m', key='ip', method='POST'), name='dispatch')
@method_decorator(csrf_exempt, name='dispatch')
class LoyverseWebhookView(APIView):
    """POST /api/v1/cafeteria/loyverse/webhook/[<token>/] — near-real-time receipt
    ingest so a purchase debits the wallet in seconds instead of waiting for the
    poll. Reuses the idempotent ``record_receipts`` path, so a redelivery or an
    overlap with the ``sync_purchases`` cron is a no-op.

    Auth is **fail-closed** (401 unless ``LOYVERSE_WEBHOOK_SECRET`` is set and the
    request proves it) and accepts every mode Loyverse can actually deliver:

    * **Secret in the URL path** — ``.../webhook/<secret>/``. Loyverse webhooks
      created from the dashboard or with an Access token send NO custom headers
      and NO signature, so the secret rides in the URL. This is the simplest
      setup: paste ``https://<host>/api/v1/cafeteria/loyverse/webhook/<secret>/``
      as the Loyverse webhook URL.
    * **``X-Loyverse-Signature``** — hex SHA-1 HMAC of the raw body, sent only by
      OAuth-2.0-created webhooks; verified against the secret.
    * **``X-Webhook-Token``** header — for any sender that supports custom headers.
    """
    permission_classes = [permissions.AllowAny]
    authentication_classes: list = []
    # The plain JSON parser, not the object-only default: this view already
    # acknowledges and ignores a non-object body, and a 400 could make Loyverse
    # disable the webhook.
    parser_classes = [JSONParser]

    @staticmethod
    def _authorized(request, secret, token):
        sec = secret.encode('utf-8')
        # 1. Secret in the URL path (dashboard / access-token webhooks).
        if token and hmac.compare_digest(token.encode('utf-8'), sec):
            return True
        # 2. Custom header (compared as bytes so a non-ASCII value can't 500).
        header = request.headers.get('X-Webhook-Token', '') or ''
        if header and hmac.compare_digest(header.encode('utf-8'), sec):
            return True
        # 3. Loyverse OAuth signature: hex SHA-1 HMAC of the raw request body.
        sig = request.headers.get('X-Loyverse-Signature', '') or ''
        if sig:
            expected = hmac.new(sec, request.body, hashlib.sha1).hexdigest()
            if hmac.compare_digest(expected, sig):
                return True
        return False

    def post(self, request, token=None):
        secret = (getattr(settings, 'LOYVERSE_WEBHOOK_SECRET', '') or '').strip()
        if not secret or not self._authorized(request, secret, token):
            return Response(error_body('No autorizado.', code='unauthorized'), status=401)

        payload = request.data if isinstance(request.data, dict) else {}
        event = payload.get('type') or ('customers.update' if 'customers' in payload else 'receipts.update')
        _stamp_webhook(event)

        # customers.update — Loyverse pushes the changed customer objects
        # (total_points included) the moment a cash recarga is loaded on the
        # POS. Feeding them to the mirror makes that credit land in seconds
        # instead of on the next 5-minute tick. Same one-way rule as the cron:
        # credits only, ledgers that already agree are no-ops.
        customers = payload.get('customers')
        if isinstance(customers, list) and (payload.get('type') == 'customers.update' or customers):
            # The payload's points can predate the sale that triggered it (the
            # 2026-09-23 phantom recargas). Re-read each card from the API so
            # the mirror works from a current value and can credit a genuine
            # recarga at once; if a read fails, fall back to the payload and
            # let the mirror treat it as stale (settle window applies).
            from apps.cafeteria.services import LoyverseError, get_customer_by_id
            fresh_customers, all_fresh = [], True
            for c in customers:
                cid = c.get('id') if isinstance(c, dict) else None
                if not cid:
                    continue
                try:
                    fresh_customers.append(get_customer_by_id(cid))
                except LoyverseError:
                    fresh_customers.append(c)
                    all_fresh = False
            try:
                result = mirror_pos_topups(customers=fresh_customers, fresh=all_fresh)
            except Exception:  # noqa: BLE001
                logger.exception('Loyverse customers.update processing failed')
                return Response(error_body('No se pudo procesar el evento.', code='processing_error'), status=500)
            # Keep the customer snapshots (staff cards included) current in
            # real time too. Partial list: never marks anyone missing.
            try:
                from apps.cafeteria.loyverse_profile import refresh_all_profiles
                refresh_all_profiles(customers, mark_missing=False)
            except Exception:  # noqa: BLE001 — reference data, never blocks the credit
                logger.exception('Loyverse profile refresh from webhook failed')
            logger.info('Loyverse webhook %s: %d customer(s), %d credited ($%s)',
                        event, len(customers), result['credited'], result['total'])
            return Response({'ok': True, 'event': 'customers.update',
                             'credited': result['credited'], 'total': str(result['total'])})

        receipts = payload.get('receipts')
        if receipts is None:
            # Some integrations post a single receipt object at the top level.
            receipts = [payload] if (payload.get('receipt_number')
                                     or payload.get('customer_id')) else []
        if not isinstance(receipts, list):
            return Response(error_body('receipts debe ser una lista.'), status=400)

        try:
            result = record_receipts(receipts)
        except Exception:  # noqa: BLE001 — never leak internals to the caller
            logger.exception('Loyverse webhook processing failed')
            return Response(error_body('No se pudo procesar el evento.', code='processing_error'), status=500)
        logger.info('Loyverse webhook %s: %d receipt(s), %d new, %d unmatched, %d skipped',
                    event, len(receipts), result['created'], result['unmatched'], result['skipped'])
        return Response({'ok': True, **result})


@method_decorator(ratelimit('cafeteria-topup', '20/m', key='ip', method='POST'), name='dispatch')
class TopUpRequestCreateView(generics.CreateAPIView):
    """POST /api/v1/cafeteria/topup/  ``{student, amount, method, retry_of?, auto?}``

    ``method=office`` records a pending request for an admin to apply at the school
    cashier (unchanged). ``method=online`` additionally creates a linked, pending
    ``Payment(type=cafeteria)`` and returns ``checkout``: the encrypted Banorte
    lightbox parameters (or, in local dev without credentials, a ``redirect`` to
    the mock page). The balance is only credited later, from Banorte's decrypted
    result (``POST /payments/banorte/result/``) — never here.
    """
    serializer_class = TopUpRequestSerializer
    permission_classes = [IsParentOrAdminOrAccountHolder]
    # Per-user payment-initiation bound (shared scope with payments/finance);
    # the ip decorator above stays as the cross-account per-IP backstop.
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'payment-initiate'

    def create(self, request, *args, **kwargs):
        from django.db import transaction

        from apps.payments.gateways import (
            GATEWAY_CHOICES,
            CheckoutInputError,
            LiveCheckoutNotConfigured,
            get_gateway,
        )
        from apps.payments.models import Payment
        from apps.payments.services import reuse_or_clear_cafeteria_checkout

        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        student = serializer.validated_data['student']

        # Family may only top up linked children; admins may top up anyone.
        # Student-role school-email logins are self-guardians (see Loyverse import).
        user = request.user
        if not _can_manage_student_cafeteria(user, student):
            return Response(error_body('No autorizado para este alumno.'), status=403)

        # A student who left has no POS to spend it at: the money would be stranded.
        if not student.is_active:
            return Response(
                error_body('Este alumno ya no está activo; no se puede recargar su saldo. '
                           'Contacte al colegio.', code='student_inactive'),
                status=400,
            )

        # Online/office top-ups only make sense once the student is on Loyverse —
        # office apply and POS load both require loyverse_id downstream.
        if not (student.loyverse_id or '').strip():
            return Response(
                error_body(
                    'Este alumno aún no está vinculado a cafetería/Loyverse. '
                    'Contacte al colegio para activar el servicio.'
                ),
                status=400,
            )

        method = serializer.validated_data.get('method') or TopUpRequest.Method.OFFICE
        # Families pay by card only (owner, 2026-10-20): "pago en caja escolar"
        # requests are gone from the portal. Cash is still taken at the
        # cafetería POS, and staff may still register an office top-up.
        if method == TopUpRequest.Method.OFFICE and user.role != User.Role.ADMIN:
            return Response(
                error_body('Recargue con tarjeta Visa o Mastercard desde el portal, o en efectivo '
                           'directamente en la caja de cafetería.', code='office_not_available'),
                status=400,
            )
        if method == TopUpRequest.Method.ONLINE:
            from apps.payments import idempotency
            from apps.payments.gateways.banorte import online_payments_status

            # ``Idempotency-Key``: a replay of this same press of «Pagar»
            # never creates a second payment (``payments.idempotency``).
            try:
                idem_key = idempotency.scoped_key(request)
            except idempotency.InvalidKey:
                return idempotency.invalid_key_response()
            original = idempotency.find(idem_key)
            if original is not None:
                return idempotency.replay_response(original)

            if not online_payments_status(user)['online']:
                return Response(
                    error_body('El pago en línea estará disponible próximamente. '
                               'Mientras tanto puede recargar en efectivo en la caja de cafetería.',
                               code='online_unavailable'),
                    status=400,
                )
            gateway_name = (request.data.get('gateway') or '').lower() or None
            if gateway_name and gateway_name not in GATEWAY_CHOICES:
                return Response(error_body('Pasarela de pago no válida.'), status=400)
            gateway = get_gateway(gateway_name)
            amount = serializer.validated_data['amount']

            # «Reintento seguro»: ``retry_of``/``auto`` checked on the server
            # (same family, failed without a possible charge, same child and
            # amount; automatic ones capped). ``payments.retry``.
            from apps.payments import retry as payment_retry

            try:
                retry = payment_retry.check(request, [(student, amount)])
            except payment_retry.RetryRefused as refused:
                return refused.response()

            # Cardholder data Banorte/Cybersource requires (owner, 2026-10-20:
            # "Estado" arrived null). Validated before anything is created;
            # remembered (encrypted) to pre-fill the next top-up.
            billing = None
            if request.data.get('billing') not in (None, ''):
                from apps.core.flags import truthy
                from apps.payments.billing import BillingProfile, CardholderSerializer

                holder = CardholderSerializer(data=request.data.get('billing'))
                if not holder.is_valid():
                    return Response(
                        {**error_body('Revise los datos del titular de la tarjeta.',
                                      code='billing_invalid'),
                         'billing': holder.errors},
                        status=400)
                billing = dict(holder.validated_data)
                if truthy(request.data.get('remember_billing', True)):
                    BillingProfile.remember(user, billing)

            try:
                with transaction.atomic():
                    existing = reuse_or_clear_cafeteria_checkout(
                        student, amount=amount, gateway_name=gateway.name,
                        allow_reuse=gateway.reusable_checkout)
                    if existing is not None:
                        payment = existing
                        topup = payment.related_topup
                    else:
                        topup = serializer.save()
                        if user.role == User.Role.ADMIN:
                            payer = student.parents.first() or user
                        else:
                            payer = user
                        payment = Payment.objects.create(
                            user=payer,
                            payment_type=Payment.Type.CAFETERIA,
                            amount=topup.amount,
                            description=f'Recarga cafetería · {student.user.full_name}',
                            gateway=gateway.name,
                            related_topup=topup,
                            status=Payment.Status.PENDING,
                            idempotency_key=idem_key,
                            gateway_raw=retry.link(),
                        )
            except IntegrityError:
                # The same key committed by a concurrent request a moment
                # earlier: everything above rolled back, answer as a replay.
                original = idempotency.find(idem_key)
                if original is None:
                    raise
                return idempotency.replay_response(original)

            data = dict(self.get_serializer(topup).data)
            from apps.cafeteria.services import fail_online_topup
            try:
                checkout = gateway.start_checkout(payment, request=request, billing=billing)
            except CheckoutInputError as e:
                payment.mark_failed(e, stage='create_checkout')
                fail_online_topup(payment)
                return Response(error_body(str(e)), status=400)
            except Exception as e:
                # Configuration detail goes to the log, not to the family.
                if isinstance(e, LiveCheckoutNotConfigured):
                    logger.error('Banorte checkout not configured for payment=%s: %s',
                                 payment.id, e)
                else:
                    logger.exception(
                        'start_checkout failed for cafeteria top-up payment=%s gateway=%s '
                        'student=%s', payment.id, gateway.name, student.id)
                _alert_checkout_down(e, payment)
                payment.mark_failed(e, stage='create_checkout')
                fail_online_topup(payment)
                return Response(error_body(
                    'El pago en línea no está disponible en este momento. '
                    'Intente más tarde o recargue en efectivo en la caja de cafetería.'), status=502)

            data.update({
                'payment_id': payment.id,
                'gateway': gateway.name,
                'checkout': checkout.as_dict(),
            })
            if checkout.kind == 'redirect':
                data['redirect_url'] = checkout.url
            headers = self.get_success_headers(data)
            return Response(data, status=201, headers=headers)

        topup = serializer.save()
        data = dict(self.get_serializer(topup).data)
        headers = self.get_success_headers(data)
        return Response(data, status=201, headers=headers)


MULTI_TOPUP_MAX_CHILDREN = 10


@method_decorator(ratelimit('cafeteria-topup', '20/m', key='ip', method='POST'), name='dispatch')
class TopUpMultiCreateView(APIView):
    """POST /api/v1/cafeteria/topup/multi/
    ``{children: [{student, amount}, ...], billing?, remember_billing?, gateway?, retry_of?, auto?}``

    «Recargar a varios hijos en un solo pago» (owner points 2026-12-01, D3):
    Banorte held a sibling's same-amount payment made minutes after the first
    as a duplicate, so the family pays ONE card charge for the total. Each
    child gets its own online top-up for its own amount (the same checks and
    limits as ``TopUpRequestCreateView``, per child); one ``Payment`` for the
    total links them (``TopUpRequest.group_payment``; ``related_topup`` stays
    empty) and opens one Banorte checkout. After the approval each child's
    top-up is recorded, written into Loyverse and credited on its own
    (``cafeteria.services.complete_online_topup``). A single child keeps using
    ``POST /cafeteria/topup/``.
    """
    permission_classes = [IsParentOrAdminOrAccountHolder]
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'payment-initiate'

    def post(self, request):
        from django.db import transaction

        from apps.accounts.models import StudentProfile
        from apps.payments import idempotency
        from apps.payments.gateways import (
            GATEWAY_CHOICES,
            CheckoutInputError,
            LiveCheckoutNotConfigured,
            get_gateway,
        )
        from apps.payments.gateways.banorte import online_payments_status
        from apps.payments.models import Payment
        from apps.payments.services import reuse_or_clear_cafeteria_checkout

        user = request.user
        # ``Idempotency-Key``: a replay of this same press of «Pagar» never
        # creates a second payment (``payments.idempotency``).
        try:
            idem_key = idempotency.scoped_key(request)
        except idempotency.InvalidKey:
            return idempotency.invalid_key_response()
        original = idempotency.find(idem_key)
        if original is not None:
            return idempotency.replay_response(original)

        rows = request.data.get('children')
        if not isinstance(rows, list) or len(rows) < 2:
            return Response(error_body('Elija al menos dos alumnos, cada uno con su monto.',
                                       code='children_required'), status=400)
        if len(rows) > MULTI_TOPUP_MAX_CHILDREN:
            return Response(error_body(f'Se pueden recargar hasta {MULTI_TOPUP_MAX_CHILDREN} alumnos '
                                       f'en un solo pago.', code='too_many_children'), status=400)

        parts, errors, seen = [], {}, set()
        for i, row in enumerate(rows):
            row = row if isinstance(row, dict) else {}
            data = {'student': row.get('student'), 'amount': row.get('amount'),
                    'method': TopUpRequest.Method.ONLINE}
            serializer = TopUpRequestSerializer(data=data, context={'request': request})
            if not serializer.is_valid():
                errors[str(i)] = serializer.errors
                continue
            student = serializer.validated_data['student']
            if student.pk in seen:
                errors[str(i)] = {'student': ['Este alumno ya está en la lista.']}
                continue
            seen.add(student.pk)
            if not _can_manage_student_cafeteria(user, student):
                return Response(error_body('No autorizado para este alumno.'), status=403)
            if not student.is_active:
                errors[str(i)] = {'student': [f'{student.user.full_name} ya no está activo; no se '
                                              f'puede recargar su saldo.']}
                continue
            if not (student.loyverse_id or '').strip():
                errors[str(i)] = {'student': [f'{student.user.full_name} aún no está vinculado a '
                                              f'cafetería. Contacte al colegio.']}
                continue
            parts.append((student, serializer.validated_data['amount']))
        if errors:
            return Response({**error_body('Revise los alumnos y los montos.', code='children_invalid'),
                             'children': errors}, status=400)
        group_max = topup_group_max_amount()
        if sum((amount for _, amount in parts), Decimal('0')) > group_max:
            return Response(error_body(f'El total de un solo pago no puede pasar de '
                                       f'{format_amount(group_max)}. Haga dos pagos.',
                                       code='group_total_over_max'), status=400)

        if not online_payments_status(user)['online']:
            return Response(
                error_body('El pago en línea estará disponible próximamente. '
                           'Mientras tanto puede recargar en efectivo en la caja de cafetería.',
                           code='online_unavailable'),
                status=400,
            )
        gateway_name = (request.data.get('gateway') or '').lower() or None
        if gateway_name and gateway_name not in GATEWAY_CHOICES:
            return Response(error_body('Pasarela de pago no válida.'), status=400)
        gateway = get_gateway(gateway_name)

        # «Reintento seguro»: ``retry_of``/``auto`` checked on the server (same
        # family, failed without a possible charge, same children and amounts;
        # automatic ones capped). ``payments.retry``.
        from apps.payments import retry as payment_retry

        try:
            retry = payment_retry.check(request, parts)
        except payment_retry.RetryRefused as refused:
            return refused.response()

        billing = None
        if request.data.get('billing') not in (None, ''):
            from apps.core.flags import truthy
            from apps.payments.billing import BillingProfile, CardholderSerializer

            holder = CardholderSerializer(data=request.data.get('billing'))
            if not holder.is_valid():
                return Response(
                    {**error_body('Revise los datos del titular de la tarjeta.', code='billing_invalid'),
                     'billing': holder.errors},
                    status=400)
            billing = dict(holder.validated_data)
            if truthy(request.data.get('remember_billing', True)):
                BillingProfile.remember(user, billing)

        total = sum((amount for _, amount in parts), Decimal('0'))
        names = ', '.join(student.user.full_name for student, _ in parts)
        try:
            with transaction.atomic():
                # Banorte checkouts are single-use: any open one of these children
                # (alone, or with siblings) is superseded by this new attempt.
                for student, amount in parts:
                    reuse_or_clear_cafeteria_checkout(student, amount=amount,
                                                      gateway_name=gateway.name, allow_reuse=False)
                first = StudentProfile.objects.get(pk=parts[0][0].pk)
                payer = (first.parents.first() or user) if user.role == User.Role.ADMIN else user
                payment = Payment.objects.create(
                    user=payer,
                    payment_type=Payment.Type.CAFETERIA,
                    amount=total,
                    description=f'Recarga cafetería · {len(parts)} alumnos: {names}'[:255],
                    gateway=gateway.name,
                    related_topup=None,
                    status=Payment.Status.PENDING,
                    idempotency_key=idem_key,
                    gateway_raw=retry.link(),
                )
                topups = [
                    TopUpRequest.objects.create(student=student, amount=amount,
                                                method=TopUpRequest.Method.ONLINE,
                                                group_payment=payment)
                    for student, amount in parts
                ]
        except IntegrityError:
            # The same key committed by a concurrent request a moment earlier:
            # everything above rolled back (no superseded checkout, no top-up).
            original = idempotency.find(idem_key)
            if original is None:
                raise
            return idempotency.replay_response(original)

        from apps.cafeteria.services import fail_online_topup
        try:
            checkout = gateway.start_checkout(payment, request=request, billing=billing)
        except CheckoutInputError as e:
            payment.mark_failed(e, stage='create_checkout')
            fail_online_topup(payment)
            return Response(error_body(str(e)), status=400)
        except Exception as e:  # noqa: BLE001 (configuration detail goes to the log)
            if isinstance(e, LiveCheckoutNotConfigured):
                logger.error('Banorte checkout not configured for payment=%s: %s', payment.id, e)
            else:
                logger.exception('start_checkout failed for several-children top-up payment=%s '
                                 'gateway=%s', payment.id, gateway.name)
            _alert_checkout_down(e, payment)
            payment.mark_failed(e, stage='create_checkout')
            fail_online_topup(payment)
            return Response(error_body(
                'El pago en línea no está disponible en este momento. '
                'Intente más tarde o recargue en efectivo en la caja de cafetería.'), status=502)

        data = {
            'payment_id': payment.id,
            'amount': f'{total:.2f}',
            'gateway': gateway.name,
            'checkout': checkout.as_dict(),
            'children': [{'topup_id': t.pk, 'student': t.student_id, 'amount': f'{t.amount:.2f}'}
                         for t in topups],
        }
        if checkout.kind == 'redirect':
            data['redirect_url'] = checkout.url
        return Response(data, status=201)


class AdminApplyTopUpView(APIView):
    """POST /api/v1/cafeteria/admin/topup/<pk>/apply/"""
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from django.db import transaction

        get_object_or_404(TopUpRequest, pk=pk)
        try:
            with transaction.atomic():
                # Row lock: two clicks (or two admins) serialise here, and the
                # second sees COMPLETED instead of crediting and auditing again.
                topup = (TopUpRequest.objects.select_for_update()
                         .select_related('student').get(pk=pk))
                refusal = self._refusal(topup)
                if refusal:
                    return Response(error_body(refusal), status=400)
                # An anonymous POS recarga of the same amount may already be
                # this money (cafeteria.hand_loads): a person decides.
                from apps.core.flags import truthy

                from .hand_loads import duplicate_details, duplicate_message, mirrored_duplicate

                dup = mirrored_duplicate(topup)
                if dup is not None and not truthy(request.data.get('confirm_pos_duplicate', False)):
                    return Response(error_body(duplicate_message(dup), code='pos_already_mirrored',
                                               **duplicate_details(dup)), status=409)
                student = topup.student
                # Pass a stable reference so the credit writes a TOPUP ledger row and
                # is idempotent (re-applying the same request is a no-op) — without it
                # the balance moved with no CafeteriaTransaction, breaking the
                # balance-equals-ledger invariant and leaving no audit trail.
                add_points_to_customer(
                    loyverse_customer_id=student.loyverse_id,
                    points=topup.amount,
                    note=f'Recarga en caja · #{topup.id}',
                    reference=f'topup-request-{topup.id}',
                )
                topup.status = TopUpRequest.Status.COMPLETED
                topup.processed_at = timezone.now()
                topup.save(update_fields=['status', 'processed_at'])
        except Exception:
            # Details (a duplicate Loyverse id, a DB error) go to the log, not
            # to the screen; nothing was credited (the atomic block rolled back).
            logger.exception('Office top-up apply failed for top-up #%s', pk)
            return Response(error_body('No se pudo aplicar la recarga. Intente de nuevo; '
                                       'si persiste, avise a soporte.'), status=502)

        # Same audit row as the bulk apply (Data Ops C5: single and bulk agree).
        record('update', topup, {'status': ['pending', 'completed'], 'amount': str(topup.amount)},
               actor=request.user, context='cafeteria.topup.apply')
        # NB: do NOT re-pull the balance from Loyverse here — add_points_to_customer
        # already credited the local ledger (the source of truth per R1); a sync
        # would overwrite that credit with the (un-writable) Loyverse points.

        return Response({'detail': 'Recarga aplicada correctamente.'})

    @staticmethod
    def _refusal(topup) -> str:
        if topup.status == TopUpRequest.Status.PAID:
            return ('Esta recarga en línea está pagada y pendiente de aplicar: se aplica desde '
                    'POS Loyverse → «Por aplicar» después de cargarla en el POS.')
        if (topup.status == TopUpRequest.Status.COMPLETED
                and topup.applied_via == TopUpRequest.AppliedVia.POS_SYNC):
            from .hand_loads import found_message

            return found_message()
        if topup.status != TopUpRequest.Status.PENDING:
            return 'Esta recarga ya fue procesada.'
        # Only OFFICE (cash-at-the-counter) top-ups are applied manually. ONLINE
        # top-ups are credited exclusively through payments.settlement (Banorte's
        # decrypted result or the staff MultiCobros reconciliation, both via
        # complete_online_topup); applying one here would double-credit once the
        # payment settles: the two paths share no idempotency key.
        if topup.method != TopUpRequest.Method.OFFICE:
            return ('Las recargas en línea se acreditan automáticamente al '
                    'confirmarse el pago; no se aplican manualmente.')
        # Guard against a non-positive request slipping through (older rows, or a
        # request created before the serializer floor existed): a negative amount
        # would DEBIT the child's balance.
        if topup.amount is None or topup.amount <= 0:
            return 'El monto de la recarga debe ser positivo.'
        if not topup.student.loyverse_id:
            return 'Alumno sin ID de Loyverse configurado.'
        return ''


# Families never trigger the store-wide poll (it re-reads every receipt in
# the store and advances the shared cursor); they read what the 5-minute cron
# and the webhook already recorded.
# On the handler (DRF has authenticated there), so the limit is per account, not school-wide.
@method_decorator(ratelimit('cafeteria-refresh', '6/m', key='user', method='POST'), name='post')
class RefreshFromLoyverseView(APIView):
    """POST /api/v1/cafeteria/refresh/

    Admins: an on-demand, store-wide Loyverse purchase poll (rate-limited,
    serialised with the cron by the ``sync_purchases`` lease). Everyone else
    (parents, students, staff): no Loyverse call at all; the answer says when
    the last poll ran, and the portal simply re-reads its data. Same response
    shape either way, so the family "Actualizar" button keeps working.
    """
    permission_classes = [permissions.IsAuthenticated]

    def post(self, request):
        from .models import LoyverseSyncState

        if request.user.role != User.Role.ADMIN:
            state = LoyverseSyncState.objects.filter(pk=1).first()
            last = state.last_poll_at if state else None
            return Response({
                'detail': 'Saldos y movimientos actualizados.',
                'receipts': 0, 'created': 0, 'notified': 0, 'students': 0,
                'last_poll_at': last.isoformat() if last else None,
            })
        try:
            result = sync_purchases()
        except Exception:
            logger.exception('cafeteria refresh failed')
            return Response(error_body('No se pudo sincronizar con Loyverse. Intente de nuevo '
                                       'en unos minutos.'), status=502)
        if result.get('busy'):
            return Response({
                'detail': 'Ya hay una sincronización con Loyverse en curso; '
                          'los datos se actualizarán en un momento.',
                'receipts': 0, 'created': 0, 'notified': 0, 'students': 0, 'busy': True,
            })
        return Response({
            'detail': 'Sincronización con Loyverse completada.',
            'receipts': result.get('receipts', 0),
            'created': result.get('created', 0),
            'notified': result.get('notified', 0),
            'students': result.get('students', 0),
        })


class AdminSyncBalanceView(APIView):
    """POST /api/v1/cafeteria/admin/sync/<pk>/

    Two different things, both of which the admin means by "sincronizar":

    1. Seed the opening balance if this student has never been seeded. After
       that the local ledger owns the balance (spec R1) and this step is a
       deliberate no-op — ``seeded`` says which happened, so the UI can stop
       claiming "saldo sincronizado" when nothing was touched.
    2. Poll Loyverse receipts, then report the live comparison. Without the
       comparison the button answers "did something run?" instead of the
       question actually being asked, "is this wallet right?".
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        student = get_object_or_404(StudentProfile, pk=pk)
        try:
            before = CafeteriaBalance.objects.filter(student=student).first()
            was_seeded = before is not None and before.last_synced is not None

            new_balance = sync_student_balance(student)
            # Also pull any new POS purchases so the admin detail stays fresh.
            purchases = sync_purchases()

            # Re-read: sync_purchases may have debited this student's wallet.
            cb = CafeteriaBalance.objects.filter(student=student).first()
            local = cb.balance if cb else new_balance

            # Read-only comparison against Loyverse. Never writes — correcting
            # drift is an explicit, audited action (AdminReconcileFixView).
            loyverse_balance = drift = None
            try:
                loyverse_balance = get_balance_from_customer(
                    get_customer_by_id(student.loyverse_id)) if student.loyverse_id else None
            except LoyverseError as exc:
                logger.warning('Sync drift check failed for %s: %s', student, exc)
            if loyverse_balance is not None:
                drift = local - loyverse_balance

            return Response({
                'balance': str(local),
                'seeded': not was_seeded,
                'loyverse_balance': None if loyverse_balance is None else str(loyverse_balance),
                'drift': None if drift is None else str(drift),
                'in_sync': None if drift is None else drift == 0,
                'purchases_created': purchases.get('created', 0),
                'receipts': purchases.get('receipts', 0),
                'unmatched': purchases.get('unmatched', 0),
                'skipped': purchases.get('skipped', 0),
            })
        except Exception:
            logger.exception('Admin sync failed for student #%s', pk)
            return Response(error_body('No se pudo sincronizar con Loyverse. Intente de nuevo '
                                       'en unos minutos.'), status=502)


class AdminSyncAllView(APIView):
    """POST /api/v1/cafeteria/admin/sync-all/

    Seeds any missing opening balances AND polls Loyverse receipts so purchases
    + parent alerts catch up immediately (not just on the next cron tick).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request):
        try:
            balances = sync_all_balances()
            purchases = sync_purchases()
            # Cash recargas loaded on the POS tablet: the one flow with no other
            # channel into the ledger. Without this the button could only ever
            # debit, so "Sincronizar" left a family's wallet negative.
            # An unreachable Loyverse here must not turn the purchases that just
            # synced into a 502: report it and keep the rest of the result.
            pos_error = ''
            try:
                pos = mirror_pos_topups()
            except LoyverseError as exc:
                pos, pos_error = {}, loyverse_error_es(exc)
                logger.warning('mirror_pos_topups skipped: %s', exc)
            return Response({
                'detail': 'Sincronización completada.',
                'pos_topups_credited': pos.get('credited', 0),
                'pos_topups_total': str(pos.get('total', 0)),
                # Held back because that wallet moved seconds ago (a stale
                # Loyverse snapshot would otherwise be credited as a recarga).
                'pos_topups_deferred': pos.get('deferred', 0),
                'pos_topups_error': pos_error,
                'balances_ok': balances.get('synced', 0),
                'balances_failed': balances.get('failed', 0),
                'receipts': purchases.get('receipts', 0),
                'purchases_created': purchases.get('created', 0),
                'notified': purchases.get('notified', 0),
                # The two numbers that explain a "0 compras nuevas" run. They
                # were computed and then dropped here, so every failure mode
                # (nobody linked / the POS charges the wallet some other way /
                # genuinely nothing new) looked identical to the admin.
                'unmatched': purchases.get('unmatched', 0),
                'skipped': purchases.get('skipped', 0),
            })
        except Exception as exc:
            logger.exception('Admin sync-all failed')
            detail = (loyverse_error_es(exc) if isinstance(exc, LoyverseError)
                      else 'No se pudo sincronizar con Loyverse. Intente de nuevo en unos minutos.')
            return Response(error_body(detail), status=502)


# ── Admin console (Phase D) ──────────────────────────────────────────────────


class AdminSyncHealthView(APIView):
    """GET /api/v1/cafeteria/admin/sync-health/

    "Is the cafeteria sync working?" — previously answerable only by SSH-ing to
    the VPS and reading the cron log, which puts the diagnosis the office needs
    behind root access to a server. Cached briefly so opening the page does not
    probe Loyverse on every render.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]
    CACHE_KEY = 'cafeteria:sync-health'
    CACHE_TTL = 60

    def get(self, request):
        data = cache.get(self.CACHE_KEY)
        if data is None:
            h = sync_health()
            data = {
                **h,
                'last_purchases_cursor': h['last_purchases_cursor'].isoformat() if h['last_purchases_cursor'] else None,
                'last_full_fetch_at': h['last_full_fetch_at'].isoformat() if h['last_full_fetch_at'] else None,
                'last_transaction_at': h['last_transaction_at'].isoformat() if h['last_transaction_at'] else None,
                'last_webhook_at': h['last_webhook_at'].isoformat() if h['last_webhook_at'] else None,
                'last_poll_at': h['last_poll_at'].isoformat() if h['last_poll_at'] else None,
                'last_roster_sync_at': (h['last_roster_sync_at'].isoformat()
                                        if h['last_roster_sync_at'] else None),
            }
            cache.set(self.CACHE_KEY, data, self.CACHE_TTL)
        # Per caller, never cached: the office reads plain Spanish; a superuser
        # may also open «Detalles técnicos» (job names, server paths, raw
        # errors) under the same lights (live check 2026-12-02, C1).
        return Response({**data, 'show_technical': bool(request.user.is_superuser)})


class AdminSyncRosterView(APIView):
    """POST /api/v1/cafeteria/admin/sync-roster/  body {dry_run: bool}

    "Sincronizar roster ahora": the same link → import → replay pass as the
    06:07 cron (``services.sync_roster``), for the morning the office edits
    Loyverse and wants to see it in the app before tomorrow. One full
    customer fetch plus a few hundred row updates, well inside the 60 s
    request budget. ``dry_run`` previews the report without writing.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'admin-bulk'

    def post(self, request):
        from apps.core.flags import truthy

        dry_run = truthy(request.data.get('dry_run', False))
        try:
            customers = get_all_customers()
        except LoyverseError as exc:
            logger.warning('sync-roster: Loyverse unreachable: %s', exc)
            return Response({'detail': loyverse_error_es(exc)}, status=502)
        from apps.cafeteria.services import roster_sync_line, sync_roster
        report = sync_roster(customers, commit=not dry_run)
        if not dry_run:
            # The health panel caches its payload for a minute; the Roster
            # light must turn green on the very next read.
            cache.delete(AdminSyncHealthView.CACHE_KEY)
        return Response({**report, 'detail': roster_sync_line(report)})


class AdminReconcileFixView(APIView):
    """POST /api/v1/cafeteria/admin/reconcile/<pk>/fix/  ``{expected_balance?}``

    Bring one student's local balance to Loyverse's points with an audited
    ADJUSTMENT. Reconciliación could only ever *show* drift, so closing a $25
    gap meant an admin re-typing the arithmetic into the manual-adjustment form
    — which is how a reconciliation turns into a second discrepancy.

    The delta is recomputed under the balance row lock from a live Loyverse
    read; the client never sends an amount. It may send ``expected_balance``
    (the local balance on its screen): if the wallet moved since, the fix is
    refused with 409 instead of applying a stale delta. Without it the server
    compares against its own read taken before the Loyverse call, so a
    purchase landing meanwhile, or a double click, can never apply twice.
    Students with money in transit in the POS queues are refused, and so is a
    debit that could cancel a recent local-only credit (see
    ``services.reconcile_to_loyverse``).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from decimal import InvalidOperation

        from .services import ReconcileConflict, reconcile_to_loyverse

        student = get_object_or_404(StudentProfile, pk=pk)
        if not student.loyverse_id:
            return Response(error_body('El alumno no está vinculado a Loyverse.'), status=400)

        raw_expected = request.data.get('expected_balance')
        if raw_expected not in (None, ''):
            try:
                expected = Decimal(str(raw_expected))
                if not expected.is_finite():
                    raise InvalidOperation
            except (InvalidOperation, ValueError, TypeError):
                return Response({'expected_balance': ['Monto no válido.']}, status=400)
        else:
            expected = (CafeteriaBalance.objects.filter(student=student)
                        .values_list('balance', flat=True).first())

        try:
            remote = get_balance_from_customer(get_customer_by_id(student.loyverse_id))
        except LoyverseError:
            logger.exception('Reconcile fix: Loyverse read failed for student #%s', pk)
            return Response(error_body('No se pudo leer el saldo en Loyverse. Intente de nuevo '
                                       'en unos minutos.'), status=502)

        try:
            adj = reconcile_to_loyverse(student, remote, expected_balance=expected,
                                        admin=request.user)
        except ReconcileConflict as exc:
            return Response(error_body(str(exc)), status=409)
        except ValueError as exc:
            return Response(error_body(str(exc)), status=400)

        balance = CafeteriaBalance.objects.get(student=student).balance
        if adj is None:
            return Response({'detail': 'Ya estaban sincronizados.', 'adjusted': False,
                             'balance': str(balance)})
        return Response({'detail': 'Saldo reconciliado con Loyverse.', 'adjusted': True,
                         'delta': str(adj.amount), 'balance': str(balance)})


class AdminMarkTopUpPosLoadedView(APIView):
    """POST /api/v1/cafeteria/admin/topup/<pk>/pos-loaded/

    Staff marks an online completed top-up as loaded into Loyverse POS.
    Idempotent when already marked. Rejects office/pending/failed/refunded rows.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from apps.payments.models import Payment

        topup = get_object_or_404(
            TopUpRequest.objects.select_related(
                'student__user', 'pos_loaded_by',
            ),
            pk=pk,
        )
        if topup.method != TopUpRequest.Method.ONLINE:
            return Response(
                error_body('Solo las recargas en línea requieren carga en el POS.'),
                status=400,
            )
        if topup.status == TopUpRequest.Status.PAID:
            return Response(
                error_body('Esta recarga está pagada y pendiente de aplicar: cárguela en el POS '
                           'y use «Aplicar» en la cola «Por aplicar».', code='use_apply'),
                status=400,
            )
        if topup.status == TopUpRequest.Status.REFUNDED:
            # One child of several returned on its own (D3): its payment may
            # still be SUCCESS for a sibling, but this child's part went back.
            return Response(
                error_body('Esta recarga fue reembolsada; no la cargue en el POS.'),
                status=400,
            )
        if topup.status != TopUpRequest.Status.COMPLETED:
            return Response(
                error_body('La recarga aún no está acreditada en el saldo local.'),
                status=400,
            )
        linked = (topup.payments.select_related('banorte').order_by('-created_at').first()
                  or topup.group_payment)
        if linked is not None and linked.status == Payment.Status.REFUNDED:
            return Response(
                error_body('Esta recarga fue reembolsada; no la cargue en el POS.'),
                status=400,
            )
        if linked is not None and linked.is_simulation():
            return Response(
                error_body('Es una operación de simulación de Banorte (sin cargo real); '
                           'no se carga en el POS.', code='simulation'),
                status=400,
            )
        if linked is not None and linked.needs_bank_verification():
            # The approval reached us through the parent's browser; staff match
            # it in MultiCobros before real money is loaded into the POS.
            return Response(
                error_body('Verifique primero la operación en MultiCobros (Banorte).'),
                status=400,
            )

        if topup.pos_loaded_at is None:
            topup.pos_loaded_at = timezone.now()
            topup.pos_loaded_by = request.user
            topup.save(update_fields=['pos_loaded_at', 'pos_loaded_by'])
            record('update', topup, {'pos_loaded': True}, actor=request.user,
                   context='cafeteria.topup.pos_loaded')

        return Response({
            'id': topup.id,
            'pos_loaded_at': topup.pos_loaded_at,
            'pos_loaded_by_name': (
                topup.pos_loaded_by.full_name if topup.pos_loaded_by_id else ''
            ),
            'needs_pos_load': False,
            'detail': 'Marcado como cargado en Loyverse POS.',
        })


def _apply_error_response(exc):
    """A ``TopUpApplyError`` as the console reads it: message, code and numbers."""
    body = error_body(str(exc), code=exc.code)
    body.update(exc.extra)
    return Response(body, status=exc.status)


class AdminApplyPaidTopUpView(APIView):
    """POST /api/v1/cafeteria/admin/topup/<pk>/apply-paid/  ``{force?, note?}``

    "Aplicar": staff loaded a paid online top-up into the Loyverse POS; credit
    the wallet now. The server confirms Loyverse holds the money first
    (``services.apply_paid_topup``); ``force`` with a ``note`` applies it
    without that confirmation and leaves it in the "Cargar en POS" queue.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from apps.core.flags import truthy

        from .services import TopUpApplyError, apply_paid_topup

        topup = get_object_or_404(TopUpRequest.objects.select_related('student__user'), pk=pk)
        force = truthy(request.data.get('force', False))
        note = str(request.data.get('note', '') or '')
        confirm = truthy(request.data.get('confirm_pos_duplicate', False))
        try:
            tx, balance = apply_paid_topup(topup, actor=request.user, force=force, note=note,
                                           confirm_pos_duplicate=confirm)
        except TopUpApplyError as exc:
            return _apply_error_response(exc)
        except LoyverseError:
            logger.exception('Apply paid top-up #%s: Loyverse read failed', pk)
            return Response(error_body('No se pudo consultar Loyverse. Intente de nuevo en unos '
                                       'minutos.', code='pos_unknown'), status=502)
        topup.refresh_from_db()
        return Response({
            'id': topup.id,
            'status': topup.status,
            'applied_at': topup.applied_at,
            'applied_via': topup.applied_via,
            'pos_loaded_at': topup.pos_loaded_at,
            'transaction_id': tx.id,
            'balance': str(balance),
            'detail': ('Recarga aplicada sin verificar en Loyverse; quedó en «Cargar en POS».'
                       if force else 'Recarga aplicada: ya está disponible para el alumno.'),
        })


class AdminRefundPaidTopUpView(APIView):
    """POST /api/v1/cafeteria/admin/topup/<pk>/refund-paid/
    ``{note, bank_refund_confirmed, pos_not_loaded_confirmed}``

    "Devolver pago" for a paid online top-up that was never applied: staff
    refunded the card in MultiCobros and confirm the amount is not in the POS.
    The wallet does not move (``services.refund_paid_topup``).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from apps.core.flags import truthy

        from .services import TopUpApplyError, refund_paid_topup

        topup = get_object_or_404(TopUpRequest.objects.select_related('student__user'), pk=pk)
        try:
            topup = refund_paid_topup(
                topup, actor=request.user, note=str(request.data.get('note', '') or ''),
                bank_refund_confirmed=truthy(request.data.get('bank_refund_confirmed', False)),
                pos_not_loaded_confirmed=truthy(request.data.get('pos_not_loaded_confirmed', False)),
            )
        except TopUpApplyError as exc:
            return _apply_error_response(exc)
        return Response({'id': topup.id, 'status': topup.status,
                         'detail': 'Pago devuelto; la recarga no se aplicó.'})


class AdminMarkTopUpPosUnloadedView(APIView):
    """POST /api/v1/cafeteria/admin/topup/<pk>/pos-unloaded/

    Staff confirms a refunded online top-up was removed from Loyverse POS.
    Idempotent when already marked. Rejects rows not queued for unload.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        topup = get_object_or_404(
            TopUpRequest.objects.select_related(
                'student__user', 'pos_unloaded_by',
            ),
            pk=pk,
        )
        if topup.pos_unload_needed_at is None:
            return Response(
                error_body('Esta recarga no está en la cola de quitar del POS.'),
                status=400,
            )

        if topup.pos_unloaded_at is None:
            topup.pos_unloaded_at = timezone.now()
            topup.pos_unloaded_by = request.user
            topup.save(update_fields=['pos_unloaded_at', 'pos_unloaded_by'])
            record('update', topup, {'pos_unloaded': True}, actor=request.user,
                   context='cafeteria.topup.pos_unloaded')

        return Response({
            'id': topup.id,
            'pos_unload_needed_at': topup.pos_unload_needed_at,
            'pos_unloaded_at': topup.pos_unloaded_at,
            'pos_unloaded_by_name': (
                topup.pos_unloaded_by.full_name if topup.pos_unloaded_by_id else ''
            ),
            'needs_pos_unload': False,
            'detail': 'Marcado como quitado del POS de Loyverse.',
        })


class AdminStudentDetailView(APIView):
    """GET /api/v1/cafeteria/admin/student/<pk>/

    Per-student console: balance, linked parents, full transaction ledger and the
    audit trail of manual adjustments/refunds (spec §5 "Per-student detail").
    ``?ledger=0`` omits the two capped lists: the console pages them through
    ``admin/transactions/?student=`` and ``admin/adjustments/?student=``.
    ``consumption`` is ``{total, since}``, the "Consumo registrado" of the
    family card (``build_consumption_map``).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def get(self, request, pk):
        student = get_object_or_404(
            StudentProfile.objects.select_related('user', 'loyverse_profile'), pk=pk)
        balance, _ = CafeteriaBalance.objects.get_or_create(student=student)
        with_ledger = request.query_params.get('ledger') not in ('0', 'false')
        transactions = (CafeteriaTransaction.objects.filter(student=student)[:200]
                        if with_ledger else [])
        # select_related: BalanceAdjustmentSerializer reads admin.full_name per
        # row. Capped like the ledger — the audit trail can grow unbounded.
        adjustments = (BalanceAdjustment.objects.filter(student=student)
                       .select_related('admin')[:100] if with_ledger else [])

        parents = [
            {'id': p.id, 'full_name': p.full_name, 'email': p.email, 'whatsapp': p.whatsapp}
            for p in student.parents.all()[:20]
        ]

        # Full Loyverse customer snapshot (visit history, cash/card spend), if
        # synced (sync_loyverse_profiles). Null when never synced.
        loyverse = getattr(student, 'loyverse_profile', None)

        return Response({
            # pending_topups: paid card top-ups still to load into the POS.
            # Without the student's personal data (CURP, birth date, emergency
            # contacts): a «cafetería»-only staff member opens this page.
            'balance': AdminCafeteriaBalanceSerializer(
                balance, context={'pending_topups': build_pending_topups_map([student])}).data,
            'parents': parents,
            'transactions': CafeteriaTransactionSerializer(transactions, many=True).data,
            'adjustments': BalanceAdjustmentSerializer(adjustments, many=True).data,
            'consumption': build_consumption_map([student]).get(student.pk, NO_CONSUMPTION),
            'loyverse': LoyverseProfileSerializer(loyverse).data if loyverse else None,
        })


class AdminAdjustBalanceView(APIView):
    """POST /api/v1/cafeteria/admin/adjust/<student_pk>/  ``{amount, reason}``

    Audited manual credit (+) or debit (−) to a student's balance. Writes a
    ``BalanceAdjustment`` and an ``ADJUSTMENT`` ledger row, then notifies parents.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, student_pk):
        from .services import AdjustmentAlreadyApplied

        student = get_object_or_404(StudentProfile, pk=student_pk)
        serializer = AdjustmentInputSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        request_id = serializer.validated_data['request_id']

        try:
            adj = adjust_balance(
                student,
                serializer.validated_data['amount'],
                serializer.validated_data['reason'],
                admin=request.user,
                # Same request twice (double click, retry): the second one is
                # refused under the wallet lock instead of moving money again.
                reference=f'adjust-tx-req-{request_id}' if request_id else '',
            )
        except AdjustmentAlreadyApplied:
            return Response(error_body('Este ajuste ya se aplicó; no se volvió a aplicar.',
                                       code='already_applied'), status=409)
        except ValueError as e:
            return Response(error_body(str(e)), status=400)

        return Response(BalanceAdjustmentSerializer(adj).data, status=201)


class AdminRefundView(APIView):
    """POST /api/v1/cafeteria/admin/refund/<tx_pk>/  ``{reason?, bank_refund_confirmed?}``

    Reverse a transaction: undo its balance effect, mark any linked ``Payment``
    refunded, audit it, notify parents (spec §5 / §6.11).

    This only moves the wallet. For a top-up paid with a card (a real Banorte
    charge, not a simulation) the money goes back to the card only from
    MultiCobros, so staff must confirm (``bank_refund_confirmed``) that they
    already did it there; the confirmation is kept in the refund's reason and
    the audit log.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, tx_pk):
        from apps.payments.multicobros import card_payment_for_transaction, needs_bank_refund

        tx = get_object_or_404(CafeteriaTransaction, pk=tx_pk)
        serializer = RefundInputSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        reason = serializer.validated_data.get('reason', '')
        confirmed = serializer.validated_data.get('bank_refund_confirmed', False)

        payment = card_payment_for_transaction(tx)
        card_refund = needs_bank_refund(payment)
        if card_refund and not confirmed:
            return Response(error_body(
                'Esta recarga se pagó con tarjeta. Devolver aquí solo descuenta el saldo de '
                'cafetería: primero haga la devolución del cargo en MultiCobros (Banorte) y '
                'confirme que ya la hizo.', code='bank_refund_required'), status=400)
        if card_refund:
            note = 'Cargo con tarjeta devuelto en MultiCobros (Banorte)'
            reason = f'{reason} · {note}' if reason else note

        try:
            adj = refund_transaction(tx, reason=reason, admin=request.user)
        except ValueError as e:
            return Response(error_body(str(e)), status=400)

        if card_refund:
            record('update', payment,
                   {'bank_refund_confirmed': True, 'refund_tx': tx.id,
                    'amount': f'{payment.amount:.2f}'},
                   actor=request.user, context='cafeteria.refund.card')

        data = dict(BalanceAdjustmentSerializer(adj).data)
        data['bank_refund_confirmed'] = bool(card_refund)
        return Response(data, status=201)


class AdminLoyverseCustomerReceiptsView(APIView):
    """GET /api/v1/cafeteria/admin/customers/<loyverse_id>/receipts/

    Wallet receipts of a card that has no student (staff meals): the parked
    ``UnmatchedReceipt`` rows, newest first, with a line-item summary. For a
    pupil's card the ledger lives on the student console instead.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def get(self, request, loyverse_id):
        from apps.cafeteria.loyverse_profile import receipt_lines
        from apps.cafeteria.models import LoyverseProfile, UnmatchedReceipt

        profile = get_object_or_404(LoyverseProfile, loyverse_id=loyverse_id)
        rows = (UnmatchedReceipt.objects.filter(customer_id=loyverse_id)
                .order_by('-receipt_date', '-id')[:200])
        return Response({
            'customer': LoyverseCustomerSerializer(profile).data,
            'results': [{
                'receipt_number': r.receipt_number,
                'receipt_date': r.receipt_date,
                'points': str(r.points),
                'items': receipt_lines(r.payload or {}),
                'receipt_type': (r.payload or {}).get('receipt_type') or 'SALE',
                'resolved': r.resolved_at is not None,
            } for r in rows],
        })


class ParentExportView(MyTransactionsView):
    """GET /api/v1/cafeteria/export/?fmt=csv|xlsx&student=&type=&from=&to=&ordering=

    The family history (``MyTransactionsView``) as a file (Data Ops Phase 9):
    subclassing the list keeps the scoping (a parent's own children, a
    student's own profile) and the filters and ordering in one place, so the
    download is exactly the list the family is looking at. Capped at 10,000
    rows (413 above), throttled under ``portal-export`` and audited with
    ``record_export``. Staff are refused (``IsParentOrAdmin``), unless they
    download their own cafetería account (``?mine=1``).
    """
    permission_classes = [IsParentOrAdminOrAccountHolder]
    pagination_class = None
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'portal-export'

    def list(self, request, *args, **kwargs):
        from apps.core.exporting import export_response

        from .portal_exports import FAMILY_EXPORT_FORMATS, FAMILY_TRANSACTIONS_EXPORT_SPEC

        qs = self.filter_queryset(self.get_queryset()).select_related('student__user')
        return export_response(request, qs, FAMILY_TRANSACTIONS_EXPORT_SPEC,
                               formats=FAMILY_EXPORT_FORMATS, context='portal')


class AdminExportStudentView(APIView):
    """GET /api/v1/cafeteria/admin/export/student/<pk>/?fmt=csv|pdf

    Audited like every export (``record_export``, entity
    ``cafeteria.student_statement``; Data Ops Phase 10).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def get(self, request, pk):
        from apps.core.audit import record_export

        from . import exports

        student = get_object_or_404(
            StudentProfile.objects.select_related('user'), pk=pk)
        fmt = 'pdf' if (request.query_params.get('fmt') or 'csv').lower() == 'pdf' else 'csv'
        if fmt == 'pdf':
            response = exports.student_statement_pdf(student)
        else:
            response = exports.student_statement_csv(student)
        record_export('cafeteria.student_statement', fmt, {'student': student.pk},
                      getattr(response, 'export_row_count', 0), request.user)
        return response


_MONTHS_ES = ('enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
              'septiembre', 'octubre', 'noviembre', 'diciembre')


class MyStatementPdfView(APIView):
    """GET /api/v1/cafeteria/statement/?student=<id>&month=YYYY-MM — monthly statement PDF (BACKLOG P4-3).

    Families get their own children; admins any student. Opening balance is
    reconstructed from the ledger (balance_after of the last row before the month,
    or the first row's balance_after minus its amount).
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        import calendar as _cal
        from datetime import date as _date

        from django.http import HttpResponse

        from apps.core.exports import as_download
        from apps.core.pdf_document import Column, Document, Row, Table, render_document_pdf

        user = request.user
        student_id = _student_param(request)
        if _mine(request):
            qs_students = _own_accounts(user)
        elif user.role == User.Role.ADMIN:
            qs_students = StudentProfile.objects.all()
        else:
            qs_students = family_students(user)
        student = qs_students.filter(pk=student_id).select_related('user').first() if student_id else qs_students.select_related('user').first()
        if student is None:
            return Response({'detail': 'Alumno no encontrado.'}, status=404)
        month = request.query_params.get('month') or timezone.localdate().strftime('%Y-%m')
        try:
            y, m = (int(p) for p in month.split('-'))
            # The month's end + 1 day (the query bound) overflowed for year
            # 9999 (500); no statement exists outside these years anyway.
            if not 1900 <= y <= 2999:
                raise ValueError(month)
            start = _date(y, m, 1)
            end = _date(y, m, _cal.monthrange(y, m)[1])
        except (ValueError, TypeError):
            return Response({'month': ['Use AAAA-MM.']}, status=400)
        from .services import signed_amount, with_signed_amounts

        # Aware bounds instead of ``date__date__range`` so the (student, -date) index is usable.
        # Signed amounts: a top-up reversal or a debit adjustment is a charge, not a «+».
        rows = list(with_signed_amounts(CafeteriaTransaction.objects.filter(
            student=student, date__gte=day_start(start), date__lt=day_end_exclusive(end),
        )).order_by('date', 'id'))
        # History-only rows (applied=False: a purchase older than the opening
        # balance, a POS refund the balance already held) never moved it and
        # carry no balance_after: they are listed, never counted.
        prev = (CafeteriaTransaction.objects.filter(student=student, date__lt=day_start(start),
                                                    applied=True, balance_after__isnull=False)
                .order_by('-date', '-id').first())
        anchor = next((i for i, t in enumerate(rows) if t.applied and t.balance_after is not None), None)
        if prev is not None:
            opening = prev.balance_after
        elif anchor is not None:
            opening = rows[anchor].balance_after - sum(
                (signed_amount(t) for t in rows[:anchor + 1] if t.applied), Decimal('0'))
        else:
            opening = Decimal('0')
        label = {'purchase': 'Consumo', 'topup': 'Recarga', 'refund': 'Devolución', 'adjustment': 'Ajuste'}
        plural = {'Consumo': 'consumos', 'Recarga': 'recargas', 'Devolución': 'devoluciones', 'Ajuste': 'ajustes'}

        def mxn(v):
            return f'{"-" if v < 0 else ""}${abs(v):,.2f}'

        totals: dict[str, Decimal] = {}
        table_rows: list[Row] = []
        running = opening
        for t in rows:
            kind = label.get(t.transaction_type, t.transaction_type)
            amt = signed_amount(t)
            when = f'{timezone.localtime(t.date):%d/%m %H:%M}'
            if not t.applied:
                # Listed so the history is complete, never counted (no running balance).
                detail = f'(ya en el saldo) {t.description or ""}'.strip()
                table_rows.append(Row([when, kind, detail, f'{amt:,.2f}', ''], muted=True))
                continue
            running = t.balance_after if t.balance_after is not None else running + amt
            totals[kind] = totals.get(kind, Decimal('0')) + amt
            table_rows.append(Row([when, kind, t.description or '', f'{amt:,.2f}', f'{running:,.2f}']))
        period = f'{start:%d/%m/%Y} al {end:%d/%m/%Y}'
        doc = Document(
            title='Estado de cuenta',
            reference=f'Cafetería · {_MONTHS_ES[start.month - 1].capitalize()} {start.year}',
            summary=[('Saldo inicial', mxn(opening)), ('Saldo final', mxn(running))],
            info=[('Alumno', student.user.full_name), ('Matrícula', student.student_id),
                  ('Grado y grupo', f'{student.grade} {student.group}'.strip() or '-'), ('Periodo', period)],
            table=Table(
                columns=[Column('Fecha', 64), Column('Movimiento', 76), Column('Detalle'),
                         Column('Importe', 76, 'right', strong=True), Column('Saldo', 76, 'right')],
                rows=table_rows,
            ),
            totals=[('Saldo inicial', mxn(opening)),
                    *[(f'Total {plural.get(k, k.lower())}', mxn(v)) for k, v in totals.items()],
                    ('Saldo final', mxn(running))],
            notes=['Este estado de cuenta es informativo; el saldo oficial es el del punto de venta (Loyverse).'
                   + (' Los movimientos en cursiva («ya en el saldo») son historial: no cambian el saldo.'
                      if any(r.muted for r in table_rows) else '')],
            footer='Colegio Interlaken · Cafetería',
        )
        pdf = render_document_pdf(doc)
        resp = HttpResponse(pdf, content_type='application/pdf')
        return as_download(resp, f'cafeteria-{student.student_id}-{month}.pdf')


BULK_TOPUP_MAX_STUDENTS = 500
BULK_TOPUP_MAX_AMOUNT = Decimal('5000')
# Seconds of ledger work per request, then of inline notifications. Together
# well inside gunicorn's 60 s --timeout: the client re-posts the same batch for
# whatever is left (``remaining``), and the per-student reference makes that
# continuation (or a retry after a dropped connection) skip who is done.
BULK_TOPUP_LEDGER_SECONDS = 25
BULK_TOPUP_NOTIFY_SECONDS = 40
_BATCH_ID_RE = re.compile(r'^[A-Za-z0-9-]{8,64}$')


def _bulk_student_ids(raw):
    """``student_ids`` as a list of ints, or ``None`` when it is not one."""
    if not isinstance(raw, list):
        return None
    out = []
    for item in raw:
        if isinstance(item, bool):
            return None
        if isinstance(item, int):
            out.append(item)
        elif isinstance(item, str) and item.strip().isdigit():
            out.append(int(item.strip()))
        else:
            return None
    return out


def _queue_balance_notification(student, title, message) -> int:
    """In-app notice now, email/push by the ``dispatch_notifications`` cron.

    For the bulk top-up rows that did not fit the inline budget: one INSERT per
    guardian instead of an SMTP round trip inside the request. Honours the
    same category / channel preferences ``notify`` does: the row waits for the
    cron only when email or push is on, and the dispatcher sends each channel
    only if this family member still keeps it on when it runs."""
    from apps.accounts.family import family_notify_recipients
    from apps.accounts.models import NotificationPreference
    from apps.portal.models import Notification

    kind = Notification.NotifType.CAFETERIA
    skipped = Notification.Delivery.SKIPPED
    queued = 0
    for parent in family_notify_recipients(student):
        prefs = NotificationPreference.for_user(parent)
        if not prefs.allows(kind) or not prefs.wants('in_app', kind):
            continue
        email, push = prefs.wants('email', kind), prefs.wants('push', kind)
        Notification.objects.create(
            user=parent, notif_type=kind, title=title, message=message,
            email_status=Notification.Delivery.PENDING if email else skipped,
            push_status=Notification.Delivery.PENDING if push else skipped,
            delivered_at=None if (email or push) else timezone.now())
        queued += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, kind, title, message)
    return queued


class AdminBulkTopUpView(APIView):
    """POST /api/v1/cafeteria/admin/bulk-topup/ (BACKLOG P4-3)

    Body: ``{"amount", "reason", "grade"?, "group"?, "student_ids"?, "batch_id",
    "preview"?}``. Credits many wallets at once (a grade-wide scholarship, a
    cash day), one audited ``adjust_balance`` per student so every family sees
    its own ledger row. ``{"preview": true}`` only counts.

    ``batch_id`` (client-generated, required to apply) is the idempotency key:
    each credit is stored as ``adjust-tx-bulk-<batch>-<student>``, so a retry or
    a continuation never pays a student twice. The ledger work stops after
    ``BULK_TOPUP_LEDGER_SECONDS``; the response then carries ``remaining`` > 0
    and the client posts the same body again. Families are notified after the
    ledger work (inline while time allows, queued for the notifications cron
    after that), and a summary audit row is written for every request, even
    one that ends early.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request):
        import time
        from decimal import InvalidOperation

        from .services import AdjustmentAlreadyApplied, _notify_balance_change

        started = time.monotonic()
        data = request.data
        try:
            amount = Decimal(str(data.get('amount')))
        except (InvalidOperation, TypeError, ValueError):
            return Response({'amount': ['Monto no válido.']}, status=400)
        if not amount.is_finite():
            return Response({'amount': ['Monto no válido.']}, status=400)
        if amount <= 0 or amount > BULK_TOPUP_MAX_AMOUNT:
            return Response({'amount': ['Entre $1 y $5,000.']}, status=400)
        amount = amount.quantize(Decimal('0.01'))
        reason = str(data.get('reason') or '').strip()[:200]
        if not reason:
            return Response({'reason': ['Indique el motivo.']}, status=400)

        qs = StudentProfile.objects.filter(status=StudentProfile.Status.ACTIVE).select_related('user')
        raw_ids = data.get('student_ids')
        if raw_ids not in (None, '', []):
            ids = _bulk_student_ids(raw_ids)
            if ids is None:
                return Response({'student_ids': ['Debe ser una lista de números de alumno.']},
                                status=400)
            if len(ids) > BULK_TOPUP_MAX_STUDENTS:
                return Response({'student_ids': [
                    f'Máximo {BULK_TOPUP_MAX_STUDENTS} alumnos por recarga masiva.']}, status=400)
            qs = qs.filter(pk__in=ids)
        else:
            grade = str(data.get('grade') or '').strip()
            group = str(data.get('group') or '').strip()
            if not grade and not group:
                return Response({'detail': 'Elija grado/grupo o una lista de alumnos.'}, status=400)
            # A grade/group top-up (a beca, an event) is for pupils: never a
            # staff cafetería account, whatever its (empty) grade says.
            qs = qs.filter(tipo=StudentProfile.Tipo.ALUMNO)
            if grade:
                qs = qs.filter(grade=grade)
            if group:
                qs = qs.filter(group__iexact=group)
        # Stable order: a continuation walks the same list.
        students = list(qs.order_by('user__last_name', 'user__first_name', 'pk'))
        if not students:
            return Response({'detail': 'Ningún alumno activo coincide.'}, status=400)
        if len(students) > BULK_TOPUP_MAX_STUDENTS:
            return Response({'detail': f'Son {len(students)} alumnos; el máximo por recarga '
                                       f'masiva es {BULK_TOPUP_MAX_STUDENTS}. Divida por grado '
                                       f'o grupo.'}, status=400)
        if data.get('preview'):
            return Response({'count': len(students), 'total': str(amount * len(students)),
                             'students': [{'id': s.pk, 'name': s.user.full_name, 'grade': s.grade, 'group': s.group} for s in students[:50]]})

        batch = str(data.get('batch_id') or '').strip()
        if not _BATCH_ID_RE.match(batch):
            return Response({'batch_id': ['Falta el identificador del lote; cierre el diálogo '
                                          'y vuelva a intentarlo.']}, status=400)
        prefix = f'adjust-tx-bulk-{batch}-'
        already = {
            int(ref.rsplit('-', 1)[1])
            for ref in CafeteriaTransaction.objects.filter(loyverse_receipt_id__startswith=prefix)
            .values_list('loyverse_receipt_id', flat=True)
            if ref.rsplit('-', 1)[1].isdigit()
        }

        credited, failed = [], []
        skipped = remaining = 0
        try:
            for index, s in enumerate(students):
                if s.pk in already:
                    skipped += 1
                    continue
                if time.monotonic() - started > BULK_TOPUP_LEDGER_SECONDS:
                    remaining = sum(1 for rest in students[index:] if rest.pk not in already)
                    break
                try:
                    adj = adjust_balance(s, amount, f'Recarga masiva: {reason}', admin=request.user,
                                         notify=False, reference=f'{prefix}{s.pk}')
                    credited.append((s, adj.balance_after))
                except AdjustmentAlreadyApplied:
                    skipped += 1
                except ValueError as e:
                    failed.append({'id': s.pk, 'error': str(e)})
        finally:
            # Written even when the loop dies half-way (the credits that did
            # land are committed, one transaction each).
            record('update', request.user, {'bulk_topup': {
                'batch_id': batch, 'amount': str(amount), 'reason': reason,
                'students': len(students), 'count': len(credited), 'skipped': skipped,
                'failed': len(failed), 'remaining': remaining,
            }}, actor=request.user, context='cafeteria: recarga masiva')

        notified = queued = 0
        title = 'Ajuste de saldo en cafetería'
        for s, balance_after in credited:
            message = (f'Se acreditaron {format_amount(amount)} al saldo de cafetería de '
                       f'{s.user.full_name}. Motivo: Recarga masiva: {reason}. '
                       f'Saldo actual: {format_amount(balance_after)}.')
            try:
                if time.monotonic() - started < BULK_TOPUP_NOTIFY_SECONDS:
                    notified += _notify_balance_change(s, title, message)
                else:
                    queued += _queue_balance_notification(s, title, message)
            except Exception:  # noqa: BLE001 (a notice never undoes a credit)
                logger.exception('Bulk top-up notice failed for student #%s', s.pk)

        return Response({'credited': len(credited), 'skipped': skipped, 'failed': failed,
                         'remaining': remaining, 'batch_id': batch,
                         'total': str(amount * len(credited)),
                         'notified': notified, 'queued_notifications': queued}, status=201)


class AdminLinkTopUpToPosView(APIView):
    """POST /api/v1/cafeteria/admin/topup/<pk>/link-pos/ ``{transaction}``

    «Es esta misma» (``cafeteria.hand_loads.link_mirrored_topup``): the
    anonymous POS recarga ``transaction`` IS this office/desk or paid card
    top-up. The ledger row takes the top-up's reference and the top-up is
    closed; no money moves.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from .hand_loads import HandLoadError, link_mirrored_topup

        raw = request.data.get('transaction')
        try:
            tx_id = int(raw)
        except (TypeError, ValueError):
            return Response(error_body('Indique la recarga de Loyverse.', code='transaction'),
                            status=400)
        try:
            topup = link_mirrored_topup(pk, tx_id, actor=request.user)
        except HandLoadError as exc:
            return Response(error_body(exc.message, code=exc.code), status=exc.status)
        return Response({'id': topup.pk, 'status': topup.status,
                         'applied_via': topup.applied_via,
                         'detail': 'Listo: la recarga quedó vinculada a la de Loyverse.'})
