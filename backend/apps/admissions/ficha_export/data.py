"""
admissions/ficha_export/data.py — a Registration (and its padre / madre
blocks) as the values of the printed ficha.

``ficha_sheet(reg, medical_ok=...)`` returns a ``FichaSheet``: logical field
id → value (``cellmap.CELLS``), the chosen option of every «X» group
(``cellmap.MARKS``) and the labels to rewrite. Formatting follows the
school's original form: names, places and addresses in capitals, dates split
into día / mes / año as numbers (as in the original's own entries: a month
name such as «SEPTIEMBRE» does not fit its two-column box), phones as text
(a leading zero or a long number never turns into 5.5E+09), e-mails as
typed. The form's boxes are single lines, so free text (allergies,
conditions) is one line too.

Nothing goes outside the form's own cells: «No lo sé» (blood type) marks no
box, «Otro» (occupation) marks its box (the text stays in the concentrado),
and the electronic acceptance of the privacy notice (who, when, which
version) is document metadata (``description`` / ``keywords``), not ink.

Two boxes were added to the form on 2026-12-01: «BECA / DESCUENTO ASIGNADO»
(the case's agreements, voided ones left out, «Sin beca ni descuento» when
there is none: owner points B5) and «Celular de contacto» (the celular of
whoever filled the ficha: C7).

Health data appears only when ``medical_ok`` (``ficha.can_access_medical``:
the family's own session, or an admin once the family consented); otherwise
the block stays empty and the metadata says why.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal

from django.utils import timezone
from openpyxl.utils import coordinate_to_tuple

from apps.core.pdf_document import SCHOOL_TZ

from ..ficha_schema import choice_label, level_label
from ..guardians import join_name
from . import cellmap

MONTHS = (
    "ENERO",
    "FEBRERO",
    "MARZO",
    "ABRIL",
    "MAYO",
    "JUNIO",
    "JULIO",
    "AGOSTO",
    "SEPTIEMBRE",
    "OCTUBRE",
    "NOVIEMBRE",
    "DICIEMBRE",
)
_MONTHS_LOWER = tuple(m.lower() for m in MONTHS)

NOTE_MEDICAL_MASKED = (
    "Datos de salud reservados: solo los consulta la dirección, con la autorización de la familia."
)
NOT_APPLICABLE = "NO APLICA"
BLANK_CYCLE = "____-____"
NO_DISCOUNT = "Sin beca ni descuento"
FIRST_SCHOOL = "PRIMER INGRESO ESCOLAR"


@dataclass
class FichaSheet:
    """The printed ficha as data: what ``excel.py`` and ``pdf.py`` draw."""

    ciclo: str = ""
    values: dict[str, object] = field(default_factory=dict)
    marks: dict[str, str] = field(default_factory=dict)
    labels: dict[str, str] = field(default_factory=dict)
    medical_masked: bool = False
    # Document metadata (never drawn): the electronic acceptance as a sentence
    # and as search keywords.
    acceptance: str = ""
    keywords: str = ""
    # For the file name and the PDF title.
    child_paternal: str = ""
    child_given: str = ""

    @property
    def description(self) -> str:
        """The workbook's Description and the PDF's Subject."""
        notes = [self.acceptance, NOTE_MEDICAL_MASKED if self.medical_masked else ""]
        return "\n".join(n for n in notes if n)

    def cells(self) -> dict[str, object]:
        """``{cell: value}`` for every value, «X» and rewritten label."""
        out: dict[str, object] = {}
        for key, value in self.values.items():
            if value not in (None, ""):
                out[cellmap.CELLS[key]] = value
        for key, option in self.marks.items():
            box = cellmap.MARKS[key].get(option)
            if box:
                out[box] = cellmap.MARK
        for key, text in self.labels.items():
            out[cellmap.LABEL_CELLS[key]] = text
        return out


# ── formatting ───────────────────────────────────────────────────────────
def clean(value) -> str:
    """One line, single spaces ('' for None)."""
    return " ".join(str(value or "").split())


def upper(value) -> str:
    return clean(value).upper()


def split_date(prefix: str, value) -> dict[str, object]:
    if not isinstance(value, date):
        return {}
    return {
        f"{prefix}_dia": value.day,
        f"{prefix}_mes": value.month,
        f"{prefix}_anio": value.year,
    }


def short_grade(grade: str) -> str:
    """«1° Primaria» → «1°» (the level has its own box); «Maternal» → «MATERNAL»."""
    words = clean(grade).split()
    if len(words) == 2 and words[0].endswith("°"):
        return words[0]
    return upper(grade)


def gendered(label: str, sex: str) -> str:
    """«Divorciado/a» → «Divorciada» for a woman, «Divorciado» for a man."""
    if "/a" not in label:
        return label
    if sex == "femenino":
        return label.replace("o/a", "a")
    if sex == "masculino":
        return label.replace("/a", "")
    return label


def local_dt(value: datetime) -> datetime:
    return timezone.localtime(value, SCHOOL_TZ) if timezone.is_aware(value) else value


def long_datetime(value: datetime) -> str:
    """«20 de noviembre de 2026, 13:47 h (hora de la Ciudad de México)»."""
    local = local_dt(value)
    month = _MONTHS_LOWER[local.month - 1]
    return f"{local.day} de {month} de {local.year}, {local:%H:%M} h (hora de la Ciudad de México)"


def notice_version(reg) -> str:
    ver = reg.privacy_notice_version
    if ver is None:
        return ""
    return getattr(ver, "version", None) or str(ver)


def _signer(reg) -> str:
    return clean(reg.signed_name) or clean(reg.contact_name) or clean(reg.parent1_name)


def acceptance_line(reg) -> str:
    """«Aceptado electrónicamente por … el … · Aviso de privacidad versión …»."""
    if not reg.signed_at:
        return ""
    text = f"Aceptado electrónicamente por {_signer(reg)} el {long_datetime(reg.signed_at)}"
    version = notice_version(reg)
    if version:
        text += f" · Aviso de privacidad versión {version}"
    return text


def acceptance_keywords(reg) -> str:
    """«aceptación electrónica; aviso de privacidad 2026.1; 2026-11-20T13:47:00-06:00; Marta …»."""
    if not reg.signed_at:
        return ""
    version = notice_version(reg)
    parts = [
        "aceptación electrónica",
        f"aviso de privacidad {version}" if version else "",
        local_dt(reg.signed_at).isoformat(timespec="seconds"),
        _signer(reg),
    ]
    return "; ".join(p for p in parts if p)


# ── beca / descuento asignado ────────────────────────────────────────────
def percent_value(value) -> str:
    """Decimal('50.00') → «50 %», Decimal('12.5') → «12.5 %»."""
    return f"{Decimal(value).normalize():f} %"


def money_value(value) -> str:
    """Decimal('1500.00') → «$1,500»; Decimal('1500.50') → «$1,500.50»."""
    text = f"${Decimal(value):,.2f}"
    return text[:-3] if text.endswith(".00") else text


def _month_year(d: date) -> str:
    return f"{_MONTHS_LOWER[d.month - 1]} {d.year}"


def month_range(start: date, end: date) -> str:
    """«agosto 2027 a junio 2028»; «agosto a octubre 2027»; «marzo 2028»."""
    if start == end:
        return _month_year(start)
    if start.year == end.year:
        return f"{_MONTHS_LOWER[start.month - 1]} a {_month_year(end)}"
    return f"{_month_year(start)} a {_month_year(end)}"


_SHORT_MONTHS = re.compile(r"\b(" + "|".join(_MONTHS_LOWER) + r")\b")


def short_months(text: str) -> str:
    """«agosto 2027 a junio 2028» → «ago. 2027 a jun. 2028» (a line too long for its box)."""
    return _SHORT_MONTHS.sub(lambda m: f"{m.group(1)[:3]}.", text)


def fits_beca_line(text: str) -> bool:
    """True when ``text`` fits one line of the «BECA / DESCUENTO» box, measured
    with the box's own font (Times New Roman 10, as Excel prints it)."""
    from .pdf import run_width
    from .template import grid

    g = grid()
    r, c = coordinate_to_tuple(cellmap.CELLS["beca.linea_1"])
    _page, _x, _y, width, _h = g.box(cellmap.CELLS["beca.linea_1"])
    style = g.styles[(r, c)]
    return run_width(text, style.run(text)) <= width - 3.5  # Excel's side padding


