"""
core/audit_labels.py — the Auditoría export in the words of the Auditoría page.

The page shows «Alumno #12», «Monedero de cafetería», «Monto: $150.00»
(frontend/src/components/admin/auditLabels.ts). The export came from here and
still printed the stored codes: ``accounts.studentprofile``,
``cafeteria.wallet``, ``{"amount": [null, "150.00"]}``.

There is one set of words. ``audit_labels.json`` beside this file is a copy of
the page's tables (``data``) plus examples (``cases``: input and the words the
page shows for it). A front-end test fails when the copy is out of date; the
tests here replay every example through the functions below, so the two sides
cannot drift apart without a red test on one of them.

The functions are a line-for-line port of the TypeScript ones and keep their
names in snake_case. Unknown codes fall back to a neutral word, never to the
code itself, as on the page.
"""

from __future__ import annotations

import json
import math
import re
from datetime import date, datetime
from functools import lru_cache
from pathlib import Path

_FILE = Path(__file__).with_name("audit_labels.json")
_MONTHS = ("ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic")
_ISO_DATETIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}")
_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SYSTEM = re.compile(r"^(system|sistema)(:|$)", re.IGNORECASE)
_BULK = re.compile(r"^bulk:([^:]+)")
_SCREEN = re.compile(r"^[\w-]+: (.+)$")
_NUMBER = re.compile(r"^\s*[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)\s*$")
DASH = "—"


@lru_cache(maxsize=1)
def _data() -> dict:
    data = json.loads(_FILE.read_text(encoding="utf-8"))["data"]
    data["context"] = [(re.compile(source), label) for source, label in data["context"]]
    data["moneyKeys"] = set(data["moneyKeys"])
    return data


def _capital(text: str) -> str:
    return text[:1].upper() + text[1:] if text else text


def _noun(object_type: str):
    return _data()["model"].get(object_type.split(".")[-1].lower())


def _parse_type(object_type: str) -> dict:
    prefix, *rest = object_type.split(":")
    tail = ":".join(rest)
    if rest and prefix == "bulk":
        return {"kind": "bulk", "noun": _noun(tail)}
    if rest and prefix in ("export", "import"):
        return {"kind": prefix, "dataset": _data()["dataset"].get(tail.split(" ")[0], "")}
    return {"kind": "model", "noun": _noun(object_type)}


def object_type_label(object_type: str) -> str:
    """«Movimiento de cafetería», «Acción masiva: alumnos», «Exportación: pagos»."""
    t = _parse_type(object_type or "")
    if t["kind"] == "export":
        return f"Exportación: {t['dataset']}" if t["dataset"] else "Exportación"
    if t["kind"] == "import":
        return f"Importación: {t['dataset']}" if t["dataset"] else "Importación"
    if t["kind"] == "bulk":
        return f"Acción masiva: {t['noun'][1]}" if t["noun"] else "Acción masiva"
    return _capital(t["noun"][0]) if t["noun"] else "Registro"


def object_ref(object_type: str, object_id) -> str:
    """«Movimiento de cafetería #123» (the Objeto column)."""
    object_type = object_type or ""
    ident = "" if object_id is None else _js_string(object_id).strip()
    label = object_type_label(object_type)
    return f"{label} #{ident}" if ident and _parse_type(object_type)["kind"] == "model" else label


def actor_label(label) -> str:
    """Empty, «system» or «system:<job>» (cron, webhook, signal) is the system."""
    value = (label or "").strip()
    return "Sistema" if not value or _SYSTEM.match(value) else value


def context_label(context) -> str:
    """A context in words; an unknown code is left out, not shown raw."""
    if not context:
        return ""
    bulk = _BULK.match(context)
    if bulk:
        noun = _noun(bulk.group(1))
        return f"Acción masiva: {noun[1]}" if noun else "Acción masiva"
    for pattern, label in _data()["context"]:
        if pattern.search(context):
            return label
    screen = _SCREEN.match(context)
    if screen:
        return _capital(screen.group(1))
    return context if " " in context else ""


def field_label(key: str) -> str:
    data = _data()
    if key in data["field"]:
        return data["field"][key]
    parts = key.split(".")
    if len(parts) > 1 and parts[1] and parts[0] in data["section"]:
        sub = parts[1]
        return f"{data['section'][parts[0]]}: {data['subfield'].get(sub, sub.replace('_', ' '))}"
    return _capital(re.sub(r"[_.]", " ", key))


def _js_string(value) -> str:
    """``String(value)`` as the page's code sees a JSON value."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and math.isfinite(value) and value == int(value):
        return str(int(value))
    return str(value)


def format_mxn(value: float) -> str:
    """«$1,234.50», «-$20.00»: the page's ``toLocaleString('es-MX', MXN)``."""
    sign = "-" if value < 0 and round(abs(value), 2) != 0 else ""
    return f"{sign}${abs(value):,.2f}"


def _date_text(text: str) -> str | None:
    """«2 dic 2026», «2 dic 2026, 10:30» in the school's time zone."""
    try:
        if _ISO_DATE.match(text):
            day = date.fromisoformat(text)
            return f"{day.day} {_MONTHS[day.month - 1]} {day.year}"
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is not None:
        from django.utils import timezone

        moment = timezone.localtime(moment)
    return f"{moment.day} {_MONTHS[moment.month - 1]} {moment.year}, {moment:%H:%M}"


def value_text(key: str, value, depth: int = 0) -> str:
    """One stored value in words: «$150.00», «Sí», «2 dic 2026», «Baja definitiva»."""
    if value is None or value == "":
        return DASH
    if isinstance(value, bool):
        return "Sí" if value else "No"
    if isinstance(value, list | tuple):
        return ", ".join(value_text(key, v, depth + 1) for v in value) if value else DASH
    if isinstance(value, dict):
        if not value:
            return DASH
        if depth > 0:
            return f"{len(value)} {'dato' if len(value) == 1 else 'datos'}"
        return " · ".join(
            f"{field_label(str(k))}: {value_text(str(k), v, depth + 1)}" for k, v in value.items()
        )
    data = _data()
    text = _js_string(value)
    if key in data["moneyKeys"] and text.strip() != "" and _NUMBER.match(text):
        return format_mxn(float(text))
    if key == "transaction_type" and text in data["txType"]:
        return data["txType"][text]
    if text in data["value"]:
        return data["value"][text]
    if _ISO_DATETIME.match(text) or _ISO_DATE.match(text):
        formatted = _date_text(text)
        if formatted:
            return formatted
    return text


def changes_summary(changes) -> str:
    """A row's ``changes`` in a line, the reason first: «Motivo: Pago en caja · Monto: $150.00»."""
    if not changes or not isinstance(changes, dict):
        return DASH
    parts: list[str] = []
    reason = changes.get("reason")
    if isinstance(reason, str) and reason:
        parts.append(f"Motivo: {reason}")
    for key, value in changes.items():
        if key == "reason":
            continue
        key = str(key)
        if isinstance(value, list | tuple) and len(value) == 2:
            # A new record has no «before»: «Monto: $25.00», not «Monto: — → $25.00».
            before, after = (None if v is None or v == "" else v for v in value)
            if before is None and after is None:
                continue
            if before is None:
                parts.append(f"{field_label(key)}: {value_text(key, after, 1)}")
            else:
                parts.append(
                    f"{field_label(key)}: {value_text(key, before, 1)} → {value_text(key, after, 1)}"
                )
        else:
            parts.append(f"{field_label(key)}: {value_text(key, value, 1)}")
    return " · ".join(parts) if parts else DASH
