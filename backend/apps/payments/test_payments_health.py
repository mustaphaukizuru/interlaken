"""«Salud de pagos» (2026-12-10): ``GET /api/v1/payments/admin/health/``.

One read-only answer to "are card payments healthy right now?": the counts of
the last 24 hours and 7 days, failures by their existing labels, the last
approval, payments open too long, automatic retries, the certificate, the
last daily probe and configuration check, and one verdict. Same access as the
ledger. It never exposes a credential and never writes.
"""

import json
from datetime import timedelta
from decimal import Decimal
from io import StringIO

import pytest
from django.core.management import CommandError, call_command
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import AdminFactory, ParentFactory, UserFactory
from apps.core.models import OpsStatus
from apps.payments import health
from apps.payments import test_banorte as tb
from apps.payments.factories import PaymentFactory
from apps.payments.models import FAILURE_LABELS, BanorteCheckout, Payment

banorte = tb.banorte
cert_bundle = tb.cert_bundle

pytestmark = pytest.mark.django_db

URL = reverse("admin-payments-health")


def pay(
    status="success",
    *,
    ago,
    stage="",
    payw="",
    mode="PRD",
    amount="100.00",
    raw=None,
    checkout=True,
    now=None,
):
    """A card payment created ``ago`` before now, with its Banorte operation."""
    at = (now or timezone.now()) - ago
    raw = dict(raw or {})
    if stage:
        raw["stage"] = stage
    payment = PaymentFactory(
        status=status,
        amount=Decimal(amount),
        created_at=at,
        completed_at=at if status == Payment.Status.SUCCESS else None,
        gateway_raw=raw,
    )
    if checkout:
        BanorteCheckout.objects.create(
            payment=payment,
            control_number=f"IK{payment.pk}TEST",
            mode=mode,
            resultado_payw=payw or ("A" if status == Payment.Status.SUCCESS else ""),
            created_at=at,
        )
    return payment


def get(api_client, user=None):
    api_client.force_authenticate(user=user or AdminFactory())
    return api_client.get(URL)


@pytest.fixture
def live(banorte):
    """Complete configuration, real money."""
    banorte.PAYMENTS_LIVE = True
    return banorte


def hours(n):
    return timedelta(hours=n)


# ── permissions ──────────────────────────────────────────────


