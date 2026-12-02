"""
Sign-in and session fixes from the live check of 2026-12-02 (package 1).

A1   «Cerrar sesión» revokes the session even when the 15-minute access token
     has expired: the tab still sends that Bearer, and the logout used to answer
     401 before it reached the cookie, so the 7-day refresh cookie stayed alive.
A5   the cookie refresh is limited per account, not per IP (the whole school
     shares one public IP), answers 429 with ``Retry-After``, and an expired
     Bearer sent along never 401s it.
2FA  a wrong or reused sign-in code counts toward the 5-tries lockout (axes),
     like a wrong password.
"""

import time as _time
from datetime import timedelta
from unittest.mock import patch

import pytest
from axes.utils import reset as axes_reset
from django.conf import settings
from django.core.cache import cache
from django.http import HttpResponse
from django.test import RequestFactory
from django.urls import reverse
from rest_framework.test import APIClient
from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken
from rest_framework_simplejwt.tokens import AccessToken, RefreshToken

from apps.accounts.cookies import refresh_session_key
from apps.accounts.factories import DEFAULT_PASSWORD, AdminFactory, ParentFactory
from apps.accounts.security import totp_code
from apps.core.ratelimit import ratelimit

pytestmark = pytest.mark.django_db

REFRESH_COOKIE = settings.AUTH_REFRESH_COOKIE
CSRF_COOKIE = settings.AUTH_CSRF_COOKIE


def _login(client, email):
    """Sign in by password; return (user, csrf, refresh) from the Set-Cookie jar."""
    user = ParentFactory(email=email)
    resp = client.post(
        reverse("token-obtain"), {"email": email, "password": DEFAULT_PASSWORD}, format="json"
    )
    assert resp.status_code == 200, resp.data
    return user, resp.cookies[CSRF_COOKIE].value, resp.cookies[REFRESH_COOKIE].value


def _expired_access(user) -> str:
    """An access token for ``user`` whose 15 minutes ran out a minute ago."""
    token = AccessToken.for_user(user)
    token.set_exp(lifetime=-timedelta(minutes=1))
    return str(token)


def _refresh(client, csrf):
    client.cookies[CSRF_COOKIE] = csrf
    return client.post(reverse("token-refresh"), {}, format="json", HTTP_X_CSRF_TOKEN=csrf)


def _blacklisted(refresh_value) -> bool:
    jti = RefreshToken(refresh_value, verify=False)["jti"]
    return BlacklistedToken.objects.filter(token__jti=jti).exists()


# ── A1: logout with an expired access token ────────────────────────────────
class TestLogoutWithAnExpiredAccessToken:
    def test_expired_bearer_still_revokes_the_session(self, api_client):
        user, csrf, refresh_value = _login(api_client, "salir@test.mx")
        expired = _expired_access(user)
        api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {expired}")
        # The bug's precondition: this Bearer is refused by every other endpoint.
        assert api_client.get(reverse("current-user")).status_code == 401

        out = api_client.post(reverse("logout"), {}, format="json", HTTP_X_CSRF_TOKEN=csrf)

        assert out.status_code == 200, out.data
        assert out.cookies[REFRESH_COOKIE].value == ""  # both cookies cleared
        assert out.cookies[CSRF_COOKIE].value == ""
        assert _blacklisted(refresh_value)  # revoked on the server
        # The old refresh cookie can no longer bring the session back (this is
        # what /login?login=ok or a reload would try).
        api_client.credentials()
        api_client.cookies[REFRESH_COOKIE] = refresh_value
        assert _refresh(api_client, csrf).status_code == 401

    def test_a_malformed_bearer_does_not_block_logout(self, api_client):
        _, csrf, refresh_value = _login(api_client, "basura@test.mx")
        api_client.credentials(HTTP_AUTHORIZATION="Bearer not-a-token")
        out = api_client.post(reverse("logout"), {}, format="json", HTTP_X_CSRF_TOKEN=csrf)
        assert out.status_code == 200 and _blacklisted(refresh_value)

    def test_csrf_is_still_required_and_a_refused_logout_revokes_nothing(self, api_client):
        user, csrf, refresh_value = _login(api_client, "csrf@test.mx")
        api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {_expired_access(user)}")
        assert api_client.post(reverse("logout"), {}, format="json").status_code == 403
        assert (
            api_client.post(
                reverse("logout"), {}, format="json", HTTP_X_CSRF_TOKEN="otro-valor"
            ).status_code
            == 403
        )
        assert not _blacklisted(refresh_value)
        api_client.credentials()
        assert _refresh(api_client, csrf).status_code == 200  # session untouched

    def test_logout_after_a_refresh_uses_the_rotated_csrf_cookie(self, api_client):
        # The refresh rotates the CSRF cookie: the old value is refused, the
        # current one (what the SPA now reads at send time) signs out.
        _, csrf, _ = _login(api_client, "rotado@test.mx")
        rotated = _refresh(api_client, csrf)
        assert rotated.status_code == 200
        new_csrf = rotated.cookies[CSRF_COOKIE].value
        new_refresh = rotated.cookies[REFRESH_COOKIE].value
        assert (
            api_client.post(
                reverse("logout"), {}, format="json", HTTP_X_CSRF_TOKEN=csrf
            ).status_code
            == 403
        )
        out = api_client.post(reverse("logout"), {}, format="json", HTTP_X_CSRF_TOKEN=new_csrf)
        assert out.status_code == 200 and _blacklisted(new_refresh)


