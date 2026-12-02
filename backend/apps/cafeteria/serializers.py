from datetime import timedelta
from decimal import Decimal

from django.db.models import DecimalField, Min, OuterRef, Q, Subquery, Sum, Value
from django.db.models.functions import Coalesce
from django.utils import timezone
from rest_framework import serializers

from apps.accounts.serializers import StudentProfileSerializer

from .models import (
    BalanceAdjustment,
    CafeteriaBalance,
    CafeteriaTransaction,
    LoyverseProfile,
    TopUpRequest,
)

# Minimum top-up: $20 for every account, the PAYMENTS_TEST_EMAILS testers
# included (owner, 2026-11-08: the "$1 (prueba)" option they had since
# 2026-10-21 is gone). PAYMENTS_TEST_EMAILS still decides who may pay by card
# before PAYMENTS_OPEN_TO_ALL (payments.gateways.banorte.online_payments_status).
TOPUP_MIN_AMOUNT = Decimal('20.00')


def topup_max_amount() -> Decimal:
    """The largest single top-up (``settings.CAFETERIA_TOPUP_MAX``, $1,000 since
    2026-11-22). Read per call so a settings change needs no code change; a
    malformed value falls back to $1,000."""
    from django.conf import settings

    try:
        value = Decimal(str(getattr(settings, 'CAFETERIA_TOPUP_MAX', '1000')))
    except (ArithmeticError, ValueError, TypeError):
        return Decimal('1000.00')
    return value.quantize(Decimal('0.01')) if value >= TOPUP_MIN_AMOUNT else Decimal('1000.00')


def topup_group_max_amount() -> Decimal:
    """The largest total of one card payment for several children
    (``settings.CAFETERIA_TOPUP_GROUP_MAX``, $2,000, set by the owner 2026-12-02). Never below the
    single-child maximum; a malformed value falls back to $2,000."""
    from django.conf import settings

    try:
        value = Decimal(str(getattr(settings, 'CAFETERIA_TOPUP_GROUP_MAX', '2000')))
    except (ArithmeticError, ValueError, TypeError):
        value = Decimal('2000')
    return max(value, topup_max_amount()).quantize(Decimal('0.01'))


class LoyverseProfileSerializer(serializers.ModelSerializer):
    """Read-only Loyverse customer snapshot for the admin student console."""
    class Meta:
        model = LoyverseProfile
        fields = [
            'customer_code', 'name', 'email', 'phone_number', 'address_code',
            'note', 'first_visit', 'last_visit', 'total_visits', 'total_spent',
            'total_points', 'loyverse_created_at', 'synced_at',
        ]
        read_only_fields = fields


class LoyverseCustomerSerializer(serializers.ModelSerializer):
    """One row of the store-wide customer directory (students, staff, tests).

    ``receipts`` is the number of wallet receipts parked for a card with no
    student (staff meals); it comes from the view's one grouped query via
    ``context['receipt_counts']`` so listing 400 cards is not 400 queries.
    ``consumption`` is the linked student's "Consumo registrado" (the list
    annotates ``consumption_total``; see ``build_consumption_map``), ``None``
    for a card with no student: their purchases are not in the ledger.
    ``total_spent`` is Loyverse's own figure: cash/card only.
    """
    student = serializers.SerializerMethodField()
    receipts = serializers.SerializerMethodField()
    consumption = serializers.SerializerMethodField()
    kind_display = serializers.CharField(source='get_kind_display', read_only=True)

    class Meta:
        model = LoyverseProfile
        fields = [
            'loyverse_id', 'kind', 'kind_display', 'customer_code', 'name', 'email',
            'phone_number', 'address_code', 'note', 'first_visit', 'last_visit',
            'total_visits', 'total_spent', 'total_points', 'loyverse_created_at',
            'loyverse_updated_at', 'synced_at', 'missing_since', 'student', 'receipts',
            'consumption',
        ]
        read_only_fields = fields

    def get_student(self, obj):
        s = obj.student
        if s is None:
            return None
        return {'id': s.id, 'name': s.user.full_name, 'grade': s.grade,
                'group': s.group, 'student_id': s.student_id}

    def get_receipts(self, obj):
        return (self.context.get('receipt_counts') or {}).get(obj.loyverse_id, 0)

    def get_consumption(self, obj):
        total = getattr(obj, 'consumption_total', None)
        if obj.student_id is None or total is None:
            return None
        return f'{total:.2f}'


