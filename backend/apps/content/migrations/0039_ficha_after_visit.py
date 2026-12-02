"""The ficha de inscripción comes after the visit (owner points 2026-12-01, B1).

The school's admissions order is now Informes → Visita guiada → Becas y
descuentos → Ficha de inscripción y documentación → Examen → Inscripción
(admissions 0015). The public pages still said the ficha comes after the exam.
The designed sections' defaults (frontend/src/cms/sections/admisiones.tsx,
documentacion.tsx, preregistro.tsx) now say it comes after the visit; this
migration brings the saved CMS pages that still hold the OLD sentences up to
the NEW ones. Production: only «admisiones» is saved (published, draft = live):
its «Proceso de admisión» steps 03 and 04, the docs call to action and two FAQ
answers. «documentacion», «pre-registro» and «agendar-visita» use the code
defaults; their rules (and the «costos» call to action that 0033 wrote) only
matter to a page that stores those old defaults. Production's saved «costos»
holds the school's own text and is not touched.

Rules: a value changes ONLY when it is still exactly the old sentence (the
school's own wording is never touched). Per page, as in 0033:
* published, draft equal to the published version: the draft is updated and
  published as a new version (author: none, audited), so the live page changes;
* published with unpublished edits: left alone, reported;
* not published: the draft is updated.

Backwards is a no-op on purpose: every earlier version stays in the page
history («Versiones»), and putting the old order back would describe a process
the school no longer follows.
"""

from django.core.cache import cache
from django.db import migrations
from django.db.models import Max
from django.utils import timezone

REASON = "ficha de inscripción después de la visita"

# «Proceso de admisión» (admisiones.steps): step 03 was the exam, step 04 the ficha.
STEP3_OLD_TEXT = (
    "Después de la visita agendamos el examen de valoración de su hijo/a. Consulte los documentos "
    "que se piden."
)
STEP4_OLD_TEXT = (
    "Si su hijo/a es admitido, le enviamos por correo o WhatsApp su ficha de inscripción personal "
    "para llenarla en línea y asegurar su lugar."
)
STEP3_NEW = {
    "icon": "ClipboardList",
    "key": "ficha",
    "title": "Ficha de inscripción",
    "text": (
        "Después de la visita le enviamos por correo o WhatsApp su ficha de inscripción personal. La llena en "
        "línea y entrega los documentos que se piden."
    ),
    "link": {"label": "Ver documentación", "href": "/admisiones/documentacion"},
}
STEP4_NEW = {
    "icon": "FileText",
    "key": "examen",
    "title": "Examen de valoración",
    "text": "Su hijo/a presenta el examen de valoración. Si es admitido, cubre la inscripción y su lugar queda asegurado.",
    "link": {"label": "Ver costos", "href": "/admisiones/costos"},
}

FAQ = {
    (
        "¿Cuándo se llena la ficha de inscripción?",
        "Cuando su hijo/a es admitido después del examen de valoración, el colegio le envía por correo o WhatsApp un "
        "enlace personal a su ficha de inscripción. Se llena en línea en unos 15 minutos y puede guardarla y continuar "
        "después.",
    ): "Después de la visita guiada, el colegio le envía por correo o WhatsApp un enlace personal a su ficha de "
    "inscripción. Se llena en línea en unos 15 minutos y puede guardarla y continuar después.",
    (
        "¿Cómo es el proceso de admisión?",
        "Informes, visita guiada y examen de valoración. Si su hijo/a es admitido, le enviamos su ficha de inscripción, "
        "entrega los documentos y confirma su lugar. Un asesor le guía en cada paso.",
    ): "Informes, visita guiada, ficha de inscripción con sus documentos y examen de valoración. Si su hijo/a es "
    "admitido, cubre la inscripción y su lugar queda asegurado. Un asesor le guía en cada paso.",
}

