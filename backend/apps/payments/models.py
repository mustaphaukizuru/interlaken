"""
payments/models.py — online gateway transactions (cafetería top-ups).

The app only sells cafetería wallet top-ups; tuition (colegiatura) and
enrollment (inscripción) are NOT billed through the app. Rows are created by
the top-up flow and settled from Banorte's encrypted checkout result (see
``BanorteCheckout``), never by hand in the admin.

Banorte is the only payment gateway (decision 2026-10-13).
"""
import re

from django.core.exceptions import ObjectDoesNotExist
from django.db import models
from django.utils import timezone

from apps.accounts.models import User
from apps.core.fields import EncryptedTextField

# Why a FAILED payment failed, shown to staff and families instead of a bare
# "Fallido" (keys are the API's ``failure_reason``).
FAILURE_LABELS = {
    'cancelled': 'Cancelado por el usuario',
    'expired': 'Expirado',
    'superseded': 'Reemplazado por otro intento',
    'declined': 'Rechazado por el banco',
    # The school's afiliación accepts Visa and Mastercard only (no Amex).
    'card_not_accepted': 'Tarjeta no aceptada (American Express)',
    'bank_timeout': 'Sin respuesta del banco',
    'config_error': 'Error de configuración',
    # Closed by staff («No aparece en MultiCobros») or by an uploaded report
    # that covers the attempt's date plus 2 bank days without it (D4).
    'not_found': 'No cobrado (no aparece en MultiCobros)',
    # Banorte's window stopped at 3-D Secure (``status3D`` other than 200, no
    # Payworks result): the charge never went to Payworks (manual v1.8,
    # Anexo D, pp. 38-39; ``gateways.banorte.STATUS_3D_OUTCOMES``).
    'auth_3ds': 'Autenticación 3-D Secure no completada',
    'card_invalid': 'Tarjeta no válida o vencida',
    'billing_incomplete': 'Faltan datos del titular de la tarjeta',
    # Banorte's window answered ``operationError`` WITHOUT «Revise parámetros de
    # envío»: Banorte could not run the operation right now («Por el momento no
    # se pudo realizar la operación. Intente más tarde», seen 2026-12-07 after
    # the window sat open 35 minutes). Temporary and on Banorte's side: nothing
    # charged, the next attempt was approved. Not a set-up error.
    'bank_unavailable': 'Banorte no pudo procesar el pago en ese momento',
}
# ``operationError`` texts that mean OUR request was wrong (a set-up error the
# admins must fix), as opposed to Banorte being temporarily unable to operate.
_PARAMS_ERROR_RE = re.compile(r'revise\s+par[aá]metros|\bel\s+campo\b', re.I)


def is_params_error(message) -> bool:
    """True when Banorte's ``operationError`` text blames the request we sent."""
    return bool(_PARAMS_ERROR_RE.search(str(message or '')))


_STAGE_REASONS = {
    'cancel': 'cancelled',
    'expire': 'expired',
    'supersede': 'superseded',
    'create_checkout': 'config_error',
    'bank_timeout': 'bank_timeout',
    'not_found': 'not_found',
    # An uploaded MultiCobros report shows the attempt declined (D4).
    'mc_declined': 'declined',
    # 3-D Secure stopped the attempt before Payworks (the stage is the reason).
    'auth_3ds': 'auth_3ds',
    'card_invalid': 'card_invalid',
    'billing_incomplete': 'billing_incomplete',
    'bank_unavailable': 'bank_unavailable',
}

