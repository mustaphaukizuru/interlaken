#!/usr/bin/env bash
# Deploy the current master onto the VPS.
#
#   cd /opt/interlaken/deploy && ./deploy.sh
#
# Safe to re-run. Migrations run inside the container at boot (entrypoint.sh),
# so this script does not run them separately.
#
# Exits NON-ZERO if the new version fails to become healthy, and tells you the
# one command that puts the previous version back.
set -euo pipefail

cd "$(dirname "$0")"

fail() { echo "ERROR: $*" >&2; exit 1; }

# ── Preflight ───────────────────────────────────────────────────────────────
[[ -f .env ]] || fail "deploy/.env is missing. Copy env.example to .env and fill it in."

# The file holds the database password and every API secret.
perms="$(stat -c '%a' .env)"
if [[ "$perms" != "600" ]]; then
  echo "  tightening permissions on .env ($perms -> 600)"
  chmod 600 .env
fi

# shellcheck disable=SC1091
set -a; source ./.env; set +a

[[ -n "${PORTAL_DOMAIN:-}" ]] || fail "PORTAL_DOMAIN is not set in .env"
[[ "$PORTAL_DOMAIN" == CHANGEME* ]] && fail "PORTAL_DOMAIN is still the placeholder."
# Caddy exits on an empty email, which would take the site down while compose
# still reported the app container as fine.
[[ -n "${TLS_EMAIL:-}" ]] || fail "TLS_EMAIL is not set in .env (Caddy will not start without it)"
[[ -n "${SECRET_KEY:-}" ]] || fail "SECRET_KEY is not set in .env"

# The database runs on this box now, and compose refuses to interpolate these,
# so an empty one fails mid-deploy with a raw interpolation error. Catch it here
# instead, before anything is rebuilt.
for var in DB_NAME DB_USER DB_PASSWORD; do
  [[ -n "${!var:-}" ]] || fail "$var is not set in .env (the db service needs it; see env.example)"
done

# Say out loud which database this deploy will talk to. The two are one line
# apart in .env, and picking the wrong one shows up as a site that works
# perfectly and is completely empty.
localdb_enabled=false
[[ "${COMPOSE_FILE:-}" == *docker-compose.localdb.yml* ]] && localdb_enabled=true

if [[ -z "${DB_HOST:-}" ]] && ! $localdb_enabled; then
  fail "no database is configured: .env has no DB_HOST and the local-db overlay
       is not enabled. Set DB_HOST to your database host, or add
       COMPOSE_FILE=docker-compose.yml:docker-compose.localdb.yml to .env to run
       Postgres on this box (see env.example)."
fi

if [[ -n "${DB_HOST:-}" && "$DB_HOST" != "db" ]]; then
  echo "  database: EXTERNAL ($DB_HOST) - the local db container will run but go unused."
  echo "            To move the data onto this box, follow 'Moving the data off"
  echo "            Supabase' in docs/DEPLOY_HOSTINGER_VPS.md, then delete DB_HOST"
  echo "            from .env."
else
  echo "  database: local db container (pgdata volume on this box)."
fi

# DNS must already point here or Caddy cannot complete the ACME challenge.
if command -v dig >/dev/null; then
  resolved="$(dig +short "$PORTAL_DOMAIN" | tail -1)"
  [[ -n "$resolved" ]] || echo "  WARNING: $PORTAL_DOMAIN does not resolve yet; the certificate will fail until it does."
fi

# Every hour in crontab.example is Mexico City time, and Ubuntu's cron ignores
# the CRON_TZ line in it: cron reads the HOST clock. Until 2026-10-29 the box
# ran on UTC and every job fired six hours early (the 07:05 "load these
# top-ups" report went out at 01:05). Warn, never change it from here.
host_tz="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo unknown)"
if [[ "$host_tz" != "America/Mexico_City" ]]; then
  echo "  WARNING: the server clock is $host_tz, so every scheduled job runs at the wrong hour."
  echo "           Fix once: sudo timedatectl set-timezone America/Mexico_City && sudo systemctl restart cron"
fi

# The app container logs to the host journal (docker-compose.yml). Without
# /var/log/journal, journald keeps logs in memory only and a reboot loses them.
if [[ ! -d /var/log/journal ]]; then
  echo "  WARNING: the system journal is not persistent, so app logs are lost on reboot."
  echo "           Fix once: sudo mkdir -p /var/log/journal && sudo systemctl restart systemd-journald"
fi

# Key files mounted read-only into the app at /run/secrets/interlaken (the
# Google Calendar service-account key: docs/GOOGLE_CALENDAR.md). The app runs
# as uid 10001, so the folder and its files must belong to it; nobody else may
# read them. Created empty when missing, so compose never makes it root-owned.
if [[ ! -d secrets ]]; then
  echo "  creating deploy/secrets/ (key files for the app; see docs/GOOGLE_CALENDAR.md)"
  mkdir -m 700 secrets
fi
if ! chown -R 10001:10001 secrets 2>/dev/null; then
  echo "  WARNING: could not give deploy/secrets/ to the app user (uid 10001)."
  echo "           Fix once: sudo chown -R 10001:10001 $(pwd)/secrets"
fi
chmod 700 secrets
find secrets -type f -exec chmod 600 {} +

# ── Rollback point ──────────────────────────────────────────────────────────
# Tag the currently-running image before rebuilding, so a bad deploy has
# somewhere to go back to. Without this the rebuild plus `image prune` destroys
# the last known-good build.
if docker image inspect interlaken-app:current >/dev/null 2>&1; then
  docker tag interlaken-app:current interlaken-app:previous
fi

