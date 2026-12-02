"""The ficha as data (admissions.ficha_schema): the public schema endpoint and the
required-for-submit rules it shares with the API."""

import pytest
from django.urls import reverse

from apps.admissions import cycles
from apps.admissions import ficha_schema as fs
from apps.admissions.ficha import serializer_class


def _values(**sections):
    """Every patchable section, blank, overridden by ``sections``."""
    out = {}
    for key in fs.PATCH_SECTIONS:
        base = {
            f.name: (False if f.type == "boolean" else None if f.type == "date" else "")
            for f in fs.SECTIONS[key].fields
        }
        base.update(sections.get(key, {}))
        out[key] = base
    return out


@pytest.mark.django_db
class TestSchemaEndpoint:
    def test_public_and_complete(self, api_client):
        resp = api_client.get(reverse("ficha-schema"))
        assert resp.status_code == 200
        data = resp.json()
        assert [s["key"] for s in data["steps"]] == [
            "inicio",
            "contacto",
            "alumno",
            "domicilio",
            "salud",
            "padre",
            "madre",
            "emergencia",
            "firma",
        ]
        assert data["patch_sections"] == [
            "contacto",
            "alumno",
            "domicilio",
            "salud",
            "padre",
            "madre",
            "emergencia",
        ]
        # The ficha is private (2026-11-21): no public start unless Ajustes allows it.
        assert data["public_start_enabled"] is False
        choices = data["choices"]
        assert len(choices["estados"]) == 32
        assert [g["value"] for g in choices["grados"]][:2] == ["Maternal", "1° Preescolar"]
        assert {g["value"]: g["level"] for g in choices["grados"]}["Maternal"] == "preescolar"
        assert len(choices["grados"]) == 13
        assert {o["value"] for o in choices["tipo_sangre"]} >= {"O+", "AB-", "no_se"}
        assert [o["value"] for o in choices["ciclo"]] == list(cycles.allowed_cycles())
        assert {o["label"] for o in choices["ocupacion"]} >= {"Ama de casa", "Otro"}
        assert {o["label"] for o in choices["estado_civil"]} == {
            "Soltero/a",
            "Casado/a",
            "Unión libre",
            "Divorciado/a",
            "Viudo/a",
        }
        assert {o["label"] for o in choices["grado_academico"]} == {
            "Técnico",
            "Lic. / Ing.",
            "Maestría",
            "Doctorado",
        }

    def test_fields_carry_their_own_required_message(self, api_client):
        steps = {s["key"]: s for s in api_client.get(reverse("ficha-schema")).json()["steps"]}
        consent = next(f for f in steps["salud"]["fields"] if f["name"] == "consent_medical_data")
        assert consent["message"].startswith("Para enviar los datos de salud")
        street = next(f for f in steps["domicilio"]["fields"] if f["name"] == "address_street")
        assert street["message"] is None

    def test_every_select_names_a_known_list(self, api_client):
        data = api_client.get(reverse("ficha-schema")).json()
        for step in data["steps"]:
            for field in step["fields"]:
                if field["choices"]:
                    assert field["choices"] in data["choices"], (step["key"], field["name"])

    def test_reflects_the_public_start_toggle(self, api_client, public_start):
        assert api_client.get(reverse("ficha-schema")).json()["public_start_enabled"] is True
        public_start.admissions_public_start = False
        public_start.save()
        assert api_client.get(reverse("ficha-schema")).json()["public_start_enabled"] is False

    def test_no_em_dash_in_any_label(self, api_client):
        text = api_client.get(reverse("ficha-schema")).content.decode()
        assert "—" not in text and "\\u2014" not in text


