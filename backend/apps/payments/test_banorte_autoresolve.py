"""Owner points 2026-12-01, D4: MultiCobros resolves the unanswered attempts.

Uploading «Subir reporte de MultiCobros» now acts on the attempts Banorte
never answered (``multicobros.review_reason``), each through the locked
function a person would use:

- approved in the file: settled through ``reconcile_approved`` (credited
  exactly once, verified, audited with the uploader);
- declined in the file and never approved: closed through
  ``reconcile_not_charged`` (stage ``mc_declined``);
- absent from a file that runs from the attempt's date to 2 bank days after
  it: closed the same way (stage ``not_found``); not covered yet: left open.

Both closures are soft: a genuine late approval is still credited. Uploading
the same file again changes nothing. ``banorte_pending_report`` lists approved
payments to verify and unanswered attempts in two sections, each operation
once plus one reminder, and never emails when nothing is pending.

Every value here is invented: control numbers, referencias, authorization
codes and names.
"""

from datetime import date, datetime, timedelta
from decimal import Decimal
from io import StringIO
from unittest.mock import patch

import pytest
from django.core.management import call_command
from django.utils import timezone

from apps.accounts.factories import AdminFactory
from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction, TopUpRequest
from apps.cafeteria.services import fail_online_topup
from apps.core.models import AuditLog, OpsStatus
from apps.payments import multicobros as mc
from apps.payments import multicobros_report as mr
from apps.payments import test_verify_approval as tv
from apps.payments.bank_days import add_bank_days, bank_holidays, is_bank_day
from apps.payments.gateways.base import PaymentEvent
from apps.payments.models import BanorteCheckout, Payment
from apps.payments.multicobros import ReconcileError, needs_review_q, reconcile_not_charged
from apps.payments.settlement import settle
from apps.payments.test_multicobros_report import outcome_of, sale, upload, xlsx
from apps.payments.test_verify_approval import card_payment

pytestmark = pytest.mark.django_db

admin = tv.admin
LOYVERSE = "apps.cafeteria.services.get_customer_by_id"
MERCHANT = "7000002"

# Monday 23 November 2026: two bank days later is Wednesday the 25th.
MON = date(2026, 11, 23)
WED = date(2026, 11, 25)


@pytest.fixture(autouse=True)
def merchant(settings):
    settings.BANORTE_MERCHANT_ID = MERCHANT


def at(day: date, hour: int = 10, minute: int = 0):
    return timezone.make_aware(datetime(day.year, day.month, day.day, hour, minute))


def attempt(day: date = MON, *, stage="supersede", amount="150.00", student=None, hour=10):
    """An unanswered real (PRD) attempt, the way production leaves it."""
    checkout = card_payment(
        amount,
        student=student,
        resultado="",
        settled=False,
        codigo_aut="",
        referencia="",
        when=at(day, hour),
    )
    payment = Payment.objects.get(pk=checkout.payment_id)
    Payment.objects.filter(pk=payment.pk).update(created_at=at(day, hour))
    payment.refresh_from_db()
    if stage:
        payment.mark_failed("t", stage=stage)
        fail_online_topup(payment)
    checkout.refresh_from_db()
    return checkout


def other(day: date, n: int = 1):
    """A sale of another channel dated ``day``: it only sets the file's dates."""
    return sale(
        None,
        **{
            "Fecha de Transacción": day.strftime("%d/%m/%Y"),
            "Número de Control": f"OTRO{day:%m%d}{n:04d}",
            "Referencia": f"80{day:%m%d}{n:06d}",
        },
    )


def approved_row(checkout, **over):
    return sale(
        checkout,
        **{"Referencia": "700000000123", "Código de Autorización": "0A1B2C", **over},
    )


def stage_of(checkout) -> str:
    return Payment.objects.get(pk=checkout.payment_id).failure_stage()


def ledger_rows(checkout) -> int:
    return CafeteriaTransaction.objects.filter(
        loyverse_receipt_id=f"topup-payment-{checkout.payment_id}"
    ).count()


# ── bank days ────────────────────────────────────────────────


