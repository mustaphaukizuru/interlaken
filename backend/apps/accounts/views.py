"""
Accounts views: Google OAuth flow, JWT token exchange, user profile, students list.
"""
import secrets
from decimal import Decimal
from urllib.parse import urlencode

import requests
from django.conf import settings
from django.contrib.auth import logout
from django.db.models import DecimalField, F, Value
from django.db.models.functions import Coalesce
from django.shortcuts import redirect
from django.utils.decorators import method_decorator
from google.auth import exceptions as google_auth_exceptions
from google.auth.transport import requests as google_requests
from google.oauth2 import id_token as google_id_token
from rest_framework import generics, permissions, status
from rest_framework.exceptions import AuthenticationFailed
from rest_framework.response import Response
from rest_framework.views import APIView
from rest_framework_simplejwt.exceptions import InvalidToken, TokenError
from rest_framework_simplejwt.serializers import TokenRefreshSerializer
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework_simplejwt.views import TokenObtainPairView

from apps.core.exceptions import error_body
from apps.core.listing import AdminListMixin
from apps.core.matricula import search_key
from apps.core.ratelimit import ratelimit

from .cookies import (
    clear_auth_cookies,
    csrf_ok,
    issue_session,
    new_csrf_token,
    refresh_session_key,
    set_csrf_cookie,
    set_refresh_cookie,
    start_session,
)
from .family import family_students
from .filters import StudentFilterSet
from .models import StudentProfile, User
from .serializers import StudentProfileSerializer, StudentRosterSerializer, UserSerializer


class GoogleLoginView(APIView):
    """
    Redirects user to Google's OAuth consent screen.
    Used by the frontend button: GET /auth/google/
    """
    permission_classes = [permissions.AllowAny]

    def get(self, request):
        # Fail gracefully to the SPA login instead of sending the user to Google
        # with blank credentials (which yields a confusing Google error page)
        # when OAuth isn't configured in this environment.
        if not (settings.GOOGLE_CLIENT_ID and settings.GOOGLE_CLIENT_SECRET):
            return redirect(f'{settings.FRONTEND_URL}/login?error=google_unavailable')

        # CSRF defense (RFC 6749 §10.12): mint a random `state`, stash it in the
        # session, and require the callback to echo it back — otherwise an
        # attacker could feed a victim their own authorization code and silently
        # log the victim into the attacker's account.
        state = secrets.token_urlsafe(32)
        request.session['google_oauth_state'] = state

        # Build the consent URL with proper URL-encoding of every parameter.
        # `redirect_uri` must EXACTLY match one of the "Authorized redirect URIs"
        # registered on the OAuth client in Google Cloud Console (scheme, host,
        # port and trailing slash all count) — otherwise Google returns
        # Error 400: redirect_uri_mismatch. It is read from GOOGLE_REDIRECT_URI.
        params = urlencode({
            'client_id': settings.GOOGLE_CLIENT_ID,
            'redirect_uri': settings.GOOGLE_REDIRECT_URI,
            'response_type': 'code',
            'scope': 'openid email profile',
            'access_type': 'offline',
            'prompt': 'select_account',
            'state': state,
        })
        return redirect(f'https://accounts.google.com/o/oauth2/v2/auth?{params}')


def _google_avatar(url) -> str:
    """The Google picture URL if it is a web URL that fits the column,
    else ''. A profile photo must never be able to break a login."""
    url = str(url or '').strip()
    max_len = User._meta.get_field('avatar').max_length
    if not url.startswith(('https://', 'http://')) or len(url) > max_len:
        return ''
    return url


def _email_is_verified(info: dict) -> bool:
    """Google returns email_verified as a bool (userinfo) or occasionally the
    string 'true' (some ID-token encodings). Treat anything else as unverified —
    an unverified email must never be trusted as an account identity key, or an
    attacker could take over a privileged account sharing that address."""
    v = info.get('email_verified')
    return v is True or v == 'true'