class TestGrades:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("Primaria 1°", "1° Primaria"),
            ("1° primaria", "1° Primaria"),
            ("Secundaria 3°", "3° Secundaria"),
            ("maternal", "Maternal"),
            ("Preescolar 2", "2° Preescolar"),
            ("Primaria 7°", None),
            ("Bachillerato", None),
        ],
    )
    def test_normalize_grade(self, raw, expected):
        assert fs.normalize_grade(raw) == expected

    # Owner points A3 (2026-12-01): every grade text the families typed in
    # production's bookings, plus the abbreviations and ordinals families use.
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("4 PRIM", "4° Primaria"),
            ("1 sec", "1° Secundaria"),
            ("KINDER2", "2° Preescolar"),
            ("4to de primaria", "4° Primaria"),
            ("4to primaria", "4° Primaria"),
            ("4 primaria", "4° Primaria"),
            ("2 SECUNDARIA", "2° Secundaria"),
            ("1 PRIMARIA", "1° Primaria"),
            ("Preescolar", None),
            ("", None),
            ("cuarto de primaria", "4° Primaria"),
            ("primero de secundaria", "1° Secundaria"),
            ("primer grado de primaria", "1° Primaria"),
            ("segundo de secundaria", "2° Secundaria"),
            ("2 de kinder", "2° Preescolar"),
            ("Kínder 3", "3° Preescolar"),
            ("k1", "1° Preescolar"),
            ("3ro de kinder", "3° Preescolar"),
            ("pre 1", "1° Preescolar"),
            ("prees 2", "2° Preescolar"),
            ("5° prim.", "5° Primaria"),
            ("6 pri", "6° Primaria"),
            ("3 secu", "3° Secundaria"),
            ("1ero secundaria", "1° Secundaria"),
            ("Mat", "Maternal"),
            ("maternal 2", "Maternal"),
            ("1° Primaria, cumple 7 en marzo", "1° Primaria"),
            ("4 sec", None),
            ("4 kinder", None),
            ("kinder", None),
            ("1 prepa", None),
            ("preparatoria 2", None),
            ("primaria o secundaria 1", None),
            ("6to grado", None),
            ("2026", None),
        ],
    )
    def test_normalize_grade_production_texts(self, raw, expected):
        assert fs.normalize_grade(raw) == expected

    @pytest.mark.parametrize("grade", [g for g, _lvl in fs.GRADES])
    def test_every_canonical_grade_maps_to_itself(self, grade):
        assert fs.normalize_grade(grade) == grade

    def test_level_for_grade(self):
        assert fs.level_for_grade("Maternal") == "preescolar"
        assert fs.level_for_grade("3° Preescolar") == "preescolar"
        assert fs.level_for_grade("Primaria 4°") == "primaria"
        assert fs.level_for_grade("2° Secundaria") == "secundaria"