class TestBankDays:
    def test_weekends_never_count(self):
        assert add_bank_days(date(2026, 11, 26), 2) == date(2026, 11, 30)  # Thu → Mon
        assert add_bank_days(date(2026, 11, 27), 2) == date(2026, 12, 1)  # Fri → Tue
        assert add_bank_days(date(2026, 11, 28), 2) == date(2026, 12, 1)  # Sat → Tue
        assert add_bank_days(MON, 2) == WED

    def test_mexican_bank_holidays_never_count(self):
        holidays = bank_holidays(2026)
        assert date(2026, 4, 2) in holidays and date(2026, 4, 3) in holidays  # Holy Thu, Fri
        assert date(2026, 2, 2) in holidays  # first Monday of February
        assert date(2026, 3, 16) in holidays  # third Monday of March
        assert date(2026, 11, 16) in holidays  # third Monday of November
        assert date(2026, 12, 12) in holidays and date(2026, 11, 2) in holidays
        assert not is_bank_day(date(2026, 12, 25))
        # Wednesday 1 April 2026: Thursday and Friday are Holy Week.
        assert add_bank_days(date(2026, 4, 1), 2) == date(2026, 4, 7)
        assert add_bank_days(date(2026, 12, 24), 2) == date(2026, 12, 29)
        assert date(2027, 3, 25) in bank_holidays(2027)  # Holy Thursday 2027


# ── absent from the file ─────────────────────────────────────


