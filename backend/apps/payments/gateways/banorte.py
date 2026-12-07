"""
payments/gateways/banorte.py — Banorte "Ventana de Comercio Electrónico Cifrada"
(VCE, integration manual v1.8; encryption unchanged since v1.7).

Flow
----
1. ``start_checkout`` builds the Payworks parameters, encrypts them
   (``banorte_crypto``), stores the AES key material on a ``BanorteCheckout`` and
   returns a ``lightbox`` start: the browser loads Banorte's ``checkoutV2.js``
   from multicobros.banorte.com and calls ``Payment.startPayment({Params})``.
   The card, 3D Secure and the charge all happen inside Banorte's iframe.
2. Banorte reports the outcome to the browser only (there is no server-to-server
   notification). The frontend posts the raw callback to
   ``POST /api/v1/payments/banorte/result/``; ``interpret_result`` decrypts the
   ``data`` member with the stored key and decides on the DECRYPTED Payworks
   result alone. The cleartext members (bnteCode, decision, …) are kept for
   support but never trusted.

Modes
-----
``PAYMENTS_LIVE=true`` always sends ``mode=PRD`` (real money) and refuses to open
a checkout without complete configuration. Otherwise ``BANORTE_MODE`` picks a
Payworks simulation (AUT approves, DEC declines, RND random); PRD is downgraded
to AUT so a staging box can never charge a card. With no credentials at all and
``PAYMENTS_LIVE=false`` (local dev) the checkout falls back to the
``/pago/simulado`` mock page.
"""

from __future__ import annotations

import logging
import os
import re
import secrets
import string
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlencode

from django.conf import settings

from .banorte_crypto import (
    DEFAULT_CREDENTIAL_OFFSET,
    BanorteCertificate,
    BanorteCryptoError,
    KeyMaterial,
    build_envelope,
    clean_text,
    decrypt_result,
    load_certificate,
)
from .base import (
    BaseGateway,
    CheckoutInputError,
    CheckoutStart,
    LiveCheckoutNotConfigured,
    PaymentEvent,
)

logger = logging.getLogger(__name__)

SIMULATION_MODES = frozenset({"AUT", "DEC", "RND"})
DEFAULT_SCRIPT_BASE = "https://multicobros.banorte.com/orquestador"
# Where the frontend lands after the lightbox (and the mock page) finishes.
RETURN_PATH = "/portal/cafeteria/recarga/retorno"

# Payworks ``resultadoPayw`` → normalised outcome.
_FINAL_FAILURES = frozenset({"D", "R", "N", "E"})


