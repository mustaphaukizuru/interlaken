"""
banorte_pending_report: card payments staff must look up in MultiCobros.

Emails the active admins two lists from the last ``--hours`` (default 72), real
(PRD) operations only unless ``--include-tests``:

1. «Aprobadas por verificar en MultiCobros»: approvals that reached us through
   the parent's browser and are not matched in MultiCobros yet
   (``BanorteCheckout.needs_verification``). Nothing loads them into the POS
   until they are verified.
2. «Intentos sin respuesta del banco (pueden haberse cobrado)»: attempts whose
   answer never arrived or was not trusted (``multicobros.review_reason``:
   pending past the checkout window, expired, superseded, bank timeout).

Declined payments are never listed (the bank answered: no charge), nor what
staff or an uploaded MultiCobros report already closed. Uploading the report
in Cafetería → Depósitos settles the approved attempts and closes the ones it
proves were not charged (owner points 2026-12-01, D4), so they leave this list
by themselves.

It also checks the card success rate (``ops_alerts.check_card_success_rate``):
during school hours, 3 or more attempts in the last 2 hours and none approved,
not all of them bank declines, emails the admins (once a day per set of
reasons).

It runs hourly (deploy/crontab.example) but stays quiet unless something is
new: each operation is emailed once, plus at most one reminder after 24 h
while it is still open; a resolved one never appears again. Nothing pending,
no email. ``--no-email`` only prints.

    python manage.py banorte_pending_report [--hours 72] [--include-tests] [--no-email]
"""

from datetime import datetime, timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from apps.core.models import OpsStatus
from apps.core.plurals import count
from apps.payments import ops_alerts
from apps.payments.models import BanorteCheckout, Payment
from apps.payments.multicobros import review_reason

STATE_KEY = "banorte_pending_report"
# An operation already emailed is reminded once, this long after.
REMIND_AFTER = timedelta(hours=24)

VERIFY = "v"  # approved, to verify in MultiCobros
ATTEMPT = "a"  # unanswered attempt, may have been charged

SECTION_TITLES = {
    VERIFY: "Aprobadas por verificar en MultiCobros",
    ATTEMPT: "Intentos sin respuesta del banco (pueden haberse cobrado)",
}
SECTION_HELP = {
    VERIFY: (
        "El banco las aprobó, pero no se cargan en el POS hasta verificarlas en MultiCobros: "
        "suba el reporte en Cafetería → Depósitos («Subir reporte de MultiCobros») o use "
        "«Verificar en MultiCobros» en cada una."
    ),
    ATTEMPT: (
        "Banorte no respondió, así que la tarjeta pudo haberse cobrado. Suba el reporte de "
        "MultiCobros en Cafetería → Depósitos con al menos los últimos 7 días: los intentos que "
        "aparecen aprobados se acreditan una sola vez y los que no aparecen se cierran solos como "
        "no cobrados. Lo que el reporte no resuelva se cierra con «Conciliar con MultiCobros»."
    ),
}
FOOTER = (
    "Los pagos rechazados por el banco no aparecen en este correo. No use un ajuste manual de "
    "saldo para estos pagos: si después llega la respuesta del banco, el saldo se acreditaría "
    "dos veces."
)


def _key(kind: str, payment_id: int) -> str:
    return f"{kind}:{payment_id}"


def _load_state(now) -> dict:
    """``{key: {"first": iso, "reminded": bool}}``. The format before 2026-12
    (``{"reported": [payment ids], "alerted_at": iso}``) only had attempts: they
    count as already emailed at ``alerted_at``, so the deploy sends nothing again."""
    state = OpsStatus.get(STATE_KEY) or {}
    items = state.get("items")
    if isinstance(items, dict):
        return dict(items)
    first = state.get("alerted_at") or now.isoformat()
    return {
        _key(ATTEMPT, pk): {"first": first, "reminded": False} for pk in state.get("reported") or []
    }


def _first_at(entry: dict, now):
    try:
        return datetime.fromisoformat(entry.get("first") or "")
    except ValueError:
        return now


