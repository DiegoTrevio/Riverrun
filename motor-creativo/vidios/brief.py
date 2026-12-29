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
MAX_GUIDELINES_CHARS = 1000   # the same limit as BrandBody.guidelines (service_models.py)
CACHE_FILE = "direccion.json"

SYSTEM = (
    "You are the art director of a commercial photo and video studio. You turn a client's brief, written in Spanish "
    "by a small business, into precise English art direction for photorealistic AI image and video models. You "
    "describe real, photographable places, light and props, in concrete physical terms (materials, time of day, "
    "light source and direction, color temperature), never vague adjectives like 'stunning' or '8k'."
)
# Con un estilo animado o dibujado (vidios/looks.py) el mismo director, sin «fotorrealista»; el realista no cambia.
SYSTEM_DRAWN = (
    "You are the art director of a commercial animation and illustration studio. You turn a client's brief, written "
    "in Spanish by a small business, into precise English art direction for AI image and video models in one fixed "
    "visual style. You describe places, light and props in concrete terms (materials, time of day, light source and "
    "direction, color temperature), never vague adjectives like 'stunning' or '8k'."
)
REAL_RULE = "- Real-world, photographable and coherent with the product type; nothing fantastical unless the brief asks for it."
DRAWN_RULE = ("- Everything is drawn in that visual style ({style}): places, light and props that fit the style and the "
              "product type; never describe live-action footage or real photographs.")

INSTRUCTION = """Product: {noun} — {description}
Product type: {subject_type}
Brand: {brand}
Audience: {audience}
Brand colors: {colors}{style_line}

Client brief (Spanish, written by the business):
<<<
{brief}
>>>
{guidelines}
Write art direction that makes every photo and video of this product match the brief. Rules:
- Only what the brief or the guidelines ask for or clearly imply; leave a field empty if they say nothing about it.
- Everything the client does not want to see goes in "avoid", item by item.
- The product itself is fixed: never describe changes to its shape, color, label or packaging.
- No text, letters, prices, discounts, logos or signs in the scene (text is added later by a designer).
- People: only if the brief asks for them; describe them without faces in close-up (hands, silhouettes, back view).
{world_rule}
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


def guidelines_of(project: Project) -> str:
    """The brand's standing guidelines (what every piece must always or never have), '' if the business wrote none."""
    brand = project.data.get("brand") or {}
    return _clean(brand.get("guidelines"))[:MAX_GUIDELINES_CHARS] if isinstance(brand, dict) else ""


def _look_key(project: Project) -> str:
    """'' con el estilo realista (así no cambian los hashes de lo que ya se hizo); si no, la clave del estilo."""
    from . import looks

    return "" if looks.is_real(project) else looks.key_of(project)


def brief_hash(project: Project) -> str:
    """Hash of the brief, the brand guidelines and the visual style in effect ('' = none of them, realistic style). A
    piece made with another brief, other guidelines or another style counts as pending again (an animated video never
    reuses a realistic take)."""
    brief = brief_of(project)
    look = _look_key(project)
    rules = guidelines_of(project)
    if not brief and not look and not rules:
        return ""
    key = f"{DIRECTION_VERSION}|{brief}" + (f"|look:{look}" if look else "") + (f"|rules:{rules}" if rules else "")
    return hashlib.sha256(key.encode()).hexdigest()[:12]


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
                      r"descuentos?|ofertas?|promoci[oó]n(?:es)?|promos?|rebajas?|cup[oó]n(?:es)?|gratis|mensualidad(?:es)?|"
                      r"enganche|sin intereses|[2-9]\s?x\s?1|3\s?x\s?2|logotipo)\b", re.I)


# «sin texto», «nunca logos, personas ni animales»: a written thing that is NOT wanted stays as the client said it. Cutting
# words out of a prohibition can turn it around («sin texto sobre fondos oscuros» → «sobre fondos oscuros»).
# «Sin intereses», «sin enganche» o «sin costo» es una oferta que pide escribir, no algo que no quiere ver.
_NEGATION = re.compile(r"\b(sin(?! (?:intereses|enganche|anticipo|costo|cargo))|no|nunca|jam[aá]s|ni|nada de|ning[uú]n|ninguna?|evitar?|eviten|prohibido|without|never|avoid|don't)\b", re.I)
_PARTS = re.compile(r"\s*(?:[,;:]|\b(?:y|e|o|u|pero|and|or|but)\b)\s*", re.I)
_WANTED = re.compile(r"\b(con|que|pon|ponga|pongan|agrega|agreguen|incluye|incluyan|quiero|lleva|diga|digan|with|add|put|that|saying)\b", re.I)
_LIST_WORDS = 3          # «personas», «otras marcas»: an item of the list that a negation opened