@dataclass(frozen=True)
class BanorteConfig:
    merchant_id: str
    user: str
    password: str
    terminal_id: str
    merchant_name: str
    merchant_city: str
    mode: str
    script_base: str
    lightbox_env: str
    credential_offset: int
    cert_raw: str
    cert_path: str

    @classmethod
    def from_settings(cls) -> BanorteConfig:
        def s(name, default=""):
            return str(getattr(settings, name, default) or default).strip()

        return cls(
            merchant_id=s("BANORTE_MERCHANT_ID"),
            user=s("BANORTE_USER"),
            password=str(getattr(settings, "BANORTE_PASSWORD", "") or ""),
            terminal_id=s("BANORTE_TERMINAL_ID"),
            merchant_name=clean_text(s("BANORTE_MERCHANT_NAME", "Colegio Interlaken"), 25),
            merchant_city=clean_text(s("BANORTE_MERCHANT_CITY"), 40),
            mode=s("BANORTE_MODE", "AUT").upper(),
            script_base=s("BANORTE_SCRIPT_BASE", DEFAULT_SCRIPT_BASE).rstrip("/"),
            lightbox_env=s("BANORTE_LIGHTBOX_ENV", "pro"),
            credential_offset=int(
                getattr(settings, "BANORTE_CREDENTIAL_OFFSET", DEFAULT_CREDENTIAL_OFFSET)
            ),
            cert_raw=str(getattr(settings, "BANORTE_CERT", "") or ""),
            cert_path=s("BANORTE_CERT_PATH"),
        )

    def missing(self) -> list[str]:
        """Settings a real (or simulated) Banorte checkout cannot run without."""
        required = {
            "BANORTE_MERCHANT_ID": self.merchant_id,
            "BANORTE_USER": self.user,
            "BANORTE_PASSWORD": self.password,
            "BANORTE_TERMINAL_ID": self.terminal_id,
            "BANORTE_MERCHANT_CITY": self.merchant_city,
            "BANORTE_CERT o BANORTE_CERT_PATH": self.cert_raw or self.cert_path,
        }
        return [name for name, value in required.items() if not value]

    def effective_mode(self) -> str:
        if getattr(settings, "PAYMENTS_LIVE", False):
            return "PRD"
        if self.mode in SIMULATION_MODES:
            return self.mode
        if self.mode == "PRD":
            logger.warning("BANORTE_MODE=PRD ignored: PAYMENTS_LIVE is false, using AUT.")
        return "AUT"

    def certificate(self) -> BanorteCertificate:
        raw = self.cert_raw
        if not raw and self.cert_path:
            try:
                raw = Path(self.cert_path).read_bytes()
            except OSError as exc:
                raise LiveCheckoutNotConfigured(
                    f"No se pudo leer BANORTE_CERT_PATH ({self.cert_path})."
                ) from exc
        return _parse_certificate(raw if isinstance(raw, bytes) else raw.encode("utf-8"))


@lru_cache(maxsize=4)
def _parse_certificate(raw: bytes) -> BanorteCertificate:
    try:
        return load_certificate(raw)
    except BanorteCryptoError as exc:
        raise LiveCheckoutNotConfigured(str(exc)) from exc


def is_payment_tester(user) -> bool:
    """True for the accounts listed in ``PAYMENTS_TEST_EMAILS``."""
    testers = {e.strip().lower() for e in getattr(settings, "PAYMENTS_TEST_EMAILS", []) if e}
    email = (getattr(user, "email", "") or "").strip().lower()
    return bool(email) and email in testers


def online_payments_status(user) -> dict:
    """Whether ``user`` may pay online right now, and in which stage.

    Returns ``{online, test_mode, certification}``. Three stages, from two
    settings (``PAYMENTS_LIVE`` = real charges, ``PAYMENTS_OPEN_TO_ALL`` = every
    family):

    - **Simulation** (``PAYMENTS_LIVE=false``): Banorte approves every card
      without charging it, so a deployed server offers card payment only to
      ``PAYMENTS_TEST_EMAILS`` (opening it would hand out free wallet credit).
      Local development (``DEBUG`` or ``SQLITE_LOCAL``, the sandbox endpoint's
      rule) offers it to everyone.
    - **Certification** (``PAYMENTS_LIVE=true``, not open): real charges, still
      only for ``PAYMENTS_TEST_EMAILS``. Banorte certifies an integration with
      real (PRD) payments before production, and must not see families pay
      before its certification letter.
    - **Open** (both true): every family, real charges.
    """
    live = bool(getattr(settings, "PAYMENTS_LIVE", False))
    if live and getattr(settings, "PAYMENTS_OPEN_TO_ALL", False):
        return {"online": True, "test_mode": False, "certification": False}
    if not live and (getattr(settings, "DEBUG", False) or os.getenv("SQLITE_LOCAL")):
        return {"online": True, "test_mode": True, "certification": False}
    return {
        "online": is_payment_tester(user),
        "test_mode": not live,
        "certification": live,
    }


CONTROL_NUMBER_MAX = 30
# Payworks ``controlNumber``: letters and digits ONLY, at most 30. Anything else
# (a hyphen included) and Banorte refuses the whole request with
# ``operationError : Revise parámetros de envío El campo controlNumber debe
# contener datos alfanumérico`` (lightbox ``onError`` id 3) after the family
# typed the card: every card payment failed that way from 2026-12-02 (the
# ``IK{pago}-{MATRICULA}-{random}`` format) until 2026-12-04.
CONTROL_NUMBER_RE = re.compile(r"^[A-Z0-9]{1,30}\Z")
_ALNUM = string.ascii_uppercase + string.digits
# ``amount``: pesos with two decimals, as Payworks expects it.
_AMOUNT_RE = re.compile(r"^\d{1,9}\.\d{2}\Z")