# "Consumo registrado" (owner, 2026-11-08): what a student bought, from OUR
# ledger. Loyverse's customer ``total_spent`` only counts cash/card, and the
# school's wallet is Loyverse *points*, so it showed $0 for most pupils (189
# of 299 active cards in production, $144 at most). Every PURCHASE row counts:
# its ``amount`` is the positive MXN charged to the wallet (the type gives the
# direction; the balance moved by -amount), history-only rows (``applied=
# False``, older than the opening balance) included. Refunds are not netted,
# like the spend trend, categories and budgets.
NO_CONSUMPTION = {'total': '0.00', 'since': None}


def build_consumption_map(students) -> dict:
    """``{student_id: {'total': '907.00', 'since': '2024-09-03'}}`` in ONE
    grouped query. ``since`` is the local date of the first mirrored purchase.
    A student with no purchase is absent: read with ``.get(pk, NO_CONSUMPTION)``.
    """
    rows = (CafeteriaTransaction.objects
            .filter(student__in=students,
                    transaction_type=CafeteriaTransaction.TxType.PURCHASE)
            .values('student')
            .annotate(total=Sum('amount'), first=Min('date')))
    return {
        row['student']: {
            'total': f"{row['total'] or Decimal('0'):.2f}",
            'since': timezone.localdate(row['first']).isoformat(),
        }
        for row in rows
    }


def consumption_total_subquery():
    """The same total for the row's ``student`` (0 when none or no student), as
    a correlated subquery: a list sorts and exports by it in its own query."""
    purchases = (CafeteriaTransaction.objects
                 .filter(student=OuterRef('student'),
                         transaction_type=CafeteriaTransaction.TxType.PURCHASE)
                 .order_by()
                 .values('student')
                 .annotate(total=Sum('amount'))
                 .values('total'))
    return Coalesce(Subquery(purchases), Value(Decimal('0')),
                    output_field=DecimalField(max_digits=12, decimal_places=2))


def build_spend_map(students):
    """Today/week purchase totals per student in ONE grouped aggregate.

    Passed as ``spend_map`` serializer context by family balance reads so the
    per-balance ``_spend_since`` pair (2 queries × N children) never runs.
    Window bounds match ``get_today_spend``/``get_week_spend`` exactly.
    """
    now = timezone.localtime()
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    week_start = today_start - timedelta(days=now.weekday())
    return {
        row['student']: row
        for row in (CafeteriaTransaction.objects
                    .filter(student__in=students,
                            transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                            date__gte=week_start)
                    .values('student')
                    .annotate(week=Sum('amount'),
                              today=Sum('amount', filter=Q(date__gte=today_start))))
    }


def build_pending_topups_map(students) -> dict:
    """``{student_id: [pending top-up, ...]}`` in ONE pair of queries.

    The paid online top-ups a family is still waiting for (scheduled apply
    mode): shown next to the balance with the promised load time, so a paid
    recarga is never "lost" between the bank and the POS. ``folio`` is the
    payment id printed on the comprobante.

    The very rows the low-balance rule counts (``services.pending_paid_totals``):
    refunds left out and, in a live installation, Payworks simulations too
    (no money moved), so the «$150.00 → $350.00» projection and the hidden
    «Saldo bajo» always agree with the alert e-mail.
    """
    from django.db.models import QuerySet

    from apps.cafeteria.services import _paid_topups_by_student

    ids = students.values('pk') if isinstance(students, QuerySet) else [s.pk for s in students]
    return {
        sid: [{
            'id': t.pk,
            'amount': f'{t.amount:.2f}',
            'paid_at': t.processed_at.isoformat() if t.processed_at else None,
            'apply_due_at': t.apply_due_at.isoformat() if t.apply_due_at else None,
            'folio': payment.pk,
        } for t, payment in entries]
        for sid, entries in _paid_topups_by_student(ids).items()
    }