class TestRequiredRules:
    def test_blank_ficha_misses_everything_required(self):
        missing = fs.missing_by_section(_values())
        assert set(missing["alumno"]) == {
            "child_paternal_surname",
            "child_given_names",
            "grade_applying",
            "cycle",
            "child_sex",
            "child_dob",
            "child_birth_country",
            "previous_school",
        }
        assert set(missing["domicilio"]) == {
            "address_street",
            "address_ext_number",
            "address_between_streets",
            "address_state",
            "address_municipality",
            "address_neighborhood",
            "address_postal_code",
        }
        assert set(missing["salud"]) == {
            "blood_type",
            "has_allergies",
            "consent_medical_data",
            "estatura",
            "peso",
        }
        assert set(missing["emergencia"]) == {
            "emergency_surnames",
            "emergency_given_names",
            "emergency_phone",
        }
        # Owner points C1: a parent block only needs the name.
        assert set(missing["padre"]) == {"paternal_surname", "given_names"}
        assert set(missing["madre"]) == {"paternal_surname", "given_names"}

    def test_parent_block_needs_only_the_name(self):
        named = {"paternal_surname": "López", "given_names": "Luis", "birth_country": "México"}
        assert fs.section_missing(fs.PADRE, named) == {}
        for name in (
            "mobile",
            "email",
            "office_phone",
            "office_ext",
            "dob",
            "sex",
            "curp",
            "marital_status",
            "education_level",
            "occupation",
        ):
            assert not fs.PADRE.field(name).is_required(named), name
        # «No aplica» and «at least one parent» stay.
        assert fs.section_missing(fs.MADRE, {"not_applicable": True}) == {}
        both_na = {"padre": {"not_applicable": True}, "madre": {"not_applicable": True}}
        assert "not_applicable" in fs.global_missing(both_na)["padre"]
        assert fs.CONTACTO.field("contact_phone").required

    def test_previous_school_or_first_school(self):
        assert "previous_school" in fs.section_missing(fs.ALUMNO, {})
        assert "previous_school" in fs.section_missing(fs.ALUMNO, {"no_previous_school": False})
        assert "previous_school" not in fs.section_missing(fs.ALUMNO, {"no_previous_school": True})
        assert "previous_school" not in fs.section_missing(
            fs.ALUMNO, {"previous_school": "Kínder Sol"}
        )

    def test_a_sent_ficha_is_not_reopened_by_the_new_required_fields(self):
        values = _values()
        new = fs.REQUIRED_SINCE_2026_12
        draft = fs.missing_by_section(values)
        assert new <= {n for fields in draft.values() for n in fields}
        sent = fs.missing_by_section(values, sent=True)
        assert not new & {n for fields in sent.values() for n in fields}
        # Everything else still counts.
        assert "address_street" in sent["domicilio"] and "blood_type" in sent["salud"]
        assert fs.completeness(values, sent=True)["complete"] is False

    def test_born_in_mexico_needs_state_curp_and_maternal_surname(self):
        # The child's CURP stays required when born in México (only parents' became optional).
        alumno = {"child_birth_country": "México"}
        missing = fs.section_missing(fs.ALUMNO, alumno)
        assert {"child_birth_state", "child_curp", "child_maternal_surname"} <= set(missing)
        abroad = fs.section_missing(fs.ALUMNO, {"child_birth_country": "España"})
        assert not {"child_birth_state", "child_curp", "child_maternal_surname"} & set(abroad)

    def test_allergies_which_only_when_yes(self):
        assert "allergies" in fs.section_missing(fs.SALUD, {"has_allergies": "si"})
        assert "allergies" not in fs.section_missing(fs.SALUD, {"has_allergies": "no"})

    def test_occupation_text_only_for_otro(self):
        assert "occupation_other" in fs.section_missing(fs.PADRE, {"occupation": "otro"})
        assert "occupation_other" not in fs.section_missing(fs.PADRE, {"occupation": "comerciante"})

    def test_guardian_abroad_needs_no_curp(self):
        assert "curp" not in fs.section_missing(fs.MADRE, {"birth_country": "Colombia"})

    def test_no_aplica_skips_the_block_but_one_must_apply(self):
        one = fs.missing_by_section(_values(padre={"not_applicable": True}))
        assert one["padre"] == {}
        assert one["madre"]  # still to fill
        both = fs.missing_by_section(
            _values(padre={"not_applicable": True}, madre={"not_applicable": True})
        )
        assert set(both["padre"]) == {"not_applicable"} == set(both["madre"])
        assert "al menos" in both["padre"]["not_applicable"]

    def test_emergency_needs_one_phone(self):
        values = {"emergency_surnames": "Ruiz", "emergency_given_names": "Eva"}
        assert set(fs.section_missing(fs.EMERGENCIA, values)) == {"emergency_phone"}
        assert fs.section_missing(fs.EMERGENCIA, {**values, "emergency_mobile": "5512345678"}) == {}

    def test_completeness_shape(self):
        result = fs.completeness(_values())
        assert result["complete"] is False
        assert set(result["sections"]) == set(fs.PATCH_SECTIONS)
        assert result["sections"]["alumno"]["complete"] is False

    def test_required_errors_are_drf_shaped(self):
        errors = fs.required_errors(_values())
        assert errors["alumno"]["child_dob"] == [fs.REQUIRED_MSG]


def test_every_patch_section_builds_a_serializer():
    for key in fs.PATCH_SECTIONS + ("inicio",):
        fields = serializer_class(key)().fields
        expected = {f.name for f in fs.SECTIONS[key].fields if not f.read_only}
        assert set(fields) == expected, key


def test_medical_fields_are_the_salud_section():
    salud = {f.name for f in fs.SALUD.fields if f.medical}
    assert salud == set(fs.REGISTRATION_MEDICAL_FIELDS)
