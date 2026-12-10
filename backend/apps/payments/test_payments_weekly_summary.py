"""``payments_weekly_summary`` (2026-12-10): the Monday email about last week's
card payments, to the same admins as every other card-payment alert.

Once per ISO week (a second run sends nothing), ``--dry-run`` prints it and
sends nothing, and it never says how money is handed back.
"""

from datetime import datetime, timedelta
from io import StringIO
from zoneinfo import ZoneInfo

import pytest
from django.core.management import call_command
from django.utils import timezone

from apps.accounts.factories import AdminFactory, ParentFactory, UserFactory
from apps.core.models import OpsStatus
from apps.payments import health
from apps.payments import test_banorte as tb
from apps.payments.management.commands import payments_weekly_summary as weekly
from apps.payments.models import BanorteCheckout, Payment
from apps.payments.test_payments_health import pay

banorte = tb.banorte
cert_bundle = tb.cert_bundle

pytestmark = pytest.mark.django_db

MX = ZoneInfo("America/Mexico_City")


@pytest.fixture
def live(banorte):
    banorte.PAYMENTS_LIVE = True
    return banorte


@pytest.fixture
def admins():
    return [
        AdminFactory(email="direccion@interlaken.test"),
        AdminFactory(email="sistemas@interlaken.test"),
    ]


def at(start, days=0, hours=12):
    """``ago`` for a payment ``days`` and ``hours`` into the week that starts at ``start``."""
    return timezone.now() - (start + timedelta(days=days, hours=hours))


def a_week_of_payments():
    """Last week: 4 approved ($750.50), 2 failed, 2 abandoned. The week before:
    1 approved, 1 failed. Returns the week's ``(start, end, label)``."""
    start, end, label = weekly.last_week()
    failed = pay("failed", ago=at(start, 0), stage="bank_unavailable", raw={"auto_retry": True})
    pay(ago=at(start, 0, 13), amount="200.00", raw={"auto_retry": True, "retry_of": failed.pk})
    pay(ago=at(start, 1), amount="100.00")
    pay(ago=at(start, 2), amount="150.50")
    pay(ago=at(start, 6, 23), amount="300.00")  # Sunday night still counts
    pay("failed", ago=at(start, 3), payw="D")
    pay("failed", ago=at(start, 3), stage="cancel")
    pay("failed", ago=at(start, 4), stage="expire")
    # The week before: 1 of 2 approved (50%).
    pay(ago=at(start, -3), amount="999.00")
    pay("failed", ago=at(start, -3), payw="D")
    # This week (after the summary's week): never counted.
    if timezone.now() - end > timedelta(minutes=5):
        late = pay(ago=timezone.now() - end - timedelta(minutes=1), amount="5000.00")
        BanorteCheckout.objects.filter(payment=late).update(verified_at=timezone.now())
    return start, end, label


def run(*args):
    out = StringIO()
    call_command("payments_weekly_summary", *args, stdout=out)
    return out.getvalue()


class TestWeek:
    def test_last_complete_week_in_school_time(self):
        # Monday 2026-12-07 08:00 in Mexico City: the week of Nov 30 to Dec 6.
        now = datetime(2026, 12, 7, 8, 0, tzinfo=MX)
        start, end, label = weekly.last_week(now)
        assert start == datetime(2026, 11, 30, 0, 0, tzinfo=MX)
        assert end == datetime(2026, 12, 7, 0, 0, tzinfo=MX)
        assert label == "2026-W49"
        # Any later day of the week reports the same week.
        assert weekly.last_week(datetime(2026, 12, 13, 23, 59, tzinfo=MX))[2] == "2026-W49"
        assert weekly.last_week(datetime(2026, 12, 14, 0, 1, tzinfo=MX))[2] == "2026-W50"

    def test_sunday_evening_in_mexico_is_not_monday_utc(self):
        # 2026-12-07 02:00 UTC is still Sunday 20:00 in Mexico City.
        now = datetime(2026, 12, 7, 2, 0, tzinfo=ZoneInfo("UTC"))
        assert weekly.last_week(now)[2] == "2026-W48"

    def test_iso_year_at_new_year(self):
        # Monday 2027-01-04: the week of Dec 28 to Jan 3 is ISO week 53 of 2026.
        assert weekly.last_week(datetime(2027, 1, 4, 8, 0, tzinfo=MX))[2] == "2026-W53"


