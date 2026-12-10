"""
payments/ops_alerts.py — email the school's admins about Banorte operations.

The VPS has no local `mail`, so cron output only reaches a log nobody reads.
These helpers go through the app's own email pipeline (like
``check_sync_fresh``) and keep their "already told them" stamps in
``OpsStatus`` so an unchanged problem is not emailed every day.
"""

from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from django.utils import timezone

from apps.core.models import OpsStatus

# An unchanged problem is re-sent at most this often.
REMIND_EVERY = timedelta(days=7)


def admin_recipients() -> list[str]:
    from apps.accounts.models import User

    return list(
        User.objects.filter(role=User.Role.ADMIN, is_active=True)
        .exclude(email="")
        .values_list("email", flat=True)
    )


def should_alert(key: str, fingerprint: str, now=None, *, remind_every=REMIND_EVERY) -> bool:
    """True when ``fingerprint`` differs from the last alert or that was
    ``remind_every`` ago (a week by default)."""
    now = now or timezone.now()
    previous = OpsStatus.get(key) or {}
    if previous.get("fingerprint") != fingerprint:
        return True
    sent = previous.get("alerted_at")
    if not sent:
        return True
    try:
        return now - datetime.fromisoformat(sent) >= remind_every
    except ValueError:
        return True


def mark_alerted(key: str, fingerprint: str, now=None) -> None:
    now = now or timezone.now()
    OpsStatus.set(key, {"fingerprint": fingerprint, "alerted_at": now.isoformat()})


def clear_alert(key: str) -> None:
    if OpsStatus.get(key):
        OpsStatus.set(key, {})


def email_admins(subject: str, body: str, *, content=None) -> int:
    """Send ``body`` to every active admin. Returns how many were addressed (0 = not sent).

    ``content`` (an ``emailing.EmailContent``) gives the email its structure;
    the plain-text part is then rendered from it and ``body`` is not used."""
    from apps.portal.services import send_email

    recipients = admin_recipients()
    if not recipients:
        return 0
    return len(recipients) if send_email(subject, body, recipients, content=content) else 0


CONFIG_ERROR_KEY = "banorte_config_error"


def alert_config_error(checkout, problem: str) -> int:
    """Email the admins that Banorte rejected an operation for a merchant set-up
    reason (AUT-10, Payworks R/E such as PAYW-3008). Once per distinct problem,
    then weekly while it repeats. Never includes credentials.

    Returns how many admins were addressed (0 = not sent or already told).
    """
    fingerprint = problem[:200]
    if not should_alert(CONFIG_ERROR_KEY, fingerprint):
        return 0
    body = (
        "Banorte rechazó un pago con tarjeta por un problema de configuración del "
        "comercio, no por la tarjeta de la familia. Mientras no se corrija, los pagos "
        "con tarjeta van a fallar.\n\n"
        f"- Problema: {problem}\n"
        f"- Número de control: {checkout.control_number} (pago #{checkout.payment_id}, "
        f"modo {checkout.mode})\n\n"
        "Qué revisar (docs/BANORTE-INTEGRATION.md, secciones 3 y 4): AUT-10 suele ser "
        "el certificado vencido o el usuario/contraseña del motor; PAYW-3008 significa "
        "que BANORTE_TERMINAL_ID no es una terminal de la afiliación (la terminal de "
        "Payworks no siempre es igual a la afiliación); operationError («Revise "
        "parámetros de envío») significa que la plataforma envió un dato que Banorte "
        "no acepta: avise a soporte técnico con este correo. Ejecute "
        "`python manage.py check_banorte` en el servidor después de corregir."
    )
    sent = email_admins("Interlaken: error de configuración en pagos Banorte", body)
    if sent:
        mark_alerted(CONFIG_ERROR_KEY, fingerprint)
    return sent


LIGHTBOX_ERROR_KEY = "banorte_lightbox_error"