class CafeteriaBalanceSerializer(serializers.ModelSerializer):
    student = StudentProfileSerializer(read_only=True)
    is_low_balance = serializers.BooleanField(read_only=True)
    # Paid online top-ups not applied yet (family views; see build_pending_topups_map).
    pending_topups = serializers.SerializerMethodField()
    # Running spend for budget progress bars (F13). Two extra queries each, so
    # only computed for family views that pass ``include_spend`` in context —
    # admin balance lists (large N) keep them null and stay cheap.
    today_spend = serializers.SerializerMethodField()
    week_spend  = serializers.SerializerMethodField()

    class Meta:
        model = CafeteriaBalance
        fields = ['id', 'student', 'balance', 'low_balance_threshold', 'last_synced',
                  'is_low_balance', 'daily_spend_limit', 'weekly_spend_limit',
                  'today_spend', 'week_spend', 'pending_topups']

    def get_pending_topups(self, obj):
        pending = self.context.get('pending_topups')
        if pending is None:
            return []
        return pending.get(obj.student_id, [])

    def _spend_since(self, obj, start):
        total = (CafeteriaTransaction.objects
                 .filter(student=obj.student,
                         transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                         date__gte=start)
                 .aggregate(t=Sum('amount'))['t'])
        return str(total or Decimal('0'))

    def get_today_spend(self, obj):
        if not self.context.get('include_spend'):
            return None
        spend_map = self.context.get('spend_map')
        if spend_map is not None:
            row = spend_map.get(obj.student_id) or {}
            return str(row.get('today') or Decimal('0'))
        now = timezone.localtime()
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        return self._spend_since(obj, start)

    def get_week_spend(self, obj):
        if not self.context.get('include_spend'):
            return None
        spend_map = self.context.get('spend_map')
        if spend_map is not None:
            row = spend_map.get(obj.student_id) or {}
            return str(row.get('week') or Decimal('0'))
        now = timezone.localtime()
        start = (now.replace(hour=0, minute=0, second=0, microsecond=0)
                 - timedelta(days=now.weekday()))
        return self._spend_since(obj, start)


# Student data a cafetería console never needs (QA sweep 2026-11-24): staff
# with only the «cafetería» area saw the CURP, birth date and emergency
# contacts in the balance lists and the per-student console. The family views
# keep the full ``StudentProfileSerializer`` (their own children).
CONSOLE_HIDDEN_STUDENT_FIELDS = (
    'birth_date', 'age', 'curp', 'emergency_name', 'emergency_phone', 'emergency_rel',
    'blood_type', 'allergies', 'medical_notes',
)

# Context key: {student pk: allergies} for the rows being serialized, or None
# when the school's switch is off (see ``console_allergies``).
CONSOLE_ALLERGIES = 'console_allergies'
_NOT_LOOKED_UP = object()


def cafeteria_shows_allergies() -> bool:
    """Ajustes → «La cafetería ve las alergias» (off by default). Read without
    ``SiteSettings.load()``: a read must never create the row."""
    from apps.content.models import SiteSettings

    return bool(SiteSettings.objects.filter(pk=1)
                .values_list('cafeteria_shows_allergies', flat=True).first())


def console_allergies(students) -> dict[int, str] | None:
    """What the cafetería console may show of these students' health data.

    ``None`` while the school's switch is off: no allergy key reaches the
    console at all. On: ``{pk: allergies}`` for the students whose family
    authorised health data (``accounts.medical.family_authorised_ids``, the
    guardian rule); the others are left out. Only ``allergies``, never blood
    type, medical notes, CURP or birth date.
    """
    if not cafeteria_shows_allergies():
        return None
    from apps.accounts.medical import family_authorised_ids

    students = list(students)
    allowed = family_authorised_ids(students)
    return {s.pk: (s.allergies or '').strip() for s in students if s.pk in allowed}


class CafeteriaConsoleStudentSerializer(StudentProfileSerializer):
    """The student as the cafetería console sees it: no personal data. With
    the allergies switch on, ``allergies_shared`` says whether the family
    authorised health data and, when it did, ``allergies`` carries that one
    field (may be empty: none recorded)."""

    class Meta(StudentProfileSerializer.Meta):
        fields = [f for f in StudentProfileSerializer.Meta.fields
                  if f not in CONSOLE_HIDDEN_STUDENT_FIELDS]

    def to_representation(self, instance):
        data = super().to_representation(instance)
        shared = self.context.get(CONSOLE_ALLERGIES, _NOT_LOOKED_UP)
        if shared is _NOT_LOOKED_UP:  # a single row (the per-student page): look it up
            shared = console_allergies([instance])
        if shared is not None:
            data['allergies_shared'] = instance.pk in shared
            if instance.pk in shared:
                data['allergies'] = shared[instance.pk]
        return data