class TestContent:
    def test_the_email(self, live, admins, mailoutbox):
        start, end, label = a_week_of_payments()
        # As of today: one approval still to verify, and a probe result.
        OpsStatus.set(
            health.PROBE_KEY, {"at": timezone.now().isoformat(), "ok": True, "checks": []}
        )
        text = run()
        assert f"weekly summary {label}: sent to 2 admin(s)" in text
        assert len(mailoutbox) == 1
        mail = mailoutbox[0]
        assert sorted(mail.to) == ["direccion@interlaken.test", "sistemas@interlaken.test"]
        assert "pagos con tarjeta, semana del" in mail.subject
        body = mail.body
        assert "Resumen semanal de pagos con tarjeta" in body
        assert "Intentos de pago: 8" in body
        assert "Pagos aprobados: 4 por $750.50" in body
        # 4 of 6 answered = 67%; the week before 1 of 2 = 50%.
        assert "Tasa de aprobación: 67% (17 puntos más que la semana anterior: 50%)" in body
        assert "Pagos fallidos: 2" in body
        assert "Pagos sin terminar: 2" in body
        assert "Reintentos automáticos: 2, de los cuales 1 terminó aprobado" in body
        # Every real approval above is still unverified.
        assert "Recargas por verificar en MultiCobros: 5 por $1,749.50" in body
        assert "Certificado de Banorte: Vence en 36" in body
        assert "Prueba diaria de Banorte: Correcta (" in body
        # Failures by reason, with the existing labels.
        assert "- Rechazado por el banco: 1" in body
        assert "- Banorte no pudo procesar el pago en ese momento: 1" in body
        assert "- Cancelado por el usuario: 1" in body
        assert "- Expirado: 1" in body
        assert "/admin/pagos" in body
        # The school's email design: an HTML part with the same content.
        html = mail.alternatives[0][0]
        assert "Resumen semanal de pagos con tarjeta" in html and "Tasa de aprobación" in html

    def test_plain_spanish_no_em_dashes_no_refund_handling(self, live, admins, mailoutbox):
        a_week_of_payments()
        pay("refunded", ago=at(weekly.last_week()[0], 2), payw="A")
        run()
        mail = mailoutbox[0]
        for text in (mail.subject, mail.body, mail.alternatives[0][0]):
            assert "—" not in text and "–" not in text
            lowered = text.lower()
            for word in ("reembols", "devoluc", "devuelt", "refund"):
                assert word not in lowered
        assert "Ab12" not in mail.body and "EJECUCION01" not in mail.body

    def test_an_empty_week(self, admins, mailoutbox):
        run()
        body = mailoutbox[0].body
        assert "Intentos de pago: 0" in body
        assert "Pagos aprobados: 0 por $0.00" in body
        assert "Tasa de aprobación: Sin pagos con respuesta del banco esta semana" in body
        assert "Reintentos automáticos: Ninguno" in body
        assert "Recargas por verificar en MultiCobros: Ninguna" in body
        assert "Certificado de Banorte: No hay certificado configurado" in body
        assert "Prueba diaria de Banorte: Aún no se ha ejecutado" in body
        assert "por motivo" not in body  # no empty list

    def test_change_against_the_previous_week(self):
        week = {"approval_rate": 80}
        assert (
            weekly._rate_line(week, {"approval_rate": 80}) == "80% (igual que la semana anterior)"
        )
        assert weekly._rate_line(week, {"approval_rate": 81}) == (
            "80% (1 punto menos que la semana anterior: 81%)"
        )
        assert weekly._rate_line(week, {"approval_rate": None}) == (
            "80% (la semana anterior no hubo pagos con respuesta)"
        )

    def test_a_failed_probe_and_an_expiring_certificate_are_said(self, live, admins, mailoutbox):
        _, _, soon = tb._make_cert(days_valid=10)
        live.BANORTE_CERT = soon.decode()
        OpsStatus.set(
            health.PROBE_KEY,
            {
                "at": timezone.now().isoformat(),
                "ok": False,
                "checks": [{"key": "lightbox", "ok": False, "detail": "checkoutV2.js: 404"}],
            },
        )
        run()
        body = mailoutbox[0].body
        assert "solicite el nuevo a Banorte" in body
        assert "Prueba diaria de Banorte: Falló (" in body
        assert "Ventana de pago de Banorte" in body

    def test_simulations_are_left_out_when_live(self, live, admins, mailoutbox):
        start = weekly.last_week()[0]
        pay(ago=at(start, 1), mode="AUT", amount="500.00")
        pay(ago=at(start, 1), amount="80.00")
        run()
        assert "Pagos aprobados: 1 por $80.00" in mailoutbox[0].body