# ── A5: the cookie refresh ─────────────────────────────────────────────────
class _FrozenTime:
    """Pins django_ratelimit's window so a minute rollover cannot reset a count."""

    _now = _time.time()

    @staticmethod
    def time():
        return _FrozenTime._now


@pytest.fixture
def limits_on(settings, monkeypatch):
    settings.RATELIMIT_ENABLE = True
    monkeypatch.setattr("django_ratelimit.core.time", _FrozenTime)
    cache.clear()
    yield
    cache.clear()


class TestRefresh:
    def test_an_expired_bearer_does_not_401_the_refresh(self, api_client):
        user, csrf, _ = _login(api_client, "renovar@test.mx")
        api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {_expired_access(user)}")
        resp = _refresh(api_client, csrf)
        assert resp.status_code == 200 and resp.data["access"]

    def test_the_limit_key_is_the_account_only_for_a_verified_refresh_token(self):
        user = ParentFactory(email="clave@test.mx")
        rf = RequestFactory()

        def key_for(cookie):
            request = rf.post("/", REMOTE_ADDR="203.0.113.7")
            if cookie is not None:
                request.COOKIES[REFRESH_COOKIE] = cookie
            return refresh_session_key("token-refresh", request)

        assert key_for(str(RefreshToken.for_user(user))) == f"user:{user.pk}"
        expired = RefreshToken.for_user(user)
        expired.set_exp(lifetime=-timedelta(minutes=1))
        # Anything that does not verify as a live refresh token is keyed by IP:
        # a forged cookie cannot spend someone else's allowance.
        for cookie in (None, "", "garbage", str(expired), str(AccessToken.for_user(user))):
            assert key_for(cookie) == "ip:203.0.113.7", cookie

    def test_one_busy_account_does_not_lock_out_another_on_the_same_ip(self, limits_on):
        busy, other = APIClient(), APIClient()  # same REMOTE_ADDR (127.0.0.1)
        _, csrf, _ = _login(busy, "ocupado@test.mx")
        for _ in range(30):
            resp = _refresh(busy, csrf)
            assert resp.status_code == 200
            csrf = resp.cookies[CSRF_COOKIE].value

        limited = _refresh(busy, csrf)
        assert limited.status_code == 429
        assert int(limited["Retry-After"]) >= 1  # the client waits this long

        _, other_csrf, _ = _login(other, "otro@test.mx")
        assert _refresh(other, other_csrf).status_code == 200

    def test_the_limit_answers_429_with_retry_after(self, limits_on):
        @ratelimit("prueba-retry-after", "1/m", method="GET")
        def view(request):
            return HttpResponse("ok")

        rf = RequestFactory()
        assert view(rf.get("/")).status_code == 200
        second = view(rf.get("/"))
        assert second.status_code == 429
        assert 1 <= int(second["Retry-After"]) <= 60
        assert "Demasiadas solicitudes" in second.content.decode()


