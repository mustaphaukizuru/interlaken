"""Owner points 2026-12-01, WP3: the Expediente's messages and documents.

B6 every message editable before sending (the draft, the edit, the history),
B7 the «Aceptado» result (15-day payment reminder, «Subir documentación»),
B8 the internal copy of new enrolments (Ajustes › «Avisos de nuevos inscritos»),
B9 «Enviar liga para subir documentos», F1 names with capitals, F2 the results
date in the exam-date message and F3 «Fecha límite de pago».
"""

import datetime as dt
import re

import pytest
from django.core import mail
from django.urls import reverse
from django.utils import timezone

from apps.admissions import process, process_messages
from apps.admissions.models import PreRegistration, Registration
from apps.admissions.process_fixtures import (
    admitted,
    at_stage,
    deliver_documents,
    future,
    make_discount,
    make_lead,
    make_payment,
    make_registration,
    will_enrol,
)
from apps.content.models import SiteSettings
from apps.core.models import AuditLog
from apps.core.names import name_case

pytestmark = pytest.mark.django_db

Stage = PreRegistration.Stage
# A family link of any kind: the ficha, the documents page, the visit booking.
FAMILY_LINK = re.compile(r"token=|/pre-registro|/inscripcion/documentos|/agendar-visita")


@pytest.fixture(autouse=True)
def _mail(settings):
    settings.EMAIL_BACKEND = "django.core.mail.backends.locmem.EmailBackend"
    settings.FRONTEND_URL = "https://colegio.ejemplo.test"
    settings.BACKEND_URL = ""


def action(lead, name):
    return reverse("case-action", args=[lead.pk, name])


def audit_rows(lead):
    return AuditLog.objects.filter(object_type="admissions.preregistration", object_id=str(lead.pk))


def sent_case(**lead_kw):
    """Accepted, the ficha sent, documents still missing (the usual «Aceptado»)."""
    lead = admitted(make_lead(**lead_kw))
    reg = make_registration(lead, status=Registration.Status.SUBMITTED)
    return lead, reg


# ── F1: names with capitals ───────────────────────────────────────────────
@pytest.mark.parametrize(
    "typed,shown",
    [
        ("alexander de alba maya", "Alexander de Alba Maya"),
        ("PAOLA MAYA CABELLO", "Paola Maya Cabello"),
        ("maría josé del río y lópez", "María José del Río y López"),
        ("ana-lucía o'brien", "Ana-Lucía O'Brien"),
        ("De la Garza", "De la Garza"),
        ("Carlos McKenzie", "Carlos McKenzie"),  # the family's own capitals stay
        ("  luis   pérez  ", "Luis Pérez"),
        ("", ""),
    ],
)
def test_name_case(typed, shown):
    assert name_case(typed) == shown


def test_greetings_use_capitals_and_the_data_stays_as_typed(admin_client):
    lead = will_enrol(
        make_lead(
            parent_name="paola maya cabello",
            child_first_name="alexander",
            child_last_name="de alba maya",
        )
    )
    r = admin_client.post(action(lead, "send-ficha-link"), {"channel": "whatsapp"}, format="json")
    assert r.status_code == 200, r.data
    assert r.data["whatsapp_text"].startswith(
        "Hola Paola Maya Cabello, para continuar con la " "admisión de Alexander de Alba Maya"
    )
    lead.refresh_from_db()
    assert lead.parent_name == "paola maya cabello"


# ── B6: the draft and the edit ────────────────────────────────────────────
def test_draft_shows_the_message_without_side_effects(admin_client):
    lead = will_enrol(make_lead())
    before = audit_rows(lead).count()
    r = admin_client.get(action(lead, "send-ficha-link"))
    assert r.status_code == 200, r.data
    assert r.data["key"] == "ficha_link" and r.data["link_kind"] == "ficha"
    # The family's data is in; the link the app makes when sending is not.
    assert r.data["text"].startswith("Hola Marta Ejemplo, para continuar con la admisión de Lucía")
    assert "{liga}" in r.data["text"] and "{vence}" in r.data["text"]
    assert r.data["link"] == "" and r.data["cta_label"] == "Llenar la ficha de inscripción"
    assert r.data["max_length"] == process_messages.MAX_MESSAGE
    # Nothing happened: no ficha, no token, no history row, no email.
    assert not Registration.objects.filter(pre_registration=lead).exists()
    assert audit_rows(lead).count() == before and not mail.outbox