def _google_domain_allowed(email: str) -> bool:
    """True when auto-create is permitted for this email's domain.

    Empty ``GOOGLE_AUTO_CREATE_DOMAINS`` → invite-only (no stranger accounts).
    Non-empty → only listed domains may self-provision as PARENT on first Google
    login. Pre-existing users always match regardless of domain.
    """
    domains = getattr(settings, 'GOOGLE_AUTO_CREATE_DOMAINS', None) or []
    if not domains:
        return False
    host = (email or '').rsplit('@', 1)[-1].lower()
    return host in {d.strip().lower() for d in domains if d and d.strip()}


GOOGLE_MISMATCH_MESSAGE = ('Esta cuenta del personal ya está vinculada a otra cuenta de Google. '
                           'Pida a un administrador que la revise.')


def _google_id_conflict(user, google_id: str) -> bool:
    """A staff or admin login already bound to a DIFFERENT Google account.

    Sign-in finds the user by email, so whoever could change a console
    account's email could then enter as that account with their own Google
    login (QA 2026-11-24: «Alumnos» staff could re-point an admin's email from
    the student editor). Families keep the old behaviour (the school may
    recreate a pupil's Workspace account); a privileged login stays with the
    Google account it first used until an administrator clears it."""
    privileged = (user.role in (User.Role.ADMIN, User.Role.STAFF)
                  or user.is_staff or user.is_superuser)
    return bool(privileged and google_id and user.google_id and user.google_id != google_id)


def _retire_temporary_password(user) -> bool:
    """A Google sign-in by someone still holding a temporary password.

    They proved the address with Google, so the temporary password the school
    handed out is never going to be replaced through «Cree su contraseña»: it
    is made unusable instead of staying valid forever, the flag is cleared,
    and any session opened with it is closed (it may not have been theirs).
    Runs only after the ``google_mismatch`` guard, so a different Google
    account never retires anything. Audited; returns whether it ran.
    """
    if not user.password_change_required:
        return False
    from apps.core.audit import record

    from .admin_password import revoke_refresh_tokens

    user.set_unusable_password()
    user.password_change_required = False
    user.save(update_fields=['password', 'password_change_required'])
    revoked = revoke_refresh_tokens(user)
    record('permission', user, {'password': ['[redacted]', '[unusable]'],
                                'password_change_required': [True, False],
                                'via': 'google', 'sessions_revoked': revoked},
           actor=user, context='accounts.temporary_password_retired')
    return True


def _resolve_google_user(email: str, *, defaults: dict) -> User | None:
    """Find an existing user or optionally create one for an allowlisted domain.

    Returns ``None`` when the email is unknown and auto-create is not allowed —
    callers must refuse the login with a clear error (no silent portal account).
    """
    # Case-insensitive like the database's unique constraint (Lower(email)):
    # Google may return «Ci09938@…» for an account stored as «ci09938@…».
    user = User.objects.filter(email__iexact=email).first()
    if user is not None:
        return user
    if not _google_domain_allowed(email):
        return None
    return User.objects.create_user(email=email, password=None, **defaults)


