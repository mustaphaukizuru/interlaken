"""Owner points 2026-12-01 (B1-B3): the six steps of the Expediente.

Informes → Visita guiada → Becas y descuentos → Ficha de inscripción y
documentación → Examen → Inscripción (→ Inscrito), the new visit results, the
ficha link that no longer waits for the exam, the «Becas» way out and the data
migration of production's 9 files."""

from importlib import import_module

import pytest
from django.apps import apps as django_apps
from django.urls import reverse

from apps.admissions import process
from apps.admissions.models import PreRegistration
from apps.admissions.process_fixtures import (
    admitted,
    at_stage,
    deliver_documents,
    future,
    make_booking,
    make_discount,
    make_lead,
    make_payment,
    make_registration,
    make_slot,
    will_enrol,
)
from apps.bookings.models import Booking
from apps.core.models import AuditLog

pytestmark = pytest.mark.django_db

Stage = PreRegistration.Stage
V = PreRegistration.VisitOutcome


@pytest.fixture(autouse=True)
def _mail(settings):
    settings.EMAIL_BACKEND = "django.core.mail.backends.locmem.EmailBackend"
    settings.FRONTEND_URL = "https://colegio.ejemplo.test"
    settings.BACKEND_URL = ""


def card(lead, stage):
    if stage == "visita":
        return reverse("case-stage-visita", args=[lead.pk])
    return reverse("case-stage", args=[lead.pk, stage])


def action(lead, name):
    return reverse("case-action", args=[lead.pk, name])


# ── order ─────────────────────────────────────────────────────────────────
def test_the_six_steps_in_the_schools_order():
    assert process.STAGE_ORDER == [
        Stage.INFORMES,
        Stage.VISITA,
        Stage.BECAS,
        Stage.DOCUMENTACION,
        Stage.EXAMEN,
        Stage.INSCRIPCION,
        Stage.INSCRITO,
    ]
    assert Stage.INSCRITO not in process.OPEN_STAGES and Stage.CERRADO not in process.OPEN_STAGES
    assert Stage.BECAS.label == "Becas y descuentos"
    assert Stage.DOCUMENTACION.label == "Ficha de inscripción y documentación"
    assert Stage.INSCRIPCION.label == "Inscripción"
    # The legacy status of every new open step is «contactado».
    assert process.STAGE_STATUS[Stage.BECAS] == PreRegistration.Status.CONTACTED
    assert process.STAGE_STATUS[Stage.INSCRIPCION] == PreRegistration.Status.CONTACTED


def test_advance_is_forward_only():
    lead = at_stage(make_lead(), Stage.EXAMEN)
    assert process.advance_to(lead, Stage.DOCUMENTACION) == {}
    assert lead.stage == Stage.EXAMEN
    process.advance_to(lead, Stage.INSCRIPCION)
    assert lead.stage == Stage.INSCRIPCION


# ── visit results (B2) ────────────────────────────────────────────────────
def test_llena_ficha_moves_to_becas_and_opens_the_ficha_link(admin_client):
    lead = at_stage(make_lead(), Stage.VISITA)
    booking = make_booking(lead, slot=make_slot(days=-1))  # the visit already happened
    assert process.ficha_link_gate(lead)["allowed"] is False
    r = admin_client.patch(card(lead, "visita"), {"outcome": "llena_ficha"}, format="json")
    assert r.status_code == 200, r.data
    lead.refresh_from_db()
    booking.refresh_from_db()
    assert lead.stage == Stage.BECAS and lead.visit_outcome == V.LLENA_FICHA
    assert (
        booking.status == Booking.Status.ATTENDED and booking.outcome == Booking.Outcome.ENROLLING
    )
    assert process.ficha_link_gate(lead) == {"allowed": True, "code": "", "reason": ""}
    detail = admin_client.get(reverse("case-detail", args=[lead.pk])).data
    assert detail["ficha_link"]["allowed"] is True and "can_override" not in detail["ficha_link"]
    assert detail["visita"]["outcome_label"] == "Asistió y llena ficha de inscripción"


