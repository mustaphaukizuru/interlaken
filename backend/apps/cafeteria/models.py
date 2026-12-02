"""
cafeteria/models.py — Loyverse cafeteria integration & balance tracking.
1 Loyverse point = 1 MXN peso.
"""
from django.db import models
from django.utils import timezone

from apps.accounts.models import StudentProfile, User


class CafeteriaBalance(models.Model):
    """
    Cached balance from Loyverse loyalty points.
    Synced periodically via Loyverse API.
    """
    # PROTECT: the wallet balance is financial state; never cascade-delete it.
    student              = models.OneToOneField(
                               StudentProfile, on_delete=models.PROTECT,
                               related_name='cafeteria_balance')
    balance              = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    low_balance_threshold= models.DecimalField(max_digits=8, decimal_places=2, default=20)
    last_synced          = models.DateTimeField(null=True, blank=True)
    # When the opening balance was copied from Loyverse points. Those points
    # already net out every receipt before this instant, so a parked receipt
    # older than it must never be replayed into the ledger (double debit).
    seeded_at            = models.DateTimeField(null=True, blank=True)
    # When the last low-balance alert was sent, so the daily cron doesn't spam.
    # Cleared once the balance recovers above the threshold (see low_balance_alerts).
    last_low_balance_alert_at = models.DateTimeField(null=True, blank=True)

    # ── Spending budgets (parent-set) ─────────────────────────
    # Optional caps on how much a child may spend per day / per (Mon-Sun) week.
    # 0 = disabled. When a purchase pushes the running total over a cap, guardians
    # get one overspend alert (deduped once/day via ``last_budget_alert_at``).
    daily_spend_limit    = models.DecimalField(max_digits=8, decimal_places=2, default=0)
    weekly_spend_limit   = models.DecimalField(max_digits=8, decimal_places=2, default=0)
    last_budget_alert_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        verbose_name = 'Saldo de Cafetería'
        # Deterministic order for the paginated Saldos list (Data Ops Phase 1):
        # an unordered queryset under PageNumberPagination can show a wallet on
        # two pages or on none.
        ordering = ['student__user__last_name', 'student__user__first_name', 'pk']
        # No ``balance >= 0`` CheckConstraint on purpose (Data Ops Phase 1 decision):
        # ``services._record_receipt`` debits POS purchases below zero by design
        # (receipts are authoritative for spend; the POS top-up mirror credits the
        # wallet afterwards), so the constraint would abort ``sync_purchases``.
        # ``check_data_integrity`` reports negative balances instead.

    def __str__(self):
        return f'{self.student} — ${self.balance:.2f}'

    @property
    def is_low_balance(self):
        return self.balance <= self.low_balance_threshold


class CafeteriaTransaction(models.Model):
    """Loyverse transaction log synced from API."""

    class TxType(models.TextChoices):
        PURCHASE   = 'purchase',   'Compra'
        TOPUP      = 'topup',      'Recarga'
        REFUND     = 'refund',     'Devolución'
        ADJUSTMENT = 'adjustment', 'Ajuste'

    # PROTECT: the wallet ledger is immutable financial history — deleting a
    # student with transactions must fail loudly, not erase the ledger.
    student             = models.ForeignKey(
                              StudentProfile, on_delete=models.PROTECT,
                              related_name='cafeteria_transactions')
    transaction_type    = models.CharField(max_length=20, choices=TxType.choices)
    amount              = models.DecimalField(max_digits=10, decimal_places=2)
    description         = models.CharField(max_length=255, blank=True)
    date                = models.DateTimeField(default=timezone.now)
    loyverse_receipt_id = models.CharField(max_length=100, blank=True, unique=True)
    # Itemized receipt lines from Loyverse (F2): [{name, quantity, total}, ...].
    items               = models.JSONField(default=list, blank=True)
    # Running balance snapshot right after this transaction was applied.
    balance_after       = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)
    # When OUR ledger wrote the row. ``date`` is the POS clock (a receipt keeps
    # its sale time even when the tablet syncs it hours later), so it cannot
    # answer "did anything just land for this student?", which is exactly the
    # question the POS top-up mirror must ask before trusting a points delta.
    recorded_at         = models.DateTimeField(default=timezone.now, db_index=True)
    # False = history only: the receipt predates the student's opening balance
    # (which was copied from Loyverse points that already net it), so the row
    # is shown to the family but never debited. Keeps the purchase list
    # complete for pupils imported mid-year without double-charging them.
    applied             = models.BooleanField(default=True)
    # For a POS REFUND receipt: the receipt number of the sale it reversed
    # (Loyverse ``refund_for``). Lets the console refuse a second, local refund
    # of a purchase the cashier already returned on the POS, and lets the poll
    # keep a POS refund of an already-refunded purchase as history only.
    refund_of           = models.CharField(max_length=100, blank=True, default='', db_index=True)

    class Meta:
        verbose_name = 'Transacción de Cafetería'
        verbose_name_plural = 'Transacciones de Cafetería'
        ordering = ['-date']
        indexes = [
            models.Index(fields=['student', '-date']),
            models.Index(fields=['transaction_type', 'date']),
            models.Index(fields=['student', '-recorded_at']),
            # School-wide date-range lists and exports (Data Ops Phase 1).
            models.Index(fields=['date'], name='caf_tx_date'),
        ]

    def __str__(self):
        return f'{self.student} — {self.transaction_type} ${self.amount}'