class _ConsoleBalanceListSerializer(serializers.ListSerializer):
    """A page of console balances: the allergies of the whole page in one go
    (the switch, the family links and the consents: a fixed number of reads)."""

    def to_representation(self, data):
        rows = list(data.all() if hasattr(data, 'all') else data)
        if CONSOLE_ALLERGIES not in self.context:  # the root's context: every row reads it
            self.context[CONSOLE_ALLERGIES] = console_allergies([b.student for b in rows])
        return super().to_representation(rows)


class AdminCafeteriaBalanceSerializer(CafeteriaBalanceSerializer):
    """``CafeteriaBalanceSerializer`` for the cafetería console (admin/balances,
    admin/low-balance, admin/student/<pk>): the same wallet fields, the student
    without personal data (allergies only under the school's switch, above)."""
    student = CafeteriaConsoleStudentSerializer(read_only=True)

    class Meta(CafeteriaBalanceSerializer.Meta):
        list_serializer_class = _ConsoleBalanceListSerializer


class CafeteriaTransactionSerializer(serializers.ModelSerializer):
    # No source= here: DRF reads ``obj.student_id``, the FK column already on
    # the row. ``source='student.id'`` fetched the whole related object once per
    # row (N+1 on every ledger page).
    student_id = serializers.IntegerField(read_only=True)
    # An adjustment's amount is stored absolute; its sign lives on the
    # BalanceAdjustment audit row. The family history annotates it (one
    # subquery) so a debit no longer reads as a «+» credit.
    adjustment_amount = serializers.SerializerMethodField()

    class Meta:
        model = CafeteriaTransaction
        fields = [
            'id', 'student_id', 'transaction_type', 'amount', 'description',
            'items', 'balance_after', 'date', 'loyverse_receipt_id', 'applied',
            'adjustment_amount',
        ]

    def get_adjustment_amount(self, obj):
        value = getattr(obj, 'adjustment_amount', None)
        return None if value is None else f'{value:.2f}'


class TopUpRequestSerializer(serializers.ModelSerializer):
    # The model DecimalField has no validators, so without this floor a parent
    # could POST amount=0 or a NEGATIVE value; a later admin "apply" would then
    # DEBIT the child's balance (add_points_to_customer(points<0)). Match the
    # payment-initiation floor and add a sane ceiling against fat-finger typos.
    # Match parent UI copy: mínimo $20 for every account (test accounts too)
    # · máximo ``topup_max_amount()`` ($1,000, school 2026-11-22).
    amount = serializers.DecimalField(
        max_digits=10, decimal_places=2,
        min_value=TOPUP_MIN_AMOUNT,
        error_messages={'min_value': f'El monto mínimo por recarga es ${TOPUP_MIN_AMOUNT:.0f}.'})

    def validate_amount(self, value):
        top = topup_max_amount()
        if value > top:
            raise serializers.ValidationError(f'El monto máximo por recarga es ${top:,.0f}.')
        return value

    class Meta:
        model = TopUpRequest
        fields = ['id', 'student', 'amount', 'method', 'status', 'created_at', 'processed_at',
                  'apply_due_at', 'applied_at']
        read_only_fields = ['status', 'created_at', 'processed_at', 'apply_due_at', 'applied_at']


