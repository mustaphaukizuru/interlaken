"""
admissions/becas_report.py — «Becas y descuentos» report (owner points B4, 2026-12-01).

Rene: «I need to be able to get an Excel report of all the becas and descuentos
I gave and to whom». One row per agreement (``AdmissionDiscount``), voided
ones included and marked, never hidden. Excel by default, plus PDF and CSV.

GET /api/v1/admissions/becas/export/?fmt=xlsx|pdf|csv
    &ciclo=2027-2028 &tipo=<kind> &desde=YYYY-MM-DD &hasta=YYYY-MM-DD
    &estado=vigente|anulada

Administrators and the ``admisiones`` area. Throttled and audited like every
export (``record_export``, ``object_type='export:becas-descuentos'``).
"""

from datetime import date, datetime, time, timedelta

from django.utils import timezone
from rest_framework import generics
from rest_framework.exceptions import ValidationError

from apps.core.exporting import AdminExportMixin, Col, ExportSpec
from apps.core.permissions import IsAdmin

from . import cycles, process
from .ficha_export.data import discount_duration
from .models import AdmissionDiscount
from .serializers import child_full_name

ESTADOS = {"vigente": "Vigente", "anulada": "Anulada"}


def _state(d) -> str:
    return ESTADOS["anulada"] if d.voided_at else ESTADOS["vigente"]


def _months(d):
    return process.months_between(*process.discount_period(d))


def _registered_by(d) -> str:
    user = d.created_by
    if user is None:
        return ""
    return (user.full_name or "").strip() or user.email or ""


BECAS_EXPORT = ExportSpec(
    filename_prefix="becas_y_descuentos",
    audit_entity="becas-descuentos",
    title="Becas y descuentos",
    sheet_title="Becas y descuentos",
    columns=[
        Col("alumno", "Alumno", getter=lambda d: child_full_name(d.pre_registration), width=26),
        Col("grado", "Grado", getter=lambda d: d.pre_registration.grade_applying, width=14),
        Col("ciclo", "Ciclo", getter=lambda d: d.pre_registration.cycle, width=11),
        Col("tutor", "Tutor", getter=lambda d: d.pre_registration.parent_name, width=24),
        Col("tipo", "Tipo", getter=lambda d: d.get_kind_display(), width=26),
        Col("valor", "Valor", getter=process.discount_value_text, width=12, fmt="text"),
        Col("duracion", "Duración", getter=discount_duration, width=30),
        Col("meses", "Meses", getter=_months, width=8, fmt="int"),
        Col("authorized_by", "Autorizó", width=20),
        Col("note", "Nota", width=30),
        Col("registrado_por", "Registrado por", getter=_registered_by, width=24),
        Col("created_at", "Fecha", width=17, fmt="datetime"),
        Col("estado", "Estado", getter=_state, width=10),
        Col("void_reason", "Motivo de anulación", width=28),
    ],
)


def _day_start(day: date) -> datetime:
    """Midnight of ``day`` in the school's time zone."""
    return timezone.make_aware(datetime.combine(day, time.min))


def _date_param(params, key: str) -> date | None:
    raw = (params.get(key) or "").strip()
    if not raw:
        return None
    try:
        return date.fromisoformat(raw)
    except ValueError:
        raise ValidationError({key: ["Use una fecha AAAA-MM-DD."]}) from None


class BecasExportView(AdminExportMixin, generics.ListAPIView):
    """The report file; see the module docstring for the filters."""

    admin_area = "admisiones"
    permission_classes = [IsAdmin]
    export_spec = BECAS_EXPORT
    default_export_format = "xlsx"

    def get_queryset(self):
        params = self.request.query_params
        qs = AdmissionDiscount.objects.select_related("pre_registration", "created_by").order_by(
            "created_at", "id"
        )
        ciclo = (params.get("ciclo") or "").strip()
        if ciclo:
            if cycles.parse_cycle(ciclo) is None:
                raise ValidationError({"ciclo": ["Use un ciclo como 2027-2028."]})
            qs = qs.filter(pre_registration__cycle=ciclo)
        tipo = (params.get("tipo") or "").strip()
        if tipo:
            if tipo not in AdmissionDiscount.Kind.values:
                raise ValidationError({"tipo": ["Elija un tipo de la lista."]})
            qs = qs.filter(kind=tipo)
        desde, hasta = _date_param(params, "desde"), _date_param(params, "hasta")
        if desde and hasta and hasta < desde:
            raise ValidationError(
                {"hasta": ["La fecha final debe ser igual o posterior a la inicial."]}
            )
        if desde:
            qs = qs.filter(created_at__gte=_day_start(desde))
        if hasta:
            qs = qs.filter(created_at__lt=_day_start(hasta + timedelta(days=1)))
        estado = (params.get("estado") or "").strip()
        if estado:
            if estado not in ESTADOS:
                raise ValidationError({"estado": ["Use vigente o anulada."]})
            qs = qs.filter(voided_at__isnull=(estado == "vigente"))
        return qs