def alert_lightbox_error(checkout, problem: str) -> int:
    """Email the admins that Banorte's payment window showed a family an error
    we cannot classify (2026-12-04: families saw «Revise parámetros de envío»
    for two days before anyone on our side knew). Once per distinct message,
    then weekly while it repeats. Never includes credentials or card data.

    Returns how many admins were addressed (0 = not sent or already told).
    """
    fingerprint = problem[:200]
    if not should_alert(LIGHTBOX_ERROR_KEY, fingerprint):
        return 0
    body = (
        "La ventana de pago de Banorte mostró un error a una familia y el pago no se "
        "completó. Si se repite, los pagos con tarjeta pueden estar fallando para "
        "todos.\n\n"
        f"- Mensaje de Banorte: {problem}\n"
        f"- Número de control: {checkout.control_number} (pago #{checkout.payment_id}, "
        f"modo {checkout.mode})\n\n"
        "El pago queda pendiente: si la familia no terminó, vence solo. Revise en "
        "MultiCobros si hubo cargo y, si el mensaje se repite, avise a soporte técnico "
        "con este correo."
    )
    sent = email_admins("Interlaken: error en la ventana de pago de Banorte", body)
    if sent:
        mark_alerted(LIGHTBOX_ERROR_KEY, fingerprint)
    return sent


CHECKOUT_DOWN_KEY = "banorte_checkout_down"


def alert_checkout_unavailable(problem: str, payment_id=None) -> int:
    """Email the admins that a card payment could not even open Banorte's window
    (missing or expired configuration, or parameters Banorte would refuse): until
    it is fixed, every family gets «El pago en línea no está disponible». Once per
    distinct problem, then weekly. Never includes credentials."""
    fingerprint = problem[:200]
    if not should_alert(CHECKOUT_DOWN_KEY, fingerprint):
        return 0
    body = (
        "Un pago con tarjeta no pudo abrir la ventana de Banorte. Mientras no se "
        "corrija, ninguna familia puede pagar con tarjeta (se les ofrece recargar en "
        "la caja de cafetería). No se hizo ningún cargo.\n\n"
        f"- Problema: {problem}\n"
        + (f"- Pago #{payment_id}\n" if payment_id else "")
        + "\nEjecute `python manage.py check_banorte` en el servidor y avise a soporte "
        "técnico con este correo."
    )
    sent = email_admins("Interlaken: los pagos con tarjeta no están disponibles", body)
    if sent:
        mark_alerted(CHECKOUT_DOWN_KEY, fingerprint)
    return sent


# ── card success rate (hourly, from ``banorte_pending_report``) ─────────────

SUCCESS_RATE_KEY = "banorte_success_rate"
SCHOOL_TZ = ZoneInfo("America/Mexico_City")
# Only while families pay: 06:30 to 20:00, Mexico City time.
SCHOOL_HOURS = (time(6, 30), time(20, 0))
SUCCESS_RATE_WINDOW = timedelta(hours=2)
SUCCESS_RATE_MIN_ATTEMPTS = 3
# The card's own bank said no: many of those in a row is not our problem.
_BANK_DECLINES = frozenset({"declined", "card_not_accepted"})
# Not an attempt Banorte judged: the family replaced or cancelled it.
_NOT_JUDGED = frozenset({"superseded", "cancelled"})


def card_attempts_summary(now=None, *, include_tests: bool = False) -> dict:
    """The card attempts of the last ``SUCCESS_RATE_WINDOW`` that reached
    Banorte (``BanorteCheckout``, real PRD unless ``include_tests``).

    Superseded and user-cancelled attempts are left out; a still-pending one
    counts only once Banorte answered something (``last_error``/``event``),
    so a family still typing its card is not a failure. Returns ``{attempts,
    approved, reasons}``: ``reasons`` counts each failure by its
    ``failure_reason`` (``pending`` for an answer we could not settle).
    """
    from .models import BanorteCheckout, Payment

    now = now or timezone.now()
    checkouts = BanorteCheckout.objects.filter(created_at__gte=now - SUCCESS_RATE_WINDOW)
    if not include_tests:
        checkouts = checkouts.filter(mode="PRD")
    attempts, approved, reasons = 0, 0, {}
    for checkout in checkouts.select_related("payment"):
        payment = checkout.payment
        if payment.status in (Payment.Status.SUCCESS, Payment.Status.REFUNDED):
            attempts += 1
            approved += 1
            continue
        if payment.status == Payment.Status.FAILED:
            reason = payment.failure_reason()
            if reason in _NOT_JUDGED:
                continue
        elif checkout.last_error or checkout.event:
            reason = "pending"
        else:
            continue  # still in Banorte's window, no answer yet
        attempts += 1
        reasons[reason] = reasons.get(reason, 0) + 1
    return {"attempts": attempts, "approved": approved, "reasons": reasons}


