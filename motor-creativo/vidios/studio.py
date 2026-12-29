"""Image studio: ideas to choose from, variations, style cloning, translated designs and editing with words.

Original take on the image tools of AI ad studios (idea decks, variations, "clone this look", translate, chat edit),
built on what the engine already guarantees:
  - ideas: Claude proposes concepts for the product (angle, what to show, copy). Never prices or invented figures.
  - variaciones: 1-4 images of one brief in 1:1, 4:5, 9:16 or 16:9, each an EMPTY AI scene + the REAL product
    composited pixel-exact (faithful mode), with a different composition per image.
  - clonar: a reference image the business likes → Claude describes its place, light, mood, props and composition
    (never its text, logos, brands, people or product) → that description is the brief of a set of variations.
  - traducir: the designs re-rendered in another language for free (no Higgsfield): Claude translates the copy and
    every number (prices, sizes, dates) must come back identical or the original text is kept.
  - editar: "change the title to…" is applied for free on that design; "marble background" regenerates only the
    scene (the product stays the real photo). Text edits can't introduce figures that aren't in the product data.

Claude calls take an optional `client` (tests pass a fake). Files live in output/estudio/.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any, Callable

from .config import Project
from .offers import unbacked_offers

Log = Callable[[str], None]
STUDIO_DIR = "estudio"
FORMATS = ("1:1", "4:5", "9:16", "16:9")
VARIATION_PREFIX = "var"
CLONE_PREFIX = "clon"
DEFAULT_TWISTS = [
    "a balanced eye-level composition with the surface filling the lower third",
    "a closer, more intimate crop: the surface and a few props fill the frame around the product area",
    "a wider view that shows more of the surrounding place, with depth and soft background detail",
    "an asymmetric composition: props grouped on one side, calm negative space on the other",
]
DEFAULT_LANGUAGES = {"es": "Spanish", "en": "English", "pt": "Portuguese", "fr": "French"}
# Copy keys that are never translated nor edited by words: prices and their derived badge come from the product.
FIXED_COPY_KEYS = ("price", "price_before", "language", "discount")
EDIT_TEXT_KEYS = ("title", "subtitle", "cta", "tag", "tagline")
_NUM = re.compile(r"\d+(?:[.,]\d+)*")
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
COLOR_ROLES = ("primary", "on_primary", "accent", "on_accent", "text", "muted")


class StudioError(RuntimeError):
    """A request the studio can't do; the message is Spanish, for the business."""


# ============================================================================ shared
def studio_cfg(project: Project) -> dict:
    return dict(project.settings.get("studio") or {})


def studio_dir(project: Project) -> Path:
    return project.output_dir / STUDIO_DIR


def has_claude() -> bool:
    return bool(os.getenv("ANTHROPIC_API_KEY"))


def claude_client() -> Any:
    import anthropic

    return anthropic.Anthropic()


def _client(client: Any, what: str) -> Any:
    if client is not None:
        return client
    if not has_claude():
        raise StudioError(f"{what} necesita Claude configurado en el motor")
    return claude_client()


def _model(project: Project) -> str:
    return (project.settings.get("director") or {}).get("model", "claude-sonnet-5-5")


def _clean(text: Any, limit: int = 400) -> str:
    return " ".join(str(text or "").split())[:limit]


def _ask_json(client: Any, model: str, system: str, content: Any, max_tokens: int) -> Any:
    """First JSON object (or array) in Claude's reply, even with words before or after it."""
    msg = client.messages.create(model=model, max_tokens=max_tokens, system=system,
                                 messages=[{"role": "user", "content": content}])
    text = "".join(getattr(b, "text", "") for b in msg.content)
    decoder = json.JSONDecoder()
    for pos, ch in enumerate(text):
        if ch in "{[":
            try:
                value, _ = decoder.raw_decode(text, pos)
            except json.JSONDecodeError:
                continue
            if isinstance(value, (dict, list)) and value:
                return value
    raise StudioError("Claude no devolvió una respuesta válida; intenta de nuevo")


