"""The school year typed by hand and the ficha asked for in public (LIVE-CHECK 2026-12-02, E3 and E21).

The live /admisiones said «Ciclo Escolar 2027-2028 · Inscripciones Abiertas» and
«Costos 2027-2028» (typed) next to «Ciclo 2026–2027» ({{ciclo}}), and Costos
still asked families to «Llene la ficha de inscripción…», which is private
since 2026-11-21. The review now points at both, with a one-click fix, on
publish and in the audit of live pages. Synthetic copies of those texts only;
«today» is 2026-12-02 with the January switch and 2027 prices published.
"""

import copy
import datetime as dt

import pytest
from django.core.cache import cache
from django.utils import timezone

from apps.content import publish_checks as pc
from apps.content.models import SiteSettings
from apps.content.pages import Page
from apps.portal.models import Notification

TODAY = dt.date(2026, 12, 2)
GROUPS = ("fees", "tuition", "insurance", "extras", "daycare")
LLENE = (
    "Llene la ficha de inscripción para el ciclo 2027-2028: toma unos 15 minutos, puede continuar "
    "después y un asesor le contactará."
)

ADMISIONES = [
    {
        "id": "adm-1",
        "type": "admisiones.hero",
        "props": {"label": "Ciclo Escolar 2027-2028 · Inscripciones Abiertas"},
    },
    {"id": "adm-2", "type": "admisiones.estimator", "props": {"eyebrow": "Costos 2027-2028"}},
]
COSTOS = [
    {
        "id": "costos-1",
        "type": "costos.hero",
        "props": {"badge": "Ciclo Escolar 2027-2028", "title": "Costos"},
    },
    {
        "id": "costos-2",
        "type": "costos.prices",
        "props": {"ctaText": LLENE, "feesPending": "2027-2028"},
    },
]


@pytest.fixture(autouse=True)
def december_2026(db, monkeypatch):
    cache.clear()
    monkeypatch.setattr(timezone, "localdate", lambda *a, **k: TODAY)
    s = SiteSettings.load()
    s.admissions_next_from_month = 1
    s.pricing_years = {g: 2027 for g in GROUPS}
    s.save()


def page(slug, blocks, admin_user=None, seo=None):
    p = Page.objects.create(
        slug=slug, title=slug.title(), draft_blocks=copy.deepcopy(blocks), seo=seo or {}
    )
    if admin_user:
        p.publish(admin_user)
        p = Page.objects.select_related("published_version").get(pk=p.pk)
    return p


def by_field(report, code):
    return {i["field"]: i for i in report["issues"] if i["code"] == code}


# ── the rules ───────────────────────────────────────────────────────────────
@pytest.mark.parametrize(
    "text,found",
    [
        ("Ciclo Escolar 2027-2028 · Inscripciones Abiertas", ["2027-2028"]),
        ("COSTOS 2027–28", ["2027–28"]),
        ("Inscripciones 2026 - 2027 abiertas", ["2026 - 2027"]),
        ("En el ciclo 2019-2020 ganamos el torneo", []),  # history
        ("Resultados del ciclo 2025-2026", []),  # the cycle before the running one
        ("Publicado el 2026-12-02", []),  # a date
        ("Del 2027 al 2029", []),
        ('<a href="/docs/2027-2028.pdf">Calendario</a>', []),  # an address, not text
        ("Ciclo {{ciclo}}", []),
    ],
)
def test_typed_cycles_are_the_running_one_and_later(text, found):
    assert [m.group(0) for m in pc.typed_cycles(text, pc.token_values())] == found


@pytest.mark.parametrize(
    "text,asks",
    [
        (LLENE, True),
        ("Complete el pre-registro en línea en menos de 5 minutos y asegure su lugar.", True),
        ("Agende una visita o llene en línea la ficha de inscripción.", True),
        ("¿Cuándo se llena la ficha de inscripción?", False),  # a question
        (
            "Después de la visita guiada, el colegio le envía un enlace personal a su ficha de inscripción. "
            "Se llena en línea en unos 15 minutos.",
            False,
        ),  # the school sends it
        ("Si su hijo/a es admitido, le enviamos su ficha de inscripción.", False),
        ("Complete la ficha médica de su hijo/a antes del primer día.", False),  # another ficha
        ("Agende una visita para el ciclo 2027–2028.", False),
    ],
)
def test_which_sentences_ask_families_to_fill_in_the_ficha(text, asks):
    assert (pc.ficha_sentence(text) is not None) is asks


# ── /admisiones: typed years next to {{ciclo}} ──────────────────────────────
def test_typed_cycles_on_admisiones_offer_the_automatic_cycle():
    report = pc.review(page("admisiones", ADMISIONES))
    typed = by_field(report, "typed_cycle")
    assert set(typed) == {"label", "eyebrow"}
    hero, estimator = typed["label"], typed["eyebrow"]
    # The announced cycle is still 2026–2027 (January switch): the message names the two years and where to move it.
    assert hero["level"] == "warning" and hero["acknowledge"] is True
    assert (
        "«2027-2028» está escrito a mano y el ciclo automático dice hoy «2026–2027»"
        in hero["message"]
    )
    assert "Ajustes › Ciclo escolar" in hero["message"]
    assert hero["fix"] == {
        "kind": "use_cycle",
        "label": "Usar el ciclo automático",
        "value": "Ciclo Escolar {{ciclo}} · Inscripciones Abiertas",
        "preview": "Ciclo Escolar 2026–2027 · Inscripciones Abiertas",
    }
    # The estimator says the cycle of the published prices (2027): today it matches, but it would not move on.
    assert "hoy coincide con el ciclo automático" in estimator["message"]
    assert (
        estimator["fix"]["value"] == "Costos {{ciclo}}"
        and estimator["fix"]["preview"] == "Costos 2027–2028"
    )
    assert pc.CODE_LABELS["typed_cycle"] == "año escrito a mano"


