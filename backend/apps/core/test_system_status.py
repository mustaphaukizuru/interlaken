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


# ── the encrypted daily copy in GitHub (apps/core/offsite_github.py) ────────


class _Answer:
    def __init__(self, payload, status=200):
        self.payload, self.status_code = payload, status

    def raise_for_status(self):
        if self.status_code >= 400:
            import requests

            raise requests.HTTPError(f"{self.status_code}")

    def json(self):
        return self.payload


def _made(hours_ago, expired=False):
    at = (NOW - timedelta(hours=hours_ago)).astimezone(ZoneInfo("UTC"))
    return {"name": "interlaken-db-backup", "created_at": at.strftime("%Y-%m-%dT%H:%M:%SZ"), "expired": expired}


@pytest.fixture
def github(settings, monkeypatch):
    """No bucket, a repository named, and GitHub answering what the test says."""
    settings.BACKUP_S3_BUCKET = ""
    settings.BACKUP_GITHUB_REPO = "colegio/interlaken"
    settings.BACKUP_GITHUB_TOKEN = ""
    calls = []
    state = {"answer": _Answer({"artifacts": []}), "fail": None}

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        if state["fail"]:
            raise state["fail"]
        return state["answer"]

    monkeypatch.setattr("requests.get", fake_get)
    healthy_markers()
    return calls, state


def test_a_recent_github_copy_is_the_copy_outside_the_server(github):
    calls, state = github
    state["answer"] = _Answer({"artifacts": [_made(30), _made(5), _made(80, expired=True)]})
    snap = system_status.snapshot(NOW)
    offsite = by_key(snap)["offsite"]
    assert offsite["level"] == "ok" and offsite["text"] == "Copia cifrada en GitHub."
    assert datetime.fromisoformat(offsite["at"]) == NOW - timedelta(hours=5)
    assert snap["level"] == "ok"
    url, kwargs = calls[0]
    assert url == "https://api.github.com/repos/colegio/interlaken/actions/artifacts"
    assert kwargs["params"]["name"] == "interlaken-db-backup"
    assert "Authorization" not in kwargs["headers"] and kwargs["timeout"] <= 5


def test_a_github_copy_older_than_a_day_and_a_half_is_a_warning(github):
    _calls, state = github
    state["answer"] = _Answer({"artifacts": [_made(40), _made(10, expired=True)]})
    offsite = by_key(system_status.snapshot(NOW))["offsite"]
    assert offsite["level"] == "warning"
    assert offsite["text"] == "La última copia cifrada en GitHub tiene más de un día."


def test_no_copy_in_github_says_so(github):
    offsite = by_key(system_status.snapshot(NOW))["offsite"]
    assert offsite["level"] == "warning"
    assert offsite["text"] == "Sin copia externa: no hay ninguna copia cifrada en GitHub."


@pytest.mark.parametrize("failure", ["network", "refused"])
def test_github_not_answering_is_a_warning_and_is_not_asked_again_at_once(github, failure):
    import requests

    calls, state = github
    if failure == "network":
        state["fail"] = requests.ConnectionError("sin red")
    else:
        state["answer"] = _Answer({"message": "Not Found"}, status=404)
    for _ in range(3):
        offsite = by_key(system_status.snapshot(NOW))["offsite"]
    assert offsite["level"] == "warning"
    assert offsite["text"] == "No se pudo comprobar la copia cifrada en GitHub."
    assert len(calls) == 1


def test_githubs_answer_is_kept_for_a_while(github):
    calls, state = github
    state["answer"] = _Answer({"artifacts": [_made(5)]})
    for _ in range(4):
        system_status.snapshot(NOW)
    assert len(calls) == 1


def test_a_private_repository_is_read_with_the_token(github, settings):
    calls, state = github
    settings.BACKUP_GITHUB_TOKEN = "github_pat_prueba"
    state["answer"] = _Answer({"artifacts": [_made(5)]})
    system_status.snapshot(NOW)
    assert calls[0][1]["headers"]["Authorization"] == "Bearer github_pat_prueba"


def test_with_a_bucket_github_is_not_asked(github, settings):
    calls, _state = github
    settings.BACKUP_S3_BUCKET = "copias"
    snap = system_status.snapshot(NOW)
    assert "offsite" not in by_key(snap) and calls == []


def test_production_names_the_repository():
    from pathlib import Path

    source = (Path(__file__).resolve().parents[2] / "config/settings/production.py").read_text(
        encoding="utf-8"
    )
    assert "BACKUP_GITHUB_REPO = env('BACKUP_GITHUB_REPO', default='mustaphaukizuru/interlaken')" in source