class TestAbsent:
    def test_closed_as_not_charged_when_the_file_runs_two_bank_days_past_it(
        self, api_client, admin
    ):
        checkout = attempt()
        f = xlsx([other(MON), other(WED)])
        preview = upload(api_client, f)
        row = outcome_of(preview, checkout.control_number)
        assert row["outcome"] == "no_cobrado" and row["auto"] is True and row["line"] is None
        assert "No aparece en MultiCobros" in row["message"]
        assert preview.data["actions"] == {"verificar": 0, "acreditar": 0, "cerrar": 1}
        assert stage_of(checkout) == "supersede"  # the preview writes nothing

        done = upload(api_client, f, dry_run=False)
        assert done.status_code == 200, done.data
        assert done.data["closed"] == 1 and done.data["settled"] == 0
        assert "Cerrado como no cobrado" in outcome_of(done, checkout.control_number)["message"]
        payment = Payment.objects.get(pk=checkout.payment_id)
        assert payment.failure_stage() == "not_found" and payment.is_soft_failed()
        assert payment.failure_label() == "No cobrado (no aparece en MultiCobros)"
        assert payment.gateway_raw["multicobros_report"] == {
            "from": "2026-11-23",
            "to": "2026-11-25",
            "declined": False,
            "via": "multicobros-upload",
        }
        assert not Payment.objects.filter(needs_review_q(), pk=payment.pk).exists()
        log = AuditLog.objects.get(context="payments.banorte.reconcile", object_id=str(payment.pk))
        assert log.actor == admin
        assert log.changes["banorte_reconciled"] == "not_charged"
        assert log.changes["via"] == "multicobros-upload"
        assert log.changes["previous"] == {"status": "failed", "stage": "supersede"}
        [summary] = AuditLog.objects.filter(context=mr.AUDIT_CONTEXT)
        assert summary.changes["counts"]["cerradas"] == 1

    def test_uploading_the_same_file_again_changes_nothing(self, api_client, admin):
        checkout = attempt()
        f = xlsx([other(MON), other(WED)])
        upload(api_client, f, dry_run=False)
        logs = AuditLog.objects.filter(context="payments.banorte.reconcile").count()
        again = upload(api_client, f, dry_run=False)
        assert again.data["closed"] == 0
        assert checkout.control_number not in {r["control_number"] for r in again.data["rows"]}
        assert AuditLog.objects.filter(context="payments.banorte.reconcile").count() == logs
        assert stage_of(checkout) == "not_found"

    def test_left_open_while_the_file_does_not_reach_two_bank_days(self, api_client, admin):
        checkout = attempt()
        f = xlsx([other(MON), other(MON + timedelta(days=1))])  # up to Tuesday only
        row = outcome_of(upload(api_client, f), checkout.control_number)
        assert row["outcome"] == "intento_abierto" and row["auto"] is False
        assert "25/11/2026" in row["message"]
        done = upload(api_client, f, dry_run=False)
        assert done.data["closed"] == 0
        assert stage_of(checkout) == "supersede"
        assert Payment.objects.filter(needs_review_q(), pk=checkout.payment_id).exists()

    def test_an_attempt_before_the_files_first_day_is_not_judged(self, api_client, admin):
        checkout = attempt(MON - timedelta(days=1))
        resp = upload(api_client, xlsx([other(MON), other(WED)]), dry_run=False)
        assert checkout.control_number not in {r["control_number"] for r in resp.data["rows"]}
        assert stage_of(checkout) == "supersede"

    @pytest.mark.parametrize("stage", ["expire", "bank_timeout"])
    def test_every_unanswered_stage_closes(self, api_client, admin, stage):
        checkout = attempt(stage=stage)
        upload(api_client, xlsx([other(MON), other(WED)]), dry_run=False)
        assert stage_of(checkout) == "not_found"

    def test_a_pending_attempt_past_the_window_closes_and_a_fresh_one_does_not(
        self, api_client, admin
    ):
        stale = attempt(stage="")
        fresh = card_payment(
            "90.00", resultado="", settled=False, codigo_aut="", referencia="", when=at(WED, 9)
        )
        # Fresh: a parent still paying (younger than the checkout window).
        Payment.objects.filter(pk=fresh.payment_id).update(created_at=timezone.now())
        upload(api_client, xlsx([other(MON), other(WED)]), dry_run=False)
        assert stage_of(stale) == "not_found"
        assert Payment.objects.get(pk=fresh.payment_id).status == Payment.Status.PENDING

    def test_a_later_approved_payment_of_the_same_child_never_closes_it_alone(
        self, api_client, admin
    ):
        """The child paid again and that payment is approved and in the file;
        the superseded attempt is still open until the file covers its days."""
        first = attempt()
        student = first.payment.related_topup.student
        retry = card_payment("150.00", student=student, when=at(MON, 11))
        f = xlsx([sale(retry)])  # Monday only
        resp = upload(api_client, f, dry_run=False)
        assert outcome_of(resp, retry.control_number)["outcome"] == "verificar"
        assert outcome_of(resp, first.control_number)["outcome"] == "intento_abierto"
        assert stage_of(first) == "supersede"
        # Covered by a wider report: now the file decides, not the retry.
        upload(api_client, xlsx([sale(retry), other(WED)]), dry_run=False)
        assert stage_of(first) == "not_found"

    def test_a_closed_attempt_still_credits_a_genuine_late_approval(self, api_client, admin):
        checkout = attempt()
        upload(api_client, xlsx([other(MON), other(WED)]), dry_run=False)
        assert stage_of(checkout) == "not_found"
        settle(
            PaymentEvent(
                checkout.payment_id, "success", checkout.control_number, {}, reference="7001"
            ),
            actor_label="test",
        )
        payment = Payment.objects.get(pk=checkout.payment_id)
        assert payment.status == Payment.Status.SUCCESS
        assert payment.related_topup.status == TopUpRequest.Status.PAID

    def test_a_bank_timeout_family_is_told_nothing_was_charged(self, api_client, admin):
        from apps.portal.models import Notification

        checkout = attempt(stage="bank_timeout")
        upload(api_client, xlsx([other(MON), other(WED)]), dry_run=False)
        assert Notification.objects.filter(
            user=checkout.payment.user, title="Pago de recarga no realizado"
        ).exists()


# ── declined in the file ─────────────────────────────────────


