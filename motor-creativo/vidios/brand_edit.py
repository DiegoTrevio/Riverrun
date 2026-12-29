"""Revisar y confirmar un perfil de marca (marcas/<slug>/brand.yaml) campo por campo.

Lo usan la app web (pantalla Marcas) y la CLI (``marca-confirmar``). Nada extraído del sitio se usa hasta que se
confirma; editar un campo lo confirma con la fuente ``{quote: "editado por el usuario", url: ""}``.

Guardado atómico (archivo temporal + rename) y sin perder llaves que este módulo no conoce.
"""

from __future__ import annotations

import os
import re
import tempfile
import threading
from io import BytesIO
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import yaml

from . import brand_dna
from . import config as cfg

EDITED_QUOTE = "editado por el usuario"
UPLOADED_QUOTE = "logo subido por el usuario"
SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,80}")
HEX6_RE = re.compile(r"#[0-9a-fA-F]{6}")
HEX3_RE = re.compile(r"#[0-9a-fA-F]{3}")
EMAIL_RE = re.compile(r"[^@\s]{1,64}@[^@\s]{1,190}\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"\+?[\d\s().-]{7,25}")
LOGO_EXTS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP"}

EDIT_DEFAULTS: dict[str, Any] = {
    "logo_max_bytes": 5_000_000,      # tope del logo subido desde la app
    "products_preview": 12,           # miniaturas de productos en la pantalla Marcas
    "edit_max_text_chars": 400,            # campos de texto (descripción, público, dirección…)
    "edit_max_list_items": 15,             # listas (tono, palabras, motivos…)
    "edit_max_item_chars": 240,            # cada elemento de una lista
}

GROUPS = [("identidad", "Identidad"), ("voz", "Voz"), ("publico", "Público"), ("oferta", "Oferta"),
          ("contacto", "Contacto")]

# dotted field -> (group, label, kind, hint). kind: text | long | url | hex | list | formality | phone | whatsapp |
# email | socials | logo
FIELD_META: dict[str, tuple[str, str, str, str]] = {
    "name": ("identidad", "Nombre", "text", ""),
    "description": ("identidad", "Descripción", "long", ""),
    "website": ("identidad", "Sitio web", "url", ""),
    "logo": ("identidad", "Logo", "logo", "PNG con fondo transparente es lo ideal"),
    "colors.primary": ("identidad", "Color principal", "hex", "botones y fondos de marca"),
    "colors.on_primary": ("identidad", "Texto sobre el principal", "hex", ""),
    "colors.accent": ("identidad", "Color de acento", "hex", "sellos, descuentos, detalles"),
    "colors.on_accent": ("identidad", "Texto sobre el acento", "hex", ""),
    "colors.text": ("identidad", "Color del texto", "hex", ""),
    "colors.muted": ("identidad", "Texto secundario", "hex", ""),
    "web_fonts": ("identidad", "Tipografías del sitio", "list", "una por línea"),
    "voice.tone": ("voz", "Tono (3 adjetivos)", "list", "uno por línea"),
    "voice.words_use": ("voz", "Palabras que sí usa", "list", "una por línea"),
    "voice.words_avoid": ("voz", "Palabras que evita", "list", "una por línea"),
    "voice.formality": ("voz", "Trato", "formality", ""),
    "voice.examples": ("voz", "Frases de ejemplo", "list", "una por línea"),
    "audience.who": ("publico", "A quién le habla", "long", ""),
    "audience.pains": ("publico", "Problemas del cliente", "list", "uno por línea"),
    "audience.motives": ("publico", "Motivos de compra", "list", "uno por línea"),
    "audience.objections": ("publico", "Dudas que resuelve", "list", "una por línea"),
    "offer.value_props": ("oferta", "Propuestas de valor", "list", "una por línea"),
    "offer.guarantees": ("oferta", "Garantías y devoluciones", "list", "una por línea"),
    "offer.shipping": ("oferta", "Envíos", "long", "sin montos"),
    "contact.whatsapp": ("contacto", "WhatsApp", "whatsapp", "con lada, p. ej. +52 81 1234 5678"),
    "contact.phone": ("contacto", "Teléfono", "phone", ""),
    "contact.email": ("contacto", "Correo", "email", ""),
    "contact.address": ("contacto", "Dirección", "long", ""),
    "contact.hours": ("contacto", "Horario", "text", ""),
    "contact.website": ("contacto", "Sitio de contacto", "url", ""),
    "contact.socials": ("contacto", "Redes sociales", "socials", "una por línea: instagram: https://…"),
    "guidelines": ("voz", "Lineamientos (siempre y nunca)", "long", "para todos los textos, fotos y videos"),
}

_LOCK = threading.Lock()


class BrandEditError(ValueError):
    """Validation error shown to the user (Spanish). ``field`` = dotted field when it is about one field."""

    def __init__(self, message: str, field: str = "") -> None:
        super().__init__(message)
        self.field = field


def settings() -> dict:
    st = brand_dna.settings()
    return {k: st.get(k, v) for k, v in EDIT_DEFAULTS.items()}


# ----------------------------------------------------------------------------------------------- files


def brand_dir(slug: str) -> Path:
    if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug):
        raise BrandEditError("Nombre de marca inválido (minúsculas, números y guiones)")
    return cfg.BRANDS_DIR / slug


