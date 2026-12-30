"""
core/offsite_github.py — is the encrypted copy in GitHub recent? (2026-12-29)

The nightly database copy can leave the server in two ways. The host's own
backup-db.sh uploads it to a bucket when one is set (``BACKUP_S3_*``,
apps/core/backups.py), and GitHub Actions makes an independent copy every day
(.github/workflows/db-backup.yml): it dumps the database, encrypts the dump to
deploy/backup-public-key.asc and keeps it 30 days as the artifact
``interlaken-db-backup``. The app never sees that copy being made, so
«Estado del sistema» asks GitHub for the newest one. Until 2026-12-29 the card
only knew about the bucket and said «Sin copia externa» while a fresh
encrypted copy sat in GitHub every day.

Read-only: one small request to GitHub's API, cached for 30 minutes when
GitHub answered and 5 when it did not, so the card does not wait on GitHub
each time it opens and the anonymous limit (60 requests an hour) is never
near. ``BACKUP_GITHUB_REPO`` names the repository (production sets it; empty
means "do not ask", as in tests and development). ``BACKUP_GITHUB_TOKEN`` is
needed only if the repository is private: a fine-grained token that can read
Actions on that one repository.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime

from django.conf import settings
from django.core.cache import cache
from django.utils import timezone

ARTIFACT = "interlaken-db-backup"
CACHE_KEY = "offsite-github:newest"
ANSWERED_TTL = 30 * 60
UNANSWERED_TTL = 5 * 60
TIMEOUT_SECONDS = 4
API = "https://api.github.com/repos/{repo}/actions/artifacts"

_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\Z")

logger = logging.getLogger(__name__)


def _parse(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if timezone.is_aware(dt) else timezone.make_aware(dt)


def _ask_github(repo: str) -> dict:
    import requests

    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "interlaken-system-status",
    }
    token = getattr(settings, "BACKUP_GITHUB_TOKEN", "") or ""
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        response = requests.get(
            API.format(repo=repo),
            params={"name": ARTIFACT, "per_page": 10},
            headers=headers,
            timeout=TIMEOUT_SECONDS,
        )
        response.raise_for_status()
        artifacts = response.json().get("artifacts") or []
    except Exception as exc:  # noqa: BLE001 - the card says it could not check
        # The type only: a message can carry the address or the answer's body.
        logger.warning("No se pudo consultar la copia cifrada en GitHub (%s)", type(exc).__name__)
        return {"checked": False, "at": None}
    made = [
        _parse(a.get("created_at"))
        for a in artifacts
        if isinstance(a, dict) and not a.get("expired")
    ]
    newest = max((at for at in made if at), default=None)
    return {"checked": True, "at": newest.isoformat() if newest else None}


def newest_copy() -> tuple[bool, datetime | None] | None:
    """``None`` when no repository is set; otherwise ``(checked, made_at)``.

    ``checked`` is False when GitHub could not be asked or did not answer;
    ``made_at`` is None when it answered and holds no copy that has not expired.
    """
    repo = getattr(settings, "BACKUP_GITHUB_REPO", "") or ""
    if not _REPO.match(repo):
        return None
    found = cache.get(CACHE_KEY)
    if found is None:
        found = _ask_github(repo)
        cache.set(CACHE_KEY, found, ANSWERED_TTL if found["checked"] else UNANSWERED_TTL)
    return found["checked"], _parse(found["at"])