@method_decorator(ratelimit('oauth-callback', '20/m', key='ip', method='GET'), name='dispatch')
class GoogleCallbackView(APIView):
    """
    Handles the OAuth callback from Google.
    Exchanges code → access_token → user info, creates/finds user, returns JWT.
    GET /auth/google/callback/?code=...
    """
    permission_classes = [permissions.AllowAny]

    def get(self, request):
        code = request.GET.get('code')
        if not code:
            return redirect(f'{settings.FRONTEND_URL}/login?error=no_code')

        # Verify the CSRF state set in GoogleLoginView (single-use: pop it).
        expected_state = request.session.pop('google_oauth_state', None)
        if not expected_state or request.GET.get('state') != expected_state:
            return redirect(f'{settings.FRONTEND_URL}/login?error=state_mismatch')

        # Exchange code → token → userinfo. Any network failure or malformed
        # response redirects to the login with an error rather than a raw 500.
        try:
            token_response = requests.post(
                'https://oauth2.googleapis.com/token',
                data={
                    'code': code,
                    'client_id': settings.GOOGLE_CLIENT_ID,
                    'client_secret': settings.GOOGLE_CLIENT_SECRET,
                    'redirect_uri': settings.GOOGLE_REDIRECT_URI,
                    'grant_type': 'authorization_code',
                },
                timeout=10,
            )
            if token_response.status_code != 200:
                return redirect(f'{settings.FRONTEND_URL}/login?error=token_exchange_failed')
            access_token = token_response.json().get('access_token')

            # Get user info from Google
            userinfo_response = requests.get(
                'https://www.googleapis.com/oauth2/v3/userinfo',
                headers={'Authorization': f'Bearer {access_token}'},
                timeout=10,
            )
            if userinfo_response.status_code != 200:
                return redirect(f'{settings.FRONTEND_URL}/login?error=userinfo_failed')
            userinfo = userinfo_response.json()
        except (requests.RequestException, ValueError):
            return redirect(f'{settings.FRONTEND_URL}/login?error=google_unreachable')
        google_id = userinfo.get('sub')
        email = userinfo.get('email')
        first_name = userinfo.get('given_name', '')
        last_name = userinfo.get('family_name', '')
        avatar = _google_avatar(userinfo.get('picture'))

        if not email:
            return redirect(f'{settings.FRONTEND_URL}/login?error=no_email')
        if not _email_is_verified(userinfo):
            return redirect(f'{settings.FRONTEND_URL}/login?error=email_unverified')

        user = _resolve_google_user(email, defaults={
            'first_name': first_name,
            'last_name': last_name,
            'google_id': google_id,
            'avatar': avatar,
            'role': User.Role.PARENT,  # default role; admin assigns final role
        })
        from .security import record_login
        if user is None:
            # Invite-only: admin must pre-create / link the parent (or allowlist
            # the domain via GOOGLE_AUTO_CREATE_DOMAINS).
            record_login(request, email=email, method='google', success=False, reason='not_invited')
            return redirect(f'{settings.FRONTEND_URL}/login?error=not_invited')
        if not user.is_active:
            # Deactivated or archived: the password path already refuses it.
            record_login(request, user=user, method='google', success=False, reason='inactive')
            return redirect(f'{settings.FRONTEND_URL}/login?error=inactive')
        if _google_id_conflict(user, google_id):
            record_login(request, user=user, method='google', success=False, reason='google_mismatch')
            return redirect(f'{settings.FRONTEND_URL}/login?error=google_mismatch')
        _retire_temporary_password(user)

        # Refresh google_id / avatar for returning users.
        updated = False
        if google_id and user.google_id != google_id:
            user.google_id = google_id
            updated = True
        if avatar and user.avatar != avatar:
            user.avatar = avatar
            updated = True
        if updated:
            user.save(update_fields=['google_id', 'avatar'])

        # Set the session as httpOnly cookies and redirect WITHOUT any token in
        # the URL. Land on /login (NOT /auth/*, which is reserved for the backend
        # — the Vite proxy and the SPA catch-all both route /auth/* to Django);
        # LoginPage sees ?login=ok and silently mints an in-memory access token
        # from the cookie via the refresh endpoint.
        response = redirect(f'{settings.FRONTEND_URL}/login?login=ok')
        issue_session(user, response)
        # The sign-in history (Seguridad, Auditoría) also lists Google redirect sign-ins.
        record_login(request, user=user, method='google')
        return response


