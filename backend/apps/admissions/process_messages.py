"""
admissions/process_messages.py — what the Expediente sends to a family.

Each action returns ``{sent, channel, whatsapp_text, whatsapp_url, link,
sent_to, sent_at}``: ``channel='email'`` when the email went out, otherwise
``'whatsapp'`` (the office copies ``whatsapp_text`` or opens ``whatsapp_url``).
Most «Informes» arrive by WhatsApp, so the text is always returned.

Wording comes from editable templates (``SiteSettings.tpl_process``, a
``{key: text}`` dict; an empty key uses ``DEFAULTS``). Placeholders are a
closed list per template and are substituted by hand (no ``str.format``), so a
template can never reach attributes or indexes.

Owner points 2026-12-01:

* B6: before sending, the office sees this family's message (``draft``, the
  GET of the action) and may edit it; the edited text goes to this family
  only (the template is unchanged) and the history keeps what was sent. The
  links stay the app's: ``{liga}`` (and ``{vence}``) are filled in when the
  message goes out, and a text without ``{liga}`` gets the link line added.
* B7: the «Aceptado» result reminds the 15-day payment term («para poder
  respetar la promoción asignada» with an active beca or descuento, «para
  asegurar su lugar» without) and carries the «Subir documentación» button.
* B8: an internal copy («Alumno aceptado» / «Nuevo inscrito») to the school
  addresses of Ajustes › «Avisos de nuevos inscritos». Never a family link.
* B9: «Enviar liga para subir documentos» (``send-documents-link``).
* F1: names with capitals in every greeting; F2: the exam-date message says
  when the results come (a paragraph whose optional value is empty is left
  out).
"""

from __future__ import annotations

import re
import string
from dataclasses import dataclass, field
from datetime import timedelta
from urllib.parse import quote

from django.conf import settings
from django.utils import timezone
from rest_framework.exceptions import ValidationError

from apps.core.audit import record
from apps.core.names import name_case

from .models import PreRegistration, Registration
from .process import (
    CASE_CONTEXT,
    PAYMENT_TERM_DAYS,
    CaseConflict,
    case_registration,
    check_ficha_link,
    documents_state,
    ficha_link_gate,
    lead_token,
    stage_label,
)
from .services import ADM_REASON

SCHOOL = "Colegio Interlaken"

