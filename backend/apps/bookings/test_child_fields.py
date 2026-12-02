"""Owner points A1-A3 (2026-12-01): the booking asks who is coming and for which grade.

A1: the child's name and grade are required on every public entry point, and
the grade is stored canonical («4° Primaria»). A2: Maternal and Preescolar
also give the birth date, which reaches the Expediente; the minimum-age note
never blocks. A3: «Pasar a Admisiones» reads the grade texts older bookings
carry («4 PRIM», «KINDER2»). The WhatsApp bot asks for both in the chat.
Synthetic data only.
"""

import datetime as dt

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.admissions.models import PreRegistration
from apps.admissions.process_fixtures import make_booking, make_lead, make_slot
from apps.bookings.models import AvailabilitySlot, Booking, VisitType
from apps.core.models import AuditLog

pytestmark = pytest.mark.django_db

CREATE = "bookings-create"


def _payload(slot, **over):
    data = {
        "slot": slot.pk,
        "parent_name": "Marta Ejemplo",
        "parent_email": "marta@ejemplo.test",
        "parent_phone": "5512345678",
        "child_name": "Lucía Prueba",
        "child_grade": "2° Primaria",
        "num_attendees": 1,
    }
    data.update(over)
    return {k: v for k, v in data.items() if v is not None}


def _years_ago(n: int) -> str:
    today = timezone.localdate()
    return today.replace(year=today.year - n, day=min(today.day, 28)).isoformat()


class TestWebForm:
    def test_a_complete_booking_stores_the_canonical_grade(self, api_client):
        resp = api_client.post(reverse(CREATE), _payload(make_slot()), format="json")
        assert resp.status_code == 201, resp.data
        booking = Booking.objects.get()
        assert (booking.child_name, booking.child_grade, booking.child_dob) == (
            "Lucía Prueba",
            "2° Primaria",
            None,
        )

    @pytest.mark.parametrize("value", [None, "", "   "])
    def test_the_child_name_is_required(self, api_client, value):
        resp = api_client.post(
            reverse(CREATE), _payload(make_slot(), child_name=value), format="json"
        )
        assert resp.status_code == 400
        assert resp.data["child_name"] == ["Escriba el nombre del alumno."]
        assert not Booking.objects.exists()

    @pytest.mark.parametrize("value", [None, ""])
    def test_the_grade_is_required(self, api_client, value):
        resp = api_client.post(
            reverse(CREATE), _payload(make_slot(), child_grade=value), format="json"
        )
        assert resp.status_code == 400
        assert resp.data["child_grade"] == ["Elija el grado de interés."]

    def test_a_grade_off_the_list_is_refused(self, api_client):
        resp = api_client.post(
            reverse(CREATE), _payload(make_slot(), child_grade="bachillerato"), format="json"
        )
        assert resp.status_code == 400
        assert resp.data["child_grade"] == ["Elija un grado de la lista."]

    def test_an_older_page_sending_free_text_still_books_canonical(self, api_client):
        resp = api_client.post(
            reverse(CREATE), _payload(make_slot(), child_grade="4 PRIM"), format="json"
        )
        assert resp.status_code == 201, resp.data
        assert Booking.objects.get().child_grade == "4° Primaria"

    @pytest.mark.parametrize(
        "grade", ["Maternal", "1° Preescolar", "2° Preescolar", "3° Preescolar"]
    )
    def test_maternal_and_preescolar_need_the_birth_date(self, api_client, grade):
        resp = api_client.post(
            reverse(CREATE), _payload(make_slot(), child_grade=grade), format="json"
        )
        assert resp.status_code == 400
        assert resp.data["child_dob"] == ["Escriba la fecha de nacimiento del alumno."]

    def test_the_birth_date_is_stored_for_preescolar(self, api_client):
        dob = _years_ago(4)
        resp = api_client.post(
            reverse(CREATE),
            _payload(make_slot(), child_grade="2° Preescolar", child_dob=dob),
            format="json",
        )
        assert resp.status_code == 201, resp.data
        assert Booking.objects.get().child_dob.isoformat() == dob
        assert resp.data["child_dob"] == dob

    def test_the_age_note_never_blocks(self, api_client):
        # Too young for 3° Preescolar: the page shows the note, the booking goes through.
        resp = api_client.post(
            reverse(CREATE),
            _payload(make_slot(), child_grade="3° Preescolar", child_dob=_years_ago(2)),
            format="json",
        )
        assert resp.status_code == 201, resp.data

    def test_an_impossible_birth_date_is_refused(self, api_client):
        tomorrow = (timezone.localdate() + dt.timedelta(days=1)).isoformat()
        resp = api_client.post(
            reverse(CREATE),
            _payload(make_slot(), child_grade="Maternal", child_dob=tomorrow),
            format="json",
        )
        assert resp.status_code == 400
        assert "child_dob" in resp.data

    def test_other_grades_keep_no_birth_date(self, api_client):
        resp = api_client.post(
            reverse(CREATE),
            _payload(make_slot(), child_grade="1° Secundaria", child_dob=_years_ago(12)),
            format="json",
        )
        assert resp.status_code == 201, resp.data
        assert Booking.objects.get().child_dob is None

    def test_an_empty_birth_date_is_fine_for_primaria(self, api_client):
        resp = api_client.post(reverse(CREATE), _payload(make_slot(), child_dob=""), format="json")
        assert resp.status_code == 201, resp.data

    def test_the_school_alert_shows_the_birth_date(self):
        from apps.bookings.services.staff_alerts import details

        rows = dict(details(make_booking(child_grade="Maternal", child_dob=dt.date(2024, 3, 5))))
        assert rows["Alumno"] == "Lucía (Maternal)"
        assert rows["Fecha de nacimiento"] == "5 de marzo de 2024"
        assert "Fecha de nacimiento" not in dict(details(make_booking(slot=make_slot(days=6))))


