"""
cafeteria/services.py — Loyverse API integration service.

1 Loyverse point = 1 MXN peso.

Notes for maintainers:
- The API token is read **per call** from ``settings.LOYVERSE_API_TOKEN`` (never
  frozen at import — see spec R5) so scheduled management commands and env
  changes take effect without a reload.
- Each call builds a short-lived ``requests.Session`` with connect/read timeouts
  and transport-level retries (429/5xx). The one exception is the read behind
  the money guard (``loyverse_points_for_guard``): one attempt on a short
  budget, because a snapshot fallback exists and a bulk apply runs it per row.
- The local ``CafeteriaBalance`` row is the source of truth for credits.
  ``add_points_to_customer`` credits that row **atomically and idempotently**
  (``select_for_update`` + a reference guard). Spec R1 said Loyverse
  ``total_points`` could not be written; a live test on 2026-11-21 showed it
  can (absolute value, full record or other fields are wiped:
  ``customer_write_body``). The ONLY writer is ``loyverse_push`` (paid card
  top-ups, behind CAFETERIA_TOPUP_LOYVERSE_PUSH). Every other local DEBIT
  must still pass ``check_pos_debit`` so the POS mirror cannot credit it back.
"""
import logging
import re
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import timedelta
from datetime import timezone as dt_timezone
from decimal import Decimal, InvalidOperation
from uuid import uuid4

import requests
from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from apps.cafeteria.schedule import format_amount

logger = logging.getLogger(__name__)

# (connect, read) timeouts in seconds.
_TIMEOUT = (5, 15)

# The guard's read (``loyverse_points_for_guard``): ONE attempt, (connect, read)
# in seconds. Connect 3 s: a healthy handshake from the VPS takes well under
# 0.5 s, and 3 s still survives one lost SYN (Linux resends it after 1 s).
# Read 5 s: a customer read normally answers in under a second; slower than
# that, Loyverse is degraded and the snapshot every mirror pass refreshes (at
# most 5 minutes old) is the better answer. No retries: the default session's
# 3 retries with backoff, each up to 5 + 15 s, cost ~83 s per read (more when a
# 429 asks to wait), which a bulk «Aplicar» pays per row inside a 60 s worker.
# Worst case: the connect timeout applies per address tried (api.loyverse.com
# answers with 3), so 3 x 3 s + 5 s = 14 s; the DNS lookup is outside both.
_GUARD_TIMEOUT = (3, 5)
# Set only while ``loyverse_points_for_guard`` reads; every other call keeps
# the retrying ``_TIMEOUT`` session. A context variable (not a parameter) so
# the guard still calls ``get_customer_by_id(id)`` exactly as before.
_READ_BUDGET: ContextVar[tuple[int, int] | None] = ContextVar('loyverse_read_budget', default=None)


class LoyverseError(Exception):
    pass


def _end_sentence(text: str) -> str:
    """``text`` closed with one period (a name ending in an initial, «Ana R.»,
    already has it)."""
    text = (text or '').rstrip()
    return text if text.endswith('.') else f'{text}.'


def family_cafeteria_path(student) -> str:
    """The family portal's cafetería page opened on ``student`` (the portal
    reads ``?alumno=<StudentProfile pk>``): a notice about one child must not
    open a sibling's wallet (QA 2026-11-24)."""
    return f'/portal/cafeteria?alumno={student.pk}'


def loyverse_error_es(error) -> str:
    """A Loyverse failure (exception or its raw text, often an English
    ``requests`` message) as one Spanish sentence for the office. The raw
    text stays in the server log (QA 2026-11-24: the health panel showed
    «LOYVERSE_API_TOKEN is not configured.»)."""
    raw = str(error or '').strip()
    low = raw.lower()
    if not raw:
        return ''
    if 'not configured' in low:
        return ('La conexión con Loyverse no está configurada en el servidor (falta la clave '
                'de acceso). Avise a soporte técnico.')
    if '401' in low or '403' in low or 'unauthorized' in low or 'forbidden' in low:
        return ('Loyverse rechazó la clave de acceso de la app (caducó o se revocó). '
                'Avise a soporte técnico.')
    if '429' in low or 'too many' in low:
        return 'Loyverse pidió esperar por exceso de solicitudes. Intente de nuevo en unos minutos.'
    if 'timed out' in low or 'timeout' in low or 'connection' in low or 'max retries' in low:
        return 'Loyverse no respondió a tiempo. Intente de nuevo en unos minutos.'
    return 'No fue posible comunicarse con Loyverse. Intente de nuevo en unos minutos.'


def _base_url() -> str:
    return settings.LOYVERSE_BASE_URL


@contextmanager
def _guard_read_budget():
    """Make the Loyverse reads inside one short attempt (``_GUARD_TIMEOUT``)."""
    token = _READ_BUDGET.set(_GUARD_TIMEOUT)
    try:
        yield
    finally:
        _READ_BUDGET.reset(token)


def _session(*, retries: bool = True) -> requests.Session:
    """Build a fresh, retrying session with the *current* token.

    Reading the token here (not at import) means rotating ``LOYVERSE_API_TOKEN``
    in the environment is picked up on the next call — important for cron-run
    management commands (spec R5). ``retries=False`` (the guard's read only)
    makes exactly one attempt: a timeout, a 429 or a 5xx fails at once.
    """
    token = settings.LOYVERSE_API_TOKEN
    if not token:
        raise LoyverseError('LOYVERSE_API_TOKEN is not configured.')

    if retries:
        retry = Retry(
            total=3,
            backoff_factor=0.5,
            status_forcelist=(429, 500, 502, 503, 504),
            allowed_methods=frozenset(['GET', 'POST', 'PATCH']),
            raise_on_status=False,
        )
    else:
        retry = Retry(total=0, raise_on_status=False)
    session = requests.Session()
    adapter = HTTPAdapter(max_retries=retry)
    session.mount('https://', adapter)
    session.mount('http://', adapter)
    session.headers.update({
        'Authorization': f'Bearer {token}',
        'Content-Type': 'application/json',
    })
    return session


def _get(endpoint, params=None):
    """Generic GET against the Loyverse API."""
    url = f'{_base_url()}{endpoint}'
    budget = _READ_BUDGET.get()
    try:
        with _session(retries=budget is None) as session:
            resp = session.get(url, params=params, timeout=budget or _TIMEOUT)
            resp.raise_for_status()
            return resp.json()
    except requests.RequestException as e:
        logger.error(f'Loyverse GET {endpoint} failed: {e}')
        raise LoyverseError(str(e)) from e


def get_webhooks() -> list:
    """The merchant's webhooks as Loyverse lists them (read-only; check_loyverse_webhook)."""
    return _get('/webhooks').get('webhooks', [])


def get_customer_by_id(loyverse_customer_id: str) -> dict:
    """Fetch a single customer from Loyverse by their ID."""
    return _get(f'/customers/{loyverse_customer_id}')


def get_customer_by_email(email: str) -> dict | None:
    """Search for a Loyverse customer by email."""
    data = _get('/customers', params={'email': email})
    customers = data.get('customers', [])
    return customers[0] if customers else None


def get_all_customers(limit: int = 250, max_pages: int = 40) -> list:
    """Fetch every customer store-wide, following Loyverse's cursor.

    Powers ``link_loyverse`` (roster ↔ Loyverse linking): one pass builds a
    ``customer_code → id`` map for the whole school. ``max_pages`` caps the poll
    (250 × 40 = 10k customers) as a runaway guard.
    """
    customers: list = []
    cursor = None
    for _ in range(max_pages):
        params = {'cursor': cursor, 'limit': limit} if cursor else {'limit': limit}
        data = _get('/customers', params=params)
        customers.extend(data.get('customers', []) or [])
        cursor = data.get('cursor')
        if not cursor:
            break
    return customers


def get_balance_from_customer(customer: dict) -> Decimal:
    """
    Extract balance from Loyverse customer object.
    Loyverse uses loyalty points — 1 point = 1 MXN peso for Interlaken.
    """
    points = customer.get('total_points', 0) or 0
    return Decimal(str(points))


# Customer fields the API computes itself (``readOnly`` in Loyverse's OpenAPI
# file, plus the timestamps): never echoed back in a write.
CUSTOMER_READ_ONLY_FIELDS = frozenset({
    'first_visit', 'last_visit', 'total_visits', 'total_spent',
    'created_at', 'updated_at', 'deleted_at', 'permanent_deletion_at',
})
# A write is sent exactly once (no transport retries: replaying an absolute
# balance after a sale would erase the sale). (connect, read) in seconds.
_WRITE_TIMEOUT = (3, 8)


def customer_write_body(customer: dict, points) -> dict:
    """The body that sets ``customer``'s points to ``points`` and nothing else.

    ``POST /customers`` with an ``id`` REPLACES the record: a field missing
    from the body is cleared. Live test 2026-11-21: ``{id, name,
    total_points}`` set the points and wiped ``customer_code`` and ``note``.
    ``customer_code`` is the student's matrícula link, so the body is always
    the full record just read, minus the computed fields, with the new points.
    """
    if not customer.get('id') or not customer.get('name'):
        raise LoyverseError('Refusing to write a Loyverse customer read without id or name.')
    body = {k: v for k, v in customer.items() if k not in CUSTOMER_READ_ONLY_FIELDS}
    body['total_points'] = float(Decimal(str(points)).quantize(Decimal('0.01')))
    return body


def set_customer_points(customer: dict, points) -> dict:
    """Set ``customer``'s Loyverse points balance to ``points`` (absolute).

    ``customer`` must be the record just read with ``get_customer_by_id``
    (see ``customer_write_body``). One attempt, no retries. Raises
    ``LoyverseError`` on any failure; a timeout or a 5xx leaves the outcome
    unknown, so the caller always re-reads the customer to learn what
    Loyverse holds. Returns the customer as Loyverse echoes it.
    """
    body = customer_write_body(customer, points)
    try:
        with _session(retries=False) as session:
            resp = session.post(f'{_base_url()}/customers', json=body, timeout=_WRITE_TIMEOUT)
            resp.raise_for_status()
            return resp.json()
    except (requests.RequestException, ValueError) as e:
        logger.error('Loyverse points write for %s failed: %s', customer.get('id'), e)
        raise LoyverseError(str(e)) from e


def get_recent_transactions(loyverse_customer_id: str, limit: int = 20) -> list:
    """Get recent receipts (purchases) for a customer."""
    data = _get('/receipts', params={
        'customer_id': loyverse_customer_id,
        'rows_limit': limit,
    })
    return data.get('receipts', [])


def get_receipts(since: str | None = None, limit: int = 250, max_pages: int = 20) -> list:
    """Fetch receipts store-wide, newest first, following Loyverse's cursor.

    The Loyverse ``/receipts`` endpoint has no ``customer_id`` filter, so
    ``sync_purchases`` polls the store's receipts and matches each one against the
    linked students in memory. ``since`` is an ISO-8601 string passed as
    ``created_at_min`` to bound the poll; pagination beyond the first page uses the
    opaque ``cursor`` (which cannot be combined with other filters).
    """
    receipts: list = []
    cursor = None
    for _ in range(max_pages):
        if cursor:
            params = {'cursor': cursor, 'limit': limit}
        else:
            params = {'limit': limit}
            if since:
                params['created_at_min'] = since
        data = _get('/receipts', params=params)
        receipts.extend(data.get('receipts', []) or [])
        cursor = data.get('cursor')
        if not cursor:
            break
    return receipts


def _loyverse_ts(dt) -> str:
    """Format a datetime for Loyverse's ``created_at_min`` — RFC3339 with a ``Z``
    suffix and no microseconds. A raw ``.isoformat()`` (``+00:00`` offset) is
    rejected by the API with a 400."""
    return (dt.astimezone(dt_timezone.utc).replace(microsecond=0)
            .isoformat().replace('+00:00', 'Z'))


def _to_decimal(value) -> Decimal:
    try:
        return Decimal(str(value if value is not None else 0))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal('0')


# Coarse spend categories for the parent breakdown (F14). Loyverse receipt line
# items don't carry a category name (only item_id), and resolving item→category
# would need a separate catalog sync; a keyword classifier over the item name is
# a deliberate, good-enough approximation for a school cafeteria and degrades
# gracefully to "Otros". Keep keywords lower-case and accent-stripped.
CATEGORY_OTHER = 'Otros'
_CATEGORY_KEYWORDS = (
    ('Bebidas', (
        'agua', 'jugo', 'refresco', 'soda', 'leche', 'cafe', 'te ', 'licuado',
        'malteada', 'smoothie', 'boing', 'gatorade', 'yakult', 'bebida', 'coca',
        'sprite', 'fanta', 'jarrito', 'electrolit', 'powerade', 'frappe',
    )),
    ('Comida', (
        'torta', 'sandwich', 'sndwich', 'quesadilla', 'taco', 'pizza', 'sopa',
        'hamburguesa', 'hot dog', 'hotdog', 'ensalada', 'arroz', 'pollo', 'carne',
        'burrito', 'mollete', 'chilaquil', 'huevo', 'desayuno', 'almuerzo',
        'comida', 'guisado', 'baguette', 'panini', 'wrap', 'nugget', 'papas a la',
        'espagueti', 'pasta', 'fruta', 'yogurt', 'yoghurt', 'gelatina',
    )),
    ('Snacks', (
        'papas', 'sabritas', 'chips', 'galleta', 'dulce', 'chocolate', 'gomita',
        'chicle', 'palomita', 'frituras', 'botana', 'barra', 'cacahuate',
        'churro', 'donita', 'pan ', 'panque', 'muffin', 'nieve', 'helado',
        'paleta', 'chetos', 'cheetos', 'takis', 'doritos', 'ruffles',
    )),
)


def categorize_item(name: str) -> str:
    """Map a Loyverse line-item name to a coarse cafeteria spend category.

    Deliberate keyword heuristic (see ``_CATEGORY_KEYWORDS``): the receipt gives
    us only the item name, so we bucket by substring. First match wins in the
    Bebidas → Comida → Snacks order; anything unmatched is ``Otros``.
    """
    if not name:
        return CATEGORY_OTHER
    text = name.strip().lower()
    # Cheap accent fold so "café"/"cafe" and "plátano"/"platano" both match.
    for a, b in (('á', 'a'), ('é', 'e'), ('í', 'i'), ('ó', 'o'), ('ú', 'u')):
        text = text.replace(a, b)
    for category, keywords in _CATEGORY_KEYWORDS:
        if any(k in text for k in keywords):
            return category
    return CATEGORY_OTHER


def _points_spent(receipt: dict) -> Decimal:
    """MXN charged to the prepaid wallet on one receipt.

    The school POS charges the wallet through Loyverse's *points redemption*,
    which lands on receipts as a receipt-level ``DISCOUNT_BY_POINTS`` entry in
    ``total_discounts`` (in MXN — 1 point == $1, the same 1:1 mapping the
    opening-balance seed uses). ``total_money`` on such receipts is 0: it is
    the cash/card portion and must NEVER debit the wallet (a kid paying cash
    would otherwise drain a wallet they didn't use). Some Loyverse flows
    report the redemption in ``points_deducted`` instead, so take the MAX of
    the two — never the sum — so a receipt carrying the same redemption in
    both fields can't double-debit (spec R1: prefer under- to over-counting).
    ``points_earned`` (cashback, 0 in this store) is subtracted, clamped at 0.
    """
    discounts = Decimal('0')
    for d in receipt.get('total_discounts') or []:
        if (d.get('type') or '').upper() == 'DISCOUNT_BY_POINTS':
            discounts += _to_decimal(d.get('money_amount')).copy_abs()
    deducted = _to_decimal(receipt.get('points_deducted')).copy_abs()
    earned = _to_decimal(receipt.get('points_earned')).copy_abs()
    return max(max(discounts, deducted) - earned, Decimal('0'))


def _parse_receipt(receipt: dict):
    """Normalise a Loyverse receipt into the pieces a transaction needs.

    Returns ``(amount, items, summary, is_refund, date)`` where ``amount`` is
    the wallet movement in MXN (the points portion — see ``_points_spent``;
    NOT ``total_money``, which is the cash/card portion), ``items`` is a
    JSON-friendly list of line items and ``summary`` is a short human string
    for the notification / description.
    """
    amount = _points_spent(receipt)
    is_refund = (receipt.get('receipt_type') or 'SALE').upper() == 'REFUND'

    items, parts = [], []
    for li in receipt.get('line_items') or []:
        name = li.get('item_name') or li.get('variant_name') or 'Artículo'
        raw_qty = li.get('quantity', 1)
        try:
            qty = float(raw_qty)
            qty = int(qty) if qty.is_integer() else qty
        except (TypeError, ValueError):
            qty = raw_qty
        # A line's economic value = money paid + points paid. On a points sale
        # the line's total_money is 0 and the spend sits in a line-level
        # DISCOUNT_BY_POINTS entry — without adding it back, every line would
        # aggregate as $0 and the category donut would collapse into "Otros"
        # (promo discounts are NOT added back: those reduce real value).
        total = li.get('total_money')
        line_points = Decimal('0')
        for d in li.get('line_discounts') or []:
            if (d.get('type') or '').upper() == 'DISCOUNT_BY_POINTS':
                line_points += _to_decimal(d.get('money_amount')).copy_abs()
        if total is None and not line_points:
            value = None   # unknown line total → shortfall handling downstream
        else:
            value = _to_decimal(total) + line_points
        items.append({
            'name': name,
            'quantity': qty,
            'total': str(value) if value is not None else None,
            'category': categorize_item(name),
        })
        parts.append(f'{qty}× {name}' if qty not in (1, '1') else name)

    summary = ', '.join(parts)[:255]
    raw_date = receipt.get('receipt_date') or receipt.get('created_at')
    date = parse_datetime(raw_date) if raw_date else None
    return amount, items, summary, is_refund, date


def _purchase_refunded_locally(receipt_number: str) -> bool:
    """Was the purchase with this Loyverse receipt number already reversed
    from the console (``refund_transaction`` writes ``refund-tx-<id>``)?"""
    from apps.cafeteria.models import CafeteriaTransaction

    ids = CafeteriaTransaction.objects.filter(
        loyverse_receipt_id=receipt_number,
        transaction_type=CafeteriaTransaction.TxType.PURCHASE,
    ).values_list('id', flat=True)
    return CafeteriaTransaction.objects.filter(
        loyverse_receipt_id__in=[f'refund-tx-{pk}' for pk in ids]).exists()


# Loyverse's clock and ours may disagree by this much.
MIRRORED_REFUND_SKEW = timedelta(minutes=2)


def _refund_already_mirrored(student, amount, since) -> bool:
    """Did the POS mirror already credit this POS refund as a «Recarga en caja»?

    A refund on the POS returns the points to the Loyverse customer at once.
    Until its REFUND receipt reaches the ledger, every mirror pass (the cron,
    or a ``customers.update`` webhook processed before the ``receipts.update``
    one) sees those points as a positive gap and credits them as a cash
    recarga. So a ``pos-topup-`` credit of exactly ``amount``, written for
    ``student`` at or after the refund's Loyverse time (``since``, less a
    clock skew) and not reversed since, already holds this refund: crediting
    the receipt as well would pay the family twice.

    Fail-safe by construction: a wrong match only leaves the wallet BELOW
    Loyverse, which the next mirror pass credits back. It can never mint money.
    """
    from apps.cafeteria.models import BalanceAdjustment, CafeteriaTransaction

    if since is None or not amount or amount <= 0:
        return False
    if timezone.is_naive(since):
        since = timezone.make_aware(since)
    reversed_ids = BalanceAdjustment.objects.filter(
        student=student, source_transaction__isnull=False).values('source_transaction_id')
    return (CafeteriaTransaction.objects
            .filter(student=student,
                    transaction_type=CafeteriaTransaction.TxType.TOPUP,
                    loyverse_receipt_id__startswith=f'pos-topup-{student.id}-',
                    amount=amount,
                    recorded_at__gte=since - MIRRORED_REFUND_SKEW)
            .exclude(pk__in=reversed_ids)
            .exists())


def _record_receipt(student, receipt: dict, *, apply=None):
    """Idempotently record one receipt against ``student``.

    Returns the newly-created ``CafeteriaTransaction`` (with balance debited), or
    ``None`` if the receipt had no usable id or was already processed — the unique
    ``loyverse_receipt_id`` makes re-runs a no-op.

    ``apply`` decides whether the row moves the balance. ``None`` (the default)
    applies the seed rule: a receipt dated on or before the wallet's
    ``seeded_at`` is already netted into the opening balance copied from
    Loyverse, so it is stored as history (``applied=False``, no debit, no
    ``balance_after``). Without this the nightly 7-day re-read would charge a
    pupil imported mid-week twice for last Monday's lunch. ``False`` forces
    history-only (the one-off backfill); ``True`` forces a debit.
    """
    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

    receipt_id = str(receipt.get('receipt_number') or '').strip()
    if not receipt_id:
        return None

    amount, items, summary, is_refund, date = _parse_receipt(receipt)
    tx_type = (CafeteriaTransaction.TxType.REFUND if is_refund
               else CafeteriaTransaction.TxType.PURCHASE)
    # When Loyverse's SERVER took the receipt (and moved the points): its
    # created_at when present, else the tablet's sale time.
    raw_ingested = receipt.get('created_at')
    ingested = (parse_datetime(raw_ingested) if raw_ingested else None) or date

    with transaction.atomic():
        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student)
        if apply is None:
            # The seed copied the points Loyverse's SERVER held at that moment,
            # which include every receipt ingested by then: compare on the
            # server's created_at when present, not the tablet's sale time
            # (a tablet syncing after a day offline ingests old-dated sales
            # the seed could not have known about; those must still debit).
            apply = not (cb.seeded_at is not None and ingested is not None
                         and ingested <= cb.seeded_at)
        refund_of = str(receipt.get('refund_for') or '').strip() if is_refund else ''
        if apply and refund_of and _purchase_refunded_locally(refund_of):
            # The office already gave this sale back from the console (a
            # local-only credit the POS never saw); the cashier's POS refund is
            # what finally returns the points in Loyverse. Crediting it here too
            # would pay the family twice, so it is kept as history only.
            apply = False
        if apply and is_refund and _refund_already_mirrored(student, amount, ingested):
            # The POS mirror read the refunded points before this receipt
            # arrived and already credited them as a cash recarga.
            logger.info('POS refund %s ($%s) for %s was already credited by the POS mirror; '
                        'kept as history.', receipt_id, amount, student)
            apply = False
        tx, created = CafeteriaTransaction.objects.get_or_create(
            loyverse_receipt_id=receipt_id,
            defaults={
                'student': student,
                'transaction_type': tx_type,
                'amount': amount,
                'description': summary,
                'items': items,
                'date': date or timezone.now(),
                'applied': apply,
                'refund_of': refund_of[:100],
            },
        )
        if not created:
            return None
        if not apply:
            return tx

        # Purchases debit the local ledger; refunds credit it (spec R1: DB is the
        # source of truth, Loyverse receipts are authoritative for spend).
        current = cb.balance or Decimal('0')
        cb.balance = current + amount if is_refund else current - amount
        cb.last_synced = timezone.now()
        cb.save(update_fields=['balance', 'last_synced'])

        tx.balance_after = cb.balance
        tx.save(update_fields=['balance_after'])
        return tx