# What the family can do after a failed payment (``Payment.retry_hint``, the
# return page's «Intentar de nuevo»). A hint, never a rule: a new attempt is
# always a new payment the family starts.
#
# - ``try_again``: nothing was charged; the same card may be used again.
# - ``another_card``: the bank or 3-D Secure refused this card.
# - ``visa_or_mastercard``: the school takes Visa and Mastercard only.
# - ``check_billing``: correct the cardholder data, then try again.
# - ``check_statement``: Banorte never answered, so the card may have been
#   charged; the school checks MultiCobros. Do not pay again before that.
# - ``try_later``: a problem on the school's side; card payments may be down.
# - ``one_payment_for_siblings``: declined right after an approved payment of
#   the same amount by the same person (Banorte's duplicate rule, owner points
#   2026-12-01 D3): pay for several children in one payment.
RETRY_HINTS = {
    'cancelled': 'try_again',
    'expired': 'check_statement',
    'superseded': 'check_statement',
    'declined': 'another_card',
    'card_not_accepted': 'visa_or_mastercard',
    'bank_timeout': 'check_statement',
    'config_error': 'try_later',
    'not_found': 'try_again',
    'auth_3ds': 'another_card',
    'card_invalid': 'another_card',
    'billing_incomplete': 'check_billing',
    # Banorte could not operate for a moment: the same card works a minute later.
    'bank_unavailable': 'try_again',
}
# «Same amount, minutes apart»: how far back an approval makes a decline look
# like Banorte's duplicate rule.
SIBLING_DUPLICATE_WINDOW_MINUTES = 30


def is_amex(brand) -> bool:
    """Payworks ``marcaTarjeta`` of an American Express card."""
    brand = str(brand or '').upper().replace(' ', '')
    return 'AMEX' in brand or 'AMERICAN' in brand


def failure_reason_for(stage, resultado_payw) -> str:
    """``FAILURE_LABELS`` key of a FAILED payment from its stage and Payworks result.

    Local stages win; a bank answer without a stage is a decline, except
    Payworks R (rejected: merchant set-up, e.g. PAYW-3008 unknown terminal) and
    E (Banorte internal error), which never reached the card issuer.
    """
    if stage and stage in _STAGE_REASONS:
        return _STAGE_REASONS[stage]
    if resultado_payw in ('R', 'E'):
        return 'config_error'
    return 'declined'