# ── templates ─────────────────────────────────────────────────────────────
COMMON = ("alumno", "tutor", "grado", "nivel", "ciclo", "colegio", "telefono")
ACCEPTED = COMMON + ("fecha_resultados", "fecha_limite", "liga", "vence")
PLACEHOLDERS: dict[str, tuple[str, ...]] = {
    "costs": COMMON + ("liga",),
    "visit_link": COMMON + ("liga",),
    "ficha_link": COMMON + ("liga", "vence"),
    "documents_link": COMMON + ("liga", "vence", "faltantes"),
    "exam_date": COMMON + ("fecha", "fecha_resultados"),
    "exam_result_accepted": ACCEPTED,
    "exam_result_accepted_beca": ACCEPTED,
    "exam_result_not_accepted": COMMON,
}
# The link the app makes when the message goes out: kept as written in a draft.
LINK_KEYS = ("liga", "vence")
# A paragraph that uses one of these with no value is left out of the message.
OPTIONAL = ("liga", "vence", "fecha_resultados", "faltantes", "fecha_limite")
LABELS = {
    "costs": "Cuotas por nivel",
    "visit_link": "Liga para agendar la visita guiada",
    "ficha_link": "Liga de la ficha de inscripción",
    "documents_link": "Liga para subir documentos",
    "exam_date": "Fecha del examen",
    "exam_result_accepted": "Resultado: aceptado (sin beca ni descuento)",
    "exam_result_accepted_beca": "Resultado: aceptado (con beca o descuento)",
    "exam_result_not_accepted": "Resultado: no aceptado",
}
# What the office should know about a template (Ajustes → «Mensajes del expediente»).
HINTS = {
    "exam_result_accepted": (
        "Se envía con «Enviar resultado» cuando el alumno no tiene beca ni descuento activo. "
        "{liga} es el enlace personal para subir la documentación (en el correo, el botón «Subir "
        "documentación»); si la familia todavía no envía su ficha, va la liga de la ficha. Si "
        "quita {liga}, el enlace se agrega al final. {fecha_limite} es la fecha 15 días después "
        "del envío."
    ),
    "exam_result_accepted_beca": (
        "Igual que el anterior, cuando el alumno tiene una beca o un descuento activo."
    ),
    "ficha_link": (
        "Para enviar o volver a enviar la ficha de inscripción (por ejemplo, si el enlace "
        "venció). Se envía cuando la familia decide inscribirse, después de la visita guiada."
    ),
    "documents_link": (
        "Se envía con «Enviar liga para subir documentos» cuando la familia ya envió la ficha. "
        "{faltantes} es la lista de lo que falta (el párrafo no se envía si no falta nada)."
    ),
    "exam_date": (
        "{fecha_resultados} es la entrega de resultados: si el expediente no la tiene, ese "
        "párrafo no se envía."
    ),
}
_PAY = (
    "Recuerde que debe cubrir el costo de inscripción y gastos administrativos durante los "
    "próximos 15 días "
)
_CONGRATS = (
    "¡Felicidades, {tutor}! {alumno} fue aceptado/a en el {colegio} para cursar {grado} en el "
    "ciclo {ciclo}."
)
_DOCS = "Puede subir la documentación de {alumno} en este enlace personal: {liga}"
DEFAULTS = {
    "costs": (
        "Hola {tutor}, gracias por su interés en el {colegio}. Le compartimos las cuotas de {nivel}: {liga}\n\n"
        "Con gusto le agendamos una visita guiada para que conozca el colegio."
    ),
    "visit_link": (
        "Hola {tutor}, le invitamos a una visita guiada por el {colegio}. Elija el día y la hora "
        "que mejor le acomoden en este enlace: {liga}"
    ),
    "ficha_link": (
        "Hola {tutor}, para continuar con la admisión de {alumno} le pedimos llenar la ficha de "
        "inscripción en este enlace personal: {liga}\n\n"
        "El enlace vence el {vence}. Si tiene dudas, con gusto le ayudamos."
    ),
    "documents_link": (
        "Hola {tutor}, en este enlace personal puede subir la documentación de {alumno} para su "
        "inscripción: {liga}\n\nNos falta recibir:\n{faltantes}\n\n"
        "El enlace es de un solo uso y vence el {vence}."
    ),
    "exam_date": (
        "Hola {tutor}, el examen de admisión de {alumno} para {grado} quedó agendado para el {fecha}.\n\n"
        "Los resultados se entregan el {fecha_resultados}.\n\n"
        "Si necesita cambiar la fecha, avísenos por este medio."
    ),
    "exam_result_accepted": (f"{_CONGRATS}\n\n{_PAY}para asegurar su lugar.\n\n{_DOCS}"),
    "exam_result_accepted_beca": (
        f"{_CONGRATS}\n\n{_PAY}para poder respetar la promoción asignada.\n\n{_DOCS}"
    ),
    "exam_result_not_accepted": (
        "Hola {tutor}, gracias por la confianza en el {colegio}. Después de revisar el examen de "
        "admisión de {alumno}, por ahora no nos es posible ofrecerle un lugar en {grado}.\n\n"
        "Con gusto le atendemos si desea comentar el resultado."
    ),
}
MAX_TEMPLATE = 2000
# The longest message the office may send after editing it (B6).
MAX_MESSAGE = 3000
# Added when a message (a template or the office's edit) has no {liga}: the
# family always gets the link the action is for.
LINK_LINES = {
    "costs": "Las cuotas: {liga}",
    "visit": "Agende su visita en este enlace: {liga}",
    "ficha": (
        "Para continuar con la inscripción, llene la ficha de inscripción en este enlace "
        "personal: {liga} (vence el {vence})."
    ),
    "documents": _DOCS,
}
# «Aceptado» before the family sent its ficha (rare since the ficha comes
# before the exam): the ficha link instead of the documents one.
FICHA_FIRST = (
    "Para continuar con la inscripción, llene la ficha de inscripción en este enlace personal: "
    "{liga} (vence el {vence}). Al terminarla podrá subir la documentación."
)
CTA = {
    "costs": "Ver las cuotas",
    "visit": "Agendar visita",
    "ficha": "Llenar la ficha de inscripción",
    "documents": "Subir documentos",
}
# How the history shows a family's link (a single-use token never goes there).
LINK_MASK = "[liga personal]"


def _parse(text: str):
    return list(string.Formatter().parse(text))


def template_errors(key: str, text: str, *, limit: int = MAX_TEMPLATE) -> list[str]:
    allowed = PLACEHOLDERS[key]
    hint = "Use solo " + ", ".join("{" + p + "}" for p in allowed) + "."
    if len(text) > limit:
        return [f"El texto no puede pasar de {limit} caracteres."]
    try:
        parts = _parse(text)
    except ValueError:
        return ["Revise las llaves { }: hay una sin cerrar. " + hint]
    for _literal, name, spec, conversion in parts:
        if name is None:
            continue
        if name not in allowed or spec or conversion:
            return [f"«{{{name}}}» no es un dato disponible. " + hint]
    return []


def stored_templates() -> dict:
    from apps.content.models import SiteSettings

    data = SiteSettings.load().tpl_process
    return data if isinstance(data, dict) else {}


def template_text(key: str) -> str:
    text = stored_templates().get(key)
    return text if isinstance(text, str) and text.strip() else DEFAULTS[key]


def render(text: str, values: dict) -> str:
    """Substitute ``{name}`` from ``values``; anything unknown is kept as written."""
    try:
        parts = _parse(text)
    except ValueError:
        return text
    out = []
    for literal, name, spec, conversion in parts:
        out.append(literal)
        if name is None:
            continue
        if name in values and not spec and not conversion:
            out.append(str(values[name] or ""))
        else:
            out.append("{" + name + "}")
    return "".join(out)


def _names(text: str) -> set[str]:
    try:
        return {name for _l, name, _s, _c in _parse(text) if name is not None}
    except ValueError:
        return set()