def test_draft_of_costs_and_visit_carries_the_link_to_copy(admin_client):
    """B11: the cuotas and visit links are known before choosing a channel."""
    lead = make_lead()
    costs = admin_client.get(action(lead, "send-costs")).data
    assert costs["link"] == "https://colegio.ejemplo.test/api/v1/admissions/cuotas/primaria.pdf"
    assert costs["link_kind"] == "costs" and "{liga}" in costs["text"]
    visit = admin_client.get(action(lead, "send-visit-link")).data
    assert visit["link"].startswith("https://colegio.ejemplo.test/agendar-visita?lead=")
    lead.refresh_from_db()
    assert lead.costs_sent_at is None and lead.visit_link_sent_at is None


def test_draft_refusals_say_why(admin_client):
    lead = at_stage(make_lead(), Stage.VISITA)
    r = admin_client.get(action(lead, "send-ficha-link"))
    assert r.status_code == 409 and r.data["code"] == "not_ready"
    r = admin_client.get(action(lead, "send-exam-date"))
    assert r.status_code == 400 and "exam_at" in r.data
    assert admin_client.get(action(lead, "send-nothing")).status_code == 404


def test_edited_exam_date_goes_to_this_family_only(admin_client):
    """PDF p.9: «I need to be able to edit this text before sending it»."""
    lead = at_stage(make_lead(), Stage.EXAMEN, exam_at=future(5, 10))
    draft = admin_client.get(action(lead, "send-exam-date")).data["text"]
    edited = draft.replace(
        "Si necesita cambiar la fecha", "Traiga lápiz y goma. Si necesita cambiar la fecha"
    )
    r = admin_client.post(action(lead, "send-exam-date"), {"text": edited}, format="json")
    assert r.status_code == 200 and r.data["sent"] is True and r.data["edited"] is True
    assert "Traiga lápiz y goma." in mail.outbox[-1].body
    assert "Traiga lápiz y goma." in mail.outbox[-1].alternatives[0][0]
    # The template is unchanged; the history keeps what was sent.
    assert SiteSettings.load().tpl_process == {}
    assert "Traiga" not in process_messages.template_text("exam_date")
    row = audit_rows(lead).filter(changes__sent="exam_date").latest("pk")
    assert row.changes["edited"] is True and "Traiga lápiz y goma." in row.changes["text"]
    # The case history shows it to the office.
    history = admin_client.get(reverse("case-detail", args=[lead.pk])).data["history"]
    assert any((h["changes"] or {}).get("edited") for h in history)


def test_unchanged_text_is_not_an_edit(admin_client):
    lead = make_lead()
    draft = admin_client.get(action(lead, "send-costs")).data["text"]
    r = admin_client.post(
        action(lead, "send-costs"), {"text": draft, "channel": "whatsapp"}, format="json"
    )
    assert r.status_code == 200 and r.data["edited"] is False
    assert "edited" not in audit_rows(lead).filter(changes__sent="costs").latest("pk").changes


def test_an_edit_without_the_link_still_gets_it(admin_client):
    lead = will_enrol(make_lead())
    r = admin_client.post(
        action(lead, "send-ficha-link"),
        {"text": "Hola, aquí está la ficha de Lucía.", "channel": "whatsapp"},
        format="json",
    )
    assert r.status_code == 200, r.data
    text = r.data["whatsapp_text"]
    assert text.startswith("Hola, aquí está la ficha de Lucía.")
    assert f"enlace personal: {r.data['link']} (vence el " in text
    # The history never keeps the family's single-use link.
    row = audit_rows(lead).filter(changes__sent="ficha_link").latest("pk")
    assert r.data["link"] not in row.changes["text"] and "[liga personal]" in row.changes["text"]