def _control_tag(payment) -> str:
    """The matrícula part of the control number: the child's matrícula
    (uppercase letters and digits only), or ``MULTI`` for a payment that pays
    for several children (owner points 2026-12-01, D3)."""
    topup = getattr(payment, "related_topup", None)
    if topup is None:
        return "MULTI"
    raw = str(getattr(topup.student, "student_id", "") or "").upper()
    return "".join(c for c in raw if c in string.ascii_uppercase + string.digits)[:12] or "SINMAT"


def new_control_number(payment) -> str:
    """Single-use Payworks ``controlNumber``, never reused:
    ``IK{payment}{MATRICULA or MULTI}{random}``, e.g. ``IK118CI09628Q7K2ZD``.

    Letters and digits only, no separators (see ``CONTROL_NUMBER_RE``), at most
    30 characters, unique in the database (``BanorteCheckout.control_number``).
    The payment id always survives the 30-character cut; the matrícula is
    shortened first, then the random tail."""
    head = f"IK{payment.pk}"
    tag = _control_tag(payment)
    random_len = 6
    room = CONTROL_NUMBER_MAX - len(head) - random_len
    tag = tag[: max(room, 0)]
    tail = "".join(secrets.choice(_ALNUM) for _ in range(random_len))
    return f"{head}{tag}{tail}"[:CONTROL_NUMBER_MAX]


def check_params(params: dict) -> None:
    """Refuse, before anything reaches Banorte, parameters Payworks rejects.

    A malformed request does not fail at our door but inside Banorte's window,
    after the family typed the card (``operationError``), so every family hits
    it and nobody on our side hears of it. Raising here turns that into a
    «pago en línea no disponible» answer, a log error and an admin alert on the
    first attempt instead. Only the fields our code generates are checked: the
    free-text ones go through ``clean_text``."""
    problems = []
    control = str(params.get("controlNumber", ""))
    if not CONTROL_NUMBER_RE.match(control):
        problems.append(
            f"controlNumber «{control}» debe tener solo letras y dígitos (máximo "
            f"{CONTROL_NUMBER_MAX})"
        )
    amount = str(params.get("amount", ""))
    if not _AMOUNT_RE.match(amount) or float(amount) <= 0:
        problems.append(f"amount «{amount}» debe ser un importe positivo con dos decimales")
    ref1 = str(params.get("customerRef1", ""))
    if ref1 and not re.fullmatch(r"[A-Z0-9]{1,30}", ref1):
        problems.append(f"customerRef1 «{ref1}» debe tener solo letras y dígitos")
    # customerRef2 (16) and customerRef3 (30) are «Alfa-numérico» too (p. 10).
    for name, limit in (("customerRef2", 16), ("customerRef3", 30)):
        ref = str(params.get(name, ""))
        if ref and not re.fullmatch(rf"[A-Za-z0-9]{{1,{limit}}}", ref):
            problems.append(f"{name} «{ref}» debe tener solo letras y dígitos (máximo {limit})")
    # The merchant settings (deploy/.env): a typo here fails every payment.
    for name in ("merchantId", "terminalId"):
        if not re.fullmatch(r"\d{1,10}", str(params.get(name, ""))):
            problems.append(f"{name} debe tener solo dígitos (revise BANORTE_* en el .env)")
    for name, limit in (("merchantName", 25), ("merchantCity", 40)):
        if not 0 < len(str(params.get(name, ""))) <= limit:
            problems.append(f"{name} debe tener de 1 a {limit} caracteres")
    if problems:
        raise LiveCheckoutNotConfigured(
            "Parámetros no válidos para Banorte: " + "; ".join(problems) + "."
        )