def _notify_purchase(tx):
    """Fan out an in-app + email purchase notification to every guardian."""
    from apps.cafeteria.models import CafeteriaTransaction
    from apps.portal.emailing import long_date, money, person_initial
    from apps.portal.models import Notification
    from apps.portal.services import notify

    student = tx.student
    refund = tx.transaction_type == CafeteriaTransaction.TxType.REFUND
    if refund:
        title = 'Devolución en cafetería'
        head = f'Se registró una devolución de {format_amount(tx.amount)}'
    else:
        title = 'Compra en cafetería'
        head = f'Compra en cafetería: {format_amount(tx.amount)}'
    # «Compra en cafetería: $36.00 (2× Tacos). Saldo actual: $10,039.00.»
    detail = f' ({tx.description})' if tx.description else ''
    balance = f' Saldo actual: {format_amount(tx.balance_after)}.' if tx.balance_after is not None else ''
    message = f'{student.user.full_name}: {head}{detail}.{balance}'
    # Email only: the same facts as a card, the balance left as the figure that matters.
    # D13: the email names the child «Carla R.».
    details = [('Alumno', person_initial(student.user)),
               ('Devolución' if refund else 'Compra', money(tx.amount))]
    if tx.description:
        details.append(('Detalle', tx.description))
    if getattr(tx, 'date', None):
        details.append(('Fecha', long_date(tx.date, with_time=True)))
    highlight = ('Saldo actual', money(tx.balance_after)) if tx.balance_after is not None else None
    first = student.user.first_name or student.user.full_name
    intro = (f'Se registró una devolución de {money(tx.amount)} en la cafetería para {first}.' if refund
             else f'{first} hizo una compra de {money(tx.amount)} en la cafetería.')

    notified = 0
    from apps.accounts.family import family_notify_recipients
    for parent in family_notify_recipients(student):
        use_wa = bool(getattr(parent, 'whatsapp', '') or '')
        notify(parent, Notification.NotifType.CAFETERIA, title, message,
               whatsapp=use_wa, fanout=False, details=details, highlight=highlight,
               tone='success' if refund else None, intro=intro)
        notified += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, Notification.NotifType.CAFETERIA, title, message)
    return notified


def _maybe_low_balance_alert(cb, now):
    """Send a deduped low-balance alert if a purchase pushed the balance under.

    Mirrors the ``low_balance_alerts`` cron dedup: one alert per cooldown window,
    tracked on ``CafeteriaBalance.last_low_balance_alert_at`` and cleared by that
    command once the balance recovers.
    """
    from django.db.models import Q

    from apps.cafeteria.models import CafeteriaBalance
    from apps.portal.models import Notification
    from apps.portal.services import notify

    if not cb.is_low_balance:
        return 0
    if pending_covers_low_balance(cb):
        # A paid card top-up is on its way to this wallet (2026-11-18: a
        # family was told «Saldo bajo» at $3 while $444 they had paid waited
        # for verification). Checked BEFORE claiming the cooldown slot, so the
        # alert still fires if that money never arrives (refunded).
        return 0

    cooldown = getattr(settings, 'CAFETERIA_LOW_BALANCE_ALERT_COOLDOWN_DAYS', 7)
    cutoff = now - timedelta(days=cooldown)
    # Atomically CLAIM the alert slot: a single conditional UPDATE flips the
    # timestamp only if it's unset or past the cooldown. The webhook and a
    # concurrent on-demand refresh both call this for the same student, so a
    # check-then-save read-modify-write would let both send; the DB WHERE clause
    # makes exactly one caller win (rowcount 1) and the loser no-op (rowcount 0).
    claimed = (CafeteriaBalance.objects
               .filter(pk=cb.pk)
               .filter(Q(last_low_balance_alert_at__isnull=True)
                       | Q(last_low_balance_alert_at__lte=cutoff))
               .update(last_low_balance_alert_at=now))
    if not claimed:
        return 0
    cb.last_low_balance_alert_at = now

    student = cb.student
    title = 'Saldo bajo en cafetería'
    message = (
        f'El saldo de cafetería de {student.user.full_name} es de '
        f'{format_amount(cb.balance)}, por debajo del mínimo de '
        f'{format_amount(cb.low_balance_threshold)}. Le recomendamos recargar para evitar '
        f'contratiempos a la hora del almuerzo.'
    )
    from apps.portal.emailing import money, person_initial
    notified = 0
    from apps.accounts.family import family_notify_recipients
    for parent in family_notify_recipients(student):
        use_wa = bool(getattr(parent, 'whatsapp', '') or '')
        # WARNING, not CAFETERIA: the Avisos tab promises «saldo muy bajo …
        # siempre se envían», and only urgent alerts bypass a muted category.
        notify(parent, Notification.NotifType.WARNING, title, message,
               whatsapp=use_wa, fanout=False, tone='warning',
               url=family_cafeteria_path(student),
               highlight=('Saldo actual', money(cb.balance)),
               details=[('Alumno', person_initial(student.user)),
                        ('Saldo mínimo configurado', money(cb.low_balance_threshold))],
               cta_label='Recargar saldo',
               intro=(f'El saldo de cafetería de {student.user.first_name or student.user.full_name} '
                      f'quedó por debajo del mínimo. Le recomendamos recargar para evitar '
                      f'contratiempos a la hora del almuerzo.'))
        notified += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, Notification.NotifType.WARNING, title, message)
    return notified


def _spend_since(student, start) -> Decimal:
    """Sum of a student's PURCHASE amounts since ``start`` (local ledger, F13)."""
    from django.db.models import Sum

    from apps.cafeteria.models import CafeteriaTransaction

    total = (CafeteriaTransaction.objects
             .filter(student=student,
                     transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                     date__gte=start)
             .aggregate(t=Sum('amount'))['t'])
    return total or Decimal('0')


def _maybe_budget_alert(cb, now):
    """Alert guardians when spend crosses a parent-set daily/weekly budget (F13).

    Fired from the purchase record path. Deduped to at most one budget alert per
    student per calendar day, so once a child is over budget the parent isn't
    re-pinged on every later purchase that day. No-op when both limits are 0.
    """
    from django.db.models import Q

    from apps.cafeteria.models import CafeteriaBalance
    from apps.portal.models import Notification
    from apps.portal.services import notify

    daily = cb.daily_spend_limit or Decimal('0')
    weekly = cb.weekly_spend_limit or Decimal('0')
    if daily <= 0 and weekly <= 0:
        return 0

    local_now = timezone.localtime(now)
    start_of_day = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
    start_of_week = start_of_day - timedelta(days=local_now.weekday())

    student = cb.student
    over = []
    if daily > 0:
        day_spend = _spend_since(student, start_of_day)
        if day_spend > daily:
            over.append(f'hoy lleva {format_amount(day_spend)} (límite diario {format_amount(daily)})')
    if weekly > 0:
        week_spend = _spend_since(student, start_of_week)
        if week_spend > weekly:
            over.append(f'esta semana lleva {format_amount(week_spend)} (límite semanal {format_amount(weekly)})')

    if not over:
        return 0

    # Atomically CLAIM the once-per-day slot (see _maybe_low_balance_alert): only
    # one concurrent caller's conditional UPDATE matches when the last alert is
    # unset or from a previous day, so a webhook + a concurrent refresh can't
    # double-alert.
    claimed = (CafeteriaBalance.objects
               .filter(pk=cb.pk)
               .filter(Q(last_budget_alert_at__isnull=True)
                       | Q(last_budget_alert_at__lt=start_of_day))
               .update(last_budget_alert_at=now))
    if not claimed:
        return 0
    cb.last_budget_alert_at = now

    from apps.portal.emailing import person_initial

    title = 'Límite de gasto alcanzado'
    message = (
        f'{student.user.full_name} superó su presupuesto de cafetería: '
        f'{" y ".join(over)}.'
    )
    short = person_initial(student.user)
    notified = 0
    from apps.accounts.family import family_notify_recipients
    for parent in family_notify_recipients(student):
        use_wa = bool(getattr(parent, 'whatsapp', '') or '')
        notify(parent, Notification.NotifType.CAFETERIA, title, message,
               whatsapp=use_wa, fanout=False, tone='warning',
               details=[('Alumno', short), ('Límite superado', ' y '.join(over))],
               cta_label='Revisar límites',
               intro=f'{short} superó su presupuesto de cafetería: {" y ".join(over)}.')
        notified += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, Notification.NotifType.CAFETERIA, title, message)
    return notified


def _students_by_loyverse_id(loyverse_ids=None):
    """Map ``loyverse_id`` → active StudentProfile for receipt matching.

    ``loyverse_ids=None`` loads the whole linked roster (the ``sync_purchases``
    cron, which must match receipts from *any* student). When given, the fetch
    is scoped to just those customer ids — the webhook path passes the payload's
    ids so a 1-receipt delivery doesn't load hundreds of profiles (P7b audit).
    Matching semantics are identical either way: ids outside the roster simply
    aren't in the map and count as unmatched.
    """
    from apps.accounts.models import StudentProfile

    qs = StudentProfile.objects.filter(is_active=True).exclude(loyverse_id='')
    if loyverse_ids is not None:
        qs = qs.filter(loyverse_id__in=loyverse_ids)
    return {s.loyverse_id: s for s in qs}


def _keep_unmatched_receipt(receipt) -> bool:
    """Park a wallet receipt whose Loyverse customer is linked to no student.

    Only receipts that actually moved the wallet are kept (a cash sale attached
    to an unlinked staff card is noise). Keyed by receipt number, so a webhook
    redelivery or an overlapping poll stores it once. Returns True when parked.
    """
    from apps.cafeteria.models import UnmatchedReceipt

    number = str(receipt.get('receipt_number') or '').strip()
    customer_id = receipt.get('customer_id')
    if not number or not customer_id:
        return False
    points = _points_spent(receipt)
    if points == 0:
        return False
    raw = receipt.get('receipt_date') or receipt.get('created_at')
    UnmatchedReceipt.objects.get_or_create(
        receipt_number=number,
        defaults={
            'customer_id': customer_id,
            'receipt_date': parse_datetime(raw) if raw else None,
            'points': points,
            'payload': receipt,
        },
    )
    return True


def replay_unmatched_receipts(loyverse_ids=None) -> dict:
    """Run parked receipts through the normal record path once linked.

    Called after every roster link/import. A receipt is *replayed* (debited,
    silently: it is history, not news) only when it is newer than the
    student's opening-balance seed; anything older is already netted into the
    points that seed was copied from, so it is marked *absorbed* instead of
    debited a second time. Returns ``{replayed, absorbed, created, pending}``.
    """
    from apps.cafeteria.models import CafeteriaBalance, UnmatchedReceipt

    qs = UnmatchedReceipt.objects.filter(resolved_at__isnull=True)
    if loyverse_ids is not None:
        qs = qs.filter(customer_id__in=list(loyverse_ids))
    students = _students_by_loyverse_id(set(qs.values_list('customer_id', flat=True)))
    rows = list(qs.filter(customer_id__in=list(students)).order_by('receipt_date', 'id'))
    if not rows:
        return {'replayed': 0, 'absorbed': 0, 'created': 0,
                'pending': UnmatchedReceipt.objects.filter(resolved_at__isnull=True).count()}

    seeded_at = {
        cb.student_id: cb.seeded_at
        for cb in CafeteriaBalance.objects.filter(student__in=students.values())
    }
    now = timezone.now()
    to_replay, absorbed = [], []
    for r in rows:
        student = students[r.customer_id]
        seed = seeded_at.get(student.id)
        if seed is not None and r.receipt_date is not None and r.receipt_date > seed:
            to_replay.append(r)
        else:
            absorbed.append(r)

    result = record_receipts([r.payload for r in to_replay], students, notify=False)
    # Absorbed receipts are still the family's history: store them without
    # touching the balance the seed already settled.
    record_receipts([r.payload for r in absorbed], students, notify=False, apply=False)
    for r in rows:
        r.resolved_at = now
        r.resolved_student = students[r.customer_id]
    UnmatchedReceipt.objects.bulk_update(rows, ['resolved_at', 'resolved_student'])
    logger.info('replay_unmatched_receipts: %d replayed (%d new rows), %d absorbed by an opening balance',
                len(to_replay), result['created'], len(absorbed))
    return {'replayed': len(to_replay), 'absorbed': len(absorbed), 'created': result['created'],
            'pending': UnmatchedReceipt.objects.filter(resolved_at__isnull=True).count()}


def record_receipts(receipts, students=None, *, notify=True, apply=None):
    """Record a batch of Loyverse receipts against matched students.

    Shared by the ``sync_purchases`` cron and the real-time Loyverse webhook
    (``LoyverseWebhookView``). Idempotent — each receipt maps to a unique
    ``loyverse_receipt_id`` — so a webhook delivery that overlaps the poll, or a
    webhook retry, is a no-op. Receipts with no wallet movement (pure cash/card
    sales — ``_points_spent`` == 0) are skipped entirely: no ledger row, no
    "$0.00" notification. A wallet receipt whose customer matches no student is
    counted as ``unmatched`` AND parked (``UnmatchedReceipt``) for replay once
    the roster catches up, instead of being lost. For every newly recorded
    purchase it fires the per-purchase parent alert (unless digest mode is on
    or ``notify=False``, the replay path), a low-balance alert and a
    budget/overspend alert. Returns
    ``{'created', 'notified', 'unmatched', 'skipped'}``.
    """
    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

    if students is None:
        # Webhook path (no pre-built roster map): fetch only the students the
        # payload's receipts can actually match instead of the whole roster.
        # The cron passes its full map explicitly, so its behaviour is unchanged.
        ids = {r.get('customer_id') for r in (receipts or []) if r.get('customer_id')}
        students = _students_by_loyverse_id(ids)
    now = timezone.now()
    per_purchase_notify = notify and not getattr(settings, 'CAFETERIA_PURCHASE_DIGEST', False)

    created = notified = unmatched = skipped = 0
    for receipt in receipts or []:
        customer_id = receipt.get('customer_id')
        student = students.get(customer_id) if customer_id else None
        if student is None:
            unmatched += 1
            _keep_unmatched_receipt(receipt)
            continue

        if _points_spent(receipt) == 0:
            # Cash/card sale merely *attached* to the student (or a zero-point
            # refund): the wallet didn't move, so recording it would fabricate
            # a $0 purchase and spam parents. Visible in the summary so a POS
            # flow change (wallet charged some other way) can't hide silently.
            skipped += 1
            continue

        tx = _record_receipt(student, receipt, apply=apply)
        if tx is None:
            continue

        created += 1
        if not tx.applied:
            continue            # history only: nothing moved, nothing to announce
        if per_purchase_notify:
            notified += _notify_purchase(tx)

        if notify and tx.transaction_type == CafeteriaTransaction.TxType.PURCHASE:
            cb = CafeteriaBalance.objects.get(student=student)
            notified += _maybe_low_balance_alert(cb, now)
            notified += _maybe_budget_alert(cb, now)

    return {'created': created, 'notified': notified, 'unmatched': unmatched,
            'skipped': skipped}


def _newest_receipt_dt(receipts):
    """Newest receipt timestamp in a batch — the poll's own high-water mark.

    Uses the same field ``_parse_receipt`` stores (``receipt_date``/``created_at``).
    Returns an aware datetime or ``None`` for an empty/undated batch.
    """
    newest = None
    for r in receipts or []:
        raw = r.get('receipt_date') or r.get('created_at')
        dt = parse_datetime(raw) if raw else None
        if dt and (newest is None or dt > newest):
            newest = dt
    return newest


def _stamp_poll() -> None:
    """Record that the purchase poll ran. The cursor records the newest receipt
    it SAW, which legitimately stands still over a weekend; this does not, and
    is what "the cron stopped" is measured against (check_sync_fresh, panel)."""
    from apps.cafeteria.models import LoyverseSyncState
    LoyverseSyncState.load()
    LoyverseSyncState.objects.filter(pk=1).update(last_poll_at=timezone.now())


def sync_purchases(*, since_days: int | None = None):
    """Poll Loyverse receipts → transactions + balance debit + parent alerts.

    Idempotent: each receipt maps to a unique ``CafeteriaTransaction`` so re-runs
    neither duplicate rows nor re-notify. Called by the ``sync_purchases`` cron
    command (spec §2.1); the near-real-time webhook shares the same record path
    (``record_receipts``). Returns a summary dict.

    ``since_days`` re-reads a trailing window instead of the cursor's 5-minute
    look-back: the nightly catch-up, so a receipt that reached Loyverse late
    (a tablet syncing after a day offline) or an edited one can never be lost
    behind the cursor. The unique receipt id makes the re-read a no-op for
    everything already recorded.
    """
    lease = _acquire_purchases_lease()
    if lease is None:
        logger.info('sync_purchases: another poll holds the lease; skipped.')
        return {'students': 0, 'receipts': 0, 'created': 0, 'notified': 0,
                'unmatched': 0, 'skipped': 0, 'busy': True}
    try:
        return _sync_purchases(since_days=since_days)
    finally:
        _release_purchases_lease(lease)


# Upper bound of one poll (20 pages at most, each with a 15 s read timeout and
# retries). A worker killed mid-poll leaves the lease to expire on its own.
PURCHASES_LEASE_SECONDS = 300


def _acquire_purchases_lease():
    """Take the store-wide poll lease with one conditional UPDATE (atomic on
    every backend), so two processes can never both win it. Returns the
    lease's expiry (its token), or ``None`` when another run holds it."""
    from django.db.models import Q

    from apps.cafeteria.models import LoyverseSyncState

    LoyverseSyncState.load()
    now = timezone.now()
    until = now + timedelta(seconds=PURCHASES_LEASE_SECONDS)
    won = (LoyverseSyncState.objects.filter(pk=1)
           .filter(Q(purchases_lock_until__isnull=True) | Q(purchases_lock_until__lt=now))
           .update(purchases_lock_until=until))
    return until if won == 1 else None


def _release_purchases_lease(until) -> None:
    """Release only OUR lease: if it expired and another run took over, the
    expiry no longer matches and theirs is left alone."""
    from apps.cafeteria.models import LoyverseSyncState

    (LoyverseSyncState.objects.filter(pk=1, purchases_lock_until=until)
     .update(purchases_lock_until=None))


def _sync_purchases(*, since_days: int | None = None):
    from apps.cafeteria.models import LoyverseSyncState

    students = _students_by_loyverse_id()
    _stamp_poll()
    if not students:
        logger.info('sync_purchases: no students with a Loyverse id — nothing to do.')
        return {'students': 0, 'receipts': 0, 'created': 0, 'notified': 0,
                'unmatched': 0, 'skipped': 0}

    # Drive the poll from ITS OWN persisted high-water mark, never from
    # max(PURCHASE.date). The real-time webhook (LoyverseWebhookView) also inserts
    # PURCHASE rows through the shared record path, so keying off the newest
    # transaction would let a delivered webhook advance the cursor past receipts
    # the poll never scanned — permanently skipping an older receipt whose webhook
    # was lost (a never-debited wallet). ``last_purchases_cursor`` is advanced only
    # by the poll below. A small look-back + idempotency guard the overlap window.
    now = timezone.now()
    state = LoyverseSyncState.load()
    if since_days:
        since = _loyverse_ts(now - timedelta(days=int(since_days)))
    elif state.last_purchases_cursor:
        since = _loyverse_ts(state.last_purchases_cursor - timedelta(minutes=5))
    else:
        # FIRST RUN — must NOT backfill history. The opening balance was seeded
        # from Loyverse points, which ALREADY reflect every past purchase, so
        # replaying historical receipts would double-debit (spec R1). Start from
        # the configured go-live moment (CAFETERIA_SYNC_PURCHASES_SINCE), or now.
        since = (getattr(settings, 'CAFETERIA_SYNC_PURCHASES_SINCE', '') or '').strip() \
            or _loyverse_ts(now)

    receipts = get_receipts(since=since)
    result = record_receipts(receipts, students)

    # Advance the poll's own cursor by the newest receipt IT fetched (clamped to
    # now so a mis-stamped future date can't skip a window). The webhook never
    # touches this, so a lost webhook is always re-scanned by a later poll.
    newest = _newest_receipt_dt(receipts)
    if newest is not None:
        newest = min(newest, now)
        if state.last_purchases_cursor is None or newest > state.last_purchases_cursor:
            state.last_purchases_cursor = newest
            state.save(update_fields=['last_purchases_cursor'])

    logger.info(
        f'sync_purchases: {len(receipts)} receipt(s) polled, {result["created"]} new, '
        f'{result["notified"]} notification(s) sent, {result["unmatched"]} unmatched, '
        f'{result["skipped"]} skipped (no wallet movement).'
    )
    return {'students': len(students), 'receipts': len(receipts), **result}


def sync_student_balance(student_profile) -> Decimal:
    """SEED a student's opening cafeteria balance from Loyverse — exactly once.

    Per spec **R1** the local ``CafeteriaBalance`` is the source of truth: top-ups,
    purchase syncs, adjustments and refunds all own the balance. Loyverse
    ``total_points`` is used ONLY to establish the *opening* balance the first time
    we ever touch a student — after that we must never overwrite it, or an online
    top-up (which R1 can't push to Loyverse) would be clobbered and POS purchases
    double-counted (once here, once by ``sync_purchases``).

    ``last_synced is None`` is the "never seeded" signal — every ledger mutation
    sets it — so an already-seeded student is a no-op (no overwrite, no Loyverse
    call). Returns the current balance in MXN. The points fetch runs outside the
    row lock; a re-check under ``select_for_update`` guards the onboarding race
    with a concurrent first top-up/purchase.
    """
    from apps.cafeteria.models import CafeteriaBalance

    # Fast path: already seeded / locally owned — no overwrite, no Loyverse call.
    existing = CafeteriaBalance.objects.filter(student=student_profile).first()
    if existing is not None and existing.last_synced is not None:
        return existing.balance
    # A paid online top-up may already be typed into the POS: copying the
    # points now would count it once here and again when it is applied.
    # ``apply_paid_topup`` seeds such a wallet itself (points minus the load).
    if paid_topups_pending().filter(student=student_profile).exists():
        logger.info('Opening-balance seed for %s waits for its paid online top-up.',
                    student_profile)
        return existing.balance if existing is not None else Decimal('0')

    # Fetch the opening points BEFORE creating any row, so a failed seed leaves no
    # empty balance behind.
    try:
        customer = get_customer_by_id(student_profile.loyverse_id)
        balance = get_balance_from_customer(customer)
    except LoyverseError as e:
        logger.error(f'Opening-balance seed failed for {student_profile}: {e}')
        raise

    with transaction.atomic():
        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student_profile)
        if cb.last_synced is not None:
            return cb.balance      # seeded/credited while we were fetching
        cb.balance = balance
        cb.last_synced = cb.seeded_at = timezone.now()
        cb.save(update_fields=['balance', 'last_synced', 'seeded_at'])

    logger.info(f'Seeded opening balance for {student_profile}: {balance}')
    return balance


def sync_all_balances():
    """Seed opening balances for every linked student — the ``sync_balances`` cron.

    Idempotent by design (see ``sync_student_balance``): newly-linked students get
    their opening balance from Loyverse; already-seeded students are a no-op, so
    this is safe to run on a schedule without ever clobbering the local ledger.
    """
    from apps.accounts.models import StudentProfile

    linked = StudentProfile.objects.filter(is_active=True).exclude(loyverse_id='')
    # Already-seeded wallets are a no-op in ``sync_student_balance``; skipping
    # them here saves one database round trip per student (387 of them made
    # «Sincronizar todos» outlive the 60 s worker timeout, 2026-10-20).
    unseeded = linked.exclude(cafeteria_balance__last_synced__isnull=False)
    already = linked.count() - unseeded.count()

    seeded, failed = already, 0
    for student in unseeded:
        try:
            sync_student_balance(student)
            seeded += 1
        except LoyverseError:
            failed += 1

    logger.info(f'Opening-balance seed complete: {seeded} ok, {failed} failed')
    return {'synced': seeded, 'failed': failed}


# ── One card payment, one or several children (owner points 2026-12-01, D3) ──
# A single-child payment links its top-up through ``Payment.related_topup``.
# «Recargar a varios hijos en un solo pago» links several top-ups through
# ``TopUpRequest.group_payment`` and leaves ``related_topup`` empty; each child
# keeps its own top-up, amount, Loyverse write and ledger row. These helpers
# are the only place that tells the two apart.


def is_group_payment(payment) -> bool:
    """A payment for several children (``TopUpRequest.group_payment``)."""
    return (payment is not None and getattr(payment, 'related_topup_id', None) is None
            and payment.pk is not None and payment.group_topups.exists())


def payment_topups(payment, *, lock=False) -> list:
    """The top-ups a cafetería payment pays for, oldest first: its
    ``related_topup``, or every top-up of a several-children payment. ``[]``
    when it pays for none. ``lock`` takes the top-up row locks in pk order
    (the lock order every path uses: top-ups by pk, then each wallet)."""
    from apps.cafeteria.models import TopUpRequest

    if payment is None or payment.pk is None:
        return []
    if getattr(payment, 'related_topup_id', None) is not None:
        qs = TopUpRequest.objects.filter(pk=payment.related_topup_id)
    else:
        qs = TopUpRequest.objects.filter(group_payment_id=payment.pk)
    if lock:
        # Only the top-up rows (not the joined student/user rows).
        qs = qs.select_for_update(of=('self',))
    return list(qs.select_related('student__user').order_by('pk'))


