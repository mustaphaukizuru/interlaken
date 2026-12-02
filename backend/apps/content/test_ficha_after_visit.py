"""content 0039: the public pages say the ficha comes after the visit (owner points 2026-12-01, B1).

Production's «admisiones» page (published, draft = live) holds the old
sentences in «Proceso de admisión» (steps 03 and 04), the docs call to action
and two FAQ answers. They change and the page is republished; anything the
school wrote itself is left alone.
"""

from importlib import import_module

import pytest
from django.apps import apps as global_apps
from django.core.cache import cache

from apps.content.pages import Page, PageVersion
from apps.core.models import AuditLog

pytestmark = pytest.mark.django_db

m0039 = import_module("apps.content.migrations.0039_ficha_after_visit")

OLD_STEP3 = m0039.STEP3_OLD_TEXT
OLD_STEP4 = m0039.STEP4_OLD_TEXT
OLD_DOCS_CTA = next(iter(m0039.TEXTS[("admisiones.docs_cta", "text")]))
(OLD_FAQ_WHEN_Q, OLD_FAQ_WHEN_A), (OLD_FAQ_HOW_Q, OLD_FAQ_HOW_A) = list(m0039.FAQ)
SCHOOL_FAQ = {
    "cat": "Costos",
    "q": "¿Ofrecen becas o descuentos?",
    "a": "Texto propio del colegio.",
}


@pytest.fixture(autouse=True)
def _clear_cache():
    cache.clear()


def admisiones_blocks(step3_text=OLD_STEP3):
    """«Admisiones» as production stores it (illustrations empty: chosen by key)."""
    return [
        {"id": "adm-1", "type": "admisiones.hero", "props": {"title": "Admisiones {{ciclo}}"}},
        {
            "id": "adm-4",
            "type": "admisiones.steps",
            "props": {
                "items": [
                    {
                        "step": "01",
                        "key": "informes",
                        "icon": "WhatsApp",
                        "illustration": None,
                        "title": "Informes",
                        "text": "Escríbanos por WhatsApp y un asesor de admisiones resuelve sus dudas.",
                        "color": "var(--green)",
                        "link": {"href": "", "label": ""},
                    },
                    {
                        "step": "02",
                        "key": "visita_guiada",
                        "icon": "CalendarDays",
                        "illustration": None,
                        "title": "Visita guiada",
                        "text": "Conozca las instalaciones.",
                        "color": "var(--purple)",
                        "link": {"href": "/agendar-visita", "label": "Agendar visita"},
                    },
                    {
                        "step": "03",
                        "key": "examen",
                        "icon": "FileText",
                        "illustration": None,
                        "title": "Examen de valoración",
                        "text": step3_text,
                        "color": "var(--pink)",
                        "link": {"href": "/admisiones/documentacion", "label": "Ver documentación"},
                    },
                    {
                        "step": "04",
                        "key": "inscripcion",
                        "icon": "ClipboardList",
                        "illustration": None,
                        "title": "Inscripción",
                        "text": OLD_STEP4,
                        "color": "var(--green)",
                        "link": {"href": "/admisiones/costos", "label": "Ver costos"},
                    },
                ]
            },
        },
        {
            "id": "adm-6",
            "type": "admisiones.docs_cta",
            "props": {"title": "¿Listo para comenzar?", "text": OLD_DOCS_CTA},
        },
        {
            "id": "adm-7",
            "type": "admisiones.faq",
            "props": {
                "items": [
                    {"cat": "Inscripción", "q": OLD_FAQ_WHEN_Q, "a": OLD_FAQ_WHEN_A},
                    {"cat": "Inscripción", "q": OLD_FAQ_HOW_Q, "a": OLD_FAQ_HOW_A},
                    SCHOOL_FAQ,
                ]
            },
        },
    ]


def published(slug, blocks, admin_user):
    page = Page.objects.create(slug=slug, title=slug.title(), draft_blocks=blocks, seo={})
    page.publish(admin_user)
    page.refresh_from_db()
    return page


def block(blocks, kind):
    return next(b for b in blocks if b["type"] == kind)["props"]


def test_published_admisiones_is_updated_and_republished(admin_user, capsys):
    page = published("admisiones", admisiones_blocks(), admin_user)
    revision = page.draft_revision
    cache.set("cms:page:admisiones", "stale")

    m0039.forwards(global_apps, None)

    page.refresh_from_db()
    assert page.published_version.number == 2 and page.status == "published"
    assert page.published_version.author is None
    live = page.published_version.blocks
    steps = block(live, "admisiones.steps")["items"]
    assert [s["key"] for s in steps] == ["informes", "visita_guiada", "ficha", "examen"]
    assert [s["step"] for s in steps] == ["01", "02", "03", "04"]
    assert steps[2]["title"] == "Ficha de inscripción"
    assert steps[2]["text"].startswith(
        "Después de la visita le enviamos por correo o WhatsApp su ficha"
    )
    assert steps[2]["link"] == {"label": "Ver documentación", "href": "/admisiones/documentacion"}
    assert steps[2]["color"] == "var(--pink)" and steps[2]["illustration"] is None
    assert steps[3]["title"] == "Examen de valoración"
    assert steps[3]["text"].startswith("Su hijo/a presenta el examen de valoración. Si es admitido")
    assert steps[3]["link"] == {"label": "Ver costos", "href": "/admisiones/costos"}
    assert steps[3]["color"] == "var(--green)"
    assert steps[:2] == admisiones_blocks()[1]["props"]["items"][:2]  # untouched
    assert block(live, "admisiones.docs_cta")["text"].endswith(
        "Después de la visita le enviamos su ficha de inscripción personal."
    )
    faqs = block(live, "admisiones.faq")["items"]
    assert faqs[0]["a"].startswith("Después de la visita guiada, el colegio le envía")
    assert faqs[1]["a"].startswith(
        "Informes, visita guiada, ficha de inscripción con sus documentos y examen"
    )
    assert faqs[2] == SCHOOL_FAQ  # the school's own answer
    assert "después del examen" not in str(live).lower()
    assert page.draft_blocks == live
    assert page.draft_revision == revision + 1  # an open editor gets a conflict
    # Version 1 stays in the history («Versiones»).
    assert (
        block(PageVersion.objects.get(page=page, number=1).blocks, "admisiones.steps")["items"][2][
            "key"
        ]
        == "examen"
    )
    assert cache.get("cms:page:admisiones") is None
    row = AuditLog.objects.filter(object_type="content.page", object_id=str(page.pk)).latest("pk")
    assert (
        row.changes == {"published_version": 2, "reason": m0039.REASON}
        and row.context == "cms.publish"
    )
    assert "«admisiones»" in capsys.readouterr().out

    # Running it again changes nothing (no third version).
    m0039.forwards(global_apps, None)
    page.refresh_from_db()
    assert page.published_version.number == 2