class TestOpenSchoolSignup:
    def _event(self):
        return AvailabilitySlot.objects.create(
            visit_type=VisitType.OPEN_CLASS,
            date=timezone.localdate() + dt.timedelta(days=5),
            start_time="10:00",
            end_time="12:00",
            capacity=30,
        )

    def test_the_legacy_route_asks_for_the_child_too(self, api_client):
        resp = api_client.post(
            reverse("open-school-signup"),
            {
                "slot": self._event().pk,
                "name": "Marta",
                "email": "m@ejemplo.test",
                "phone": "5512345678",
            },
            format="json",
        )
        assert resp.status_code == 400
        assert "child_name" in resp.data and "child_grade" in resp.data

    def test_the_legacy_names_work(self, api_client):
        resp = api_client.post(
            reverse("open-school-signup"),
            {
                "slot": self._event().pk,
                "name": "Marta",
                "email": "m@ejemplo.test",
                "phone": "5512345678",
                "child": "Lucía",
                "grade": "kinder 2",
                "child_dob": _years_ago(4),
            },
            format="json",
        )
        assert resp.status_code == 201, resp.data
        booking = Booking.objects.get()
        assert (booking.child_name, booking.child_grade) == ("Lucía", "2° Preescolar")
        assert booking.child_dob is not None


class TestPassToAdmissions:
    def url(self, booking):
        return reverse("bookings-admin-admissions", args=[booking.pk])

    def test_an_old_free_text_grade_is_prefilled(self, admin_client):
        booking = make_booking(child_grade="4 PRIM")
        resp = admin_client.get(self.url(booking))
        assert resp.status_code == 200
        assert resp.data["prefill"]["grade_applying"] == "4° Primaria"
        assert resp.data["prefill"]["child_grade_text"] == "4 PRIM"
        assert resp.data["prefill"]["child_dob"] == ""

    def test_the_birth_date_is_prefilled_and_reaches_the_new_case(self, admin_client):
        booking = make_booking(child_grade="2° Preescolar", child_dob=dt.date(2022, 6, 1))
        assert admin_client.get(self.url(booking)).data["prefill"]["child_dob"] == "2022-06-01"
        resp = admin_client.post(
            self.url(booking),
            {
                "child_name": "Lucía Prueba",
                "parent_name": "Marta Ejemplo",
                "parent_phone": "5512345678",
                "grade_applying": "2° Preescolar",
                "cycle": "proximo",
            },
            format="json",
        )
        assert resp.status_code == 201, resp.data
        lead = PreRegistration.objects.get()
        assert lead.child_dob == dt.date(2022, 6, 1)
        row = AuditLog.objects.filter(
            object_type="admissions.preregistration", action="create"
        ).get()
        assert row.changes["child_dob"] == [None, "2022-06-01"]

    def test_linking_fills_an_empty_birth_date_only(self, admin_client):
        empty = make_lead(level="preescolar", grade_applying="2° Preescolar")
        known = make_lead(
            level="preescolar",
            grade_applying="2° Preescolar",
            child_dob=dt.date(2022, 1, 9),
            parent_phone="5598765432",
        )
        b1 = make_booking(child_dob=dt.date(2022, 6, 1), slot=make_slot(days=3))
        b2 = make_booking(
            child_dob=dt.date(2022, 6, 1), slot=make_slot(days=4), parent_phone="5598765432"
        )
        assert (
            admin_client.post(self.url(b1), {"link_to": empty.pk}, format="json").status_code == 200
        )
        assert (
            admin_client.post(self.url(b2), {"link_to": known.pk}, format="json").status_code == 200
        )
        empty.refresh_from_db()
        known.refresh_from_db()
        assert empty.child_dob == dt.date(2022, 6, 1)
        assert known.child_dob == dt.date(2022, 1, 9)  # never replaced

    def test_a_visit_link_booking_carries_the_birth_date(self, api_client):
        from apps.admissions.process import lead_token

        lead = make_lead(level="preescolar", grade_applying="1° Preescolar")
        resp = api_client.post(
            reverse(CREATE),
            {
                **_payload(make_slot(), child_grade="1° Preescolar", child_dob="2023-02-02"),
                "lead_token": lead_token(lead),
            },
            format="json",
        )
        assert resp.status_code == 201, resp.data
        lead.refresh_from_db()
        assert lead.child_dob == dt.date(2023, 2, 2)