def _write_json(path: Path, data: Any) -> None:
    import uuid

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def numbers_in(text: str) -> list[str]:
    """Figures exactly as written ("1,199", "1.5", "100"), sorted (a multiset: word order changes across languages).
    Separators are kept, so "1.5" never counts as "15" nor "11.99" as "1,199"."""
    return sorted(_NUM.findall(str(text or "")))


def allowed_numbers(project: Project) -> set[str]:
    """Every figure the business gave for this product: only these may appear in copy written or edited by words."""
    product = project.data.get("product") or {}
    copy = project.data.get("copy") or {}
    texts = [product.get("title"), product.get("description"), json.dumps(copy, ensure_ascii=False)]
    return {n for t in texts for n in numbers_in(str(t or ""))}


def invented_figures(text: str, allowed: set[str]) -> bool:
    return any(n not in allowed for n in numbers_in(text))


# Offer and quantity claims without digits ("gratis", "dos por uno"): only allowed if the business already says them.
DEFAULT_CLAIM_WORDS = [
    "gratis", "regalo", "descuento", "rebaja", "oferta", "promoción", "promocion", "mitad de precio", "dos por uno",
    "tres por dos", "al costo", "el más barato", "el mas barato", "liquidación", "liquidacion", "envío gratis",
    "free", "discount", "off", "half price", "buy one get one", "cheapest", "clearance",
    "garantía", "garantia", "warranty", "certificado", "premiado", "el mejor", "número uno", "best", "award",
]


def product_text(project: Project) -> str:
    product = project.data.get("product") or {}
    copy = project.data.get("copy") or {}
    props = ((project.data.get("brand") or {}).get("offer") or {}).get("value_props") or []     # Claude reads them as facts
    return "\n".join([str(product.get("title") or ""), str(product.get("description") or ""), *map(str, props),
                      json.dumps(copy, ensure_ascii=False)]).lower()


def invented_claim(project: Project, text: str) -> bool:
    """A figure or an offer/quantity claim that isn't in the product data (rule: the assistant never invents)."""
    if invented_figures(text, allowed_numbers(project)):
        return True
    low, known = f" {str(text or '').lower()} ", product_text(project)
    if unbacked_offers(text, product_text(project)):
        return True
    words = studio_cfg(project).get("claim_words") or DEFAULT_CLAIM_WORDS
    return any(re.search(rf"(?<!\w){re.escape(w)}(?!\w)", low) and w not in known for w in words)


def without_figures(text: str) -> str:
    """Drops every sentence with a digit (scene descriptions from a reference or an edit never need prices or counts)."""
    keep = [s for s in re.split(r"(?<=[.;!?])\s+", str(text or "")) if s.strip() and not re.search(r"\d", s)]
    return " ".join(keep)


def _brand_context(project: Project) -> str:
    brand = project.data.get("brand") or {}
    from .voice import rules_text

    voice = rules_text(project)
    audience = brand.get("audience") or {}
    offer = brand.get("offer") or {}
    bits = [f"Brand: {_clean(brand.get('name'), 120) or '—'}"]
    if voice != "—":
        bits.append(f"Voice: {voice}")
    if isinstance(audience, dict) and audience.get("who"):
        bits.append(f"Audience: {_clean(audience['who'], 300)}")
    if isinstance(offer, dict) and offer.get("value_props"):
        bits.append(f"Value props: {'; '.join(map(str, offer['value_props']))[:400]}")
    return "\n".join(bits)


def _product_context(project: Project) -> str:
    from .prompts import noun_of

    product = project.data.get("product") or {}
    desc = _clean(product.get("description") or project.vehicle.get("description"), 600)
    return f"Product: {_clean(product.get('title'), 200) or noun_of(project)} ({noun_of(project)}) — {desc or '—'}"