# A made-up cardholder for the dry run: every field the wizard requires.
_DRY_RUN_BILLING = {
    "first_name": "Prueba", "last_name": "Interlaken", "street": "Av Hidalgo",
    "street_number": "1", "street_number_2": "", "colonia": "Centro",
    "municipio": "Benito Juarez", "city": "Ciudad de Mexico", "state": "DF",
    "postal_code": "03020", "phone": "5512345678", "email": "prueba@example.mx",
}


def dry_run_checkouts(config: BanorteConfig | None = None) -> list[str]:
    """Build the request Banorte would receive for a synthetic one-child and a
    synthetic several-children payment, and run it through ``check_params``
    and the envelope encryption. Nothing is saved, nothing is sent: unsaved
    model instances, no database read or write and no network.

    Returns one problem per failing case (``[]`` when both pass). Never
    includes the password or any other credential. Used daily by
    ``check_banorte`` so a change that would make Banorte refuse every payment
    (2026-12-03: hyphens in ``controlNumber``) is caught before a family hits it.
    """
    from decimal import Decimal

    from apps.accounts.models import StudentProfile
    from apps.cafeteria.models import TopUpRequest

    from ..models import Payment

    config = config or BanorteConfig.from_settings()
    mode = config.effective_mode()
    certificate = None
    if config.cert_raw or config.cert_path:
        try:
            certificate = config.certificate()
        except LiveCheckoutNotConfigured:
            certificate = None  # reported by check_banorte's own certificate check
    one = Payment(pk=999999, amount=Decimal("1000.00"))
    one.related_topup = TopUpRequest(
        pk=999998, amount=Decimal("1000.00"),
        student=StudentProfile(student_id="ci-09628 Ñ"),  # a matrícula with every trap
    )
    several = Payment(pk=999997, amount=Decimal("2000.00"))
    problems = []
    for label, payment, group in (("un alumno", one, False), ("varios alumnos", several, True)):
        try:
            control = new_control_number(payment)
            params = BanorteGateway.build_params(
                payment, config, mode=mode, control_number=control,
                billing=_DRY_RUN_BILLING, ip="203.0.113.10", group=group,
            )
            check_params(params)
            if certificate is not None:
                build_envelope(params, certificate, credential_offset=config.credential_offset)
        except Exception as exc:  # noqa: BLE001 (every failure is a finding)
            detail = str(exc) if isinstance(exc, LiveCheckoutNotConfigured) else (
                f"{type(exc).__name__}: {str(exc)[:150]}")
            problems.append(f"Prueba en seco ({label}): {detail}")
    return problems


