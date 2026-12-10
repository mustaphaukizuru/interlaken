"""
Payments views: Banorte checkout results, staff verification, history.

Money only moves through ``payments.settlement`` (locked, idempotent). The
Banorte result arrives from the parent's browser, so the endpoint decides on
the server-side decryption of Banorte's ``data`` only (see
``gateways.banorte.interpret_result``) and a credited approval stays
*unverified* until staff match it in MultiCobros.
"""
import logging

from django.conf import settings
from django.db import transaction as db_transaction
from django.utils import timezone
from django.utils.decorators import method_decorator
from django.views.decorators.csrf import csrf_exempt
from rest_framework import generics, permissions, status
from rest_framework.parsers import MultiPartParser
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.exceptions import error_body
from apps.core.exporting import AdminExportMixin
from apps.core.listing import AdminListMixin, apply_date_range, day_start
from apps.core.matricula import search_key
from apps.core.ordering import apply_ordering
from apps.core.permissions import IsAdmin
from apps.core.ratelimit import ratelimit
from apps.core.throttling import SharedScopedRateThrottle

from .filters import (
    ADMIN_PAYMENT_ORDERING,
    ADMIN_PAYMENT_SEARCH_FIELDS,
    PAYMENT_EXPORT_SPEC,
    AdminPaymentFilterSet,
)
from .gateways.banorte import interpret_result
from .gateways.base import PaymentEvent
from .models import BanorteCheckout, Payment

# Re-exported: the verification lock lives with its rule in ``multicobros``.
from .multicobros import checkout_for_verify  # noqa: F401
from .serializers import AdminPaymentSerializer, PaymentInitiateSerializer, PaymentSerializer
from .settlement import settle

logger = logging.getLogger(__name__)

# The first meaningful value wins: a later ``onClosed`` (no 3D Secure status,
# no error) must not blank what the earlier callback reported.
_STICKY_CHECKOUT_FIELDS = frozenset({'status_3d', 'eci', 'last_error'})


class PaymentInitiateView(APIView):
    """POST /api/v1/payments/initiate/ — fail-closed for unlinked money types.

    Every ``payment_type`` is rejected: cafeteria must go through the top-up
    flow (``POST /cafeteria/topup/``) so an approval has a ledger to credit,
    and ``other`` would leave an orphan. The endpoint stays (throttled) for a
    future linked fee type.
    """
    permission_classes = [permissions.IsAuthenticated]
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'payment-initiate'

    def post(self, request):
        serializer = PaymentInitiateSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
        return Response(error_body('Use la recarga de cafetería desde el portal familiar.'),
                        status=status.HTTP_400_BAD_REQUEST)