def test_a_step_the_school_rewrote_is_left_alone(admin_user):
    page = published(
        "admisiones", admisiones_blocks(step3_text="Nuestro propio texto del paso 3."), admin_user
    )

    m0039.forwards(global_apps, None)

    page.refresh_from_db()
    steps = block(page.published_version.blocks, "admisiones.steps")["items"]
    assert steps[2]["key"] == "examen" and steps[2]["text"] == "Nuestro propio texto del paso 3."
    assert (
        steps[3]["key"] == "examen" and steps[3]["title"] == "Examen de valoración"
    )  # step 04 was the default
    assert page.published_version.number == 2


def test_a_page_with_unpublished_edits_is_left_alone_and_reported(admin_user, capsys):
    page = published("admisiones", admisiones_blocks(), admin_user)
    page.draft_blocks = [
        *admisiones_blocks(),
        {"id": "x", "type": "admisiones.hero", "props": {"title": "Nuevo"}},
    ]
    page.save()

    m0039.forwards(global_apps, None)

    page.refresh_from_db()
    assert page.published_version.number == 1
    assert block(page.draft_blocks, "admisiones.steps")["items"][2]["text"] == OLD_STEP3
    assert "cambios sin publicar" in capsys.readouterr().out


def test_an_unpublished_page_gets_the_new_draft_only():
    page = Page.objects.create(
        slug="admisiones", title="Admisiones", draft_blocks=admisiones_blocks(), seo={}
    )

    m0039.forwards(global_apps, None)

    page.refresh_from_db()
    assert page.published_version is None
    assert block(page.draft_blocks, "admisiones.steps")["items"][2]["key"] == "ficha"


def test_documentacion_and_preregistro_sentences(admin_user):
    old_docs = next(iter(m0039.TEXTS[("documentacion.list", "ctaText")]))
    old_hero = next(iter(m0039.TEXTS[("preregistro.hero", "subtitle")]))
    docs = published(
        "documentacion",
        [{"id": "d", "type": "documentacion.list", "props": {"ctaText": old_docs}}],
        admin_user,
    )
    pre = published(
        "pre-registro",
        [{"id": "p", "type": "preregistro.hero", "props": {"subtitle": old_hero}}],
        admin_user,
    )

    m0039.forwards(global_apps, None)

    docs.refresh_from_db()
    pre.refresh_from_db()
    assert docs.published_version.blocks[0]["props"]["ctaText"].startswith(
        "Agende una visita guiada. Después de la visita"
    )
    assert pre.published_version.blocks[0]["props"]["subtitle"].startswith(
        "Después de la visita guiada"
    )


def test_backwards_is_a_no_op(admin_user):
    page = published("admisiones", admisiones_blocks(), admin_user)
    m0039.forwards(global_apps, None)
    m0039.backwards(global_apps, None)
    page.refresh_from_db()
    assert page.published_version.number == 2


def test_costos_default_changes_but_the_schools_own_text_stays(admin_user):
    own = (
        "Llene la ficha de inscripción para el ciclo 2027-2028: toma unos 15 minutos, puede continuar después y un "
        "asesor le contactará."
    )
    default = published(
        "costos",
        [{"id": "c", "type": "costos.prices", "props": {"ctaText": m0039.COSTOS_OLD}}],
        admin_user,
    )
    school = published(
        "otra", [{"id": "c", "type": "costos.prices", "props": {"ctaText": own}}], admin_user
    )

    m0039.forwards(global_apps, None)

    default.refresh_from_db()
    school.refresh_from_db()
    assert default.published_version.blocks[0]["props"]["ctaText"] == m0039.COSTOS_NEW
    assert school.published_version.number == 1
    assert school.published_version.blocks[0]["props"]["ctaText"] == own


def test_visit_steps_third_step(admin_user):
    items = [{"text": t, "illustration": "x"} for t in m0039.VISIT_STEPS_BEFORE]
    page = published(
        "agendar-visita",
        [{"id": "v", "type": "visita.steps", "props": {"items": items}}],
        admin_user,
    )
    edited = published(
        "otra",
        [
            {
                "id": "v",
                "type": "visita.steps",
                "props": {"items": [*items[:2], {"text": "Texto propio"}]},
            }
        ],
        admin_user,
    )

    m0039.forwards(global_apps, None)

    page.refresh_from_db()
    edited.refresh_from_db()
    new = page.published_version.blocks[0]["props"]["items"]
    assert [i["text"] for i in new[:2]] == m0039.VISIT_STEPS_BEFORE[:2]
    assert new[2] == {"text": m0039.VISIT_STEP3_NEW, "illustration": "x"}
    assert edited.published_version.number == 1