def brand_path(slug: str) -> Path:
    path = brand_dir(slug) / "brand.yaml"
    if not path.exists():
        raise cfg.ConfigError(f"No existe la marca '{slug}'")
    return path


def _read(slug: str) -> dict:
    data = yaml.safe_load(brand_path(slug).read_text(encoding="utf-8")) or {}
    if not isinstance(data, dict):
        raise cfg.ConfigError(f"brand.yaml de '{slug}' está dañado")
    return data


def _write(slug: str, data: dict) -> None:
    """Atomic: write a temp file in the same folder, then rename over brand.yaml."""
    path = brand_path(slug)
    text = yaml.safe_dump(data, allow_unicode=True, sort_keys=False, width=110)
    fd, tmp = tempfile.mkstemp(prefix=".brand-", suffix=".yaml", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


# ------------------------------------------------------------------------------------------ validation


def _label(field: str) -> str:
    return FIELD_META.get(field, ("", field))[1]


def _clean_url(value: str, field: str) -> str:
    value = value.strip()
    if not value:
        return ""
    if not re.match(r"^https?://", value, re.I):
        value = "https://" + value
    p = urlparse(value)
    if p.scheme not in ("http", "https") or "." not in p.netloc or " " in value or len(value) > 300:
        raise BrandEditError(f"{_label(field)}: dirección no válida ({value[:80]})", field)
    return value


def _text(value: Any, field: str, limit: int) -> str:
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        raise BrandEditError(f"{_label(field)}: debe ser texto", field)
    text = " ".join(str(value).split())
    if len(text) > limit:
        raise BrandEditError(f"{_label(field)}: máximo {limit} caracteres (tiene {len(text)})", field)
    return text


def validate(field: str, value: Any, st: dict | None = None) -> Any:
    """Clean and validate one value; raises BrandEditError (Spanish) on bad input."""
    st = st or settings()
    if field not in FIELD_META:
        raise BrandEditError(f"Campo desconocido: {field}", field)
    kind = FIELD_META[field][2]
    if value is None:
        value = [] if kind == "list" else ({} if kind == "socials" else "")
    if kind == "logo":
        raise BrandEditError("El logo se cambia subiendo una imagen", field)
    if kind == "list":
        if isinstance(value, str):
            value = value.splitlines()
        if not isinstance(value, list):
            raise BrandEditError(f"{_label(field)}: debe ser una lista", field)
        items = [_text(x, field, int(st["edit_max_item_chars"])) for x in value]
        items = list(dict.fromkeys(x for x in items if x))
        if len(items) > int(st["edit_max_list_items"]):
            raise BrandEditError(f"{_label(field)}: máximo {st['max_list_items']} elementos", field)
        if field == "voice.tone" and len(items) > 3:
            raise BrandEditError("Tono: máximo 3 adjetivos", field)
        return items
    if kind == "socials":
        if not isinstance(value, dict):
            raise BrandEditError(f"{_label(field)}: formato no válido", field)
        out = {}
        for net, url in value.items():
            net = str(net).strip().lower()
            if not re.fullmatch(r"[a-z0-9_]{1,20}", net):
                raise BrandEditError(f"{_label(field)}: red no válida ({net[:20]})", field)
            url = _clean_url(_text(url, field, 300), field)
            if url:
                out[net] = url
        if len(out) > 12:
            raise BrandEditError(f"{_label(field)}: máximo 12 redes", field)
        return out
    text = _text(value, field, int(st["edit_max_text_chars"]))
    if not text:
        return ""
    if kind == "hex":
        if HEX3_RE.fullmatch(text):
            text = "#" + "".join(c * 2 for c in text[1:])
        if not HEX6_RE.fullmatch(text):
            raise BrandEditError(f"{_label(field)}: color no válido '{text[:20]}' (usa #RRGGBB, p. ej. #0A3D91)", field)
        return text.upper()
    if kind == "url":
        return _clean_url(text, field)
    if kind == "email":
        text = text.removeprefix("mailto:")
        if not EMAIL_RE.fullmatch(text):
            raise BrandEditError(f"{_label(field)}: correo no válido", field)
        return text
    if kind in ("phone", "whatsapp"):
        digits = re.sub(r"\D", "", text)
        if not PHONE_RE.fullmatch(text) or not 7 <= len(digits) <= 15:
            raise BrandEditError(f"{_label(field)}: escribe solo números (7 a 15 dígitos, con lada)", field)
        if kind == "whatsapp":
            if len(digits) < 10:
                raise BrandEditError("WhatsApp: incluye la lada del país (p. ej. +52…)", field)
            return "+" + digits
        return text
    if kind == "formality":
        text = {"tú": "tu", "tu": "tu", "usted": "usted"}.get(text.lower(), None)
        if text is None:
            raise BrandEditError("Trato: elige tú o usted", field)
        return text
    if kind == "text" and len(text) > 120:
        raise BrandEditError(f"{_label(field)}: máximo 120 caracteres", field)
    return text


# ------------------------------------------------------------------------------------------- actions


def confirm_fields(slug: str, fields: list[str] | str) -> dict:
    """Mark fields as confirmed (``"all"`` = every field in brand_dna.FIELDS). Returns the saved profile."""
    with _LOCK:
        data = _read(slug)
        wanted = list(brand_dna.FIELDS) if fields in ("all", "todo") else list(fields or [])
        bad = [f for f in wanted if f not in brand_dna.FIELDS]
        if bad:
            raise BrandEditError(f"Campo desconocido: {', '.join(bad)}", bad[0])
        confirmed = data.setdefault("confirmed", {})
        for f in wanted:
            confirmed[f] = True
        _write(slug, data)
        return data


def update_fields(slug: str, values: dict, confirm: list[str] | None = None) -> dict:
    """Validate and save {dotted: value}. A changed field gets confirmed with source 'editado por el usuario'; an
    unchanged one is only confirmed (keeps its source). Everything is validated before anything is written."""
    if not isinstance(values, dict):
        raise BrandEditError("Formato no válido: se esperaba {campo: valor}")
    st = settings()
    clean = {f: validate(f, v, st) for f, v in values.items()}
    with _LOCK:
        data = _read(slug)
        confirmed = data.setdefault("confirmed", {})
        sources = data.setdefault("sources", {})
        for f, v in clean.items():
            if brand_dna.get_field(data, f) != v:
                brand_dna.set_field(data, f, v)
                if v in ("", [], {}):
                    sources.pop(f, None)
                else:
                    sources[f] = {"quote": EDITED_QUOTE, "url": ""}
            confirmed[f] = True
        bad = [f for f in confirm or [] if f not in brand_dna.FIELDS]
        if bad:
            raise BrandEditError(f"Campo desconocido: {', '.join(bad)}", bad[0])
        for f in confirm or []:
            confirmed[f] = True
        _write(slug, data)
        return data


def replace_logo(slug: str, filename: str, content: bytes) -> dict:
    """Save an uploaded logo as brand/logo.<ext> (PNG/JPG/WEBP, checked with Pillow) and confirm it."""
    st = settings()
    ext = Path(filename or "").suffix.lower()
    if ext not in LOGO_EXTS:
        raise BrandEditError("Sube el logo en PNG (ideal con fondo transparente), JPG o WEBP", "logo")
    if len(content) > int(st["logo_max_bytes"]):
        raise BrandEditError(f"El logo pesa demasiado (máximo {int(st['logo_max_bytes']) // 1_000_000} MB)", "logo")
    try:
        from PIL import Image

        with Image.open(BytesIO(content)) as im:
            im.verify()
            fmt = im.format
    except Exception as exc:
        raise BrandEditError("El archivo no es una imagen válida", "logo") from exc
    if fmt not in set(LOGO_EXTS.values()):
        raise BrandEditError("El archivo no es PNG, JPG ni WEBP", "logo")
    ext = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}[fmt]
    with _LOCK:
        data = _read(slug)
        bdir = brand_dir(slug) / "brand"
        bdir.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".logo-", suffix=ext, dir=bdir)
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
        for old in bdir.glob("logo.*"):
            old.unlink()
        os.replace(tmp, bdir / f"logo{ext}")
        data["logo"] = f"brand/logo{ext}"
        data.setdefault("sources", {})["logo"] = {"quote": UPLOADED_QUOTE, "url": ""}
        data.setdefault("confirmed", {})["logo"] = True
        _write(slug, data)
        return data