def test_pendiente_keeps_the_case_in_visita(admin_client):
    lead = at_stage(make_lead(), Stage.VISITA)
    booking = make_booking(lead, slot=make_slot(days=-1))
    r = admin_client.patch(card(lead, "visita"), {"outcome": "pendiente"}, format="json")
    assert r.status_code == 200, r.data
    lead.refresh_from_db()
    booking.refresh_from_db()
    assert lead.stage == Stage.VISITA and lead.visit_outcome == V.PENDIENTE
    assert booking.outcome == Booking.Outcome.INTERESTED
    assert process.next_action(lead)["code"] == "visit_pending"
    assert process.ficha_link_gate(lead)["code"] == "not_ready"


def test_no_interesa_closes(admin_client):
    lead = at_stage(make_lead(), Stage.VISITA)
    r = admin_client.patch(
        card(lead, "visita"), {"outcome": "no_interesa", "reason": "Otro colegio."}, format="json"
    )
    assert r.status_code == 200, r.data
    lead.refresh_from_db()
    assert lead.stage == Stage.CERRADO and lead.closed_outcome == "no_interesa"


def test_the_old_agenda_examen_value_is_refused(admin_client):
    lead = at_stage(make_lead(), Stage.VISITA)
    r = admin_client.patch(card(lead, "visita"), {"outcome": "agenda_examen"}, format="json")
    assert r.status_code == 400


@pytest.mark.parametrize(
    "outcome, stage, visit",
    [
        (Booking.Outcome.ENROLLING, Stage.BECAS, V.LLENA_FICHA),
        (Booking.Outcome.INTERESTED, Stage.VISITA, V.PENDIENTE),
        (Booking.Outcome.NOT_NOW, Stage.VISITA, V.PENDIENTE),
        (Booking.Outcome.DECLINED, Stage.CERRADO, V.NO_INTERESA),
    ],
)
def test_visitas_outcomes_map_onto_the_case(admin_user, outcome, stage, visit):
    lead = make_lead()
    booking = make_booking(lead, status=Booking.Status.ATTENDED, outcome=outcome)
    process.apply_booking_outcome(lead, booking, outcome, actor=admin_user)
    lead.refresh_from_db()
    assert (lead.stage, lead.visit_outcome) == (stage, visit)


# ── the ficha link (B3) ───────────────────────────────────────────────────
@pytest.mark.parametrize(
    "stage, allowed, code",
    [
        (Stage.INFORMES, False, "not_ready"),
        (Stage.VISITA, False, "not_ready"),
        (Stage.BECAS, True, ""),
        (Stage.DOCUMENTACION, True, ""),
        (Stage.EXAMEN, True, ""),
        (Stage.INSCRIPCION, True, ""),
        (Stage.INSCRITO, False, "enrolled"),
        (Stage.CERRADO, False, "closed"),
    ],
)
def test_ficha_gate_by_step(stage, allowed, code):
    gate = process.ficha_link_gate(at_stage(make_lead(), stage))
    assert (gate["allowed"], gate["code"]) == (allowed, code)
    assert "overridable" not in gate


def test_closed_never_gets_the_link_even_after_llena_ficha():
    lead = at_stage(make_lead(), Stage.CERRADO, visit_outcome=V.LLENA_FICHA)
    assert process.ficha_link_gate(lead)["code"] == "closed"


def test_ficha_link_goes_out_before_any_exam(admin_client):
    lead = will_enrol(make_lead())
    assert lead.exam_at is None and lead.exam_result == ""
    r = admin_client.post(action(lead, "send-ficha-link"), {"channel": "email"}, format="json")
    assert r.status_code == 200, r.data
    assert r.data["sent"] is True and "override" not in r.data
    lead.refresh_from_db()
    assert lead.ficha_link_sent_at is not None
    assert lead.registrations.filter(status="draft").count() == 1