def group_parts_add_up(payment, topups=None) -> bool:
    """The parts of a several-children payment add up to its amount, to the
    cent. Always True for a single-child payment."""
    if not is_group_payment(payment):
        return True
    topups = payment_topups(payment) if topups is None else topups
    total = sum((Decimal(str(t.amount)) for t in topups), Decimal('0'))
    return len(topups) >= 2 and total == Decimal(str(payment.amount))


def topup_amount(payment, topup) -> Decimal:
    """What this top-up adds to the child's wallet: the whole payment for a
    single-child payment (as always), the child's own part otherwise."""
    if topup is not None and getattr(topup, 'group_payment_id', None) == getattr(payment, 'pk', None) \
            and getattr(payment, 'related_topup_id', None) is None:
        return Decimal(str(topup.amount))
    return Decimal(str(payment.amount))


def topup_payment_q(**lookups) -> Q:
    """``Q`` on a ``TopUpRequest`` queryset matching its card payment by
    ``lookups`` (``status=...``, ``banorte__mode=...``), whichever way it is
    linked: ``payments__…`` (single child) or ``group_payment__…`` (several).
    Both lookups apply to the SAME payment row."""
    single = Q(**{f'payments__{k}': v for k, v in lookups.items()})
    group = Q(**{f'group_payment__{k}': v for k, v in lookups.items()})
    return single | group


def _topup_reference(payment, topup=None) -> str:
    """Stable idempotency key for an online top-up, stored on the ``topup``
    transaction's unique ``loyverse_receipt_id`` so a replayed result is a no-op.

    ``topup-payment-<payment>`` for a single-child payment (unchanged);
    ``topup-payment-<payment>-<topup>`` for each child of a several-children
    payment, so every child is credited exactly once, on its own."""
    if topup is not None and getattr(payment, 'related_topup_id', None) is None \
            and getattr(topup, 'group_payment_id', None) == payment.id:
        return f'topup-payment-{payment.id}-{topup.id}'
    return f'topup-payment-{payment.id}'


TOPUP_REFERENCE_RE = re.compile(r'^topup-payment-(\d+)(?:-(\d+))?$')


def topup_card_payment(topup):
    """The card payment of an online top-up as the console shows it: its own
    newest one (``payments``, usually prefetched newest first), else the one
    it shares with its siblings (``group_payment``). ``None`` when there is none."""
    own = next(iter(topup.payments.all()), None)
    if own is not None:
        return own
    return topup.group_payment if getattr(topup, 'group_payment_id', None) else None


def _credit_topup_locked(topup, payment, cb, *, via, actor=None, pos_loaded=False, now=None):
    """Credit ``payment``'s amount to the locked wallet ``cb`` and close ``topup``.

    The one place an online top-up reaches the ledger: on payment (``instant``
    mode), when staff apply a paid top-up, or when the POS mirror finds it in
    Loyverse. The ``topup-payment-<id>`` reference is unique, so a second
    credit of the same payment is impossible whatever path tries it. Caller
    holds the ``cb`` row lock inside ``transaction.atomic()``. Returns the new
    ``CafeteriaTransaction``, or ``None`` when the reference already exists.
    """
    from apps.cafeteria.models import CafeteriaTransaction, TopUpRequest

    now = now or timezone.now()
    reference = _topup_reference(payment, topup)
    if CafeteriaTransaction.objects.filter(loyverse_receipt_id=reference).exists():
        logger.info('Top-up %r already credited for %s: no-op.', reference, topup.student)
        return None

    # The child's own part of a several-children payment; the whole payment otherwise.
    amount = topup_amount(payment, topup)
    cb.balance = (cb.balance or Decimal('0')) + amount
    cb.last_synced = now
    fields = ['balance', 'last_synced']
    if not cb.is_low_balance and cb.last_low_balance_alert_at is not None:
        cb.last_low_balance_alert_at = None
        fields.append('last_low_balance_alert_at')
    cb.save(update_fields=fields)

    tx = CafeteriaTransaction.objects.create(
        student=topup.student,
        transaction_type=CafeteriaTransaction.TxType.TOPUP,
        amount=amount,
        description=(f'Recarga en línea #{topup.id} (pago #{payment.id} de varios alumnos)'
                     if reference != _topup_reference(payment)
                     else payment.description or f'Recarga en línea #{topup.id}'),
        loyverse_receipt_id=reference,
        balance_after=cb.balance,
    )

    topup.status = TopUpRequest.Status.COMPLETED
    topup.processed_at = topup.processed_at or now
    topup.payment_ref = topup.payment_ref or payment.gateway_tx_id or str(payment.id)
    topup.applied_at = now
    topup.applied_by = actor
    topup.applied_via = via
    fields = ['status', 'processed_at', 'payment_ref', 'applied_at', 'applied_by', 'applied_via']
    if pos_loaded and topup.pos_loaded_at is None:
        # Applied because the money is in Loyverse: nothing left to load.
        topup.pos_loaded_at = now
        topup.pos_loaded_by = actor
        fields += ['pos_loaded_at', 'pos_loaded_by']
    if (via != TopUpRequest.AppliedVia.AUTO_POS
            and topup.loyverse_push_state == TopUpRequest.PushState.WAITING):
        # The app was still waiting to write it (``loyverse_push``) when it was
        # applied another way: close that label so it does not read «Esperando
        # para cargarla en Loyverse» on a top-up already in the wallet.
        topup.loyverse_push_state = TopUpRequest.PushState.NONE
        topup.loyverse_push_note = 'Aplicada por otra vía antes de la carga automática.'
        fields += ['loyverse_push_state', 'loyverse_push_note']
    topup.save(update_fields=fields)
    return tx


def complete_online_topup(payment):
    """Record a confirmed online top-up (spec §2.2); credit it when the mode says so.

    Given a **successful** cafeteria ``Payment`` linked to a ``TopUpRequest`` (via
    ``related_topup``):

    - ``scheduled`` mode (``schedule.apply_mode()``, the default): the top-up
      becomes PAID with the promised ``apply_due_at``. The wallet is NOT
      credited until the money is in the POS (``apply_paid_topup``, the POS
      mirror's match, or the app writing it into Loyverse itself,
      ``loyverse_push``, which in ``instant`` push mode starts right after
      this commits). The family's portal balance then never shows money the
      cashier does not have.
    - ``instant`` mode: credits the local ``CafeteriaBalance`` now (a ``topup``
      ``CafeteriaTransaction`` with ``balance_after``) and marks the top-up
      COMPLETED; staff load the POS afterwards (the "Cargar en POS" queue).

    Loyverse is never written. Idempotent: COMPLETED/PAID/REFUNDED top-ups are
    left alone and the unique ledger reference guards a replayed result.
    Returns the created ``CafeteriaTransaction``, or ``None`` (not a linked
    top-up, already processed, or scheduled for later).

    A payment for several children (``payment_topups``) does the same for each
    child's top-up with its own part, under the top-up locks in pk order and
    then each wallet; nothing at all when the parts do not add up to the
    payment. It returns the first credit, or ``None``.
    """
    from apps.cafeteria import schedule
    from apps.cafeteria.models import CafeteriaBalance, TopUpRequest

    open_states = (TopUpRequest.Status.PENDING, TopUpRequest.Status.FAILED)
    topups = payment_topups(payment)
    if not topups:
        return None
    if not group_parts_add_up(payment, topups):
        logger.error('Payment #%s for several children: the parts do not add up to $%s; '
                     'nothing recorded.', payment.pk, payment.amount)
        return None

    # Defence in depth against a double-credit: COMPLETED means already applied
    # (admin or a prior settled result), PAID is already waiting for its POS
    # load. FAILED is allowed so a late SUCCESS after a soft
    # expire/supersede/cancel can still be recorded.
    if all(t.status not in open_states for t in topups):
        logger.info('Payment #%s top-ups %s already processed: payment result no-op.',
                    payment.pk, ', '.join(f'#{t.id}={t.status}' for t in topups))
        return None

    now = timezone.now()
    credited, push = [], False
    with transaction.atomic():
        locked = payment_topups(payment, lock=True)
        for topup in locked:
            if topup.status not in open_states:
                continue
            if schedule.is_scheduled():
                topup.status = TopUpRequest.Status.PAID
                topup.processed_at = now
                topup.payment_ref = payment.gateway_tx_id or str(payment.id)
                topup.apply_due_at = schedule.next_apply_at(now)
                topup.save(update_fields=['status', 'processed_at', 'payment_ref', 'apply_due_at'])
                logger.info('Online top-up #%s paid ($%s, %s); wallet credit due %s.',
                            topup.id, topup_amount(payment, topup), topup.student, topup.apply_due_at)
                push = True
                continue
            cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=topup.student)
            tx = _credit_topup_locked(topup, payment, cb,
                                      via=TopUpRequest.AppliedVia.INSTANT, now=now)
            if tx is not None:
                credited.append(tx)
                logger.info(f'Online top-up credited: ${tx.amount} to {topup.student} '
                            f'(payment #{payment.id}).')
        if payment.related_topup_id is not None and locked:
            # The caller's ``related_topup`` must not keep the stale status.
            payment.related_topup = locked[0]
        if push:
            # CAFETERIA_TOPUP_LOYVERSE_PUSH=instant: write them into Loyverse
            # once this commits (it locks the rows this block holds).
            from apps.cafeteria import loyverse_push
            if loyverse_push.push_mode() == 'instant' and loyverse_push.is_enabled():
                transaction.on_commit(
                    lambda pk=payment.pk: loyverse_push.push_after_payment(pk), robust=True)
    return credited[0] if credited else None


def fail_online_topup(payment):
    """Mark a linked ``TopUpRequest`` failed after a declined/failed payment.

    Credits **nothing** (spec F4: no Loyverse/ledger credit on failure). Idempotent.
    Returns the ``TopUpRequest`` (or ``None`` if the payment isn't a linked top-up).
    """
    from django.utils import timezone as _tz

    from apps.cafeteria.models import TopUpRequest

    topups = payment_topups(payment)
    if not topups:
        return None
    # Only PENDING ones: a PAID/COMPLETED child is never undone by a failure.
    for topup in topups:
        if topup.status != TopUpRequest.Status.PENDING:
            continue
        topup.status = TopUpRequest.Status.FAILED
        topup.processed_at = _tz.now()
        topup.save(update_fields=['status', 'processed_at'])
    # One child (``related_topup``): the top-up, as always.
    return topups[0] if len(topups) == 1 else topups


# ── Paid online top-ups waiting for their POS load (scheduled mode) ──────────


class TopUpApplyError(ValueError):
    """A paid top-up the server refuses to apply or refund. ``code`` tells the
    console what to offer next; ``extra`` carries the numbers it shows."""

    def __init__(self, message: str, *, code: str = 'invalid', status: int = 400, **extra):
        super().__init__(message)
        self.code = code
        self.status = status
        self.extra = extra


POS_APPLY_PENDING = 'tiene una recarga en línea pagada por aplicar (cárguela en el POS)'


def paid_topups_pending():
    """Online top-ups paid and waiting to be loaded into the POS and applied."""
    from apps.cafeteria.models import TopUpRequest
    from apps.payments.models import Payment

    return (TopUpRequest.objects.filter(method=TopUpRequest.Method.ONLINE,
                                        status=TopUpRequest.Status.PAID)
            .exclude(topup_payment_q(status=Payment.Status.REFUNDED)))


def pending_paid_totals(student_ids) -> dict:
    """``{student_id: Decimal}``: the paid card top-ups on their way to each
    wallet, i.e. the ones the POS mirror may still apply (unverified approvals
    included; refunds and, in a live installation, simulations left out)."""
    return {sid: sum((topup_amount(p, t) for t, p in entries), Decimal('0'))
            for sid, entries in _paid_topups_by_student(student_ids).items()}


def pending_covers_low_balance(cb, pending=None) -> bool:
    """True when the wallet plus its paid top-ups on the way is at or above
    the low-balance level: the family already paid, a «Saldo bajo» alert
    would only alarm them. ``pending`` is the precomputed total (cron)."""
    if pending is None:
        pending = pending_paid_totals([cb.student_id]).get(cb.student_id, Decimal('0'))
    if not pending:
        return False
    return (cb.balance or Decimal('0')) + pending >= cb.low_balance_threshold


def cafeteria_staff() -> list:
    """Who hears about cafetería money work: every active admin and every
    active staff account whose console areas include the cafetería (the
    cashier does the 07:30 load). Shared by ``topup_apply_report`` and the
    POS mirror's «ya está en Loyverse, falta verificarla» notice."""
    from apps.accounts.models import User

    admins = list(User.objects.filter(role=User.Role.ADMIN, is_active=True))
    cashiers = [u for u in User.objects.filter(role=User.Role.STAFF, is_active=True)
                if 'cafeteria' in (u.staff_areas or [])]
    return admins + cashiers


# The console page with «Por aplicar» (and its «Verificar en MultiCobros»).
PAID_QUEUE_PATH = '/admin/cafeteria?tab=pos'
PAID_QUEUE_WHERE = 'Cafetería → POS Loyverse → «Por aplicar»'

# «Ya está en Loyverse, falta verificarla»: one notice the first time the POS
# mirror holds a top-up for it, then at most one reminder this long after,
# during the school day only, while it still waits.
VERIFY_REMIND_AFTER = timedelta(hours=3)
VERIFY_REMIND_HOURS = (7, 19)       # local time, [from, to)


def _claim_verify_alert(topup_id, now) -> str | None:
    """Atomically claim the next staff notice for a held top-up: ``'first'``,
    ``'reminder'`` or ``None`` (already told). A conditional UPDATE, so the
    cron and a webhook pass running at once cannot both send it."""
    from apps.cafeteria.models import TopUpRequest

    rows = TopUpRequest.objects.filter(pk=topup_id, status=TopUpRequest.Status.PAID)
    if rows.filter(verify_alert_count=0).update(verify_alert_at=now, verify_alert_count=1):
        return 'first'
    start, end = VERIFY_REMIND_HOURS
    if not start <= timezone.localtime(now).hour < end:
        return None
    if rows.filter(verify_alert_count=1, verify_alert_at__lte=now - VERIFY_REMIND_AFTER).update(
            verify_alert_at=now, verify_alert_count=2):
        return 'reminder'
    return None


def _held_line(student, topup, payment) -> str:
    """``Ana López · $200.00 · control IK000815 · folio 815``"""

    checkout = payment.banorte_checkout()
    parts = [student.user.full_name, format_amount(topup_amount(payment, topup))]
    if checkout is not None:
        parts.append(f'control {checkout.control_number}')
    parts.append(f'folio {payment.pk}')
    return ' · '.join(parts)


def notify_staff_held_unverified(held, now=None) -> int:
    """Tell the cafetería staff, the same day, that paid top-ups are already in
    Loyverse but cannot reach the wallet until verified in MultiCobros.

    ``held`` is ``[(student, topup, payment), ...]`` from one POS mirror pass.
    Each top-up is announced once, plus one reminder (``_claim_verify_alert``);
    one short in-app notice per staff account and one email to all of them,
    with a button to «Por aplicar». Returns how many top-ups it announced.
    """
    from apps.portal.emailing import EmailContent, portal_url
    from apps.portal.models import Notification
    from apps.portal.services import notify, send_email

    now = now or timezone.now()
    claimed, seen = [], set()
    for student, topup, payment in held:
        if topup.pk in seen:
            continue
        seen.add(topup.pk)
        kind = _claim_verify_alert(topup.pk, now)
        if kind:
            claimed.append((kind, student, topup, payment))
    if not claimed:
        return 0

    one = len(claimed) == 1
    total = sum((Decimal(str(p.amount)) for _, _, _, p in claimed), Decimal('0'))
    lines = [_held_line(s, t, p) for _, s, t, p in claimed]
    reminder = all(kind == 'reminder' for kind, *_ in claimed)
    title = (f'Por verificar: {claimed[0][1].user.full_name}, {format_amount(total)}' if one
             else f'Por verificar: {len(claimed)} recargas ya en Loyverse ({format_amount(total)})')
    if reminder:
        title = f'Recordatorio · {title}'
    intro = ('Ya está cargada en Loyverse, pero no se suma al saldo hasta verificarla en MultiCobros.'
             if one else
             'Ya están cargadas en Loyverse, pero no se suman al saldo hasta verificarlas en MultiCobros.')
    todo = (f'Verifíque{"la" if one else "las"} en {PAID_QUEUE_WHERE} → «Verificar en MultiCobros». '
            f'Al verificar{"la" if one else "las"}, se aplica{"" if one else "n"} al saldo de inmediato.')
    message = '\n\n'.join([intro, '\n'.join(f'• {line}' for line in lines), todo])

    people = cafeteria_staff()
    for person in people:
        notify(person, Notification.NotifType.CAFETERIA, title, message, email=False, fanout=False)
    emails = [p.email for p in people if p.email]
    if emails:
        if one:
            _, student, held_topup, payment = claimed[0]
            checkout = payment.banorte_checkout()
            details = [('Alumno', student.user.full_name),
                       ('Monto', format_amount(topup_amount(payment, held_topup)))]
            if checkout is not None:
                details.append(('Número de control', checkout.control_number))
            details.append(('Folio', str(payment.pk)))
            items = []
        else:
            details, items = [], lines
        content = EmailContent(
            title=title, intro=intro, category='Cafetería', tone='warning',
            details=details, items=items, paragraphs=[todo],
            cta_label='Abrir «Por aplicar»', cta_url=portal_url(PAID_QUEUE_PATH),
            link_fallback=False, reason='Aviso interno de la consola del Colegio Interlaken.')
        # D13: the subject carries no student name and no amount (the body does).
        subject = 'Recarga por verificar' if one else f'{len(claimed)} recargas por verificar'
        if reminder:
            subject = f'Recordatorio · {subject}'
        send_email(f'Interlaken: {subject}', message, emails, content=content)
    logger.info('Held-unverified notice (%s) for top-up(s) %s sent to %d staff.',
                'reminder' if reminder else 'first',
                ', '.join(str(t.pk) for _, _, t, _ in claimed), len(people))
    return len(claimed)


# The group state after «Verificar»: the child state that needs the staff most first.
GROUP_STATE_ORDER = {'waiting_pos': 0, 'pos_unknown': 1, 'waiting_verification': 2,
                     'auto_waiting': 3}


def apply_after_verification(payment, *, quick_read=False) -> dict:
    """Right after «Verificar en MultiCobros»: apply the top-up now when
    Loyverse already holds it, instead of waiting for the next 5-minute pass.

    Runs ``mirror_pos_topups`` (the path of the cron and the Loyverse webhook:
    same row locks, same exact-gap match, the unique ``topup-payment-<id>``
    ledger key, the same audit record and family notice) for this one
    student, with their Loyverse card read fresh. It never credits what the
    mirror would not: another unverified approval still waits and a gap that
    matches no paid top-up is still held. Call it after the verification has
    committed; a failure here leaves the top-up for the cron.

    Returns ``{'apply_state', 'balance'}``: ``applied`` (``balance`` is the
    new wallet figure), ``waiting_verification`` (Loyverse holds it together
    with another paid top-up of the student still to verify: the mirror only
    applies a gap it can explain entirely, so both go in once that one is
    verified; the 2026-11-18 $200 + $244 case), ``waiting_pos`` (Loyverse
    does not show it yet: staff load it), ``auto_waiting`` (not in Loyverse
    yet, but the app writes it there itself, ``loyverse_push``: staff must
    NOT load it), ``pos_unknown`` (Loyverse could not be read) or
    ``not_applicable`` (not a paid card top-up waiting for its POS load).

    ``quick_read`` reads the Loyverse card in one short attempt
    (``_GUARD_TIMEOUT``, at most 14 s) instead of the retrying session's
    ~83 s: «Subir reporte de MultiCobros» applies many top-ups in one request.
    What is applied is unchanged; a slow Loyverse is just ``pos_unknown``.
    """
    from apps.payments.models import Payment

    payment = (Payment.objects.select_related('banorte', 'related_topup__student')
               .filter(pk=payment.pk).first())
    topups = payment_topups(payment)
    if not topups:
        return {'apply_state': 'not_applicable', 'balance': None}
    results = [_apply_after_verification_one(payment, t, quick_read=quick_read) for t in topups]
    if len(results) == 1:
        return results[0]
    # Several children: the state that needs the staff most wins (a child to
    # load by hand before one the app loads by itself); a child already
    # applied earlier (``not_applicable``) never hides a sibling still waiting.
    # Each child's own state too.
    states = [r['apply_state'] for r in results]
    waiting = sorted((s for s in states if s not in ('applied', 'not_applicable')),
                     key=lambda s: GROUP_STATE_ORDER.get(s, len(GROUP_STATE_ORDER)))
    state = waiting[0] if waiting else ('applied' if 'applied' in states else 'not_applicable')
    return {'apply_state': state, 'balance': None,
            'children': [{'topup': t.pk, 'student': t.student_id, **r}
                         for t, r in zip(topups, results, strict=True)]}


def _apply_after_verification_one(payment, topup, *, quick_read=False) -> dict:
    """``apply_after_verification`` for one child's top-up of ``payment``."""
    from contextlib import nullcontext

    from apps.cafeteria.models import CafeteriaBalance, TopUpRequest
    from apps.payments.models import Payment

    if (topup is None or topup.method != TopUpRequest.Method.ONLINE
            or topup.status != TopUpRequest.Status.PAID
            or payment.status != Payment.Status.SUCCESS
            or _simulation_refused(payment) or payment.needs_bank_verification()):
        return {'apply_state': 'not_applicable', 'balance': None}
    student = topup.student
    if not student.loyverse_id:
        return {'apply_state': 'waiting_pos', 'balance': None}
    # CAFETERIA_TOPUP_LOYVERSE_PUSH on: the app writes it into Loyverse now.
    # Not for the report upload (``quick_read``, many in one request): the
    # 5-minute cron writes those. Anything not written falls through to the
    # usual path (staff may have typed it into the POS already).
    from apps.cafeteria import loyverse_push
    if not quick_read and loyverse_push.is_enabled():
        pushed = loyverse_push.push_topup(payment, topup=topup)
        if pushed['state'] == 'pushed':
            return {'apply_state': 'applied', 'balance': pushed['balance']}
    def waiting(state):
        # The app will write it into Loyverse itself (now failed to, or the
        # cron's next pass): staff must not type it into the POS, or the card
        # gets it twice. Only «waiting_pos» asks them to load it by hand.
        topup.refresh_from_db(fields=['status', 'loyverse_push_state'])
        if state in ('waiting_pos', 'pos_unknown') and loyverse_push.will_load(topup):
            state = 'auto_waiting'
        return {'apply_state': state, 'balance': None}

    try:
        with _guard_read_budget() if quick_read else nullcontext():
            customer = get_customer_by_id(student.loyverse_id)
    except LoyverseError as exc:
        logger.warning('Apply after verification of payment #%s: Loyverse read failed (%s); '
                       'the next sync applies it.', payment.pk, exc)
        return waiting('pos_unknown')

    # One customer in the list: the counters describe this student only.
    result = mirror_pos_topups(customers=[customer], fresh=True)

    topup.refresh_from_db(fields=['status'])
    if topup.status != TopUpRequest.Status.COMPLETED:
        return waiting('waiting_verification' if result.get('held_unverified') else 'waiting_pos')
    balance = (CafeteriaBalance.objects.filter(student=student)
               .values_list('balance', flat=True).first())
    return {'apply_state': 'applied',
            'balance': None if balance is None else f'{Decimal(str(balance)):.2f}'}


def _paid_payment(topup, *, lock=False):
    """The successful card payment behind a PAID top-up (newest first): its own,
    or the one it shares with its siblings (``group_payment``)."""
    from apps.payments.models import Payment

    linked = Q(related_topup=topup)
    group_id = getattr(topup, 'group_payment_id', None)
    if group_id is not None:
        linked |= Q(pk=group_id)
    qs = Payment.objects.filter(linked, status=Payment.Status.SUCCESS)
    if lock:
        qs = qs.select_for_update()
    return qs.order_by('-created_at', '-pk').first()


def _simulation_refused(payment) -> bool:
    """A Payworks simulation moved no money: never in a live installation."""
    return payment.is_simulation() and getattr(settings, 'PAYMENTS_LIVE', False)