@method_decorator(ratelimit('google-token', '10/m', key='ip', method='POST'), name='dispatch')
class GoogleTokenView(APIView):
    """
    POST /api/v1/accounts/google/token/
    Alternative: frontend sends { credential: <google_id_token> } and gets JWT back.
    Uses Google's tokeninfo endpoint to validate.
    """
    permission_classes = [permissions.AllowAny]

    def post(self, request):
        credential = request.data.get('credential')
        if not credential:
            return Response(error_body('credential required', code='credential_required'), status=status.HTTP_400_BAD_REQUEST)

        # Verify the ID token LOCALLY (signature + audience + expiry) instead of
        # GETting Google's tokeninfo endpoint with the credential in the URL
        # (IK-SEC A4: no token in a URL). Raises ValueError on any invalid token.
        try:
            payload = google_id_token.verify_oauth2_token(
                credential, google_requests.Request(), settings.GOOGLE_CLIENT_ID)
        except ValueError:
            return Response(error_body('El token de Google no es válido o caducó.', code='invalid_token'), status=status.HTTP_401_UNAUTHORIZED)
        except google_auth_exceptions.TransportError:
            # Google's signing certificates could not be fetched (network, a
            # Google outage): not the family's fault, and not a 500. Same code
            # as the redirect flow (?error=google_unreachable).
            return Response(error_body('No fue posible comunicarse con Google. Intente de nuevo.',
                                       code='google_unreachable'),
                            status=status.HTTP_503_SERVICE_UNAVAILABLE)

        email = payload.get('email')
        if not email:
            return Response(error_body('No fue posible obtener su correo de Google.', code='no_email'), status=status.HTTP_400_BAD_REQUEST)
        if not _email_is_verified(payload):
            return Response(error_body('Su correo de Google no está verificado.', code='email_unverified'), status=status.HTTP_401_UNAUTHORIZED)

        user = _resolve_google_user(email, defaults={
            'first_name': payload.get('given_name', ''),
            'last_name': payload.get('family_name', ''),
            'google_id': payload.get('sub', ''),
            'avatar': _google_avatar(payload.get('picture')),
            'role': User.Role.PARENT,
        })
        if user is None:
            return Response(
                error_body('No hay una cuenta registrada con este correo. '
                           'Pida al colegio que lo invite o vincule como tutor.',
                           code='not_invited'),
                status=status.HTTP_403_FORBIDDEN,
            )
        if not user.is_active:
            return Response(
                error_body('Esta cuenta está desactivada. Si cree que es un error, contacte al colegio.',
                           code='inactive'),
                status=status.HTTP_403_FORBIDDEN,
            )

        # Refresh google_id / avatar for returning users.
        google_id = payload.get('sub', '')
        if _google_id_conflict(user, google_id):
            from .security import record_login
            record_login(request, user=user, method='google', success=False, reason='google_mismatch')
            return Response(error_body(GOOGLE_MISMATCH_MESSAGE, code='google_mismatch'),
                            status=status.HTTP_403_FORBIDDEN)
        _retire_temporary_password(user)
        avatar = _google_avatar(payload.get('picture'))
        dirty = []
        if google_id and user.google_id != google_id:
            user.google_id = google_id
            dirty.append('google_id')
        if avatar and user.avatar != avatar:
            user.avatar = avatar
            dirty.append('avatar')
        if dirty:
            user.save(update_fields=dirty)
        from .security import record_login
        record_login(request, user=user, method='google')

        response = Response()
        access = issue_session(user, response)
        response.data = {
            'user': UserSerializer(user, context={'include_prefs': True}).data,
            'access': access,
        }
        return response


class LogoutView(APIView):
    """POST /auth/logout/ — Blacklist the refresh cookie's token and clear cookies.

    AllowAny on purpose: the SPA's access token is 15 min but the idle logout
    fires at 30, so requiring a valid Bearer left the 7-day refresh cookie
    un-revoked. The CSRF double-submit + the httpOnly cookie identify the session.

    No authentication classes either (live check 2026-12-02, A1): AllowAny alone
    was not enough. DRF still ran JWTAuthentication on the expired Bearer the
    tab sent and answered 401 before ``post`` ran, so a logout after 15 idle
    minutes left the refresh cookie alive (every logout in the production log
    from 26 Nov to 2 Dec). Nothing here needs ``request.user``: the cookie names
    the session and the CSRF check protects it.
    """
    authentication_classes = []
    permission_classes = [permissions.AllowAny]
    # «Cree su contraseña» offers «Salir» (apps/accounts/authentication.py).
    password_change_allowed = True

    def post(self, request):
        if not csrf_ok(request):
            return Response({'detail': 'CSRF token inválido.'},
                            status=status.HTTP_403_FORBIDDEN)
        raw = request.COOKIES.get(settings.AUTH_REFRESH_COOKIE)
        if raw:
            try:
                RefreshToken(raw).blacklist()
            except TokenError:
                pass  # already invalid/expired/blacklisted — still clear cookies
        response = Response({'detail': 'Sesión cerrada correctamente.'})
        clear_auth_cookies(response)
        logout(request)
        return response