def test_before_the_decision_the_link_is_refused_and_no_override_exists(admin_client):
    lead = at_stage(make_lead(), Stage.VISITA)
    r = admin_client.post(
        action(lead, "send-ficha-link"),
        {"channel": "email", "override": True, "override_reason": "Lo autorizó la dirección."},
        format="json",
    )
    assert r.status_code == 409 and r.data["code"] == "not_ready"
    assert not lead.registrations.exists()


def test_legacy_invite_and_bulk_follow_the_same_gate(admin_client):
    early = at_stage(make_lead(parent_email="early@ejemplo.test"), Stage.VISITA)
    ready = will_enrol(make_lead(parent_email="ready@ejemplo.test"))
    r = admin_client.post(
        reverse("pre-register-invite", args=[early.pk]),
        {"override": "1", "override_reason": "x"},
        format="json",
    )
    assert r.status_code == 409 and r.data["code"] == "not_ready"
    r = admin_client.post(reverse("pre-register-invite", args=[ready.pk]))
    assert r.status_code in (200, 201), r.data


# ── becas (step 3) ────────────────────────────────────────────────────────
def test_sin_beca_records_no_beca_and_moves_to_step_4(admin_client):
    lead = will_enrol(make_lead())
    r = admin_client.patch(card(lead, "becas"), {"outcome": "sin_beca"}, format="json")
    assert r.status_code == 200, r.data
    lead.refresh_from_db()
    assert lead.stage == Stage.DOCUMENTACION and lead.becas_outcome == "sin_beca"
    assert lead.becas_outcome_at is not None
    row = AuditLog.objects.filter(object_id=str(lead.pk), context__endswith="becas y descuentos")
    assert row.exists() and row.first().changes["becas_outcome"] == ["", "sin_beca"]


def test_continuar_needs_a_beca_or_an_agreement(admin_client):
    lead = will_enrol(make_lead())
    r = admin_client.patch(card(lead, "becas"), {"outcome": "con_beca"}, format="json")
    assert r.status_code == 400 and "outcome" in r.data
    r = admin_client.patch(
        card(lead, "becas"),
        {"outcome": "con_beca", "agreements_note": "Paga la inscripción en dos partes."},
        format="json",
    )
    assert r.status_code == 200, r.data
    lead.refresh_from_db()
    assert lead.stage == Stage.DOCUMENTACION and lead.becas_outcome == "con_beca"
    assert lead.agreements_note == "Paga la inscripción en dos partes."


def test_sin_beca_is_refused_with_a_beca_registered(admin_client):
    lead = will_enrol(make_lead())
    make_discount(lead)
    r = admin_client.patch(card(lead, "becas"), {"outcome": "sin_beca"}, format="json")
    assert r.status_code == 400
    r = admin_client.patch(card(lead, "becas"), {"outcome": "con_beca"}, format="json")
    assert r.status_code == 200
    detail = admin_client.get(reverse("case-detail", args=[lead.pk])).data
    assert len(detail["becas"]["discounts"]) == 1 and detail["stage"] == "documentacion"


# ── exam (step 5) and Inscripción (step 6) ────────────────────────────────
def test_aceptado_moves_to_inscripcion_and_no_aceptado_closes(admin_client):
    yes = at_stage(make_lead(), Stage.DOCUMENTACION)
    r = admin_client.patch(
        card(yes, "examen"),
        {"exam_at": future(-1).isoformat(), "result": "aceptado"},
        format="json",
    )
    assert r.status_code == 200, r.data
    yes.refresh_from_db()
    assert yes.stage == Stage.INSCRIPCION
    no = at_stage(make_lead(parent_email="otra@ejemplo.test"), Stage.EXAMEN, exam_at=future(-1))
    r = admin_client.patch(
        card(no, "examen"), {"result": "no_aceptado", "reason": "Le falta madurez."}, format="json"
    )
    assert r.status_code == 200, r.data
    no.refresh_from_db()
    assert no.stage == Stage.CERRADO and no.closed_outcome == "no_aceptado"