def notify_topup_applied(topup, balance) -> int:
    """Tell the family the money is now spendable (in-app + email). Best-effort."""

    try:
        return _notify_balance_change(
            topup.student, 'Recarga aplicada',
            f'La recarga de {format_amount(topup.amount)} para {topup.student.user.full_name} '
            f'ya está disponible en la cafetería. Saldo actual: {format_amount(balance)}.',
            details=[('Recarga', format_amount(topup.amount))],
            highlight=('Saldo actual', format_amount(balance)), tone='success',
            intro=(f'La recarga de {format_amount(topup.amount)} para '
                   f'{topup.student.user.first_name or topup.student.user.full_name} '
                   f'ya está disponible en la cafetería.'))
    except Exception:  # noqa: BLE001 — the credit is already committed
        logger.exception('Applied-top-up notification failed for top-up #%s', topup.pk)
        return 0


def apply_paid_topup(topup, *, actor=None, force: bool = False, note: str = '',
                     confirm_pos_duplicate: bool = False):
    """Credit a PAID online top-up once staff have loaded it into the Loyverse POS.

    Before crediting, the server checks that Loyverse really holds the money:
    the customer's points must exceed the wallet (after the POS load/unload
    queues) by at least the amount. That keeps the rule the school asked for,
    "the portal never shows money the cashier does not have", even when the
    button is pressed before the load. When Loyverse cannot confirm it (a
    purchase landed in between, Loyverse unreachable) ``force`` applies it
    anyway with a mandatory ``note``; the top-up then joins the "Cargar en
    POS" queue (``pos_loaded_at`` stays empty) so the POS load is still
    tracked and the mirror leaves the student alone until it is confirmed.

    Refused for: anything but PAID, a payment refunded or never approved, a
    Payworks simulation in a live installation, and an approval not yet
    verified in MultiCobros. Idempotent: an already applied top-up raises
    ``TopUpApplyError(code='already_applied')`` and moves nothing.
    Returns ``(tx, balance)``.
    """
    from apps.cafeteria.models import CafeteriaBalance, TopUpRequest
    from apps.core.audit import record

    note = str(note or '').strip()[:500]
    if force and not note:
        raise TopUpApplyError('Escriba el motivo para aplicar sin verificar en Loyverse.',
                              code='note_required')
    student = topup.student
    # Network read outside the row locks (same pattern as refund_transaction).
    points = None if force else loyverse_points_for_guard(student)

    with transaction.atomic():
        topup = (TopUpRequest.objects.select_for_update()
                 .select_related('student__user').get(pk=topup.pk))
        if topup.status == TopUpRequest.Status.COMPLETED:
            if topup.applied_via == TopUpRequest.AppliedVia.POS_SYNC:
                from apps.cafeteria.hand_loads import found_message

                raise TopUpApplyError(found_message(), code='already_applied', status=409)
            raise TopUpApplyError('Esta recarga ya está aplicada en el saldo.',
                                  code='already_applied', status=409)
        if topup.method != TopUpRequest.Method.ONLINE or topup.status != TopUpRequest.Status.PAID:
            raise TopUpApplyError('Solo se aplican recargas en línea pagadas y pendientes de aplicar.',
                                  code='not_paid', status=409)
        # Read, not locked: settlement locks the payment before the top-up,
        # and this path holds the top-up first.
        payment = _paid_payment(topup)
        if payment is None:
            raise TopUpApplyError('El pago de esta recarga no está aprobado (o fue devuelto).',
                                  code='no_payment', status=409)
        if _simulation_refused(payment):
            raise TopUpApplyError('Es una operación de simulación de Banorte (sin cargo real); '
                                  'no se aplica.', code='simulation')
        if payment.needs_bank_verification():
            raise TopUpApplyError('Verifique primero la operación en MultiCobros (Banorte).',
                                  code='needs_verification')
        if not confirm_pos_duplicate:
            # The POS mirror may already have counted this load as an
            # anonymous cash recarga (cafeteria.hand_loads): a person decides.
            from apps.cafeteria.hand_loads import (
                duplicate_details,
                duplicate_message,
                mirrored_duplicate,
            )

            dup = mirrored_duplicate(topup, amount=topup_amount(payment, topup))
            if dup is not None:
                raise TopUpApplyError(duplicate_message(dup), code='pos_already_mirrored',
                                      status=409, **duplicate_details(dup))

        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student)
        # This child's part of a several-children payment; the whole payment otherwise.
        amount = topup_amount(payment, topup)
        local = cb.balance or Decimal('0')
        seed_opening = cb.last_synced is None and points is not None
        if seed_opening and (paid_topups_pending().filter(student=student)
                             .exclude(pk=topup.pk).exists()):
            # The opening balance would be Loyverse minus THIS load; a second
            # paid top-up already typed in would be swallowed by it (then never
            # applied, and refunding it would leave the money in the wallet).
            raise TopUpApplyError(
                'Este alumno aún no tiene saldo inicial en la app y tiene otra recarga con '
                'tarjeta por aplicar, así que no se puede saber cuál ya está en Loyverse. Use '
                '«Aplicar sin verificar» con un motivo para cada recarga que ya cargó en '
                'Loyverse y después márquelas como cargadas en el POS: la sincronización '
                'completará el saldo inicial.', code='seed_ambiguous', status=409)
        if not force:
            if points is None:
                raise TopUpApplyError(
                    'No se pudo leer el saldo del alumno en Loyverse para confirmar la carga. '
                    'Intente de nuevo en unos minutos.', code='pos_unknown', status=409)
            # A never-seeded wallet is about to be replaced by Loyverse's own
            # figure, so only Loyverse itself has to cover the load.
            surplus = (Decimal(str(points)) if seed_opening
                       else Decimal(str(points)) + _pos_queue_net(student) - local)
            if surplus < amount:
                raise TopUpApplyError(
                    f'Loyverse aún no muestra esta recarga: tiene {format_amount(points)} para el '
                    f'alumno y el saldo en la app es {format_amount(local)}, así que '
                    f'Loyverse debería tener al menos {format_amount(local + amount)}. Cargue '
                    f'{format_amount(amount)} en el POS y vuelva a intentarlo. Si ya la cargó y el '
                    f'alumno acaba de comprar, espere un minuto.',
                    code='pos_not_loaded', status=409,
                    loyverse_points=f'{points:.2f}', wallet_balance=f'{local:.2f}',
                    amount=f'{amount:.2f}')

        if seed_opening:
            # Never-seeded wallet (``sync_student_balance`` waits for this):
            # its opening balance is what Loyverse holds besides this load.
            cb.balance = Decimal(str(points)) - amount
            cb.seeded_at = timezone.now()
            cb.save(update_fields=['balance', 'seeded_at'])
        via = TopUpRequest.AppliedVia.OVERRIDE if force else TopUpRequest.AppliedVia.STAFF
        tx = _credit_topup_locked(topup, payment, cb, via=via, actor=actor, pos_loaded=not force)
        if tx is None:
            raise TopUpApplyError('Esta recarga ya está aplicada en el saldo.',
                                  code='already_applied', status=409)
        record('update', topup,
               {'status': ['paid', 'completed'], 'amount': f'{amount:.2f}',
                'applied_via': via, 'loyverse_points': None if points is None else f'{points:.2f}',
                'note': note, 'payment': payment.pk},
               actor=actor, context='cafeteria.topup.apply_paid')
        balance = cb.balance

    # After COMMIT: right away for «Aplicar» (no transaction open), but the bulk
    # action runs inside its chunk's transaction; a family must never be told
    # "ya está disponible" about a credit that a later rollback undid.
    transaction.on_commit(lambda: notify_topup_applied(topup, balance), robust=True)
    logger.info('Paid top-up #%s applied by %s (%s): $%s to %s.',
                topup.pk, actor, via, amount, student)
    return tx, balance


def refund_paid_topup(topup, *, actor=None, note: str = '', bank_refund_confirmed: bool = False,
                      pos_not_loaded_confirmed: bool = False):
    """Close a PAID top-up whose card charge was returned before it was applied.

    Nothing moves in the wallet (it was never credited). Staff confirm two
    facts the server cannot check: the charge was refunded in MultiCobros
    (only for a real charge) and the amount is not in the Loyverse POS (or
    was removed): money left in Loyverse would otherwise be read by the POS
    mirror as a cash recarga. The payment becomes REFUNDED and the top-up
    REFUNDED; the family is told. Returns the top-up.

    One card payment for several children (``group_payment``): every child's
    part still PAID is returned here together (the rest of the charge). A
    child whose part is already applied is returned first from that child's
    own movements (``refund_transaction``, only that part in MultiCobros),
    which records it REFUNDED; until then this is refused
    (``code='group_partly_applied'``).
    """
    from apps.cafeteria.models import TopUpRequest
    from apps.core.audit import record
    from apps.payments.models import Payment
    from apps.payments.multicobros import needs_bank_refund

    note = str(note or '').strip()[:500]
    if not note:
        raise TopUpApplyError('Escriba el motivo de la devolución.', code='note_required')
    group_id = getattr(topup, 'group_payment_id', None)
    refunded = []
    with transaction.atomic():
        if group_id is not None:
            # Several children, one charge: every child's top-up, locked in pk order.
            group = {t.pk: t for t in (TopUpRequest.objects.select_for_update(of=('self',))
                                       .select_related('student__user')
                                       .filter(group_payment_id=group_id).order_by('pk'))}
            topup = group[topup.pk]
        else:
            topup = (TopUpRequest.objects.select_for_update()
                     .select_related('student__user').get(pk=topup.pk))
            group = {topup.pk: topup}
        if topup.status == TopUpRequest.Status.REFUNDED:
            return topup
        if topup.status != TopUpRequest.Status.PAID:
            raise TopUpApplyError('Solo se devuelven aquí recargas pagadas que aún no se aplican. '
                                  'Una recarga ya aplicada se devuelve desde los movimientos del alumno.',
                                  code='not_paid', status=409)
        applied = [t for t in group.values()
                   if t.status not in (TopUpRequest.Status.PAID, TopUpRequest.Status.REFUNDED)]
        if applied:
            names = ', '.join(f'{t.student.user.full_name} ({format_amount(t.amount)})' for t in applied)
            raise TopUpApplyError(
                f'Este pago fue para varios alumnos y la recarga de {names} ya está aplicada. '
                f'Primero devuélvala desde los movimientos de ese alumno (en MultiCobros se devuelve '
                f'solo su parte); después vuelva aquí para devolver el resto del pago.',
                code='group_partly_applied', status=409)
        payment = _paid_payment(topup, lock=True)
        if payment is not None and needs_bank_refund(payment) and not bank_refund_confirmed:
            rest = sum((Decimal(str(t.amount)) for t in group.values()
                        if t.status == TopUpRequest.Status.PAID), Decimal('0'))
            what = (f'{format_amount(rest)} del cargo' if group_id is not None
                    and rest != Decimal(str(payment.amount)) else 'el cargo')
            raise TopUpApplyError(f'Primero devuelva {what} en MultiCobros (Banorte) '
                                  'y confirme que ya lo hizo.', code='bank_refund_required')
        if not pos_not_loaded_confirmed:
            raise TopUpApplyError('Confirme que este monto no está cargado en el POS de Loyverse '
                                  '(o que ya lo quitó).', code='pos_confirmation_required')
        if payment is not None:
            payment.status = Payment.Status.REFUNDED
            payment.save(update_fields=['status', 'updated_at'])
        for t in group.values():
            if t.status != TopUpRequest.Status.PAID:
                continue
            t.status = TopUpRequest.Status.REFUNDED
            t.notes = '\n'.join(filter(None, [t.notes, f'Devuelta sin aplicar: {note}']))
            t.save(update_fields=['status', 'notes'])
            record('update', t,
                   {'status': ['paid', 'refunded'], 'amount': f'{t.amount:.2f}', 'note': note,
                    'bank_refund_confirmed': bool(bank_refund_confirmed),
                    'pos_not_loaded_confirmed': True, 'payment': payment.pk if payment else None},
                   actor=actor, context='cafeteria.topup.refund_paid')
            refunded.append(t)

    for t in refunded:
        try:
            _notify_balance_change(
                t.student, 'Recarga devuelta',
                f'Se devolvió a su tarjeta el pago de {format_amount(t.amount)} de la recarga de '
                f'cafetería de {t.student.user.full_name}; no se aplicó saldo. Motivo: {note}.',
                details=[('Monto devuelto a su tarjeta', format_amount(t.amount)), ('Motivo', note)],
                tone='neutral',
                intro=(f'Se devolvió a su tarjeta el pago de {format_amount(t.amount)} de la recarga de '
                       f'cafetería de {t.student.user.first_name or t.student.user.full_name}; '
                       f'no se aplicó saldo.'))
        except Exception:  # noqa: BLE001
            logger.exception('Refund notification failed for top-up #%s', t.pk)
    return topup


def flag_pos_unload_if_needed(topup) -> bool:
    """Queue Loyverse POS unload when a POS-loaded online top-up is reversed.

    Local ledger reversal does not touch Loyverse (R1). If staff already loaded
    the credit into POS, ops must manually remove it. Idempotent.
    Returns True when the unload flag was newly set.
    """
    from apps.cafeteria.models import TopUpRequest

    if topup is None:
        return False
    if topup.method != TopUpRequest.Method.ONLINE:
        return False
    if topup.pos_loaded_at is None:
        return False
    if topup.pos_unload_needed_at is not None:
        return False

    topup.pos_unload_needed_at = timezone.now()
    topup.save(update_fields=['pos_unload_needed_at'])
    logger.info(
        'Queued Loyverse POS unload for top-up #%s (was loaded at %s).',
        topup.id, topup.pos_loaded_at,
    )
    return True


def reverse_online_topup(payment):
    """Reverse a credited online top-up after a provider refund/chargeback webhook.

    Locates the ``topup-payment-<id>`` ledger row and runs ``refund_transaction``.
    If the top-up was already loaded into Loyverse POS, queues a staff unload.
    Idempotent (second call is a no-op via the refund-tx reference). Returns the
    ``BalanceAdjustment`` or ``None`` when there is nothing to reverse.
    """
    topups = payment_topups(payment)
    if len(topups) > 1:
        # One card payment for several children: each child's part is reversed
        # on its own (its own ledger row, its own POS unload flag).
        results = [_reverse_online_topup_one(payment, t) for t in topups]
        return next((r for r in results if r is not None), None)
    return _reverse_online_topup_one(payment, topups[0] if topups else None)


def _reverse_online_topup_one(payment, topup):
    """``reverse_online_topup`` for one top-up of ``payment`` (or none)."""
    from apps.cafeteria.models import CafeteriaTransaction, TopUpRequest

    if topup is None and payment.payment_type != 'cafeteria':
        return None

    if topup is not None:
        with transaction.atomic():
            # Current state, under the lock a concurrent "Aplicar" also takes.
            topup = TopUpRequest.objects.select_for_update().get(pk=topup.pk)
            if topup.status == TopUpRequest.Status.PAID:
                # Refunded before it was applied: the wallet never had it.
                topup.status = TopUpRequest.Status.REFUNDED
                topup.notes = '\n'.join(filter(None, [
                    topup.notes, 'Devuelta por el proveedor antes de aplicarse']))
                topup.save(update_fields=['status', 'notes'])
                logger.info('Paid top-up #%s refunded before it was applied.', topup.pk)
                return None

    # Flag unload even when the local reverse fails (e.g. child already spent) —
    # Loyverse may still hold residual credit that staff must clear.
    flag_pos_unload_if_needed(topup)

    reference = _topup_reference(payment, topup)
    tx = CafeteriaTransaction.objects.filter(loyverse_receipt_id=reference).first()
    if tx is None:
        logger.info(
            'No cafeteria credit to reverse for payment #%s (never credited).',
            payment.id,
        )
        return None

    try:
        return refund_transaction(
            tx, reason='Reembolso del proveedor de pagos', admin=None,
            # Unload already flagged above; avoid a second save in the nested path.
            flag_pos_unload=False,
            # The bank already returned the money: the ledger must follow even
            # when Loyverse has not been touched yet (the flag queues that).
            pos_guard=False,
        )
    except ValueError as exc:
        # Already refunded, or balance already spent — leave Payment.REFUNDED and
        # surface for ops; never re-raise into the webhook ack.
        logger.warning(
            'Could not reverse cafeteria top-up for payment #%s: %s',
            payment.id, exc,
        )
        return None


def notify_topup_result(payment, *, success: bool) -> int:
    """Notify the student's guardians of a top-up outcome (type ``payment`` + email).

    Best-effort and side-effect-only (call it **after** the DB transaction commits so
    email sending never runs inside a lock). Returns the number of guardians notified.
    """
    # One card payment for several children: each child's guardians hear
    # about that child's own part (D3).
    return sum(_notify_topup_result_one(payment, topup, success=success)
               for topup in payment_topups(payment))


def _notify_topup_result_one(payment, topup, *, success: bool) -> int:
    """``notify_topup_result`` for one child's top-up of ``payment``."""
    from apps.portal.models import Notification
    from apps.portal.services import notify

    if topup is None:
        return 0
    paid = topup_amount(payment, topup)

    from apps.cafeteria.models import TopUpRequest
    from apps.cafeteria.schedule import format_apply_at, whatsapp_display

    # Read after commit: the settlement that just ran may have moved it.
    topup.refresh_from_db(fields=['status', 'apply_due_at', 'applied_via'])
    if (success and topup.status == TopUpRequest.Status.COMPLETED
            and topup.applied_via == TopUpRequest.AppliedVia.AUTO_POS):
        # The app already wrote it into Loyverse on approval and the family got
        # one message saying so («Recarga de cafetería lista», loyverse_push).
        return 0
    from apps.portal.emailing import person_initial

    student = topup.student
    name = student.user.full_name
    # D13: the email names the child «Carla R.» (the in-app text is unchanged).
    short = person_initial(student.user)
    details, highlight, tone, cta_label, intro = [('Alumno', short)], None, None, None, None
    if success and topup.status == TopUpRequest.Status.PAID:
        title = 'Pago de recarga recibido'
        when = (f'el {format_apply_at(topup.apply_due_at)}' if topup.apply_due_at
                else 'el siguiente día hábil a las 7:30 a.m.')
        urgent = (f' Si necesita que se aplique de inmediato, para que su hijo(a) use el saldo '
                  f'el mismo día, mande un mensaje por WhatsApp al {whatsapp_display()} con el '
                  f'comprobante de pago y le ayudamos.') if whatsapp_display() else ''
        # ``when`` ends in "a.m.": no second period.
        message = (
            f'Recibimos su pago de {format_amount(paid)} para la cafetería de '
            f'{student.user.full_name}. El saldo se actualizará {when}{urgent} '
            f'Folio: {payment.id}.'
        )
        tone, highlight = 'success', ('Monto pagado', format_amount(paid))
        details += [('El saldo se actualiza', when.removeprefix('el ')), ('Folio', str(payment.id))]
        intro = (f'Recibimos su pago para la cafetería de {student.user.first_name or name}. '
                 f'El saldo se actualizará {when}{urgent}')
    elif success:
        title = 'Recarga de cafetería exitosa'
        message = (
            f'Se registró el pago de {format_amount(paid)} para el saldo de '
            f'cafetería de {student.user.full_name}. Ya puede verlo en el portal; '
            f'el colegio cargará el monto en el POS para que pueda usarlo al comprar. '
            f'Referencia: {payment.gateway_tx_id or payment.id}.'
        )
        tone, highlight = 'success', ('Monto pagado', format_amount(paid))
        details.append(('Referencia', str(payment.gateway_tx_id or payment.id)))
        intro = (f'Se registró el pago para el saldo de cafetería de {_end_sentence(short)} Ya '
                 f'puede verlo en el portal; el colegio cargará el monto en el POS para que pueda '
                 f'usarlo al comprar.')
    elif payment.failure_stage() == 'bank_timeout':
        # The bank did not confirm (Payworks T, "sin respuesta del banco"): the
        # card may have been charged, and staff look it up in MultiCobros. "No
        # charge, try again" invited a second payment for the same recarga.
        # Only this soft failure: a 3-D Secure stop (auth_3ds, card_invalid,
        # billing_incomplete) never reached Payworks, so it reads «no se
        # realizó ningún cargo» below.
        title = 'Pago de recarga sin confirmar'
        message = (
            f'El banco no confirmó el pago de {format_amount(paid)} para la cafetería '
            f'de {name}. No vuelva a pagar: el colegio revisará la operación con Banorte y le '
            f'avisará. Si el cargo se realizó, la recarga se registrará sin que usted tenga '
            f'que hacer nada. Folio: {payment.id}.'
        )
        tone, highlight = 'warning', ('Monto', format_amount(paid))
        details += [('Estado', 'Pendiente de confirmar con el banco'), ('Folio', str(payment.id))]
        intro = (f'El banco no confirmó su pago para la cafetería de '
                 f'{student.user.first_name or name}. No vuelva a pagar: el colegio revisará '
                 f'la operación con Banorte y le avisará.')
    else:
        title = 'Recarga de cafetería no completada'
        message = (
            f'No fue posible procesar la recarga de {format_amount(paid)} para '
            f'{student.user.full_name}. No se realizó ningún cargo a su tarjeta. '
            f'Puede intentarlo nuevamente desde el portal.'
        )
        tone, cta_label = 'danger', 'Intentar de nuevo'
        details += [('Monto', format_amount(paid)), ('Cargo', 'No se realizó ningún cargo')]
        # «Valentina H.» already ends the sentence: no «Valentina H..».
        intro = (f'No fue posible procesar la recarga de {format_amount(paid)} para '
                 f'{_end_sentence(short)} No se realizó ningún cargo a su tarjeta. Puede '
                 f'intentarlo nuevamente desde el portal.')

    notified = 0
    from apps.accounts.family import family_notify_recipients
    for parent in family_notify_recipients(student):
        notify(parent, Notification.NotifType.PAYMENT, title, message, fanout=False,
               details=details, highlight=highlight, tone=tone, cta_label=cta_label,
               url=family_cafeteria_path(student) if cta_label else None, intro=intro)
        notified += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, Notification.NotifType.PAYMENT, title, message)
    return notified


def notify_topup_not_charged(payment) -> int:
    """Close the loop of «Pago de recarga sin confirmar»: staff looked the
    operation up in MultiCobros and found no charge, so the family may pay
    again. Best-effort; call after the transaction committed. Returns the
    number of guardians notified. Several children: each child's guardians,
    with that child's part."""
    return sum(_notify_topup_not_charged_one(payment, topup) for topup in payment_topups(payment))


def _notify_topup_not_charged_one(payment, topup) -> int:
    """``notify_topup_not_charged`` for one child's top-up of ``payment``."""
    from apps.accounts.family import family_notify_recipients
    from apps.portal.emailing import person_initial
    from apps.portal.models import Notification
    from apps.portal.services import notify

    student = topup.student
    name = student.user.full_name
    short = person_initial(student.user)
    amount = format_amount(topup_amount(payment, topup))
    message = (f'Revisamos con Banorte el pago de {amount} para la cafetería de {name} '
               f'(folio {payment.id}): no se realizó ningún cargo a su tarjeta. Puede volver '
               f'a intentarlo desde el portal.')
    notified = 0
    for parent in family_notify_recipients(student):
        notify(parent, Notification.NotifType.PAYMENT, 'Pago de recarga no realizado', message,
               fanout=False, tone='neutral', cta_label='Intentar de nuevo',
               url=family_cafeteria_path(student),
               details=[('Alumno', short), ('Monto', amount),
                        ('Cargo', 'No se realizó ningún cargo'), ('Folio', str(payment.id))],
               intro=(f'Revisamos con Banorte su pago para la cafetería de '
                      f'{student.user.first_name or name}: no se realizó ningún cargo.'))
        notified += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, Notification.NotifType.PAYMENT, 'Pago de recarga no realizado', message)
    return notified


