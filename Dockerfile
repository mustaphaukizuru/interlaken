# syntax=docker/dockerfile:1
# Single-image deploy (Hostinger VPS): build the Vite SPA, serve it + the API from one
# Django/gunicorn process (whitenoise for static). Build context = repo root.

# ── Stage 1: build the React SPA (Vite base=/static/) ───────────────────────
# Node 24 (LTS, security fixes until April 2028). Node 20 stopped receiving them:
# Hostinger's advisory of 2026-10-22 asked every VPS to leave it. Node only runs
# in this build stage; the image that serves the site has no Node in it.
FROM node:24-slim AS frontend
WORKDIR /app/frontend
# .npmrc MUST be copied with the manifests: it carries legacy-peer-deps=true,
# without which `npm ci` dies on eslint-plugin-jsx-a11y's peer range (capped at
# eslint ^9 while the repo runs eslint 10). CI checks out the whole repo so it
# never sees this — only the Docker build did, by failing.
COPY frontend/package.json frontend/package-lock.json frontend/.npmrc ./
# Pin the npm that generated the committed lock. npm 10.8.2 (shipped with
# node:20-slim) validated the lock inconsistently for this dependency graph
# (ajv/json-schema-traverse split) and failed `npm ci` with EUSAGE; one fixed
# version here and in CI keeps the image build and the lock in step.
RUN npm install -g npm@11.19.0 && npm ci
COPY frontend/ ./
# Build-time SPA config. VITE_VAPID_PUBLIC_KEY enables web-push opt-in in the
# bundle (same public key as the backend's VAPID_PUBLIC_KEY); leave unset and
# push stays inert. deploy/docker-compose.yml passes it as a build arg — this ARG
# picks it up (see docs/DEPLOY_HOSTINGER_VPS.md, observability section).
ARG VITE_VAPID_PUBLIC_KEY=
ENV VITE_VAPID_PUBLIC_KEY=$VITE_VAPID_PUBLIC_KEY
# Frontend Sentry: set VITE_SENTRY_DSN in deploy/.env and it reaches the bundle
# here; unset keeps Sentry fully tree-shaken out (see src/services/sentry.ts).
ARG VITE_SENTRY_DSN=
ENV VITE_SENTRY_DSN=$VITE_SENTRY_DSN
# Sentry release tag of the SPA (the deployed commit). deploy.sh passes it only
# when VITE_SENTRY_DSN is set: a value that changes every commit would rebuild
# this stage on every deploy, for nothing while Sentry is off.
ARG VITE_GIT_SHA=
ENV VITE_GIT_SHA=$VITE_GIT_SHA
# Web analytics (src/services/analytics.ts): a GA4 measurement ID (G-…) or a
# Plausible domain. Loaded only after the visitor accepts the cookie banner;
# both empty = no analytics and no banner. Without these ARGs the values in
# deploy/.env never reached the bundle, which is why production had none.
ARG VITE_GA4_MEASUREMENT_ID=
ENV VITE_GA4_MEASUREMENT_ID=$VITE_GA4_MEASUREMENT_ID
ARG VITE_PLAUSIBLE_DOMAIN=
ENV VITE_PLAUSIBLE_DOMAIN=$VITE_PLAUSIBLE_DOMAIN
RUN npm run build   # → frontend/dist (assets reference /static/)

# ── Stage 2: Django + gunicorn ──────────────────────────────────────────────
FROM python:3.12-slim AS backend
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    DJANGO_SETTINGS_MODULE=config.settings.production
WORKDIR /app/backend

COPY backend/requirements.txt ./
# libpq5 is the only native runtime dep (psycopg2). The MySQL toolchain that
# used to be installed here just to compile mysqlclient is gone with the driver.
# There is now NO C compiler in this image: every dependency must ship a
# manylinux wheel (cryptography, Pillow, psycopg2-binary do) or be pure Python
# (http-ece, the one sdist, is). Adding a dependency that compiles C means
# re-adding build-essential here, or the image build fails.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libpq5 \
 && pip install -r requirements.txt \
 && rm -rf /var/lib/apt/lists/*

COPY backend/ ./

# Wire the built SPA into Django: index.html is a template (the SPA catch-all
# renders it); everything else is static (assets, sw.js, manifest, icons).
COPY --from=frontend /app/frontend/dist/index.html ./templates/index.html
COPY --from=frontend /app/frontend/dist/ ./static/
RUN rm -f ./static/index.html

# Collect + hash static at build time (whitenoise manifest). No DB is touched;
# throwaway env just lets settings import.
RUN SECRET_KEY=build-only \
    DB_ENGINE=django.db.backends.sqlite3 DB_NAME=/tmp/build.sqlite3 \
    ALLOWED_HOSTS=localhost \
    python manage.py collectstatic --noinput

RUN chmod +x ./entrypoint.sh

# Drop root. This image is internet-facing and accepts unauthenticated POSTs
# (contact form, admissions pre-registro, payment and Loyverse webhooks), so a
# single RCE in any dependency would otherwise land as uid 0 -- able to rewrite
# the application code in place (surviving every restart) and one container
# escape away from root on the host. Nothing here needs root at runtime: the
# cache is in-memory, logs go to stdout, and the only writable path is the
# media directory created below. Port 8000 is unprivileged.
# The uid also owns /data/media so a FRESH named volume inherits that ownership;
# an EXISTING volume written to as root must be chowned once at cutover.
RUN useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin app  && mkdir -p /data/media  && chown -R app:app /app /data/media
USER app

# The commit this image was built from (deploy.sh passes it). Read only by the
# Sentry release tag (config/settings/base.py, when SENTRY_DSN is set). Baked
# into the image rather than set by compose, so a rolled-back image reports its
# own commit. Last, so a new value rebuilds nothing but this metadata layer.
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA

EXPOSE 8000
CMD ["./entrypoint.sh"]