# ============================================================================ ideas
IDEAS_SYSTEM = (
    "You are the creative director of a small-business ad studio. You propose distinct, concrete photo concepts that "
    "a real photographer could shoot of the business's real product. You write for the business in clear Spanish, "
    "without marketing jargon. You never invent prices, discounts, figures, awards, reviews or claims."
)
IDEAS_PROMPT = """{product}
{brand}
Current brief of the business: {brief}
Theme the business wants now: {theme}

Propose {n} different concepts for photos of this product. Each one must change the angle (who it is for, moment of
use, emotion, season or benefit) and describe a real, photographable scene where the product is the hero.
Rules:
- "pedido": 1-3 Spanish sentences describing the scene (place, light, ambience, props). No text, signs, prices or
  logos in the scene. No faces in close-up.
- "texto": Spanish copy for the design: title (max 6 words), subtitle (max 14 words), cta (max 3 words). No prices,
  percentages, numbers or claims that aren't in the product data.
- "titulo" (max 6 words) and "angulo" (one sentence) explain the idea to the business.

Reply with ONLY JSON: {{"ideas": [{{"titulo": "", "angulo": "", "pedido": "", "texto": {{"title": "", "subtitle": "", "cta": ""}}}}]}}"""


def make_ideas(project: Project, n: int, theme: str = "", client: Any = None) -> list[dict]:
    """Concept cards for the business to keep or discard. Raises StudioError without Claude."""
    from .brief import _scrub, brief_of
    from .voice import avoid_words, avoided_in

    never = avoid_words(project)
    client = _client(client, "Las ideas")
    raw = _ask_json(client, _model(project), IDEAS_SYSTEM, IDEAS_PROMPT.format(
        product=_product_context(project), brand=_brand_context(project), brief=brief_of(project) or "—",
        theme=_clean(theme, 300) or "—", n=n), 400 + 260 * n)
    items = raw.get("ideas") if isinstance(raw, dict) else raw
    out = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        asked = _clean(item.get("pedido"), 600)
        pedido = _scrub(asked)                             # checked whole: «dos frascos, promoción 2x1» minus the offer still sells two
        if not pedido or invented_claim(project, asked):
            continue                                       # a scene that asks for an invented figure or offer
        texto_in = item.get("texto") if isinstance(item.get("texto"), dict) else {}
        texto = {}
        for key, words in (("title", 6), ("subtitle", 14), ("cta", 3)):
            value = " ".join(_clean(texto_in.get(key), 200).split()[:words])
            if value and not invented_claim(project, value) and not avoided_in(value, never):
                texto[key] = value
        titulo, angulo = _clean(item.get("titulo"), 80), _clean(item.get("angulo"), 300)
        out.append({"titulo": titulo if titulo and not invented_claim(project, titulo) else pedido[:60],
                    "angulo": angulo if not invented_claim(project, angulo) else "", "pedido": pedido, "texto": texto})
        if len(out) >= n:
            break
    if not out:
        raise StudioError("No salieron ideas útiles; intenta de nuevo o cambia el tema")
    return out


def save_ideas(project: Project, name: str, ideas: list[dict]) -> Path:
    path = studio_dir(project) / f"ideas-{name}.json"
    _write_json(path, {"ideas": ideas})
    return path


# ============================================================================ variations and clone
def _hero(project: Project) -> dict:
    from .images import imageset

    return next((s for s in imageset(project).get("shots", []) if s.get("id") == "01-hero"), None) or {}


def check_format(fmt: str) -> str:
    if fmt not in FORMATS:
        raise StudioError(f"formato: usa {', '.join(FORMATS)}")
    return fmt


def variation_key(project: Project, prefix: str, fmt: str, extra: str = "") -> str:
    """Same brief + format (+ reference) → same images: asking again costs nothing. `extra` makes a new set."""
    from .brief import brief_hash

    raw = json.dumps([prefix, fmt, brief_hash(project), extra], ensure_ascii=False)
    return hashlib.sha1(raw.encode()).hexdigest()[:8]