def add_points_to_customer(loyverse_customer_id: str, points, note: str = '',
                           reference: str = '') -> dict:
    """Credit a student's cafeteria balance after a successful top-up.

    The **local** ``CafeteriaBalance`` is the source of truth. This:

    - locks the balance row with ``select_for_update`` (fixes the R2 read-modify-write
      race with concurrent purchase syncs),
    - is **idempotent** when ``reference`` is supplied: a ``topup`` transaction
      already recorded under that reference makes the call a no-op (guards against
      a retried webhook / cron double-apply),
    - records a ``topup`` ``CafeteriaTransaction`` (only when ``reference`` is given).

    Loyverse is not written here; staff load the credit into the POS (only
    ``loyverse_push`` writes points, for paid card top-ups).

    Returns ``{'applied': bool, 'balance': Decimal, 'reason'?: str}``.
    """
    from apps.accounts.models import StudentProfile
    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

    amount = Decimal(str(points))

    with transaction.atomic():
        try:
            student = StudentProfile.objects.get(loyverse_id=loyverse_customer_id)
        except StudentProfile.DoesNotExist as e:
            raise LoyverseError(
                f'No StudentProfile linked to Loyverse id {loyverse_customer_id!r}'
            ) from e

        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student)

        if reference and CafeteriaTransaction.objects.filter(
            loyverse_receipt_id=reference
        ).exists():
            logger.info(f'Top-up {reference!r} already applied for {student} — no-op.')
            return {'applied': False, 'balance': cb.balance, 'reason': 'duplicate'}

        cb.balance = (cb.balance or Decimal('0')) + amount
        cb.last_synced = timezone.now()
        cb.save(update_fields=['balance', 'last_synced'])

        if reference:
            CafeteriaTransaction.objects.create(
                student=student,
                transaction_type=CafeteriaTransaction.TxType.TOPUP,
                amount=amount,
                description=note,
                loyverse_receipt_id=reference,
                balance_after=cb.balance,
            )
        new_balance = cb.balance

    # No Loyverse write here. The old best-effort push (removed 2026-10-16)
    # sent the ABSOLUTE local balance, which double-counts any online top-up
    # still waiting for its POS load; Loyverse does accept such writes (live
    # test 2026-11-21), so that design was a real hazard. Writes live only in
    # ``loyverse_push`` (read, add, write back, re-read).
    logger.info(f'Credited {amount} to {loyverse_customer_id}. Local balance: {new_balance}')
    return {'applied': True, 'balance': new_balance}


# ── Admin console (Phase D) ──────────────────────────────────────────────────
#
# Manual adjustments, refunds and reconciliation. Every balance mutation here is
# atomic (``select_for_update``) and audited via ``BalanceAdjustment`` so who/when/
# why is always recoverable (spec §5 F5, R7). Per spec R1 the local ledger is the
# source of truth — we never write ``total_points`` to Loyverse.


def _notify_balance_change(student, title, message, *, details=None, highlight=None, tone=None,
                           intro=None):
    """Fan out an in-app + email notification to every guardian. Returns count.

    The email's details card always opens with the student; callers add the
    amount, the reason and the new balance as ``highlight``.
    """
    from apps.accounts.family import family_notify_recipients
    from apps.portal.emailing import person_initial
    from apps.portal.models import Notification
    from apps.portal.services import notify

    # D13: the email names the child «Carla R.».
    card = [('Alumno', person_initial(student.user)), *(details or [])]
    notified = 0
    for parent in family_notify_recipients(student):
        notify(parent, Notification.NotifType.CAFETERIA, title, message, fanout=False,
               details=card, highlight=highlight, tone=tone, intro=intro)
        notified += 1
    # Any other account of the child's family sees it in the bell (no extra email).
    from apps.portal.services import copy_to_family
    copy_to_family(student, Notification.NotifType.CAFETERIA, title, message)
    return notified


def _audit_wallet(context, balance, *, admin=None, **metadata):
    """Append an ``AuditLog`` row for a manual wallet mutation. Fail-open: the
    signal-based wallet auditing already records the balance diff, but not the
    admin's *reason* — this explicit row carries it. A logging failure must
    never break the money mutation it describes."""
    try:
        from apps.core.audit import record
        record('update', balance, metadata, actor=admin, context=context)
    except Exception:  # noqa: BLE001 — audit is best-effort by design
        logger.warning('AuditLog write failed for balance #%s (%s)',
                       balance.pk, context, exc_info=True)


class AdjustmentAlreadyApplied(ValueError):
    """``adjust_balance`` was given a reference that is already in the ledger
    (a retried bulk top-up, a re-uploaded ajuste masivo). Nothing was applied."""


# The wallet columns are DecimalField(max_digits=10, decimal_places=2): a
# balance above this cannot be stored (the database raised and the request
# answered 500). Manual adjustments and refunds refuse it with a clean error.
MAX_WALLET_BALANCE = Decimal('99999999.99')


def _check_wallet_ceiling(new_balance, current, action='El ajuste'):
    if new_balance > MAX_WALLET_BALANCE:
        raise ValueError(
            f'{action} dejaría el saldo en {format_amount(new_balance)}; el saldo máximo es '
            f'{format_amount(MAX_WALLET_BALANCE)} (saldo actual {format_amount(current)}).'
        )


class PosDebitBlocked(ValueError):
    """A local debit the POS mirror would credit straight back (see
    ``check_pos_debit``). Nothing was applied."""


POS_LOAD_PENDING = 'tiene una recarga en línea pendiente de cargar en el POS'
POS_UNLOAD_PENDING = 'tiene una devolución pendiente de quitar del POS'
POS_PUSH_CHECK = 'tiene una recarga automática por revisar en Loyverse'


def pending_pos_loads():
    """Online top-ups credited locally that staff still have to load into the POS.

    A refunded one is excluded: the pos-loaded action refuses it, so it would
    otherwise sit in this set forever and keep its student out of the POS
    mirror for good. Same rule as the POS load queue (``TopUpFilter.needs_pos``);
    used by the mirror, the debit guard and reconciliation.
    """
    from apps.cafeteria.models import TopUpRequest
    from apps.payments.models import Payment

    return (TopUpRequest.objects.filter(
                method=TopUpRequest.Method.ONLINE,
                status=TopUpRequest.Status.COMPLETED,
                pos_loaded_at__isnull=True)
            .exclude(topup_payment_q(status=Payment.Status.REFUNDED)))


def pending_pos_unloads():
    """Refunded top-ups whose credit Loyverse still holds: staff must remove it
    from the POS, then confirm in the unload queue (pos-unloaded)."""
    from apps.cafeteria.models import TopUpRequest

    return TopUpRequest.objects.filter(pos_unload_needed_at__isnull=False,
                                       pos_unloaded_at__isnull=True)


def pos_queue_reasons(student_ids=None, *, include_paid: bool = True) -> dict:
    """``{student_id: reason}`` for students the POS mirror (and Corregir) must
    leave alone until staff work the POS load/unload queues. In those wallets
    Loyverse and the ledger differ on purpose, by money that is in transit.

    A PAID online top-up (scheduled mode) counts too: once staff type it into
    the POS, Loyverse is above the wallet by exactly that amount until it is
    applied, and Corregir must not credit it a second time as a
    "reconciliación". The POS mirror passes ``include_paid=False`` because it
    is the one place that settles those gaps (``_match_paid_topups``).
    """
    from django.db.models import Q

    from apps.cafeteria.models import TopUpRequest

    loads = pending_pos_loads()
    paid = paid_topups_pending() if include_paid else None
    # One query for two kinds of rows (same count as before the push existed,
    # test_query_budgets): refunds still to remove from the POS
    # (``pending_pos_unloads``) and top-ups the app wrote into Loyverse while
    # a sale of the same student landed (``loyverse_push`` CHECK: Loyverse may
    # be above the wallet by that sale, which is not a cash recarga).
    held = TopUpRequest.objects.filter(
        Q(pos_unload_needed_at__isnull=False, pos_unloaded_at__isnull=True)
        | Q(loyverse_push_state=TopUpRequest.PushState.CHECK))
    if student_ids is not None:
        loads = loads.filter(student_id__in=student_ids)
        held = held.filter(student_id__in=student_ids)
        if paid is not None:
            paid = paid.filter(student_id__in=student_ids)
    reasons, checks = {}, []
    for sid, unload_at, unloaded_at in held.values_list(
            'student_id', 'pos_unload_needed_at', 'pos_unloaded_at'):
        if unload_at is not None and unloaded_at is None:
            reasons[sid] = POS_UNLOAD_PENDING
        else:
            checks.append(sid)
    for sid in checks:
        reasons.setdefault(sid, POS_PUSH_CHECK)
    for sid in loads.values_list('student_id', flat=True):
        reasons.setdefault(sid, POS_LOAD_PENDING)
    if paid is not None:
        for sid in paid.values_list('student_id', flat=True):
            reasons.setdefault(sid, POS_APPLY_PENDING)
    return reasons


def _pos_queue_net(student) -> Decimal:
    """What Loyverse will gain (+) or lose (-) for ``student`` once staff work
    the POS queues: pending loads minus pending unloads."""
    from django.db.models import Sum

    loads = pending_pos_loads().filter(student=student).aggregate(s=Sum('amount'))['s']
    unloads = pending_pos_unloads().filter(student=student).aggregate(s=Sum('amount'))['s']
    return Decimal(str(loads or 0)) - Decimal(str(unloads or 0))


def loyverse_points_for_guard(student):
    """Best known Loyverse points for ``student``, for ``check_pos_debit``.

    A live read first; if Loyverse is unreachable, the profile snapshot that
    every mirror pass refreshes. ``None`` when the student is not linked or the
    customer is gone from Loyverse (the mirror then has nothing to credit), or
    when nothing at all is known.

    The live read is one attempt on ``_GUARD_TIMEOUT`` (at most 14 s, usually
    under one): a slow Loyverse falls back to the snapshot instead of holding
    the caller (a bulk «Aplicar» reads once per row) for the retrying
    session's ~83 s. What the callers do with the points is unchanged.
    """
    from apps.cafeteria.models import LoyverseProfile

    if not student.loyverse_id:
        return None
    try:
        with _guard_read_budget():
            return get_balance_from_customer(get_customer_by_id(student.loyverse_id))
    except LoyverseError as exc:
        profile = (LoyverseProfile.objects.filter(loyverse_id=student.loyverse_id)
                   .only('total_points', 'missing_since').first())
        if profile is None or profile.missing_since is not None:
            return None
        logger.warning('Loyverse read failed for %s (%s); using the last snapshot.',
                       student, exc)
        return Decimal(str(profile.total_points))


def check_pos_debit(student, new_balance, points) -> None:
    """Refuse a local debit that ``mirror_pos_topups`` would credit straight back.

    Nothing writes a local debit back to Loyverse, so the POS keeps the
    money a local-only debit takes away, and the 5-minute mirror reads any
    positive "Loyverse minus local" gap as a cash recarga: the debit would be
    undone and the family told about a recarga that never happened. The rule:
    after the debit, the ledger must stay at or above what Loyverse will hold
    once the POS queues are worked (``points`` plus pending loads minus pending
    unloads). When it would not, staff remove the money in Loyverse first; the
    debit then goes through. ``points=None`` (not linked, customer gone,
    nothing known) skips the check.
    """
    if points is None:
        return
    points = Decimal(str(points))
    expected = points + _pos_queue_net(student)
    if expected > new_balance:
        gap = expected - new_balance
        raise PosDebitBlocked(
            f'Loyverse tiene {format_amount(points)} para este alumno y el saldo local quedaría en '
            f'{format_amount(new_balance)}: la siguiente sincronización volvería a abonar {format_amount(gap)} '
            f'como recarga del POS. Quite primero {format_amount(gap)} del saldo del cliente en '
            f'Loyverse y vuelva a intentarlo.'
        )


def adjust_balance(student, amount, reason: str, admin=None, *,
                   notify=True, reference: str = '', pos_points=None):
    """Apply an audited manual credit/debit to a student's cafeteria balance.

    ``amount`` is a signed ``Decimal`` (positive = credit, negative = debit). This
    atomically updates the local ledger, records an ``ADJUSTMENT``
    ``CafeteriaTransaction`` (with running ``balance_after``) and a
    ``BalanceAdjustment`` audit row, then notifies the guardians once the
    surrounding transaction commits (an import that rolls back must not have
    emailed anyone).

    ``reference`` (an ``adjust-tx-...`` key) makes the call idempotent: if the
    ledger already holds it, ``AdjustmentAlreadyApplied`` is raised and nothing
    moves. Without one a fresh ``adjust-tx-<uuid>`` is used.

    A debit on a Loyverse-linked student passes ``check_pos_debit`` first.
    ``pos_points`` lets a caller that already read Loyverse (reconcile, the
    import's single store-wide fetch) supply the points; otherwise they are read
    here, before the row lock. Loyverse itself is never written.

    Returns the created ``BalanceAdjustment``. Raises ``ValueError`` on a zero
    amount, a debit below zero, a duplicate reference or a blocked POS debit.
    """
    from apps.cafeteria.models import BalanceAdjustment, CafeteriaBalance, CafeteriaTransaction

    amount = Decimal(str(amount)).quantize(Decimal('0.01'))
    if amount == 0:
        raise ValueError('El monto del ajuste no puede ser cero.')
    if amount < 0 and pos_points is None:
        # Network read OUTSIDE the row lock; the comparison happens under it.
        pos_points = loyverse_points_for_guard(student)

    with transaction.atomic():
        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student)
        if reference and CafeteriaTransaction.objects.filter(
                loyverse_receipt_id=reference).exists():
            raise AdjustmentAlreadyApplied(f'Este ajuste ya se aplicó ({reference}).')
        current = cb.balance or Decimal('0')
        new_balance = current + amount
        if new_balance < 0:
            raise ValueError(
                f'El ajuste dejaría el saldo en {format_amount(new_balance)}; no se permite un '
                f'saldo negativo (saldo actual {format_amount(current)}).'
            )
        _check_wallet_ceiling(new_balance, current)
        if amount < 0:
            check_pos_debit(student, new_balance, pos_points)

        cb.balance = new_balance
        cb.last_synced = timezone.now()
        # A credit that lifts the balance above the threshold clears the alert dedup
        # so a future dip re-alerts (mirrors low_balance_alerts recovery behaviour).
        fields = ['balance', 'last_synced']
        if not cb.is_low_balance and cb.last_low_balance_alert_at is not None:
            cb.last_low_balance_alert_at = None
            fields.append('last_low_balance_alert_at')
        cb.save(update_fields=fields)

        # loyverse_receipt_id is unique=True; inserting '' and stamping the
        # reference afterwards let two concurrent adjustments (any students,
        # two gunicorn workers) collide on the blank value on Postgres. The
        # synthetic reference is generated BEFORE the insert (Data Ops Phase 1),
        # keeping the adjust-tx-* convention the ledger repair tools recognise.
        tx = CafeteriaTransaction.objects.create(
            student=student,
            transaction_type=CafeteriaTransaction.TxType.ADJUSTMENT,
            amount=amount.copy_abs(),
            description=(f'Ajuste manual: {reason}' if reason else 'Ajuste manual'),
            loyverse_receipt_id=reference or f'adjust-tx-{uuid4().hex}',
            balance_after=cb.balance,
        )
        adj = BalanceAdjustment.objects.create(
            student=student,
            admin=admin,
            kind=BalanceAdjustment.Kind.ADJUSTMENT,
            amount=amount,
            reason=reason,
            balance_after=cb.balance,
            transaction=tx,
        )

        if notify:
            # «Se acreditaron $10.00 al saldo», «Se descontaron $12.50 del saldo».
            verb = 'acreditaron' if amount > 0 else 'descontaron'
            to = 'al' if amount > 0 else 'del'
            title = 'Ajuste de saldo en cafetería'
            message = (f'Se {verb} {format_amount(amount.copy_abs())} {to} saldo de cafetería de '
                       f'{student.user.full_name}. Motivo: {reason}. '
                       f'Saldo actual: {format_amount(cb.balance)}.')
            card = [('Ajuste', f'{"+" if amount > 0 else "-"}{format_amount(amount.copy_abs())}'), ('Motivo', reason)]
            figure = ('Saldo actual', f'{format_amount(cb.balance)}')
            # After COMMIT (immediately when no transaction is open). robust:
            # a mail failure is logged and can never undo or 500 the money.
            transaction.on_commit(
                lambda: _notify_balance_change(
                    student, title, message, details=card, highlight=figure,
                    intro=(f'Se {verb} {format_amount(amount.copy_abs())} {to} saldo de cafetería de '
                           f'{student.user.first_name or student.user.full_name}.')),
                robust=True)

    _audit_wallet(
        'cafeteria.adjust', cb, admin=admin,
        reason=reason, amount=str(amount), balance_after=str(cb.balance),
        student=student.student_id,
    )
    logger.info(f'Balance adjustment ${amount} for {student} by {admin} — reason: {reason!r}')
    return adj


class ReconcileConflict(ValueError):
    """The wallet moved between the moment the admin (or the server) read it and
    the moment Corregir took the row lock. Nothing was applied."""


# Corregir never debits a wallet that received a local-only credit (caja
# escolar, ajuste/recarga masiva, devolución de compra) this recently: those
# reach the POS only when staff load them by hand, so "local above Loyverse"
# is then usually money in transit, not an error.
RECONCILE_LOCAL_CREDIT_DAYS = 30


def _recent_local_credit(student, since) -> Decimal:
    """Sum of local-only credits (never pushed to Loyverse) since ``since``."""
    from django.db.models import Sum

    from apps.cafeteria.models import BalanceAdjustment, CafeteriaTransaction

    adjustments = (BalanceAdjustment.objects
                   .filter(student=student, amount__gt=0, created_at__gte=since)
                   .exclude(reason__startswith=RECONCILE_REASON_PREFIX)
                   .aggregate(s=Sum('amount'))['s'])
    office = (CafeteriaTransaction.objects
              .filter(student=student, transaction_type=CafeteriaTransaction.TxType.TOPUP,
                      loyverse_receipt_id__startswith='topup-request-', recorded_at__gte=since)
              .aggregate(s=Sum('amount'))['s'])
    return Decimal(str(adjustments or 0)) + Decimal(str(office or 0))


RECONCILE_REASON_PREFIX = 'Reconciliación con Loyverse'


def reconcile_to_loyverse(student, remote, *, expected_balance=None, admin=None):
    """Corregir: set ``student``'s wallet to Loyverse's ``remote`` points.

    Everything is decided under the balance row lock, from a fresh read:

    - ``expected_balance`` is the balance the caller saw before reading
      Loyverse (the admin's screen, or the server's own pre-read). If the
      wallet moved since (a purchase landed, a double click already fixed it),
      ``ReconcileConflict`` is raised instead of applying a stale delta.
    - Students with money in transit in the POS queues are refused
      (``pos_queue_reasons``): their drift is intended.
    - A debit (local above Loyverse) is refused when the wallet received a
      local-only credit in the last ``RECONCILE_LOCAL_CREDIT_DAYS`` days; that
      credit may simply not be in the POS yet. A manual adjustment remains
      available for the case where it truly must go.

    Returns the ``BalanceAdjustment``, or ``None`` when already in sync.
    """
    from apps.cafeteria.models import CafeteriaBalance

    remote = Decimal(str(remote))
    if remote < 0:
        raise ValueError(f'Loyverse reporta un saldo negativo ({format_amount(remote)}); revise en el POS.')
    with transaction.atomic():
        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student)
        local = cb.balance or Decimal('0')
        if expected_balance is not None and local != Decimal(str(expected_balance)):
            raise ReconcileConflict(
                f'El saldo cambió mientras se revisaba (ahora {format_amount(local)}); actualice la '
                f'lista y vuelva a intentarlo.')
        reason = pos_queue_reasons([student.id]).get(student.id)
        if reason:
            raise ValueError(f'No se corrige: el alumno {reason}. Atienda primero la cola del POS.')
        delta = remote - local
        if delta == 0:
            return None
        if delta < 0:
            since = timezone.now() - timedelta(days=RECONCILE_LOCAL_CREDIT_DAYS)
            credit = _recent_local_credit(student, since)
            if credit > 0:
                raise ValueError(
                    f'No se corrige: el saldo local está {format_amount(-delta)} arriba de Loyverse y en '
                    f'los últimos {RECONCILE_LOCAL_CREDIT_DAYS} días recibió abonos locales por '
                    f'{format_amount(credit)} (recarga en caja, ajuste o devolución) que quizá aún no se '
                    f'cargan en el POS. Revise el detalle del alumno; si el descuento es '
                    f'correcto, use un ajuste manual.')
        # notify=False: the documented reconcile mode (the ledger is being SET
        # TO Loyverse; a correction is not news for families). Nested atomic:
        # the row lock taken above is kept.
        return adjust_balance(
            student, delta,
            reason=f'{RECONCILE_REASON_PREFIX} (local {format_amount(local)} → {format_amount(remote)})',
            admin=admin, notify=False, pos_points=remote)


def reset_wallet_seed(student, *, old_loyverse_id: str, actor=None, context: str = '') -> bool:
    """Forget the opening-balance seed after ``student.loyverse_id`` changed.

    The wallet was seeded from (and since then compared against) the OLD
    customer's points. Left as is, the next POS mirror pass would read the new
    customer's points minus this wallet as a cash recarga. Clearing
    ``last_synced``/``seeded_at`` makes the mirror treat the wallet as
    ``unseeded`` (it never credits those) until ``sync_balances`` re-seeds it
    from the new customer, the same path every newly linked student takes. The
    ledger history stays; the reset is audited with the balance it had.
    Returns True when a seeded wallet was reset.
    """
    from apps.cafeteria.models import CafeteriaBalance

    with transaction.atomic():
        cb = CafeteriaBalance.objects.select_for_update().filter(student=student).first()
        if cb is None or (cb.last_synced is None and cb.seeded_at is None):
            return False
        before = {'balance_before': str(cb.balance), 'last_synced_before': str(cb.last_synced),
                  'seeded_at_before': str(cb.seeded_at)}
        cb.last_synced = cb.seeded_at = None
        cb.save(update_fields=['last_synced', 'seeded_at'])
    _audit_wallet(
        context or 'cafeteria.reseed', cb, admin=actor,
        reason='Cambio de cliente Loyverse: el saldo se volverá a sembrar desde el nuevo cliente',
        old_loyverse_id=old_loyverse_id or '', new_loyverse_id=student.loyverse_id or '',
        student=student.student_id, **before,
    )
    logger.info('Wallet seed reset for %s (Loyverse %r -> %r)',
                student, old_loyverse_id, student.loyverse_id)
    return True


def _net_effect(tx) -> Decimal:
    """The signed effect the given transaction had on the local balance.

    Credits (top-ups, refunds/devoluciones) are positive; purchases are negative.
    Adjustments carry their own sign, recoverable from the audit row.
    """
    from apps.cafeteria.models import BalanceAdjustment, CafeteriaTransaction

    amount = Decimal(str(tx.amount))
    t = tx.transaction_type
    if t == CafeteriaTransaction.TxType.PURCHASE:
        return -amount
    if t in (CafeteriaTransaction.TxType.TOPUP, CafeteriaTransaction.TxType.REFUND):
        return amount
    # ADJUSTMENT: amount is stored absolute; recover the sign from its audit row.
    adj = BalanceAdjustment.objects.filter(transaction=tx).first()
    return Decimal(str(adj.amount)) if adj else amount


def with_signed_amounts(qs):
    """Annotate ``adjustment_amount``: the signed amount of a movement's audit row.

    Ledger amounts are stored absolute. A purchase debits and a top-up credits,
    but a refund or an adjustment can go either way (reversing a top-up debits,
    an adjustment is a credit or a debit); its ``BalanceAdjustment`` keeps the
    sign. One subquery, so a list or a statement reads it without N+1.
    """
    from django.db.models import OuterRef, Subquery

    from apps.cafeteria.models import BalanceAdjustment

    return qs.annotate(adjustment_amount=Subquery(
        BalanceAdjustment.objects.filter(transaction=OuterRef('pk')).order_by('pk').values('amount')[:1]))


def signed_amount(tx) -> Decimal:
    """The movement's effect on the balance (needs ``with_signed_amounts``).

    Purchases debit, top-ups credit; refunds and adjustments take the sign of
    their audit row. A POS refund receipt (no audit row) gives a purchase back.
    """
    from apps.cafeteria.models import CafeteriaTransaction

    amount = Decimal(str(tx.amount))
    if tx.transaction_type == CafeteriaTransaction.TxType.PURCHASE:
        return -amount
    if tx.transaction_type in (CafeteriaTransaction.TxType.REFUND, CafeteriaTransaction.TxType.ADJUSTMENT):
        audited = getattr(tx, 'adjustment_amount', None)
        if audited is not None:
            return Decimal(str(audited))
    return amount


