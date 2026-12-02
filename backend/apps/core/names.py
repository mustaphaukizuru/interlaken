"""
core/names.py — people's names as an email or document shows them.

Owner points F1 (2026-12-01): a name typed «alexander de alba maya» or
«PAOLA MAYA CABELLO» greets the family as «Alexander de Alba Maya» and «Paola
Maya Cabello». Only the text shown changes; the stored data stays as typed.

A word already written with mixed case («McKenzie», «DeLuca») is the family's
own spelling and is kept. A word all in lower or upper case gets a capital
first letter; the Spanish particles («de», «del», «la», «las», «los», «y»)
stay lower case inside a name, never as its first word.
"""

from __future__ import annotations

PARTICLES = frozenset({"de", "del", "la", "las", "los", "y", "da", "das", "do", "dos"})


def _cap(part: str) -> str:
    """«maría-josé» → «María-José»; «o'brien» → «O'Brien»."""
    out = []
    upper_next = True
    for ch in part:
        if ch.isalpha():
            out.append(ch.upper() if upper_next else ch.lower())
            upper_next = False
        else:
            out.append(ch)
            upper_next = ch in "-'’"
    return "".join(out)


def name_case(value) -> str:
    """The display form of a person's name (see the module docstring). ``''`` stays ``''``."""
    text = " ".join(str(value or "").split())
    if not text:
        return ""
    words = text.split(" ")
    out = []
    for i, word in enumerate(words):
        letters = [ch for ch in word if ch.isalpha()]
        if not letters:
            out.append(word)
            continue
        uniform = all(ch.islower() for ch in letters) or all(ch.isupper() for ch in letters)
        if not uniform:
            out.append(word)  # the family's own capitals
        elif i > 0 and word.lower() in PARTICLES:
            out.append(word.lower())
        else:
            out.append(_cap(word))
    return " ".join(out)