@pytest.mark.parametrize(
    "text,error",
    [
        ("Hola {nombre}", "no es un dato disponible"),
        ("Hola {tutor.__class__}", "no es un dato disponible"),
        ("Hola {tutor", "sin cerrar"),
        ("   \n  ", "vacío"),
        ("x" * (process_messages.MAX_MESSAGE + 1), "no puede pasar de"),
    ],
)
def test_bad_edits_are_refused_and_nothing_is_sent(admin_client, text, error):
    lead = make_lead()
    r = admin_client.post(action(lead, "send-costs"), {"text": text}, format="json")
    assert r.status_code == 400 and error in str(r.data["text"]), r.data
    assert not mail.outbox
    lead.refresh_from_db()
    assert lead.costs_sent_at is None


def test_edits_are_plain_text():
    assert (
        process_messages.clean_text("Hola\r\n\r\n\r\n\x07Marta  \nadiós") == "Hola\n\nMarta\nadiós"
    )


# ── B7: the «Aceptado» result ─────────────────────────────────────────────
def test_accepted_result_reminds_the_payment_and_opens_documents(admin_client):
    lead, reg = sent_case()
    r = admin_client.post(action(lead, "send-exam-result"), {}, format="json")
    assert r.status_code == 200 and r.data["sent"] is True, r.data
    text = r.data["whatsapp_text"]
    assert text.startswith("¡Felicidades, Marta Ejemplo! Lucía Prueba Ejemplo fue aceptado/a")
    assert (
        "Recuerde que debe cubrir el costo de inscripción y gastos administrativos durante los "
        "próximos 15 días para asegurar su lugar." in text
    )
    # The ficha paragraph, «Si tiene dudas…» and the ficha button are gone.
    assert "llene su ficha" not in text and "Si tiene dudas" not in text
    assert r.data["link"].startswith(
        f"https://colegio.ejemplo.test/inscripcion/documentos?rid={reg.pk}&token="
    )
    assert f"en este enlace personal: {r.data['link']}" in text
    html = mail.outbox[-1].alternatives[0][0]
    assert "Subir documentación" in html and "Llenar la ficha" not in html
    assert r.data["link"].replace("&", "&amp;") in html  # the fallback link under the button
    reg.refresh_from_db()
    assert reg.invite_token_hash and reg.invite_used_at is None  # single-use, fresh
    lead.refresh_from_db()
    assert lead.exam_result_sent_at and lead.ficha_link_sent_at is None


def test_accepted_with_a_beca_respects_the_promotion(admin_client):
    lead, _reg = sent_case()
    make_discount(lead)
    draft = admin_client.get(action(lead, "send-exam-result")).data
    assert draft["key"] == "exam_result_accepted_beca"
    assert "para poder respetar la promoción asignada." in draft["text"]
    assert draft["cta_label"] == "Subir documentación"


def test_accepted_with_documents_complete_has_no_link(admin_client):
    lead, reg = sent_case()
    deliver_documents(reg)
    r = admin_client.post(action(lead, "send-exam-result"), {"channel": "whatsapp"}, format="json")
    assert r.status_code == 200 and r.data["link"] == ""
    assert "enlace" not in r.data["whatsapp_text"] and "{liga}" not in r.data["whatsapp_text"]
    assert "para asegurar su lugar." in r.data["whatsapp_text"]


def test_fecha_limite_placeholder(admin_client):
    SiteSettings.objects.update_or_create(
        pk=1,
        defaults={
            "tpl_process": {
                "exam_result_accepted": "Felicidades. Pague antes del {fecha_limite}. {liga}"
            }
        },
    )
    lead, _reg = sent_case()
    text = admin_client.get(action(lead, "send-exam-result")).data["text"]
    assert process_messages.payment_deadline_text() in text


# ── B8: the internal copy ─────────────────────────────────────────────────
NOTICES = {
    "primaria": ["primaria@interlaken.test", "Coord.Primaria@interlaken.test"],
    "secundaria": ["secundaria@interlaken.test"],
    "direccion": ["direccion@interlaken.test"],
}


def _notices():
    SiteSettings.objects.update_or_create(pk=1, defaults={"enrolled_notice_emails": NOTICES})


