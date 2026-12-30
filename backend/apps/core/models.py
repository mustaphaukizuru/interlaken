"""
Core models: public-facing site data (contact form submissions) + audit log.
"""
from django.conf import settings
from django.db import IntegrityError, models
from django.utils import timezone


class ContactMessage(models.Model):
    """A message sent from the public Contacto form."""
    name       = models.CharField('Nombre', max_length=120)
    email      = models.EmailField('Correo')
    subject    = models.CharField('Asunto', max_length=200)
    message    = models.TextField('Mensaje')
    is_handled = models.BooleanField('Atendido', default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    # Facturación requests (owner 2026-11-26): the seven fiscal fields as sent,
    # so the confirmation the family receives when the office marks the request
    # «Atendido» can list them; null for contact messages and older requests
    # (core.facturacion parses those from ``message``).
    facturacion = models.JSONField('Datos de facturación', null=True, blank=True)
    # When that confirmation went out. Set only after a successful send, and
    # never sent twice: reopening and marking «Atendido» again sends nothing.
    ack_sent_at = models.DateTimeField('Confirmación enviada', null=True, blank=True)

    class Meta:
        ordering = ['-created_at']
        verbose_name = 'Mensaje de contacto'
        verbose_name_plural = 'Mensajes de contacto'
        indexes = [
            # Inbox filtered by handled/unhandled, newest first (Data Ops Phase 1).
            models.Index(fields=['is_handled', '-created_at'], name='core_contact_handled_created'),
        ]

    def __str__(self):
        return f'{self.name} — {self.subject}'


class AuditLogQuerySet(models.QuerySet):
    """Append-only: bulk update/delete are refused at the manager layer."""

    def update(self, *args, **kwargs):
        raise IntegrityError('AuditLog is append-only; bulk update is not allowed.')

    def delete(self, *args, **kwargs):
        raise IntegrityError('AuditLog is append-only; delete is not allowed.')


class AuditLog(models.Model):
    """Immutable record of a security-relevant mutation (IK-SEC A3).

    Append-only: instances cannot be modified or deleted, and neither can the
    queryset (`.update()`/`.delete()` raise). Created via `apps.core.audit.record`.
    """

    class Action(models.TextChoices):
        CREATE     = 'create',     'Creación'
        UPDATE     = 'update',     'Modificación'
        DELETE     = 'delete',     'Eliminación'
        PERMISSION = 'permission', 'Cambio de permisos'
        # Data Ops: personal data leaving (export) or entering (import) the system.
        EXPORT     = 'export',     'Exportación'
        IMPORT     = 'import',     'Importación'

    # Null actor = automated/system action; actor_label carries e.g. 'system:webhook'
    # or a snapshot of the acting user's email (kept even if the user is deleted).
    actor       = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True,
                                    on_delete=models.SET_NULL, related_name='audit_entries')
    actor_label = models.CharField(max_length=150, blank=True, default='')
    action      = models.CharField(max_length=20, choices=Action.choices)
    object_type = models.CharField(max_length=100)   # 'app_label.model'
    object_id   = models.CharField(max_length=64)
    changes     = models.JSONField(default=dict, blank=True)   # {field: [old, new]}
    context     = models.CharField(max_length=200, blank=True, default='')
    created_at  = models.DateTimeField(default=timezone.now, db_index=True)

    objects = AuditLogQuerySet.as_manager()

    class Meta:
        ordering = ['-created_at']
        verbose_name = 'Registro de auditoría'
        verbose_name_plural = 'Registros de auditoría'
        indexes = [
            models.Index(fields=['object_type', 'object_id']),
            # Auditoría filtered by action, newest first (Data Ops Phase 1). The
            # trigram indexes on context/actor_label are Postgres-only and live
            # in migration 0005 as guarded SQL.
            models.Index(fields=['action', '-created_at'], name='core_audit_action_created'),
        ]

    def __str__(self):
        return f'{self.created_at:%Y-%m-%d %H:%M} {self.action} {self.object_type}#{self.object_id}'

    def save(self, *args, **kwargs):
        if self.pk is not None:
            raise IntegrityError('AuditLog is append-only; entries cannot be modified.')
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise IntegrityError('AuditLog is append-only; entries cannot be deleted.')


class OpsStatus(models.Model):
    """One row of operational markers written by scripts that run OUTSIDE the
    app container (the nightly backup lives on the host; the container cannot
    see /var/backups). Scripts report in through management commands; the
    admin console reads it. Keys are free-form JSON so a new marker never needs
    a migration: {"backup": {"at": iso, "ok": bool, "path": str, "size": int,
    "target": str, "offsite": str|null, "offsite_at": iso|null,
    "offsite_error": str|null, ...}} (the off-site fields: apps/core/backups.py).
    """
    data = models.JSONField(default=dict, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = 'Estado operativo'
        verbose_name_plural = 'Estado operativo'

    def save(self, *args, **kwargs):
        self.pk = 1
        super().save(*args, **kwargs)

    @classmethod
    def load(cls):
        obj, _ = cls.objects.get_or_create(pk=1)
        return obj

    @classmethod
    def set(cls, key: str, value) -> None:
        obj = cls.load()
        obj.data = {**(obj.data or {}), key: value}
        obj.save(update_fields=['data', 'updated_at'])

    @classmethod
    def get(cls, key: str, default=None):
        row = cls.objects.filter(pk=1).first()
        return (row.data or {}).get(key, default) if row else default


class ErrorEvent(models.Model):
    """One kind of error on one day, for «Estado del sistema» (2026-12-17).

    Written by ``apps.core.error_log.ErrorRecordHandler`` for every ERROR the
    site logs (server and browser reports). It holds no personal data by
    design: the kind of error in plain words, the page (secret path segments
    named, no query string), the HTTP status, a count and when it was first and
    last seen that day. The masked detail goes by email (error_alerts.py); the
    full trace stays in the server log. Rows older than ``KEEP_DAYS`` are
    deleted by the handler itself.
    """
    KEEP_DAYS = 30

    class Source(models.TextChoices):
        SERVER = 'server', 'Servidor'
        BROWSER = 'browser', 'Navegador'

    day = models.DateField()
    fingerprint = models.CharField(max_length=40)
    source = models.CharField(max_length=10, choices=Source.choices)
    summary = models.CharField(max_length=120)
    where = models.CharField(max_length=160, blank=True)
    status_code = models.PositiveSmallIntegerField(null=True, blank=True)
    count = models.PositiveIntegerField(default=1)
    first_at = models.DateTimeField()
    last_at = models.DateTimeField()

    class Meta:
        verbose_name = 'Error registrado'
        verbose_name_plural = 'Errores registrados'
        ordering = ['-last_at']
        constraints = [models.UniqueConstraint(fields=['day', 'fingerprint'], name='core_errorevent_day_fp')]
        indexes = [models.Index(fields=['-last_at'], name='core_errorevent_last')]

    def __str__(self):
        return f'{self.day} {self.summary} ×{self.count}'