TOTP_MESSAGES = {
    'totp_required': 'Ingrese el código de su app de autenticación.',
    'bad_totp': 'Código incorrecto.',
    'reused_totp': 'Ese código ya se usó. Espere el siguiente código de su app.',
}


def _discard_refresh(raw) -> None:
    """Blacklist a refresh token that was minted but never handed out."""
    if not raw:
        return
    try:
        RefreshToken(raw).blacklist()
    except TokenError:
        pass


@method_decorator(ratelimit('login', '10/m', key='ip', method='POST'), name='dispatch')
class RateLimitedTokenObtainView(TokenObtainPairView):
    """POST /api/v1/accounts/token/ — email/password login, IP rate-limited.

    On success the refresh token is set as an httpOnly cookie (+ CSRF cookie) and
    stripped from the body; only the short-lived access token is returned.
    """

    def get_serializer(self, *args, **kwargs):
        # The typed email, matched like the database's unique constraint
        # (Lower(email)): phones capitalize «Ci09938@…», and ModelBackend's
        # lookup is exact, so the right password failed. Pass the stored address.
        data = kwargs.get('data')
        if isinstance(data, dict) or hasattr(data, 'getlist'):
            typed = str(data.get('email') or '').strip()
            stored = User.objects.filter(email__iexact=typed).values_list('email', flat=True).first() if typed else None
            if stored and stored != data.get('email'):
                data = data.copy()
                data['email'] = stored
                kwargs['data'] = data
        # Kept so post() can read ``user``: the account that just proved the password.
        self.login_serializer = super().get_serializer(*args, **kwargs)
        return self.login_serializer

    def post(self, request, *args, **kwargs):
        from .security import count_failed_second_factor, record_login, totp_enabled, use_totp
        email = str(request.data.get('email') or '').strip()[:254]
        try:
            response = super().post(request, *args, **kwargs)
        except (AuthenticationFailed, InvalidToken, TokenError):
            record_login(request, email=email, success=False, reason='bad_password')
            raise
        if response.status_code != status.HTTP_200_OK:
            record_login(request, email=email, success=False, reason='bad_password')
            return response
        # The authenticated account itself, never a re-lookup of the typed email:
        # SimpleJWT trims spaces before checking the password, so ' admin@…'
        # signed in while the lookup found nobody and skipped the TOTP gate.
        user = self.login_serializer.user
        if totp_enabled(user):
            code = str(request.data.get('totp') or '')
            failure = 'totp_required' if not code else use_totp(user.totp, code)
            if failure:
                # SimpleJWT already minted a pair: it never leaves, so it must
                # not count as an open session in Seguridad for 7 days.
                _discard_refresh(response.data.get('refresh'))
                record_login(request, user=user, success=False, reason=failure)
                if failure != 'totp_required':
                    count_failed_second_factor(request, user)
                return Response({'totp_required': True, 'detail': TOTP_MESSAGES[failure]},
                                status=status.HTTP_401_UNAUTHORIZED)
        record_login(request, user=user, email=email)
        if response.status_code == status.HTTP_200_OK:
            refresh = response.data.get('refresh')
            access = response.data.get('access')
            # The SPA shows «Cree su contraseña» before any portal page.
            response.data = {'access': access,
                             'password_change_required': user.password_change_required}
            if refresh:
                # Cookies + last_login, like every other sign-in.
                start_session(user, response, refresh)
        return response