def test_ajustes_validates_the_notice_addresses(admin_client):
    url = reverse("admin-site-settings")
    bad = admin_client.patch(url, {"enrolled_notice_emails": {"cocina": ["a@b.mx"]}}, format="json")
    assert bad.status_code == 400 and "desconocida" in str(bad.data)
    bad = admin_client.patch(
        url, {"enrolled_notice_emails": {"primaria": ["no-es-correo"]}}, format="json"
    )
    assert bad.status_code == 400 and "Primaria" in str(bad.data)
    six = [f"p{i}@interlaken.test" for i in range(6)]
    bad = admin_client.patch(url, {"enrolled_notice_emails": {"primaria": six}}, format="json")
    assert bad.status_code == 400 and "Máximo 5" in str(bad.data)
    ok = admin_client.patch(url, {"enrolled_notice_emails": NOTICES}, format="json")
    assert ok.status_code == 200, ok.data
    saved = SiteSettings.load().enrolled_notice_emails
    assert saved["primaria"] == ["primaria@interlaken.test", "coord.primaria@interlaken.test"]
    assert saved["preescolar"] == []
    # Never public.
    assert "enrolled_notice_emails" not in admin_client.get(reverse("site-settings")).data


def test_options_preselect_the_level_and_direccion(admin_client):
    _notices()
    lead, _reg = sent_case()
    options = admin_client.get(reverse("case-detail", args=[lead.pk])).data["internal_copy_options"]
    picked = {o["email"] for o in options if o["preselected"]}
    assert picked == {
        "primaria@interlaken.test",
        "coord.primaria@interlaken.test",
        "direccion@interlaken.test",
    }
    assert {o["email"] for o in options} - picked == {"secundaria@interlaken.test"}


def test_accepted_result_copy_never_carries_a_family_link(admin_client):
    _notices()
    lead, _reg = sent_case()
    r = admin_client.post(
        action(lead, "send-exam-result"),
        {"copy_to": ["primaria@interlaken.test", "direccion@interlaken.test"]},
        format="json",
    )
    assert r.status_code == 200, r.data
    assert r.data["copy_sent_to"] == ["primaria@interlaken.test", "direccion@interlaken.test"]
    family, internal = mail.outbox
    assert family.to == ["marta@ejemplo.test"] and FAMILY_LINK.search(family.body)
    assert internal.to == ["primaria@interlaken.test", "direccion@interlaken.test"]
    assert internal.subject == "Alumno aceptado: 2° Primaria, ciclo 2027-2028"  # D13: no name
    html = internal.alternatives[0][0]
    assert "Lucía Prueba Ejemplo" in internal.body and "Lucía Prueba Ejemplo" in html
    assert not FAMILY_LINK.search(internal.body) and not FAMILY_LINK.search(html)
    assert "marta@ejemplo.test" not in html and "5512345678" not in html
    row = audit_rows(lead).filter(changes__notice="aceptado").latest("pk")
    assert row.changes["internal_copy"] == ["primaria@interlaken.test", "direccion@interlaken.test"]


def test_copy_only_to_ajustes_addresses(admin_client):
    _notices()
    lead, _reg = sent_case()
    r = admin_client.post(
        action(lead, "send-exam-result"), {"copy_to": ["otro@gmail.com"]}, format="json"
    )
    assert r.status_code == 400 and "copy_to" in r.data
    assert not mail.outbox  # nothing went out, not even to the family


def test_enroll_sends_the_nuevo_inscrito_copy(admin_client):
    _notices()
    lead, reg = sent_case()
    make_payment(lead)
    deliver_documents(reg)
    url = reverse("case-enroll", args=[lead.pk])
    bad = admin_client.post(url, {"copy_to": ["otro@gmail.com"]}, format="json")
    assert bad.status_code == 400
    lead.refresh_from_db()
    assert lead.stage == "inscripcion"  # a wrong address never half-enrols
    mail.outbox.clear()
    r = admin_client.post(
        url, {"group": "B", "copy_to": ["primaria@interlaken.test"]}, format="json"
    )
    assert r.status_code == 201, r.data
    assert r.data["copy_sent_to"] == ["primaria@interlaken.test"]
    internal = next(m for m in mail.outbox if m.to == ["primaria@interlaken.test"])
    assert internal.subject == "Nuevo inscrito: 2° Primaria, ciclo 2027-2028"
    assert r.data["student_id"] in internal.body and "Grupo" in internal.body
    html = internal.alternatives[0][0]
    assert not FAMILY_LINK.search(internal.body) and not FAMILY_LINK.search(html)
    # The family credentials never go to the school copy.
    for cred in r.data["credentials"]:
        if cred.get("password"):
            assert cred["password"] not in internal.body and cred["password"] not in html
    assert audit_rows(lead).filter(changes__notice="inscrito").exists()