class PaymentAvailabilityView(APIView):
    """GET /api/v1/payments/availability/ — ``{online, test_mode, certification, min_amount,
    topup_policy}``.

    The top-up form reads it to offer (or hide) card payment; the top-up
    endpoint enforces the same rule. ``min_amount`` is the same $20 for every
    account, test accounts included.
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        from apps.cafeteria.schedule import policy
        from apps.cafeteria.serializers import (
            TOPUP_MIN_AMOUNT,
            topup_group_max_amount,
            topup_max_amount,
        )

        from .gateways.banorte import online_payments_status

        return Response({**online_payments_status(request.user),
                         'min_amount': f'{TOPUP_MIN_AMOUNT:.2f}',
                         'max_amount': f'{topup_max_amount():.2f}',
                         # One card payment for several children: its total.
                         'group_max_amount': f'{topup_group_max_amount():.2f}',
                         # When a card top-up reaches the wallet (scheduled POS
                         # load) and the WhatsApp for same-day requests.
                         'topup_policy': policy()})


class BillingProfileView(APIView):
    """GET/PUT /api/v1/payments/billing-profile/ — the caller's saved cardholder data.

    Pre-fills the top-up wizard's "Titular de la tarjeta" step (Banorte /
    Cybersource requires it on every card payment). Only the account itself
    reads or writes it; ``states`` lists Banorte's 32 two-letter codes.
    """
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        from .billing import STATES, BillingProfile

        profile = BillingProfile.objects.filter(user=request.user).first()
        return Response({
            'data': profile.as_dict() if profile else {},
            'states': [{'code': code, 'name': name} for code, name in STATES.items()],
        })

    def put(self, request):
        from .billing import BillingProfile, CardholderSerializer

        holder = CardholderSerializer(data=request.data)
        holder.is_valid(raise_exception=True)
        BillingProfile.remember(request.user, dict(holder.validated_data))
        return Response({'data': BillingProfile.objects.get(user=request.user).as_dict()})


BANORTE_EVENTS = frozenset({'success', 'error', 'cancel', 'closed'})


@method_decorator(ratelimit('banorte-result', '30/m', key='ip', method='POST'), name='dispatch')
class BanorteResultView(APIView):
    """POST /api/v1/payments/banorte/result/ ``{payment_id, event, response}``

    The lightbox callbacks (``onSuccess``/``onError``/``onCancel``/``onClosed``)
    forward Banorte's raw response here. Only the payer's family (or an admin)
    may report on a payment. The decrypted Payworks result decides; anything
    that does not decrypt and match leaves the payment open for staff review.
    """
    permission_classes = [permissions.IsAuthenticated]

    def post(self, request):
        from .services import payments_visible_to

        event_name = str(request.data.get('event', '')).lower()
        if event_name not in BANORTE_EVENTS:
            return Response(error_body('Evento no válido.', code='invalid_event'), status=400)
        response = request.data.get('response') or {}
        if not isinstance(response, dict):
            return Response(error_body('Respuesta no válida.', code='invalid_response'), status=400)

        payment_id = str(request.data.get('payment_id', ''))
        payment = None
        if payment_id.isdigit():
            payment = (payments_visible_to(request.user)
                       .filter(pk=int(payment_id), gateway=Payment.Gateway.BANORTE).first())
        if payment is None:
            return Response(error_body('Pago no encontrado.', code='payment_not_found'), status=404)

        with db_transaction.atomic():
            checkout = (BanorteCheckout.objects.select_for_update()
                        .filter(payment=payment).first())
            if checkout is None:
                return Response(error_body('Pago no encontrado.', code='payment_not_found'),
                                status=404)
            payment.refresh_from_db(fields=['status', 'gateway_raw'])
            if _is_final(payment):
                # A replay (the frontend retries this POST, e.g. after
                # refreshing an expired access token): the answer was already
                # settled and its key wiped. Nothing is written, so the
                # original evidence stays as Banorte first reported it.
                logger.info('banorte result replay on final payment=%s event=%s user=%s',
                            payment.pk, event_name, request.user.pk)
                return Response(_result_body(payment, 'already_processed'))
            outcome = interpret_result(checkout, event_name, response)
            # A soft-failed payment only moves on a genuine approval; anything
            # else (the same cancel or error again, a late echo) is left
            # unwritten, so a replay changes nothing.
            if not (payment.status == Payment.Status.FAILED
                    and outcome.event.status != 'success'):
                for name, value in outcome.fields.items():
                    if name in _STICKY_CHECKOUT_FIELDS and (getattr(checkout, name) or not value):
                        continue
                    setattr(checkout, name, value)
                if outcome.event.status != 'pending':
                    checkout.result_at = timezone.now()
                checkout.save()

        if outcome.anomaly:
            logger.warning('banorte result not trusted payment=%s control=%s user=%s: %s',
                           payment.pk, checkout.control_number, request.user.pk, outcome.anomaly)
        if outcome.config_error:
            logger.error('banorte merchant configuration error payment=%s control=%s: %s',
                         payment.pk, checkout.control_number, outcome.config_error)
            try:
                from .ops_alerts import alert_config_error

                alert_config_error(checkout, outcome.config_error)
            except Exception:  # an alert must never fail the family's request
                logger.exception('banorte config-error alert failed payment=%s', payment.pk)
        if outcome.lightbox_error:
            logger.error('banorte window error payment=%s control=%s: %s',
                         payment.pk, checkout.control_number, outcome.lightbox_error)
            try:
                from .ops_alerts import alert_lightbox_error

                alert_lightbox_error(checkout, outcome.lightbox_error)
            except Exception:  # an alert must never fail the family's request
                logger.exception('banorte window-error alert failed payment=%s', payment.pk)

        http_status, body = settle(outcome.event, actor_label='system:banorte')

        payment.refresh_from_db()
        if _is_final(payment):
            # Final: the AES key is no longer needed. Soft failures keep it so a
            # late approval for the same control number can still be decrypted.
            BanorteCheckout.objects.filter(pk=checkout.pk).update(key_material='')

        return Response(_result_body(payment, body.get('detail', '')), status=http_status)


def _is_final(payment) -> bool:
    """Approved, refunded or failed for good (a bank decline): no Banorte
    answer can change it any more. Soft failures stay open for a late approval."""
    return payment.status in (Payment.Status.SUCCESS, Payment.Status.REFUNDED) or (
        payment.status == Payment.Status.FAILED and not payment.is_soft_failed())


def _result_body(payment, detail) -> dict:
    """The result endpoint's answer: the same shape for a first report and a replay."""
    return {'payment_id': payment.pk, 'status': payment.status,
            'failure_reason': payment.failure_reason(),
            'retry_hint': payment.retry_hint(look_for_siblings=True),
            'detail': detail}