# A POS refund receipt this long after the sale is not taken as its reversal
# by the legacy (pre ``refund_of``) same-amount match below.
POS_REFUND_MATCH_DAYS = 30


def _pos_refund_of(tx):
    """The POS REFUND receipt that already gave ``tx`` (a purchase) back, if any.

    Exact when the receipt carried Loyverse's ``refund_for`` (stored as
    ``refund_of``). Rows recorded before that field existed fall back to a
    same-student, same-amount POS refund dated after the sale (within
    ``POS_REFUND_MATCH_DAYS``) that names no other sale.
    """
    from apps.cafeteria.models import CafeteriaTransaction

    pos_refunds = (CafeteriaTransaction.objects
                   .filter(transaction_type=CafeteriaTransaction.TxType.REFUND,
                           student_id=tx.student_id)
                   .exclude(loyverse_receipt_id__startswith='refund-tx-'))
    if tx.loyverse_receipt_id:
        exact = pos_refunds.filter(refund_of=tx.loyverse_receipt_id).first()
        if exact is not None:
            return exact
    return (pos_refunds.filter(refund_of='', amount=tx.amount, date__gte=tx.date,
                               date__lte=tx.date + timedelta(days=POS_REFUND_MATCH_DAYS))
            .order_by('date').first())


def refund_transaction(tx, reason: str = '', admin=None, *, flag_pos_unload: bool = True,
                       pos_guard: bool = True):
    """Reverse a cafeteria transaction: undo its balance effect + refund any payment.

    Creates a ``REFUND`` ledger transaction that negates the original's effect on
    the balance (a top-up reversal debits; a purchase refund credits), marks the
    linked ``Payment`` refunded when one exists, writes a ``BalanceAdjustment``
    audit row, and notifies the guardians. Idempotent: a second call is a no-op
    (guarded by a unique ``refund-tx-<id>`` reference).

    Refused for a history-only row (``applied=False``: it never moved the
    balance, so "giving it back" would mint money) and for a purchase the
    cashier already returned on the POS (that REFUND receipt credited it).

    When reversing a POS-loaded online top-up, queues staff Loyverse unload unless
    ``flag_pos_unload`` is False (webhook path flags earlier so spent-balance
    failures still queue unload). Any other debit must pass ``check_pos_debit``
    (``pos_guard``), or the POS mirror would credit it straight back; the
    provider-refund webhook turns the guard off, because that money has left
    the school's account whatever Loyverse says.

    Returns the created ``BalanceAdjustment``. Raises ``ValueError`` if the
    transaction can't be refunded (already refunded, is itself a reversal, the
    debit would overdraw the balance, or it is blocked as described above).
    """
    from apps.cafeteria.models import (
        BalanceAdjustment,
        CafeteriaBalance,
        CafeteriaTransaction,
        TopUpRequest,
    )
    from apps.payments.models import Payment

    if tx.transaction_type in (CafeteriaTransaction.TxType.REFUND,
                               CafeteriaTransaction.TxType.ADJUSTMENT):
        raise ValueError('Solo se pueden revertir compras o recargas.')
    if not tx.applied:
        raise ValueError(
            'Este movimiento es solo historial: es anterior al saldo inicial copiado de '
            'Loyverse y nunca se descontó del saldo, así que no hay nada que devolver.')
    if tx.transaction_type == CafeteriaTransaction.TxType.PURCHASE:
        pos_refund = _pos_refund_of(tx)
        if pos_refund is not None:
            raise ValueError(
                f'Esta compra ya se devolvió en el POS de Loyverse (recibo '
                f'{pos_refund.loyverse_receipt_id}, {timezone.localtime(pos_refund.date):%d/%m/%Y}); '
                f'devolverla otra vez abonaría dos veces. Si se trata de otra venta, '
                f'use un ajuste manual.')

    student = tx.student
    reference = f'refund-tx-{tx.id}'
    effect = _net_effect(tx)      # original effect on balance
    reversal = -effect            # what the refund applies
    # Network read OUTSIDE the row lock; compared under it, after the unload
    # flag below is set (a flagged unload is exactly what makes it safe).
    points = (loyverse_points_for_guard(student)
              if pos_guard and reversal < 0 else None)

    with transaction.atomic():
        cb, _ = CafeteriaBalance.objects.select_for_update().get_or_create(student=student)

        if CafeteriaTransaction.objects.filter(loyverse_receipt_id=reference).exists():
            raise ValueError('Esta transacción ya fue reembolsada.')

        current = cb.balance or Decimal('0')
        new_balance = current + reversal
        if new_balance < 0:
            raise ValueError(
                f'La devolución dejaría el saldo en {format_amount(new_balance)}; el alumno ya '
                f'gastó ese saldo. Saldo actual {format_amount(current)}.'
            )
        _check_wallet_ceiling(new_balance, current, 'La devolución')

        cb.balance = new_balance
        cb.last_synced = timezone.now()
        cb.save(update_fields=['balance', 'last_synced'])

        refund_tx = CafeteriaTransaction.objects.create(
            student=student,
            transaction_type=CafeteriaTransaction.TxType.REFUND,
            amount=reversal.copy_abs(),
            description=(f'Devolución de {tx.get_transaction_type_display().lower()} '
                        f'#{tx.id}' + (f': {reason}' if reason else '')),
            loyverse_receipt_id=reference,
            balance_after=cb.balance,
        )
        adj = BalanceAdjustment.objects.create(
            student=student,
            admin=admin,
            kind=BalanceAdjustment.Kind.REFUND,
            amount=reversal,
            reason=reason or f'Devolución de transacción #{tx.id}',
            balance_after=cb.balance,
            transaction=refund_tx,
            source_transaction=tx,
        )

        # Mark any linked Payment refunded. Online top-ups tag their ledger row
        # ``topup-payment-<payment_id>``; fall back to the TopUpRequest linkage.
        # A payment for several children is one charge: it becomes REFUNDED
        # only once no child's part is still paid or credited.
        payment = _payment_for_transaction(tx)
        if (payment is not None and payment.status != Payment.Status.REFUNDED
                and _group_payment_returned(payment, tx)):
            payment.status = Payment.Status.REFUNDED
            payment.save(update_fields=['status', 'updated_at'])

        topup = _topup_for_transaction(tx, payment) if payment is not None else None
        if flag_pos_unload and payment is not None:
            flag_pos_unload_if_needed(topup)
        # One child of several (D3): only this child's part goes back and the
        # shared payment may stay SUCCESS for a sibling. Record the child as
        # returned, so Ingresos, the POS load queue and «Devolver» of the rest
        # of the charge see it (a single-child top-up keeps COMPLETED; its
        # payment becomes REFUNDED, as always).
        if (topup is not None and topup.group_payment_id == payment.pk
                and topup.status == TopUpRequest.Status.COMPLETED):
            topup.status = TopUpRequest.Status.REFUNDED
            topup.notes = '\n'.join(filter(None, [
                topup.notes, f'Aplicada y devuelta desde los movimientos del alumno (#{tx.id})'
                + (f': {reason}' if reason else '')]))
            topup.save(update_fields=['status', 'notes'])

        if reversal < 0:
            # Raises (and rolls all of the above back) when Loyverse would
            # still hold money this debit takes from the ledger.
            check_pos_debit(student, new_balance, points)

    _audit_wallet(
        'cafeteria.refund', cb, admin=admin,
        reason=reason or f'Devolución de transacción #{tx.id}',
        amount=str(reversal), balance_after=str(cb.balance),
        source_transaction=tx.id, student=student.student_id,
    )
    _notify_balance_change(
        student,
        'Devolución en cafetería',
        (f'Se procesó una devolución de {format_amount(reversal.copy_abs())} en el saldo de '
         f'cafetería de {student.user.full_name}.'
         + (f' Motivo: {reason}.' if reason else '')
         + f' Saldo actual: {format_amount(cb.balance)}.'),
        details=[('Devolución', f'{format_amount(reversal.copy_abs())}')] + ([('Motivo', reason)] if reason else []),
        highlight=('Saldo actual', f'{format_amount(cb.balance)}'), tone='success',
        intro=(f'Se procesó una devolución de {format_amount(reversal.copy_abs())} en el saldo de cafetería de '
               f'{student.user.first_name or student.user.full_name}.'),
    )
    logger.info(f'Refund of tx #{tx.id} for {student} by {admin} — reversal ${reversal}')
    return adj


def _payment_for_transaction(tx):
    """Best-effort locate the ``Payment`` behind a top-up ledger transaction
    (``topup-payment-<payment>`` or, one child of several, ``…-<topup>``)."""
    from apps.payments.models import Payment

    m = TOPUP_REFERENCE_RE.match(tx.loyverse_receipt_id or '')
    if m:
        return Payment.objects.filter(pk=int(m.group(1))).first()
    return None


def _topup_for_transaction(tx, payment):
    """The top-up a ``topup-payment-…`` ledger row credited: the child named in
    the reference (several children), else the payment's ``related_topup``."""
    from apps.cafeteria.models import TopUpRequest

    m = TOPUP_REFERENCE_RE.match(tx.loyverse_receipt_id or '')
    if m and m.group(2):
        return TopUpRequest.objects.filter(pk=int(m.group(2)), group_payment_id=payment.pk).first()
    return getattr(payment, 'related_topup', None)


def _group_payment_returned(payment, refunded_tx) -> bool:
    """May ``payment`` be marked REFUNDED now that ``refunded_tx`` is reversed?
    Always for a single-child payment (as before). For several children, only
    when no other child's part is still PAID or credited and not reversed: one
    child's refund must not drop a sibling's paid top-up out of «Por aplicar»."""
    from apps.cafeteria.models import CafeteriaTransaction, TopUpRequest

    if not is_group_payment(payment):
        return True
    for topup in payment_topups(payment):
        if topup.status == TopUpRequest.Status.PAID:
            return False
        row = CafeteriaTransaction.objects.filter(
            loyverse_receipt_id=_topup_reference(payment, topup)).first()
        if row is None or row.pk == refunded_tx.pk:
            continue
        if not CafeteriaTransaction.objects.filter(loyverse_receipt_id=f'refund-tx-{row.pk}').exists():
            return False
    return True


# The POS mirror must not trust a points delta while the ledger is still moving.
# Loyverse's ``customers.update`` fires with a PRE-SALE points snapshot a few
# seconds after the receipt event has already debited the wallet, so for a
# moment Loyverse reads higher than local by exactly the purchase. The
# 2026-09-23 audit found 31 such phantom recargas ($679) across 29 students,
# every one stamped within seconds of a same-amount purchase. A real cash
# recarga that lands inside the window is simply credited on the next tick.
POS_MIRROR_SETTLE_SECONDS = 180
# Loyverse can deliver that stale snapshot later than the settle window when
# it is slow, so a delta that exactly echoes a purchase recorded recently is
# held back for longer. A genuine recarga of the same amount as a purchase in
# the same quarter hour is rare and only waits, never lost.
POS_MIRROR_ECHO_MINUTES = 15


def _pos_delta_is_settled(student, delta, now, *, fresh=False) -> bool:
    """Is a remote-minus-local delta safe to credit as a cash recarga?

    The echo check always runs: a delta equal to one purchase, or to the sum
    of the purchases, recorded in the last ``POS_MIRROR_ECHO_MINUTES`` is the
    stale-snapshot signature, whatever the source. The settle window (no row
    at all in the last ``POS_MIRROR_SETTLE_SECONDS``) only applies to values
    that may be stale, i.e. a webhook payload; a value just read from the API
    (``fresh=True``, the cron's list or the webhook's re-read) reflects the
    sale already, so a genuine recarga typed seconds after a purchase lands
    at once instead of waiting a tick.
    """
    from django.db.models import Sum

    from apps.cafeteria.models import CafeteriaTransaction

    rows = CafeteriaTransaction.objects.filter(student=student)
    if not fresh and rows.filter(
            recorded_at__gte=now - timedelta(seconds=POS_MIRROR_SETTLE_SECONDS)).exists():
        return False
    recent = rows.filter(transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                         applied=True,
                         recorded_at__gte=now - timedelta(minutes=POS_MIRROR_ECHO_MINUTES))
    if recent.filter(amount=delta).exists():
        return False
    total = recent.aggregate(s=Sum('amount'))['s'] or Decimal('0')
    return total != delta


def _record_wallet_audit(customers, result, now) -> dict:
    """Flag stale links, count the unlinked, and persist the roster-wide picture.

    Runs only on a FULL customer list (never on a webhook's partial payload,
    which would flag every student it did not mention). The numbers land in
    ``OpsStatus['wallet_audit']`` so the console and the daily alert read what
    the last mirror pass actually saw, without another Loyverse round trip.
    """
    from django.db.models import Sum

    from apps.accounts.models import StudentProfile
    from apps.cafeteria.models import LoyverseProfile, UnmatchedReceipt
    from apps.core.models import OpsStatus

    remote_ids = {c.get('id') for c in customers if c.get('id')}
    linked = StudentProfile.objects.filter(is_active=True).exclude(loyverse_id='')
    stale = linked.exclude(loyverse_id__in=remote_ids)
    stale.filter(loyverse_missing_since__isnull=True).update(loyverse_missing_since=now)
    (linked.filter(loyverse_id__in=remote_ids, loyverse_missing_since__isnull=False)
           .update(loyverse_missing_since=None))

    linked_ids = set(linked.values_list('loyverse_id', flat=True))
    unlinked = [c for c in customers if c.get('id') not in linked_ids]
    pending = UnmatchedReceipt.objects.filter(resolved_at__isnull=True)

    # Every customer in the store gets (or refreshes) its profile row, staff
    # and test cards included, so the console can show the whole store. A
    # profile failure must never undo the credits this pass just wrote.
    from apps.cafeteria.loyverse_profile import refresh_all_profiles
    try:
        profiles = refresh_all_profiles(customers)
    except Exception:  # noqa: BLE001
        logger.exception('Loyverse profile refresh failed; audit continues')
        profiles = {}

    audit = {
        'profiles_total': profiles.get('total', 0),
        'profiles_staff': profiles.get('staff', 0),
        'profiles_test': profiles.get('test', 0),
        'profiles_other': profiles.get('other', 0),
        'profiles_missing': profiles.get('missing', 0),
        'at': now.isoformat(),
        'compared': (result['credited'] + result['in_sync'] + result['below']
                     + result['deferred'] + result['skipped_pending']
                     + result.get('applied_paid_students', 0) + result.get('held_paid', 0)
                     + result.get('held_unverified', 0)),
        'applied_paid': result.get('applied_paid', 0),
        'held_paid': result.get('held_paid', 0),
        # Loaded into the POS, waiting for «Verificar en MultiCobros».
        'held_unverified': result.get('held_unverified', 0),
        'in_sync': result['in_sync'],
        'credited': result['credited'],
        'drifting': result['below'],
        'drift_total': str(result['drift_total']),
        'deferred': result['deferred'],
        'unseeded': result['unseeded'],
        'stale_links': stale.count(),
        'unlinked_customers': len(unlinked),
        'unlinked_students': sum(1 for c in unlinked if _is_loyverse_student(c)),
        'unmatched_receipts': pending.count(),
        # Staff and test cards spend points too and never resolve to a pupil;
        # only the rest can be a student's lost purchase (the daily alarm).
        'unmatched_receipts_student': pending.exclude(customer_id__in=LoyverseProfile.objects.filter(
            kind__in=[LoyverseProfile.Kind.STAFF, LoyverseProfile.Kind.TEST],
        ).values('loyverse_id')).count(),
        'unmatched_points': str(pending.aggregate(s=Sum('points'))['s'] or Decimal('0')),
    }
    OpsStatus.set('wallet_audit', audit)
    return audit


def mirror_pos_topups(customers=None, *, notify=True, fresh=None) -> dict:
    """Credit recargas typed directly into the Loyverse POS into the local ledger.

    The 2026-09-16 roster reconcile showed 69 wallets BELOW Loyverse by round
    amounts ($100, $200, $500 ...), many negative. That is the one flow R1 has no
    channel for: a cash top-up loaded on the POS tablet raises ``total_points``
    in Loyverse, the purchase poll keeps debiting every sale, and the local
    wallet marches negative. Every other money path (online top-up, caja
    escolar, refund, adjustment) already writes the ledger itself.

    One-directional by design: only a POSITIVE remote-minus-local delta is
    credited, as a TOPUP the family can see. A negative delta is never touched
    here; it is either a purchase the next poll will record, or an online top-up
    the staff has not loaded into the POS yet (also excluded explicitly below,
    so a simultaneous cash load cannot be misread). After crediting, local ==
    remote, so re-runs are no-ops: idempotent without needing a receipt id.

    The flip side: a local DEBIT the POS never saw would look exactly like a
    cash recarga here. Students with a refunded top-up still queued for unload
    are skipped until staff confirm it, and every other local debit (refund,
    negative adjustment, ajuste masivo) must pass ``check_pos_debit`` first.

    A positive delta is credited only once the ledger has been still for
    ``POS_MIRROR_SETTLE_SECONDS`` and does not echo a purchase just recorded
    (see ``_pos_delta_is_settled``); otherwise it is ``deferred`` to the next
    pass. Every student compared gets ``last_synced`` stamped, so the roster's
    "last sync" column means what it says. When the caller did not supply the
    customer list (the cron, Sincronizar todos) the full roster is audited too:
    stale links flagged, unlinked customers counted, numbers persisted.

    ``customers`` lets the caller reuse an already-fetched store-wide list; the
    cron passes none and fetches once (2 pages), never per student.

    ``notify=False`` is for the deploy-day catch-up: the first run credits the
    accumulated backlog (one wallet was $4,823 behind), and "se registró una
    recarga de $4,823" is not a message to send a family about months of
    history. After that first run the deltas are single recargas and the cron
    notifies normally.
    """
    from apps.accounts.models import StudentProfile
    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction, TopUpRequest

    full_roster = customers is None
    if full_roster:
        customers = get_all_customers()
    # A list we fetched ourselves is fresh by construction; a caller-supplied
    # one (webhook payload) is presumed stale unless the caller re-read it.
    if fresh is None:
        fresh = full_roster
    points_by_id = {c.get('id'): get_balance_from_customer(c) for c in customers}

    # Money in transit between ledger and POS: an online top-up not loaded yet
    # (local above Loyverse on purpose) or a refunded top-up Loyverse still
    # holds (Loyverse above local on purpose: crediting that gap would undo the
    # refund). Both wait for staff to work the queue. Paid top-ups waiting to
    # be applied are NOT skipped: this pass is what applies them.
    pending_pos = set(pos_queue_reasons(include_paid=False))
    paid_by_student = _paid_topups_by_student()
    # Office / desk top-ups waiting for someone to type them into the POS
    # (cafeteria.hand_loads): a gap of exactly one of them IS that top-up, not
    # an anonymous cash recarga that «Aplicar» would then credit a second time.
    from apps.cafeteria import hand_loads
    hand_by_student = hand_loads.candidates_by_student()

    students = (StudentProfile.objects.filter(is_active=True)
                .exclude(loyverse_id='').select_related('user'))
    # One unlocked read of every wallet. Most students are in sync or below
    # Loyverse (a purchase the poll will record) and need no lock; only a
    # positive gap or a paid top-up opens a transaction, where it is re-read
    # under ``select_for_update``. A row lock and commit per student (four
    # round trips to the database, x387) outlived the 60 s worker timeout.
    wallets = {cb.student_id: cb for cb in CafeteriaBalance.objects.filter(
        student__in=students).only('student_id', 'balance', 'last_synced')}
    credited = skipped_pending = in_sync = below = unseeded = deferred = 0
    applied_paid = held_paid = held_unverified = applied_paid_students = 0
    found_hand = 0
    found_hand_total = Decimal('0')
    total = drift_total = applied_paid_total = Decimal('0')
    stamp: list[int] = []
    applied_notices: list = []
    held_notices: list = []             # (student, topup, payment) in Loyverse, unverified
    now = timezone.now()

    for student in students:
        remote = points_by_id.get(student.loyverse_id)
        if remote is None:
            continue
        if student.id in pending_pos:
            skipped_pending += 1
            stamp.append(student.id)
            continue
        paid = paid_by_student.get(student.id)
        hand = hand_by_student.get(student.id)
        seen = wallets.get(student.id)
        if seen is None or seen.last_synced is None:
            unseeded += 1              # sync_balances seeds these from Loyverse
            continue
        if not paid:
            # Nothing to credit without a positive gap: classify it unlocked.
            # A gap that turns positive meanwhile waits for the next pass.
            seen_delta = Decimal(str(remote)) - Decimal(str(seen.balance or 0))
            if seen_delta <= 0:
                if seen_delta == 0:
                    in_sync += 1
                else:
                    below += 1
                    drift_total += seen_delta
                stamp.append(student.id)
                continue
        with transaction.atomic():
            if paid:
                # Lock order everywhere: top-up rows, then the wallet
                # (apply_paid_topup, the bulk action and settlement agree).
                still = set(TopUpRequest.objects.select_for_update()
                            .filter(pk__in=[t.pk for t, _ in paid],
                                    status=TopUpRequest.Status.PAID)
                            .values_list('pk', flat=True))
                paid = [(t, p) for t, p in paid if t.pk in still]
            if hand:
                # Same lock order: top-up rows first, then the wallet.
                hand = list(TopUpRequest.objects.select_for_update()
                            .filter(pk__in=[t.pk for t in hand]).order_by('created_at', 'pk'))
            cb = (CafeteriaBalance.objects.select_for_update()
                  .filter(student=student).first())
            if cb is None or cb.last_synced is None:
                unseeded += 1          # sync_balances seeds these from Loyverse
                continue
            delta = Decimal(str(remote)) - Decimal(str(cb.balance or 0))
            if delta == 0:
                in_sync += 1
                stamp.append(student.id)
                continue
            if delta < 0:
                below += 1             # not ours to touch, see docstring
                drift_total += delta
                stamp.append(student.id)
                continue
            if not _pos_delta_is_settled(student, delta, now, fresh=fresh):
                deferred += 1
                stamp.append(student.id)
                continue
            if paid:
                # Staff typed paid online top-ups into the POS: apply exactly
                # those, linked to their payments. A gap that matches no
                # combination of them is held for staff (never credited as a
                # cash recarga: it may be one of them loaded with a typo), and
                # so is one only a real approval nobody has matched in
                # MultiCobros yet explains: it waits for «Verificar».
                applied = _apply_matched_paid_locked(student, cb, paid, delta, now)
                stamp.append(student.id)
                if applied is WAITS_VERIFICATION:
                    held_unverified += 1
                    # The money is in Loyverse already: tell the staff today
                    # (once per top-up, see notify_staff_held_unverified).
                    held_notices.extend(
                        (student, t, p) for t, p in (_match_paid_topups(paid, delta) or [])
                        if p.needs_bank_verification())
                    continue
                if applied is None:
                    found = (hand_loads.match_gap_locked(student, cb, hand, delta, now)
                             if hand else None)
                    if found is not None:
                        found_hand += 1
                        found_hand_total += delta
                        continue
                    held_paid += 1
                    continue
                applied_paid += len(applied)
                applied_paid_students += 1
                applied_paid_total += delta
                applied_notices.extend((topup, cb.balance) for topup in applied)
                continue
            if hand and hand_loads.match_gap_locked(student, cb, hand, delta, now) is not None:
                found_hand += 1
                found_hand_total += delta
                stamp.append(student.id)
                continue
            cb.balance = (cb.balance or Decimal('0')) + delta
            cb.last_synced = now
            fields = ['balance', 'last_synced']
            if not cb.is_low_balance and cb.last_low_balance_alert_at is not None:
                cb.last_low_balance_alert_at = None
                fields.append('last_low_balance_alert_at')
            cb.save(update_fields=fields)
            CafeteriaTransaction.objects.create(
                student=student,
                transaction_type=CafeteriaTransaction.TxType.TOPUP,
                amount=delta,
                description='Recarga en caja de cafetería (POS Loyverse)',
                loyverse_receipt_id=f'pos-topup-{student.id}-{int(now.timestamp())}',
                balance_after=cb.balance,
                date=now,
            )
        credited += 1
        total += delta
        if not notify:
            continue
        _notify_balance_change(
            student, 'Recarga registrada',
            f'Se registró una recarga de {format_amount(delta)} en la cafetería. '
            f'Saldo actual: {format_amount(cb.balance)}.',
            details=[('Recarga', f'{format_amount(delta)}')],
            highlight=('Saldo actual', f'{format_amount(cb.balance)}'), tone='success',
            intro=(f'Se registró una recarga de {format_amount(delta)} en la cafetería para '
                   f'{student.user.first_name or student.user.full_name}.'))

    if stamp:
        # Only wallets already seeded: ``last_synced`` is also the "seeded" flag
        # (``sync_student_balance``), and a never-seeded or reset wallet
        # (``reset_wallet_seed``) waiting in the POS queues must keep waiting for
        # its opening balance instead of being frozen at whatever it holds.
        (CafeteriaBalance.objects.filter(student_id__in=stamp, last_synced__isnull=False)
         .update(last_synced=now))

    if notify:
        for topup, balance in applied_notices:
            notify_topup_applied(topup, balance)
        if held_notices:
            try:
                notify_staff_held_unverified(held_notices, now)
            except Exception:  # noqa: BLE001 — a staff notice never undoes the pass
                logger.exception('Held-unverified staff notice failed')

    result = {'credited': credited, 'total': total, 'in_sync': in_sync, 'below': below,
              'deferred': deferred, 'drift_total': drift_total,
              'skipped_pending': skipped_pending, 'unseeded': unseeded,
              'applied_paid': applied_paid, 'applied_paid_total': applied_paid_total,
              'applied_paid_students': applied_paid_students,
              'held_paid': held_paid, 'held_unverified': held_unverified,
              'found_hand': found_hand, 'found_hand_total': found_hand_total}
    if full_roster:
        result['audit'] = _record_wallet_audit(customers, result, now)

    logger.info(
        f'mirror_pos_topups: {credited} credited (${total}), {in_sync} in sync, '
        f'{below} below Loyverse (${drift_total}, left to the purchase poll), '
        f'{deferred} deferred (ledger still settling), '
        f'{applied_paid} paid online top-up(s) applied (${applied_paid_total}), '
        f'{held_paid} held (gap matches no paid top-up), '
        f'{held_unverified} held until verified in MultiCobros, '
        f'{found_hand} hand-loaded office/desk top-up(s) found (${found_hand_total}), '
        f'{skipped_pending} pending POS load/unload, {unseeded} unseeded.')
    return result