def variation_jobs(project: Project, n: int, fmt: str, key: str, prefix: str = VARIATION_PREFIX) -> list[dict]:
    """n faithful image jobs (empty scene + real product) of the brief in effect, each with its own composition."""
    check_format(fmt)
    sc = studio_cfg(project)
    cap = int(sc.get("variations_max", 4))
    if not 1 <= n <= cap:
        raise StudioError(f"cantidad: entre 1 y {cap}")
    hero = _hero(project)
    box = ((sc.get("formats") or {}).get(fmt) or {}).get("product_box") or hero.get("product_box") \
        or [0.18, 0.16, 0.64, 0.66]
    twists = list(sc.get("twists") or DEFAULT_TWISTS)
    label = "Clon de estilo" if prefix == CLONE_PREFIX else "Variación"
    jobs = []
    for i in range(n):
        jobs.append({
            "id": f"{prefix}-{key}-{i + 1}", "name": f"{label} {i + 1} ({fmt})", "mode": "composite",
            "aspect_ratio": fmt, "product_box": list(box), "anchor": hero.get("anchor", "bottom"),
            "framing": hero.get("framing") or "eye-level hero composition with a surface in the lower third",
            "empty_scene": hero.get("empty_scene"), "scene": hero.get("scene"), "lens": hero.get("lens"),
            "extra": twists[i % len(twists)], "role": "studio",
        })
    return jobs


def _pieces_path(project: Project) -> Path:
    return studio_dir(project) / "piezas.json"


def saved_jobs(project: Project) -> list[dict]:
    """Studio image jobs made so far (variations, clones), so they can be edited later like any other image."""
    data = _read_json(_pieces_path(project))
    return [j for j in (data or {}).get("jobs", []) if isinstance(j, dict) and j.get("id")]


def save_jobs(project: Project, jobs: list[dict], log: Log = print) -> None:
    path = _pieces_path(project)
    if path.exists() and not isinstance(_read_json(path), dict):  # never overwrite pieces we couldn't read
        import time

        path.replace(path.with_name(f"piezas.danado-{int(time.time())}.json"))
        log("  ⚠ el registro de piezas del estudio estaba dañado; lo aparté y empiezo uno nuevo")
    by_id = {j["id"]: j for j in saved_jobs(project)}
    by_id.update({j["id"]: j for j in jobs})
    _write_json(_pieces_path(project), {"jobs": list(by_id.values())})


CLONE_SYSTEM = (
    "You are a commercial photographer. You describe the photographic style of a reference image so it can be "
    "recreated, with a DIFFERENT product, in an original photo. You describe only physical, photographable things."
)
CLONE_PROMPT = """Describe the style of this reference image so a new photo of a {noun} can recreate its look.
Cover: setting and surface, background, light (source, direction, softness, color temperature), mood and color grade,
props, palette, composition and camera angle.
Never mention: brand names, logos, any text or lettering in the image, prices, identifiable people, or the product
shown in the reference (the new photo shows the client's own {noun} instead).
Reply with ONLY JSON: {{"estilo": "English description, at most 120 words", "resumen_es": "one short Spanish sentence for the business"}}"""


def file_sha8(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:8]


def describe_reference(project: Project, path: Path, client: Any = None, log: Log = print) -> dict:
    """{'estilo': English style description, 'resumen_es': …}, cached per image (one Claude call per reference)."""
    from .brief import _scrub
    from .director import _image_block
    from .prompts import noun_of

    cache = studio_dir(project) / f"estilo-{file_sha8(path)}.json"
    cached = _read_json(cache)
    if isinstance(cached, dict) and cached.get("estilo"):
        return cached
    client = _client(client, "Clonar un estilo")
    block = _image_block(path)
    if not block:
        raise StudioError("No pude leer la imagen de referencia; súbela en JPG o PNG más ligera")
    raw = _ask_json(client, _model(project), CLONE_SYSTEM,
                    [block, {"type": "text", "text": CLONE_PROMPT.format(noun=noun_of(project))}], 500)
    raw = raw if isinstance(raw, dict) else {}
    estilo = without_figures(_scrub(_clean(raw.get("estilo"), 900)))   # text read in the image never gets through
    if not estilo:
        raise StudioError("No pude describir el estilo de esa imagen; prueba con otra")
    data = {"estilo": estilo, "resumen_es": _clean(raw.get("resumen_es"), 300)}
    _write_json(cache, data)
    log(f"  🎨 estilo de la referencia: {data['resumen_es'] or estilo[:120]}")
    return data


