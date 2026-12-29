"""Optional 'director' step: Claude looks at the reference photos and writes an exact vehicle description.

A precise description (make/model if visible, color, finish, wheels, lights, decals) is the single biggest
lever for keeping the generated vehicle faithful across shots.
"""

from __future__ import annotations

import base64
import mimetypes
import os
import re
from pathlib import Path

from .voice import avoided_in

MAX_IMAGES = 6
MAX_BYTES = 4_500_000

SYSTEM = (
    "You are a precise commercial art director (products and vehicles) preparing prompts for a photorealistic "
    "AI video model. Describe only what is visible. Never invent details."
)

INSTRUCTION = (
    "These photos all show the same {noun}. Write ONE English noun phrase (max 60 words) that identifies it "
    "precisely for a video model: brand and model only if you are confident, shape, exact colors and finish "
    "(matte, gloss, metallic, satin), materials, distinctive parts, labels or printed graphics, and notable "
    "details (wheels, lights, caps, straps, buttons, livery…). No sentences, no preamble, no quotes. Examples: "
    "matte black Porsche 911 Turbo S (992) with satin black multi-spoke wheels and yellow brake calipers | "
    "tall frosted glass perfume bottle with a faceted gold cap and amber liquid"
)

CLASSIFY = """These photos all show the same item. Choose the profile that fits it best from this list:
{choices}
Then describe the item as ONE English noun phrase (max 60 words) for a video model: brand and model only if you are
confident, shape, exact colors and finish, materials, labels or printed graphics and notable details.
Reply with ONLY JSON: {{"type": "<one profile id from the list>", "description": "<noun phrase>", "noun": "<1-3 word English noun for the item, e.g. sneaker, perfume bottle, motorcycle>"}}"""


def _shrink(path: Path) -> bytes | None:
    try:
        from io import BytesIO

        from PIL import Image  # optional dependency
    except ImportError:
        return None
    img = Image.open(path).convert("RGB")
    img.thumbnail((1600, 1600))
    buf = BytesIO()
    img.save(buf, "JPEG", quality=88)
    return buf.getvalue()


def _image_block(path: Path) -> dict | None:
    data = path.read_bytes()
    media = mimetypes.guess_type(path.name)[0] or "image/jpeg"
    if len(data) > MAX_BYTES:
        data = _shrink(path)
        if not data:
            return None
        media = "image/jpeg"
    return {"type": "image", "source": {"type": "base64", "media_type": media, "data": base64.b64encode(data).decode()}}


def classify_subject(references: list[Path], choices: dict[str, str], model: str, client=None) -> dict:
    """Pick the best subject profile for the photos and describe the item. choices = {id: label}."""
    import json

    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            raise RuntimeError("ANTHROPIC_API_KEY no está definida")
        import anthropic

        client = anthropic.Anthropic()
    blocks = [b for b in (_image_block(p) for p in references[:MAX_IMAGES]) if b]
    if not blocks:
        raise RuntimeError("No pude leer ninguna foto")
    listing = "\n".join(f"- {k}: {v}" for k, v in choices.items())
    msg = client.messages.create(
        model=model,
        max_tokens=300,
        system=SYSTEM,
        messages=[{"role": "user", "content": [*blocks, {"type": "text", "text": CLASSIFY.format(choices=listing)}]}],
    )
    raw = "".join(getattr(b, "text", "") for b in msg.content)
    m = re.search(r"\{.*\}", raw, re.S)
    data = json.loads(m.group(0)) if m else {}
    kind = data.get("type") if data.get("type") in choices else None
    fallback = "producto" if "producto" in choices else next(iter(choices))
    return {
        "type": kind or fallback,
        "description": " ".join(str(data.get("description") or "").split()),
        "noun": " ".join(str(data.get("noun") or "").split()),
    }