# A family never has more than a handful of paid top-ups waiting; past this
# many only the oldest are considered for a match (2**12 sums at most).
PAID_MATCH_MAX = 12


def _paid_topups_by_student(student_ids=None) -> dict:
    """``{student_id: [(topup, payment), ...]}`` oldest first, for the PAID
    online top-ups the POS mirror may apply (simulations excluded when live)."""
    from apps.payments.models import Payment

    topups = paid_topups_pending().order_by('processed_at', 'pk')
    if student_ids is not None:
        topups = topups.filter(student_id__in=student_ids)
    topups = list(topups)
    if not topups:
        return {}
    payments: dict = {}
    groups: dict = {}
    group_ids = {t.group_payment_id for t in topups if t.group_payment_id}
    for p in (Payment.objects.filter(Q(related_topup_id__in=[t.pk for t in topups])
                                     | Q(pk__in=group_ids, related_topup__isnull=True),
                                     status=Payment.Status.SUCCESS)
              .select_related('banorte').order_by('created_at', 'pk')):
        if p.related_topup_id is not None:
            payments[p.related_topup_id] = p      # newest wins
        else:
            groups[p.pk] = p                      # several children, one payment
    out: dict = {}
    for topup in topups:
        payment = payments.get(topup.pk) or groups.get(topup.group_payment_id)
        if payment is None or _simulation_refused(payment):
            continue
        out.setdefault(topup.student_id, []).append((topup, payment))
    return out


def _match_paid_topups(entries, delta):
    """The fewest, oldest ``(topup, payment)`` entries whose amounts add up to
    exactly ``delta``, or ``None``."""
    from itertools import combinations

    entries = entries[:PAID_MATCH_MAX]
    for size in range(1, len(entries) + 1):
        for combo in combinations(entries, size):
            if sum((topup_amount(p, t) for t, p in combo), Decimal('0')) == delta:
                return list(combo)
    return None


# ``_apply_matched_paid_locked`` result: the gap is explained only with a real
# card approval that staff have not matched in MultiCobros yet.
WAITS_VERIFICATION = object()


def _apply_matched_paid_locked(student, cb, entries, delta, now):
    """Apply the paid top-ups that explain a positive Loyverse gap. The caller
    holds the locks (those top-up rows, then ``cb``) and passed only top-ups
    still PAID.

    Only top-ups whose payment needs no MultiCobros check take part: a real
    (PRD) approval reached us through the parent's browser in a result
    Banorte does not sign, so, exactly as for «Aplicar» and the bulk action,
    the wallet is not credited until staff verify it. Returns the applied
    top-ups; ``WAITS_VERIFICATION`` when the gap is explained only with an
    unverified approval (it waits for «Verificar en MultiCobros», never
    credited as a cash recarga meanwhile); ``None`` when no combination of
    the paid top-ups adds up to exactly ``delta``."""
    from apps.cafeteria.models import TopUpRequest
    from apps.core.audit import record

    ready = [(t, p) for t, p in entries if not p.needs_bank_verification()]
    match = _match_paid_topups(ready, delta)
    if match is None:
        if len(ready) < len(entries) and _match_paid_topups(entries, delta) is not None:
            logger.warning('POS gap of $%s for %s is a paid online top-up not yet verified in '
                           'MultiCobros; held until staff verify it.', delta, student)
            return WAITS_VERIFICATION
        logger.warning('POS gap of $%s for %s matches no paid online top-up; held for staff.',
                       delta, student)
        return None
    applied = []
    for topup, payment in match:
        topup.student = student
        if _credit_topup_locked(topup, payment, cb, via=TopUpRequest.AppliedVia.POS_SYNC,
                                pos_loaded=True, now=now) is not None:
            record('update', topup,
                   {'status': ['paid', 'completed'], 'amount': f'{topup_amount(payment, topup):.2f}',
                    'applied_via': TopUpRequest.AppliedVia.POS_SYNC,
                    'loyverse_gap': f'{delta:.2f}', 'payment': payment.pk},
                   actor=None, context='cafeteria.topup.apply_paid')
            applied.append(topup)
    return applied


# ── Phantom POS credits (the 2026-09-23 drift) ───────────────────────────────

PHANTOM_WINDOW_SECONDS = 180


def find_phantom_topups() -> list:
    """Pairs ``(topup_tx, purchase_tx)`` where a POS-mirror credit merely echoed
    a purchase: same student, same amount, stamped within the window, and not
    already reversed. Detection uses ``date`` (the only stamp historical rows
    carry) so it works on rows written before ``recorded_at`` existed."""
    from apps.cafeteria.models import BalanceAdjustment, CafeteriaTransaction

    reversed_ids = set(
        BalanceAdjustment.objects.filter(source_transaction__isnull=False)
        .values_list('source_transaction_id', flat=True))
    window = timedelta(seconds=PHANTOM_WINDOW_SECONDS)
    pairs = []
    topups = (CafeteriaTransaction.objects
              .filter(loyverse_receipt_id__startswith='pos-topup-')
              .select_related('student__user').order_by('id'))
    for tp in topups:
        if tp.id in reversed_ids:
            continue
        purchase = (CafeteriaTransaction.objects
                    .filter(student_id=tp.student_id,
                            transaction_type=CafeteriaTransaction.TxType.PURCHASE,
                            amount=tp.amount,
                            date__gte=tp.date - window, date__lte=tp.date + window)
                    .order_by('id').first())
        if purchase is not None:
            pairs.append((tp, purchase))
    return pairs


def reverse_phantom_topup(topup_tx, *, reason: str, admin=None):
    """Audited debit that undoes one phantom POS credit.

    Writes an ADJUSTMENT row plus a ``BalanceAdjustment`` pointing at the
    phantom via ``source_transaction`` (which is also what makes a second run
    skip it). Unlike ``adjust_balance`` it may not raise on a negative result:
    the amount is by construction what Loyverse already deducted, so the
    outcome is Loyverse's own number. Returns the ``BalanceAdjustment``, or
    ``None`` if this phantom was already reversed.
    """
    from apps.cafeteria.models import BalanceAdjustment, CafeteriaBalance, CafeteriaTransaction

    ref = f'phantom-reversal-{topup_tx.id}'
    if CafeteriaTransaction.objects.filter(loyverse_receipt_id=ref).exists():
        return None
    now = timezone.now()
    with transaction.atomic():
        cb = CafeteriaBalance.objects.select_for_update().get(student_id=topup_tx.student_id)
        amount = Decimal(str(topup_tx.amount))
        cb.balance = (cb.balance or Decimal('0')) - amount
        cb.last_synced = now
        cb.save(update_fields=['balance', 'last_synced'])
        tx = CafeteriaTransaction.objects.create(
            student_id=topup_tx.student_id,
            transaction_type=CafeteriaTransaction.TxType.ADJUSTMENT,
            amount=amount,
            description=f'Reverso de recarga duplicada: {reason}',
            loyverse_receipt_id=ref,
            balance_after=cb.balance,
            date=now,
        )
        adj = BalanceAdjustment.objects.create(
            student_id=topup_tx.student_id,
            admin=admin,
            kind=BalanceAdjustment.Kind.ADJUSTMENT,
            amount=-amount,
            reason=reason,
            balance_after=cb.balance,
            transaction=tx,
            source_transaction=topup_tx,
        )
    _audit_wallet('cafeteria.phantom_reversal', cb, admin=admin, reason=reason,
                  amount=str(-amount), balance_after=str(cb.balance),
                  student=topup_tx.student.student_id, source_tx=topup_tx.id)
    return adj


# A wallet counts as "low" only while it is in use. 148 of 386 wallets sit at
# $0 because those children never buy at the cafetería; counting them made the
# dashboard say "235 saldos bajos" when 25 families actually needed a nudge,
# and the weekly alert would have nagged 144 families about a wallet they do
# not use. Leavers (customer gone from Loyverse) are excluded too.
LOW_BALANCE_ACTIVITY_DAYS = 30


def low_balance_queryset():
    """Active students' wallets at/below their threshold WITH a ledger movement
    in the last ``LOW_BALANCE_ACTIVITY_DAYS`` days. Shared by the dashboard
    counter, the Saldo bajo tab and the weekly alert so all three agree."""
    from django.db.models import Exists, F, OuterRef

    from apps.cafeteria.models import CafeteriaBalance, CafeteriaTransaction

    since = timezone.now() - timedelta(days=LOW_BALANCE_ACTIVITY_DAYS)
    recent = CafeteriaTransaction.objects.filter(student=OuterRef('student'), date__gte=since)
    return (CafeteriaBalance.objects
            .filter(student__is_active=True,
                    student__loyverse_missing_since__isnull=True,
                    balance__lte=F('low_balance_threshold'))
            .annotate(_in_use=Exists(recent)).filter(_in_use=True))


def loyverse_reachable() -> tuple[bool, str]:
    """Cheapest possible liveness probe: one customer, one page.

    Separated from the heavier reads so the health panel can answer "is the
    token still valid and the API up?" without pulling the roster.
    """
    try:
        _get('/customers', params={'limit': 1})
        return True, ''
    except LoyverseError as e:
        return False, str(e)[:200]


def sync_health() -> dict:
    """Everything needed to answer "is the cafeteria sync actually working?".

    This used to be answerable only by SSH-ing to the box and reading
    /var/log/interlaken/loyverse.log, which puts the one diagnosis the office
    needs behind root access to a server. Each field maps to a distinct failure:

    * ``last_purchases_cursor`` old/None → the poll is not running (cron not
      installed, or it has never completed a run).
    * ``loyverse_ok`` false → token expired or the API is unreachable; nothing
      can sync regardless of everything else.
    * ``linked_students`` well below ``active_students`` → receipts will keep
      landing in ``unmatched`` because the roster is not linked.
    * ``last_transaction_at`` old while the cursor is fresh → the poll runs and
      sees receipts but records nothing, i.e. the POS is charging the wallet by
      a route ``_points_spent`` does not recognise.
    """
    from apps.accounts.models import StudentProfile
    from apps.cafeteria.models import CafeteriaTransaction, LoyverseSyncState, UnmatchedReceipt

    state = LoyverseSyncState.load()
    # Pupils: the panel's «X de Y alumnos activos». Staff cafetería accounts
    # are counted apart (``active_staff`` / ``linked_staff``).
    everyone = StudentProfile.objects.filter(is_active=True)
    active = everyone.filter(tipo=StudentProfile.Tipo.ALUMNO)
    staff = everyone.filter(tipo=StudentProfile.Tipo.PERSONAL)
    week_ago = timezone.now() - timedelta(days=7)
    last_tx = CafeteriaTransaction.objects.order_by('-date').first()
    ok, error = loyverse_reachable()

    from apps.core.backups import offsite_configured
    from apps.core.models import OpsStatus

    backup = OpsStatus.get('backup')
    return {
        # Roster-wide picture from the last full mirror pass (cron / Sincronizar
        # todos): drift, stale links, unlinked customers, parked receipts.
        'wallet_audit': OpsStatus.get('wallet_audit'),
        'stale_links': active.filter(loyverse_missing_since__isnull=False).count(),
        'unmatched_receipts': UnmatchedReceipt.objects.filter(resolved_at__isnull=True).count(),
        'loyverse_ok': ok,
        'loyverse_error': loyverse_error_es(error),
        'last_purchases_cursor': state.last_purchases_cursor,
        'last_full_fetch_at': state.last_full_fetch_at,
        # When the poll last RAN: the honest "is the cron alive" signal.
        'last_poll_at': state.last_poll_at,
        # When the daily roster sync (link → import → replay) last completed a
        # written run; None until 2026-09-24 in production because it never had.
        'last_roster_sync_at': state.last_roster_sync_at,
        # Real-time: stamped on every authenticated Loyverse delivery.
        'last_webhook_at': state.last_webhook_at,
        'last_webhook_type': state.last_webhook_type,
        # Nightly backup marker, reported in by deploy/backup-db.sh via
        # `manage.py record_backup` (the container cannot see /var/backups),
        # with the encrypted off-site copy's outcome (`offsite_backup`).
        'backup': backup,
        # False = «sin copia externa»: no BACKUP_S3_* bucket and no BACKUP_REMOTE.
        'backup_offsite_configured': offsite_configured(backup or {}),
        # Monthly restore drill (deploy/restore-db.sh → record_restore_drill).
        'restore_drill': OpsStatus.get('restore_drill'),
        'active_students': active.count(),
        'linked_students': active.exclude(loyverse_id='').count(),
        'active_staff': staff.count(),
        'linked_staff': staff.exclude(loyverse_id='').count(),
        'last_transaction_at': last_tx.date if last_tx else None,
        'transactions_last_7d': CafeteriaTransaction.objects.filter(date__gte=week_ago).count(),
        'purchases_last_7d': CafeteriaTransaction.objects.filter(
            date__gte=week_ago,
            transaction_type=CafeteriaTransaction.TxType.PURCHASE).count(),
    }


# ── Roster ↔ Loyverse linking ────────────────────────────────────────────────
#
# A student's purchases/balance only sync once StudentProfile.loyverse_id holds
# the Loyverse customer's internal **id (UUID)** — NOT the visible customer_code
# or barcode. Collecting each UUID by hand for the whole school is impractical, so
# this matches customers to students by matrícula (== customer_code) and backfills
# every id in one pass. Matching is EXACT (stripped) to avoid mis-linking one
# child's spending onto another; an email fallback covers rosters keyed that way.

# Per-student rows the console can act on (unmatched, possible leavers) and the
# before/after preview are capped so a 400-pupil roster never returns an
# unbounded payload.
ROSTER_ROWS_CAP = 500
SKIPPED_ROWS_CAP = 200


def _leaver_row(s, *, loyverse_code):
    """One row of ``unmatched_students`` / ``possible_leavers``: what the office
    needs to decide a baja (id for the bulk-status endpoint, leftover balance so
    money is never silently written off)."""
    cb = getattr(s, 'cafeteria_balance', None)
    return {
        'id': s.id, 'matricula': s.student_id, 'loyverse_code': loyverse_code,
        'name': s.user.full_name, 'grade': s.grade, 'status': s.status,
        'balance': str(cb.balance if cb is not None else Decimal('0')),
    }


def _customer_index(customers) -> dict:
    """Lookup tables over a Loyverse customer list, shared by the roster link
    pass and the link-on-save (A7), so both apply one matching rule.

    Codes are compared case-insensitively (A6): ``by_code`` is keyed the way
    pupils store their matrícula (``ci09938`` → ``09938``), ``by_raw_code`` by
    the code as written (staff: ``jperez``; a leading «ci» is kept). The
    first customer wins a key; repeats are listed in ``dup_*``.
    """
    from apps.accounts.people import code_key

    idx = {'by_code': {}, 'by_raw_code': {}, 'by_email': {},
           'dup_codes': set(), 'dup_raw_codes': set(), 'dup_emails': set()}
    for c in customers:
        raw = c.get('customer_code')
        for table, dups, key in (('by_code', 'dup_codes', code_key(raw)),
                                 ('by_raw_code', 'dup_raw_codes', code_key(raw, 'personal'))):
            if not key:
                continue
            if key in idx[table]:
                idx[dups].add(key)
            else:
                idx[table][key] = c
        email = (c.get('email') or '').strip().lower()
        if email:
            if email in idx['by_email']:
                idx['dup_emails'].add(email)
            else:
                idx['by_email'][email] = c
    return idx


def _match_customer(profile, idx, *, strict=False):
    """``(customer, matched_by)`` for ``profile`` in ``idx``, ``(None, reason)``
    when there is none.

    Pupils match by matrícula, then email. Staff (``tipo='personal'``) match by
    email first, then code: two staff codes in Loyverse are typos of the email
    (``jprez`` for jperez@), and an email is one person. With ``strict`` (the
    link-on-save path) a code or email two customers share matches nobody:
    ``reason`` is ``'duplicate_code'`` / ``'duplicate_email'``. The roster pass
    keeps its historical first-customer-wins rule and reports duplicates.
    """
    from apps.accounts.people import code_key

    personal = profile.is_personal
    email = (getattr(profile.user, 'email', '') or '').strip().lower()
    if personal:
        code, table, dups = code_key(profile.student_id, 'personal'), 'by_raw_code', 'dup_raw_codes'
    else:
        code, table, dups = code_key(profile.student_id), 'by_code', 'dup_codes'

    def by_email():
        if not email:
            return None, None
        if strict and email in idx['dup_emails']:
            return None, 'duplicate_email'
        c = idx['by_email'].get(email)
        return (c, 'correo') if c is not None else (None, None)

    def by_code():
        if not code:
            return None, None
        if strict and code in idx[dups]:
            return None, 'duplicate_code'
        c = idx[table].get(code)
        return (c, 'código') if c is not None else (None, None)

    first, second = (by_email, by_code) if personal else (by_code, by_email)
    cust, how = first()
    if cust is None:
        problem = how
        cust, how = second()
        if cust is None:
            return None, problem or how
    return cust, how


LINK_MESSAGES = {
    'unreachable': 'No se pudo consultar Loyverse; se vinculará en la próxima sincronización.',
    'not_found': 'No se encontró en Loyverse. Revise el código y el correo; se vinculará en la '
                 'próxima sincronización si coinciden.',
    'duplicate_code': 'Hay dos clientes con ese código en Loyverse; no se vinculó. Corrija el '
                      'código en Loyverse.',
    'duplicate_email': 'Hay dos clientes con ese correo en Loyverse; no se vinculó. Corrija el '
                       'correo en Loyverse.',
    'conflict': 'Ya está vinculado a otro cliente de Loyverse; no se cambió el vínculo. '
                'Cámbielo desde «Vincular Loyverse» si es necesario.',
}


def link_profile_on_save(profile, *, actor=None, customers=None) -> dict:
    """Link one person to their Loyverse customer right after it is saved (A7).

    Read-only against Loyverse (``get_all_customers``, or ``customers`` when
    given). Same rules and safety as the roster pass: pupils by matrícula then
    email, staff by email then code, case-insensitive; a code or email two
    customers share links nobody; a person already linked to a DIFFERENT
    customer is never silently repointed; a customer already backing another
    person is left alone. On a new link the snapshot is stored, the opening
    balance is seeded once (``sync_student_balance``, seed-once rule) and the
    parked receipts of that customer are replayed.

    Returns ``{status, message, balance?, customer_code?, matched_by?,
    replayed?}``; ``status`` is ``linked`` | ``already_linked`` |
    ``not_found`` | ``duplicate_code`` | ``duplicate_email`` | ``conflict`` |
    ``taken`` | ``unreachable``. Never raises for a Loyverse failure: the
    person stays saved and links on the next sync.
    """
    from django.db import IntegrityError

    from apps.accounts.models import StudentProfile
    from apps.cafeteria.loyverse_profile import upsert_loyverse_profile
    from apps.core.audit import record

    def out(status, **extra):
        return {'status': status, 'message': extra.pop('message', LINK_MESSAGES.get(status, '')),
                **extra}

    if customers is None:
        try:
            customers = get_all_customers()
        except LoyverseError as exc:
            logger.info('Link on save: Loyverse unreachable for profile %s: %s', profile.pk, exc)
            return out('unreachable')
    profile = StudentProfile.objects.select_related('user').get(pk=profile.pk)
    cust, how = _match_customer(profile, _customer_index(customers), strict=True)
    if cust is None:
        return out(how if how in ('duplicate_code', 'duplicate_email') else 'not_found')

    uuid = cust.get('id') or ''
    code = (cust.get('customer_code') or '').strip()
    if profile.loyverse_id and profile.loyverse_id != uuid:
        return out('conflict')
    holder = (StudentProfile.objects.filter(loyverse_id=uuid).exclude(pk=profile.pk)
              .select_related('user').first())
    if holder is not None:
        return out('taken', message=f'Ese cliente de Loyverse ({code or uuid}) ya está vinculado '
                                    f'a {holder.user.full_name}; no se vinculó.')

    already = profile.loyverse_id == uuid
    replayed = 0
    if not already:
        try:
            with transaction.atomic():
                locked = StudentProfile.objects.select_for_update().get(pk=profile.pk)
                if locked.loyverse_id and locked.loyverse_id != uuid:
                    return out('conflict')
                locked.loyverse_id = uuid
                locked.loyverse_missing_since = None
                locked.save(update_fields=['loyverse_id', 'loyverse_missing_since'])
        except IntegrityError:
            return out('taken', message='Ese cliente de Loyverse ya está vinculado a otra persona; '
                                        'no se vinculó.')
        profile.loyverse_id = uuid
        record('update', profile, {'loyverse_id': ['', uuid], 'matched_by': how,
                                   'customer_code': code},
               actor=actor, context='portal: vínculo con Loyverse al guardar')
    try:
        upsert_loyverse_profile(profile, cust)
    except Exception:  # noqa: BLE001 - reference data; the link stands
        logger.exception('Loyverse snapshot failed for profile %s', profile.pk)
    try:
        balance = sync_student_balance(profile)
    except LoyverseError:
        balance = _stored_balance(profile)    # seeded later by the sync_balances cron
    if not already:
        # Parked purchases of this card become history (replayed or absorbed).
        replay = replay_unmatched_receipts(loyverse_ids=[uuid])
        replayed = replay.get('replayed', 0) + replay.get('absorbed', 0)
    status = 'already_linked' if already else 'linked'
    return out(status, message=f'Vinculado a Loyverse ✓ · saldo {format_amount(balance)}',
               balance=f'{balance:.2f}', customer_code=code, matched_by=how, replayed=replayed)


def _stored_balance(profile) -> Decimal:
    """The wallet balance as stored (0 when no wallet row exists yet)."""
    from apps.cafeteria.models import CafeteriaBalance

    cb = CafeteriaBalance.objects.filter(student=profile).only('balance').first()
    return cb.balance if cb is not None else Decimal('0')