DOCS_CTA_OLD = (
    "El primer paso es conocernos: agende una visita guiada o escríbanos para recibir informes. Después del "
    "examen de valoración, si su hijo/a es admitido, le enviamos su ficha de inscripción."
)
DOCS_CTA_NEW = (
    "El primer paso es conocernos: agende una visita guiada o escríbanos para recibir informes. Después de "
    "la visita le enviamos su ficha de inscripción personal."
)
DOCUMENTACION_OLD = (
    "Agende una visita guiada. Después del examen de valoración, si su hijo/a es admitido, le enviamos su ficha "
    "de inscripción y coordinamos con usted la entrega de documentos."
)
DOCUMENTACION_NEW = (
    "Agende una visita guiada. Después de la visita le enviamos su ficha de inscripción personal y coordinamos "
    "con usted la entrega de documentos."
)
PREREGISTRO_OLD = (
    "Es el último paso de la admisión: el colegio envía a cada familia admitida su enlace personal para llenarla "
    "en línea."
)
PREREGISTRO_NEW = "Después de la visita guiada, el colegio envía a cada familia su enlace personal para llenarla en línea."
# The default 0033 wrote; production's saved «costos» has the school's own text and is not touched.
COSTOS_OLD = (
    "Agende una visita para el ciclo {{ciclo}} o escríbanos para recibir informes. Después del examen de "
    "valoración, si su hijo/a es admitido, le enviamos su ficha de inscripción."
)
COSTOS_NEW = (
    "Agende una visita para el ciclo {{ciclo}} o escríbanos para recibir informes. Después de la visita le "
    "enviamos su ficha de inscripción personal."
)

# (block type, prop): {old sentence: new sentence}
TEXTS = {
    ("admisiones.docs_cta", "text"): {DOCS_CTA_OLD: DOCS_CTA_NEW},
    ("documentacion.list", "ctaText"): {DOCUMENTACION_OLD: DOCUMENTACION_NEW},
    ("preregistro.hero", "subtitle"): {PREREGISTRO_OLD: PREREGISTRO_NEW},
    ("costos.prices", "ctaText"): {COSTOS_OLD: COSTOS_NEW},
}

# «Agendar visita» · «Cómo funciona» (visita.steps): the third step 0033 wrote.
VISIT_STEP3_OLD = "Después de la visita agendamos el examen de valoración de su hijo/a"
VISIT_STEP3_NEW = "Después de la visita le enviamos su ficha de inscripción personal"
VISIT_STEPS_BEFORE = [
    "Elija fecha y horario disponibles aquí mismo",
    "Reciba la confirmación de su visita por correo",
    VISIT_STEP3_OLD,
]


def new_visit_steps(items):
    """The three «Cómo funciona» steps 0033 wrote, with the third one changed; anything else as it is."""
    if (
        not all(isinstance(i, dict) for i in items)
        or [i.get("text") for i in items] != VISIT_STEPS_BEFORE
    ):
        return items
    return [*items[:2], {**items[2], "text": VISIT_STEP3_NEW}]


def new_step(item):
    if not isinstance(item, dict):
        return item
    if item.get("key") == "examen" and item.get("text") == STEP3_OLD_TEXT:
        return {**item, **STEP3_NEW}
    if item.get("key") == "inscripcion" and item.get("text") == STEP4_OLD_TEXT:
        return {**item, **STEP4_NEW}
    return item


def new_faq(item):
    if not isinstance(item, dict):
        return item
    new = FAQ.get((item.get("q"), item.get("a")))
    return {**item, "a": new} if new else item


