"""Creative direction: turns what the client asked for (the brief, in plain Spanish) into art direction for the prompts.

The brief ("en una terraza al atardecer, para Día de las Madres, ambiente cálido") is written by the business. Claude
turns it into short English art direction (setting, light, mood, props, palette, things to avoid) that every prompt
uses: photos, empty scenes of the faithful mode, first frames and video shots. Without ANTHROPIC_API_KEY the brief goes
to the prompts as a plain note, so a brief always changes the result.

Rules that never change, whatever the brief says:
- The AI never writes text, prices or logos into the image (Pillow writes the copy afterwards).
- The product stays identical to the photos (the constraints of prompts.py still close every prompt).
- A job with its own `style_override` (catalog photo on a clean background) ignores the direction.

The direction is cached in output/direccion.json by a hash of the brief, and every take records the hash it was made
with: when the brief changes, pieces made with the old one count as pending again (they are regenerated and charged).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any, Callable

from .config import Project

# Bump when the direction format or its prompt changes enough that old pieces should be redone.
DIRECTION_VERSION = "1"
FIELDS = ("environment", "light", "mood", "props", "palette", "avoid")
MAX_FIELD_CHARS = 300
MAX_BRIEF_CHARS = 1500
CACHE_FILE = "direccion.json"

SYSTEM = (
    "You are the art director of a commercial photo and video studio. You turn a client's brief, written in Spanish "
    "by a small business, into precise English art direction for photorealistic AI image and video models. You "
    "describe real, photographable places, light and props, in concrete physical terms (materials, time of day, "
    "light source and direction, color temperature), never vague adjectives like 'stunning' or '8k'."
)

INSTRUCTION = """Product: {noun} — {description}
Product type: {subject_type}
Brand: {brand}
Audience: {audience}
Brand colors: {colors}

Client brief (Spanish, written by the business):
<<<
{brief}
>>>

Write art direction that makes every photo and video of this product match the brief. Rules:
- Only what the brief asks for or clearly implies; leave a field empty if the brief says nothing about it.
- The product itself is fixed: never describe changes to its shape, color, label or packaging.
- No text, letters, prices, discounts, logos or signs in the scene (text is added later by a designer).
- People: only if the brief asks for them; describe them without faces in close-up (hands, silhouettes, back view).
- Real-world, photographable and coherent with the product type; nothing fantastical unless the brief asks for it.
- Use the brand colors only as subtle accents (props, fabrics, light gels) when they fit the brief.
- Each field: one or two short English sentences, at most 50 words.