class TopUpLogSerializer(serializers.ModelSerializer):
    """A deposit-log row: a ``TopUpRequest`` enriched with student + payment info.

    Used by the admin deposits log (spec §5). The gateway/payment fields are pulled
    from the linked online ``Payment`` (via ``related_topup``) when one exists;
    office (cash) top-ups leave them blank.
    """
    student_id   = serializers.IntegerField(source='student.id', read_only=True)
    student_name = serializers.CharField(source='student.user.full_name', read_only=True)
    student_code = serializers.CharField(source='student.student_id', read_only=True)
    # «Personal» tag on staff cafetería accounts (2026-11-18).
    student_tipo = serializers.CharField(source='student.tipo', read_only=True)
    method_display = serializers.CharField(source='get_method_display', read_only=True)
    status_display = serializers.CharField(source='get_status_display', read_only=True)
    gateway        = serializers.SerializerMethodField()
    payment_status = serializers.SerializerMethodField()
    gateway_tx_id  = serializers.SerializerMethodField()
    payment_id     = serializers.SerializerMethodField()
    banorte        = serializers.SerializerMethodField()
    needs_pos_load = serializers.SerializerMethodField()
    needs_pos_unload = serializers.SerializerMethodField()
    pos_loaded_by_name = serializers.CharField(
        source='pos_loaded_by.full_name', read_only=True, default='')
    pos_unloaded_by_name = serializers.CharField(
        source='pos_unloaded_by.full_name', read_only=True, default='')
    applied_by_name = serializers.CharField(
        source='applied_by.full_name', read_only=True, default='')
    applied_via_display = serializers.CharField(
        source='get_applied_via_display', read_only=True)
    loyverse_push_state_display = serializers.CharField(
        source='get_loyverse_push_state_display', read_only=True)
    loyverse_auto = serializers.SerializerMethodField()
    needs_apply = serializers.SerializerMethodField()
    apply_overdue = serializers.SerializerMethodField()
    payer = serializers.SerializerMethodField()
    loyverse_code = serializers.SerializerMethodField()
    loyverse_points = serializers.SerializerMethodField()
    wallet_balance = serializers.SerializerMethodField()
    # cafeteria.hand_loads: «Encontrada en Loyverse», and an anonymous POS
    # recarga that may be this same money (the console asks before «Aplicar»).
    found_in_loyverse = serializers.SerializerMethodField()
    pos_mirror = serializers.SerializerMethodField()

    class Meta:
        model = TopUpRequest
        fields = [
            'id', 'student_id', 'student_name', 'student_code', 'student_tipo', 'amount',
            'method', 'method_display', 'status', 'status_display',
            'gateway', 'payment_status', 'gateway_tx_id', 'payment_id', 'banorte',
            'created_at', 'processed_at',
            'pos_loaded_at', 'pos_loaded_by_name', 'needs_pos_load',
            'pos_unload_needed_at', 'pos_unloaded_at', 'pos_unloaded_by_name',
            'needs_pos_unload',
            'apply_due_at', 'applied_at', 'applied_via', 'applied_via_display',
            'applied_by_name', 'needs_apply', 'apply_overdue',
            'loyverse_code', 'loyverse_points', 'wallet_balance', 'payer',
            'loyverse_push_state', 'loyverse_push_state_display', 'loyverse_push_note',
            'loyverse_push_at', 'loyverse_auto', 'found_in_loyverse', 'pos_mirror',
        ]

    def get_found_in_loyverse(self, obj):
        return (obj.status == TopUpRequest.Status.COMPLETED
                and obj.applied_via == TopUpRequest.AppliedVia.POS_SYNC)

    def get_pos_mirror(self, obj):
        """Filled by the list view for the page in one query
        (``hand_loads.pos_mirror_map``); ``None`` elsewhere."""
        return (self.context.get('pos_mirrors') or {}).get(obj.pk)

    def get_payer(self, obj):
        """The account that paid a card top-up, and when (``None`` for cash)."""
        p = self._payment(obj)
        if p is None or p.user_id is None:
            return None
        user = p.user
        checkout = p.banorte_checkout()
        return {
            'name': user.full_name,
            'email': user.email,
            'phone': user.whatsapp,
            'paid_at': p.completed_at or p.created_at,
            'card_brand': checkout.marca_tarjeta if checkout else '',
        }

    def get_loyverse_auto(self, obj):
        """The app will write this PAID top-up into Loyverse by itself
        (``loyverse_push``): staff must not type it into the POS. No query
        when the push is off (the payment and its Banorte row are prefetched)."""
        from apps.cafeteria import loyverse_push

        if obj.status != TopUpRequest.Status.PAID or not loyverse_push.is_enabled():
            return False
        if not obj.student.loyverse_id:
            return False
        return loyverse_push.ineligible_reason(self._payment(obj), obj) == ''

    def get_needs_apply(self, obj):
        if obj.method != TopUpRequest.Method.ONLINE or obj.status != TopUpRequest.Status.PAID:
            return False
        from apps.payments.models import Payment
        p = self._payment(obj)
        return p is not None and p.status == Payment.Status.SUCCESS

    def get_apply_overdue(self, obj):
        return bool(self.get_needs_apply(obj) and obj.apply_due_at
                    and obj.apply_due_at <= timezone.now())

    @staticmethod
    def _related(obj, name):
        # Reverse one-to-ones raise when absent, even after select_related.
        try:
            return getattr(obj.student, name)
        except Exception:  # noqa: BLE001 — RelatedObjectDoesNotExist
            return None

    def get_loyverse_code(self, obj):
        profile = self._related(obj, 'loyverse_profile')
        return profile.customer_code if profile else ''

    def get_loyverse_points(self, obj):
        """Loyverse points from the last sync snapshot (the queue's "¿ya se cargó?")."""
        profile = self._related(obj, 'loyverse_profile')
        return f'{profile.total_points:.2f}' if profile else None

    def get_wallet_balance(self, obj):
        cb = self._related(obj, 'cafeteria_balance')
        return f'{cb.balance:.2f}' if cb else None

    def get_needs_pos_load(self, obj):
        if not (
            obj.method == TopUpRequest.Method.ONLINE
            and obj.status == TopUpRequest.Status.COMPLETED
            and obj.pos_loaded_at is None
        ):
            return False
        # Refunded before POS load: do not ask staff to credit Loyverse. A
        # Payworks simulation (AUT) moved no money: never load it either.
        from apps.payments.models import Payment
        p = self._payment(obj)
        if p is not None and (p.status == Payment.Status.REFUNDED or p.is_simulation()):
            return False
        return True

    def get_needs_pos_unload(self, obj):
        return (
            obj.pos_unload_needed_at is not None
            and obj.pos_unloaded_at is None
        )

    def _payment(self, obj):
        # ``payments`` is the reverse accessor of Payment.related_topup. Read
        # via .all() so the view's ordered Prefetch is honoured (an .order_by()
        # here would discard the prefetch cache and re-query per row).
        # Several children, one card payment (D3): the shared ``group_payment``.
        if not hasattr(obj, '_cached_payment'):
            from apps.cafeteria.services import topup_card_payment

            obj._cached_payment = topup_card_payment(obj)
        return obj._cached_payment

    def get_gateway(self, obj):
        p = self._payment(obj)
        return p.gateway if p else ''

    def get_payment_status(self, obj):
        p = self._payment(obj)
        return p.status if p else ''

    def get_gateway_tx_id(self, obj):
        p = self._payment(obj)
        return (p.gateway_tx_id or '') if p else ''

    def get_payment_id(self, obj):
        p = self._payment(obj)
        return p.pk if p else None

    def get_banorte(self, obj):
        """What staff need to find the operation in MultiCobros (or ``None``).

        Staff-only (admin deposit log): includes Payworks' raw answer
        (``codigo_payw``, ``texto``) and our ``last_error``.
        """
        from apps.payments.multicobros import can_reconcile, review_reason

        p = self._payment(obj)
        checkout = p.banorte_checkout() if p else None
        if checkout is None:
            return None
        return {
            'control_number': checkout.control_number,
            # One charge for several children (D3): MultiCobros shows the
            # whole charge; ``amount`` of the row is this child's part.
            'charge_amount': f'{p.amount:.2f}',
            'several_children': obj.group_payment_id is not None and obj.group_payment_id == p.pk,
            'created_at': checkout.created_at,
            'referencia': checkout.referencia,
            'codigo_aut': checkout.codigo_aut,
            'resultado': checkout.resultado_payw,
            'resultado_label': (
                checkout.get_resultado_payw_display() if checkout.resultado_payw else ''),
            'codigo_payw': checkout.codigo_payw,
            'texto': checkout.texto,
            'last_error': checkout.last_error,
            'status_3d': checkout.status_3d,
            'mode': checkout.mode,
            'simulation': not checkout.is_live,
            'marca_tarjeta': checkout.marca_tarjeta,
            'verified_at': checkout.verified_at,
            'verified_by_name': checkout.verified_by.full_name if checkout.verified_by_id else '',
            'needs_verification': checkout.needs_verification,
            'failure_reason': p.failure_reason(),
            'failure_label': p.failure_label(),
            'review_reason': review_reason(p, checkout) or '',
            'can_reconcile': can_reconcile(p),
        }