class BanorteGateway(BaseGateway):
    name = "banorte"
    # A controlNumber may be sent to Payworks once; every attempt is a new Payment.
    reusable_checkout = False

    def start_checkout(self, payment, *, request=None, billing=None) -> CheckoutStart:
        from ..models import BanorteCheckout

        config = BanorteConfig.from_settings()
        live = bool(getattr(settings, "PAYMENTS_LIVE", False))
        missing = config.missing()
        if missing:
            if live:
                raise LiveCheckoutNotConfigured(
                    "PAYMENTS_LIVE=true requiere: " + ", ".join(missing)
                )
            return self._mock_checkout(payment)

        certificate = config.certificate()
        if certificate.is_expired():
            # Banorte rotates the key every March; an expired certificate means
            # the lightbox would answer AUT-10 for every parent.
            raise LiveCheckoutNotConfigured(
                f"El certificado de Banorte venció el {certificate.not_after:%Y-%m-%d}. "
                "Solicite el vigente a Banorte y actualice BANORTE_CERT."
            )

        mode = config.effective_mode()
        if mode == "PRD" and not billing:
            # Cybersource screens every real charge and Banorte requires the
            # cardholder's data (manual v1.8): without it the charge fails.
            raise CheckoutInputError(
                "Faltan los datos del titular de la tarjeta. Vuelva a abrir la recarga "
                "y complete el paso «Titular de la tarjeta»."
            )
        control_number = new_control_number(payment)
        ip = (request.META.get("REMOTE_ADDR", "") if request is not None else "") or ""
        params = self.build_params(payment, config, mode=mode, control_number=control_number,
                                   billing=billing, ip=ip)
        check_params(params)
        envelope, material = build_envelope(
            params, certificate, credential_offset=config.credential_offset
        )

        BanorteCheckout.objects.create(
            payment=payment,
            control_number=control_number,
            mode=mode,
            key_material=material.serialize(),
            cert_fingerprint=certificate.fingerprint,
        )
        logger.info(
            "banorte checkout opened payment=%s control=%s mode=%s",
            payment.pk,
            control_number,
            mode,
        )
        return CheckoutStart(
            kind="lightbox",
            params=envelope,
            env=config.lightbox_env,
            script_url=f"{config.script_base}/lightbox/checkoutV2.js",
            jquery_url=f"{config.script_base}/resources/js/jquery-3.3.1.js",
            control_number=control_number,
        )

    @staticmethod
    def build_params(payment, config: BanorteConfig, *, mode: str, control_number: str,
                     billing: dict | None = None, ip: str = "", group: bool | None = None) -> dict:
        """The Payworks variables (manual v1.8 p. 8), plus the cardholder's
        ``billTo*`` data Cybersource requires when the family gave it. Empty
        values are dropped by the serialiser; free text is folded to Banorte's
        allowed characters.

        ``group``: whether the payment is for several children; ``None`` asks
        the database (``check_banorte``'s dry run passes it, so it never reads)."""
        from ..billing import billto_params
        topup = getattr(payment, "related_topup", None)
        matricula = ""
        if topup is not None:
            matricula = getattr(topup.student, "student_id", "") or ""
        elif group if group is not None else (
                payment.pk is not None and payment.group_topups.exists()):
            # One card payment for several children (D3).
            matricula = "VARIOS"
        return {
            "merchantId": config.merchant_id,
            "name": config.user,
            "password": config.password,
            "mode": mode,
            "controlNumber": control_number,
            "terminalId": config.terminal_id,
            "amount": f"{payment.amount:.2f}",
            "merchantName": config.merchant_name,
            "merchantCity": config.merchant_city,
            "lang": "ES",
            # Searchable in MultiCobros as Referencia 1/2/3.
            "customerRef1": f"PAGO{payment.pk}",
            # Alfanumérico like controlNumber (manual v1.8 p. 10): a staff
            # code taken from an email («jose.jaime») or a matrícula with a
            # hyphen would make Banorte refuse the whole request.
            "customerRef2": re.sub(r"[^A-Za-z0-9]", "", clean_text(matricula, 64))[:16],
            "customerRef3": "CAFETERIA",
            **(billto_params(billing, ip=ip) if billing else {}),
        }

    @staticmethod
    def _mock_checkout(payment) -> CheckoutStart:
        """Local development without Banorte credentials: the /pago/simulado page."""
        frontend = (getattr(settings, "FRONTEND_URL", "") or "").rstrip("/")
        query = urlencode(
            {
                "order_id": payment.pk,
                "amount": f"{payment.amount:.2f}",
                "currency": payment.currency,
                "return_url": f"{RETURN_PATH}?payment_id={payment.pk}",
            }
        )
        return CheckoutStart(kind="redirect", url=f"{frontend}/pago/simulado?{query}")


# ── result ───────────────────────────────────────────────────

# Cleartext members of the lightbox callback worth keeping for support. They
# are informative only: anything that decides money comes from ``data``.
_OUTER_KEYS = (
    "status3D",
    "eci",
    "decision",
    "reasonCode",
    "bnteCode",
    "bnteText",
    "id",
    "message",
    "numeroControl",
)