class TestDeclined:
    def test_declined_and_never_approved_closes_as_declined(self, api_client, admin):
        checkout = attempt(MON)
        f = xlsx([sale(checkout, **{"Resultado Payworks": "D", "Descripción": "Declinada"})])
        row = outcome_of(upload(api_client, f), checkout.control_number)
        assert row["outcome"] == "no_cobrado" and row["line"] == 2
        done = upload(api_client, f, dry_run=False)
        assert done.data["closed"] == 1
        payment = Payment.objects.get(pk=checkout.payment_id)
        assert payment.failure_stage() == "mc_declined" and payment.is_soft_failed()
        assert payment.failure_reason() == "declined"
        assert payment.failure_label() == "Rechazado por el banco"
        assert payment.gateway_raw["multicobros_report"]["declined"] is True

    def test_declined_then_approved_with_the_same_control_is_settled_not_closed(
        self, api_client, admin
    ):
        checkout = attempt(MON)
        declined = sale(checkout, **{"Resultado Payworks": "D", "Referencia": "700000000122"})
        f = xlsx([declined, approved_row(checkout)])
        rows = [
            r
            for r in upload(api_client, f).data["rows"]
            if r["control_number"] == checkout.control_number
        ]
        assert [r["outcome"] for r in rows] == ["rechazada", "por_conciliar"]
        upload(api_client, f, dry_run=False)
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.SUCCESS

    def test_a_declined_final_payment_is_left_alone(self, api_client, admin):
        checkout = card_payment(
            "120.00", resultado="D", settled=False, codigo_aut="", referencia="", when=at(MON)
        )
        settle(
            PaymentEvent(checkout.payment_id, "failed", checkout.control_number, {}),
            actor_label="test",
        )
        f = xlsx([sale(checkout, **{"Resultado Payworks": "D"})])
        assert outcome_of(upload(api_client, f), checkout.control_number)["outcome"] == "rechazada"
        assert upload(api_client, f, dry_run=False).data["closed"] == 0


# ── approved in the file ─────────────────────────────────────


class TestApproved:
    def test_settled_through_reconcile_approved_once_and_verified(self, api_client, admin):
        checkout = attempt(MON)
        student = checkout.payment.related_topup.student
        CafeteriaBalance.objects.create(
            student=student, balance=Decimal("3"), last_synced=timezone.now()
        )
        f = xlsx([approved_row(checkout)])
        preview = upload(api_client, f)
        row = outcome_of(preview, checkout.control_number)
        assert row["outcome"] == "por_conciliar" and row["auto"] is True
        assert "Al confirmar se acredita" in row["message"]
        assert preview.data["actions"]["acreditar"] == 1

        with (
            patch(
                "apps.payments.multicobros_report.reconcile_approved", wraps=mc.reconcile_approved
            ) as rule,
            patch(LOYVERSE, return_value={"id": student.loyverse_id, "total_points": 153}),
        ):
            done = upload(api_client, f, dry_run=False)
        assert rule.call_count == 1
        assert rule.call_args.kwargs["via"] == "multicobros-upload"
        assert rule.call_args.kwargs["actor"] == admin
        assert done.data["settled"] == 1
        # «Aplicados» and «Esperan» count verified approvals only.
        assert done.data["verified"] == 0 and done.data["applied"] == 0
        row = outcome_of(done, checkout.control_number)
        assert row["outcome"] == "conciliada" and row["apply_state"] == "applied"

        payment = Payment.objects.get(pk=checkout.payment_id)
        assert payment.status == Payment.Status.SUCCESS
        fresh = BanorteCheckout.objects.get(pk=checkout.pk)
        assert fresh.verified_by == admin and fresh.referencia == "700000000123"
        assert ledger_rows(checkout) == 1
        assert CafeteriaBalance.objects.get(student=student).balance == Decimal("153")
        log = AuditLog.objects.get(context="payments.banorte.reconcile", object_id=str(payment.pk))
        assert log.changes["banorte_reconciled"] == "approved"
        assert log.changes["via"] == "multicobros-upload"

        # The same file again: nothing moves.
        with patch(LOYVERSE, return_value={"id": student.loyverse_id, "total_points": 153}):
            again = upload(api_client, f, dry_run=False)
        assert again.data["settled"] == 0
        assert outcome_of(again, checkout.control_number)["outcome"] == "ya_verificada"
        assert ledger_rows(checkout) == 1
        assert CafeteriaBalance.objects.get(student=student).balance == Decimal("153")

    def test_the_same_sale_twice_in_the_file_settles_once(self, api_client, admin):
        checkout = attempt(MON)
        with patch(
            "apps.payments.multicobros_report.reconcile_approved", wraps=mc.reconcile_approved
        ) as rule:
            done = upload(
                api_client, xlsx([approved_row(checkout), approved_row(checkout)]), dry_run=False
            )
        assert rule.call_count == 1 and done.data["settled"] == 1
        rows = [r for r in done.data["rows"] if r["control_number"] == checkout.control_number]
        assert [r["outcome"] for r in rows] == ["conciliada", "por_conciliar"]
        assert "se acredita una sola vez" in rows[1]["message"] and rows[1]["auto"] is False
        assert ledger_rows(checkout) == 0  # PAID: the wallet waits for the POS load
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.SUCCESS

    def test_values_the_dialog_would_refuse_are_left_for_a_person(self, api_client, admin):
        taken = card_payment(when=at(MON))
        checkout = attempt(MON)
        f = xlsx([approved_row(checkout, Referencia=taken.referencia)])
        row = outcome_of(upload(api_client, f), checkout.control_number)
        assert row["outcome"] == "por_conciliar" and row["auto"] is False
        assert "ya pertenece a otro pago" in row["message"]
        done = upload(api_client, f, dry_run=False)
        assert done.data["settled"] == 0
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.FAILED

    def test_out_of_time_rows_are_left_por_conciliar(self, api_client, admin):
        checkout = attempt(MON)
        with patch.object(mr, "SETTLE_BUDGET_SECONDS", -1):
            done = upload(api_client, xlsx([approved_row(checkout)]), dry_run=False)
        row = outcome_of(done, checkout.control_number)
        assert row["outcome"] == "por_conciliar" and "se acabó el tiempo" in row["message"]
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.FAILED

    def test_an_approved_attempt_is_never_also_closed(self, api_client, admin):
        checkout = attempt(MON)
        done = upload(api_client, xlsx([approved_row(checkout), other(WED)]), dry_run=False)
        assert done.data["settled"] == 1 and done.data["closed"] == 0
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.SUCCESS