# Two limits (live check 2026-12-02, A5). The school shares one public IP, so
# the old 60/min per IP was one allowance for everybody on the school network:
# - per account (the verified refresh cookie, else the IP): 30 a minute is far
#   above one person's use (a refresh per page load and every 15 minutes);
# - per IP, a generous ceiling that still stops a flood of forged cookies.
@method_decorator(ratelimit('token-refresh-ip', '600/m', key='ip', method='POST'), name='dispatch')
@method_decorator(ratelimit('token-refresh', '30/m', key=refresh_session_key, method='POST'), name='dispatch')
class CookieTokenRefreshView(APIView):
    """POST /api/v1/accounts/token/refresh/ — rotate the httpOnly refresh cookie.

    Reads the refresh token from the cookie (never the body), requires a valid
    double-submit CSRF header, rotates (blacklisting the old token), re-sets the
    cookie, and returns a fresh in-memory access token. Like logout it runs no
    authentication class: an expired Bearer sent along must not 401 the call
    that exists to replace it.
    """
    authentication_classes = []
    permission_classes = [permissions.AllowAny]
    password_change_allowed = True  # the session lives on while the password is created

    def post(self, request):
        if not csrf_ok(request):
            return Response({'detail': 'CSRF token inválido.'},
                            status=status.HTTP_403_FORBIDDEN)
        raw = request.COOKIES.get(settings.AUTH_REFRESH_COOKIE)
        if not raw:
            return Response({'detail': 'No hay sesión activa.'},
                            status=status.HTTP_401_UNAUTHORIZED)

        # Reuse SimpleJWT's serializer so rotation + blacklist semantics are
        # identical to the stock TokenRefreshView (a blacklisted/expired token
        # raises here and the session is cleared).
        serializer = TokenRefreshSerializer(data={'refresh': raw})
        try:
            serializer.is_valid(raise_exception=True)
        except (TokenError, InvalidToken):
            # A token rotated seconds ago whose answer the browser dropped
            # (reload or «Atrás» mid-refresh): one fresh session instead of
            # signing the family out (refresh_grace.py, QA 2026-11-24).
            from .refresh_grace import user_for_recent_rotation
            user = user_for_recent_rotation(raw)
            if user is not None:
                response = Response()
                response.data = {'access': issue_session(user, response)}
                return response
            response = Response({'detail': 'Sesión expirada.'},
                                status=status.HTTP_401_UNAUTHORIZED)
            clear_auth_cookies(response)
            return response

        data = serializer.validated_data
        response = Response({'access': data['access']})
        set_refresh_cookie(response, data.get('refresh', raw))
        set_csrf_cookie(response, new_csrf_token())
        return response


class CurrentUserView(generics.RetrieveUpdateAPIView):
    """GET/PATCH /api/v1/accounts/me/"""
    serializer_class = UserSerializer
    permission_classes = [permissions.IsAuthenticated]
    # Readable while «Cree su contraseña» is pending (it says so: the SPA
    # shows that step); editing the profile waits for the new password.
    password_change_allowed = permissions.SAFE_METHODS

    def get_object(self):
        return self.request.user

    def update(self, request, *args, **kwargs):
        from .profile_lock import locked_response, profile_locked

        if profile_locked(request.user):
            return locked_response()
        return super().update(request, *args, **kwargs)

    def get_serializer_context(self):
        # /me is the one read the frontend consumes notif_prefs from.
        context = super().get_serializer_context()
        context['include_prefs'] = True
        return context


# Columns the roster can sort by (public key → ORM field(s)); the frontend
# sends the same keys (Data Ops C2). ``balance`` is the wallet annotation
# (``CafeteriaBalance``, LEFT JOIN, 0 when the student has no wallet yet).
STUDENT_ORDERING = {
    'name': ('user__last_name', 'user__first_name'),
    'student_id': 'student_id',
    'grade': ('grade', 'group'),
    'group': ('group', 'grade'),
    'status': 'status',
    'last_login': 'user__last_login',
    'enrollment_date': 'enrollment_date',
    'balance': 'balance',
    # «Personal» (staff): the stored keys sort in the labels' alphabetical order.
    'puesto': ('puesto', 'user__last_name', 'user__first_name'),
}
STUDENT_SEARCH_FIELDS = ('user__first_name', 'user__last_name', 'user__email', 'student_id', 'grade')


