"""
payments_weekly_summary: the Monday email about last week's card payments.

For the week that just ended (Monday to Sunday, Mexico City time): attempts,
approved payments and their total, the approval rate and its change against
the week before, failures by reason, attempts the family never finished,
automatic retries and how many ended approved. Plus three things as of now:
card top-ups still to verify in MultiCobros, the days left on the Banorte
certificate and the result of the last daily probe.

It goes to the same people as every other card-payment alert
(``ops_alerts.admin_recipients``: the active admins), built with the school's
email design (``portal.emailing.EmailContent``). The numbers are the ones the
«Salud de pagos» panel shows (``payments.health``).

Sent once per ISO week: the week is stamped in ``OpsStatus``
(``payments_weekly_summary``) only after the email went out, so a second run
does nothing and a run that could not send is tried again by the next one
(the crontab runs it twice on Monday morning for that reason).

    python manage.py payments_weekly_summary             # send, once per week
    python manage.py payments_weekly_summary --dry-run   # print it, send nothing
"""

from datetime import datetime, time, timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from apps.core.models import OpsStatus
from apps.core.plurals import count
from apps.payments import health, ops_alerts
from apps.portal.emailing import EmailContent, long_date, money, portal_url, render_text

STATE_KEY = "payments_weekly_summary"
CONSOLE_PATH = "/admin/pagos"


def last_week(now=None):
    """``(start, end, label)`` of the last complete week in school time:
    Monday 00:00 to the next Monday 00:00, and its ISO label (``2026-W49``)."""
    today = timezone.localtime(now or timezone.now(), ops_alerts.SCHOOL_TZ).date()
    monday = today - timedelta(days=today.weekday() + 7)
    start = datetime.combine(monday, time.min, tzinfo=ops_alerts.SCHOOL_TZ)
    iso = monday.isocalendar()
    return start, start + timedelta(days=7), f"{iso.year}-W{iso.week:02d}"


def _rate_line(week, previous) -> str:
    rate, before = week["approval_rate"], previous["approval_rate"]
    if rate is None:
        return "Sin pagos con respuesta del banco esta semana"
    if before is None:
        return f"{rate}% (la semana anterior no hubo pagos con respuesta)"
    change = rate - before
    if change == 0:
        return f"{rate}% (igual que la semana anterior)"
    points = count(abs(change), "punto", "puntos")
    return (
        f"{rate}% ({points} {'más' if change > 0 else 'menos'} que la semana anterior: {before}%)"
    )


def _certificate_line(cert) -> str:
    if cert["state"] == "missing":
        return "No hay certificado configurado"
    if cert["state"] == "unreadable":
        return "No se puede leer: avise a soporte técnico"
    expires = long_date(datetime.fromisoformat(cert["expires_at"]))
    if cert["state"] == "expired":
        return f"Venció el {expires}: solicite el vigente a Banorte"
    days = count(cert["days_left"], "día", "días")
    if cert["state"] == "expiring":
        return f"Vence en {days} ({expires}): solicite el nuevo a Banorte"
    return f"Vence en {days} ({expires})"


def _probe_line(probe) -> str:
    if probe["state"] == "never":
        return "Aún no se ha ejecutado"
    when = long_date(datetime.fromisoformat(probe["at"]), with_time=True)
    if probe["state"] == "ok":
        return f"Correcta ({when})"
    failed = ", ".join(c["label"] for c in probe["failed"]) or "sin detalle"
    return f"Falló ({when}): {failed}"


def build(now=None) -> tuple[str, str, EmailContent]:
    """``(week label, subject, content)`` of the summary for the last week."""
    now = now or timezone.now()
    start, end, label = last_week(now)
    week = health.summarize(health.card_payments(start, end))
    previous = health.summarize(health.card_payments(start - timedelta(days=7), start))
    pending = health.to_verify()
    cert = health.certificate_status(now)
    probe = health.probe_status(now)

    sunday = (end - timedelta(days=1)).date()
    span = f"del {long_date(start.date())} al {long_date(sunday)}"
    retries = week["auto_retries"]
    details = [
        ("Intentos de pago", str(week["attempts"])),
        ("Tasa de aprobación", _rate_line(week, previous)),
        ("Pagos fallidos", str(week["failed"])),
        ("Pagos sin terminar", str(week["abandoned"])),
        (
            "Reintentos automáticos",
            (
                f"{retries}, de los cuales {week['auto_retries_approved']} "
                f"{'terminó aprobado' if week['auto_retries_approved'] == 1 else 'terminaron aprobados'}"
                if retries
                else "Ninguno"
            ),
        ),
        (
            "Recargas por verificar en MultiCobros",
            f"{pending['count']} por {money(pending['total'])}" if pending["count"] else "Ninguna",
        ),
        ("Certificado de Banorte", _certificate_line(cert)),
        ("Prueba diaria de Banorte", _probe_line(probe)),
    ]
    attention = cert["state"] != "ok" or probe["state"] == "failed"
    content = EmailContent(
        title="Resumen semanal de pagos con tarjeta",
        intro=f"Semana {span}.",
        category="Pagos con tarjeta",
        tone="warning" if attention else "brand",
        highlight=("Pagos aprobados", f"{week['approved']} por {money(week['approved_amount'])}"),
        details=details,
        list_title="Pagos fallidos y sin terminar, por motivo",
        items=[f"{r['label']}: {r['count']}" for r in week["reasons"]],
        paragraphs=[
            "La tasa de aprobación cuenta solo los pagos que recibieron respuesta del banco. "
            "Los pagos sin terminar son intentos que la familia no completó: no hubo cargo "
            "confirmado.",
            "El certificado, la prueba diaria y las recargas por verificar son los datos de "
            "hoy, no de la semana.",
        ],
        cta_label="Abrir Pagos en línea",
        cta_url=portal_url(CONSOLE_PATH),
        link_fallback=False,
        reason="Aviso interno de la consola del Colegio Interlaken.",
    )
    subject = f"Interlaken: pagos con tarjeta, semana {span}"
    return label, subject, content


class Command(BaseCommand):
    help = "Email the admins last week's card payments summary (once per ISO week)."

    def add_arguments(self, parser):
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Print the email and send nothing (the week is not marked as sent).",
        )

    def handle(self, *args, dry_run, **options):
        label, subject, content = build()
        if dry_run:
            recipients = ops_alerts.admin_recipients()
            self.stdout.write(f"DRY RUN ({label}): would send to {len(recipients)} admin(s)")
            self.stdout.write(f"Asunto: {subject}")
            self.stdout.write("")
            self.stdout.write(render_text(content))
            return
        if (OpsStatus.get(STATE_KEY) or {}).get("week") == label:
            self.stdout.write(f"weekly summary {label}: already sent")
            return
        sent = ops_alerts.email_admins(subject, "", content=content)
        if sent:
            OpsStatus.set(
                STATE_KEY,
                {"week": label, "sent_at": timezone.now().isoformat(), "recipients": sent},
            )
        self.stdout.write(
            f'weekly summary {label}: {"sent" if sent else "NOT sent"} to {sent} admin(s)'
        )
