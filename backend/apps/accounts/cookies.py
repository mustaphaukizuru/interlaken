"""
accounts/cookies.py — httpOnly refresh-cookie + double-submit CSRF helpers.

The refresh token is delivered only as an httpOnly cookie (never in a response
body or URL, so JavaScript and logs can't see it). A companion JS-readable CSRF
cookie is issued at the same time; state-changing cookie endpoints (refresh,
logout) require that value echoed in the ``X-CSRF-Token`` header. Because a
cross-site page cannot read the CSRF cookie (same-origin policy), it cannot forge
the header — this is the classic double-submit defense. See AUTH.md.
"""
import secrets

from django.conf import settings
from django.contrib.auth.models import update_last_login
from rest_framework_simplejwt.tokens import RefreshToken


def _refresh_max_age() -> int:
    return int(settings.SIMPLE_JWT['REFRESH_TOKEN_LIFETIME'].total_seconds())


def _base_kwargs() -> dict:
    return {
        'secure': settings.AUTH_COOKIE_SECURE,
        'samesite': settings.AUTH_COOKIE_SAMESITE,
        'domain': settings.AUTH_COOKIE_DOMAIN,
        'path': settings.AUTH_COOKIE_PATH,
    }


def new_csrf_token() -> str:
    return secrets.token_urlsafe(32)


def set_refresh_cookie(response, refresh_token: str) -> None:
    response.set_cookie(
        settings.AUTH_REFRESH_COOKIE, str(refresh_token),
        max_age=_refresh_max_age(), httponly=True, **_base_kwargs(),
    )


def set_csrf_cookie(response, token: str) -> None:
    # httponly=False on purpose: the SPA must read it to echo the header.
    response.set_cookie(
        settings.AUTH_CSRF_COOKIE, token,
        max_age=_refresh_max_age(), httponly=False, **_base_kwargs(),
    )


def clear_auth_cookies(response) -> None:
    kw = _base_kwargs()
    for name in (settings.AUTH_REFRESH_COOKIE, settings.AUTH_CSRF_COOKIE):
        response.delete_cookie(
            name, path=kw['path'], domain=kw['domain'], samesite=kw['samesite'],
        )


def start_session(user, response, refresh_token: str) -> None:
    """Attach a sign-in's httpOnly refresh + CSRF cookies to ``response`` and
    record the sign-in on ``user.last_login`` (the "Último acceso" of every list).

    Every sign-in ends here: both Google flows (through ``issue_session``) and
    the password login, which passes the pair SimpleJWT already minted. The
    cookie refresh (``CookieTokenRefreshView``) only rotates the cookie and never
    calls this, so the silent refresh every 15 minutes is not a sign-in.
    """
    set_refresh_cookie(response, refresh_token)
    set_csrf_cookie(response, new_csrf_token())
    update_last_login(None, user)


def issue_session(user, response) -> str:
    """Mint a refresh+access pair for a sign-in, attach its cookies and stamp
    ``last_login`` (``start_session``), and return the short-lived access token
    (memory-only client-side)."""
    refresh = RefreshToken.for_user(user)
    start_session(user, response, str(refresh))
    return str(refresh.access_token)


def csrf_ok(request) -> bool:
    """True when the X-CSRF-Token header matches the CSRF cookie (double-submit)."""
    cookie = request.COOKIES.get(settings.AUTH_CSRF_COOKIE)
    header = request.headers.get('X-CSRF-Token')
    return bool(cookie) and bool(header) and secrets.compare_digest(cookie, header)


def refresh_session_key(group, request) -> str:
    """Rate-limit identity for the cookie refresh: the signed-in account, else the IP.

    The whole school reaches the site from one public IP, so a per-IP limit on
    the silent refresh (every page load and every 15 minutes) was shared by
    every staff member, pupil and parent on the school network (live check
    2026-12-02, A5). The refresh cookie's ``user_id`` is read only after its
    signature and expiry check out, so a forged cookie cannot spend someone
    else's allowance: anything that does not verify falls back to the IP.
    No database query: the blacklist is still checked by the view itself.
    """
    # The same IP reading (and IPv6 /64 masking) as every key='ip' limit.
    from django_ratelimit.core import _get_ip
    from rest_framework_simplejwt.exceptions import TokenBackendError
    from rest_framework_simplejwt.settings import api_settings
    from rest_framework_simplejwt.state import token_backend

    raw = request.COOKIES.get(settings.AUTH_REFRESH_COOKIE)
    if raw:
        try:
            claims = token_backend.decode(raw, verify=True)
        except TokenBackendError:
            claims = None
        user_id = (claims or {}).get(api_settings.USER_ID_CLAIM)
        if user_id is not None and (claims or {}).get(api_settings.TOKEN_TYPE_CLAIM) == 'refresh':
            return f'user:{user_id}'
    return f'ip:{_get_ip(request)}'