def without_empty(text: str, values: dict, *, keep=()) -> str:
    """``text`` minus the paragraphs whose optional placeholder has no value
    (``keep``: placeholders filled in later, left as written)."""
    empty = {n for n in OPTIONAL if n not in keep and n in values and not values[n]}
    if not empty:
        return text
    paragraphs = [p for p in text.split("\n\n") if not (_names(p) & empty)]
    return "\n\n".join(paragraphs)


def render_message(text: str, values: dict, *, keep=()) -> str:
    """The message as the family reads it: empty optional paragraphs out, values in."""
    return render(without_empty(text, values, keep=keep), values)


def clean_text(value) -> str:
    """The office's edited message (B6): plain text, ``\\n`` line breaks, no
    control characters, at most one blank line between paragraphs."""
    text = str(value or "").replace("\r\n", "\n").replace("\r", "\n")
    text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def save_templates(data: dict, actor) -> dict:
    """``{key: text}``; ``''`` restores the built-in text. Raises ``ValidationError``."""
    from apps.content.models import SiteSettings

    errors = {}
    clean = {}
    for key, value in (data or {}).items():
        if key not in DEFAULTS:
            errors[key] = ["Plantilla desconocida."]
            continue
        text = str(value or "").strip()
        problems = template_errors(key, text) if text else []
        if problems:
            errors[key] = problems
        else:
            clean[key] = text
    if errors:
        raise ValidationError(errors)
    s = SiteSettings.load()
    current = dict(s.tpl_process or {}) if isinstance(s.tpl_process, dict) else {}
    changed = [k for k, v in clean.items() if (current.get(k) or "") != v]
    for key, text in clean.items():
        if text:
            current[key] = text
        else:
            current.pop(key, None)
    s.tpl_process = current
    s.save()
    if changed:
        record(
            "update",
            s,
            {"tpl_process": sorted(changed)},
            actor=actor,
            context="admissions: plantillas del expediente",
        )
    return templates_payload()


def templates_payload() -> dict:
    stored = stored_templates()
    return {
        "templates": {k: template_text(k) for k in DEFAULTS},
        "customized": sorted(
            k for k in DEFAULTS if isinstance(stored.get(k), str) and stored[k].strip()
        ),
        "defaults": dict(DEFAULTS),
        "placeholders": {k: ["{" + p + "}" for p in v] for k, v in PLACEHOLDERS.items()},
        "labels": dict(LABELS),
        "hints": dict(HINTS),
    }


# ── values ────────────────────────────────────────────────────────────────
WEEKDAYS = ("lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo")


def when_text(dt) -> str:
    """«lunes 7 de diciembre de 2026 a las 9:00» (school time)."""
    if not dt:
        return ""
    from apps.portal.emailing import long_date

    local = timezone.localtime(dt)
    return f"{WEEKDAYS[local.weekday()]} {long_date(local.date())} a las {local.hour}:{local:%M}"


def child_name(lead) -> str:
    return name_case(f"{lead.child_first_name} {lead.child_last_name}")


def base_values(lead) -> dict:
    from apps.content.models import SiteSettings

    from .ficha_schema import level_label

    return {
        "alumno": child_name(lead),
        "tutor": name_case(lead.parent_name),
        "grado": lead.grade_applying,
        "nivel": level_label(lead.level) or lead.level,
        "ciclo": lead.cycle,
        "colegio": SCHOOL,
        "telefono": SiteSettings.load().phone_display,
    }


def whatsapp_url(phone: str, text: str) -> str:
    """wa.me link with the text ready; '' without a 10-digit number."""
    from .process import phone_key

    key = phone_key(phone)
    if not key:
        return ""
    return f"https://wa.me/52{key}?text={quote(text)}"


def public_base() -> str:
    return (getattr(settings, "BACKEND_URL", "") or settings.FRONTEND_URL or "").rstrip("/")


def cuotas_url(level: str) -> str:
    return f"{public_base()}/api/v1/admissions/cuotas/{level or 'todos'}.pdf"


def visit_booking_url(lead) -> str:
    return (
        f"{(settings.FRONTEND_URL or '').rstrip('/')}/agendar-visita?lead={quote(lead_token(lead))}"
    )


def has_active_discount(lead) -> bool:
    return any(d.voided_at is None for d in lead.discounts.all())


def payment_deadline_text(start=None) -> str:
    """The date 15 days after ``start`` (default: now), «15 de diciembre de 2026»."""
    from apps.portal.emailing import long_date

    start = start or timezone.now()
    return long_date(timezone.localtime(start).date() + timedelta(days=PAYMENT_TERM_DAYS))


def missing_list(reg) -> str:
    """«• Acta de nacimiento» lines of what the ficha's level still misses."""
    from .pipeline import checklist

    return "\n".join(f"• {m}" for m in checklist(reg)["missing"])


# ── delivery ──────────────────────────────────────────────────────────────
@dataclass
class Message:
    key: str
    subject: str
    title: str
    text: str
    link: str = ""
    cta_label: str = ""
    attachment: tuple[str, bytes, str] | None = None
    tone: str = "brand"