def roster_queryset():
    """The admin roster: user + Loyverse snapshot joined, wallet balance annotated.

    One SELECT for any page size (the 2-query budget is count + page)."""
    return (StudentProfile.objects.select_related('user', 'loyverse_profile', 'family')
            .annotate(balance=Coalesce(F('cafeteria_balance__balance'),
                                       Value(Decimal('0.00')),
                                       output_field=DecimalField(max_digits=10, decimal_places=2))))


class StudentListView(AdminListMixin, generics.ListAPIView):
    """GET /api/v1/accounts/students/?q= — List students (admin only or parent's own children).

    Data Ops C1 list contract: ``q`` search (``search`` kept as an alias for
    one release; powers the admin Ctrl+K palette), whitelisted ``ordering``
    with a stable ``-pk`` tiebreak, ``page_size`` ≤ 100, and the roster
    filters of ``StudentFilterSet`` (``status``/``estado``, ``access``/``acceso``,
    ``level``/``nivel``, ``grade``/``grado``, ``group``/``grupo``, ``linked``,
    ``enrolled_from``/``enrolled_to``; admin only). A term written the Loyverse
    way (``ci09932``) is looked up as the digits the app stores (``09932``),
    so the office can paste either spelling (decision C3.1).
    """
    serializer_class = StudentProfileSerializer
    permission_classes = [permissions.IsAuthenticated]
    search_fields = STUDENT_SEARCH_FIELDS
    normalize_search_term = staticmethod(search_key)
    ordering = STUDENT_ORDERING
    default_ordering = ('user__last_name', 'user__first_name')
    filterset_class = StudentFilterSet

    def _is_admin(self):
        # The roster is the "Alumnos y familias" console area: admins, and
        # staff accounts holding it (apps/core/areas.py).
        from apps.core.areas import has_area

        return has_area(self.request.user, 'alumnos')

    def get_serializer_class(self):
        return StudentRosterSerializer if self._is_admin() else StudentProfileSerializer

    def apply_filterset(self, qs):
        # Roster filters are an admin tool; families only ever see their own children.
        return super().apply_filterset(qs) if self._is_admin() else qs

    def get_queryset(self):
        user = self.request.user
        if self._is_admin():
            # Filters, search and ordering are applied by AdminListMixin.filter_queryset.
            return roster_queryset()
        elif user.role in (User.Role.PARENT, User.Role.STUDENT):
            # The family's children: linked ones, the login's own file and the
            # siblings of a Family (accounts.family.family_students).
            return family_students(user).select_related('user', 'loyverse_profile')
        return StudentProfile.objects.none()


class StudentDetailView(generics.RetrieveAPIView):
    """GET /api/v1/accounts/students/<pk>/ — full file (medical data gated to admin/own family)."""
    serializer_class = StudentProfileSerializer
    permission_classes = [permissions.IsAuthenticated]

    def get_serializer_context(self):
        ctx = super().get_serializer_context()
        ctx['include_medical'] = True
        return ctx

    def retrieve(self, request, *args, **kwargs):
        # Medical fields (P5-6): admin always; guardian only with MEDICAL_DATA
        # consent; everyone else gets them masked with the reason.
        from .medical import mask_medical, medical_access
        profile = self.get_object()
        data = self.get_serializer(profile).data
        allowed, reason = medical_access(request.user, profile)
        if not allowed:
            mask_medical(data)
            data['medical_masked'] = reason
        return Response(data)

    def get_queryset(self):
        from apps.core.areas import has_area

        user = self.request.user
        qs = StudentProfile.objects.select_related('user', 'loyverse_profile')
        # Admins and "Alumnos y familias" staff (medical data stays masked for
        # staff: accounts.medical).
        if has_area(user, 'alumnos'):
            return qs
        elif user.role in (User.Role.PARENT, User.Role.STUDENT):
            return qs.filter(pk__in=family_students(user).values('pk'))
        return StudentProfile.objects.none()
