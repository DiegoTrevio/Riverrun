"""La voz de la marca en los textos que escribe la IA (anuncios, guiones, ideas): trato, tono, palabras propias, palabras
que el negocio no usa y sus lineamientos. Lo que se le pide a Claude aquí se dice y, además, las palabras que no usa se
revisan en lo que escribió."""

from __future__ import annotations

import re
import unicodedata
from typing import Any, Iterable

FORMALITY = {"tu": "informal, always «tú»", "tú": "informal, always «tú»", "usted": "formal, always «usted»"}


def _plain(text: Any) -> str:
    flat = unicodedata.normalize("NFKD", " ".join(str(text or "").lower().split()))
    return "".join(c for c in flat if not unicodedata.combining(c))


def _voice(project) -> dict:
    voice = (project.data.get("brand") or {}).get("voice")
    return voice if isinstance(voice, dict) else {}


def avoid_words(project) -> list[str]:
    return [w for w in (" ".join(str(x).split()) for x in _voice(project).get("words_avoid") or []) if w]


# Solo adjetivos: «caro» no debe encontrar «cara», ni «caso» «casa».
_ADJECTIVE = re.compile(r"(?:isimo|oso|ado|ivo|ico|ito)$|^(?:barato|unico|perfecto|viejo|nuevo|rapido|feo|falso|loco)$")


def _pattern(word: str) -> re.Pattern | None:
    """«barato» también encuentra «Baratos» y «barata»; una frase, solo completa (sin acentos ni mayúsculas)."""
    plain = _plain(word)
    if not re.search(r"\w", plain):
        return re.compile(re.escape(plain)) if plain else None
    stem = rf"{re.escape(plain[:-1])}[oa]" if _ADJECTIVE.search(plain) else re.escape(plain)
    return re.compile(rf"(?<!\w){stem}(?:e?s)?(?!\w)")


def avoided_in(texts: str | Iterable[str], words: Iterable[str]) -> list[str]:
    """Las palabras que el negocio no usa y que aparecen en estos textos."""
    text = _plain(texts if isinstance(texts, str) else " \n ".join(str(t or "") for t in texts))
    return [w for w in words if (p := _pattern(w)) and p.search(text)]


def rules_text(project) -> str:
    """La voz completa en inglés, para el pedido a Claude ("—" si el negocio no definió nada)."""
    from .brief import guidelines_of

    voice = _voice(project)
    if not voice:
        raw = (project.data.get("brand") or {}).get("voice")
        voice = {"tone": [raw]} if isinstance(raw, str) and raw.strip() else {}

    def listed(key: str) -> str:
        return ", ".join(" ".join(str(x).split()) for x in voice.get(key) or [])

    formality = str(voice.get("formality") or "").strip()
    bits = [
        f"tone: {listed('tone')}" if listed("tone") else "",
        f"form of address: {FORMALITY.get(formality.lower(), formality)}" if formality else "",
        f"words it likes: {listed('words_use')}" if listed("words_use") else "",
        f"example lines: {listed('examples')}" if listed("examples") else "",
        f"words it NEVER uses: {listed('words_avoid')}" if listed("words_avoid") else "",
        f"standing guidelines, follow them in every piece (Spanish): <<<{guidelines_of(project)}>>>" if guidelines_of(project) else "",
    ]
    return "; ".join(b for b in bits if b) or "—"
