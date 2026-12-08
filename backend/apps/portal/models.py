"""
Portal models: announcements and per-user notifications.
"""
from django.conf import settings
from django.db import models


class Announcement(models.Model):
    class Audience(models.TextChoices):
        ALL      = 'all',      'Todos'
        PARENTS  = 'parents',  'Padres'
        STUDENTS = 'students', 'Alumnos'
        STAFF    = 'staff',    'Personal'

    title      = models.CharField(max_length=200)
    body       = models.TextField()
    audience   = models.CharField(max_length=20, choices=Audience.choices, default=Audience.ALL)
    created_by = models.ForeignKey(
                     settings.AUTH_USER_MODEL,
                     on_delete=models.SET_NULL, null=True,
                     related_name='announcements')
    is_active  = models.BooleanField(default=True)
    # Admin toggle 'Enviar notificación push': when off, publishing still fans
    # out in-app + email, but no web-push is sent for this comunicado.
    push_enabled = models.BooleanField(default=True)
    # Public site banner (BACKLOG P3-9): show a short notice above the header
    # of the marketing site, e.g. "Suspensión de clases 2 de noviembre".
    show_on_site = models.BooleanField('Publicar en el sitio', default=False)
    site_until = models.DateField('Mostrar en el sitio hasta', null=True, blank=True)
    site_link = models.CharField('Enlace del aviso', max_length=300, blank=True)
    # BACKLOG P4-4: scheduling, acknowledgement, attachments from the media library.
    publish_at = models.DateTimeField('Publicar el', null=True, blank=True, help_text='Vacío = al guardar. Mientras no llegue la hora, el comunicado es un borrador programado.')
    requires_ack = models.BooleanField('Requiere enterado', default=False)
    attachments = models.JSONField(default=list, blank=True)   # [{id: MediaAsset pk, name}]
    # Set when the audience has been fan-out notified (create or first activate).
    # Prevents re-notify on deactivate→reactivate (GO-LIVE-AUDIT #16 follow-up).
    fanout_at  = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']
        verbose_name = 'Comunicado'
        verbose_name_plural = 'Comunicados'
        indexes = [
            models.Index(fields=['is_active', 'audience', '-created_at']),
        ]

    def __str__(self):
        return self.title

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)
        from django.core.cache import cache
        cache.delete('portal:site-notices')


def published_q(now=None) -> models.Q:
    """Comunicados whose time has come: no ``publish_at``, or one already past.

    Everything families and the public site see goes through it: a comunicado
    scheduled for later stays a draft until then (the console lists it anyway).
    """
    from django.utils import timezone

    now = now or timezone.now()
    return models.Q(publish_at__isnull=True) | models.Q(publish_at__lte=now)


class Notification(models.Model):
    class NotifType(models.TextChoices):
        INFO      = 'info',      'Información'
        WARNING   = 'warning',   'Advertencia'
        PAYMENT   = 'payment',   'Pago'
        CAFETERIA = 'cafeteria', 'Cafetería'

    user       = models.ForeignKey(
                     settings.AUTH_USER_MODEL,
                     on_delete=models.CASCADE,
                     related_name='notifications')
    notif_type = models.CharField(max_length=20, choices=NotifType.choices, default=NotifType.INFO)
    title      = models.CharField(max_length=200)
    message    = models.TextField()
    is_read    = models.BooleanField(default=False)
    # False on a comunicado row of an account that turned off in-app notices
    # (or muted the comunicados category) in its Avisos tab: the row still
    # carries the email and push it keeps on, but never shows in the bell,
    # the counters or the list (it is created read). Urgent alerts are always
    # True. ``db_default`` so a row inserted by code that predates the column
    # (during a deploy) is visible, as before.
    in_app     = models.BooleanField(default=True, db_default=True)
    # Set on announcement fan-out rows: lets the dispatcher deep-link the push
    # to /portal/comunicados/<id> and honor the comunicado's push_enabled
    # toggle. SET_NULL so deleting a comunicado never erases the notification.
    announcement = models.ForeignKey(
                     'Announcement', on_delete=models.SET_NULL,
                     null=True, blank=True, related_name='notifications')
    # NULL until email + web-push for this notification have been dispatched.
    # notify() (per-user) sends inline and stamps this immediately, unless its
    # email fails: then the row stays NULL for the cron to retry; bulk fan-out
    # (fanout_announcement) leaves it NULL for the dispatch_notifications cron to
    # deliver in batches — a school-wide blast can't run inside a web request.
    delivered_at = models.DateTimeField(null=True, blank=True, db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)

    # Per-channel delivery status (BACKLOG P1-C5). ``pending`` until dispatched;
    # ``skipped`` = no real address / push disabled / no subscription.
    class Delivery(models.TextChoices):
        PENDING = 'pending', 'Pendiente'
        SENT = 'sent', 'Enviado'
        SKIPPED = 'skipped', 'Omitido'
        FAILED = 'failed', 'Falló'

    email_status = models.CharField(max_length=8, choices=Delivery.choices, default=Delivery.PENDING)
    push_status = models.CharField(max_length=8, choices=Delivery.choices, default=Delivery.PENDING)
    attempts = models.PositiveSmallIntegerField(default=0)
    last_error = models.CharField(max_length=200, blank=True)

    class Meta:
        ordering = ['-created_at']
        verbose_name = 'Notificación'
        verbose_name_plural = 'Notificaciones'
        indexes = [
            models.Index(fields=['user', 'is_read']),
            models.Index(fields=['delivered_at', 'created_at']),
            # NotificationListView always filters by user and orders -created_at.
            models.Index(fields=['user', '-created_at']),
        ]

    def __str__(self):
        return f'{self.user.email} — {self.title}'