def in_school_hours(now=None) -> bool:
    local = timezone.localtime(now or timezone.now(), SCHOOL_TZ).time()
    return SCHOOL_HOURS[0] <= local < SCHOOL_HOURS[1]


def check_card_success_rate(now=None, *, include_tests: bool = False, send: bool = True) -> dict:
    """Email the admins when card payments look broken for everyone.

    Trigger (school hours only): in the last 2 hours at least 3 attempts
    reached Banorte (``card_attempts_summary``), none was approved, and not
    every failure is the card's own bank saying no. The 2026-12-03 incident
    (Banorte refused every request for two days) would have been caught on
    the third family. At most one email a day per distinct set of reasons.

    Returns the summary plus ``triggered`` and ``sent`` (admins addressed).
    """
    now = now or timezone.now()
    summary = card_attempts_summary(now, include_tests=include_tests)
    reasons = summary["reasons"]
    triggered = (
        in_school_hours(now)
        and summary["attempts"] >= SUCCESS_RATE_MIN_ATTEMPTS
        and summary["approved"] == 0
        and any(reason not in _BANK_DECLINES for reason in reasons)
    )
    result = {**summary, "triggered": triggered, "sent": 0}
    if not triggered or not send:
        return result
    fingerprint = ",".join(sorted(reasons))
    if not should_alert(SUCCESS_RATE_KEY, fingerprint, now, remind_every=timedelta(days=1)):
        return result
    from .models import FAILURE_LABELS

    lines = "\n".join(
        f"- {FAILURE_LABELS.get(reason, 'Respuesta sin resolver (pendiente)')}: {n}"
        for reason, n in sorted(reasons.items(), key=lambda item: -item[1])
    )
    body = (
        f"En las últimas 2 horas, {summary['attempts']} pagos con tarjeta llegaron a Banorte "
        "y ninguno fue aprobado. Puede ser un problema de la plataforma o de Banorte, no de "
        "las tarjetas de las familias.\n\n"
        f"Resultados:\n{lines}\n\n"
        "Qué revisar: Cafetería → Pagos (el motivo de cada intento), "
        "`python manage.py check_banorte` en el servidor y, si el problema sigue, avise a "
        "soporte técnico con este correo. Mientras tanto las familias pueden recargar en la "
        "caja de cafetería."
    )
    sent = email_admins("Interlaken: ningún pago con tarjeta aprobado en 2 horas", body)
    if sent:
        mark_alerted(SUCCESS_RATE_KEY, fingerprint, now)
    result["sent"] = sent
    return result


# ── the app's automatic load into Loyverse ──────────────────────────────────

PUSH_CRASH_KEY = "loyverse_push_crash"


def alert_push_crash(topup_id, error: Exception) -> int:
    """Email the admins that writing a paid card top-up into Loyverse crashed
    (a bug, not Loyverse being busy). The top-up keeps being retried and goes
    to the staff («Cargar a mano») like any other after repeated failures; this
    tells someone to look at the cause. Once a day per kind of error."""
    kind = type(error).__name__
    if not should_alert(PUSH_CRASH_KEY, kind, remind_every=timedelta(days=1)):
        return 0
    body = (
        "La carga automática de una recarga con tarjeta en Loyverse falló por un error "
        "inesperado. El dinero no se pierde: la app lo vuelve a intentar y, si sigue "
        "fallando, el personal de cafetería recibe el aviso «Cargar a mano».\n\n"
        f"- Recarga #{topup_id}\n- Error: {kind}\n\n"
        "Avise a soporte técnico con este correo para revisar la causa."
    )
    sent = email_admins("Interlaken: error en la carga automática a Loyverse", body)
    if sent:
        mark_alerted(PUSH_CRASH_KEY, kind)
    return sent