class TopUpRequest(models.Model):
    """
    When a parent requests a balance top-up.
    Admin applies it to Loyverse via the admin panel or portal.

    Online lifecycle with ``CAFETERIA_TOPUP_APPLY_MODE='scheduled'`` (default
    since 2026-10-18): PENDING (checkout open) → PAID when Banorte approves
    (money received, wallet untouched, ``apply_due_at`` promised to the
    family) → COMPLETED once the amount is in the Loyverse POS and the wallet
    is credited (``applied_at``/``applied_via``). A PAID top-up refunded to
    the card before it was applied ends REFUNDED. In ``instant`` mode a paid
    top-up goes straight to COMPLETED and staff load the POS afterwards.
    """
    class Status(models.TextChoices):
        PENDING   = 'pending',   'Pendiente'
        PAID      = 'paid',      'Pagada · por aplicar'
        COMPLETED = 'completed', 'Completado'
        FAILED    = 'failed',    'Fallido'
        REFUNDED  = 'refunded',  'Devuelta sin aplicar'

    class Method(models.TextChoices):
        ONLINE = 'online', 'Pago en Línea'
        OFFICE = 'office', 'Caja Escolar'

    class AppliedVia(models.TextChoices):
        INSTANT  = 'instant',  'Al confirmarse el pago'
        STAFF    = 'staff',    'Personal (cargada en POS)'
        POS_SYNC = 'pos_sync', 'Detectada en Loyverse'
        OVERRIDE = 'override', 'Personal, sin verificar en Loyverse'
        AUTO_POS = 'auto_pos', 'Automática (la app la cargó en Loyverse)'

    class PushState(models.TextChoices):
        """The app writing this top-up into Loyverse (``cafeteria.loyverse_push``)."""
        NONE    = '',        'Sin carga automática'
        WAITING = 'waiting', 'Esperando para cargarla en Loyverse'
        PUSHED  = 'pushed',  'Cargada en Loyverse por la app'
        CHECK   = 'check',   'Cargada; una compra coincidió, revisar en Loyverse'
        FAILED  = 'failed',  'No se pudo cargar; cárguela a mano'

    # PROTECT: top-up requests are part of the money trail.
    student      = models.ForeignKey(
                       StudentProfile, on_delete=models.PROTECT,
                       related_name='topup_requests')
    amount       = models.DecimalField(max_digits=10, decimal_places=2)
    # «Recargar a varios hijos en un solo pago» (owner points 2026-12-01, D3):
    # ONE card payment for several children. Each child keeps its own top-up
    # (this row, with its own ``amount``); the payment links them here, and
    # its ``related_topup`` stays empty. A single-child payment keeps using
    # ``Payment.related_topup`` and leaves this empty. The parts always add up
    # to the payment (``cafeteria.services.payment_topups``).
    group_payment = models.ForeignKey(
        'payments.Payment', on_delete=models.PROTECT, null=True, blank=True,
        related_name='group_topups',
        help_text='One card payment for several children: the payment this top-up is part of.')
    method       = models.CharField(max_length=20, choices=Method.choices, default=Method.OFFICE)
    status       = models.CharField(max_length=20, choices=Status.choices, default=Status.PENDING)
    payment_ref  = models.CharField(max_length=200, blank=True)
    created_at   = models.DateTimeField(default=timezone.now)
    processed_at = models.DateTimeField(null=True, blank=True)
    notes        = models.TextField(blank=True)

    # Online top-ups credit the local ledger only (R1); staff must manually load
    # the amount into Loyverse POS so the child can spend. Cleared when marked.
    pos_loaded_at = models.DateTimeField(
        null=True, blank=True,
        help_text='When staff loaded this online top-up into Loyverse POS.',
    )
    pos_loaded_by = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='pos_loaded_topups',
    )

    # After a provider refund/chargeback (or admin reverse) of a POS-loaded
    # top-up, local ledger is reversed but Loyverse still holds the credit until
    # staff unload it. Queued when set; cleared via pos_unloaded_at.
    pos_unload_needed_at = models.DateTimeField(
        null=True, blank=True,
        help_text='When a refund required staff to remove this credit from Loyverse POS.',
    )
    pos_unloaded_at = models.DateTimeField(
        null=True, blank=True,
        help_text='When staff removed this refunded top-up from Loyverse POS.',
    )
    pos_unloaded_by = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='pos_unloaded_topups',
    )

    # Scheduled application (see the class docstring). ``apply_due_at`` is the
    # POS load the family was promised when the payment was confirmed;
    # ``applied_at`` is when the wallet was actually credited.
    apply_due_at = models.DateTimeField(
        null=True, blank=True,
        help_text='POS load promised to the family for this paid online top-up.',
    )
    applied_at = models.DateTimeField(
        null=True, blank=True,
        help_text='When the amount reached the cafeteria wallet.',
    )
    applied_by = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='applied_topups',
    )
    applied_via = models.CharField(max_length=10, choices=AppliedVia.choices, blank=True)

    # Staff notice «ya está en Loyverse, falta verificarla» (2026-11-18: two
    # card top-ups sat in Loyverse unverified all morning and the office heard
    # only from the parent). Set when the POS mirror holds this PAID top-up
    # because its approval is not verified in MultiCobros yet; the count caps
    # it at one notice and one reminder (``services.notify_staff_held_unverified``).
    verify_alert_at = models.DateTimeField(
        null=True, blank=True,
        help_text='Last staff notice that this top-up is in Loyverse but not verified.',
    )
    verify_alert_count = models.PositiveSmallIntegerField(default=0)

    # The app writing this top-up into the student's Loyverse points
    # (``cafeteria.loyverse_push``, CAFETERIA_TOPUP_LOYVERSE_PUSH). ``pushed``,
    # ``check`` and ``failed`` are final: a write was sent (or its outcome is
    # unknown), so it is never sent again; ``waiting`` is retried by the cron.
    loyverse_push_state = models.CharField(max_length=10, choices=PushState.choices,
                                           blank=True, default='')
    loyverse_push_at = models.DateTimeField(
        null=True, blank=True, help_text='Last time the app tried to write it into Loyverse.')
    loyverse_push_attempts = models.PositiveSmallIntegerField(default=0)
    loyverse_push_note = models.CharField(max_length=255, blank=True, default='')

    # ── «Caja»: money taken at the front desk (owner 2026-11-27) ──────────────
    # A desk top-up is ``method=office`` with ``desk_method`` set: cash, the
    # card terminal or a payment link. The app writes it into Loyverse first
    # and credits the wallet only when Loyverse shows the new balance
    # (``cafeteria.caja``). These rows are what the «corte de caja» and the
    # «Ingresos de cafetería» report read: who received it (``received_by``),
    # when (``created_at``), how (``desk_method``), how much (``amount``) and
    # whether it still counts (``voided_at``).
    class DeskMethod(models.TextChoices):
        CASH = 'cash', 'Efectivo'
        CARD = 'card', 'Tarjeta en recepción'
        LINK = 'link', 'Liga de pago'
        # Owner 2026-12-01 (Q15): a bank transfer (SPEI) the family made and
        # the front desk records with its folio or clave de rastreo.
        TRANSFER = 'transfer', 'Transferencia'

    desk_method = models.CharField('Forma de pago en recepción', max_length=10,
                                   choices=DeskMethod.choices, blank=True, default='')
    # Terminal authorisation number, payment-link folio or the transfer's
    # folio / clave de rastreo (card, link and transfer only).
    reference = models.CharField('Referencia', max_length=80, blank=True, default='')
    received_by = models.ForeignKey(
        User, on_delete=models.PROTECT, null=True, blank=True,
        related_name='desk_topups_received', verbose_name='Recibió',
    )
    # «R-000123»: the folio on the family's receipt (set right after insert).
    receipt_folio = models.CharField('Folio', max_length=20, unique=True, null=True, blank=True)
    # One per form submission: a double click or a retried request never
    # creates a second top-up.
    idempotency_key = models.CharField(max_length=64, unique=True, null=True, blank=True)
    voided_at = models.DateTimeField('Anulada el', null=True, blank=True)
    voided_by = models.ForeignKey(
        User, on_delete=models.PROTECT, null=True, blank=True,
        related_name='desk_topups_voided', verbose_name='Anuló',
    )
    void_reason = models.CharField('Motivo de la anulación', max_length=255, blank=True,
                                   default='')
    # Card, link and transfer payments are checked later (MultiCobros, the
    # bank statement), like the portal's card payments; cash never is.
    desk_verified_at = models.DateTimeField('Verificada el', null=True, blank=True)
    desk_verified_by = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='desk_topups_verified', verbose_name='Verificó',
    )

    @property
    def is_desk(self) -> bool:
        return bool(self.desk_method)

    @property
    def desk_needs_verification(self) -> bool:
        return (self.desk_method in (self.DeskMethod.CARD, self.DeskMethod.LINK,
                                     self.DeskMethod.TRANSFER)
                and self.voided_at is None and self.desk_verified_at is None
                and self.status == self.Status.COMPLETED)

    class Meta:
        verbose_name = 'Solicitud de Recarga'
        verbose_name_plural = 'Solicitudes de Recarga'
        ordering = ['-created_at']
        indexes = [
            # «Caja»: the day's desk top-ups by who received them (corte de caja).
            models.Index(fields=['received_by', '-created_at'], name='caf_topup_desk_received'),
            models.Index(
                fields=['method', 'status', 'pos_loaded_at'],
                name='cafeteria_topup_pos_queue',
            ),
            models.Index(
                fields=['pos_unload_needed_at', 'pos_unloaded_at'],
                name='cafeteria_topup_pos_unload',
            ),
            # Depósitos log filtered by status, newest first (Data Ops Phase 1).
            models.Index(fields=['status', '-created_at'], name='caf_topup_status_created'),
            # "Por aplicar" queue (paid online top-ups by promised load time).
            models.Index(fields=['status', 'apply_due_at'], name='caf_topup_apply_queue'),
        ]
        constraints = [
            # A top-up is money in; zero or negative amounts are refused by the views
            # and now by the database.
            models.CheckConstraint(condition=models.Q(amount__gt=0),
                                   name='caf_topup_amount_positive'),
        ]

    def __str__(self):
        return f'{self.student} — ${self.amount} ({self.status})'


