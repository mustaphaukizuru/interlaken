"""
bookings/models.py — Availability slots and visit bookings.

Two visit types share one availability→booking model:
 - open_class  (Puertas Abiertas): one slot, capacity N, many bookings.
 - individual  (visita individual): one slot, capacity 1, one booking.

Capacity is enforced server-side; see views.BookingCreateView which locks the
slot with ``select_for_update`` before counting.
"""
from django.db import models
from django.db.models import Q, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone


class VisitType(models.TextChoices):
    OPEN_CLASS = 'open_class', 'Clase Abierta / Puertas Abiertas'
    INDIVIDUAL = 'individual', 'Visita Individual'


class AvailabilitySlot(models.Model):
    """Admin-published window during which a visit can be booked."""

    visit_type = models.CharField(
        max_length=20, choices=VisitType.choices, default=VisitType.INDIVIDUAL,
        verbose_name='Tipo de visita',
    )
    # Event name — used for open_class group events ("Puertas Abiertas", etc.);
    # left blank for individual visits (they don't need a public title).
    title      = models.CharField(max_length=200, blank=True, default='',
                                  verbose_name='Nombre del evento')
    date       = models.DateField(verbose_name='Fecha')
    start_time = models.TimeField(verbose_name='Hora de inicio')
    end_time   = models.TimeField(verbose_name='Hora de fin')
    capacity   = models.PositiveIntegerField(default=1, verbose_name='Cupo')
    location   = models.CharField(max_length=200, blank=True, default='Campus Interlaken',
                                  verbose_name='Ubicación')
    is_active  = models.BooleanField(default=True, verbose_name='Activo')
    # "Master" Google Calendar block for this slot — populated in Prompt 13.
    google_event_id = models.CharField(max_length=255, blank=True, default='')
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        verbose_name = 'Disponibilidad'
        verbose_name_plural = 'Disponibilidad'
        ordering = ['date', 'start_time']
        # Avoid duplicate slots when the recurring generator overlaps a re-run.
        unique_together = ('visit_type', 'date', 'start_time', 'end_time')
        indexes = [
            models.Index(fields=['is_active', 'date']),
            models.Index(fields=['visit_type', 'is_active', 'date']),
        ]

    def __str__(self):
        return f'{self.get_visit_type_display()} — {self.date} {self.start_time:%H:%M}'

    @staticmethod
    def annotate_booked(qs):
        """Attach ``booked`` (active attendee total) in the slot query itself.

        List views MUST use this: ``booked_count``/``spots_remaining``/``is_full``
        each hit the DB per slot otherwise (3 aggregates × N slots).
        """
        return qs.annotate(booked=Coalesce(
            Sum('bookings__num_attendees', filter=Q(bookings__status__in=[
                Booking.Status.PENDING, Booking.Status.CONFIRMED,
                Booking.Status.ATTENDED])),
            0))

    @property
    def booked_count(self):
        """Attendees currently occupying the slot (cancelled/no-show free it)."""
        annotated = getattr(self, 'booked', None)
        if annotated is not None:
            return annotated
        # Single-instance fallback — memoised so spots_remaining/is_full on the
        # same object cost one aggregate, not three.
        if not hasattr(self, '_booked_cache'):
            agg = self.bookings.filter(
                status__in=[Booking.Status.PENDING, Booking.Status.CONFIRMED,
                            Booking.Status.ATTENDED]
            ).aggregate(total=Sum('num_attendees'))
            self._booked_cache = agg['total'] or 0
        return self._booked_cache

    @property
    def spots_remaining(self):
        return max(0, self.capacity - self.booked_count)

    @property
    def is_full(self):
        return self.booked_count >= self.capacity


class Booking(models.Model):
    """A family's reservation against an AvailabilitySlot."""

    class Status(models.TextChoices):
        PENDING   = 'pending',   'Pendiente'
        CONFIRMED = 'confirmed', 'Confirmada'
        CANCELLED = 'cancelled', 'Cancelada'
        ATTENDED  = 'attended',  'Asistió'
        NO_SHOW   = 'no_show',   'No asistió'

    class Source(models.TextChoices):
        WEB      = 'web',      'Sitio web'
        WHATSAPP = 'whatsapp', 'WhatsApp'
        ADMIN    = 'admin',    'Administración'

    slot          = models.ForeignKey(AvailabilitySlot, on_delete=models.CASCADE, related_name='bookings')
    parent_name   = models.CharField(max_length=200, verbose_name='Nombre del padre/tutor')
    parent_email  = models.EmailField(verbose_name='Correo electrónico')
    parent_phone  = models.CharField(max_length=20, verbose_name='Teléfono / WhatsApp')
    child_name    = models.CharField(max_length=200, blank=True, verbose_name='Nombre del alumno')
    child_grade   = models.CharField(max_length=50, blank=True, verbose_name='Grado de interés')
    # Asked only for Maternal and Preescolar (owner points A2, 2026-12-01);
    # «Pasar a Admisiones» copies it into the Expediente.
    child_dob     = models.DateField(null=True, blank=True, verbose_name='Fecha de nacimiento del alumno')
    num_attendees = models.PositiveIntegerField(default=1, verbose_name='Número de asistentes')

    status = models.CharField(max_length=20, choices=Status.choices, default=Status.CONFIRMED)
    source = models.CharField(max_length=20, choices=Source.choices, default=Source.WEB)

    # Per-booking Google Calendar event — populated in Prompt 13.
    google_event_id   = models.CharField(max_length=255, blank=True, default='')
    confirmation_sent = models.BooleanField(default=False)
    # Day-before reminder (send_booking_reminders cron) — one per booking.
    reminder_sent     = models.BooleanField(default=False)
    notes             = models.TextField(blank=True, verbose_name='Notas')
    # Post-visit outcome (BACKLOG P4-2): what admissions concluded after the visit.
    class Outcome(models.TextChoices):
        NONE       = '',           'Sin registrar'
        INTERESTED = 'interested', 'Interesada, dar seguimiento'
        ENROLLING  = 'enrolling',  'Se inscribirá'
        NOT_NOW    = 'not_now',    'No por ahora'
        DECLINED   = 'declined',   'No le interesó'

    outcome           = models.CharField(max_length=12, choices=Outcome.choices, blank=True, default='')
    outcome_note      = models.CharField(max_length=500, blank=True, default='')
    rescheduled_from  = models.ForeignKey(AvailabilitySlot, null=True, blank=True, on_delete=models.SET_NULL, related_name='+')
    # The admissions case (Expediente, Fase 5) this visit belongs to: set by the
    # signed visit link, by the office, or matched by email (latest lead).
    pre_registration  = models.ForeignKey('admissions.PreRegistration', null=True, blank=True,
                                          on_delete=models.SET_NULL, related_name='bookings',
                                          verbose_name='Expediente de admisión')
    created_at        = models.DateTimeField(default=timezone.now)
    updated_at        = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = 'Reserva'
        verbose_name_plural = 'Reservas'
        ordering = ['-created_at']
        indexes = [
            models.Index(fields=['slot', 'status']),
            models.Index(fields=['status', '-created_at']),
        ]

    def __str__(self):
        return f'{self.parent_name} — {self.slot.date} {self.slot.start_time:%H:%M} ({self.get_status_display()})'

    @property
    def is_active(self):
        return self.status in (self.Status.PENDING, self.Status.CONFIRMED, self.Status.ATTENDED)