# ── 2FA: wrong codes count toward the lockout ──────────────────────────────
T0 = 1_800_000_000  # a TOTP step boundary


def _clock(at):
    return patch("apps.accounts.security.time.time", return_value=at)


def _sign_in(email, totp=None, password=DEFAULT_PASSWORD):
    body = {"email": email, "password": password}
    if totp is not None:
        body["totp"] = totp
    return APIClient().post(reverse("token-obtain"), body, format="json")


def _wrong(secret, at):
    return "000000" if totp_code(secret, at=at) != "000000" else "111111"


@pytest.fixture
def boss_with_totp():
    boss = AdminFactory(email="direccion@test.mx")
    client = APIClient()
    client.force_authenticate(boss)
    with _clock(T0):
        secret = client.post(reverse("totp-setup"), {}, format="json").data["secret"]
        assert (
            client.post(
                reverse("totp-enable"), {"code": totp_code(secret, at=T0)}, format="json"
            ).status_code
            == 200
        )
    return boss, secret


@pytest.fixture
def axes_on(settings):
    settings.AXES_ENABLED = True
    axes_reset()
    yield
    axes_reset()


class TestWrongCodesCountTowardTheLockout:
    def test_five_wrong_codes_lock_the_account(self, axes_on, boss_with_totp):
        boss, secret = boss_with_totp
        for _ in range(5):
            with _clock(T0 + 5):
                bad = _sign_in(boss.email, totp=_wrong(secret, T0 + 5))
            assert bad.status_code == 401 and bad.data["detail"] == "Código incorrecto."

        # Locked: the right password AND the right code are refused now.
        with _clock(T0 + 31):
            locked = _sign_in(boss.email, totp=totp_code(secret, at=T0 + 31))
        assert locked.status_code in (401, 403, 429)
        assert "access" not in (locked.json() or {})

        axes_reset(username=boss.email)  # what the cool-off (or the school) does
        with _clock(T0 + 61):
            ok = _sign_in(boss.email, totp=totp_code(secret, at=T0 + 61))
        assert ok.status_code == 200 and ok.data["access"]

    def test_wrong_passwords_and_wrong_codes_share_one_count(self, axes_on, boss_with_totp):
        boss, secret = boss_with_totp
        for _ in range(3):
            assert _sign_in(boss.email, password="mal-password").status_code == 401
        for _ in range(2):
            with _clock(T0 + 5):
                assert _sign_in(boss.email, totp=_wrong(secret, T0 + 5)).status_code == 401
        with _clock(T0 + 31):
            locked = _sign_in(boss.email, totp=totp_code(secret, at=T0 + 31))
        assert "access" not in (locked.json() or {})

    def test_being_asked_for_the_code_is_not_a_failure(self, axes_on, boss_with_totp):
        boss, secret = boss_with_totp
        for _ in range(6):
            with _clock(T0 + 5):
                asked = _sign_in(boss.email)  # right password, no code yet
            assert asked.status_code == 401 and asked.data["totp_required"] is True
        with _clock(T0 + 31):
            ok = _sign_in(boss.email, totp=totp_code(secret, at=T0 + 31))
        assert ok.status_code == 200 and ok.data["access"]

    def test_four_wrong_codes_then_the_right_one_still_signs_in(self, axes_on, boss_with_totp):
        boss, secret = boss_with_totp
        for _ in range(4):
            with _clock(T0 + 5):
                _sign_in(boss.email, totp=_wrong(secret, T0 + 5))
        with _clock(T0 + 31):
            ok = _sign_in(boss.email, totp=totp_code(secret, at=T0 + 31))
        assert ok.status_code == 200