def test_the_switch_month_makes_the_hero_fix_say_the_next_cycle():
    s = SiteSettings.load()
    s.admissions_next_from_month = 11
    s.save()
    hero = by_field(pc.review(page("admisiones", ADMISIONES)), "typed_cycle")["label"]
    assert hero["fix"]["preview"] == "Ciclo Escolar 2027–2028 · Inscripciones Abiertas"
    assert "hoy coincide" in hero["message"]


def test_two_different_cycles_in_one_text_have_no_one_click_fix():
    blocks = [
        {"id": "a", "type": "admisiones.hero", "props": {"label": "Ciclos 2026-2027 y 2027-2028"}}
    ]
    [issue] = by_field(pc.review(page("admisiones", blocks)), "typed_cycle").values()
    assert issue["fix"] is None and "«2026-2027», «2027-2028»" in issue["message"]


def test_seo_texts_with_a_typed_cycle():
    p = page("admisiones", [], seo={"title": "Admisiones 2027-2028 · Colegio Interlaken"})
    issue = by_field(pc.review(p), "typed_cycle")["seo.title"]
    assert issue["fix"]["value"] == "Admisiones {{ciclo}} · Colegio Interlaken"
    assert issue["fix"]["preview"] == "Admisiones 2026–2027 · Colegio Interlaken"


# ── Costos: the ficha sentence, and an old key the section no longer shows ──
def test_costos_ficha_sentence_brings_the_design_text_once():
    report = pc.review(page("costos", COSTOS))
    ficha = by_field(report, "ficha_text")
    typed = by_field(report, "typed_cycle")
    issue = ficha["ctaText"]
    assert issue["level"] == "warning" and "la ficha es personal" in issue["message"]
    assert issue["fix"]["kind"] == "restore" and issue["fix"]["label"] == "Usar el texto del diseño"
    assert issue["fix"]["value"] == pc.defaults_of("costos.prices")["ctaText"]
    assert "{{ciclo}}" in issue["fix"]["value"] and "Llene" not in issue["fix"]["preview"]
    # The design text already has {{ciclo}}: no second fix on the same field; the badge has its own.
    assert "ctaText" not in typed and set(typed) == {"badge"}
    assert "feesPending" not in typed  # not shown by the section any more
    assert pc.schedule_blockers(report) == [
        issue
    ]  # a scheduled publish stops on the ficha text, not on the year


def test_old_0033_text_is_reported_once_as_the_old_default():
    old = "Llene la ficha de inscripción para el ciclo {{ciclo}}: toma unos 15 minutos, puede continuar después y un asesor le contactará."
    blocks = [{"id": "costos-2", "type": "costos.prices", "props": {"ctaText": old}}]
    report = pc.review(page("costos", blocks))
    assert [i["code"] for i in report["issues"] if i["field"] == "ctaText"] == [
        "restored_old_default"
    ]


def test_ficha_button_and_private_pages_are_left_to_their_own_rules():
    button = [
        {
            "id": "costos-2",
            "type": "costos.prices",
            "props": {
                "ctaPrimary": {"label": "Llene la ficha de inscripción", "href": "/pre-registro"}
            },
        }
    ]
    codes = [
        i["code"] for i in pc.review(page("costos", button))["issues"] if i["field"] == "ctaPrimary"
    ]
    assert "private_link" in codes and "ficha_text" not in codes
    text = [
        {
            "id": "r",
            "type": "rich_text",
            "props": {"html": "<p>Llene la ficha de inscripción con calma.</p>"},
        }
    ]
    assert not by_field(pc.review(page("pre-registro", text)), "ficha_text")
    assert by_field(pc.review(page("verano", text)), "ficha_text")


# ── published pages: the «Contenido» chip and the administrators' notice ─────
def test_live_texts_reach_the_administrators_once_a_week(admin_user):
    live = page("costos", COSTOS, admin_user)
    report = pc.review(live, live=True)
    # The «Contenido» chip of the live page: the first section's warning (the hero badge).
    assert pc.summarize(report) == {
        "errors": 0,
        "warnings": 2,
        "first_error": None,
        "first_warning": {"code": "typed_cycle", "label": "año escrito a mano"},
    }
    assert pc.audit_live_pages() == []  # no errors: nothing «broken»
    pc.audit_live_pages()
    [notice] = Notification.objects.filter(user=admin_user)
    assert notice.title == "2 textos por corregir en una página publicada: Costos"
    assert "/admisiones/costos" in notice.message and "«Revisar»" in notice.message
    assert (
        "la ficha es personal" in notice.message
        and "«2027-2028» está escrito a mano" in notice.message
    )
    assert f"/admin/contenido/{live.pk}" in notice.message


def test_publishing_asks_to_acknowledge_a_typed_cycle(admin_client):
    p = page(
        "verano",
        [
            {
                "id": "r",
                "type": "rich_text",
                "props": {"html": "<p>Inscripciones abiertas: ciclo 2027-2028.</p>"},
            }
        ],
    )
    url = f"/api/v1/content/admin/pages/{p.pk}/publish/"
    refused = admin_client.post(url, {}, format="json")
    assert refused.status_code == 409 and refused.data["code"] == pc.PUBLISH_WARNINGS
    assert [w["code"] for w in refused.data["warnings"]] == ["typed_cycle"]
    assert admin_client.post(url, {"acknowledge_warnings": True}, format="json").status_code == 200
