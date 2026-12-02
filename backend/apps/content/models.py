"""
content/models.py — CMS Phase 1 (IK-CMS): admin-editable site settings.

`SiteSettings` is a singleton: one row (pk=1) that the public site reads
through a cached endpoint. Defaults mirror what the site shipped with, so
creating the row changes nothing until the school edits it. Social URLs
default to EMPTY — an empty URL hides the icon, which beats the previous
placeholder links to bare facebook.com/instagram.com/youtube.com.
"""
from django.core.cache import cache
from django.db import models

SETTINGS_CACHE_KEY = 'content.site-settings.v1'


class SiteSettings(models.Model):
    # ── Contacto ──────────────────────────────────────────
    phone_display = models.CharField(
        'Teléfono (texto visible)', max_length=50, blank=True,
        default='(55) 5379-1188',
        help_text='Como se muestra en pantalla, p. ej. “(55) 5379-1188”. '
                  'Vacío = se oculta el teléfono.')
    phone_e164 = models.CharField(
        'Teléfono (marcado)', max_length=25, blank=True,
        default='+525553791188',
        help_text='Formato internacional para enlaces tel:, p. ej. +525553791188.')
    whatsapp_number = models.CharField(
        'WhatsApp', max_length=20, blank=True,
        default='5215553791188',
        help_text='Solo dígitos con lada de país, p. ej. 5215553791188 '
                  '(se usa en enlaces wa.me). Vacío = se ocultan los botones de WhatsApp.')
    # .com.mx: the school's real monitored mailboxes (per-level directory, legal
    # notice, admin accounts) all live on interlaken.com.mx; .edu.mx is the web
    # domain only (GO-LIVE-AUDIT #19, resolved 2026-08-15).
    contact_email = models.EmailField(
        'Correo de contacto', blank=True, default='info@interlaken.com.mx')
    address = models.CharField(
        'Dirección', max_length=200, blank=True,
        default='Av. de los Reyes 67, Residencial el Dorado, Tlalnepantla, Estado de México')
    maps_url = models.URLField(
        'Enlace de Google Maps', blank=True,
        default='https://maps.app.goo.gl/Xd241Sht8TmrMHUe6')
    office_hours = models.CharField(
        'Horario de oficina', max_length=100, blank=True,
        default='Lunes a Viernes 7:30 - 15:00')

    # ── Video institucional (vacío = la sección no se muestra) ─
    video_url = models.URLField(
        'Video institucional', blank=True, default='',
        help_text='URL de YouTube o Vimeo. Vacío = la sección no se muestra en el sitio.')

    # ── Hero video (BACKLOG P2-1): direct MP4/WebM URL, autoplay muted on ≥ md;
    # phones keep the poster image (data + battery). Vacío = imagen.
    hero_video_url = models.URLField(
        'Video del hero (MP4/WebM)', blank=True, default='',
        help_text='URL directa a un MP4/WebM corto (≤ 15 s, sin audio). Vacío = imagen fija.')

    # ── Snippets (CMS phase 7, BACKLOG P3-8): texto oficial editado una sola vez ───
    sep_incorporations = models.JSONField(
        'Incorporaciones SEP', default=list, blank=True,
        help_text='[{level, label}] tal como aparece en el documento oficial. Vacío = valores integrados.')

    # ── Ciclo escolar (BACKLOG P4-5): lo avanza el asistente de nuevo ciclo ───
    school_year = models.CharField('Ciclo escolar', max_length=9, blank=True, help_text='AAAA-AAAA')
    last_rollover_at = models.DateTimeField(null=True, blank=True)

    # ── Años automáticos (2026-11-22) ───────────────────────────────────────
    # From which month the public site announces the NEXT school cycle in its
    # texts ({{ciclo}}): 1 = January (the rule until now), or September to
    # December. Every other year on the site follows the calendar by itself.
    ADMISSIONS_NEXT_FROM_CHOICES = [
        (1, '1 de enero'), (9, '1 de septiembre'), (10, '1 de octubre'),
        (11, '1 de noviembre'), (12, '1 de diciembre'),
    ]
    admissions_next_from_month = models.PositiveSmallIntegerField(
        'El sitio anuncia el siguiente ciclo desde', choices=ADMISSIONS_NEXT_FROM_CHOICES, default=1)
    # Costos is the exception: its prices belong to the cycle the school
    # published them for ({group: year}, «Precios 2027» = ciclo 2027-2028).
    # The page never moves them with the calendar; a group still on an older
    # year shows «Precios 2028: pendientes» once the site announces 2028.
    pricing_years = models.JSONField('Año de los precios publicados', default=dict, blank=True)

    # Credential photo (owner, 2026-11-22: a school decision, photos of minors).
    # Off: the photo is the one the school uploads or the student's Google
    # picture. On: a parent may upload or remove their own child's photo from
    # the family portal's credential page.
    families_upload_photos = models.BooleanField(
        'Las familias pueden subir la foto de la credencial', default=False)
    # Allergies at the cafetería (2026-11-24): a school decision, off by
    # default. Off: no cafetería screen receives a child's allergies. On: the
    # cafetería console shows the allergies (that field only, never the rest
    # of the health data) of the children whose family authorised health data
    # (accounts.medical.family_authorised_ids).
    cafeteria_shows_allergies = models.BooleanField(
        'La cafetería ve las alergias', default=False,
        help_text=('Encendido: la consola de cafetería muestra las alergias de los alumnos cuya familia '
                   'autorizó los datos de salud (solo las alergias). Encenderlo puede requerir '
                   'actualizar el aviso de privacidad.'))
    # Who receives the website's «Solicitud de facturación» (owner 2026-11-26:
    # facturas@ and vvega@). A list of addresses, editable in Ajustes, never
    # public. Empty = the BILLING_EMAIL setting (core.facturacion.recipients).
    billing_emails = models.JSONField(
        'Correos que reciben las solicitudes de factura', default=list, blank=True,
        help_text='Cada solicitud de facturación del sitio llega a todas estas direcciones.')

    # Owner points B8 (2026-12-01): who receives the internal «Nuevo inscrito»
    # notice, per section ({preescolar, primaria, secundaria, direccion: [address]},
    # at most 5 each). The Expediente pre-ticks the case's level and «Dirección».
    # Admin only, never public; the notice never carries a family link.
    enrolled_notice_emails = models.JSONField(
        'Avisos de nuevos inscritos', default=dict, blank=True,
        help_text='Correos del colegio que reciben el aviso interno de cada nuevo inscrito, por sección.')

    # ── Plantillas de mensajes de admisiones (P4-1), editables en Ajustes ───
    tpl_missing_docs = models.TextField('Plantilla: documentos faltantes', blank=True, default='')
    # Expediente de admisión (Fase 5): {clave: texto} of the WhatsApp/email
    # messages (cuotas, liga de visita, ficha, examen, resultado). A missing or
    # empty key uses the built-in text (admissions.process_templates).
    tpl_process = models.JSONField('Plantillas del proceso de admisión', default=dict, blank=True)
    # Ficha de inscripción: private since 2026-11-21 (off). Only the personal
    # link the school sends once the exam is «Aceptado» opens a ficha; the
    # public start answers 403 (admissions.ficha). On = anyone may start one.
    admissions_public_start = models.BooleanField(
        'Permitir iniciar la ficha sin enlace', default=False,
        help_text=('Apagado (recomendado): la ficha de inscripción solo se abre con el enlace personal '
                   'que el colegio envía a cada familia admitida.'))

    # ── Navegación (CMS phase 6). [] = menú integrado del frontend ───
    menu = models.JSONField('Menú del sitio', default=list, blank=True)
    # Header buttons, footer text and the mobile CTA (CMS-COMPLETION-PLAN).
    # {} = built-in copy; each empty key also falls back (frontend lib/siteChrome).
    chrome = models.JSONField('Encabezado y pie de página', default=dict, blank=True)

    # ── Redes sociales (vacío = el ícono no se muestra) ───
    # Confirmado por el cliente: la única red social del colegio es Facebook.
    facebook_url = models.URLField(
        'Facebook', blank=True, default='https://www.facebook.com/colegiointerlaken')
    instagram_url = models.URLField('Instagram', blank=True, default='')
    youtube_url = models.URLField('YouTube', blank=True, default='')

    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = 'Ajustes del sitio'
        verbose_name_plural = 'Ajustes del sitio'

    def __str__(self):
        return 'Ajustes del sitio público'

    def save(self, *args, **kwargs):
        # Singleton: every save lands on pk=1; the public cache refreshes.
        self.pk = 1
        super().save(*args, **kwargs)
        cache.delete(SETTINGS_CACHE_KEY)
        from .site_years import forget_year_settings
        forget_year_settings()

    @classmethod
    def load(cls) -> 'SiteSettings':
        obj, _created = cls.objects.get_or_create(pk=1)
        return obj