def _asks_written(clause: str, negated: bool) -> tuple[bool, bool]:
    """(the clause asks to draw something written, a negation is still open after it)."""
    asks = False
    for part in _PARTS.split(clause):
        no = _NEGATION.search(part)
        written = _WRITTEN.search(part)
        if no:
            asks = asks or bool(written and written.start() < no.start() and not negated)
            negated = True
        elif part.strip():
            negated = negated and len(part.split()) <= _LIST_WORDS and not _WANTED.search(part)
            asks = asks or bool(written and not negated)
    return asks, negated


def _unwritten(sentence: str) -> str:
    """The part of a sentence that can reach an image prompt: all of it unless it asks for something written; then, the
    clauses before that request («mesa con flores, y un letrero que diga…» → the table) and any later prohibition."""
    keep, asked, negated = [], False, False
    for clause in re.split(r"(?<=[,;])\s+", sentence):
        asks, negated = _asks_written(clause, negated)
        if asks:
            asked = True
        elif not asked or _NEGATION.match(clause.strip()):
            keep.append(clause)
    text = " ".join(keep)
    return text.strip(" ,;") if asked else text


def _scrub(text: str) -> str:
    """Drop prices and what asks for written things (signs, prices, logos) in the image; the rest of the brief stays."""
    text = _PRICE.sub("", text)
    keep = (_unwritten(s) for s in re.split(r"(?<=[.;!?])\s+", text) if s.strip())
    return _clean(" ".join(s for s in keep if s))


def guidelines_note(project: Project) -> str:
    """The brand guidelines as one line for an image prompt ('' without guidelines)."""
    rules = _scrub(guidelines_of(project))[:MAX_GUIDELINES_CHARS]
    return f"Standing guidelines of the brand, respect them in the image (never draw them as text): {rules}" if rules else ""


def fallback_direction(project: Project) -> dict:
    """No Claude: the brief and the guidelines go to the prompts as notes (image models read Spanish well enough)."""
    note = _scrub(brief_of(project))[:MAX_NOTE_CHARS]
    parts = [f"Client brief, match its place, light and mood (never draw its text, prices or logos): {note}" if note else "",
             guidelines_note(project)]
    notes = ". ".join(p.rstrip(". ") for p in parts if p)
    return {"notes": notes} if notes else {}


def _brand_bits(project: Project) -> tuple[str, str, str]:
    brand = project.data.get("brand") or {}
    audience = brand.get("audience") or {}
    who = audience.get("who") if isinstance(audience, dict) else audience
    colors = brand.get("colors") or {}
    palette = ", ".join(f"{k} {v}" for k, v in colors.items() if v) if isinstance(colors, dict) else ""
    return _clean(brand.get("name")) or "—", _clean(who) or "—", palette or "—"


GUIDELINES = """
Standing guidelines of the brand, for every piece (Spanish). Apply the ones about what is seen; ignore the ones about
wording. If the brief of this piece asks for something different, the brief wins:
<<<
{rules}
>>>
"""


def ask_claude(project: Project, model: str, client: Any = None) -> dict:
    if client is None:
        import anthropic

        client = anthropic.Anthropic()
    from .prompts import noun_of

    from . import looks

    name, audience, colors = _brand_bits(project)
    real = looks.is_real(project)
    style_line = "" if real else f"\nVisual style of every image and video: {looks.label(project)} — {looks.text(project, 'photo')}"
    product = project.data.get("product") or {}
    description = _clean(product.get("description") or project.vehicle.get("description") or product.get("title"))
    msg = client.messages.create(
        model=model,
        max_tokens=700,
        system=SYSTEM if real else SYSTEM_DRAWN,
        messages=[{"role": "user", "content": INSTRUCTION.format(
            noun=noun_of(project), description=description[:600] or "—", subject_type=project.subject_type or "—",
            brand=name, audience=audience[:400], colors=colors, brief=brief_of(project) or "—",
            guidelines=GUIDELINES.format(rules=guidelines_of(project)) if guidelines_of(project) else "", style_line=style_line,
            world_rule=REAL_RULE if real else DRAWN_RULE.format(style=looks.label(project)))}],
    )
    text = "".join(getattr(b, "text", "") for b in msg.content)
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError("la dirección creativa no devolvió JSON")
    return _sanitize(json.loads(match.group(0)))


def ensure_direction(project: Project, log: Log = print, client: Any = None) -> dict:
    """Compute (once per brief) and cache the direction; returns it ({} without a brief). Never stops a run."""
    h = brief_hash(project)
    if not h or not (brief_of(project) or guidelines_of(project)):   # solo un estilo: no hay dirección que preparar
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
    summary = direction.get("summary_es") or (brief_of(project) or guidelines_of(project))[:140]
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
    if not h or not (brief_of(project) or guidelines_of(project)):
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
    out = f" It must also match the client's brief: {text}" if text else ""
    avoid = direction.get("avoid", "").rstrip(". ")
    return out + (f" The client does not want to see: {avoid}. If any of it appears, it is a serious problem." if avoid else "")