def clone_brief(style: str, notes: str = "") -> str:
    from .brief import MAX_BRIEF_CHARS

    text = f"Recreate this photographic style that the client likes (an original photo, not a copy): {style}"
    if notes:
        text += f" Client notes: {_clean(notes, 600)}"
    return text[:MAX_BRIEF_CHARS]


# ============================================================================ translate
TRANSLATE_SYSTEM = (
    "You translate short advertising copy for a small business. Natural, idiomatic, same tone and similar length. "
    "Numbers, prices, units, dates, brand and product names stay exactly as written."
)
TRANSLATE_PROMPT = """Translate every value of this JSON object into {language}. Keep the same keys. Keep every number,
price, unit, date, brand and product name exactly as it is. Reply with ONLY the JSON object.

{payload}"""


def languages(project: Project) -> dict[str, str]:
    return dict(studio_cfg(project).get("languages") or DEFAULT_LANGUAGES)


def check_language(project: Project, lang: str) -> str:
    langs = languages(project)
    if lang not in langs:
        raise StudioError(f"idioma: usa {', '.join(langs)}")
    return lang


def _flatten(copy: dict) -> dict[str, str]:
    """Translatable strings of a copy dict as {path: text}; prices and their badge are never sent."""
    flat: dict[str, str] = {}
    for key, value in copy.items():
        if key in FIXED_COPY_KEYS:
            continue
        if isinstance(value, str) and value.strip():
            flat[key] = value
        elif isinstance(value, list):
            for i, item in enumerate(value):
                if isinstance(item, dict):
                    for k2, v2 in item.items():
                        if isinstance(v2, str) and v2.strip():
                            flat[f"{key}.{i}.{k2}"] = v2
                elif isinstance(item, str) and item.strip():
                    flat[f"{key}.{i}"] = item
    return flat


def _unflatten(copy: dict, flat: dict[str, str]) -> dict:
    import copy as _copy

    out = _copy.deepcopy(copy)
    for path, text in flat.items():
        parts = path.split(".")
        if len(parts) == 1:
            out[parts[0]] = text
        elif len(parts) == 2:
            out[parts[0]][int(parts[1])] = text
        else:
            out[parts[0]][int(parts[1])][parts[2]] = text
    return out