def update_block(block):
    """``(new block, changed)``: the block with its old sentences replaced."""
    if not isinstance(block, dict) or not isinstance(block.get("props"), dict):
        return block, False
    kind = str(block.get("type") or "")
    props = dict(block["props"])
    if kind in ("admisiones.steps", "admisiones.faq") and isinstance(props.get("items"), list):
        fix = new_step if kind == "admisiones.steps" else new_faq
        props["items"] = [fix(i) for i in props["items"]]
    if kind == "visita.steps" and isinstance(props.get("items"), list):
        props["items"] = new_visit_steps(props["items"])
    for (block_type, prop), sentences in TEXTS.items():
        if kind == block_type and props.get(prop) in sentences:
            props[prop] = sentences[props[prop]]
    if props == block["props"]:
        return block, False
    return {**block, "props": props}, True


def update_blocks(blocks):
    if not isinstance(blocks, list):
        return blocks, False
    out, changed = [], False
    for block in blocks:
        new, did = update_block(block)
        out.append(new)
        changed = changed or did
    return out, changed


def publish(apps, page):
    """Page.publish(None), with the historical models (as in 0033)."""
    PageVersion = apps.get_model("content", "PageVersion")
    AuditLog = apps.get_model("core", "AuditLog")
    number = (PageVersion.objects.filter(page=page).aggregate(m=Max("number"))["m"] or 0) + 1
    version = PageVersion.objects.create(
        page=page, number=number, blocks=page.draft_blocks, seo=page.seo, author=None
    )
    page.published_version = version
    page.status = "published"
    page.published_at = timezone.now()
    page.review_requested_at = None
    page.review_requested_by = None
    page.review_note = ""
    page.publish_at = None
    page.save(
        update_fields=[
            "published_version",
            "status",
            "published_at",
            "review_requested_at",
            "review_requested_by",
            "review_note",
            "publish_at",
        ]
    )
    AuditLog.objects.create(
        actor=None,
        actor_label="Sistema (migración)",
        action="update",
        object_type="content.page",
        object_id=str(page.pk),
        changes={"published_version": number, "reason": REASON},
        context="cms.publish",
    )
    return number


def clear_caches(slug):
    # Same keys as apps.content.pages (PAGE_CACHE, HEAD_CACHE) and navigation.SITEMAP_CACHE_KEY.
    cache.delete(f"cms:page:{slug}")
    cache.delete(f"cms:head:{slug}")
    cache.delete("cms:sitemap")


def forwards(apps, schema_editor):
    Page = apps.get_model("content", "Page")
    report = []
    for page in Page.objects.select_related("published_version").order_by("slug"):
        draft = page.draft_blocks or []
        live = (
            page.published_version.blocks
            if page.status == "published" and page.published_version_id
            else None
        )
        in_sync = live is not None and draft == live
        new_draft, changed = update_blocks(draft)
        if not changed:
            if live is not None and not in_sync and update_blocks(live)[1]:
                report.append(
                    f"«{page.slug}»: la versión publicada todavía dice que la ficha va después del "
                    f"examen y la página tiene cambios sin publicar; no se modificó. Revísela en Contenido."
                )
            continue
        if live is not None and not in_sync:
            report.append(
                f"«{page.slug}»: tiene cambios sin publicar; no se modificó. Revise en Contenido los textos "
                f"que dicen que la ficha va después del examen."
            )
            continue
        page.draft_blocks = new_draft
        page.draft_revision = (page.draft_revision or 0) + 1
        page.draft_updated_by = None
        page.draft_updated_at = timezone.now()
        page.save(
            update_fields=["draft_blocks", "draft_revision", "draft_updated_by", "draft_updated_at"]
        )
        if in_sync:
            number = publish(apps, page)
            report.append(
                f"«{page.slug}»: la ficha ahora va después de la visita; publicado (versión {number})."
            )
        else:
            report.append(f"«{page.slug}»: borrador actualizado (la página no está publicada).")
        clear_caches(page.slug)
    for line in report:
        print(f"  [ficha después de la visita] {line}")


def backwards(apps, schema_editor):
    """No-op on purpose (see the module docstring)."""


class Migration(migrations.Migration):

    dependencies = [
        ("content", "0038_facturacion_atendido"),
        ("core", "0007_facturacion_atendido"),
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