class TestAccess:
    def test_same_people_as_the_ledger(self, api_client):
        assert api_client.get(URL).status_code == 401
        for user, expected in (
            (ParentFactory(), 403),
            (UserFactory(role="staff", staff_areas=["visitas"]), 403),
            (UserFactory(role="staff", staff_areas=["cafeteria"]), 200),
            (AdminFactory(), 200),
        ):
            assert get(api_client, user).status_code == expected, user.role

    def test_it_is_read_only(self, api_client):
        api_client.force_authenticate(user=AdminFactory())
        for method in ("post", "put", "patch", "delete"):
            assert getattr(api_client, method)(URL).status_code == 405
        pay(ago=hours(1))
        with CaptureQueriesContext(connection) as queries:
            assert api_client.get(URL).status_code == 200
        assert len(queries) > 0
        writes = [
            q["sql"]
            for q in queries
            if q["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
        ]
        assert writes == []


# ── numbers ──────────────────────────────────────────────────


class TestNumbers:
    def test_empty_state(self, api_client):
        data = get(api_client).data
        empty = {
            "attempts": 0,
            "approved": 0,
            "failed": 0,
            "abandoned": 0,
            "open": 0,
            "approved_amount": "0.00",
            "approval_rate": None,
            "reasons": [],
            "auto_retries": 0,
            "auto_retries_approved": 0,
        }
        assert data["windows"] == {"day": empty, "week": empty}
        assert data["last_approved_at"] is None
        assert data["open_over_hour"] == {"count": 0, "oldest_at": None}
        assert data["certificate"] == {"state": "missing", "days_left": None, "expires_at": None}
        assert data["probe"]["state"] == "never" and data["config_check"]["state"] == "never"
        assert data["live"] is False
        # Nothing has run and nothing is wrong: not an alarm.
        assert data["verdict"] == {
            "level": "ok",
            "title": "Los pagos con tarjeta funcionan con normalidad",
            "issues": [],
        }

    def test_day_and_week_counts(self, api_client, live):
        failed = pay(
            "failed",
            ago=hours(4),
            stage="bank_unavailable",
            raw={"auto_retry": True, "retry_of": 1},
        )
        last = pay(ago=hours(2), amount="100.00")
        pay(ago=hours(2.5), amount="200.00", raw={"auto_retry": True, "retry_of": failed.pk})
        pay(ago=hours(3), amount="50.50")
        pay("failed", ago=hours(3), payw="D")
        pay("failed", ago=hours(5), stage="cancel")
        pay("failed", ago=hours(6), stage="expire")
        pay("pending", ago=timedelta(minutes=10))
        stuck = pay("pending", ago=hours(2))
        # Earlier in the week.
        pay(ago=timedelta(days=3), amount="300.00")
        pay("failed", ago=timedelta(days=3), stage="create_checkout", checkout=False)
        pay("failed", ago=timedelta(days=3), stage="supersede")
        # Outside both windows, and a Payworks simulation (no money moved).
        pay(ago=timedelta(days=9))
        pay(ago=hours(1), mode="AUT")

        api_client.force_authenticate(user=AdminFactory())
        with CaptureQueriesContext(connection) as queries:
            data = api_client.get(URL).data
        # One query for the week's payments, not one per payment.
        assert len(queries) <= 6, [q["sql"][:80] for q in queries]

        day, week = data["windows"]["day"], data["windows"]["week"]
        assert (day["attempts"], day["approved"], day["failed"], day["abandoned"], day["open"]) == (
            9,
            3,
            2,
            2,
            2,
        )
        assert day["approved_amount"] == "350.50"
        assert day["approval_rate"] == 60  # 3 of the 5 that got an answer
        assert (day["auto_retries"], day["auto_retries_approved"]) == (2, 1)
        assert (week["attempts"], week["approved"], week["failed"], week["abandoned"]) == (
            12,
            4,
            3,
            3,
        )
        assert week["approved_amount"] == "650.50"
        assert week["approval_rate"] == 57  # 4 of 7
        assert data["last_approved_at"] == last.completed_at.isoformat()
        assert data["open_over_hour"] == {"count": 1, "oldest_at": stuck.created_at.isoformat()}
        assert data["live"] is True

    def test_failures_use_the_existing_labels(self, api_client, live):
        for _ in range(2):
            pay("failed", ago=hours(2), payw="D")
        pay("failed", ago=hours(2), stage="auth_3ds")
        pay("failed", ago=hours(2), stage="cancel")
        pay(ago=hours(1))
        reasons = get(api_client).data["windows"]["day"]["reasons"]
        assert reasons == [
            {
                "reason": "declined",
                "label": FAILURE_LABELS["declined"],
                "count": 2,
                "group": "failed",
            },
            {
                "reason": "auth_3ds",
                "label": FAILURE_LABELS["auth_3ds"],
                "count": 1,
                "group": "failed",
            },
            {
                "reason": "cancelled",
                "label": FAILURE_LABELS["cancelled"],
                "count": 1,
                "group": "abandoned",
            },
        ]

    def test_before_go_live_simulations_are_the_only_payments_and_count(self, api_client, banorte):
        pay(ago=hours(1), mode="AUT")
        data = get(api_client).data
        assert data["live"] is False
        assert data["windows"]["day"]["approved"] == 1

    def test_a_refunded_payment_was_approved(self, api_client, live):
        pay("refunded", ago=hours(1), payw="A")
        assert get(api_client).data["windows"]["day"]["approved"] == 1

    def test_last_approval_ignores_rows_without_a_completion_time(self, api_client, live):
        """PostgreSQL sorts NULL first in a descending order: an old approval
        with no ``completed_at`` must not hide the newest one."""
        old = pay("refunded", ago=timedelta(days=20), payw="A")
        assert old.completed_at is None
        newest = pay(ago=hours(3))
        assert get(api_client).data["last_approved_at"] == newest.completed_at.isoformat()
        # With nothing else, the old one counts from the day it was created.
        newest.delete()
        assert get(api_client).data["last_approved_at"] == old.created_at.isoformat()

    def test_certificate_days_left(self, api_client, live):
        cert = get(api_client).data["certificate"]
        assert cert["state"] == "ok" and cert["days_left"] in (363, 364)
        assert cert["expires_at"]

    def test_never_a_credential(self, api_client, live):
        OpsStatus.set(
            health.PROBE_KEY,
            {
                "at": timezone.now().isoformat(),
                "ok": False,
                "checks": [{"key": "lightbox", "ok": False, "detail": "checkoutV2.js: falla"}],
            },
        )
        pay("failed", ago=hours(1), stage="create_checkout", checkout=False)
        body = json.dumps(get(api_client).data, default=str)
        for secret in ("Ab12$#cd!?", "EJECUCION01", tb.MERCHANT_ID, "12348", "BANORTE_"):
            assert secret not in body


# ── the verdict ──────────────────────────────────────────────


def verdict(api_client):
    return get(api_client).data["verdict"]


def keys(v):
    return [i["key"] for i in v["issues"]]


class TestVerdict:
    def test_healthy(self, api_client, live):
        pay(ago=hours(1))
        now = timezone.now().isoformat()
        OpsStatus.set(health.PROBE_KEY, {"at": now, "ok": True, "checks": []})
        OpsStatus.set(health.CONFIG_CHECK_KEY, {"at": now, "ok": True, "problems": []})
        v = verdict(api_client)
        assert v["level"] == "ok" and v["issues"] == []
        assert v["title"] == "Los pagos con tarjeta funcionan con normalidad"

    def test_live_without_configuration(self, api_client, settings):
        settings.PAYMENTS_LIVE = True
        v = verdict(api_client)
        assert v["level"] == "problem" and keys(v) == ["config_missing"]
        # One issue: the line itself says what is wrong, the action what to do.
        assert (
            v["title"] == "Falta configuración de Banorte: las familias no pueden pagar con tarjeta"
        )
        assert "soporte técnico" in v["issues"][0]["action"]
        assert "caja de cafetería" in v["issues"][0]["action"]

    def test_certificate_about_to_expire_is_a_warning(self, api_client, live):
        _, _, soon = tb._make_cert(days_valid=10)
        live.BANORTE_CERT = soon.decode()
        v = verdict(api_client)
        assert v["level"] == "warning" and keys(v) == ["certificate_expiring"]
        assert "vence en 9 días" in v["title"] or "vence en 10 días" in v["title"]
        assert "ejecutivo de Banorte" in v["issues"][0]["action"]

    def test_expired_or_unreadable_certificate_is_a_problem(self, api_client, live):
        _, _, old = tb._make_cert(days_valid=-1, start_days_ago=400)
        live.BANORTE_CERT = old.decode()
        assert keys(verdict(api_client)) == ["certificate_expired"]
        live.BANORTE_CERT = "no es un certificado"
        v = verdict(api_client)
        assert v["level"] == "problem" and keys(v) == ["certificate_unreadable"]

    def test_three_failures_and_no_approval(self, api_client, live):
        for stage in ("bank_unavailable", "auth_3ds", "bank_unavailable"):
            pay("failed", ago=hours(2), stage=stage)
        v = verdict(api_client)
        assert v["level"] == "problem" and keys(v) == ["no_approvals"]
        assert "3 intentos" in v["title"]

    def test_failures_of_the_families_own_cards_are_a_warning_not_an_outage(self, api_client, live):
        for stage in ("auth_3ds", "card_invalid", "billing_incomplete"):
            pay("failed", ago=hours(2), stage=stage)
        pay("failed", ago=hours(2), payw="D")
        v = verdict(api_client)
        assert v["level"] == "warning" and keys(v) == ["no_approvals_cards"]
        assert "4 intentos" in v["title"]
        assert "de cada familia" in v["issues"][0]["action"]

    def test_only_bank_declines_or_one_approval_is_not_an_alarm(self, api_client, live):
        for _ in range(4):
            pay("failed", ago=hours(2), payw="D")
        assert verdict(api_client)["level"] == "ok"
        for _ in range(3):
            pay("failed", ago=hours(2), stage="bank_unavailable")
        pay(ago=hours(1))
        assert verdict(api_client)["level"] == "ok"

    def test_abandoned_attempts_are_never_an_alarm(self, api_client, live):
        for stage in ("cancel", "expire", "supersede", "cancel"):
            pay("failed", ago=hours(2), stage=stage)
        assert verdict(api_client)["level"] == "ok"

    def test_a_set_up_failure_with_no_approval_after_it(self, api_client, live):
        """2026-12-03: every request was refused for two days. One is enough."""
        pay(ago=hours(5))
        pay("failed", ago=hours(2), stage="create_checkout", checkout=False)
        v = verdict(api_client)
        assert v["level"] == "problem" and keys(v) == ["config_error"]
        # Fixed: a payment was approved after it.
        pay(ago=hours(1))
        assert verdict(api_client)["level"] == "ok"

    def test_probe_that_could_not_connect_is_a_warning(self, api_client, live):
        OpsStatus.set(
            health.PROBE_KEY,
            {
                "at": timezone.now().isoformat(),
                "ok": False,
                "checks": [
                    {"key": "config", "ok": True, "detail": "Completa."},
                    {"key": "tls", "ok": False, "detail": "No se pudo conectar con Banorte."},
                ],
            },
        )
        data = get(api_client).data
        assert data["probe"]["state"] == "failed" and data["probe"]["network_only"] is True
        assert data["probe"]["failed"] == [
            {
                "key": "tls",
                "label": "Conexión segura con Banorte",
                "detail": "No se pudo conectar con Banorte.",
            }
        ]
        assert data["verdict"]["level"] == "warning" and keys(data["verdict"]) == ["probe_network"]

    def test_probe_that_found_a_local_problem_is_a_problem(self, api_client, live):
        OpsStatus.set(
            health.PROBE_KEY,
            {
                "at": timezone.now().isoformat(),
                "ok": False,
                "checks": [{"key": "encryption", "ok": False, "detail": "Prueba en seco: falla"}],
            },
        )
        v = verdict(api_client)
        assert v["level"] == "problem" and keys(v) == ["probe_failed"]
        assert "Cifrado de una solicitud de prueba" in v["title"]

    def test_failed_configuration_check(self, api_client, live):
        OpsStatus.set(
            health.CONFIG_CHECK_KEY,
            {
                "at": timezone.now().isoformat(),
                "ok": False,
                "problems": ["Prueba en seco (un alumno): amount no válido"],
            },
        )
        data = get(api_client).data
        assert data["config_check"]["problems"] == ["Prueba en seco (un alumno): amount no válido"]
        assert keys(data["verdict"]) == ["config_check_failed"]

    def test_daily_jobs_that_stopped_running(self, api_client, live):
        old = (timezone.now() - timedelta(hours=40)).isoformat()
        OpsStatus.set(health.PROBE_KEY, {"at": old, "ok": True, "checks": []})
        OpsStatus.set(health.CONFIG_CHECK_KEY, {"at": old, "ok": True, "problems": []})
        v = verdict(api_client)
        assert v["level"] == "warning"
        assert keys(v) == ["probe_stale", "config_check_stale"]
        # Several issues: a general line, each issue says its own.
        assert v["title"] == "Los pagos con tarjeta tienen avisos por revisar"

    def test_a_payment_open_too_long(self, api_client, live):
        pay("pending", ago=hours(3))
        v = verdict(api_client)
        assert v["level"] == "warning" and keys(v) == ["open_too_long"]
        assert "MultiCobros" in v["issues"][0]["action"]

    def test_problems_come_before_warnings(self, api_client, live):
        pay("pending", ago=hours(3))
        pay("failed", ago=hours(2), stage="create_checkout", checkout=False)
        v = verdict(api_client)
        assert v["level"] == "problem" and keys(v) == ["config_error", "open_too_long"]
        assert v["title"] == "Los pagos con tarjeta tienen un problema"

    def test_plain_spanish_without_em_dashes(self, api_client, live):
        pay("pending", ago=hours(3))
        pay("failed", ago=hours(2), stage="create_checkout", checkout=False)
        _, _, soon = tb._make_cert(days_valid=10)
        live.BANORTE_CERT = soon.decode()
        text = json.dumps(get(api_client).data["verdict"], ensure_ascii=False)
        assert "—" not in text and "–" not in text
        assert "reembols" not in text.lower() and "devoluc" not in text.lower()


# ── check_banorte leaves its result for the panel ────────────


class TestConfigCheckMarker:
    def test_a_healthy_run_is_recorded(self, api_client, banorte):
        call_command("check_banorte", stdout=StringIO())
        marker = OpsStatus.get(health.CONFIG_CHECK_KEY)
        assert marker["ok"] is True and marker["problems"] == []
        assert get(api_client).data["config_check"]["state"] == "ok"

    def test_a_failing_run_is_recorded_without_credentials(self, api_client, banorte):
        _, _, soon = tb._make_cert(days_valid=10)
        banorte.BANORTE_CERT = soon.decode()
        with pytest.raises(CommandError):
            call_command("check_banorte", stdout=StringIO())
        marker = OpsStatus.get(health.CONFIG_CHECK_KEY)
        assert marker["ok"] is False and "vence en" in marker["problems"][0]
        assert "Ab12" not in json.dumps(marker)
        # The alert stamp of --notify is another key: untouched.
        assert OpsStatus.get("banorte_check") is None