class Command(BaseCommand):
    help = "List (and email) Banorte operations that need a MultiCobros check."

    def add_arguments(self, parser):
        parser.add_argument("--hours", type=int, default=72)
        parser.add_argument("--include-tests", action="store_true")
        parser.add_argument("--no-email", action="store_true")

    def handle(self, *args, hours, include_tests, no_email, **options):
        now = timezone.now()
        self._success_rate(now, include_tests=include_tests, send=not no_email)
        since = now - timedelta(hours=hours)
        checkouts = BanorteCheckout.objects.filter(created_at__gte=since).select_related(
            "payment__related_topup__student__user"
        )
        if not include_tests:
            checkouts = checkouts.filter(mode="PRD")

        pending = []  # (key, kind, line)
        for checkout in checkouts.order_by("created_at"):
            payment = checkout.payment
            if payment.status == Payment.Status.SUCCESS and checkout.needs_verification:
                kind, reason = VERIFY, "aprobada, falta verificarla en MultiCobros"
            else:
                reason = review_reason(payment, checkout, now)
                if reason is None:
                    continue
                kind = ATTEMPT
            topup = payment.related_topup
            student = topup.student.user.full_name if topup else "-"
            if topup is None:
                # One card payment for several children (D3).
                from apps.cafeteria.services import payment_topups

                names = [t.student.user.full_name for t in payment_topups(payment)]
                if names:
                    student = "varios: " + ", ".join(names)
            line = (
                f"{timezone.localtime(checkout.created_at):%d/%m/%Y %H:%M} · {student} · "
                f"${payment.amount} · número de control {checkout.control_number} "
                f"(pago #{payment.pk}, modo {checkout.mode}): {reason}"
            )
            pending.append((_key(kind, payment.pk), kind, line))

        if not pending:
            if not no_email and OpsStatus.get(STATE_KEY):
                OpsStatus.set(STATE_KEY, {})
            self.stdout.write(f"Banorte: nothing to check in the last {hours} h")
            return
        for _, kind, line in pending:
            self.stdout.write(f"[{SECTION_TITLES[kind]}] {line}")
        if no_email:
            return

        state = _load_state(now)
        news, reminders = [], []
        for key, kind, line in pending:
            entry = state.get(key)
            if entry is None:
                news.append((key, kind, line))
            elif not entry.get("reminded") and now - _first_at(entry, now) >= REMIND_AFTER:
                reminders.append((key, kind, line))
        # Resolved operations drop out of the state: never listed again.
        current = {key for key, _, _ in pending}
        kept = {key: entry for key, entry in state.items() if key in current}
        if not news and not reminders:
            if kept != state:
                OpsStatus.set(STATE_KEY, {"items": kept})
            self.stdout.write("already reported; nothing new and no reminder due")
            return

        listed = news + reminders
        sent = ops_alerts.email_admins(
            "Interlaken: "
            f"{count(len(listed), 'pago Banorte', 'pagos Banorte')} por revisar en MultiCobros",
            self._body(listed, {key for key, _, _ in reminders}, pending),
        )
        if sent:
            for key, _, _ in news:
                kept[key] = {"first": now.isoformat(), "reminded": False}
            for key, _, _ in reminders:
                kept[key] = {**kept[key], "reminded": True}
            OpsStatus.set(STATE_KEY, {"items": kept, "alerted_at": now.isoformat()})
        self.stdout.write(f'report email {"sent" if sent else "NOT sent"} to {sent} admin(s)')

    def _success_rate(self, now, *, include_tests, send):
        """Card payments broken for everyone? (``ops_alerts.check_card_success_rate``).
        Never stops the MultiCobros list below."""
        try:
            rate = ops_alerts.check_card_success_rate(now, include_tests=include_tests, send=send)
        except Exception as exc:  # noqa: BLE001 (the list must still go out)
            self.stderr.write(f"card success-rate check failed: {type(exc).__name__}: {exc}")
            return
        self.stdout.write(
            f"Card attempts in the last 2 h: {rate['attempts']}, approved {rate['approved']}"
            + (f"; ALERT (email to {rate['sent']} admin(s))" if rate["triggered"] else "")
        )

    @staticmethod
    def _body(listed, reminder_keys, pending) -> str:
        parts = []
        for kind in (VERIFY, ATTEMPT):
            lines = [
                f"- {line}{' (recordatorio)' if key in reminder_keys else ''}"
                for key, k, line in listed
                if k == kind
            ]
            if lines:
                parts.append(
                    f"{SECTION_TITLES[kind]}:\n" + "\n".join(lines) + f"\n\n{SECTION_HELP[kind]}"
                )
        to_verify = sum(1 for _, k, _ in pending if k == VERIFY)
        attempts = sum(1 for _, k, _ in pending if k == ATTEMPT)
        totals = (
            "Pendientes en total: "
            f"{count(to_verify, 'aprobada por verificar', 'aprobadas por verificar')} y "
            f"{count(attempts, 'intento sin respuesta', 'intentos sin respuesta')}. "
            "Cada operación se avisa una vez y se recuerda una sola vez al día siguiente; la "
            "lista completa está en Cafetería → Depósitos."
        )
        return "\n\n".join([*parts, totals, FOOTER])