@dataclass
class Draft:
    """A message before it goes out: ``text`` has this family's data, with
    ``{liga}`` / ``{vence}`` still to fill in when the app makes the link."""

    key: str
    text: str
    values: dict
    link_kind: str = ""  # costs | visit | ficha | documents | ''
    link: str = ""  # costs and visit: known before sending (B11)
    subject: str = ""
    title: str = ""
    tone: str = "brand"
    registration: Registration | None = None
    extra: dict = field(default_factory=dict)

    @property
    def cta_label(self) -> str:
        if self.key.startswith("exam_result_accepted") and self.link_kind == "documents":
            return "Subir documentación"
        return CTA.get(self.link_kind, "")

    def as_dict(self) -> dict:
        return {
            "key": self.key,
            "label": LABELS[self.key],
            "text": self.text,
            "link": self.link,
            "link_kind": self.link_kind,
            "cta_label": self.cta_label,
            "max_length": MAX_MESSAGE,
            "placeholders": ["{" + p + "}" for p in PLACEHOLDERS[self.key]],
        }


def resolve_channel(lead, requested) -> str:
    if requested in (None, ""):
        return "email" if lead.parent_email else "whatsapp"
    if requested not in ("email", "whatsapp"):
        raise ValidationError({"channel": ["Elija «email» o «whatsapp»."]})
    if requested == "email" and not lead.parent_email:
        raise ValidationError({"channel": ["El expediente no tiene correo: envíelo por WhatsApp."]})
    return requested