class AnnouncementDelivery(models.Model):
    """One send of a comunicado to one address on one channel.

    The unique ``(announcement, channel, address)`` makes every send of a
    comunicado idempotent per recipient address:

    * ``whatsapp``: the emergency broadcast's WhatsApp blast. The publish
      request records one ``pending`` row per normalized phone and returns;
      a thread sends them after the response and the 5-minute
      ``dispatch_notifications`` cron finishes whatever a killed thread left
      pending. Each row is claimed with ``SELECT … FOR UPDATE SKIP LOCKED``,
      so the thread and the cron never send the same row twice.
    * ``email``: the claim of one address by the comunicado row that emails
      it first (``services._claim_emails``). Siblings whose logins share a
      personal address each hold a notification row of the comunicado, but
      the address gets one email; ``user`` is the account whose row owns it.
    """

    class Channel(models.TextChoices):
        EMAIL = 'email', 'Correo'
        WHATSAPP = 'whatsapp', 'WhatsApp'

    announcement = models.ForeignKey(
                       Announcement, on_delete=models.CASCADE, related_name='deliveries')
    channel      = models.CharField(max_length=10, choices=Channel.choices)
    # Normalized key (lowercased email, last 10 digits of a phone): the dedupe key.
    address      = models.CharField(max_length=254)
    # What is actually sent to (the address as the account holds it).
    send_to      = models.CharField(max_length=254)
    user         = models.ForeignKey(
                       settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
                       related_name='+')
    status       = models.CharField(max_length=8, choices=Notification.Delivery.choices,
                                    default=Notification.Delivery.PENDING)
    attempts     = models.PositiveSmallIntegerField(default=0)
    last_error   = models.CharField(max_length=200, blank=True)
    created_at   = models.DateTimeField(auto_now_add=True)
    sent_at      = models.DateTimeField(null=True, blank=True)

    class Meta:
        verbose_name = 'Envío de comunicado'
        verbose_name_plural = 'Envíos de comunicados'
        constraints = [models.UniqueConstraint(
            fields=['announcement', 'channel', 'address'], name='uniq_announcement_delivery')]
        indexes = [models.Index(fields=['channel', 'status', 'created_at'])]

    def __str__(self):
        return f'{self.announcement_id} → {self.channel}:{self.address} ({self.status})'


class PushSubscription(models.Model):
    """One browser/device Web-Push subscription for a user (opt-in)."""
    user       = models.ForeignKey(
                     settings.AUTH_USER_MODEL, on_delete=models.CASCADE,
                     related_name='push_subscriptions')
    endpoint   = models.URLField(max_length=500, unique=True)
    p256dh     = models.CharField(max_length=255)
    auth       = models.CharField(max_length=255)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        verbose_name = 'Suscripción push'
        verbose_name_plural = 'Suscripciones push'

    def __str__(self):
        return f'{self.user.email} — {self.endpoint[:40]}…'


class AnnouncementRead(models.Model):
    """One row per user per announcement — feeds the staff read-rate KPI."""
    announcement = models.ForeignKey(
                       Announcement, on_delete=models.CASCADE, related_name='reads')
    user         = models.ForeignKey(
                       settings.AUTH_USER_MODEL, on_delete=models.CASCADE,
                       related_name='announcement_reads')
    read_at      = models.DateTimeField(auto_now_add=True)
    acknowledged_at = models.DateTimeField(null=True, blank=True)   # P4-4 'Enterado'

    class Meta:
        constraints = [models.UniqueConstraint(
            fields=['announcement', 'user'], name='uniq_announcement_read')]
        verbose_name = 'Lectura de comunicado'
        verbose_name_plural = 'Lecturas de comunicados'

    def __str__(self):
        return f'{self.user.email} → {self.announcement_id}'


class AnnouncementComment(models.Model):
    """A reply from a family (or staff) on a comunicado.

    Families are a merged parent/student account (a self-guardian student is in
    its own ``parents`` set), so any authenticated family member who can see the
    comunicado can reply. Comments are soft-moderated: an admin can hide one
    (``is_hidden``) without deleting the thread. ``author`` is SET_NULL so
    removing a user never erases the discussion.
    """
    announcement = models.ForeignKey(
                       Announcement, on_delete=models.CASCADE, related_name='comments')
    author       = models.ForeignKey(
                       settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True,
                       related_name='announcement_comments')
    body         = models.TextField()
    is_hidden    = models.BooleanField(default=False)
    created_at   = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['created_at']
        verbose_name = 'Comentario de comunicado'
        verbose_name_plural = 'Comentarios de comunicados'
        indexes = [models.Index(fields=['announcement', 'created_at'])]

    def __str__(self):
        who = self.author.email if self.author else 'anónimo'
        return f'{who} → {self.announcement_id}'