# ------------------------------------------------------------------------------------------- views


def counts(data: dict) -> tuple[int, int]:
    confirmed = data.get("confirmed") or {}
    return sum(1 for f in brand_dna.FIELDS if confirmed.get(f)), len(brand_dna.FIELDS)


def safe_source(src: Any) -> dict:
    """Source for the page: quote as text; url only if it is http(s) (never javascript: or file:)."""
    if not isinstance(src, dict):
        return {"quote": "", "url": ""}
    url = str(src.get("url") or "")
    return {"quote": str(src.get("quote") or "")[:400],
            "url": url if re.match(r"^https?://", url, re.I) and len(url) < 2000 else ""}


def field_view(data: dict) -> list[dict]:
    """Every confirmable field in brand_dna.FIELDS order, with its value, source, confirmed and empty flags."""
    confirmed = data.get("confirmed") or {}
    sources = data.get("sources") or {}
    empty = set(brand_dna.empty_fields(data))
    out = []
    for f in brand_dna.FIELDS:
        group, label, kind, hint = FIELD_META.get(f, ("identidad", f, "text", ""))
        value = brand_dna.get_field(data, f)
        if value is None:
            value = [] if kind == "list" else ({} if kind == "socials" else "")
        out.append({"id": f, "group": group, "label": label, "kind": kind, "hint": hint, "value": value,
                    "source": safe_source(sources.get(f)), "confirmed": bool(confirmed.get(f)),
                    "empty": f in empty})
    return out


def products_preview(slug: str, limit: int | None = None) -> dict:
    """Products exactly as productos.json has them (title, price string, first image, url)."""
    bdir = brand_dir(slug)
    brand_path(slug)
    items = brand_dna.load_products(bdir)
    limit = int(settings()["products_preview"]) if limit is None else limit
    out = []
    for p in items[: max(0, limit)]:
        if not isinstance(p, dict):
            continue
        imgs = [u for u in p.get("images") or [] if isinstance(u, str) and re.match(r"^https?://", u)]
        url = str(p.get("url") or "")
        out.append({"title": str(p.get("title") or ""), "price": str(p.get("price") or ""),
                    "compare_at_price": str(p.get("compare_at_price") or ""),
                    "currency": str(p.get("currency") or ""), "image": imgs[0] if imgs else "",
                    "url": url if re.match(r"^https?://", url) else ""})
    return {"count": len(items), "items": out}