class Payment(models.Model):
    class Status(models.TextChoices):
        PENDING   = 'pending',   'Pendiente'
        PROCESSING= 'processing','Procesando'
        SUCCESS   = 'success',   'Exitoso'
        FAILED    = 'failed',    'Fallido'
        REFUNDED  = 'refunded',  'Devuelto'

    class Type(models.TextChoices):
        CAFETERIA  = 'cafeteria',  'Recarga Cafetería'
        # Legacy bucket: pre-existing rows of retired types were folded here by
        # migration 0004; no new flow creates it.
        OTHER      = 'other',      'Otro'

    class Gateway(models.TextChoices):
        BANORTE         = 'banorte',         'Banorte'
        # Retired 2026-10-13: Banorte is the only gateway. The value stays so
        # historical rows keep a readable label; nothing creates it any more.
        GLOBAL_PAYMENTS = 'global_payments', 'Global Payments (retirado)'

    user          = models.ForeignKey(User, on_delete=models.SET_NULL, null=True,
                                      related_name='payments')
    payment_type  = models.CharField(max_length=20, choices=Type.choices)
    amount        = models.DecimalField(max_digits=12, decimal_places=2)
    currency      = models.CharField(max_length=3, default='MXN')
    status        = models.CharField(max_length=20, choices=Status.choices, default=Status.PENDING)
    description   = models.CharField(max_length=255, blank=True)

    # Links a cafeteria top-up payment back to its TopUpRequest (spec §2.2). The
    # settlement uses this to credit the right student's local ledger on success.
    related_topup = models.ForeignKey('cafeteria.TopUpRequest', on_delete=models.SET_NULL,
                                      null=True, blank=True, related_name='payments')

    # Gateway fields
    gateway       = models.CharField(max_length=50, choices=Gateway.choices,
                                     default=Gateway.BANORTE)
    gateway_tx_id = models.CharField(max_length=255, blank=True, unique=True, null=True)
    gateway_ref   = models.CharField(max_length=255, blank=True)
    gateway_raw   = models.JSONField(default=dict, blank=True)  # Full gateway response

    # ``Idempotency-Key`` header of the request that started this payment,
    # scoped to the caller (``<user id>:<uuid>``). Unique: a replayed start
    # (double tap, network retry) can never create a second payment, and its
    # control number is never handed out twice (``payments.idempotency``).
    idempotency_key = models.CharField(max_length=64, null=True, blank=True, unique=True)

    # Timestamps
    created_at    = models.DateTimeField(default=timezone.now)
    updated_at    = models.DateTimeField(auto_now=True)
    completed_at  = models.DateTimeField(null=True, blank=True)

    class Meta:
        verbose_name = 'Pago'
        verbose_name_plural = 'Pagos'
        ordering = ['-created_at']
        indexes = [
            models.Index(fields=['status', 'created_at']),
            models.Index(fields=['status', 'completed_at']),
            models.Index(fields=['user', '-created_at']),
            models.Index(fields=['payment_type', 'status']),
            # Admin pagos list and summary by date range (Data Ops Phase 1).
            models.Index(fields=['created_at'], name='pay_payment_created'),
        ]

    def __str__(self):
        return f'{self.get_payment_type_display()} — ${self.amount} {self.currency} ({self.status})'

    # «Reintento seguro» (payments/retry.py): the payment this one retries and
    # whether the portal started it by itself. Kept in ``gateway_raw`` (no
    # migration), which every settlement rewrites, so ``save`` puts the link
    # back whenever a new ``gateway_raw`` lacks it.
    RETRY_LINK_KEYS = ('retry_of', 'auto_retry')

    @classmethod
    def from_db(cls, db, field_names, values, *args, **kwargs):
        instance = super().from_db(db, field_names, values, *args, **kwargs)
        instance._remember_retry_link()
        return instance

    def _remember_retry_link(self):
        raw = self.__dict__.get('gateway_raw')
        self._retry_link = {k: raw[k] for k in self.RETRY_LINK_KEYS if isinstance(raw, dict) and k in raw}

    def save(self, *args, **kwargs):
        link = getattr(self, '_retry_link', None)
        if link:
            raw = self.gateway_raw if isinstance(self.gateway_raw, dict) else {}
            missing = {k: v for k, v in link.items() if k not in raw}
            if missing:
                self.gateway_raw = {**raw, **missing}
        super().save(*args, **kwargs)
        self._remember_retry_link()

    @property
    def retry_of_id(self) -> int | None:
        raw = self.gateway_raw if isinstance(self.gateway_raw, dict) else {}
        value = raw.get('retry_of')
        return value if isinstance(value, int) and value > 0 else None

    @property
    def is_auto_retry(self) -> bool:
        raw = self.gateway_raw if isinstance(self.gateway_raw, dict) else {}
        return raw.get('auto_retry') is True

    def mark_success(self, gateway_tx_id, raw_response=None):
        self.status = self.Status.SUCCESS
        self.gateway_tx_id = gateway_tx_id
        self.gateway_raw = raw_response or {}
        self.completed_at = timezone.now()
        self.save()

    # Local soft-fails: the checkout may still complete after expire/supersede,
    # never started (create_checkout), was cancelled in the lightbox before a
    # result (cancel), the bank timed out (bank_timeout), or MultiCobros shows
    # no charge: staff or an uploaded report found no such operation
    # (not_found) or the report shows it declined (mc_declined). Both are
    # closed for staff, but a genuine late approval is still credited.
    # Distinct from a bank DECLINED result received from the browser, which is
    # final.
    # 3-D Secure stops (auth_3ds, card_invalid, billing_incomplete) charged
    # nothing either; soft like a cancel, so a genuine approval is credited.
    # bank_unavailable: Banorte could not run the operation at that moment.
    SOFT_FAIL_STAGES = frozenset({
        'expire', 'supersede', 'create_checkout', 'cancel', 'bank_timeout', 'not_found',
        'mc_declined', 'auth_3ds', 'card_invalid', 'billing_incomplete', 'bank_unavailable'})

    FAILURE_LABELS = FAILURE_LABELS

    def mark_failed(self, error='', stage=''):
        """Mark the payment failed, preserving the error for reconciliation.

        Used when a gateway call fails during checkout creation so we never leave
        an unreachable PENDING row (no hosted-page URL was ever issued), and when
        local expiry/supersede clears an open session.
        """
        self.status = self.Status.FAILED
        raw = dict(self.gateway_raw or {})
        raw['error'] = str(error)
        if stage:
            raw['stage'] = stage
        self.gateway_raw = raw
        self.save(update_fields=['status', 'gateway_raw', 'updated_at'])

    def is_soft_failed(self) -> bool:
        """True when FAILED only by local expiry/supersede/checkout abort.

        A soft-failed payment may still receive a late SUCCESS result if the
        parent completes an abandoned or superseded hosted-payment page.
        """
        if self.status != self.Status.FAILED:
            return False
        raw = self.gateway_raw if isinstance(self.gateway_raw, dict) else {}
        return raw.get('stage') in self.SOFT_FAIL_STAGES

    def failure_stage(self) -> str:
        raw = self.gateway_raw if isinstance(self.gateway_raw, dict) else {}
        return str(raw.get('stage') or '')

    def failure_reason(self) -> str:
        """Key of ``FAILURE_LABELS`` for a FAILED payment, ``''`` otherwise."""
        if self.status != self.Status.FAILED:
            return ''
        stage = self.failure_stage()
        if stage == 'create_checkout':
            # Until 2026-12-07 every ``operationError`` was stored under this
            # stage. One that does not blame our request was Banorte being
            # temporarily unable to operate, not a set-up error: read it so.
            banorte = self.gateway_raw.get('banorte') if isinstance(self.gateway_raw, dict) else None
            message = str(banorte.get('message') or '') if isinstance(banorte, dict) else ''
            if message.lower().startswith('operationerror') and not is_params_error(message):
                return 'bank_unavailable'
        if stage in _STAGE_REASONS:
            return _STAGE_REASONS[stage]
        checkout = self.banorte_checkout()
        reason = failure_reason_for(stage, checkout.resultado_payw if checkout else '')
        if reason in ('declined', 'config_error') and checkout is not None \
                and is_amex(checkout.marca_tarjeta):
            return 'card_not_accepted'
        return reason

    def failure_label(self) -> str:
        return self.FAILURE_LABELS.get(self.failure_reason(), '')

    def retry_hint(self, *, look_for_siblings: bool = False) -> str:
        """What the family can do next (``RETRY_HINTS``), ``''`` unless FAILED.

        ``look_for_siblings`` (one extra query, for a single payment only, never
        a list): a decline right after an approved payment of the same amount
        by the same person reads ``one_payment_for_siblings``.
        """
        reason = self.failure_reason()
        hint = RETRY_HINTS.get(reason, '')
        if reason == 'declined' and look_for_siblings and self.user_id:
            from datetime import timedelta

            since = self.created_at - timedelta(minutes=SIBLING_DUPLICATE_WINDOW_MINUTES)
            twin = (Payment.objects.filter(
                        user_id=self.user_id, amount=self.amount,
                        status__in=[self.Status.SUCCESS, self.Status.REFUNDED],
                        created_at__gte=since, created_at__lte=self.created_at)
                    .exclude(pk=self.pk).exists())
            if twin:
                return 'one_payment_for_siblings'
        return hint

    def banorte_checkout(self):
        """The ``BanorteCheckout`` of this payment, or ``None``."""
        try:
            return self.banorte
        except ObjectDoesNotExist:
            return None

    def needs_bank_verification(self) -> bool:
        """A real Banorte approval staff have not yet matched in MultiCobros."""
        checkout = self.banorte_checkout()
        return bool(checkout and checkout.needs_verification)

    def is_simulation(self) -> bool:
        """A Payworks simulation (AUT/DEC/RND): no money moved, never loaded into the POS."""
        checkout = self.banorte_checkout()
        return bool(checkout and not checkout.is_live)