# Compose runs the image it builds, interlaken-app:latest; :current and
# :previous are only bookmarks. So rolling back means pointing :latest (and
# :current, the next deploy's rollback point) at :previous and recreating
# WITHOUT a build. Re-tagging :current alone recreates the new image again.
ROLLBACK_CMD="docker tag interlaken-app:previous interlaken-app:latest && docker tag interlaken-app:previous interlaken-app:current && docker compose up -d --no-build --force-recreate app"

echo "==> Fetching latest master"
git -C .. fetch --quiet origin master
BEFORE="$(git -C .. rev-parse HEAD)"
git -C .. checkout --quiet master
git -C .. reset --hard --quiet origin/master
AFTER="$(git -C .. rev-parse HEAD)"
echo "    ${BEFORE:0:8} -> ${AFTER:0:8}"

# Sentry release tag: the image records the commit it was built from (a build
# arg, see the Dockerfile). Inert unless SENTRY_DSN / VITE_SENTRY_DSN is set.
# The SPA gets it only with its DSN: a value that changes every commit would
# rebuild the bundle on every deploy for nothing.
export GIT_SHA="$AFTER"
if [[ -n "${VITE_SENTRY_DSN:-}" ]]; then export VITE_GIT_SHA="$AFTER"; fi

echo "==> Building image"
docker compose build

# Recreate rather than scale: entrypoint.sh runs `migrate` on every start and
# Django takes no lock, so two containers booting at once can collide on DDL.
# One container at a time is the correct trade for a school-sized deployment.
echo "==> Restarting application"
docker compose up -d --force-recreate app

# Caddy too: a Caddyfile edit that arrived with this commit does NOT apply by
# itself. And a reload is not enough: `git` writes the new Caddyfile as a new
# file, while a single-file bind mount keeps showing the container the old one.
# Until 2026-12-11 Caddy was still reading the Caddyfile of 2026-11-20 and
# every reload here applied nothing. So compare what the container sees with
# what is on disk: recreate the container when they differ (a few seconds
# without service, only on a deploy that changes the Caddyfile), reload otherwise.
echo "==> Reloading Caddy"
docker compose up -d caddy
on_disk="$(md5sum Caddyfile | cut -d' ' -f1)"
in_container="$(docker compose exec -T caddy md5sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1 || true)"
if [ -n "$in_container" ] && [ "$on_disk" != "$in_container" ]; then
  echo "    the Caddyfile changed: recreating Caddy so it reads the new one"
  docker compose up -d --force-recreate caddy
else
  docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile 2>/dev/null \
    || docker compose restart caddy
fi

echo "==> Waiting for health"
healthy=false
for _ in $(seq 1 40); do
  status="$(docker inspect --format '{{.State.Health.Status}}' \
            "$(docker compose ps -q app)" 2>/dev/null || echo starting)"
  if [[ "$status" == "healthy" ]]; then healthy=true; break; fi
  if [[ "$status" == "unhealthy" ]]; then break; fi
  sleep 5
done

if [[ "$healthy" != true ]]; then
  echo "" >&2
  echo "DEPLOY FAILED: the container never became healthy. Recent logs:" >&2
  docker compose logs --tail 40 app >&2
  # The app's own log usually only says it cannot reach the database; the
  # reason is in the database's log, so print both rather than sending you
  # looking for the second command yourself.
  echo "" >&2
  echo "Database logs (the app cannot start without it):" >&2
  docker compose logs --tail 20 db >&2
  echo "" >&2
  echo "If these say password authentication failed: DB_PASSWORD in .env is" >&2
  echo "only used when the volume is FIRST created. Change it inside the" >&2
  echo "database instead:" >&2
  echo "  docker compose exec db psql -U $DB_USER -d $DB_NAME -c \"ALTER USER $DB_USER WITH PASSWORD '<the value in .env>';\"" >&2
  echo "" >&2
  echo "To roll back to the previous image:" >&2
  echo "  $ROLLBACK_CMD" >&2
  exit 1
fi
echo "    healthy"

# Keep this build as the rollback point for next time.
docker tag "$(docker compose images -q app)" interlaken-app:current

echo "==> Reclaiming disk (dangling layers only; tagged rollback image is kept)"
docker image prune -f >/dev/null

echo "==> Live check"
code="$(curl -sS -o /dev/null -w '%{http_code}' "https://${PORTAL_DOMAIN}/healthz" || echo 000)"
echo "    https://${PORTAL_DOMAIN}/healthz -> ${code}"
[[ "$code" == "200" ]] || fail "the site did not answer 200 from the outside (check DNS and 'docker compose logs caddy')"

# ── Money query check ───────────────────────────────────────────────────────
# The test suite runs on SQLite, which ignores row locks, so a lock PostgreSQL
# refuses passes CI and fails only here, as a 500 on a payment screen
# (2026-11-18: every «Verificar en MultiCobros»). This runs every row-locked
# payment / cafetería / bulk-action query on the real database inside one
# transaction that is always rolled back: read-only, takes a second or two.
echo "==> Money query check"
if ! docker compose exec -T app python manage.py check_money_queries; then
  echo "" >&2
  echo "############################################################################" >&2
  echo "DEPLOY FAILED: a money query FAILS on the production database (see FAIL above)." >&2
  echo "The site is up on the new version, but the screen behind that query answers" >&2
  echo "500 (payments, cafetería top-ups or an admin bulk action) until it is fixed." >&2
  echo "" >&2
  echo "Roll back to the previous image now (from $(pwd)):" >&2
  echo "  $ROLLBACK_CMD" >&2
  echo "" >&2
  echo "Then revert or fix the commit on master before the next ./deploy.sh, which" >&2
  echo "would rebuild the same code. Re-run the check by hand with:" >&2
  echo "  docker compose exec -T app python manage.py check_money_queries -v 2" >&2
  echo "############################################################################" >&2
  exit 1
fi
echo "==> Done."