class BalanceAdjustmentSerializer(serializers.ModelSerializer):
    admin_name    = serializers.CharField(source='admin.full_name', read_only=True, default='')
    kind_display  = serializers.CharField(source='get_kind_display', read_only=True)

    class Meta:
        model = BalanceAdjustment
        fields = [
            'id', 'kind', 'kind_display', 'amount', 'reason', 'balance_after',
            'admin_name', 'transaction', 'source_transaction', 'created_at',
        ]


def low_balance_threshold_max() -> Decimal:
    """The highest saldo-bajo alert level: the largest single top-up
    (``topup_max_amount()``, $1,000). Above it one top-up from zero could not
    lift the wallet over the alert, so it would warn after every recarga
    (QA 2026-11-24 found $99,999 accepted)."""
    return topup_max_amount()


def threshold_max_message(top: Decimal) -> str:
    return f'El monto máximo de la alerta es ${top:,.0f}.'


class LowBalanceThresholdSerializer(serializers.Serializer):
    """Validates a low-balance (saldo bajo) warning level: $0 to
    ``low_balance_threshold_max()``. Only the threshold endpoints use it, so a
    wallet that already holds a higher level keeps it until someone changes it."""
    threshold = serializers.DecimalField(
        max_digits=8, decimal_places=2,
        min_value=Decimal('0.00'), max_value=Decimal('100000.00'))

    def validate_threshold(self, value):
        top = low_balance_threshold_max()
        if value > top:
            raise serializers.ValidationError(threshold_max_message(top))
        return value