class BalanceAdjustment(models.Model):
    """Audit trail for every **manual** admin change to a cafeteria balance.

    Covers two admin actions (spec §5 F5): a manual credit/debit ("adjustment")
    and a transaction reversal ("refund"). One row is written for each, capturing
    *who* did it, *when*, the signed *amount* applied to the local ledger, the
    *reason*, and the resulting balance — so every financial mutation is traceable
    (spec constraint: all financial mutations audited).
    """

    class Kind(models.TextChoices):
        ADJUSTMENT = 'adjustment', 'Ajuste manual'
        REFUND     = 'refund',     'Devolución'

    # PROTECT: manual balance adjustments are audited financial mutations.
    student       = models.ForeignKey(
                        StudentProfile, on_delete=models.PROTECT,
                        related_name='balance_adjustments')
    admin         = models.ForeignKey(
                        'accounts.User', on_delete=models.SET_NULL, null=True, blank=True,
                        related_name='cafeteria_adjustments')
    kind          = models.CharField(max_length=20, choices=Kind.choices, default=Kind.ADJUSTMENT)
    # Signed delta applied to the local ledger: positive = credit, negative = debit.
    amount        = models.DecimalField(max_digits=10, decimal_places=2)
    reason        = models.TextField()
    balance_after = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)
    # The ledger transaction this audit row produced (and, for a refund, it also
    # points at the transaction being reversed via ``source_transaction``).
    transaction        = models.ForeignKey(
                             CafeteriaTransaction, on_delete=models.SET_NULL, null=True, blank=True,
                             related_name='adjustments')
    source_transaction = models.ForeignKey(
                             CafeteriaTransaction, on_delete=models.SET_NULL, null=True, blank=True,
                             related_name='reversals')
    created_at    = models.DateTimeField(default=timezone.now)

    class Meta:
        verbose_name = 'Ajuste de Saldo'
        verbose_name_plural = 'Ajustes de Saldo'
        ordering = ['-created_at']
        indexes = [
            # Adjustments list by date (Data Ops Phase 1).
            models.Index(fields=['created_at'], name='caf_adjustment_created'),
        ]

    def __str__(self):
        return f'{self.student} — {self.get_kind_display()} ${self.amount}'