def without_link(paragraph: str, link: str) -> str:
    text = paragraph.replace(link, "")
    text = re.sub(r"\s*:\s+\(", " (", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    return text.rstrip(" :")


def message_content(msg: Message):
    """The ``EmailContent`` of an Expediente message (pure; render_emails previews it)."""
    from apps.portal.emailing import EmailContent

    paragraphs = [p.strip() for p in msg.text.split("\n\n") if p.strip()]
    if msg.link and msg.cta_label:
        # The link is the button: «…enlace personal: <liga> (vence el …).» reads
        # «…enlace personal (vence el …).» above it.
        paragraphs = [without_link(p, msg.link) for p in paragraphs]
        paragraphs = [p for p in paragraphs if p]
    return EmailContent(
        category="Admisiones",
        tone=msg.tone,
        title=msg.title,
        intro=paragraphs[0] if paragraphs else "",
        paragraphs=paragraphs[1:],
        cta_label=msg.cta_label if msg.link else "",
        cta_url=msg.link if msg.cta_label else "",
        signoff="Equipo de Admisiones",
        reason=ADM_REASON,
    )


def send_email_message(lead, msg: Message) -> bool:
    """Branded email (the template text is the plain part, verbatim). Fail-soft."""
    import logging

    from apps.portal.services import build_email

    content = message_content(msg)
    try:
        email = build_email(
            msg.subject,
            msg.text,
            [lead.parent_email],
            reply_to=settings.ADMISSIONS_EMAIL,
            content=content,
            text_from_content=False,
        )
        if msg.attachment:
            email.attach(*msg.attachment)
        return bool(email.send(fail_silently=False))
    except Exception as exc:  # mail must never break the action
        logging.getLogger(__name__).error(
            "Expediente email failed (%s → %s): %s", msg.key, lead.parent_email, exc
        )
        return False


def history_text(text: str, link: str) -> str:
    """The sent text for the history: the family's link masked."""
    return text.replace(link, LINK_MASK) if link else text


def deliver(
    lead,
    msg: Message,
    *,
    channel,
    stamp: str | None,
    actor,
    extra: dict | None = None,
    also_stamp: tuple[str, ...] = (),
    edited: bool = False,
) -> dict:
    """Send ``msg`` and, once it went out (WhatsApp is always «out»), stamp
    ``stamp`` and ``also_stamp`` (the «Aceptado» result may also send the ficha)."""
    sent = send_email_message(lead, msg) if channel == "email" else False
    now = timezone.now()
    stamps = [s for s in (stamp, *also_stamp) if s]
    if (channel == "whatsapp" or sent) and stamps:
        for name in stamps:
            setattr(lead, name, now)
        lead.save(update_fields=[*stamps, "updated_at"])
    changes = {"sent": msg.key, "channel": channel, "email_sent": sent, **(extra or {})}
    # The history keeps what was sent (B6); the link stays out of it.
    changes["text"] = history_text(msg.text, msg.link)
    if edited:
        changes["edited"] = True
    record(
        "update",
        lead,
        changes,
        actor=actor,
        context=f"{CASE_CONTEXT}: envío ({LABELS[msg.key].lower()})",
    )
    return {
        "sent": sent,
        "channel": "email" if sent else "whatsapp",
        "whatsapp_text": msg.text,
        "whatsapp_url": whatsapp_url(lead.parent_phone, msg.text),
        "link": msg.link,
        "sent_to": lead.parent_email if sent else "",
        "sent_at": getattr(lead, stamp) if stamp else now,
        "edited": edited,
    }


def _ensure_not_closed(lead):
    if lead.stage in (PreRegistration.Stage.CERRADO, PreRegistration.Stage.INSCRITO):
        raise CaseConflict(f"El expediente está «{stage_label(lead.stage)}».", code=lead.stage)


def _draft_text(template: str, values: dict, link_kind: str) -> str:
    """The template with this family's data; the link placeholders stay for
    the send. Without a link (``link_kind=''``) the paragraphs that carry it go."""
    if link_kind:
        if "{liga}" not in template:
            template = f"{template.rstrip()}\n\n{LINK_LINES[link_kind]}"
        return render_message(template, values, keep=LINK_KEYS)
    return render_message(template, values | {"liga": "", "vence": ""})


def finish_text(draft: Draft, edited: str, link_values: dict) -> str:
    """The message that goes out: the office's edit (or the draft), the link
    line added when the text lost ``{liga}``, every value filled in."""
    text = edited or draft.text
    if draft.link_kind and "{liga}" not in text:
        text = f"{text.rstrip()}\n\n{LINK_LINES[draft.link_kind]}"
    values = draft.values | link_values
    if not draft.link_kind:
        values |= {"liga": "", "vence": ""}
    return render_message(text, values)


def check_edit(draft: Draft, text) -> str:
    """The office's edited text, cleaned, or ``''`` when it did not edit.
    Raises ``ValidationError`` for an unknown placeholder or a text too long."""
    if text in (None, ""):
        return ""
    cleaned = clean_text(text)
    if not cleaned:
        raise ValidationError({"text": ["El mensaje no puede quedar vacío."]})
    problems = template_errors(draft.key, cleaned, limit=MAX_MESSAGE)
    if problems:
        raise ValidationError({"text": problems})
    return "" if cleaned == draft.text.strip() else cleaned


# ── the drafts (no side effects: the GET of an action) ────────────────────
def draft_costs(lead) -> Draft:
    from .cuotas_pdf import LEVELS

    # A13: like the visit link, the fees go to prospects only: a closed case
    # (the family said no) or an enrolled one is refused before any send. The
    # staff «Cuotas (PDF)» preview in the case header stays available.
    _ensure_not_closed(lead)
    level = lead.level if lead.level in LEVELS else "todos"
    values = base_values(lead)
    nivel = values["nivel"] or "admisión"
    return Draft(
        "costs",
        _draft_text(template_text("costs"), values, "costs"),
        values,
        link_kind="costs",
        link=cuotas_url(level),
        subject=f"Cuotas de {nivel}: {SCHOOL}",
        title=f"Cuotas de {nivel}",
        extra={"level": level},
    )


def draft_visit_link(lead) -> Draft:
    _ensure_not_closed(lead)
    values = base_values(lead)
    return Draft(
        "visit_link",
        _draft_text(template_text("visit_link"), values, "visit"),
        values,
        link_kind="visit",
        link=visit_booking_url(lead),
        subject=f"Agende su visita guiada al {SCHOOL}",
        title="Le invitamos a una visita guiada",
    )


def draft_ficha_link(lead) -> Draft:
    # The gate first: a 409 says why before any channel question.
    check_ficha_link(lead)
    values = base_values(lead)
    return Draft(
        "ficha_link",
        _draft_text(template_text("ficha_link"), values, "ficha"),
        values,
        link_kind="ficha",
        # D13: subjects carry no names; the school's text (the body) names the child.
        subject="Ficha de inscripción",
        title="Ficha de inscripción",
    )


MSG_NO_FICHA = (
    "La familia todavía no tiene ficha de inscripción. Envíe primero la liga de la ficha: al "
    "terminarla, la familia pasa a subir sus documentos."
)
MSG_FICHA_DRAFT = (
    "La familia todavía no envía la ficha. La liga de la ficha sigue vigente: al terminarla, "
    "la familia pasa a subir sus documentos. Use «Enviar liga de la ficha» si necesita una nueva."
)


def documents_registration(lead) -> Registration:
    """The sent ficha whose documents page the link opens, or ``CaseConflict``.

    The ficha and the documents page share the family's single-use link: a
    documents link for a ficha still in draft would cancel the ficha link the
    family has, so a draft is refused (``ficha_pending``)."""
    if lead.stage == PreRegistration.Stage.CERRADO:
        raise CaseConflict(f"El expediente está «{stage_label(lead.stage)}».", code="cerrado")
    reg = case_registration(lead)
    if reg is None:
        raise CaseConflict(MSG_NO_FICHA, code="no_ficha")
    if reg.status == Registration.Status.DRAFT:
        raise CaseConflict(MSG_FICHA_DRAFT, code="ficha_pending")
    return reg


def draft_documents_link(lead) -> Draft:
    reg = documents_registration(lead)
    values = base_values(lead) | {"faltantes": missing_list(reg)}
    return Draft(
        "documents_link",
        _draft_text(template_text("documents_link"), values, "documents"),
        values,
        link_kind="documents",
        subject="Documentos para la inscripción",
        title="Documentos para la inscripción",
        tone="brand",
        registration=reg,
    )


def draft_exam_date(lead) -> Draft:
    _ensure_not_closed(lead)
    if not lead.exam_at:
        raise ValidationError({"exam_at": ["Agende primero la fecha del examen."]})
    values = base_values(lead) | {
        "fecha": when_text(lead.exam_at),
        "fecha_resultados": when_text(lead.exam_results_at),
    }
    return Draft(
        "exam_date",
        _draft_text(template_text("exam_date"), values, ""),
        values,
        subject="Fecha del examen de admisión",
        title="Fecha del examen de admisión",
    )


def accepted_link_kind(lead) -> tuple[str, Registration | None]:
    """The link an «Aceptado» result carries: ``documents`` (the ficha was
    sent and documents are still missing), ``ficha`` (no ficha sent yet and
    the link may go out) or ``''`` (nothing to ask: documents complete or
    dispensed, or a closed or enrolled case)."""
    if lead.stage in (PreRegistration.Stage.CERRADO, PreRegistration.Stage.INSCRITO):
        return "", None
    reg = case_registration(lead)
    if reg is None or reg.status == Registration.Status.DRAFT:
        return ("ficha" if ficha_link_gate(lead)["allowed"] else ""), reg
    state = documents_state(lead, reg)["state"]
    return ("" if state in ("complete", "waived") else "documents"), reg


def draft_exam_result(lead) -> Draft:
    R = PreRegistration.ExamResult
    if lead.exam_result not in (R.ACEPTADO, R.NO_ACEPTADO):
        raise ValidationError({"result": ["Registre primero el resultado del examen."]})
    accepted = lead.exam_result == R.ACEPTADO
    values = base_values(lead) | {"fecha_resultados": when_text(lead.exam_results_at)}
    common = {
        "subject": "Resultado del examen de admisión",
        "title": "Resultado del examen de admisión",
    }
    if not accepted:
        key = "exam_result_not_accepted"
        return Draft(
            key, _draft_text(template_text(key), values, ""), values, tone="neutral", **common
        )
    key = "exam_result_accepted_beca" if has_active_discount(lead) else "exam_result_accepted"
    values |= {"fecha_limite": payment_deadline_text()}
    kind, reg = accepted_link_kind(lead)
    template = template_text(key)
    if kind == "ficha":
        # The template's link paragraph is about documents: the ficha comes first.
        kept = [p for p in template.split("\n\n") if "{liga}" not in p]
        template = "\n\n".join([*kept, FICHA_FIRST])
    return Draft(
        key,
        _draft_text(template, values, kind),
        values,
        link_kind=kind,
        tone="success",
        registration=reg,
        **common,
    )


DRAFTS = {
    "send-costs": draft_costs,
    "send-visit-link": draft_visit_link,
    "send-ficha-link": draft_ficha_link,
    "send-documents-link": draft_documents_link,
    "send-exam-date": draft_exam_date,
    "send-exam-result": draft_exam_result,
}


def draft_for(action: str, lead) -> Draft:
    return DRAFTS[action](lead)


# ── the actions ───────────────────────────────────────────────────────────
def send_costs(lead, actor, *, channel=None, text=None, copy_to=None) -> dict:
    from .cuotas_pdf import LEVELS, render_cuotas_pdf

    draft = draft_costs(lead)
    edited = check_edit(draft, text)
    channel = resolve_channel(lead, channel)
    level = draft.extra["level"]
    attachment = None
    if channel == "email":
        pdf = render_cuotas_pdf([level] if level in LEVELS else list(LEVELS))
        attachment = (f"cuotas-{level}.pdf", pdf, "application/pdf")
    msg = Message(
        "costs",
        draft.subject,
        draft.title,
        finish_text(draft, edited, {"liga": draft.link}),
        link=draft.link,
        cta_label=draft.cta_label,
        attachment=attachment,
    )
    return deliver(
        lead, msg, channel=channel, stamp="costs_sent_at", actor=actor, edited=bool(edited)
    )


def send_visit_link(lead, actor, *, channel=None, text=None, copy_to=None) -> dict:
    draft = draft_visit_link(lead)
    edited = check_edit(draft, text)
    channel = resolve_channel(lead, channel)
    msg = Message(
        "visit_link",
        draft.subject,
        draft.title,
        finish_text(draft, edited, {"liga": draft.link}),
        link=draft.link,
        cta_label=draft.cta_label,
    )
    return deliver(
        lead, msg, channel=channel, stamp="visit_link_sent_at", actor=actor, edited=bool(edited)
    )


def issue_ficha_link(lead, actor) -> dict:
    """The invite (draft + fresh single-use token) for ``lead``, or a
    ``CaseConflict``: before the family decided to enrol (``not_ready``),
    closed, enrolled or already sent."""
    from .services import AlreadyApplied, invite_preregistration

    try:
        out = invite_preregistration(
            lead,
            actor,
            context=f"{CASE_CONTEXT}: liga de ficha",
            email=False,
        )
    except AlreadyApplied as exc:
        raise CaseConflict(f"La familia {exc}.", code="already_applied") from None
    lead.refresh_from_db()
    return out


def send_ficha_link(lead, actor, *, channel=None, text=None, copy_to=None) -> dict:
    """Reuses the invite (draft + single-use token). Open once the family
    decided to enrol (visit result «Asistió y llena ficha de inscripción», or
    the case in steps 3 to 6); refused for a closed or enrolled case. The
    email is this message (what the office saw and maybe edited), with the
    link as its button."""
    from apps.portal.emailing import long_date

    draft = draft_ficha_link(lead)
    edited = check_edit(draft, text)
    channel = resolve_channel(lead, channel)
    out = issue_ficha_link(lead, actor)
    reg = out["registration"]
    msg = Message(
        "ficha_link",
        draft.subject,
        draft.title,
        finish_text(draft, edited, {"liga": out["url"], "vence": long_date(reg.invite_expires_at)}),
        link=out["url"],
        cta_label=draft.cta_label,
    )
    result = deliver(
        lead,
        msg,
        channel=channel,
        stamp="ficha_link_sent_at",
        actor=actor,
        extra={"registration": reg.pk},
        edited=bool(edited),
    )
    return result | {"registration": reg.pk, "expires_at": reg.invite_expires_at}


def documents_link(reg) -> tuple[str, str]:
    """A fresh single-use link to the family's documents page (it cancels the
    previous one) and the date it expires."""
    from apps.portal.emailing import long_date

    from .pipeline import documents_upload_url
    from .tokens import issue_invite

    url = documents_upload_url(reg, issue_invite(reg))
    return url, long_date(reg.invite_expires_at)


def send_documents_link(lead, actor, *, channel=None, text=None, copy_to=None) -> dict:
    """B9: «Enviar liga para subir documentos», once the family sent its ficha."""
    draft = draft_documents_link(lead)
    edited = check_edit(draft, text)
    channel = resolve_channel(lead, channel)
    reg = draft.registration
    url, vence = documents_link(reg)
    msg = Message(
        "documents_link",
        draft.subject,
        draft.title,
        finish_text(draft, edited, {"liga": url, "vence": vence}),
        link=url,
        cta_label=draft.cta_label,
    )
    from .pipeline import checklist

    result = deliver(
        lead,
        msg,
        channel=channel,
        stamp=None,
        actor=actor,
        extra={"registration": reg.pk, "requested_docs": checklist(reg)["missing"]},
        edited=bool(edited),
    )
    return result | {"registration": reg.pk, "expires_at": reg.invite_expires_at}


def send_exam_date(lead, actor, *, channel=None, text=None, copy_to=None) -> dict:
    draft = draft_exam_date(lead)
    edited = check_edit(draft, text)
    channel = resolve_channel(lead, channel)
    msg = Message("exam_date", draft.subject, draft.title, finish_text(draft, edited, {}))
    return deliver(
        lead, msg, channel=channel, stamp="exam_date_sent_at", actor=actor, edited=bool(edited)
    )


def send_exam_result(lead, actor, *, channel=None, text=None, copy_to=None) -> dict:
    """The result. «Aceptado» reminds the 15-day payment term and carries the
    documents link («Subir documentación»), or the ficha link while the family
    has not sent its ficha (``ficha_link_sent_at`` is stamped too). An
    internal copy may go to the school addresses of ``copy_to`` (B8)."""
    from apps.portal.emailing import long_date

    draft = draft_exam_result(lead)
    edited = check_edit(draft, text)
    channel = resolve_channel(lead, channel)
    accepted = draft.key != "exam_result_not_accepted"
    copies = clean_copy_to(copy_to) if accepted else []
    link_values: dict = {}
    link = ""
    extra: dict = {}
    also_stamp: tuple[str, ...] = ()
    invite = None
    if draft.link_kind == "ficha":
        try:
            invite = issue_ficha_link(lead, actor)
        except CaseConflict:
            invite = None
        if invite is not None:
            reg = invite["registration"]
            link = invite["url"]
            link_values = {"liga": link, "vence": long_date(reg.invite_expires_at)}
            extra["registration"] = reg.pk
            also_stamp = ("ficha_link_sent_at",)
        else:
            draft.link_kind = ""
    elif draft.link_kind == "documents":
        link, vence = documents_link(draft.registration)
        link_values = {"liga": link, "vence": vence}
        extra["registration"] = draft.registration.pk
    msg = Message(
        draft.key,
        draft.subject,
        draft.title,
        finish_text(draft, edited, link_values),
        link=link,
        cta_label=draft.cta_label if link else "",
        tone=draft.tone,
    )
    out = deliver(
        lead,
        msg,
        channel=channel,
        stamp="exam_result_sent_at",
        actor=actor,
        extra=extra or None,
        also_stamp=also_stamp,
        edited=bool(edited),
    )
    if invite is not None:
        out |= {
            "registration": invite["registration"].pk,
            "expires_at": invite["registration"].invite_expires_at,
            "ficha_link_sent_at": lead.ficha_link_sent_at,
        }
    elif draft.link_kind == "documents":
        out |= {
            "registration": draft.registration.pk,
            "expires_at": draft.registration.invite_expires_at,
        }
    if copies:
        out["copy_sent_to"] = send_internal_notice(lead, copies, kind="aceptado", actor=actor)
    return out


ACTIONS = {
    "send-costs": send_costs,
    "send-visit-link": send_visit_link,
    "send-ficha-link": send_ficha_link,
    "send-documents-link": send_documents_link,
    "send-exam-date": send_exam_date,
    "send-exam-result": send_exam_result,
}


# ── B8: the internal copy («Avisos de nuevos inscritos») ──────────────────
NOTICE_GROUPS = (
    ("preescolar", "Preescolar"),
    ("primaria", "Primaria"),
    ("secundaria", "Secundaria"),
    ("direccion", "Dirección"),
)
NOTICE_REASON = (
    "Recibe este aviso interno porque su correo está en Ajustes › «Avisos de nuevos inscritos»."
)


def notice_settings() -> dict[str, list[str]]:
    """The saved addresses per group (always the four keys; a bad list reads empty)."""
    from apps.content.models import SiteSettings
    from apps.core.facturacion import clean_recipients

    saved = (
        SiteSettings.objects.filter(pk=1).values_list("enrolled_notice_emails", flat=True).first()
    )
    saved = saved if isinstance(saved, dict) else {}
    out = {}
    for key, _label in NOTICE_GROUPS:
        try:
            out[key] = clean_recipients(saved.get(key) or [])
        except ValueError:
            out[key] = []
    return out


def clean_notice_settings(value) -> dict[str, list[str]]:
    """Ajustes' value: ``{group: [address, …]}``, at most 5 per group. Raises ``ValueError``."""
    from apps.core.facturacion import clean_recipients

    if value in (None, ""):
        value = {}
    if not isinstance(value, dict):
        raise ValueError("Envíe los correos por sección.")
    known = {k for k, _ in NOTICE_GROUPS}
    unknown = set(value) - known
    if unknown:
        raise ValueError(f"Sección desconocida: {sorted(unknown)[0]}.")
    out = {}
    for key, label in NOTICE_GROUPS:
        try:
            out[key] = clean_recipients(value.get(key) or [])
        except ValueError as exc:
            raise ValueError(f"{label}: {exc}") from None
    return out


def notice_options(lead) -> list[dict]:
    """The school addresses the office may copy for this case: each once,
    pre-ticked when it is in the case's level or in «Dirección»."""
    saved = notice_settings()
    out: list[dict] = []
    seen: set[str] = set()
    for key, label in NOTICE_GROUPS:
        for email in saved[key]:
            if email in seen:
                continue
            seen.add(email)
            out.append(
                {
                    "email": email,
                    "group": key,
                    "group_label": label,
                    "preselected": key in (lead.level, "direccion"),
                }
            )
    return out


def clean_copy_to(emails) -> list[str]:
    """The ticked addresses, only from Ajustes' list (never a typed one)."""
    if not emails:
        return []
    allowed = {e for group in notice_settings().values() for e in group}
    chosen: list[str] = []
    for raw in emails:
        email = str(raw or "").strip().lower()
        if not email:
            continue
        if email not in allowed:
            raise ValidationError(
                {"copy_to": [f"«{email}» no está en Ajustes › «Avisos de nuevos inscritos»."]}
            )
        if email not in chosen:
            chosen.append(email)
    return chosen


def notice_content(lead, *, kind: str, student=None):
    """``(subject, EmailContent)`` of the internal notice. Only the case's
    school data: no family link, no family contact."""
    from apps.portal.emailing import EmailContent, long_date

    from .ficha_schema import level_label

    alumno = child_name(lead)
    head = "Nuevo inscrito" if kind == "inscrito" else "Alumno aceptado"
    # D13: the subject carries no name (inbox previews); the title names the child.
    subject = f"{head}: {lead.grade_applying}, ciclo {lead.cycle}"
    title = f"{head}: {alumno}, {lead.grade_applying}, ciclo {lead.cycle}"
    details = [
        ("Alumno", alumno),
        ("Grado", getattr(student, "grade", "") or lead.grade_applying),
        ("Ciclo escolar", lead.cycle),
        ("Nivel", level_label(lead.level) or lead.level),
    ]
    if student is not None:
        details.append(("Matrícula", getattr(student, "student_id", "") or ""))
        group = getattr(student, "group", "") or ""
        if group:
            details.append(("Grupo", group))
    details.append(
        ("Inscrito el" if kind == "inscrito" else "Aceptado el", long_date(timezone.localdate()))
    )
    content = EmailContent(
        category="Admisiones",
        tone="success",
        title=title,
        intro=(
            f"{alumno} quedó inscrito/a en {lead.grade_applying} para el ciclo {lead.cycle}."
            if kind == "inscrito"
            else f"{alumno} fue aceptado/a para cursar {lead.grade_applying} en el ciclo {lead.cycle}."
        ),
        details=[(k, v) for k, v in details if v],
        note="Aviso interno de Admisiones para las secciones del colegio.",
        signoff="Equipo de Admisiones",
        reason=NOTICE_REASON,
    )
    return subject, content


def send_internal_notice(lead, emails: list[str], *, kind: str, actor, student=None) -> list[str]:
    """B8: the internal copy to ``emails`` (school addresses), audited on the
    case. Fail-soft: returns the addresses it went to ([] when it failed)."""
    from apps.portal.services import send_email

    if not emails:
        return []
    subject, content = notice_content(lead, kind=kind, student=student)
    ok = send_email(subject, "", list(emails), reply_to=settings.ADMISSIONS_EMAIL, content=content)
    record(
        "update",
        lead,
        {"internal_copy": list(emails), "notice": kind, "email_sent": bool(ok)},
        actor=actor,
        context=f"{CASE_CONTEXT}: copia interna",
    )
    return list(emails) if ok else []