class TestWhatsApp:
    SENDER = "5215512345678"

    @pytest.fixture
    def sent(self, monkeypatch):
        from apps.whatsapp import services as wa

        out = []
        monkeypatch.setattr(wa, "send_text", lambda to, body: out.append((to, body)))
        monkeypatch.setattr(wa, "send_slot_list", lambda to, slots: out.append((to, "LISTA")))
        return out

    def _text(self, body, sender=None):
        from apps.whatsapp import services as wa

        return wa.handle_message(
            {"from": sender or self.SENDER, "type": "text", "text": {"body": body}}, {}
        )

    def _book(self):
        from apps.whatsapp import services as wa

        slot = make_slot(days=4)
        reply = {"type": "list_reply", "list_reply": {"id": f"book_slot:{slot.pk}"}}
        msg = {"from": self.SENDER, "type": "interactive", "interactive": reply}
        assert wa.handle_message(msg, {"profile": {"name": "Marta"}}) == "booked"
        return Booking.objects.get()

    def test_the_bot_asks_for_the_child_after_booking(self, sent):
        from apps.whatsapp.services import CHILD_QUESTION

        self._book()
        assert sent[-1] == (self.SENDER, CHILD_QUESTION)

    @pytest.mark.parametrize(
        "answer,name,grade",
        [
            ("Ana López, 2° de Primaria", "Ana López", "2° Primaria"),
            ("Ana López 2 primaria", "Ana López", "2° Primaria"),
            ("Ana López de segundo de kinder", "Ana López", "2° Preescolar"),
            ("4 PRIM", "", "4° Primaria"),
        ],
    )
    def test_the_answer_fills_the_booking(self, sent, answer, name, grade):
        booking = self._book()
        assert self._text(answer) == "child-info"
        booking.refresh_from_db()
        assert (booking.child_name, booking.child_grade) == (name, grade)
        assert f"Respuesta por WhatsApp: {answer}" in booking.notes
        assert sent[-1][1] == "Gracias, lo anotamos para su visita."
        assert AuditLog.objects.filter(
            actor_label="system:whatsapp", object_id=str(booking.pk)
        ).exists()

    def test_a_text_with_no_grade_gets_the_slot_list(self, sent):
        booking = self._book()
        assert self._text("hola") == "offered"
        booking.refresh_from_db()
        assert booking.child_grade == ""

    def test_only_the_first_answer_counts(self, sent):
        booking = self._book()
        self._text("Ana López, 2 primaria")
        assert self._text("Pedro, 3 secundaria") == "offered"
        booking.refresh_from_db()
        assert booking.child_grade == "2° Primaria"

    def test_another_number_never_fills_it(self, sent):
        booking = self._book()
        assert self._text("Ana, 2 primaria", sender="5215599999999") == "offered"
        booking.refresh_from_db()
        assert booking.child_grade == ""