class BanorteCheckout(models.Model):
    """One Banorte "Ventana de Comercio Electrónico" (VCE) attempt for a Payment.

    Holds what the encrypted flow needs server-side: the single-use control
    number sent to Payworks and the AES key material that decrypts Banorte's
    answer (encrypted at rest, wiped once the payment reaches a final state).
    The decrypted Payworks result is copied into typed columns for the admin
    and for the certification test matrix.

    ``verified_at`` records a staff check of the operation in MultiCobros. The
    result reaches us through the parent's browser and Banorte's cipher has no
    integrity check, so a browser-reported approval is credited to the local
    ledger but must be verified before the money is loaded into the POS.
    """

    class Result(models.TextChoices):
        # Payworks ``resultadoPayw`` values (manual v1.7, p. 12).
        APPROVED  = 'A', 'Aprobada'
        DECLINED  = 'D', 'Declinada'
        REJECTED  = 'R', 'Rechazada'
        TIMEOUT   = 'T', 'Sin respuesta del autorizador'
        NOT_SENT  = 'N', 'No enviada (3D Secure / Cybersource)'
        ERROR     = 'E', 'Error interno de Banorte'

    payment        = models.OneToOneField(Payment, on_delete=models.CASCADE,
                                          related_name='banorte')
    control_number = models.CharField(max_length=30, unique=True)
    # AUT/DEC/RND are Payworks simulations (no money moves); PRD is real.
    mode           = models.CharField(max_length=3)
    key_material   = EncryptedTextField(blank=True)
    cert_fingerprint = models.CharField(max_length=64, blank=True)
    created_at     = models.DateTimeField(default=timezone.now)

    # Last browser event and the decrypted Payworks result.
    event          = models.CharField(max_length=20, blank=True)
    result_at      = models.DateTimeField(null=True, blank=True)
    resultado_payw = models.CharField(max_length=1, blank=True, choices=Result.choices)
    referencia     = models.CharField(max_length=20, blank=True, db_index=True)
    codigo_aut     = models.CharField(max_length=10, blank=True)
    resultado_aut  = models.CharField(max_length=10, blank=True)
    codigo_payw    = models.CharField(max_length=12, blank=True)
    texto          = models.CharField(max_length=255, blank=True)
    banco_emisor   = models.CharField(max_length=40, blank=True)
    marca_tarjeta  = models.CharField(max_length=40, blank=True)
    tipo_tarjeta   = models.CharField(max_length=40, blank=True)
    fecha_rsp_cte  = models.CharField(max_length=30, blank=True)
    status_3d      = models.CharField(max_length=10, blank=True)
    eci            = models.CharField(max_length=5, blank=True)
    last_error     = models.CharField(max_length=255, blank=True)

    verified_at    = models.DateTimeField(null=True, blank=True)
    verified_by    = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True,
                                       related_name='verified_banorte_checkouts')

    class Meta:
        verbose_name = 'Operación Banorte'
        verbose_name_plural = 'Operaciones Banorte'
        ordering = ['-created_at']

    def __str__(self):
        return f'{self.control_number} ({self.resultado_payw or "sin resultado"})'

    @property
    def is_live(self) -> bool:
        return self.mode == 'PRD'

    @property
    def needs_verification(self) -> bool:
        """Approved real money that staff have not yet matched in MultiCobros."""
        return (self.resultado_payw == self.Result.APPROVED and self.is_live
                and self.verified_at is None)


# Cardholder data for Banorte/Cybersource lives in payments/billing.py.
from .billing import BillingProfile  # noqa: E402,F401