MSG_DAILY_OVER_WEEKLY = 'El límite diario no puede ser mayor que el semanal.'


class SpendLimitsSerializer(serializers.Serializer):
    """Validates a family-set daily/weekly cafeteria spend budget (F13).

    Both fields are optional; 0 disables that cap. Either may be sent alone so a
    parent can set just a daily or just a weekly limit. When both caps end up
    set, the daily one may not exceed the weekly one; a field not sent keeps the
    wallet's current value (``context['balance']``) for that comparison.
    """
    daily_spend_limit = serializers.DecimalField(
        max_digits=8, decimal_places=2, required=False,
        min_value=Decimal('0.00'), max_value=Decimal('100000.00'))
    weekly_spend_limit = serializers.DecimalField(
        max_digits=8, decimal_places=2, required=False,
        min_value=Decimal('0.00'), max_value=Decimal('100000.00'))

    def validate(self, attrs):
        if 'daily_spend_limit' not in attrs and 'weekly_spend_limit' not in attrs:
            raise serializers.ValidationError(
                'Envíe daily_spend_limit y/o weekly_spend_limit.')
        balance = self.context.get('balance')

        def resulting(field):
            if field in attrs:
                return attrs[field]
            return getattr(balance, field, None) or Decimal('0')

        daily, weekly = resulting('daily_spend_limit'), resulting('weekly_spend_limit')
        if daily > 0 and weekly > 0 and daily > weekly:
            # On the field the person sent (the daily one when both came).
            field = 'daily_spend_limit' if 'daily_spend_limit' in attrs else 'weekly_spend_limit'
            raise serializers.ValidationError({field: [MSG_DAILY_OVER_WEEKLY]})
        return attrs


class AdjustmentInputSerializer(serializers.Serializer):
    """Validates a manual adjustment request (signed amount + reason).

    ``request_id`` (optional, client-generated once per dialog opening) is the
    idempotency key: a double click or a client retry of the same request is
    applied once (the ledger stores it as ``adjust-tx-req-<request_id>``).
    """
    amount = serializers.DecimalField(max_digits=10, decimal_places=2)
    reason = serializers.CharField(max_length=500)
    request_id = serializers.RegexField(r'^[A-Za-z0-9-]{8,64}$', required=False, allow_blank=True, default='')

    # A manual correction never comes close to this (the largest real ones are
    # around $9,000); it stops a typo from minting an absurd balance.
    MAX_ABS_AMOUNT = Decimal('100000.00')

    def validate_amount(self, value):
        if value == 0:
            raise serializers.ValidationError('El monto no puede ser cero.')
        if abs(value) > self.MAX_ABS_AMOUNT:
            raise serializers.ValidationError(
                'El monto de un ajuste no puede pasar de $100,000.00 (a favor o en contra).')
        return value


class RefundInputSerializer(serializers.Serializer):
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')
    # Reversing a card top-up only moves the wallet: staff confirm they already
    # refunded the charge in MultiCobros (Banorte). Required for real card payments.
    bank_refund_confirmed = serializers.BooleanField(required=False, default=False)