class LoyverseProfile(models.Model):
    """Full snapshot of ONE Loyverse customer record, student or not.

    Loyverse holds more about each customer than we mirror onto StudentProfile:
    the visit history (first/last visit, total visits) and lifetime spend shown
    on the POS customer card. This model captures the *complete* customer
    object (parsed columns for querying + the raw JSON for anything not
    modelled). Since 2026-09-23 every customer in the store has a row, not only
    the ones linked to a student: staff meal cards, the school's own cards and
    test records are ``kind`` staff/test/other with ``student`` empty, so the
    console can show the whole store and nothing in Loyverse is invisible.
    Refreshed on every full sync pass and on customers.update webhooks. It
    never drives spending: the prepaid wallet is CafeteriaBalance; this is
    read-only reference data.
    """

    class Kind(models.TextChoices):
        STUDENT = 'student', 'Alumno'
        STAFF   = 'staff',   'Personal'
        TEST    = 'test',    'Prueba'
        OTHER   = 'other',   'Otro'

    student        = models.OneToOneField(
                         StudentProfile, on_delete=models.CASCADE, null=True, blank=True,
                         related_name='loyverse_profile')
    loyverse_id    = models.CharField('ID de Loyverse', max_length=100, unique=True)
    kind           = models.CharField('Tipo', max_length=10, choices=Kind.choices,
                                      default=Kind.OTHER, db_index=True)
    # Set when a full customer list no longer contains this id (deleted in
    # Loyverse); cleared when it reappears. Rows are never deleted here.
    missing_since  = models.DateTimeField('Ausente en Loyverse desde', null=True, blank=True)
    customer_code  = models.CharField('Matrícula (Loyverse)', max_length=40, blank=True)
    name           = models.CharField('Nombre en Loyverse', max_length=200, blank=True)
    email          = models.EmailField('Correo', blank=True)
    phone_number   = models.CharField('Teléfono', max_length=40, blank=True)
    address_code   = models.CharField('Código de grado (address)', max_length=40, blank=True)
    note           = models.TextField('Nota', blank=True)

    first_visit    = models.DateTimeField('Primera visita', null=True, blank=True)
    last_visit     = models.DateTimeField('Última visita', null=True, blank=True)
    total_visits   = models.PositiveIntegerField('Visitas', default=0)
    total_spent    = models.DecimalField('Gasto total', max_digits=12, decimal_places=2, default=0)
    total_points   = models.DecimalField('Puntos / saldo', max_digits=12, decimal_places=2, default=0)

    loyverse_created_at = models.DateTimeField('Alta en Loyverse', null=True, blank=True)
    loyverse_updated_at = models.DateTimeField('Última actualización (Loyverse)', null=True, blank=True)
    # The Loyverse name (grade suffix stripped) that the roster sync last
    # applied to, or acknowledged for, the linked student. The sync rewrites
    # User.first_name/last_name only when the incoming Loyverse name differs
    # from THIS, so a correction typed in the console survives every nightly
    # run until the office actually renames the customer in Loyverse. It
    # cannot be ``name`` above: that snapshot is refreshed within seconds by
    # the customers.update webhook and every ~20 h by the balance cron, so by
    # the time the roster sync runs at 06:07 the snapshot already carries the
    # new spelling and a rename would never be detected.
    applied_name   = models.CharField('Nombre aplicado al roster', max_length=200,
                                      blank=True, default='')
    # The complete customer object as returned by the API — future-proofs against
    # fields we don't model yet, without another migration.
    raw            = models.JSONField('Datos completos (Loyverse)', default=dict, blank=True)
    synced_at      = models.DateTimeField('Sincronizado', default=timezone.now)

    class Meta:
        verbose_name = 'Perfil de Loyverse'
        verbose_name_plural = 'Perfiles de Loyverse'
        ordering = ['-last_visit']
        indexes = [
            # Matrícula lookups (ci09938 / 09938) from search and the importers.
            models.Index(fields=['customer_code'], name='caf_loyprofile_code'),
        ]

    def __str__(self):
        return f'{self.name or self.customer_code} — {self.total_visits} visitas'