def translate_texts(project: Project, texts: dict[str, str], lang: str, client: Any = None,
                    log: Log = print) -> dict[str, str]:
    """{key: text} → translated, cached by content. A translation that changes any number keeps the original."""
    if not texts:
        return {}
    src_hash = hashlib.sha1(json.dumps([lang, texts], sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:12]
    cache = studio_dir(project) / f"traduccion-{lang}-{src_hash}.json"
    cached = _read_json(cache)
    if isinstance(cached, dict) and set(cached) == set(texts):
        return cached
    client = _client(client, "Traducir")
    raw = _ask_json(client, _model(project), TRANSLATE_SYSTEM, TRANSLATE_PROMPT.format(
        language=languages(project)[lang], payload=json.dumps(texts, ensure_ascii=False, indent=1)),
        200 + 3 * sum(len(t) for t in texts.values()))
    raw = raw if isinstance(raw, dict) else {}
    out, kept = {}, []
    for key, src in texts.items():
        got = _clean(raw.get(key), max(80, len(src) * 3))
        if not got or numbers_in(got) != numbers_in(src):
            out[key] = src                            # never risk a changed price, size or date
            kept.append(key)
        else:
            out[key] = got
    if kept:
        log(f"  ⓘ dejé sin traducir {len(kept)} texto(s) para no cambiar cifras: {', '.join(kept)}")
    _write_json(cache, out)
    return out


def translate_project_copy(project: Project, names: list[str], lang: str, client: Any = None,
                           log: Log = print) -> None:
    """In memory only: the project's copy (and each design's edited copy) in `lang`, ready for render_designs."""
    from .design import design_template, resolve_copy, resolve_slides
    from .images import images_state

    state = images_state(project)
    base = resolve_copy(project, state)
    slides_tpl = next((t for t in (design_template(project, n) for n in names) if t.get("slides")), None)
    if slides_tpl:
        base["slides"] = resolve_slides(project, state, base, slides_tpl["slides"])
    texts = {f"copy.{k}": v for k, v in _flatten(base).items()}
    overrides = project.data.get("design_overrides") or {}
    for name in names:
        own = (overrides.get(name) or {}).get("copy") or {}
        texts.update({f"ov.{name}.{k}": v for k, v in own.items() if isinstance(v, str) and v.strip()})
    done = translate_texts(project, texts, lang, client, log)
    project.data["copy"] = {**_unflatten(base, {k[5:]: v for k, v in done.items() if k.startswith("copy.")}),
                            "language": lang}
    for name in names:
        own = dict((overrides.get(name) or {}).get("copy") or {})
        if own:
            own.update({k.split(".", 2)[2]: v for k, v in done.items() if k.startswith(f"ov.{name}.")})
            project.data.setdefault("design_overrides", {}).setdefault(name, {})["copy"] = own


# ============================================================================ edit with words
EDIT_SYSTEM = (
    "You turn a small business's edit request (Spanish) for an advertising image into precise changes. The product "
    "photo itself can never change; only the copy, the title color or the scene around the product."
)
EDIT_PROMPT = """The piece is a {piece}. Its current copy (JSON): {copy}
Brand color roles: {roles}

Edit request from the business (Spanish): <<<{instruction}>>>

Split the request into:
- "texto": only the copy fields that must change ({keys}), with their new Spanish text. Never add prices,
  percentages or numbers that are not in the current copy.
- "color_titulo": a brand color role ({roles}) or a #RRGGBB hex if the request changes the title color, else "".
- "escena": if the request changes the scene, background, surface, light or props, ONE English sentence describing
  that change for an image model (never text, logos, prices or a change to the product); else "".
Reply with ONLY JSON: {{"texto": {{}}, "color_titulo": "", "escena": ""}}"""


def plan_edit(project: Project, piece_is_design: bool, current_copy: dict, instruction: str,
              client: Any = None) -> dict:
    """Claude splits the request into free changes (copy, title color) and a paid one (the scene)."""
    from .brief import _scrub

    client = _client(client, "Editar con palabras")
    keys = EDIT_TEXT_KEYS if piece_is_design else ()
    shown = {k: current_copy.get(k, "") for k in keys}
    raw = _ask_json(client, _model(project), EDIT_SYSTEM, EDIT_PROMPT.format(
        piece="design with text" if piece_is_design else "photo without text",
        copy=json.dumps(shown, ensure_ascii=False), roles=", ".join(COLOR_ROLES), instruction=_clean(instruction, 300),
        keys=", ".join(keys) or "none: this piece has no text"), 500)
    raw = raw if isinstance(raw, dict) else {}
    texto_in = raw.get("texto") if isinstance(raw.get("texto"), dict) else {}
    texto = {k: _clean(v, 200) for k, v in texto_in.items() if k in keys and _clean(v, 200)}
    color = _clean(raw.get("color_titulo"), 20) if piece_is_design else ""
    if color and color not in COLOR_ROLES and not _HEX.match(color):
        color = ""
    return {"texto": texto, "color_titulo": color, "escena": without_figures(_scrub(_clean(raw.get("escena"), 400)))}


def apply_design_edit(project: Project, name: str, texto: dict, color: str) -> list[str]:
    """Saves copy/title-color changes of one design in project.yaml (design_overrides). Returns refused fields."""
    from .config import load_yaml
    from .service_work import PROJECT_HEADER, _write_yaml

    refused = [k for k, v in texto.items() if invented_claim(project, v)]
    texto = {k: v for k, v in texto.items() if k not in refused}
    if not texto and not color:
        return refused
    pfile = project.dir / "project.yaml"
    data = load_yaml(pfile) or {}
    ov = dict((data.get("design_overrides") or {}).get(name) or {})
    if texto:
        ov["copy"] = {**(ov.get("copy") or {}), **texto}
    if color:
        ov["title_color"] = color
    data.setdefault("design_overrides", {})[name] = ov
    _write_yaml(pfile, data, PROJECT_HEADER)
    project.data.setdefault("design_overrides", {})[name] = ov
    return refused