COSTS_CACHE_KEY = 'content.tuition-costs.v1'
# One bundle for the whole public pricing page (inscripción, colegiaturas,
# seguros, extraescolares, estancia, políticas). Any pricing model save/delete
# invalidates it so the admin sees changes within one request.
PRICING_CACHE_KEY = 'content.pricing-bundle.v1'


class TuitionCost(models.Model):
    """
    Costos por sección (Admisiones → Costos), editables por el colegio en el
    admin. `inscripcion` vacío se muestra como "SIN COSTO". El ciclo escolar
    NO se guarda aquí: el sitio lo calcula solo (p. ej. 2026-2027) cada año.
    """
    section      = models.CharField('Sección', max_length=60)
    inscripcion  = models.DecimalField(
        'Inscripción / reinscripción (MXN)', max_digits=8, decimal_places=2,
        null=True, blank=True,
        help_text='Vacío = se muestra "SIN COSTO".')
    colegiatura  = models.DecimalField(
        'Colegiatura mensual (MXN)', max_digits=8, decimal_places=2)
    order        = models.PositiveSmallIntegerField('Orden', default=0)
    is_active    = models.BooleanField('Visible en el sitio', default=True)
    updated_at   = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['order', 'id']
        verbose_name = 'Costo por sección'
        verbose_name_plural = 'Costos por sección'

    def __str__(self):
        return self.section

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)
        cache.delete(COSTS_CACHE_KEY)
        cache.delete(PRICING_CACHE_KEY)

    def delete(self, *args, **kwargs):
        super().delete(*args, **kwargs)
        cache.delete(COSTS_CACHE_KEY)
        cache.delete(PRICING_CACHE_KEY)