class UnmatchedReceipt(models.Model):
    """A wallet receipt whose Loyverse customer is not linked to any student.

    Until 2026-09-23 such receipts were counted and dropped, so a pupil who
    bought lunch before the office linked their card lost those purchases for
    good: the roster link came later and nothing went back for them. The raw
    receipt is kept here instead and replayed through the normal record path
    the moment its customer is linked (``replay_unmatched_receipts``). Staff
    and test customers also land here; they simply never resolve, and the
    audit reports them separately from student-looking ones.
    """
    receipt_number = models.CharField(max_length=100, unique=True)
    customer_id    = models.CharField(max_length=100, db_index=True)
    receipt_date   = models.DateTimeField(null=True, blank=True)
    points         = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    payload        = models.JSONField(default=dict, blank=True)
    seen_at        = models.DateTimeField(default=timezone.now)
    resolved_at    = models.DateTimeField(null=True, blank=True)
    resolved_student = models.ForeignKey(
        StudentProfile, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='replayed_receipts')

    class Meta:
        verbose_name = 'Recibo sin alumno'
        verbose_name_plural = 'Recibos sin alumno'
        ordering = ['-seen_at']
        indexes = [
            # "Still unresolved" queue for the replay job and the reconciliation tab.
            models.Index(fields=['resolved_at'], name='caf_unmatched_resolved'),
        ]

    def __str__(self):
        return f'{self.receipt_number} ({self.customer_id}) ${self.points}'


