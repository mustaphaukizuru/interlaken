"""
Portal "Novedades" feed (BACKLOG P4-11).

GET /portal/novedades/?since=<iso>   what changed for this family since `since`
(default: 7 days). One flat list: the coming school dates first, soonest first
(each with ``all_day`` and ``day``), then the rest newest first; each item
{type, title, text, link, at, unread}. Sources: comunicados for the user's audience, upcoming
calendar events (next 14 days), cafetería movements of the family's students,
payments, CMS pages published on the site. The SPA remembers the last time the
panel was opened in localStorage and passes it as `since`.
"""
from __future__ import annotations

from datetime import timedelta

from django.db.models import Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework import permissions
from rest_framework.response import Response
from rest_framework.views import APIView

MAX_ITEMS = 30


def _money(amount) -> str:
    """$1,234.00: the portal's one money format (live check 2026-12-02, D10)."""
    return f'${amount:,.2f}'


def family_students(user):
    """The family's students as a list (``accounts.family.family_students``)."""
    from apps.accounts.family import family_students as scope

    return list(scope(user).select_related('user'))


def build_feed(user, since) -> list[dict]:
    from apps.cafeteria.models import CafeteriaTransaction
    from apps.cafeteria.services import family_cafeteria_path
    from apps.content.models import SchoolEvent
    from apps.content.pages import Page
    from apps.payments.models import Payment

    items: list[dict] = []
    # Bitácora 10 (14/10/2026): the family portal no longer shows comunicados, so the
    # feed does not list them either (families still get them by email/notification).

    # School dates are whole days: ``all_day`` + ``day`` let the panel show the
    # date with no «12:00 a.m.», and they stay soonest first, ahead of the rest
    # (live check 2026-12-02, D11).
    events: list[dict] = []
    today = timezone.localdate()
    for e in SchoolEvent.objects.filter(is_published=True, start_date__gte=today, start_date__lte=today + timedelta(days=14)).order_by('start_date', 'pk')[:8]:
        events.append({'type': 'evento', 'title': e.title, 'text': e.description, 'link': '',
                       'at': timezone.make_aware(timezone.datetime.combine(e.start_date, timezone.datetime.min.time())).isoformat(),
                       'all_day': True, 'day': e.start_date.isoformat(), 'unread': e.created_at >= since})

    students = family_students(user)
    if students:
        for t in (CafeteriaTransaction.objects.filter(student__in=students, date__gte=since)
                  .select_related('student__user').order_by('-date')[:10]):
            # The portal's movement words («Compra», «Recarga») and money as
            # $1,234.00 everywhere (D10).
            label = {'purchase': 'Compra', 'topup': 'Recarga', 'refund': 'Devolución', 'adjustment': 'Ajuste'}.get(t.transaction_type, t.transaction_type)
            # The link opens THIS child's cafetería, not whichever the portal
            # had selected (QA 2026-11-24).
            items.append({'type': 'cafeteria', 'title': f'{label} de {t.student.user.first_name}: {_money(t.amount)}', 'text': t.description or '',
                          'link': family_cafeteria_path(t.student), 'at': t.date.isoformat(), 'unread': True})
        from apps.cafeteria.models import TopUpRequest

        # Also a card payment for several of these children (D3), by subquery.
        group_ids = TopUpRequest.objects.filter(student__in=students, group_payment__isnull=False).values('group_payment_id')
        for p in (Payment.objects.filter(Q(user=user) | Q(related_topup__student__in=students) | Q(pk__in=group_ids),
                                         updated_at__gte=since)
                  .select_related('related_topup__student').distinct().order_by('-updated_at')[:5]):
            topup = p.related_topup
            link = family_cafeteria_path(topup.student) if topup is not None else '/portal/cafeteria'
            items.append({'type': 'pago', 'title': f'Pago {p.get_status_display().lower()}: {_money(p.amount)}', 'text': p.get_payment_type_display(),
                          'link': link, 'at': p.updated_at.isoformat(), 'unread': True})

    for pg in Page.objects.filter(status=Page.Status.PUBLISHED, published_at__gte=since).order_by('-published_at')[:5]:
        items.append({'type': 'sitio', 'title': f'Nueva página: {pg.title}', 'text': (pg.seo or {}).get('description', ''),
                      'link': f'/{pg.slug}', 'at': pg.published_at.isoformat(), 'unread': True})

    items.sort(key=lambda i: i['at'], reverse=True)
    return (events + items)[:MAX_ITEMS]


class NovedadesView(APIView):
    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        since = parse_datetime(request.query_params.get('since') or '') if request.query_params.get('since') else None
        if since is None:
            since = timezone.now() - timedelta(days=7)
        elif timezone.is_naive(since):
            since = timezone.make_aware(since)
        since = max(since, timezone.now() - timedelta(days=60))
        items = build_feed(request.user, since)
        return Response({'since': since.isoformat(), 'items': items, 'unread': sum(1 for i in items if i['unread'])})