# ── reconcile_not_charged itself ─────────────────────────────


class TestReconcileNotCharged:
    def test_refuses_a_settled_payment(self, admin):
        checkout = card_payment(when=at(MON))
        with pytest.raises(ReconcileError) as exc:
            reconcile_not_charged(checkout.payment_id, actor=admin)
        assert exc.value.status == 409
        assert Payment.objects.get(pk=checkout.payment_id).status == Payment.Status.SUCCESS

    def test_refuses_what_staff_closed_as_cancelled(self, admin):
        checkout = attempt(stage="cancel")
        with pytest.raises(ReconcileError):
            reconcile_not_charged(checkout.payment_id, actor=admin)

    def test_twice_is_a_no_op(self, admin):
        checkout = attempt()
        assert reconcile_not_charged(checkout.payment_id, actor=admin).detail == "closed"
        assert reconcile_not_charged(checkout.payment_id, actor=admin).detail == "already_processed"
        assert AuditLog.objects.filter(context="payments.banorte.reconcile").count() == 1


# ── the email ────────────────────────────────────────────────


def _recent_attempt(hours_ago=1, stage="expire"):
    when = timezone.now() - timedelta(hours=hours_ago)
    checkout = card_payment(
        "75.00", resultado="", settled=False, codigo_aut="", referencia="", when=when
    )
    Payment.objects.filter(pk=checkout.payment_id).update(created_at=when)
    payment = Payment.objects.get(pk=checkout.payment_id)
    payment.mark_failed("t", stage=stage)
    return checkout


def _reports(mailoutbox):
    return [m for m in mailoutbox if "por revisar en MultiCobros" in m.subject]