def discount_duration(d) -> str:
    """How long an agreement lasts, in words: «1 ciclo, agosto 2027 a junio 2028»."""
    from ..models import AdmissionDiscount
    from ..process import discount_period, months_between

    K, D = AdmissionDiscount.Kind, AdmissionDiscount.Duration
    if d.kind == K.INSCRIPCION:  # paid once: the cycle it is for
        cycle = clean(d.pre_registration.cycle)
        return f"ciclo {cycle}" if cycle else ""
    start, end = discount_period(d)
    span = month_range(start, end) if start and end else ""
    if d.duration == D.PERMANENTE:
        return f"permanente, desde {_month_year(start)}" if start else "permanente"
    if d.duration == D.PERSONALIZADO:
        n = months_between(start, end)
        if n and span:
            return f"{n} {'mes' if n == 1 else 'meses'}, {span}"
        return span
    label = d.get_duration_display() if d.duration else ""
    return ", ".join(p for p in (label, span) if p)


def discount_parts(d) -> tuple[str, str]:
    """(«Beca en colegiatura: 50 % · 1 ciclo, agosto 2027 a junio 2028», «Autorizó: …»)."""
    value = percent_value(d.percent) if d.percent is not None else money_value(d.amount or 0)
    what = " · ".join(p for p in (f"{d.get_kind_display()}: {value}", discount_duration(d)) if p)
    who = f"Autorizó: {clean(d.authorized_by)}" if clean(d.authorized_by) else ""
    return what, who