class AdminBanorteVerifyView(APIView):
    """POST /api/v1/payments/admin/<pk>/banorte-verify/  ``{referencia, amount}``

    Staff confirm that the approved operation appears in MultiCobros: they
    search the número de control there and type back the referencia and the
    amount MultiCobros shows, which must match ours. Only a credited (SUCCESS)
    approval is verified, under a row lock. Required before an online top-up
    may be marked as loaded into the POS. Idempotent once verified.

    Once the verification has committed, a PAID top-up that Loyverse already
    shows is applied right away (``cafeteria.services.apply_after_verification``,
    the POS mirror's own path) instead of on the next sync. The response adds
    ``apply_state`` (``applied`` / ``waiting_verification`` / ``waiting_pos`` /
    ``pos_unknown`` / ``not_applicable``) and ``balance`` (the new wallet
    figure when applied).

    The rule itself is ``multicobros.verify_approval``, shared with «Subir
    reporte de MultiCobros» (``AdminMulticobrosUploadView``).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from django.http import Http404

        from .multicobros import VerifyError, apply_verified, forget_badges, verify_approval

        try:
            result = verify_approval(pk, referencia=request.data.get('referencia', ''),
                                     amount=request.data.get('amount', ''), actor=request.user)
        except VerifyError as exc:
            if exc.status == 404:
                raise Http404 from None
            return Response(error_body(str(exc), code=exc.code), status=exc.status)
        checkout, payment = result.checkout, result.payment
        # Committed: now the money may move. Outside the checkout lock, through
        # the POS mirror's own locks; a failure only leaves it for the next sync.
        applied = apply_verified(payment)
        forget_badges(request.user)
        return Response({
            'payment_id': pk,
            'verified_at': checkout.verified_at,
            'verified_by_name': checkout.verified_by.full_name if checkout.verified_by_id else '',
            **applied,
        })


class AdminMulticobrosUploadView(APIView):
    """POST /api/v1/payments/admin/multicobros-upload/  multipart ``file`` (+ ``dry_run``)

    «Subir reporte de MultiCobros»: the day's export from MultiCobros
    (Transacciones Payworks 2, ``.xlsx`` or ``.csv``, 2 MB / 5,000 rows). With
    ``dry_run`` (the default) it answers the preview: one outcome per file row
    plus the approvals the file does not list (see ``multicobros_report``).
    ``dry_run=0`` re-reads the same file and, each through the rule a person
    would use: verifies every ``verificar`` row (``multicobros.verify_approval``,
    «Verificar en MultiCobros») and applies them like the dialog
    (``apply_state`` per row); settles every ``por_conciliar`` row the file's
    values allow (``reconcile_approved``, «Conciliar»); and closes as not
    charged every ``no_cobrado`` attempt (``reconcile_not_charged``, owner points
    D4). What it cannot decide stays for «Conciliar con MultiCobros». The file is
    read in memory only and never stored or logged; the answer never carries
    card data (last 4 digits at most).
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'admin-import'
    parser_classes = [MultiPartParser]

    def post(self, request):
        from apps.core.exceptions import PayloadTooLarge
        from apps.core.importing import truthy

        from . import multicobros_report as mr
        from .multicobros import forget_badges

        try:
            length = int(request.META.get('CONTENT_LENGTH') or 0)
        except ValueError:
            length = 0
        if length > mr.MAX_BODY_BYTES:
            # Refused before the body is read: nothing of it is parsed or stored.
            raise PayloadTooLarge(detail='El archivo excede el límite de 2 MB.')
        # Memory only, never a temporary file (set before request.data is read).
        request._request.upload_handlers = [mr.MemoryOnlyUploadHandler(request._request)]
        upload = request.FILES.get('file')
        if upload is None:
            return Response(error_body(
                'Adjunte el reporte exportado de MultiCobros (.xlsx o .csv) en el campo «file».',
                code='file_required'), status=400)
        dry_run = truthy(request.data.get('dry_run'), True)
        try:
            rows = mr.parse_report(upload)
        except mr.ReportError as exc:
            return Response(error_body(str(exc), code=exc.code, **exc.extra), status=400)
        finally:
            upload.close()
        report = mr.analyze(rows)
        del rows
        if not dry_run:
            report = mr.commit(report, request.user)
            forget_badges(request.user)
        return Response(report.as_dict())


