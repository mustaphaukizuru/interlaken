"""Owner points B4 (2026-12-01): «Beca en gastos administrativos» and the
«Becas y descuentos» report (who got which beca, its value and duration, who
authorised it; voided ones marked, never hidden). Synthetic data only."""

import csv
import datetime as dt
import io
from decimal import Decimal

import openpyxl
import pytest
from django.urls import reverse
from django.utils import timezone

from apps.accounts.factories import AdminFactory
from apps.core.models import AuditLog

from . import process
from .ficha_export.data import discount_line
from .models import AdmissionDiscount
from .process_fixtures import make_discount, make_lead, staff_client

pytestmark = pytest.mark.django_db

URL = "becas-export"
HEADERS = [
    "Alumno",
    "Grado",
    "Ciclo",
    "Tutor",
    "Tipo",
    "Valor",
    "Duración",
    "Meses",
    "Autorizó",
    "Nota",
    "Registrado por",
    "Fecha",
    "Estado",
    "Motivo de anulación",
]


def _rows_xlsx(resp):
    wb = openpyxl.load_workbook(
        io.BytesIO(b"".join(resp.streaming_content) if resp.streaming else resp.content)
    )
    ws = wb.active
    return [[c.value for c in row] for row in ws.iter_rows()]


def _rows_csv(resp):
    content = b"".join(resp.streaming_content) if resp.streaming else resp.content
    return list(csv.reader(io.StringIO(content.decode("utf-8-sig"))))


def _header_index(rows):
    return next(i for i, r in enumerate(rows) if r and r[0] == "Alumno")


class TestGastosAdminKind:
    def test_it_is_paid_once_like_inscripcion(self, admin_client):
        lead = make_lead()
        resp = admin_client.post(
            reverse("case-discounts", args=[lead.pk]),
            {
                "kind": "beca_gastos_admin",
                "percent": "50",
                "duration": "ciclo",
                "start_month": "2027-09-01",
                "authorized_by": "Dirección",
            },
            format="json",
        )
        assert resp.status_code == 201, resp.data
        d = AdmissionDiscount.objects.get()
        assert (d.duration, d.start_month, d.end_month) == ("", None, None)
        assert resp.data["kind_label"] == "Beca en gastos administrativos"
        assert resp.data["summary"] == "Beca 50% en gastos administrativos · ciclo 2027-2028"
        assert resp.data["months"] is None

    def test_the_printed_ficha_box_names_it(self):
        d = make_discount(
            make_lead(), kind="beca_gastos_admin", percent=None, amount=Decimal("1500"), duration=""
        )
        line = discount_line(d)
        assert line.startswith("Beca en gastos administrativos: $1,500")
        assert "ciclo 2027-2028" in line and "Autorizó: Dirección" in line
        assert process.discount_period(d) == (None, None)


class TestReport:
    @pytest.fixture
    def data(self):
        admin = AdminFactory(first_name="Laura", last_name="Directora")
        a = make_lead(child_first_name="Ana", child_last_name="Uno", cycle="2027-2028")
        b = make_lead(
            child_first_name="Beto",
            child_last_name="Dos",
            cycle="2026-2027",
            parent_phone="5598765432",
        )
        beca = make_discount(a, note="Hermano en 3° Primaria", created_by=admin)
        gastos = make_discount(a, kind="beca_gastos_admin", percent=Decimal("100"), duration="")
        anulada = make_discount(
            b,
            kind="descuento_colegiatura",
            percent=None,
            amount=Decimal("800"),
            duration="3_meses",
            voided_at=timezone.now(),
            void_reason="Error de captura",
        )
        old = timezone.make_aware(dt.datetime(2026, 9, 10, 12, 0))
        AdmissionDiscount.objects.filter(pk=anulada.pk).update(created_at=old)
        return {"beca": beca, "gastos": gastos, "anulada": anulada}

    def test_excel_is_the_default_with_every_agreement(self, admin_client, data):
        resp = admin_client.get(reverse(URL))
        assert resp.status_code == 200
        assert "spreadsheetml" in resp["Content-Type"]
        rows = _rows_xlsx(resp)
        h = _header_index(rows)
        assert rows[h] == HEADERS
        body = rows[h + 1 :]
        assert len(body) == 3
        by_type = {r[4]: r for r in body}
        beca = by_type["Beca en colegiatura"]
        assert beca[:5] == [
            "Ana Uno",
            "2° Primaria",
            "2027-2028",
            "Marta Ejemplo",
            "Beca en colegiatura",
        ]
        assert beca[5] == "20%"
        assert beca[6].startswith("1 ciclo, agosto 2027 a junio 2028")
        assert beca[7] == 11
        assert beca[8] == "Dirección" and beca[9] == "Hermano en 3° Primaria"
        assert beca[10] == "Laura Directora"
        assert beca[12] == "Vigente"
        gastos = by_type["Beca en gastos administrativos"]
        assert gastos[5] == "100%" and gastos[6] == "ciclo 2027-2028" and gastos[7] in (None, "")
        anulada = by_type["Descuento en colegiatura"]
        assert anulada[12] == "Anulada" and anulada[13] == "Error de captura"

    @pytest.mark.parametrize(
        "params,expected",
        [
            ({"ciclo": "2026-2027"}, {"Descuento en colegiatura"}),
            ({"tipo": "beca_gastos_admin"}, {"Beca en gastos administrativos"}),
            ({"estado": "vigente"}, {"Beca en colegiatura", "Beca en gastos administrativos"}),
            ({"estado": "anulada"}, {"Descuento en colegiatura"}),
            ({"desde": "2026-09-01", "hasta": "2026-09-30"}, {"Descuento en colegiatura"}),
            ({"desde": "2026-10-01"}, {"Beca en colegiatura", "Beca en gastos administrativos"}),
        ],
    )
    def test_filters(self, admin_client, data, params, expected):
        resp = admin_client.get(reverse(URL), {"fmt": "csv", **params})
        assert resp.status_code == 200
        rows = _rows_csv(resp)
        h = _header_index(rows)
        assert {r[4] for r in rows[h + 1 :] if r} == expected

    @pytest.mark.parametrize(
        "params,field",
        [
            ({"ciclo": "2027"}, "ciclo"),
            ({"tipo": "otro"}, "tipo"),
            ({"estado": "todas"}, "estado"),
            ({"desde": "ayer"}, "desde"),
            ({"desde": "2026-10-02", "hasta": "2026-10-01"}, "hasta"),
        ],
    )
    def test_bad_filters_are_explained(self, admin_client, data, params, field):
        resp = admin_client.get(reverse(URL), params)
        assert resp.status_code == 400
        assert field in resp.data

    def test_pdf_works(self, admin_client, data):
        resp = admin_client.get(reverse(URL), {"fmt": "pdf"})
        assert resp.status_code == 200
        assert resp["Content-Type"] == "application/pdf"

    def test_every_download_is_audited(self, admin_client, data):
        admin_client.get(reverse(URL), {"fmt": "xlsx", "estado": "vigente"})
        row = AuditLog.objects.get(object_type="export:becas-descuentos")
        assert row.object_id == "xlsx"

    def test_admisiones_staff_may_download_it(self, data):
        assert staff_client("admisiones").get(reverse(URL)).status_code == 200

    @pytest.mark.parametrize("areas", [("cafeteria",), ("caja",), ("visitas",)])
    def test_other_areas_may_not(self, data, areas):
        assert staff_client(*areas).get(reverse(URL)).status_code == 403

    def test_families_may_not(self, auth_client, data):
        assert auth_client.get(reverse(URL)).status_code == 403