def describe_vehicle(references: list[Path], noun: str, model: str) -> str:
    if not os.getenv("ANTHROPIC_API_KEY"):
        raise RuntimeError("ANTHROPIC_API_KEY no está definida")
    import anthropic

    blocks = [b for b in (_image_block(p) for p in references[:MAX_IMAGES]) if b]
    if not blocks:
        raise RuntimeError("No pude leer ninguna foto de referencia (¿más de 4.5 MB sin Pillow instalado?)")
    client = anthropic.Anthropic()
    msg = client.messages.create(
        model=model,
        max_tokens=200,
        system=SYSTEM,
        messages=[{"role": "user", "content": [*blocks, {"type": "text", "text": INSTRUCTION.format(noun=noun)}]}],
    )
    text = "".join(getattr(b, "text", "") for b in msg.content).strip().strip("'\"")
    return " ".join(text.split())


VIEW = """This is the product photo that will be cut out and placed into a new, separately generated scene.
Describe ONLY how it was photographed, so the new scene can be shot to match:
- camera: height and angle relative to the product (e.g. "slightly above, about 20 degrees down, three-quarter front
  view from the left") and the apparent lens ("normal 50mm", "wide", "telephoto, flat perspective");
- light: where the main light comes from (left/right/front/back/top), how hard it is, and its color temperature.
Reply with ONLY JSON: {"camera": "...", "light": "..."}"""


def describe_view(path: Path, model: str, client=None) -> dict:
    """Camera angle/lens and key-light direction of the hero photo (so the empty scene is shot to match)."""
    import json

    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            raise RuntimeError("ANTHROPIC_API_KEY no está definida")
        import anthropic

        client = anthropic.Anthropic()
    block = _image_block(path)
    if not block:
        raise RuntimeError(f"No pude leer {path.name}")
    msg = client.messages.create(model=model, max_tokens=200, system=SYSTEM,
                                 messages=[{"role": "user", "content": [block, {"type": "text", "text": VIEW}]}])
    raw = "".join(getattr(b, "text", "") for b in msg.content)
    m = re.search(r"\{.*\}", raw, re.S)
    data = json.loads(m.group(0)) if m else {}
    return {k: " ".join(str(data.get(k) or "").split()) for k in ("camera", "light") if data.get(k)}


def _short(text, words: int) -> str:
    """At most `words` words. Cutting an offer changes it ("Envío gratis en compras mayores a…"): then there is no text."""
    from .ad_copy import FREE_WORDS, OFFER_WORDS, _plain
    from .offers import unbacked_offers

    whole = " ".join(str(text or "").split()).strip("'\"")
    parts = whole.split()
    if len(parts) <= words:
        return whole
    offer = "%" in whole or unbacked_offers(whole, "") or re.search(rf"\b(?:{'|'.join([*OFFER_WORDS, *FREE_WORDS])})\b", _plain(whole))
    return "" if offer else " ".join(parts[:words])


SLIDES = """Write the middle slides of an Instagram carousel in {language} for this product: {description} ({noun}){brand}.
Write exactly {n} slides; each one shows ONE concrete benefit or detail that is visible or certain from the
description (materials, design, use). Rules per slide: title max 5 words, text max 16 words.
No emojis, no hashtags, no prices, no numbers you don't know, no claims like "the best", no discounts,
instalments, down payments, free things or low prices unless the description says so.
Reply with ONLY JSON: {{"slides": [{{"title": "...", "subtitle": "..."}}]}}"""

FALLBACK_SLIDES = {
    "es": [{"title": "Cada detalle cuenta", "subtitle": "Materiales y acabados pensados para durar."},
           {"title": "Hecho para tu día", "subtitle": "Se adapta a lo que haces, sin complicaciones."},
           {"title": "Diseño que se nota", "subtitle": "Líneas limpias que hablan por sí solas."}],
    "en": [{"title": "Every detail matters", "subtitle": "Materials and finishes made to last."},
           {"title": "Made for your day", "subtitle": "Fits what you do, no fuss."},
           {"title": "Design you can see", "subtitle": "Clean lines that speak for themselves."}],
}


