"""«Estado del sistema» (apps/core/system_status.py, 2026-12-17)."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from django.urls import reverse

from apps.accounts.factories import AdminFactory, ParentFactory
from apps.core import system_status
from apps.core.models import ErrorEvent, OpsStatus

pytestmark = pytest.mark.django_db
NOW = datetime(2026, 12, 17, 19, 30, tzinfo=ZoneInfo("America/Mexico_City"))


def healthy_markers(now=NOW):
    iso = lambda h: (now - timedelta(hours=h)).isoformat()  # noqa: E731
    OpsStatus.set("backup", {"at": iso(11), "ok": True, "offsite": "r2"})
    OpsStatus.set("restore_drill", {"at": iso(24 * 11), "ok": True})
    OpsStatus.set("sync_check", {"at": iso(0.1), "stale": False, "roster_stale": False})
    OpsStatus.set("banorte_probe", {"at": iso(7), "ok": True})
    OpsStatus.set("wallet_drift_check", {"at": iso(6), "problems": 0})


def by_key(snap):
    return {i["key"]: i for i in snap["items"]}


def test_all_well(settings):
    settings.BACKUP_S3_BUCKET = "copias"
    healthy_markers()
    snap = system_status.snapshot(NOW)
    assert snap["level"] == "ok" and snap["title"] == "Todo funciona con normalidad"
    assert {i["level"] for i in snap["items"]} == {"ok"}
    assert by_key(snap)["database"]["text"] == "Responde con normalidad."


def test_a_missed_backup_is_a_problem(settings):
    settings.BACKUP_S3_BUCKET = "copias"
    healthy_markers()
    OpsStatus.set(
        "backup", {"at": (NOW - timedelta(hours=40)).isoformat(), "ok": True, "offsite": "r2"}
    )
    snap = system_status.snapshot(NOW)
    assert snap["level"] == "problem"
    assert by_key(snap)["backup"]["text"] == "No se ha hecho la copia de anoche."


def test_no_offsite_copy_is_a_warning(settings):
    settings.BACKUP_S3_BUCKET = ""
    healthy_markers()
    OpsStatus.set("backup", {"at": (NOW - timedelta(hours=11)).isoformat(), "ok": True})
    snap = system_status.snapshot(NOW)
    assert snap["level"] == "warning"
    assert by_key(snap)["offsite"]["text"].startswith("Sin copia externa")


def test_a_stopped_sync_and_a_failed_probe(settings):
    settings.BACKUP_S3_BUCKET = "copias"
    healthy_markers()
    OpsStatus.set("sync_check", {"at": (NOW - timedelta(hours=3)).isoformat(), "stale": False})
    OpsStatus.set("banorte_probe", {"at": (NOW - timedelta(hours=2)).isoformat(), "ok": False})
    items = by_key(system_status.snapshot(NOW))
    assert items["sync"]["level"] == "problem" and items["probe"]["level"] == "problem"


def test_errors_of_the_last_seven_days(settings):
    settings.BACKUP_S3_BUCKET = "copias"
    healthy_markers()
    common = {"fingerprint": "x", "where": "/healthz", "status_code": 503}
    ErrorEvent.objects.create(
        day=NOW.date(),
        source="server",
        summary="La revisión automática del sitio falló",
        count=2,
        first_at=NOW,
        last_at=NOW,
        **common,
    )
    ErrorEvent.objects.create(
        day=(NOW - timedelta(days=1)).date(),
        source="browser",
        summary="Una página falló al mostrarse",
        count=3,
        first_at=NOW,
        last_at=NOW - timedelta(days=1),
        fingerprint="y",
    )
    ErrorEvent.objects.create(
        day=(NOW - timedelta(days=9)).date(),
        source="server",
        summary="viejo",
        count=50,
        first_at=NOW,
        last_at=NOW - timedelta(days=9),
        fingerprint="z",
    )
    errors = system_status.snapshot(NOW)["errors"]
    assert (errors["server"], errors["browser"]) == (2, 3)
    assert [e["summary"] for e in errors["recent"]] == [
        "La revisión automática del sitio falló",
        "Una página falló al mostrarse",
    ]


def test_only_accounts_with_full_access_can_read_it(api_client):
    url = reverse("core-system-status")
    assert api_client.get(url).status_code in (401, 403)
    api_client.force_authenticate(ParentFactory())
    assert api_client.get(url).status_code == 403
    api_client.force_authenticate(AdminFactory())
    assert api_client.get(url).status_code == 403
    api_client.force_authenticate(AdminFactory(is_superuser=True))
    r = api_client.get(url)
    assert r.status_code == 200 and r.data["level"] in ("ok", "warning", "problem")
    assert api_client.post(url).status_code == 405


def test_me_says_whether_the_account_has_full_access(api_client):
    boss = AdminFactory(is_superuser=True)
    api_client.force_authenticate(boss)
    assert api_client.get(reverse("current-user")).data["is_superuser"] is True