def test_scheduling_the_exam_from_step_4_moves_to_examen(admin_client):
    lead = at_stage(make_lead(), Stage.DOCUMENTACION)
    r = admin_client.patch(card(lead, "examen"), {"exam_at": future(3).isoformat()}, format="json")
    assert r.status_code == 200, r.data
    lead.refresh_from_db()
    assert lead.stage == Stage.EXAMEN


def test_enroll_gates_ask_for_the_accepted_exam():
    lead = at_stage(make_lead(), Stage.DOCUMENTACION)
    exam = next(i for i in process.enroll_gates(lead)["items"] if i["key"] == "exam")
    assert exam["ok"] is False and "Aceptado" in exam["detail"]
    lead = admitted(make_lead(parent_email="b@ejemplo.test"))
    reg = make_registration(lead)
    deliver_documents(reg)
    make_payment(lead)
    gates = process.enroll_gates(lead)
    assert [i["key"] for i in gates["items"]] == ["exam", "ficha", "documents", "payment"]
    assert gates["ready"] is True


@pytest.mark.parametrize(
    "stage, code",
    [
        (Stage.BECAS, "becas"),
        (Stage.DOCUMENTACION, "send_ficha_link"),
        (Stage.EXAMEN, "schedule_exam"),
    ],
)
def test_next_action_per_new_step(stage, code):
    assert process.next_action(at_stage(make_lead(), stage))["code"] == code


def test_next_action_in_inscripcion():
    lead = admitted(make_lead())
    assert process.next_action(lead)["code"] == "send_exam_result"
    lead.exam_result_sent_at = future(-1)
    reg = make_registration(lead)
    deliver_documents(reg)
    assert process.next_action(lead)["code"] == "record_payment"
    make_payment(lead)
    assert process.next_action(lead)["code"] == "enroll"


def test_step_4_complete_suggests_the_exam():
    lead = at_stage(make_lead(), Stage.DOCUMENTACION)
    reg = make_registration(lead)
    deliver_documents(reg)
    make_payment(lead)
    assert process.next_action(lead)["code"] == "schedule_exam"


def test_counts_list_every_stage(admin_client):
    for stage in (Stage.BECAS, Stage.INSCRIPCION):
        at_stage(make_lead(parent_email=f"{stage}@ejemplo.test"), stage)
    data = admin_client.get(reverse("cases")).data
    assert data["counts"]["becas"] == 1 and data["counts"]["inscripcion"] == 1
    assert [s["key"] for s in data["stages"]][:6] == [
        "informes",
        "visita",
        "becas",
        "documentacion",
        "examen",
        "inscripcion",
    ]


# ── data migration: production's 9 files ──────────────────────────────────
def _prod_shape():
    """2 in Examen, 3 in Documentación, 4 closed, as production had them."""

    def lead(n, stage, **kw):
        return at_stage(make_lead(parent_email=f"f{n}@ejemplo.test"), stage, **kw)

    return {
        "examen_1": lead(1, Stage.EXAMEN, visit_outcome="agenda_examen", exam_at=future(5)),
        "examen_2": lead(2, Stage.EXAMEN, visit_outcome="agenda_examen"),
        "doc_ok_1": lead(
            3, Stage.DOCUMENTACION, visit_outcome="agenda_examen", exam_result="aceptado"
        ),
        "doc_ok_2": lead(
            4, Stage.DOCUMENTACION, visit_outcome="agenda_examen", exam_result="aceptado"
        ),
        "doc_moved": lead(5, Stage.DOCUMENTACION, visit_outcome=""),
        "closed_1": lead(
            6, Stage.CERRADO, closed_outcome="no_interesa", closed_from_stage="visita"
        ),
        "closed_2": lead(
            7,
            Stage.CERRADO,
            closed_outcome="no_aceptado",
            closed_from_stage="examen",
            visit_outcome="agenda_examen",
            exam_result="no_aceptado",
        ),
        "closed_3": lead(8, Stage.CERRADO, closed_outcome="no_asistio", closed_from_stage="visita"),
        "closed_4": lead(
            9, Stage.CERRADO, closed_outcome="no_procedio", closed_from_stage="informes"
        ),
    }