class LoyverseSyncState(models.Model):
    """Singleton bookkeeping for the throttled full-customer profile refresh.

    The refresh piggybacks on the 10-min balance cron and must run the heavy,
    paginated all-customers fetch at most ~once/day. The freshness gate can't
    key off ``LoyverseProfile.synced_at`` alone: a run that matches zero
    students (the launch/onboarding window — a roster exists but its matrículas
    aren't linked to Loyverse customer_codes yet) writes no profile rows, so
    that gate would never engage and the fetch would repeat every tick. This
    row records the last *successful* fetch (regardless of match count), and —
    unlike the per-process ``LocMemCache`` — survives across cron processes.
    """
    last_full_fetch_at = models.DateTimeField(
        'Última descarga completa', null=True, blank=True)
    # The poll's OWN receipt high-water mark, advanced only by ``sync_purchases``.
    # Kept separate from max(CafeteriaTransaction.date) so a real-time webhook
    # insertion can never move the poll's cursor past receipts it hasn't scanned
    # (which would permanently skip a receipt whose webhook was lost).
    last_purchases_cursor = models.DateTimeField(
        'Cursor de compras (poll)', null=True, blank=True)
    # Stamped by LoyverseWebhookView on every authenticated delivery. The only
    # honest answer to "is real-time working?": server logs proved unreliable
    # for it (Caddy only kept the 502s), and a hook Loyverse silently disabled
    # looks identical to a quiet afternoon without this.
    last_webhook_at = models.DateTimeField(
        'Última entrega de webhook', null=True, blank=True)
    last_webhook_type = models.CharField(max_length=40, blank=True, default='')
    # When sync_purchases last RAN (not the newest receipt it saw). The cursor
    # legitimately stands still over a weekend or a holiday; this does not. It
    # is the signal for "the cron stopped", which used to be inferred from the
    # log file's mtime by a crontab line that piped to a `mail` the VPS lacks.
    last_poll_at = models.DateTimeField('Último sondeo', null=True, blank=True)
    # When ``sync_roster`` last COMPLETED a written run (link → import →
    # replay). Until 2026-09-24 the daily roster job had never run in
    # production: it shared a lock file with the 5-minute poll, lost the race
    # every morning and exited silently, and nothing measured it. This is what
    # ``check_sync_fresh`` and the console's Roster light read.
    last_roster_sync_at = models.DateTimeField(
        'Última sincronización del roster', null=True, blank=True)
    # Cross-process lease for ``sync_purchases``: the cron, the admin buttons
    # and the refresh endpoint all poll the same store-wide receipt list and
    # advance the same cursor. A row lease (not the per-process LocMemCache)
    # is what actually serialises them across gunicorn workers and the cron.
    purchases_lock_until = models.DateTimeField(
        'Sondeo de compras en curso hasta', null=True, blank=True)

    class Meta:
        verbose_name = 'Estado de sincronización Loyverse'
        verbose_name_plural = 'Estado de sincronización Loyverse'

    def save(self, *args, **kwargs):
        self.pk = 1  # enforce a single row
        super().save(*args, **kwargs)

    @classmethod
    def load(cls):
        obj, _ = cls.objects.get_or_create(pk=1)
        return obj

    def __str__(self):
        return f'Loyverse sync — última descarga: {self.last_full_fetch_at or "nunca"}'