class AdminBanorteReconcileView(APIView):
    """POST /api/v1/payments/admin/<pk>/banorte-reconcile/

    "Conciliar con MultiCobros" for a pending or soft-failed Banorte payment:

    - ``{outcome: "approved", referencia, codigo_aut, amount, note?}``: MultiCobros
      shows it approved. Settled as a success (credits the wallet once, marked
      verified), so a later browser answer is a no-op.
    - ``{outcome: "not_found", note}``: not in MultiCobros. Closed for staff; a
      genuine late approval is still credited.

    See ``payments.multicobros``.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def post(self, request, pk):
        from .multicobros import ReconcileError, reconcile_approved, reconcile_not_found

        outcome = str(request.data.get('outcome', '')).strip()
        try:
            if outcome == 'approved':
                result = reconcile_approved(
                    pk,
                    referencia=request.data.get('referencia', ''),
                    codigo_aut=request.data.get('codigo_aut', ''),
                    amount=request.data.get('amount', ''),
                    note=request.data.get('note', ''),
                    actor=request.user,
                )
            elif outcome == 'not_found':
                result = reconcile_not_found(pk, note=request.data.get('note', ''),
                                             actor=request.user)
            else:
                return Response(error_body('Indique el resultado de la revisión.',
                                           code='invalid_outcome'), status=400)
        except ReconcileError as exc:
            return Response(error_body(str(exc), code=exc.code), status=exc.status)

        payment = (Payment.objects
                   .select_related('user', 'related_topup__student__user', 'banorte__verified_by')
                   .get(pk=result.payment.pk))
        return Response({'detail': result.detail,
                         'payment': AdminPaymentSerializer(payment).data})


def _sandbox_payments_enabled() -> bool:
    """Sandbox payment completion is DEV-ONLY (DEBUG or SQLITE_LOCAL)."""
    import os

    return bool(settings.DEBUG or os.getenv('SQLITE_LOCAL'))


@method_decorator(csrf_exempt, name='dispatch')
class SandboxCompleteView(APIView):
    """POST /api/v1/payments/sandbox/complete/ — DEV-ONLY.

    Lets the mock checkout page (``/pago/simulado``, used when no Banorte
    credentials are configured) finish the flow through the EXACT settlement
    path production uses. Returns 404 unless DEBUG/SQLITE_LOCAL.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        if not _sandbox_payments_enabled():
            return Response(error_body('No encontrado.', code='not_found'),
                            status=status.HTTP_404_NOT_FOUND)

        order_id = request.data.get('order_id')
        result = 'success' if request.data.get('result', 'success') == 'success' else 'failed'
        event = PaymentEvent(
            payment_id=order_id, status=result,
            transaction_id=f'SANDBOX-{order_id}',
            raw={'sandbox': True, 'result': result},
        )
        http_status, body = settle(event, actor_label='system:sandbox')
        return Response(body, status=http_status)