def test_migration_moves_the_nine_production_files():
    files = _prod_shape()
    make_payment(files["doc_ok_1"])
    make_registration(files["doc_ok_1"])
    # Production's 3 becas and its visits (bookings) are not touched.
    for key in ("doc_ok_1", "doc_moved", "examen_1"):
        make_discount(files[key])
    make_booking(
        files["examen_2"], status=Booking.Status.ATTENDED, outcome=Booking.Outcome.ENROLLING
    )
    before = AuditLog.objects.count()
    migration = import_module("apps.admissions.migrations.0015_admissions_steps_v2")
    migration.forwards(django_apps, None)
    for lead in files.values():
        lead.refresh_from_db()
    # Examen stays Examen; the ficha link stays open from there.
    assert files["examen_1"].stage == files["examen_2"].stage == Stage.EXAMEN
    assert process.ficha_link_gate(files["examen_2"])["allowed"] is True
    # Documentación with «Aceptado» → Inscripción; without it, step 4.
    assert files["doc_ok_1"].stage == files["doc_ok_2"].stage == Stage.INSCRIPCION
    assert files["doc_moved"].stage == Stage.DOCUMENTACION
    # Closed stay closed, with their reasons.
    for key in ("closed_1", "closed_2", "closed_3", "closed_4"):
        assert files[key].stage == Stage.CERRADO and files[key].closed_outcome
    # «agenda_examen» is gone everywhere (closed ones too).
    assert not PreRegistration.objects.filter(visit_outcome="agenda_examen").exists()
    assert PreRegistration.objects.filter(visit_outcome="llena_ficha").count() == 5
    # Nothing lost: results, payments and fichas stay.
    assert files["doc_ok_1"].exam_result == "aceptado"
    assert files["doc_ok_1"].enrollment_payments.count() == 1
    assert files["doc_ok_1"].registrations.count() == 1
    assert sum(lead.discounts.count() for lead in files.values()) == 3
    assert Booking.objects.get(pre_registration=files["examen_2"]).outcome == "enrolling"
    # Each change is audited as the migration (5 visit results + 2 moves).
    rows = AuditLog.objects.order_by("pk")[before:]
    assert len(rows) == 7 and {r.actor_label for r in rows} == {"system:migration"}
    moves = [r for r in rows if "stage" in r.changes]
    assert {r.object_id for r in moves} == {str(files["doc_ok_1"].pk), str(files["doc_ok_2"].pk)}
    assert moves[0].changes["stage"] == ["documentacion", "inscripcion"]
    # Counts add up: 9 files, one per stage bucket.
    by_stage = dict.fromkeys(Stage.values, 0)
    for lead in files.values():
        by_stage[lead.stage] += 1
    assert sum(by_stage.values()) == 9
    assert (by_stage["examen"], by_stage["inscripcion"], by_stage["documentacion"]) == (2, 2, 1)
    assert by_stage["cerrado"] == 4
    # Running it twice changes nothing.
    migration.forwards(django_apps, None)
    assert AuditLog.objects.count() == before + 7


def test_migration_rolls_back():
    files = _prod_shape()
    migration = import_module("apps.admissions.migrations.0015_admissions_steps_v2")
    migration.forwards(django_apps, None)
    migration.backwards(django_apps, None)
    files["doc_ok_1"].refresh_from_db()
    files["examen_1"].refresh_from_db()
    assert files["doc_ok_1"].stage == Stage.DOCUMENTACION
    assert files["examen_1"].visit_outcome == "agenda_examen"