class TestRecipients:
    def test_only_the_active_admins(self, mailoutbox):
        AdminFactory(email="direccion@interlaken.test")
        AdminFactory(email="baja@interlaken.test", is_active=False)
        UserFactory(role="staff", staff_areas=["cafeteria"], email="cafeteria@interlaken.test")
        ParentFactory(email="familia@interlaken.test")
        run()
        assert mailoutbox[0].to == ["direccion@interlaken.test"]

    def test_without_an_admin_nothing_is_sent_and_the_week_stays_due(self, mailoutbox):
        assert "NOT sent" in run()
        assert mailoutbox == [] and OpsStatus.get(weekly.STATE_KEY) is None
        AdminFactory()
        run()
        assert len(mailoutbox) == 1


class TestIdempotency:
    def test_running_twice_sends_once(self, admins, mailoutbox):
        label = weekly.last_week()[2]
        run()
        assert "already sent" in run()
        assert "already sent" in run()
        assert len(mailoutbox) == 1
        state = OpsStatus.get(weekly.STATE_KEY)
        assert state["week"] == label and state["recipients"] == 2

    def test_a_new_week_sends_again(self, admins, mailoutbox):
        OpsStatus.set(weekly.STATE_KEY, {"week": "2020-W01", "sent_at": "x", "recipients": 1})
        run()
        assert len(mailoutbox) == 1

    def test_a_send_that_failed_is_tried_again_by_the_next_run(
        self, admins, mailoutbox, monkeypatch
    ):
        from apps.portal import services

        monkeypatch.setattr(services, "send_email", lambda *a, **k: False)
        assert "NOT sent" in run()
        assert OpsStatus.get(weekly.STATE_KEY) is None
        monkeypatch.undo()
        assert "sent to 2 admin(s)" in run()
        assert len(mailoutbox) == 1


class TestDryRun:
    def test_prints_the_email_and_sends_nothing(self, live, admins, mailoutbox):
        a_week_of_payments()
        text = run("--dry-run")
        assert "DRY RUN" in text and "would send to 2 admin(s)" in text
        assert "Asunto: Interlaken: pagos con tarjeta, semana del" in text
        assert "Intentos de pago: 8" in text
        assert "Tasa de aprobación: 67%" in text
        assert mailoutbox == []
        assert OpsStatus.get(weekly.STATE_KEY) is None
        # The real run still goes out afterwards.
        run()
        assert len(mailoutbox) == 1

    def test_it_only_reads(self, live, admins):
        a_week_of_payments()
        before = (Payment.objects.count(), BanorteCheckout.objects.count())
        stamps = list(Payment.objects.order_by("pk").values_list("pk", "status", "updated_at"))
        run("--dry-run")
        run()
        assert (Payment.objects.count(), BanorteCheckout.objects.count()) == before
        assert (
            list(Payment.objects.order_by("pk").values_list("pk", "status", "updated_at")) == stamps
        )
