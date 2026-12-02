"""Ficha rules v2 (owner points 2026-12-01, C1-C7): what the family must write,
what only warns, and what a ficha already sent keeps.

Synthetic data only (apps.admissions.factories): invented names, CURPs built
with the official check digit.
"""

from datetime import timedelta

import pytest
from django.utils import timezone
from rest_framework import serializers

from apps.admissions import ficha
from apps.admissions.factories import alumno_data, make_curp
from apps.admissions.models import Registration
from apps.admissions.process_fixtures import make_lead
from apps.admissions.process_fixtures import make_registration as make_case_registration
from apps.admissions.serializers import _validate_child_dob
from apps.admissions.test_ficha_api import _fill, _get, _patch, _start, _submit

pytestmark = [pytest.mark.django_db, pytest.mark.usefixtures("public_start")]

NO_APLICA = {"not_applicable": True}


class TestParentsOnlyNeedTheName:
    def test_mother_with_only_her_name_and_father_no_aplica_sends(self, api_client):
        reg_id, token = _start(api_client)
        _fill(api_client, reg_id, token)
        resp = _patch(api_client, reg_id, "padre", NO_APLICA, token)
        assert resp.status_code == 200
        only_name = {
            "not_applicable": False,
            "paternal_surname": "Hernández",
            "given_names": "Marta",
            "mobile": "",
            "email": "",
            "dob": "",
            "sex": "",
            "curp": "",
            "marital_status": "",
            "education_level": "",
            "occupation": "",
        }
        resp = _patch(api_client, reg_id, "madre", only_name, token)
        assert resp.status_code == 200, resp.data
        assert resp.data["completeness"]["sections"]["madre"]["complete"] is True
        assert _submit(api_client, reg_id, token).status_code == 200

    def test_a_typed_parent_phone_or_email_is_still_checked(self, api_client):
        reg_id, token = _start(api_client)
        bad = {"paternal_surname": "Hernández", "given_names": "Marta", "mobile": "12"}
        resp = _patch(api_client, reg_id, "madre", {**bad, "email": "no-es-correo"}, token)
        assert resp.status_code == 400
        assert set(resp.data) == {"mobile", "email"}

    def test_without_a_name_the_block_is_incomplete(self, api_client):
        reg_id, token = _start(api_client)
        resp = _patch(api_client, reg_id, "madre", {"mobile": "5512345678"}, token)
        missing = resp.data["completeness"]["sections"]["madre"]["missing"]
        assert set(missing) == {"paternal_surname", "given_names"}


class TestNewRequiredFields:
    def test_between_streets_height_weight_and_school_are_asked(self, api_client):
        reg_id, token = _start(api_client)
        _fill(
            api_client,
            reg_id,
            token,
            alumno={"previous_school": ""},
            domicilio={"address_between_streets": ""},
            salud={"estatura": "", "peso": ""},
        )
        resp = _submit(api_client, reg_id, token)
        assert resp.status_code == 400
        sections = resp.data["sections"]
        assert sections["alumno"] == {"previous_school": ["Este dato es obligatorio."]}
        assert sections["domicilio"] == {"address_between_streets": ["Este dato es obligatorio."]}
        assert sections["salud"] == {
            "estatura": ["Este dato es obligatorio."],
            "peso": ["Este dato es obligatorio."],
        }

    def test_height_and_weight_keep_their_ranges(self, api_client):
        reg_id, token = _start(api_client)
        _fill(api_client, reg_id, token)
        resp = _patch(api_client, reg_id, "salud", {"estatura": "500", "peso": "1"}, token)
        assert resp.status_code == 400 and set(resp.data) == {"estatura", "peso"}

    def test_primer_ingreso_escolar_replaces_the_school(self, api_client):
        reg_id, token = _start(api_client)
        _fill(api_client, reg_id, token)
        body = alumno_data(previous_school="Guardería Sol", no_previous_school=True)
        resp = _patch(api_client, reg_id, "alumno", body, token)
        assert resp.status_code == 200
        assert resp.data["data"]["previous_school"] == ""
        assert resp.data["data"]["no_previous_school"] is True
        reg = Registration.objects.get(pk=reg_id)
        assert (reg.previous_school, reg.no_previous_school) == ("", True)
        assert _submit(api_client, reg_id, token).status_code == 200