class PaymentDetailView(generics.RetrieveAPIView):
    """GET /api/v1/payments/<pk>/ — family-scoped (return-page polling).

    Everything «Intentar de nuevo» needs: ``student_id`` + ``amount`` (one
    child) or ``children[].student_id`` + ``children[].amount`` (several),
    ``failure_reason`` and ``retry_hint`` (here it may also read
    ``one_payment_for_siblings``, never on list rows)."""
    serializer_class = PaymentSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_serializer_context(self):
        return {**super().get_serializer_context(), 'look_for_siblings': True}

    def get_queryset(self):
        from .services import payments_visible_to
        return payments_visible_to(self.request.user).select_related(
            'related_topup__student__user', 'banorte').prefetch_related('group_topups__student__user')


# Columns the pagos tables can sort by (public key → ORM field).
PAYMENT_ORDERING = {
    'date': 'created_at',
    'amount': 'amount',
    'status': 'status',
    'gateway': 'gateway',
}


def _filtered_history(request):
    """Family-scoped payments with the Pagos page filters (BACKLOG P1-D3).

    ?status=  ?student=<profile id>  ?from=YYYY-MM-DD  ?to=YYYY-MM-DD
    """
    from django.db.models import Q

    from apps.cafeteria.models import TopUpRequest

    from .services import payments_visible_to

    qs = payments_visible_to(request.user).select_related(
        'related_topup__student__user', 'banorte').prefetch_related('group_topups__student__user')
    p = request.query_params
    if p.get('status') in Payment.Status.values:
        qs = qs.filter(status=p['status'])
    if p.get('student', '').isdigit():
        # Also a card payment for several children that includes this child (D3).
        student = int(p['student'])
        qs = qs.filter(Q(related_topup__student_id=student) | Q(pk__in=TopUpRequest.objects.filter(
            student_id=student, group_payment__isnull=False).values('group_payment_id')))
    # Aware bounds (invalid dates ignored) so the created_at index is usable.
    qs = apply_date_range(qs, 'created_at', p.get('from'), p.get('to'))
    return apply_ordering(qs, request, PAYMENT_ORDERING, '-created_at')


class PaymentHistoryView(generics.ListAPIView):
    """GET /api/v1/payments/history/ — family-scoped, filterable payment history."""
    serializer_class = PaymentSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_queryset(self):
        return _filtered_history(self.request)