def discount_line(d) -> str:
    """«Beca en colegiatura: 50 % · 1 ciclo, agosto 2027 a junio 2028 · Autorizó: …»."""
    return " · ".join(p for p in discount_parts(d) if p)


def discount_lines(reg) -> list[str]:
    """One line per beca or descuento of the case (voided ones left out)."""
    lead = reg.pre_registration if reg.pre_registration_id else None
    if lead is None:
        return []
    active = [d for d in lead.discounts.all() if d.voided_at is None]  # prefetched
    active.sort(key=lambda d: (d.created_at, d.pk))
    return [discount_line(d) for d in active]


def box_lines(reg) -> list[str]:
    """The two lines of the box: one agreement per line (a third and later
    ones share the second). When a line is too long for the box: a single
    agreement puts «Autorizó» on the second line; several authorised by the
    same person say it once, at the end; a line still too long shortens its
    month names («ago. 2027»)."""
    lead = reg.pre_registration if reg.pre_registration_id else None
    active = []
    if lead is not None:
        active = sorted(
            (d for d in lead.discounts.all() if d.voided_at is None),  # prefetched
            key=lambda d: (d.created_at, d.pk),
        )
    if not active:
        return [NO_DISCOUNT]
    parts = [discount_parts(d) for d in active]
    lines = [discount_line(d) for d in active]
    if len(lines) == 1 and not fits_beca_line(lines[0]):
        lines = [p for p in parts[0] if p]
    lines = [lines[0], "; ".join(lines[1:])] if len(lines) > 1 else lines
    whos = {who for _what, who in parts}
    if len(parts) > 1 and len(whos) == 1 and not all(map(fits_beca_line, lines)):
        (who,) = whos
        whats = [what for what, _who in parts]
        lines = [whats[0], " · ".join(p for p in ("; ".join(whats[1:]), who) if p)]
    return [line if fits_beca_line(line) else short_months(line) for line in lines]


def _discounts(sheet: FichaSheet, reg) -> None:
    lines = box_lines(reg)
    sheet.values["beca.linea_1"] = lines[0]
    sheet.values["beca.linea_2"] = lines[1] if len(lines) > 1 else ""


# ── the sheet ────────────────────────────────────────────────────────────
def _child_names(reg) -> tuple[str, str, str]:
    """(paterno, materno, nombre(s)); the old wizard's records fall back to
    the legacy first / last name pair."""
    given = clean(reg.child_given_names) or clean(reg.child_first_name)
    paternal = clean(reg.child_paternal_surname)
    maternal = clean(reg.child_maternal_surname)
    if not paternal and not maternal:
        words = clean(reg.child_last_name).split()
        paternal = words[0] if words else ""
        maternal = " ".join(words[1:])
    return paternal, maternal, given


def _guardian(sheet: FichaSheet, role: str, g) -> str:
    """Fill one parent block; returns the full name for its signature line."""
    if g is None:
        return ""
    if g.not_applicable:
        sheet.values[f"{role}.nombre"] = NOT_APPLICABLE
        return ""
    v = sheet.values
    v[f"{role}.apellido_paterno"] = upper(g.paternal_surname)
    v[f"{role}.apellido_materno"] = upper(g.maternal_surname)
    v[f"{role}.nombre"] = upper(g.given_names)
    v.update(split_date(f"{role}.nacimiento", g.dob))
    v[f"{role}.pais_nacimiento"] = upper(g.birth_country)
    v[f"{role}.estado_nacimiento"] = upper(g.birth_state)
    v[f"{role}.curp"] = upper(g.curp)
    v[f"{role}.celular"] = clean(g.mobile)
    v[f"{role}.telefono_oficina"] = clean(g.office_phone)
    v[f"{role}.extension"] = clean(g.office_ext)
    v[f"{role}.correo"] = clean(g.email)
    if g.sex:
        sheet.marks[f"{role}.sexo"] = g.sex
    if g.marital_status:
        sheet.marks[f"{role}.estado_civil"] = g.marital_status
        if g.marital_status in cellmap.RELABELED_MARITAL:
            label = gendered(choice_label("estado_civil", g.marital_status), g.sex)
            sheet.labels[f"{role}.estado_civil"] = label
    if g.education_level:
        sheet.marks[f"{role}.grado_academico"] = g.education_level
    if g.occupation:
        sheet.marks[f"{role}.ocupacion"] = g.occupation
    return upper(join_name(g.given_names, g.paternal_surname, g.maternal_surname))


