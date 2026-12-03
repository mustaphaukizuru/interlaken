"""«Plantillas de admisiones» (LIVE-CHECK 2026-12-02, C28): the missing-documents
template speaks the Spanish data names of «Mensajes del expediente» ({tutor},
{alumno}, {faltantes}, {liga}), and a text saved before with the English names
({parent_name}, {child_name}, {missing_list}, {upload_url}) keeps rendering
byte for byte as it did."""

import pytest
from django.urls import reverse

from apps.admissions import pipeline
from apps.admissions.models import Registration
from apps.content.models import SiteSettings
from apps.core.names import name_case

LINK = "https://interlaken.edu.mx/inscripcion/documentos?rid=1&token=abc"

# The template every school had before this change (pipeline.py at 67e58ecd).
OLD_DEFAULT = (
    "Hola {parent_name}:\n\nPara completar la inscripción de {child_name} nos falta recibir:\n"
    "{missing_list}\n\nPuede subirlos desde este enlace: {upload_url}\n\nGracias,\n"
    "Admisiones Colegio Interlaken"
)
OLD_CUSTOM = (
    "Estimado {parent_name}, a {child_name} le falta:\n{missing_list}\nSuba en {upload_url}"
)


@pytest.fixture
def reg(db):
    return Registration.objects.create(
        child_first_name="ana",
        child_last_name="LÓPEZ",
        child_dob="2018-05-01",
        level="primaria",
        grade_applying="1° Primaria",
        parent1_name="maría lópez",
        parent1_email="maria@test.mx",
        parent1_phone="5512345678",
        status=Registration.Status.SUBMITTED,
    )


def _old_render(reg, template: str, upload_url: str) -> str:
    """The renderer exactly as it was before (English names only)."""
    c = pipeline.checklist(reg)
    return template.format(
        parent_name=name_case(reg.parent1_name),
        child_name=name_case(f"{reg.child_first_name} {reg.child_last_name}"),
        missing_list="\n".join(f"• {m}" for m in c["missing"]) or "• (nada pendiente)",
        upload_url=upload_url,
    )


@pytest.mark.django_db
@pytest.mark.parametrize("template", [OLD_DEFAULT, OLD_CUSTOM])
def test_a_saved_english_template_renders_exactly_as_before(reg, template):
    SiteSettings.objects.update_or_create(pk=1, defaults={"tpl_missing_docs": template})
    text, missing = pipeline.render_missing_docs(reg, upload_url=LINK)
    assert text == _old_render(reg, template, LINK)
    assert missing and text.startswith(
        "Hola María López:" if template == OLD_DEFAULT else "Estimado María López, a Ana López"
    )
    assert "{" not in text


@pytest.mark.django_db
def test_the_literal_output_of_an_old_template_is_unchanged(reg):
    SiteSettings.objects.update_or_create(
        pk=1, defaults={"tpl_missing_docs": "{parent_name}|{child_name}|{upload_url}"}
    )
    text, _ = pipeline.render_missing_docs(reg, upload_url=LINK)
    assert text == f"María López|Ana López|{LINK}"


@pytest.mark.django_db
def test_the_spanish_names_render_the_same_values(reg):
    spanish = "Estimado {tutor}, a {alumno} le falta:\n{faltantes}\nSuba en {liga}"
    assert pipeline.render_missing_docs(reg, spanish, LINK)[0] == _old_render(reg, OLD_CUSTOM, LINK)


@pytest.mark.django_db
def test_the_new_default_renders_like_the_old_default(reg):
    assert "{faltantes}" in pipeline.DEFAULT_MISSING_DOCS_TEMPLATE
    assert "{parent_name}" not in pipeline.DEFAULT_MISSING_DOCS_TEMPLATE
    SiteSettings.objects.update_or_create(pk=1, defaults={"tpl_missing_docs": ""})
    text, _ = pipeline.render_missing_docs(reg, upload_url=LINK)
    assert text == _old_render(reg, OLD_DEFAULT, LINK)


@pytest.mark.django_db
def test_mixing_spanish_and_english_names_works(reg):
    mixed = "{tutor} / {parent_name} / {alumno} / {child_name} / {liga} / {upload_url}"
    text, _ = pipeline.render_missing_docs(reg, mixed, LINK)
    assert text == f"María López / María López / Ana López / Ana López / {LINK} / {LINK}"


@pytest.mark.django_db
def test_the_templates_endpoint_offers_the_spanish_names(admin_client):
    r = admin_client.get(reverse("admissions-templates"))
    assert r.status_code == 200
    assert r.data["placeholders"] == ["{tutor}", "{alumno}", "{faltantes}", "{liga}"]
    assert r.data["legacy_placeholders"] == {
        "{parent_name}": "{tutor}",
        "{child_name}": "{alumno}",
        "{missing_list}": "{faltantes}",
        "{upload_url}": "{liga}",
    }
    assert r.data["default_missing_docs"] == pipeline.DEFAULT_MISSING_DOCS_TEMPLATE


@pytest.mark.django_db
@pytest.mark.parametrize(
    "template",
    [
        OLD_CUSTOM,
        "Hola {tutor}: falta {faltantes} en {liga} para {alumno}",
        "Hola {tutor} ({parent_name}): {missing_list} {liga}",
    ],
)
def test_saving_accepts_both_spellings(admin_client, template):
    r = admin_client.patch(
        reverse("admissions-templates"), {"missing_docs": template}, format="json"
    )
    assert r.status_code == 200, r.data
    assert SiteSettings.load().tpl_missing_docs == template  # stored untouched


@pytest.mark.django_db
@pytest.mark.parametrize("template", ["Hola {nope}", "Hola {padre}", "Hola {0}", "Hola {tutor"])
def test_unknown_placeholders_are_still_rejected(admin_client, template):
    before = SiteSettings.load().tpl_missing_docs
    r = admin_client.patch(
        reverse("admissions-templates"), {"missing_docs": template}, format="json"
    )
    assert r.status_code == 400
    assert r.data["missing_docs"] == ["Solo puede usar {tutor}, {alumno}, {faltantes} y {liga}."]
    assert SiteSettings.load().tpl_missing_docs == before