class PaymentSummaryView(APIView):
    """GET /api/v1/payments/summary/ — header tiles for the Pagos page (P1-D2):
    month total, last successful top-up, pending count, per-child totals."""
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        from django.db.models import Count, Sum
        from django.utils import timezone

        from .services import payments_visible_to

        qs = payments_visible_to(request.user)
        now = timezone.localtime()
        month = qs.filter(status=Payment.Status.SUCCESS, created_at__year=now.year, created_at__month=now.month)
        last = qs.filter(status=Payment.Status.SUCCESS).order_by('-created_at').first()
        from apps.cafeteria.models import TopUpRequest

        per_child = (qs.filter(status=Payment.Status.SUCCESS, related_topup__isnull=False)
                     .values('related_topup__student_id', 'related_topup__student__user__first_name',
                             'related_topup__student__user__last_name')
                     .annotate(total=Sum('amount'), count=Count('id')).order_by('-total'))
        children: dict = {}
        for r in per_child:
            children[r['related_topup__student_id']] = {
                'student_id': r['related_topup__student_id'],
                'name': f"{r['related_topup__student__user__first_name']} {r['related_topup__student__user__last_name']}".strip(),
                'total': r['total'], 'count': r['count']}
        # A card payment for several children (D3): each child's own part.
        group_parts = (TopUpRequest.objects
                       .filter(group_payment__in=qs.filter(status=Payment.Status.SUCCESS,
                                                           related_topup__isnull=True))
                       .values('student_id', 'student__user__first_name', 'student__user__last_name')
                       .annotate(total=Sum('amount'), count=Count('id')))
        for r in group_parts:
            row = children.setdefault(r['student_id'], {
                'student_id': r['student_id'],
                'name': f"{r['student__user__first_name']} {r['student__user__last_name']}".strip(),
                'total': 0, 'count': 0})
            row['total'] += r['total']
            row['count'] += r['count']
        last = (qs.filter(pk=last.pk).select_related('related_topup__student__user', 'banorte')
                .prefetch_related('group_topups__student__user').first() if last else None)
        return Response({
            'month_total': str(month.aggregate(t=Sum('amount'))['t'] or 0),
            'month_count': month.count(),
            'pending_count': qs.filter(status__in=[Payment.Status.PENDING, Payment.Status.PROCESSING]).count(),
            'last_success': PaymentSerializer(last).data if last else None,
            'per_child': [
                {**row, 'total': f"{row['total']:.2f}"}
                for row in sorted(children.values(), key=lambda row: -row['total'])],
        })


class PaymentHistoryExportView(PaymentHistoryView):
    """GET /api/v1/payments/history/export/?fmt=csv|xlsx&status=&student=&from=&to=&ordering=

    The filtered family history (P1-D5) as a file. Subclasses the list so the
    family scoping, filters and ordering are shared (Data Ops Phase 9); capped
    at 10,000 rows (413 above; it used to truncate silently at 5,000),
    throttled under ``portal-export`` and audited with ``record_export``.
    """
    pagination_class = None
    throttle_classes = [SharedScopedRateThrottle]
    throttle_scope = 'portal-export'

    def list(self, request, *args, **kwargs):
        from apps.core.exporting import export_response

        from .portal_exports import FAMILY_EXPORT_FORMATS, FAMILY_PAYMENTS_EXPORT_SPEC

        return export_response(request, self.filter_queryset(self.get_queryset()),
                               FAMILY_PAYMENTS_EXPORT_SPEC, formats=FAMILY_EXPORT_FORMATS,
                               context='portal')


class AdminPaymentsView(AdminListMixin, generics.ListAPIView):
    """GET /api/v1/payments/admin/ — every gateway payment (BACKLOG P1-D9), on the
    Data Ops list contract (Phase 7).

    ``?q=`` student name / matrícula (``ci09932`` too), payer email or name,
    gateway references, description; filters ``status``, ``gateway``, ``type``,
    ``student``, ``from``/``to``; ordering ``date``, ``amount``, ``status``,
    ``gateway``, ``student`` (``-pk`` tiebreak); ``page_size`` up to 100. ``q`` also matches
    the Banorte número de control and referencia.
    Refunds and the MultiCobros reconciliation live in the cafetería console;
    otherwise payment state comes only from Banorte's settled result, so this
    page is the read-only ledger view.
    """
    admin_area = 'cafeteria'
    serializer_class = AdminPaymentSerializer
    search_fields = ADMIN_PAYMENT_SEARCH_FIELDS
    ordering = ADMIN_PAYMENT_ORDERING
    default_ordering = '-created_at'
    filterset_class = AdminPaymentFilterSet
    normalize_search_term = staticmethod(search_key)

    def get_queryset(self):
        return Payment.objects.select_related(
            'user', 'related_topup__student__user', 'banorte__verified_by'
        ).prefetch_related('group_topups__student__user')