class TestPendingEmail:
    @pytest.fixture(autouse=True)
    def direccion(self, db):
        return AdminFactory(email="direccion@interlaken.test")

    def test_two_sections_and_the_footer(self, mailoutbox):
        unanswered = _recent_attempt()
        to_verify = card_payment(when=timezone.now() - timedelta(hours=2))
        call_command("banorte_pending_report", stdout=StringIO())
        [mail] = _reports(mailoutbox)
        body = mail.body
        assert "2 pagos Banorte por revisar" in mail.subject
        first = body.index("Aprobadas por verificar en MultiCobros:")
        second = body.index("Intentos sin respuesta del banco (pueden haberse cobrado):")
        assert first < body.index(to_verify.control_number) < second
        assert second < body.index(unanswered.control_number)
        assert body.rstrip().endswith(
            "si después llega la respuesta del banco, el saldo se acreditaría dos veces."
        )
        assert "Los pagos rechazados por el banco no aparecen en este correo." in body

    def test_declined_cancelled_and_closed_ones_are_never_listed(self, mailoutbox, admin):
        declined = card_payment(
            "80.00",
            resultado="D",
            settled=False,
            codigo_aut="",
            referencia="",
            when=timezone.now() - timedelta(hours=1),
        )
        settle(
            PaymentEvent(declined.payment_id, "failed", declined.control_number, {}),
            actor_label="test",
        )
        cancelled = _recent_attempt(stage="cancel")
        closed = _recent_attempt()
        reconcile_not_charged(closed.payment_id, actor=admin)
        out = StringIO()
        call_command("banorte_pending_report", stdout=out)
        assert "nothing to check" in out.getvalue()
        assert _reports(mailoutbox) == []
        for c in (declined, cancelled, closed):
            assert c.control_number not in out.getvalue()

    def test_each_operation_once_then_one_reminder_after_24_hours(self, mailoutbox):
        checkout = _recent_attempt()
        call_command("banorte_pending_report", stdout=StringIO())
        call_command("banorte_pending_report", stdout=StringIO())
        assert len(_reports(mailoutbox)) == 1

        # 25 hours later (the state's clock moved back instead of the clock).
        mr_state = "banorte_pending_report"
        state = OpsStatus.get(mr_state)
        key = f"a:{checkout.payment_id}"
        state["items"][key]["first"] = (timezone.now() - timedelta(hours=25)).isoformat()
        OpsStatus.set(mr_state, state)
        call_command("banorte_pending_report", stdout=StringIO())
        reports = _reports(mailoutbox)
        assert len(reports) == 2
        assert f"{checkout.control_number}" in reports[1].body
        assert "(recordatorio)" in reports[1].body

        # Reminded once: never again, however long it stays open.
        call_command("banorte_pending_report", stdout=StringIO())
        state = OpsStatus.get(mr_state)
        state["items"][key]["first"] = (timezone.now() - timedelta(hours=80)).isoformat()
        OpsStatus.set(mr_state, state)
        call_command("banorte_pending_report", stdout=StringIO())
        assert len(_reports(mailoutbox)) == 2

    def test_a_new_operation_emails_only_the_new_one(self, mailoutbox):
        old = _recent_attempt(hours_ago=3)
        call_command("banorte_pending_report", stdout=StringIO())
        new = _recent_attempt()
        call_command("banorte_pending_report", stdout=StringIO())
        reports = _reports(mailoutbox)
        assert len(reports) == 2
        assert new.control_number in reports[1].body
        assert old.control_number not in reports[1].body
        assert "2 intentos sin respuesta" in reports[1].body  # the totals line

    def test_a_resolved_operation_never_appears_again(self, mailoutbox, admin):
        checkout = _recent_attempt()
        call_command("banorte_pending_report", stdout=StringIO())
        reconcile_not_charged(checkout.payment_id, actor=admin)
        _recent_attempt()
        call_command("banorte_pending_report", stdout=StringIO())
        reports = _reports(mailoutbox)
        assert len(reports) == 2 and checkout.control_number not in reports[1].body
        assert f"a:{checkout.payment_id}" not in OpsStatus.get("banorte_pending_report")["items"]

    def test_the_old_state_format_does_not_resend_after_the_deploy(self, mailoutbox):
        checkout = _recent_attempt()
        OpsStatus.set(
            "banorte_pending_report",
            {"reported": [checkout.payment_id], "alerted_at": timezone.now().isoformat()},
        )
        call_command("banorte_pending_report", stdout=StringIO())
        assert _reports(mailoutbox) == []

    def test_nothing_pending_no_email(self, mailoutbox):
        out = StringIO()
        call_command("banorte_pending_report", stdout=out)
        assert "nothing to check" in out.getvalue()
        assert mailoutbox == []