class PricingRow(models.Model):
    """Base for admin-editable pricing catalog rows (ciclo 2026-2027 flyer).

    Like TuitionCost these are INFORMATIVE (public site); billed prices live in
    Finanzas. Every save/delete invalidates the pricing-bundle cache.
    """
    order      = models.PositiveSmallIntegerField('Orden', default=0)
    is_active  = models.BooleanField('Visible en el sitio', default=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        abstract = True
        ordering = ['order', 'id']

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)
        cache.delete(PRICING_CACHE_KEY)

    def delete(self, *args, **kwargs):
        super().delete(*args, **kwargs)
        cache.delete(PRICING_CACHE_KEY)


class EnrollmentFee(PricingRow):
    """Inscripción/reinscripción por sección: gastos administrativos + cuota."""
    class Modality(models.TextChoices):
        NUEVO_INGRESO = 'nuevo_ingreso', 'Nuevo ingreso'
        REINSCRIPCION = 'reinscripcion', 'Reinscripción (alumnos Interlaken)'

    section  = models.CharField('Sección', max_length=60)
    modality = models.CharField('Modalidad', max_length=20, choices=Modality.choices)
    gastos_administrativos = models.DecimalField(
        'Gastos administrativos (MXN)', max_digits=8, decimal_places=2)
    cuota = models.DecimalField(
        'Cuota de inscripción (MXN)', max_digits=8, decimal_places=2)

    class Meta(PricingRow.Meta):
        verbose_name = 'Cuota de inscripción'
        verbose_name_plural = 'Cuotas de inscripción'
        constraints = [models.UniqueConstraint(
            fields=['section', 'modality'], name='uniq_enrollment_section_modality')]

    def __str__(self):
        return f'{self.section} — {self.get_modality_display()}'


class FixedConcept(PricingRow):
    """Conceptos fijos anuales: seguros y credenciales (obligatorios)."""
    name      = models.CharField('Concepto', max_length=80)
    cost      = models.DecimalField('Costo (MXN)', max_digits=8, decimal_places=2)
    mandatory = models.BooleanField('Obligatorio', default=True)

    class Meta(PricingRow.Meta):
        verbose_name = 'Seguro / credencial'
        verbose_name_plural = 'Seguros y credenciales'

    def __str__(self):
        return self.name