class AdminPaymentsExportView(AdminExportMixin, AdminPaymentsView):
    """GET /api/v1/payments/admin/export/?fmt=csv|xlsx|pdf — the ledger view as a file.

    Same filters, ``q`` and ``ordering`` as the list (subclass, never
    duplicated), ``?ids=`` for the selected rows, audited via ``record_export``.
    """
    admin_area = 'cafeteria'
    export_spec = PAYMENT_EXPORT_SPEC


class AdminPaymentsSummaryView(APIView):
    """GET /api/v1/payments/admin/summary/?days=30 — totals by status and per-day series."""
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def get(self, request):
        from datetime import timedelta

        from django.db.models import Count, Sum
        from django.db.models.fields.json import KT
        from django.db.models.functions import TruncDate
        from django.utils import timezone

        from .models import failure_reason_for

        try:
            days = max(7, min(int(request.query_params.get('days', 30)), 365))
        except ValueError:
            days = 30
        since = timezone.localdate() - timedelta(days=days - 1)
        qs = Payment.objects.filter(created_at__gte=day_start(since))
        by_status = {
            r['status']: {'count': r['c'], 'total': str(r['t'] or 0)}
            for r in qs.values('status').annotate(c=Count('id'), t=Sum('amount'))
        }
        series = [
            {'date': r['d'].isoformat(), 'total': str(r['t'] or 0), 'count': r['c']}
            for r in (qs.filter(status=Payment.Status.SUCCESS).annotate(d=TruncDate('created_at'))
                      .values('d').annotate(t=Sum('amount'), c=Count('id')).order_by('d'))
        ]
        # FAILED split by cause: a cancelled, expired or superseded attempt is
        # not a bank rejection and must not inflate the "rechazados" tile.
        failed_by_reason = {}
        rows = (qs.filter(status=Payment.Status.FAILED)
                .annotate(stage=KT('gateway_raw__stage'))
                .values('stage', 'banorte__resultado_payw').annotate(c=Count('id')))
        for r in rows:
            reason = failure_reason_for(r['stage'], r['banorte__resultado_payw'])
            failed_by_reason[reason] = failed_by_reason.get(reason, 0) + r['c']
        return Response({'days': days, 'since': since.isoformat(), 'by_status': by_status, 'series': series,
                         'failed_by_reason': failed_by_reason,
                         'stuck_pending': Payment.objects.filter(
                             status__in=[Payment.Status.PENDING, Payment.Status.PROCESSING],
                             created_at__lt=timezone.now() - timedelta(hours=24)).count()})