Reply with ONLY a JSON object:
{{"environment": "where the product is (surface, place, background)",
  "light": "light source, direction, softness, color temperature, time of day",
  "mood": "the feeling and color grade of the images",
  "props": "objects around the product that tell the story of the brief",
  "palette": "dominant colors of the scene",
  "avoid": "things that would contradict the brief",
  "summary_es": "one short Spanish sentence for the business describing the direction"}}"""

Log = Callable[[str], None]


def _clean(text: Any) -> str:
    return " ".join(str(text or "").split())


def brief_of(project: Project) -> str:
    return _clean(project.data.get("brief"))[:MAX_BRIEF_CHARS]


def brief_hash(project: Project) -> str:
    """Hash of the brief in effect ('' = no brief). Only the brief matters: the direction is derived from it."""
    brief = brief_of(project)
    if not brief:
        return ""
    return hashlib.sha256(f"{DIRECTION_VERSION}|{brief}".encode()).hexdigest()[:12]


def _cache_path(project: Project) -> Path:
    return project.dir / "output" / CACHE_FILE           # shared by every variant and tier of the product


def _read_cache(project: Project) -> dict:
    try:
        data = json.loads(_cache_path(project).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _sanitize(raw: dict) -> dict:
    out = {}
    for key in FIELDS:
        value = _clean(raw.get(key))
        value = (value if key == "avoid" else _scrub(value))[:MAX_FIELD_CHARS]
        if value:
            out[key] = value
    summary = _clean(raw.get("summary_es"))[:MAX_FIELD_CHARS]
    if summary:
        out["summary_es"] = summary
    return out


MAX_NOTE_CHARS = 600
# Prices, percentages and requests for written things never reach an image prompt: the copy is added by the designer.
_PRICE = re.compile(r"[$€£]\s?\d[\d.,]*|\d[\d.,]*\s?(%|mxn|usd|pesos|dólares|dolares)", re.I)
_WRITTEN = re.compile(r"\b(text|texts|letter|letters|lettering|typography|caption|sign|signs|signage|poster|banner|"
                      r"logo|logos|price|prices|discount|sale|letrero|letreros|cartel|texto|textos|precio|precios|"
                      r"descuento|oferta|logotipo)\b", re.I)


def _scrub(text: str) -> str:
    """Drop prices and every sentence that asks for written things (signs, prices, logos) in the image."""
    text = _PRICE.sub("", text)
    keep = [s for s in re.split(r"(?<=[.;!?])\s+", text) if s.strip() and not _WRITTEN.search(s)]
    return _clean(" ".join(keep))


def fallback_direction(project: Project) -> dict:
    """No Claude: the brief goes to the prompts as a note (image models read Spanish well enough)."""
    note = _scrub(brief_of(project))[:MAX_NOTE_CHARS]
    if not note:
        return {}
    return {"notes": f"Client brief, match its place, light and mood (never draw its text, prices or logos): {note}"}


def _brand_bits(project: Project) -> tuple[str, str, str]:
    brand = project.data.get("brand") or {}
    audience = brand.get("audience") or {}
    who = audience.get("who") if isinstance(audience, dict) else audience
    colors = brand.get("colors") or {}
    palette = ", ".join(f"{k} {v}" for k, v in colors.items() if v) if isinstance(colors, dict) else ""
    return _clean(brand.get("name")) or "—", _clean(who) or "—", palette or "—"


def ask_claude(project: Project, model: str, client: Any = None) -> dict:
    if client is None:
        import anthropic

        client = anthropic.Anthropic()
    from .prompts import noun_of

    name, audience, colors = _brand_bits(project)
    product = project.data.get("product") or {}
    description = _clean(product.get("description") or project.vehicle.get("description") or product.get("title"))
    msg = client.messages.create(
        model=model,
        max_tokens=700,
        system=SYSTEM,
        messages=[{"role": "user", "content": INSTRUCTION.format(
            noun=noun_of(project), description=description[:600] or "—", subject_type=project.subject_type or "—",
            brand=name, audience=audience[:400], colors=colors, brief=brief_of(project))}],
    )
    text = "".join(getattr(b, "text", "") for b in msg.content)
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError("la dirección creativa no devolvió JSON")
    return _sanitize(json.loads(match.group(0)))


def ensure_direction(project: Project, log: Log = print, client: Any = None) -> dict:
    """Compute (once per brief) and cache the direction; returns it ({} without a brief). Never stops a run."""
    h = brief_hash(project)
    if not h:
        return {}
    cfg = project.settings.get("direction") or {}
    can_ask = bool(cfg.get("enabled", True) and (client is not None or os.getenv("ANTHROPIC_API_KEY")))
    cached = _read_cache(project)
    if cached.get("hash") == h and isinstance(cached.get("direction"), dict):
        if cached.get("source") == "claude" or not can_ask:
            return cached["direction"]                  # a note cached without a key is upgraded once a key exists
    direction: dict = {}
    source = "nota"
    failed = False
    if can_ask:
        try:
            direction = ask_claude(project, cfg.get("model") or (project.settings.get("director") or {}).get(
                "model", "claude-sonnet-5-5"), client)
            source = "claude"
        except Exception as exc:                          # the brief still reaches the prompts as a note
            failed = True
            log(f"  ⚠ no pude preparar la dirección creativa con Claude ({exc}); uso el pedido tal cual")
    if not direction:
        direction = fallback_direction(project)
        source = "nota"
    if not failed:                                        # after a failure, the next run asks Claude again
        _write_cache(project, {"hash": h, "source": source, "brief": brief_of(project), "direction": direction}, log)
    summary = direction.get("summary_es") or brief_of(project)[:140]
    log(f"  🎬 dirección creativa según tu pedido: {summary}")
    return direction


def _write_cache(project: Project, data: dict, log: Log) -> None:
    """Atomic write with a unique temp name: jobs of several tiers or variants may write at the same time."""
    import uuid

    path = _cache_path(project)
    tmp = path.with_name(f".{CACHE_FILE}.{uuid.uuid4().hex}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except OSError as exc:                                # the run goes on with the direction in memory
        log(f"  ⚠ no pude guardar la dirección creativa ({exc})")
        tmp.unlink(missing_ok=True)


def direction_of(project: Project, job: dict | None = None) -> dict:
    """The cached direction for the brief in effect, or {} (no brief, or a job with its own style_override).

    If the brief changed and the direction was not computed yet, the brief itself is used as a note."""
    if (job or {}).get("style_override") or project.data.get("_no_direction"):
        return {}
    h = brief_hash(project)
    if not h:
        return {}
    cached = _read_cache(project)
    if cached.get("hash") == h and isinstance(cached.get("direction"), dict):
        return cached["direction"]
    return fallback_direction(project)


def take_key(project: Project, job: dict | None = None) -> str:
    """What a take records as `direction`: the brief hash, or '' for jobs the brief does not affect."""
    if (job or {}).get("style_override"):
        return ""
    return brief_hash(project)


def is_current(project: Project, take: dict, job: dict | None = None) -> bool:
    """A finished take still matches what the client asks for now."""
    return str(take.get("direction") or "") == take_key(project, job)


def art_direction_text(direction: dict) -> str:
    """Mood, props and palette as one prompt section (setting and light replace the style's own)."""
    parts = []
    for label, key in (("Mood", "mood"), ("Props", "props"), ("Palette", "palette")):
        if direction.get(key):
            parts.append(f"{label}: {direction[key].rstrip('. ')}")
    if direction.get("notes"):
        parts.append(direction["notes"].rstrip(". "))
    return ". ".join(parts)


def qc_text(direction: dict) -> str:
    """What the QC should also check: that the piece matches the client's brief."""
    bits = [direction.get(k, "") for k in ("environment", "light", "mood")] + [direction.get("notes", "")]
    text = " ".join(b for b in bits if b)
    return f" It must also match the client's brief: {text}" if text else ""
