"""
payments/ops_alerts.py — email the school's admins about Banorte operations.

The VPS has no local `mail`, so cron output only reaches a log nobody reads.
These helpers go through the app's own email pipeline (like
``check_sync_fresh``) and keep their "already told them" stamps in
``OpsStatus`` so an unchanged problem is not emailed every day.
"""

from datetime import datetime, timedelta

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


def should_alert(key: str, fingerprint: str, now=None) -> bool:
    """True when ``fingerprint`` differs from the last alert or that was a week ago."""
    now = now or timezone.now()
    previous = OpsStatus.get(key) or {}
    if previous.get("fingerprint") != fingerprint:
        return True
    sent = previous.get("alerted_at")
    if not sent:
        return True
    try:
        return now - datetime.fromisoformat(sent) >= REMIND_EVERY
    except ValueError:
        return True


def mark_alerted(key: str, fingerprint: str, now=None) -> None:
    now = now or timezone.now()
    OpsStatus.set(key, {"fingerprint": fingerprint, "alerted_at": now.isoformat()})


def clear_alert(key: str) -> None:
    if OpsStatus.get(key):
        OpsStatus.set(key, {})


def email_admins(subject: str, body: str) -> int:
    """Send ``body`` to every active admin. Returns how many were addressed (0 = not sent)."""
    from apps.portal.services import send_email

    recipients = admin_recipients()
    if not recipients:
        return 0
    return len(recipients) if send_email(subject, body, recipients) else 0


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