class AdminPaymentsHealthView(APIView):
    """GET /api/v1/payments/admin/health/, «Salud de pagos»: are card payments
    healthy right now? Read-only (``payments.health.snapshot``).

    For the last 24 hours and the last 7 days: attempts, approved, failed,
    abandoned, still open, approval rate, failures by reason (``FAILURE_LABELS``)
    and automatic retries. Plus the last approved payment, payments open for
    more than an hour, the days left on the Banorte certificate, the last
    daily probe (``probe_banorte``) and the last configuration check
    (``check_banorte``), and one overall ``verdict``. Same access as the
    ledger and its summary: admins and «Cafetería y pagos» staff.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def get(self, request):
        from .health import snapshot

        return Response(snapshot())


class AdminPaymentAttemptsView(APIView):
    """GET /api/v1/payments/admin/attempts/?days=45 — how card payment attempts ended.

    The numbers behind the charts of the Pagos page: endings in plain groups,
    tries per family, attempts and approvals by week (``attempts.py``).
    Read-only, counts only: no name, no email, no folio.
    """
    admin_area = 'cafeteria'
    permission_classes = [IsAdmin]

    def get(self, request):
        from .attempts import attempts_report, clamp_days

        return Response(attempts_report(clamp_days(request.query_params.get('days'))))


class PaymentReceiptView(APIView):
    """GET /api/v1/payments/<pk>/receipt/ — comprobante PDF of a successful or refunded
    payment (BACKLOG P1-D4). Family-scoped like the detail view; admins may fetch any."""
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request, pk):
        from django.http import HttpResponse
        from django.shortcuts import get_object_or_404

        from apps.core.exports import as_download
        from apps.core.pdf_document import receipt_pdf, short_datetime

        from .services import payments_visible_to

        p = get_object_or_404(payments_visible_to(request.user).select_related(
            'user', 'related_topup__student__user', 'banorte'), pk=pk)
        if p.status not in (Payment.Status.SUCCESS, Payment.Status.REFUNDED):
            return Response({'detail': 'Solo los pagos completados tienen comprobante.'}, status=409)
        topup = p.related_topup
        student = topup.student.user.full_name if topup else ''
        # One card payment for several children (D3): one line per child.
        from apps.cafeteria.models import TopUpRequest as _TopUp

        children = (list(_TopUp.objects.filter(group_payment=p).select_related('student__user')
                         .order_by('pk')) if topup is None else [])
        checkout = p.banorte_checkout()
        if checkout is not None and (checkout.referencia or checkout.codigo_aut):
            reference_lines = [
                f'Referencia bancaria: {checkout.referencia or "-"}',
                f'Código de autorización: {checkout.codigo_aut or "-"}',
                f'Número de control: {checkout.control_number}',
            ]
        else:
            reference_lines = [f'Referencia: {p.gateway_ref or p.gateway_tx_id or "-"}']
        apply_lines = []
        if topup is not None and p.status == Payment.Status.SUCCESS:
            from apps.cafeteria.models import TopUpRequest
            from apps.cafeteria.schedule import format_apply_at

            # The family sends this by WhatsApp to ask for a same-day load:
            # staff must see at a glance whether it is still waiting.
            if topup.status == TopUpRequest.Status.PAID and topup.apply_due_at:
                apply_lines = [f'Saldo: por aplicar ({format_apply_at(topup.apply_due_at)})']
            elif topup.applied_at:
                apply_lines = [f'Saldo: aplicado el {short_datetime(topup.applied_at)}']
        # One «Etiqueta: valor» pair per child (receipt_pdf's info block):
        # «Alumno 1: Ana López · $100.00 · aplicado el …».
        child_lines = []
        for n, child in enumerate(children, start=1):
            state = ''
            if p.status == Payment.Status.SUCCESS:
                from apps.cafeteria.schedule import format_apply_at

                if child.applied_at:
                    state = f' · aplicado el {short_datetime(child.applied_at)}'
                elif child.status == _TopUp.Status.PAID and child.apply_due_at:
                    state = f' · por aplicar ({format_apply_at(child.apply_due_at)})'
            child_lines.append(f'Alumno {n}: {child.student.user.full_name} · ${child.amount}{state}')
        if children:
            student = ', '.join(child.student.user.full_name for child in children)
        lines = [
            f'Folio: {p.id}',
            # «18 nov 2026, 13:47», Mexico City time (not «2026-11-18 13:47»).
            f'Fecha: {short_datetime(p.created_at)}',
            f'Estado: {p.get_status_display()}',
            *apply_lines,
            '',
            f'Concepto: {p.description or p.get_payment_type_display()}',
            f'Alumno: {student or "-"}',
            *child_lines,
            f'Pagó: {p.user.full_name if p.user else "-"} ({p.user.email if p.user else "-"})',
            '',
            f'Monto: ${p.amount} {p.currency}',
            f'Pasarela: {p.get_gateway_display()}',
            *reference_lines,
            '',
            'Este comprobante acredita una recarga de saldo de cafetería. No es un CFDI;',
            f'para facturación escriba a {getattr(settings, "BILLING_EMAIL", "")}.',
        ]
        paid = p.status == Payment.Status.SUCCESS
        pdf = receipt_pdf('Comprobante de pago', lines, subtitle='Portal de Familias',
                          status=('Pagado', 'success') if paid else (p.get_status_display(), 'neutral'))
        resp = HttpResponse(pdf, content_type='application/pdf')
        return as_download(resp, f'comprobante_{p.id}.pdf')
