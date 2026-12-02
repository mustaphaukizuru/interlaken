"""
core/ratelimit.py — Class-based-view-friendly rate limiting.

`django-ratelimit` raises `Ratelimited` (a subclass of PermissionDenied → 403)
when the default `block=True` is used. Abuse-prone API endpoints should answer
with **429 Too Many Requests** instead, so this decorator runs the limiter in
non-blocking mode and returns an explicit 429 JSON response on exceed, with a
``Retry-After`` header (seconds until the current window ends) so a client can
wait the right time instead of guessing (live check 2026-12-02, A5).

Usage on a DRF/Django class-based view::

    from django.utils.decorators import method_decorator
    from apps.core.ratelimit import ratelimit

    @method_decorator(ratelimit('login', '10/m', method='POST'), name='dispatch')
    class MyView(APIView):
        ...
"""
from functools import wraps

from django.http import JsonResponse
from django_ratelimit.core import get_usage


def too_many_requests(retry_after: int | None = None) -> JsonResponse:
    """The 429 answer every limited endpoint gives (same body as before)."""
    response = JsonResponse(
        {'detail': 'Demasiadas solicitudes. Intente de nuevo más tarde.'},
        status=429,
    )
    if retry_after is not None:
        response['Retry-After'] = str(max(1, int(retry_after)))
    return response


def ratelimit(group, rate, key='ip', method='POST'):
    """Return a view-function decorator that emits HTTP 429 when the rate is exceeded.

    `group` is the cache bucket name (keep it unique per endpoint), `rate` is a
    ``count/period`` string (e.g. ``'10/m'``), `key` selects the client
    identity (default: client IP; a ``callable(group, request)`` is accepted),
    and `method` limits which HTTP verbs count.
    """
    def decorator(view_func):
        @wraps(view_func)
        def _wrapped(request, *args, **kwargs):
            usage = get_usage(
                request=request,
                group=group,
                key=key,
                rate=rate,
                method=method,
                increment=True,
            )
            if usage is not None and usage['should_limit']:
                # 0 when the window ends this very second, -1 when the cache
                # failed: either way «try again in a second» is the honest answer.
                return too_many_requests(max(1, usage.get('time_left') or 0))
            return view_func(request, *args, **kwargs)
        return _wrapped
    return decorator