class TestSentFichasAreNotReopened:
    def test_a_sent_ficha_without_the_new_fields_still_reads_complete(self, api_client):
        reg_id, token = _start(api_client)
        _fill(api_client, reg_id, token)
        assert _submit(api_client, reg_id, token).status_code == 200
        reg = Registration.objects.get(pk=reg_id)
        # As if it had been sent before 2026-12-01.
        reg.previous_school = ""
        reg.address_between_streets = ""
        reg.estatura = ""
        reg.peso = ""
        reg.save()
        data = _get(api_client, reg_id, token).data
        assert data["status"] == "submitted"
        assert data["completeness"]["complete"] is True
        # The same blanks on a draft are still asked.
        values = ficha.all_values(reg)
        assert ficha.completeness(values)["complete"] is False


class TestPrefillFromTheFile:
    def test_draft_starts_with_the_files_colegio_de_procedencia(self):
        lead = make_lead(previous_school="Colegio Arboleda")
        reg = make_case_registration(lead, status=Registration.Status.DRAFT)
        payload = ficha.ficha_payload(reg, is_staff=False, medical_ok=True)
        assert payload["sections"]["alumno"]["previous_school"] == "Colegio Arboleda"
        # What the family wrote wins; a sent ficha shows what it sent.
        reg.previous_school = "Kínder Luna"
        reg.save()
        payload = ficha.ficha_payload(reg, is_staff=False, medical_ok=True)
        assert payload["sections"]["alumno"]["previous_school"] == "Kínder Luna"
        reg.previous_school = ""
        reg.status = Registration.Status.SUBMITTED
        reg.save()
        payload = ficha.ficha_payload(reg, is_staff=False, medical_ok=True)
        assert payload["sections"]["alumno"]["previous_school"] == ""

    def test_primer_ingreso_is_not_prefilled(self):
        lead = make_lead(previous_school="Colegio Arboleda")
        reg = make_case_registration(
            lead, status=Registration.Status.DRAFT, no_previous_school=True
        )
        payload = ficha.ficha_payload(reg, is_staff=False, medical_ok=True)
        assert payload["sections"]["alumno"]["previous_school"] == ""


class TestCurpWarningsInTheExpediente:
    def test_case_summary_flags_the_curp_and_carries_the_celular(self):
        from apps.admissions.process_serializers import ficha_summary

        lead = make_lead()
        good = make_curp(timezone.localdate().replace(year=2019, month=3, day=4), "M")
        reg = make_case_registration(
            lead,
            child_curp=good[:17] + str((int(good[17]) + 1) % 10),
            child_dob=timezone.localdate().replace(year=2019, month=3, day=4),
            child_sex="femenino",
            contact_phone="5544332211",
        )
        summary = ficha_summary(lead, reg)
        assert summary["contact_phone"] == "5544332211"
        (warning,) = summary["curp_warnings"]["alumno"]["child_curp"]
        assert "último dígito" in warning

    def test_no_warning_for_a_good_or_blank_curp_or_a_no_aplica_block(self):
        dob = timezone.localdate().replace(year=2019, month=3, day=4)
        values = {
            "alumno": {
                "child_curp": make_curp(dob, "M"),
                "child_dob": dob,
                "child_sex": "femenino",
            },
            "padre": {"not_applicable": True, "curp": "XXX"},
            "madre": {"curp": "", "dob": None, "sex": ""},
        }
        assert ficha.curp_warnings(values) == {}


class TestChildBirthDateWording:
    def test_future_or_too_old_asks_to_check_it(self):
        today = timezone.localdate()
        with pytest.raises(serializers.ValidationError) as future:
            _validate_child_dob(today + timedelta(days=1))
        with pytest.raises(serializers.ValidationError) as old:
            _validate_child_dob(today.replace(year=1982))
        for exc in (future, old):
            assert str(exc.value.detail[0]).startswith("Revise la fecha de nacimiento del alumno")
        assert _validate_child_dob(today.replace(year=today.year - 4)) is not None
