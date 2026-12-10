"""The Auditoría export speaks the words of the Auditoría page (apps/core/audit_labels.py)."""

import json
from pathlib import Path

import pytest

from apps.core import audit_labels

STORED = json.loads(
    Path(audit_labels.__file__).with_name("audit_labels.json").read_text(encoding="utf-8")
)

PORT = {
    "objectTypeLabel": audit_labels.object_type_label,
    "objectRef": audit_labels.object_ref,
    "contextLabel": audit_labels.context_label,
    "fieldLabel": audit_labels.field_label,
    "auditValueText": audit_labels.value_text,
    "changesSummary": audit_labels.changes_summary,
    "actorLabel": audit_labels.actor_label,
}


def test_every_example_of_the_page_gives_the_same_words_here():
    """The page's own code wrote these (auditLabels.shared.test.ts): input, and what it shows."""
    cases = STORED["cases"]
    assert len(cases) > 400
    assert {c["fn"] for c in cases} == set(PORT)
    wrong = [
        (c["fn"], c["args"], c["out"], PORT[c["fn"]](*c["args"]))
        for c in cases
        if PORT[c["fn"]](*c["args"]) != c["out"]
    ]
    assert wrong == [], f"{len(wrong)} of {len(cases)} examples differ, first: {wrong[:5]}"


def test_a_few_by_hand():
    assert audit_labels.object_ref("accounts.studentprofile", 12) == "Alumno #12"
    assert audit_labels.object_ref("export:payments csv", None) == "Exportación: pagos"
    assert audit_labels.context_label("cafeteria.wallet") == "Monedero de cafetería"
    assert audit_labels.context_label("codigo_desconocido") == ""
    assert audit_labels.actor_label("system:cron") == "Sistema"
    assert (
        audit_labels.changes_summary({"reason": "Pago en caja", "amount": [None, "150.00"]})
        == "Motivo: Pago en caja · Monto: $150.00"
    )
    assert (
        audit_labels.changes_summary({"status": ["active", "withdrawn"]})
        == "Estado: Activo → Baja definitiva"
    )


@pytest.mark.parametrize(
    ("value", "words"),
    [
        (1234.5, "$1,234.50"),
        (-20, "-$20.00"),
        (0, "$0.00"),
        (-0.001, "$0.00"),
    ],
)
def test_money(value, words):
    assert audit_labels.format_mxn(value) == words


def test_a_moment_is_shown_in_the_schools_time(settings):
    settings.TIME_ZONE = "America/Mexico_City"
    assert audit_labels.value_text("exam_at", "2026-12-02T16:30:00Z") == "2 dic 2026, 10:30"
    assert audit_labels.value_text("exam_at", "2026-12-02T10:30:00") == "2 dic 2026, 10:30"
    assert audit_labels.value_text("exam_at", "2026-13-45") == "2026-13-45"