def test_not_accepted_never_sends_a_copy(admin_client):
    _notices()
    lead = at_stage(
        make_lead(),
        Stage.CERRADO,
        exam_at=future(-2),
        exam_result="no_aceptado",
        closed_outcome="no_aceptado",
    )
    r = admin_client.post(
        action(lead, "send-exam-result"),
        {"channel": "whatsapp", "copy_to": ["primaria@interlaken.test"]},
        format="json",
    )
    assert r.status_code == 200 and "copy_sent_to" not in r.data and not mail.outbox


# ── B9: «Enviar liga para subir documentos» ───────────────────────────────
def test_documents_link_lists_what_is_missing(admin_client):
    lead, reg = sent_case()
    draft = admin_client.get(action(lead, "send-documents-link")).data
    assert draft["link_kind"] == "documents" and draft["cta_label"] == "Subir documentos"
    assert "Nos falta recibir:\n• " in draft["text"]
    r = admin_client.post(action(lead, "send-documents-link"), {}, format="json")
    assert r.status_code == 200 and r.data["sent"] is True, r.data
    assert r.data["link"].startswith(
        f"https://colegio.ejemplo.test/inscripcion/documentos?rid={reg.pk}&token="
    )
    msg = mail.outbox[-1]
    assert msg.subject == "Documentos para la inscripción" and r.data["link"] in msg.body
    assert "Subir documentos" in msg.alternatives[0][0]
    row = audit_rows(lead).filter(changes__sent="documents_link").latest("pk")
    assert row.changes["registration"] == reg.pk and row.changes["requested_docs"]
    assert r.data["link"] not in row.changes["text"]


def test_documents_link_with_nothing_missing_drops_the_list(admin_client):
    lead, reg = sent_case()
    deliver_documents(reg)
    text = admin_client.get(action(lead, "send-documents-link")).data["text"]
    assert "Nos falta recibir" not in text and "{liga}" in text


def test_documents_link_without_a_ficha_offers_the_ficha(admin_client):
    lead = will_enrol(make_lead())
    r = admin_client.post(action(lead, "send-documents-link"), {}, format="json")
    assert r.status_code == 409 and r.data["code"] == "no_ficha"
    assert "liga de la ficha" in r.data["detail"]


def test_old_documents_endpoints_are_gone():
    from django.urls import NoReverseMatch

    for name in ("register-docs-link", "register-request-docs"):
        with pytest.raises(NoReverseMatch):
            reverse(name, args=[1])


# ── F2: the results date ──────────────────────────────────────────────────
def test_exam_date_says_when_the_results_come(admin_client):
    exam = future(6, 9)
    lead = at_stage(make_lead(), Stage.EXAMEN, exam_at=exam)
    text = admin_client.get(action(lead, "send-exam-date")).data["text"]
    assert "Los resultados se entregan" not in text  # no date yet: the paragraph is left out
    PreRegistration.objects.filter(pk=lead.pk).update(exam_results_at=exam + dt.timedelta(days=2))
    text = admin_client.get(action(lead, "send-exam-date")).data["text"]
    results = process_messages.when_text(exam + dt.timedelta(days=2))
    assert f"Los resultados se entregan el {results}." in text


# ── F3: «Fecha límite de pago» ────────────────────────────────────────────
def test_payment_deadline(admin_client):
    lead, _reg = sent_case()
    detail = lambda: admin_client.get(reverse("case-detail", args=[lead.pk])).data  # noqa: E731
    assert detail()["payment_deadline"] is None  # the result was not sent yet
    sent = timezone.now() - dt.timedelta(days=13)
    PreRegistration.objects.filter(pk=lead.pk).update(exam_result_sent_at=sent)
    got = detail()["payment_deadline"]
    due = timezone.localtime(sent).date() + dt.timedelta(days=15)
    assert (
        str(got["date"]) == due.isoformat()
        and got["days_left"] == (due - timezone.localdate()).days
    )
    assert got["urgent"] is True
    lead.refresh_from_db()
    assert process.payment_deadline(lead, today=due - dt.timedelta(days=10))["urgent"] is False
    make_payment(lead)
    assert detail()["payment_deadline"] is None