class ExtracurricularActivity(PricingRow):
    """Clases extraescolares: anualidad en 10 parcialidades (sep-jun)."""
    name        = models.CharField('Clase', max_length=80)
    levels      = models.CharField('Niveles', max_length=120)
    annual_cost = models.DecimalField('Anualidad (MXN)', max_digits=8, decimal_places=2)

    class Meta(PricingRow.Meta):
        verbose_name = 'Extraescolar'
        verbose_name_plural = 'Extraescolares'

    def __str__(self):
        return self.name


class DaycareRate(PricingRow):
    """Estancia (horario extendido): tarifa por horario."""
    schedule     = models.CharField('Horario', max_length=60)
    service      = models.CharField('Servicio', max_length=120)
    daily_cost   = models.DecimalField(
        'Costo diario (MXN)', max_digits=8, decimal_places=2)
    monthly_cost = models.DecimalField(
        'Costo mensual (MXN)', max_digits=8, decimal_places=2, null=True, blank=True,
        help_text='Vacío = sin tarifa mensual (p. ej. multa).')
    monthly_note = models.CharField(
        'Nota de mensualidad', max_length=120, blank=True, default='',
        help_text='Texto mostrado en lugar (o además) del costo mensual.')

    class Meta(PricingRow.Meta):
        verbose_name = 'Tarifa de estancia'
        verbose_name_plural = 'Estancia'

    def __str__(self):
        return f'{self.schedule} — {self.service}'


class PricingPolicy(PricingRow):
    """Letra chica del flyer: parcialidades, devoluciones, recargos, becas."""
    text = models.TextField('Política')

    class Meta(PricingRow.Meta):
        verbose_name = 'Política de precios'
        verbose_name_plural = 'Políticas de precios'

    def __str__(self):
        return self.text[:60]


class SchoolEvent(models.Model):
    """Calendario escolar (BACKLOG P2-16): holidays, exams, ceremonies, vacations.

    Admin-managed from the portal; the public /calendario page lists the
    current cycle. Separate from bookings.OpenSchoolEvent (visits with capacity).
    """

    class Kind(models.TextChoices):
        HOLIDAY = 'holiday', 'Suspensión de clases'
        VACATION = 'vacation', 'Vacaciones'
        EXAM = 'exam', 'Evaluaciones'
        EVENT = 'event', 'Evento escolar'
        MEETING = 'meeting', 'Junta de padres'
        DEADLINE = 'deadline', 'Fecha límite'

    title = models.CharField('Título', max_length=160)
    kind = models.CharField('Tipo', max_length=12, choices=Kind.choices, default=Kind.EVENT)
    start_date = models.DateField('Inicio')
    end_date = models.DateField('Fin', null=True, blank=True, help_text='Vacío = un solo día.')
    level = models.CharField('Nivel', max_length=12, blank=True,
                             help_text="Vacío = todos; o 'preescolar' / 'primaria' / 'secundaria'.")
    description = models.CharField('Descripción', max_length=300, blank=True)
    is_published = models.BooleanField('Publicado', default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['start_date', 'title']
        verbose_name = 'Evento del calendario'
        verbose_name_plural = 'Calendario escolar'

    def __str__(self):
        return f'{self.start_date} {self.title}'


class Testimonial(models.Model):
    """Family / alumni quotes shown on Home and Admisiones (BACKLOG P2-15).
    Admin-managed; only published rows reach the site."""

    quote = models.TextField('Testimonio', max_length=400)
    author = models.CharField('Nombre', max_length=120)
    role = models.CharField('Relación', max_length=120, blank=True,
                            help_text='Ej. "Mamá de alumno de 3° de primaria" o "Egresado 2019".')
    level = models.CharField('Nivel', max_length=12, blank=True)
    is_published = models.BooleanField('Publicado', default=True)
    order = models.PositiveSmallIntegerField('Orden', default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['order', '-created_at']
        verbose_name = 'Testimonio'
        verbose_name_plural = 'Testimonios'

    def __str__(self):
        return f'{self.author}: {self.quote[:40]}'


# CMS media library lives in content/media.py (model + views); re-exported for migrations/admin.
from .forms import FormDefinition, FormSubmission  # noqa: E402,F401
from .media import MediaAsset  # noqa: E402,F401
from .navigation import Redirect  # noqa: E402,F401
from .pages import Page, PageVersion  # noqa: E402,F401