class DeskCashClose(models.Model):
    """«Corte de caja»: one person's front-desk money for one school day.

    Owner 2026-11-27 (Part 2 of «Caja»): at the end of the day whoever took
    money at the front desk counts it and closes the day. ``expected_*`` is the
    snapshot of that person's desk top-ups of the day that still count (not
    voided) at closing time; ``counted_*`` is what they counted (card, link and
    transfer are optional: the terminal, link or bank report may not be at
    hand). While a day
    is closed its top-ups cannot be voided from Caja and no new one is recorded
    for that person that day; an administrator reopens it with a reason. One
    row per (person, day): a reopen clears ``closed_at`` and a new close fills
    it again; every step is in Auditoría.
    """

    user = models.ForeignKey(User, on_delete=models.PROTECT, related_name='desk_cash_closes',
                             verbose_name='Recibió')
    day = models.DateField('Día')
    expected_cash = models.DecimalField('Efectivo esperado', max_digits=10, decimal_places=2,
                                        default=0)
    expected_card = models.DecimalField('Tarjeta esperada', max_digits=10, decimal_places=2,
                                        default=0)
    expected_link = models.DecimalField('Liga de pago esperada', max_digits=10, decimal_places=2,
                                        default=0)
    expected_transfer = models.DecimalField('Transferencias esperadas', max_digits=10,
                                            decimal_places=2, default=0)
    counted_cash = models.DecimalField('Efectivo contado', max_digits=10, decimal_places=2,
                                       null=True, blank=True)
    counted_card = models.DecimalField('Tarjeta según terminal', max_digits=10, decimal_places=2,
                                       null=True, blank=True)
    counted_link = models.DecimalField('Ligas según reporte', max_digits=10, decimal_places=2,
                                       null=True, blank=True)
    counted_transfer = models.DecimalField('Transferencias según el banco', max_digits=10,
                                           decimal_places=2, null=True, blank=True)
    topups_count = models.PositiveIntegerField('Recargas', default=0)
    note = models.TextField('Nota', blank=True, default='')
    closed_at = models.DateTimeField('Cerrado el', null=True, blank=True)
    closed_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True,
                                  related_name='+', verbose_name='Cerró')
    reopened_at = models.DateTimeField('Reabierto el', null=True, blank=True)
    reopened_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True,
                                    related_name='+', verbose_name='Reabrió')
    reopen_reason = models.CharField('Motivo de la reapertura', max_length=255, blank=True,
                                     default='')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        verbose_name = 'Corte de caja'
        verbose_name_plural = 'Cortes de caja'
        ordering = ['-day', 'user_id']
        constraints = [
            models.UniqueConstraint(fields=['user', 'day'], name='caf_desk_close_user_day'),
        ]

    @property
    def is_closed(self) -> bool:
        return self.closed_at is not None

    def __str__(self):
        return f'Corte {self.day} · {self.user_id}{" (cerrado)" if self.is_closed else ""}'