def _voice_line(voice: str) -> str:
    return f"\nBrand voice to follow: {voice}" if voice and voice != "—" else ""


def write_slides(description: str, noun: str, n: int, language: str = "es", model: str = "claude-sonnet-5-5",
                 brand_name: str = "", client=None, voice: str = "", avoid: list[str] | None = None) -> list[dict]:
    """Benefit slides for a carousel (cached by the caller). Falls back to safe generic text without Claude."""
    import json

    def fallback() -> list[dict]:
        base = FALLBACK_SLIDES.get(language, FALLBACK_SLIDES["es"])
        return [dict(base[i % len(base)]) for i in range(n)]

    if n <= 0:
        return []
    try:
        if client is None:
            if not os.getenv("ANTHROPIC_API_KEY"):
                return fallback()
            import anthropic

            client = anthropic.Anthropic()
        prompt = SLIDES.format(language=LANG_NAMES.get(language, language), description=description or noun,
                               noun=noun, n=n, brand=f" by {brand_name}" if brand_name else "") + _voice_line(voice)
        msg = client.messages.create(model=model, max_tokens=500, messages=[{"role": "user", "content": prompt}])
        raw = "".join(getattr(b, "text", "") for b in msg.content)
        m = re.search(r"\{.*\}", raw, re.S)
        slides = (json.loads(m.group(0)) if m else {}).get("slides") or []
    except Exception:
        return fallback()
    out = []
    for i in range(n):
        sl = slides[i] if i < len(slides) and isinstance(slides[i], dict) else fallback()[i]
        if avoided_in([sl.get("title"), sl.get("subtitle")], avoid or []):
            sl = fallback()[i]
        slide = {"title": _short(sl.get("title"), 5), "subtitle": _short(sl.get("subtitle"), 16)}
        out.append(slide if slide["title"] else fallback()[i])
    return out


LANG_NAMES = {"es": "Spanish (Mexico)", "en": "English", "pt": "Portuguese (Brazil)", "fr": "French"}

COPY = """Write short advertising copy in {language} for this product: {description} ({noun}){brand}.
Rules: title max 6 words, punchy and premium; subtitle max 14 words with one concrete benefit; cta max 3 words.
No emojis, no hashtags, no quotes, no prices, no invented claims (no "the best", no numbers you don't know,
no discounts, instalments, down payments, free things or low prices unless the description says so).
Reply with ONLY JSON: {{"title": "...", "subtitle": "...", "cta": "..."}}"""

FALLBACK_COPY = {
    "es": {"title": "Diseñado para destacar", "subtitle": "Calidad que se nota en cada detalle.", "cta": "Compra ahora"},
    "en": {"title": "Made to stand out", "subtitle": "Quality you can see in every detail.", "cta": "Shop now"},
}


def write_copy(description: str, noun: str, language: str = "es", model: str = "claude-sonnet-5-5",
               brand_name: str = "", client=None, voice: str = "", avoid: list[str] | None = None) -> dict:
    """Headline / subtitle / CTA for designs. Falls back to neutral copy when Claude is unavailable."""
    import json

    fallback = dict(FALLBACK_COPY.get(language, FALLBACK_COPY["es"]))
    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            return fallback
        import anthropic

        client = anthropic.Anthropic()
    prompt = COPY.format(language=LANG_NAMES.get(language, language), description=description or noun, noun=noun,
                         brand=f", brand {brand_name}" if brand_name else "") + _voice_line(voice)
    try:
        msg = client.messages.create(model=model, max_tokens=200,
                                     messages=[{"role": "user", "content": prompt}])
        raw = "".join(getattr(b, "text", "") for b in msg.content)
        m = re.search(r"\{.*\}", raw, re.S)
        data = json.loads(m.group(0)) if m else {}
    except Exception:
        return fallback
    out = {}
    for key, limit in (("title", 6), ("subtitle", 14), ("cta", 3)):
        text = _short(data.get(key), limit)
        out[key] = text if text and not avoided_in(str(data.get(key)), avoid or []) else fallback[key]
    return out