def link_students_to_loyverse(customers, *, overwrite=False, commit=False) -> dict:
    """Match Loyverse ``customers`` to students and backfill ``loyverse_id``.

    Pure over the given ``customers`` list (no API calls here — the command/endpoint
    fetches them via ``get_all_customers``), so it is fully unit-testable offline.
    Matches by exact matrícula (``StudentProfile.student_id`` == ``customer_code``),
    falling back to exact email. Only fills EMPTY ids unless ``overwrite``; writes
    only when ``commit`` (default is a dry-run preview).

    Returns a report: ``{customers, students, linked, already_linked,
    skipped_conflict, unmatched_students[], possible_leavers[],
    unmatched_customer_count, duplicate_codes[], commit, changes[]}``.
    ``changes`` rows carry ``field='vinculo'`` with ``before``/``after`` so the
    console can show them in the same diff table as the import.
    ``possible_leavers`` are linked students whose Loyverse customer carries no
    grade code (neither in ``address`` nor as a name suffix): the office strips
    the suffix when a pupil leaves, and nothing else tells the app. No status is
    ever changed here; the office confirms through Vincular Loyverse → Dar de
    baja.
    """
    from apps.accounts.models import StudentProfile

    idx = _customer_index(customers)

    report = {
        'customers': len(customers), 'students': 0,
        'linked': 0, 'already_linked': 0, 'skipped_conflict': 0,
        'unmatched_students': [], 'possible_leavers': [], 'unmatched_customer_count': 0,
        'duplicate_codes': sorted(idx['dup_codes']), 'commit': commit, 'changes': [],
        # Staff cafetería accounts (tipo=personal) are linked like pupils but
        # never reported as leavers: they carry no grade code.
        'unmatched_staff': 0,
    }

    matched_ids = set()
    students = (StudentProfile.objects.filter(is_active=True)
                .select_related('user', 'cafeteria_balance'))
    report['students'] = students.count()

    for s in students:
        cust, matched_by = _match_customer(s, idx)
        if cust is None:
            # An active student with no Loyverse customer is, in practice, a
            # leaver: the school deletes the customer when a student goes and
            # nothing else tells the app.
            if s.is_personal:
                report['unmatched_staff'] += 1
            elif len(report['unmatched_students']) < ROSTER_ROWS_CAP:
                report['unmatched_students'].append(
                    _leaver_row(s, loyverse_code=s.student_id))
            continue

        uuid = cust.get('id')
        matched_ids.add(uuid)
        raw_code = (cust.get('customer_code') or '').strip() or s.student_id
        if (not s.is_personal and not _has_grade_code(cust)
                and len(report['possible_leavers']) < ROSTER_ROWS_CAP):
            report['possible_leavers'].append(_leaver_row(s, loyverse_code=raw_code))

        if s.loyverse_id == uuid:
            report['already_linked'] += 1
            continue
        if s.loyverse_id and not overwrite:
            # Already linked to a DIFFERENT id — never silently repoint (privacy).
            report['skipped_conflict'] += 1
            continue

        report['linked'] += 1
        report['changes'].append({
            'matricula': s.student_id, 'loyverse_code': raw_code, 'name': s.user.full_name,
            'loyverse_id': uuid, 'matched_by': matched_by, 'was': s.loyverse_id or None,
            'field': 'vinculo', 'before': s.loyverse_id or '', 'after': uuid,
            'action': 'actualizar',
        })
        if commit:
            previous = s.loyverse_id
            s.loyverse_id = uuid
            s.loyverse_missing_since = None
            s.save(update_fields=['loyverse_id', 'loyverse_missing_since'])
            if previous:
                # Repointed (overwrite=True): the wallet's seed belongs to the
                # old customer; see reset_wallet_seed.
                reset_wallet_seed(s, old_loyverse_id=previous, context='cafeteria.relink')

    report['unmatched_customer_count'] = sum(
        1 for c in customers if c.get('id') not in matched_ids)
    if commit and report['changes']:
        # Receipts that arrived while these students were unlinked were parked,
        # not lost: run them through the ledger now (or absorb them into the
        # opening balance the seed is about to copy, see replay rules).
        report['replay'] = replay_unmatched_receipts(
            loyverse_ids=[ch['loyverse_id'] for ch in report['changes']])
    return report


# ── Import students FROM Loyverse ─────────────────────────────────────────────
#
# The whole roster already lives in Loyverse (name, matrícula = customer_code,
# grade encoded in the address like "6APRI", the customer id/UUID, and current
# points). This creates the StudentProfiles directly from those customers so the
# cafeteria works for everyone in one pass — no CSV needed. Parents aren't in
# Loyverse, so guardian linkage is added separately (CSV/manual) afterward.

_LEVEL_ABBR = {'PRE': 'Preescolar', 'KIN': 'Kinder', 'MAT': 'Maternal',
               'PRI': 'Primaria', 'SEC': 'Secundaria', 'PREP': 'Preparatoria'}


# The school's matrículas are written ``ci10020`` in Loyverse — the same ``ci``
# prefix the student email carries — not bare digits. ``code.isdigit()`` therefore
# rejected EVERY real student, so "Importar desde Loyverse" reported zero
# candidates and imported nobody. Accept both spellings; the email guard below is
# what actually excludes staff and junk records.
_STUDENT_CODE_RE = re.compile(r'^(?:ci)?\d{3,10}$', re.IGNORECASE)

# Why a customer is not treated as a pupil, in the office's words. Reported
# per customer so an edited email or a typo in the code is visible instead of
# silently folded into ``skipped_non_student``.
SKIP_BAD_CODE = 'código no numérico'
SKIP_BAD_EMAIL = 'correo no tiene la forma ci…@interlaken.com.mx'
SKIP_DUPLICATE = 'matrícula duplicada en Loyverse'


def _skip_reason(c) -> str:
    """'' when ``c`` is a pupil, else the es-MX reason it is skipped."""
    code = (c.get('customer_code') or '').strip()
    email = (c.get('email') or '').strip().lower()
    if not _STUDENT_CODE_RE.match(code):
        return SKIP_BAD_CODE
    if not (email.startswith('ci') and email.endswith('@interlaken.com.mx')):
        return SKIP_BAD_EMAIL
    return ''


def _is_loyverse_student(c) -> bool:
    """A Loyverse customer is a student iff its matrícula is ``ci<digits>`` (or
    bare digits) AND it carries the school's student email shape
    ``ci<digits>@interlaken.com.mx`` — which cleanly excludes staff (name-based
    emails, ``ZP-`` prefixes) and test/junk records."""
    return _skip_reason(c) == ''


_GRADE_CODE_RE = re.compile(r'^\s*(\d)\s*([A-Za-z])?\s*(PREP|PRE|KIN|MAT|PRI|SEC)\s*$', re.IGNORECASE)


def _parse_grade_code(addr):
    """Decode Loyverse's grade code → (grade, group).

    ``6APRI`` → ("6° Primaria", "A"). The live roster writes it WITHOUT a group
    letter — ``1PRI`` — and the old pattern made the letter mandatory, so every
    student decoded to ('', '') and was imported with grade "N/D".
    """
    m = _GRADE_CODE_RE.match(addr or '')
    if not m:
        return '', ''
    num, group, lvl = m.groups()
    return f'{num}° {_LEVEL_ABBR.get(lvl.upper(), lvl.title())}', (group or '').upper()


# Loyverse's ``name`` field carries the grade code as a suffix on the given
# name — "Calles Lopez Sebastian-1PRI" — so it has to come off before the
# apellidos/nombre split, or the student is created as "Sebastian-1PRI".
_NAME_GRADE_SUFFIX_RE = re.compile(r'\s*-\s*\d\s*[A-Za-z]?\s*(?:PREP|PRE|KIN|MAT|PRI|SEC)\s*$', re.IGNORECASE)


def _strip_grade_suffix(name):
    return _NAME_GRADE_SUFFIX_RE.sub('', name or '').strip()


def _customer_grade(c):
    """(grade, group) for a customer: the ``address`` code first, else the
    suffix on the name ("…-1PRI"). A code without a letter yields group ''
    so the caller keeps whatever group the app already holds."""
    grade, group = _parse_grade_code(c.get('address'))
    if not grade:
        m = _NAME_GRADE_SUFFIX_RE.search(c.get('name') or '')
        if m:
            grade, group = _parse_grade_code(m.group(0).lstrip(' -'))
    return grade, group


def _has_grade_code(c) -> bool:
    """Does Loyverse still say which grade this customer is in? The office
    removes the code when a pupil leaves, so its absence is the baja signal."""
    return bool(_customer_grade(c)[0])


def _matricula(code):
    """Loyverse writes the matrícula as ``ci09938``; the app stores ``09938``
    (and that is what every existing StudentProfile.student_id holds). Without
    this the import matched none of the 333 linked students and would have
    created 350 duplicates beside them. One rule for every caller: see
    ``apps.core.matricula``."""
    from apps.core.matricula import normalize_matricula
    return normalize_matricula(code)


def _split_loyverse_name(name):
    """Split a Loyverse name into (first_name, last_name). Mexican convention puts
    the two apellidos first, then the nombres — so the first two words are the
    last name and the rest are the first name (a heuristic; admin can correct
    the rare single-apellido case)."""
    parts = _strip_grade_suffix(name).split()
    if not parts:
        return 'Alumno', ''
    if len(parts) == 1:
        return parts[0], ''
    if len(parts) == 2:
        return parts[1], parts[0]          # [apellido, nombre]
    return ' '.join(parts[2:]), ' '.join(parts[:2])


def _note_change(report, *, matricula, name, field, before, after, action):
    if len(report['changes']) < ROSTER_ROWS_CAP:
        report['changes'].append({
            'matricula': matricula, 'name': name, 'field': field,
            'before': before or '', 'after': after or '', 'action': action,
        })


def _note_skip(report, c, reason):
    if len(report['skipped']) < SKIPPED_ROWS_CAP:
        report['skipped'].append({
            'customer_code': (c.get('customer_code') or '').strip(),
            'name': (c.get('name') or '').strip(), 'reason': reason,
        })


def _plan_existing(existing, snapshot, *, first, last, incoming_name, grade, group,
                   raw_code, uuid):
    """What the import would change on an existing student, as
    ``[(field, before, after)]`` plus whether the name gets rewritten.

    The name rule (decision C3.2): Loyverse wins only when the Loyverse name
    CHANGED since the roster sync last applied it (``LoyverseProfile
    .applied_name``). With no marker yet (first run after this shipped, or a
    customer never snapshotted) the name is written only when the app holds
    none, so a correction typed in the console is never clobbered by a sync
    that merely re-read the same Loyverse name.
    """
    u = existing.user
    previous_name = snapshot.applied_name if snapshot is not None else ''
    if previous_name:
        rename = incoming_name != previous_name
    else:
        rename = not f'{u.first_name}{u.last_name}'.strip()
    rename = rename and (u.first_name, u.last_name) != (first, last)

    diffs = []
    if rename:
        diffs.append(('nombre', u.full_name, f'{first} {last}'.strip()))
    if grade and existing.grade != grade:
        diffs.append(('grado', existing.grade, grade))
    if group and existing.group != group:
        diffs.append(('grupo', existing.group, group))
    shown_code = (snapshot.customer_code if snapshot is not None and snapshot.customer_code
                  else existing.student_id)
    if raw_code and shown_code != raw_code:
        diffs.append(('codigo', shown_code, raw_code))
    if uuid and existing.loyverse_id != uuid:
        diffs.append(('vinculo', existing.loyverse_id, uuid))
    return diffs, rename


def _stamp_snapshot(profile, c, snapshot, incoming_name):
    """Keep the student's LoyverseProfile row current for what the console
    shows (Código Loyverse) and record the Loyverse name the sync just
    applied/acknowledged. One refresh when the row is missing or its code,
    name or binding drifted; one UPDATE when only the marker moved; nothing
    when nothing changed, so the nightly run is mostly reads."""
    from apps.cafeteria.loyverse_profile import parse_customer_snapshot, upsert_loyverse_profile
    from apps.cafeteria.models import LoyverseProfile

    fresh = parse_customer_snapshot(c)
    if (snapshot is None or snapshot.student_id != profile.pk
            or snapshot.customer_code != fresh['customer_code']
            or snapshot.name != fresh['name']
            or snapshot.address_code != fresh['address_code']):
        snapshot, _ = upsert_loyverse_profile(profile, c)
    if snapshot.applied_name != incoming_name:
        LoyverseProfile.objects.filter(pk=snapshot.pk).update(applied_name=incoming_name)
        snapshot.applied_name = incoming_name
    return snapshot


def _snapshot_current(snapshot, profile, c, incoming_name) -> bool:
    """True when ``_stamp_snapshot`` would write nothing for this customer."""
    from apps.cafeteria.loyverse_profile import parse_customer_snapshot

    if snapshot is None or snapshot.student_id != profile.pk:
        return False
    fresh = parse_customer_snapshot(c)
    return (snapshot.customer_code == fresh['customer_code']
            and snapshot.name == fresh['name']
            and snapshot.address_code == fresh['address_code']
            and snapshot.applied_name == incoming_name)


def import_students_from_loyverse(customers, *, commit=False, seed_balances=True) -> dict:
    """Create/refresh StudentProfiles from Loyverse customers (students only).

    Pure over the given ``customers`` list (no API calls), so unit-testable
    offline. Idempotent, keyed by matrícula (``student_id`` == ``customer_code``):
    an existing student is refreshed (grade/group from the Loyverse grade code,
    ``loyverse_id``, and the name only when Loyverse's name changed since the
    last sync, see ``_plan_existing``), a new one is created with a student
    ``User`` (unusable password). When ``seed_balances`` and the customer has
    points, the opening balance is seeded **once** (respects the seed-once
    rule: only when the balance was never touched). Writes only when
    ``commit`` (default is a dry-run preview); the dry run computes exactly the
    diffs the commit would apply.

    Returns a report: ``{total_customers, candidates, created, updated,
    unchanged, renamed, skipped_non_student, skipped_duplicate, balance_seeded,
    errors[], commit, samples[], skipped[{customer_code, name, reason}],
    changes[{matricula, name, field, before, after, action}]}`` where
    ``field`` is one of ``nombre``, ``grado``, ``grupo``, ``codigo``,
    ``vinculo``. Every name rewrite is audited (``context='import:loyverse'``).
    """
    from django.db import transaction as _txn

    from apps.accounts.models import StudentProfile, User
    from apps.cafeteria.models import CafeteriaBalance, LoyverseProfile
    from apps.core.audit import record

    report = {
        'total_customers': len(customers), 'candidates': 0,
        'created': 0, 'updated': 0, 'unchanged': 0, 'renamed': 0,
        'skipped_non_student': 0, 'skipped_duplicate': 0,
        'balance_seeded': Decimal('0'), 'errors': [], 'commit': commit,
        'samples': [], 'skipped': [], 'changes': [],
    }

    # Two lookups for the whole run instead of one SELECT per customer: the
    # roster by matrícula and the Loyverse snapshots by customer id.
    pupils = [c for c in customers if _is_loyverse_student(c)]
    existing_by_code = {
        s.student_id: s for s in StudentProfile.objects
        .filter(student_id__in={_matricula(c.get('customer_code')) for c in pupils})
        .select_related('user')
    }
    snapshots = {
        p.loyverse_id: p for p in LoyverseProfile.objects
        .filter(loyverse_id__in={c.get('id') for c in pupils if c.get('id')})
    }
    # Two more for the written run, so a student whose row would not change
    # costs no query at all. Production's database is remote (~40 ms a round
    # trip) and five per student made «Sincronizar roster ahora» run ~90 s,
    # past the 60 s request limit, on a roster where nothing had changed
    # (QA 2026-11-24).
    existing_pks = [s.pk for s in existing_by_code.values()]
    own_guardian = set(
        StudentProfile.parents.through.objects
        .filter(studentprofile_id__in=existing_pks)
        .values_list('studentprofile_id', 'user_id')
    ) if commit else set()
    seeded = set(
        CafeteriaBalance.objects
        .filter(student_id__in=existing_pks, last_synced__isnull=False)
        .values_list('student_id', flat=True)
    ) if commit else set()

    seen_codes = set()
    for c in customers:
        reason = _skip_reason(c)
        if reason:
            report['skipped_non_student'] += 1
            _note_skip(report, c, reason)
            continue
        code = _matricula(c.get('customer_code'))
        if code in seen_codes:
            # Two customers with one matrícula: the link pass uses the first
            # and reports the code; importing the second would repoint the
            # student's wallet to the other card.
            report['skipped_duplicate'] += 1
            _note_skip(report, c, SKIP_DUPLICATE)
            continue
        seen_codes.add(code)
        report['candidates'] += 1

        email = (c.get('email') or '').strip().lower()
        uuid = c.get('id') or ''
        raw_code = (c.get('customer_code') or '').strip()
        incoming_name = _strip_grade_suffix(c.get('name'))
        first, last = _split_loyverse_name(incoming_name)
        grade, group = _customer_grade(c)
        points = _to_decimal(c.get('total_points'))
        display_name = f'{first} {last}'.strip()

        try:
            existing = existing_by_code.get(code)
            is_new = existing is None
            snapshot = snapshots.get(uuid)
            if len(report['samples']) < 10:
                report['samples'].append({
                    'matricula': code, 'name': display_name,
                    'grade': grade or '—', 'group': group or '—',
                    'points': str(points), 'action': 'crear' if is_new else 'actualizar'})

            if is_new:
                rename = False
                diffs = [('nombre', '', display_name), ('grado', '', grade or 'N/D')]
                if group:
                    diffs.append(('grupo', '', group))
                diffs += [('codigo', '', raw_code), ('vinculo', '', uuid)]
            else:
                diffs, rename = _plan_existing(
                    existing, snapshot, first=first, last=last, incoming_name=incoming_name,
                    grade=grade, group=group, raw_code=raw_code, uuid=uuid)
            for field, before, after in diffs:
                _note_change(report, matricula=code, name=display_name if is_new else
                             existing.user.full_name, field=field, before=before,
                             after=after, action='crear' if is_new else 'actualizar')

            if (commit and not is_new and not diffs and not rename
                    and (existing.pk, existing.user_id) in own_guardian
                    and (not uuid or _snapshot_current(snapshot, existing, c, incoming_name))
                    and not (seed_balances and points > 0 and existing.pk not in seeded)):
                # Nothing to write: the very state the block below would leave.
                if uuid:
                    snapshots[uuid] = snapshot
                report['unchanged'] += 1
                continue

            if not commit:
                if is_new:
                    report['created'] += 1
                elif diffs:
                    report['updated'] += 1
                else:
                    report['unchanged'] += 1
                if rename:
                    report['renamed'] += 1
                continue

            with _txn.atomic():
                if existing:
                    profile = existing
                    u = profile.user
                    if rename:
                        old_first, old_last = u.first_name, u.last_name
                        u.first_name, u.last_name = first, last
                        u.save(update_fields=['first_name', 'last_name'])
                        record('update', u,
                               {'first_name': [old_first, first], 'last_name': [old_last, last]},
                               context='import:loyverse')
                        report['renamed'] += 1
                    fields = []
                    if grade and profile.grade != grade:
                        profile.grade, fields = grade, fields + ['grade']
                    if group and profile.group != group:
                        profile.group, fields = group, fields + ['group']
                    if uuid and profile.loyverse_id != uuid:
                        profile.loyverse_id, fields = uuid, fields + ['loyverse_id']
                    if fields:
                        profile.save(update_fields=fields)
                    report['updated' if diffs else 'unchanged'] += 1
                else:
                    u = User.objects.filter(email=email).first()
                    if u is None:
                        u = User.objects.create_user(
                            email=email, password=None, first_name=first,
                            last_name=last, role=User.Role.STUDENT)
                        u.set_unusable_password()
                        u.save(update_fields=['password'])
                    else:
                        u.first_name, u.last_name, u.role = first, last, User.Role.STUDENT
                        u.save()
                    profile = StudentProfile.objects.create(
                        user=u, student_id=code, grade=grade or 'N/D',
                        group=group, loyverse_id=uuid)
                    report['created'] += 1

                # At Interlaken the family logs in with the student's OWN email
                # (student email == parent email), so the account is its own
                # guardian — this routes purchase/low-balance notifications, which
                # fan out over ``student.parents``, to the family. Idempotent.
                profile.parents.add(u)

                if uuid:
                    snapshots[uuid] = _stamp_snapshot(profile, c, snapshot, incoming_name)

                if seed_balances and points > 0:
                    cb, _ = CafeteriaBalance.objects.get_or_create(student=profile)
                    if cb.last_synced is None:      # seed-once (never clobber a topup)
                        cb.balance = points
                        cb.last_synced = cb.seeded_at = timezone.now()
                        cb.save(update_fields=['balance', 'last_synced', 'seeded_at'])
                        report['balance_seeded'] += points
        except Exception as exc:                     # per-row isolation
            report['errors'].append({'matricula': code, 'error': str(exc)[:150]})

    if commit and (report['created'] or report['updated']):
        report['replay'] = replay_unmatched_receipts()
    return report


# ── The daily roster sync, as one function ────────────────────────────────────


def sync_roster(customers, *, commit=False) -> dict:
    """Converge the roster with Loyverse: link → import → replay (→ audit).

    The body of ``manage.py sync_roster``, shared with the console's
    "Sincronizar roster ahora" so the button and the cron cannot drift. Pure
    over ``customers`` except for the full-roster mirror pass on commit, which
    fetches the store once more (it audits stale links and unlinked customers
    and refuses a caller-supplied list as partial).

    On a written run it stamps ``LoyverseSyncState.last_roster_sync_at`` (what
    ``check_sync_fresh`` and the Roster light read) and writes one summary
    audit entry with the counts. Returns ``{commit, link, import, replay,
    audit, stale_links, synced_at, summary}``.
    """
    from apps.accounts.models import StudentProfile
    from apps.cafeteria.models import LoyverseSyncState
    from apps.core.audit import record

    link = link_students_to_loyverse(customers, commit=commit)
    imp = import_students_from_loyverse(customers, commit=commit, seed_balances=True)
    replay = (replay_unmatched_receipts() if commit
              else {'replayed': 0, 'absorbed': 0, 'created': 0, 'pending': None})
    audit = {}
    if commit:
        # The mirror needs the full list to audit; passing ``customers`` would
        # mark it partial, so let it fetch (one call, two pages).
        audit = mirror_pos_topups().get('audit', {})

    stale_links = StudentProfile.objects.filter(
        is_active=True, loyverse_missing_since__isnull=False).count()
    summary = {
        'linked': link['linked'], 'conflicts': link['skipped_conflict'],
        'created': imp['created'], 'updated': imp['updated'], 'unchanged': imp['unchanged'],
        'renamed': imp['renamed'], 'skipped': imp['skipped_non_student'] + imp['skipped_duplicate'],
        'errors': len(imp['errors']), 'replayed': replay['replayed'],
        'absorbed': replay['absorbed'], 'stale_links': stale_links,
        'unmatched_students': len(link['unmatched_students']),
        'possible_leavers': len(link['possible_leavers']),
        'unlinked_customers': audit.get('unlinked_students'),
    }

    synced_at = None
    if commit:
        synced_at = timezone.now()
        state = LoyverseSyncState.load()
        state.last_roster_sync_at = synced_at
        state.save(update_fields=['last_roster_sync_at'])
        record('update', state, {**summary, 'last_roster_sync_at': synced_at.isoformat()},
               context='system:sync_roster')

    return {'commit': commit, 'link': link, 'import': imp, 'replay': replay,
            'audit': audit, 'stale_links': stale_links, 'synced_at': synced_at,
            'summary': summary}


def roster_sync_line(report) -> str:
    """The one log line ops greps for (``sync_roster (written): …``)."""
    s = report['summary']
    mode = 'written' if report['commit'] else 'DRY RUN'
    unlinked = s['unlinked_customers'] if s['unlinked_customers'] is not None else '?'
    return (f'sync_roster ({mode}): {s["linked"]} linked, {s["conflicts"]} conflicts, '
            f'{s["created"]} created, {s["updated"]} refreshed, {s["renamed"]} renamed, '
            f'{s["replayed"]} receipt(s) replayed, {s["absorbed"]} absorbed, '
            f'{s["stale_links"]} stale link(s), {s["possible_leavers"]} without grade code, '
            f'{unlinked} unlinked student-looking customer(s).')