def _health(sheet: FichaSheet, reg) -> None:
    v = sheet.values
    if reg.estatura:
        v["salud.estatura"] = f"{clean(reg.estatura)} cm"
    if reg.peso:
        v["salud.peso"] = f"{clean(reg.peso)} kg"
    if reg.blood_type in cellmap.BLOOD_BOXES:  # «no_se» has no box
        sheet.marks["salud.tipo_sangre"] = reg.blood_type
    if reg.has_allergies:
        sheet.marks["salud.alergias"] = reg.has_allergies
    if reg.has_allergies != "no":
        v["salud.alergias_cuales"] = clean(reg.allergies)
    parts = []
    if clean(reg.chronic_conditions):
        parts.append(clean(reg.chronic_conditions))
    if clean(reg.medical_notes):
        parts.append(f"Otras indicaciones médicas: {clean(reg.medical_notes)}")
    v["salud.enfermedades"] = "; ".join(parts)


def ficha_sheet(reg, *, medical_ok: bool, guardians: dict | None = None) -> FichaSheet:
    """The printed ficha of ``reg``. ``guardians``: ``{role: RegistrationGuardian}``."""
    if guardians is None:
        guardians = {g.role: g for g in reg.guardians.all()}
    paternal, maternal, given = _child_names(reg)
    sheet = FichaSheet(
        ciclo=clean(reg.cycle),
        medical_masked=not medical_ok,
        acceptance=acceptance_line(reg),
        keywords=acceptance_keywords(reg),
        child_paternal=paternal,
        child_given=given,
    )
    v = sheet.values
    v["ciclo"] = f"Ciclo Escolar {clean(reg.cycle)}".strip()
    v["alumno.apellido_paterno"] = upper(paternal)
    v["alumno.apellido_materno"] = upper(maternal)
    v["alumno.nombre"] = upper(given)
    nivel = upper(level_label(reg.level))
    grado = short_grade(reg.grade_applying)
    v["alumno.nivel"] = nivel
    v["alumno.grado"] = grado
    v["alumno.escuela_anterior"] = (
        FIRST_SCHOOL if reg.no_previous_school else upper(reg.previous_school)
    )
    v.update(split_date("alumno.nacimiento", reg.child_dob))
    v["alumno.pais_nacimiento"] = upper(reg.child_birth_country)
    v["alumno.estado_nacimiento"] = upper(reg.child_birth_state)
    v["alumno.curp"] = upper(reg.child_curp)
    if reg.child_sex:
        sheet.marks["alumno.sexo"] = reg.child_sex

    v["domicilio.calle"] = upper(reg.address_street)
    v["domicilio.num_ext"] = upper(reg.address_ext_number)
    v["domicilio.num_int"] = upper(reg.address_int_number)
    v["domicilio.entre_calles"] = upper(reg.address_between_streets)
    v["domicilio.estado"] = upper(reg.address_state)
    v["domicilio.municipio"] = upper(reg.address_municipality)
    v["domicilio.colonia"] = upper(reg.address_neighborhood)
    v["domicilio.codigo_postal"] = clean(reg.address_postal_code)
    v["domicilio.telefono_casa"] = clean(reg.home_phone)
    v["domicilio.celular_contacto"] = clean(reg.contact_phone) or clean(reg.parent1_phone)
    _discounts(sheet, reg)

    if medical_ok:
        _health(sheet, reg)

    padre = _guardian(sheet, "padre", guardians.get("padre"))
    madre = _guardian(sheet, "madre", guardians.get("madre"))

    surnames = clean(reg.emergency_surnames)
    names = clean(reg.emergency_given_names)
    if not surnames and not names and clean(reg.emergency_name):
        names = clean(reg.emergency_name)
    rel = clean(reg.emergency_rel)
    v["emergencia.apellidos"] = upper(surnames)
    v["emergencia.nombre"] = upper(f"{names} ({rel})" if names and rel else names)
    v["emergencia.telefono"] = clean(reg.emergency_phone)
    v["emergencia.celular"] = clean(reg.emergency_mobile)

    v["firma.alumno"] = upper(join_name(given, paternal, maternal))
    v["firma.nivel"] = nivel
    v["firma.grado"] = grado
    if reg.signed_at:
        v["firma.fecha"] = f"{local_dt(reg.signed_at):%d/%m/%Y}"
    v["firma.padre"] = padre
    v["firma.madre"] = madre
    return sheet


def blank_sheet() -> FichaSheet:
    """The ficha with nothing filled in (to print and fill by hand)."""
    return FichaSheet(values={"ciclo": f"Ciclo Escolar {BLANK_CYCLE}"})