_RESULT_FIELDS = {
    # decrypted key → (BanorteCheckout field, max length)
    "referencia": ("referencia", 20),
    "codigoAut": ("codigo_aut", 10),
    "resultadoAut": ("resultado_aut", 10),
    "codigoPayw": ("codigo_payw", 12),
    "texto": ("texto", 255),
    "bancoEmisor": ("banco_emisor", 40),
    "marcaTarjeta": ("marca_tarjeta", 40),
    "tipoTarjeta": ("tipo_tarjeta", 40),
    "fechaRspCte": ("fecha_rsp_cte", 30),
}


# Payworks answers that mean the merchant set-up is wrong (R: rejected, e.g.
# PAYW-3008 "terminal no existe"; E: Banorte internal error). Nothing reached
# the card issuer; the admins are emailed (``ops_alerts.alert_config_error``).
_CONFIG_ERROR_CODES = frozenset({"R", "E"})

# ``status3D`` codes that end an attempt at 3-D Secure, before Payworks: manual
# v1.8, Anexo D «Códigos de Estatus 3D Secure», pp. 38-39. Only 200 «se puede
# enviar a Payworks»; these come without the encrypted ``data`` (no Payworks
# result), so the card was never charged. Production 2026-12 saw 423, 451, 438
# and 102 arrive as ``onSuccess`` without ``data``; they sat pending for the
# 45-minute expiry. Each closes at once as a soft failure whose stage is the
# reason (``models.FAILURE_LABELS``). Any other code stays pending for a
# MultiCobros check, as before (the manual is less clear about those).
STATUS_3D_OUTCOMES = {
    # p. 38: «hubo un problema al momento de realizar la Autenticación con el
    # banco emisor … utilizar otra tarjeta de pago».
    "422": "auth_3ds",
    # p. 38: «la Autenticación no fue exitosa, no se debe enviar la transacción
    # a Payworks ya que el comprador no se pudo autenticar con éxito».
    "423": "auth_3ds",
    # p. 38: «Autenticación 3D Secure no fue completada. NO se debe enviar a
    # procesar la transacción al motor de pagos Payworks».
    "424": "auth_3ds",
    # p. 38: «Autenticación Inválida … definitivamente NO se debe enviar a
    # procesar la transacción a Payworks».
    "425": "auth_3ds",
    # p. 39: «Usuario excedió el tiempo de respuesta … en capturar la
    # información de 3D Secure».
    "499": "auth_3ds",
    # p. 38: «Tarjeta inválida. / Invalid card.»
    "102": "card_invalid",
    # p. 38: «La tarjeta está caducada o la fecha de vencimiento … no coincide».
    "202": "card_invalid",
    # p. 38: «Fecha de Expiración incorrecto, indica que el plástico esta vencido».
    "438": "card_invalid",
    # p. 39: «El valor de la variable NAME\\NOMBRE [… APELLIDO, PAIS, CIUDAD,
    # ESTADO, CALLE, CORREO, NUMERO_CELULAR, CODIGO_POSTAL, TIPO_TARJETA] es un
    # campo obligatorio». The wizard requires all of them, so the admins are
    # told too (``lightbox_error``): it may be our request.
    "451": "billing_incomplete",
}
# Kept for callers that name the code: the cardholder failed or abandoned the
# 3-D Secure challenge.
STATUS_3D_CANCELLED = "423"


@dataclass
class ResultOutcome:
    event: PaymentEvent
    fields: dict  # BanorteCheckout updates
    anomaly: str = ""  # why a result was NOT trusted (logged + stored)
    config_error: str = ""  # merchant set-up problem the admins must hear about
    # An error Banorte's window showed the family that we cannot classify:
    # the payment stays open, but the admins hear about it (once per message).
    lightbox_error: str = ""


def _short(value, limit) -> str:
    return str(value if value is not None else "")[:limit]


def interpret_result(checkout, browser_event: str, response: dict) -> ResultOutcome:
    """Turn a lightbox callback into a ``PaymentEvent``.

    Never raises for bad input: anything that does not decrypt and match is
    returned as ``pending`` with an ``anomaly`` so the payment stays open for a
    staff check instead of being credited or failed on untrusted data.
    """
    payment_id = checkout.payment_id
    response = response if isinstance(response, dict) else {}
    outer = {k: response[k] for k in _OUTER_KEYS if k in response}
    fields = {
        "event": _short(browser_event, 20),
        "status_3d": _short(response.get("status3D", ""), 10),
        "eci": _short(response.get("eci", ""), 5),
    }

    def pending(anomaly="", raw=None):
        if anomaly:
            fields["last_error"] = anomaly[:255]
        return ResultOutcome(
            PaymentEvent(payment_id, "pending", None, raw or {"banorte": outer}), fields, anomaly
        )

    data = response.get("data")
    if not data:
        status_3d = fields["status_3d"]
        if browser_event == "cancel":
            # Cancelled in the window: nothing was charged. Soft, so a late
            # approval still credits.
            return ResultOutcome(
                PaymentEvent(payment_id, "failed", None, {"banorte": outer}, stage="cancel"), fields
            )
        if browser_event == "error" and str(response.get("id")) == "4":
            # checkoutV2.js "_auth": Banorte rejected our envelope (AUT-10 —
            # wrong credentials, wrong or expired certificate). Nothing was charged.
            fields["last_error"] = "Banorte rechazó la autenticación del comercio (AUT-10)."
            return ResultOutcome(
                PaymentEvent(
                    payment_id, "failed", None, {"banorte": outer}, stage="create_checkout"
                ),
                fields,
                fields["last_error"],
                config_error="AUT-10: Banorte rechazó la autenticación del comercio "
                "(credenciales, certificado o terminal).",
            )
        message = _short(response.get("message") or "", 200)
        operation_error = browser_event == "error" and (
            str(response.get("id")) == "3" or message.lower().startswith("operationerror")
        )
        from ..models import is_params_error

        if operation_error and not is_params_error(message):
            # checkoutV2.js "operationError" that does NOT blame our request:
            # Banorte could not run the operation right now («Por el momento no
            # se pudo realizar la operación. Intente más tarde», 2026-12-07,
            # after the window sat open 35 minutes; the family's next attempt
            # was approved 15 s later). Temporary and on Banorte's side: closed
            # at once, soft (an approval would still be credited), and NOT a
            # set-up error. The admins are not emailed for the known text; an
            # unknown one reaches them once («error en la ventana de pago»), and
            # repeated failures trip the card success-rate alert.
            detail = message or "sin mensaje"
            known = "por el momento" in message.lower() or "intente" in message.lower()
            fields["last_error"] = _short(
                f"Banorte no pudo procesar la operación en ese momento: {detail}", 255
            )
            return ResultOutcome(
                PaymentEvent(
                    payment_id, "failed", None, {"banorte": outer}, stage="bank_unavailable"
                ),
                fields,
                lightbox_error="" if known else f"operationError sin clasificar: {detail}",
            )
        if operation_error:
            # checkoutV2.js "operationError": Banorte refused the request we
            # built («Revise parámetros de envío…») before charging the card.
            # Our set-up, never the family's card (32 attempts, 0 charges, on
            # 2026-12-03/04): closed at once as «Error de configuración» so the
            # family is told no charge was made, and the admins are alerted on
            # the first attempt. Soft, so an approval for this control number
            # would still be credited.
            detail = message or "Revise parámetros de envío."
            fields["last_error"] = _short(f"Banorte rechazó los datos del pago: {detail}", 255)
            return ResultOutcome(
                PaymentEvent(
                    payment_id, "failed", None, {"banorte": outer}, stage="create_checkout"
                ),
                fields,
                fields["last_error"],
                config_error=f"Banorte rechazó los datos del pago (operationError): {detail}",
            )
        stage_3d = STATUS_3D_OUTCOMES.get(status_3d)
        if stage_3d:
            # 3-D Secure stopped it before Payworks (see STATUS_3D_OUTCOMES):
            # closed at once instead of waiting 45 minutes, soft so a genuine
            # approval for this control number would still be credited.
            from ..models import FAILURE_LABELS

            fields["last_error"] = _short(
                f"{FAILURE_LABELS[stage_3d]} (status3D {status_3d}); no se envió a Payworks.", 255
            )
            return ResultOutcome(
                PaymentEvent(payment_id, "failed", None, {"banorte": outer}, stage=stage_3d),
                fields,
                lightbox_error=(
                    f"status3D {status_3d}: Banorte pidió datos del titular que no recibió"
                    if stage_3d == "billing_incomplete"
                    else ""
                ),
            )
        if browser_event == "error":
            fields["last_error"] = message or "Error en la ventana de pago."
            # An error we cannot classify: the payment stays open (an answer may
            # still come), but the admins hear about it on the first attempt.
            return ResultOutcome(
                PaymentEvent(payment_id, "pending", None, {"banorte": outer}),
                fields,
                lightbox_error=(
                    f"id {_short(response.get('id', ''), 10) or '?'}: "
                    f"{message or 'sin mensaje'}"
                ),
            )
        if browser_event == "success":
            # "Success" without the encrypted result and with a 3-D Secure
            # status STATUS_3D_OUTCOMES does not name: nothing to trust, so it
            # stays pending for a MultiCobros check.
            shown = status_3d or "vacío"
            return pending(
                f"Banorte reportó éxito sin resultado cifrado (status3D {shown}); "
                "revise la operación en MultiCobros."
            )
        return pending()

    if not checkout.key_material:
        return pending("La operación ya estaba cerrada; se ignoró un resultado tardío.")
    try:
        material = KeyMaterial.deserialize(checkout.key_material)
        result = decrypt_result(material, str(data))
    except BanorteCryptoError as exc:
        return pending(f"Resultado no confiable: {exc}")

    raw = {"banorte": outer, "payworks": result}
    if str(result.get("numeroControl", "")) != checkout.control_number:
        return pending("Resultado no confiable: el número de control no coincide.", raw)
    merchant_id = (getattr(settings, "BANORTE_MERCHANT_ID", "") or "").strip()
    if merchant_id and str(result.get("idAfiliacion", "")).strip() != merchant_id:
        return pending("Resultado no confiable: la afiliación no coincide.", raw)

    code = str(result.get("resultadoPayw", "")).strip().upper()[:1]
    fields["resultado_payw"] = code
    for source, (target, limit) in _RESULT_FIELDS.items():
        if result.get(source) not in (None, ""):
            fields[target] = _short(result[source], limit)
    reference = fields.get("referencia", "")

    if code == "A":
        if not reference.isdigit():
            return pending("Aprobación sin referencia Payworks válida.", raw)
        if not checkout.is_live and getattr(settings, "PAYMENTS_LIVE", False):
            # A simulated (AUT/RND) approval must never become real wallet money.
            return pending(
                f"Aprobación simulada (modo {checkout.mode}) con PAYMENTS_LIVE=true.", raw
            )
        return ResultOutcome(
            PaymentEvent(payment_id, "success", checkout.control_number, raw, reference=reference),
            fields,
        )
    if code == "T":
        return ResultOutcome(
            PaymentEvent(
                payment_id,
                "failed",
                checkout.control_number,
                raw,
                stage="bank_timeout",
                reference=reference,
            ),
            fields,
        )
    if code in _FINAL_FAILURES:
        from ..models import is_amex

        config_error = ""
        # The afiliación takes Visa and Mastercard only: Payworks rejecting an
        # American Express card is the family's card (shown to them as «Tarjeta
        # no aceptada»), not a merchant set-up problem to alarm the admins about.
        if code in _CONFIG_ERROR_CODES and not is_amex(fields.get("marca_tarjeta")):
            detail = " ".join(
                part for part in (fields.get("codigo_payw", ""), fields.get("texto", "")) if part
            )
            config_error = f"Payworks {code}: {detail or 'sin detalle'}"
        return ResultOutcome(
            PaymentEvent(payment_id, "failed", checkout.control_number, raw, reference=reference),
            fields,
            config_error=config_error,
        )
    return pending(f'Resultado Payworks desconocido: {code or "vacío"}.', raw)
