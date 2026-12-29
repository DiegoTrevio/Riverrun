"""Scripts of the video studio: ideas (Claude writes several script concepts), the structure of a reference video
(Claude looks at a few frames) and translation of a script. Every script has the same shape (`Script` dict):

    {"titulo": "…", "angulo": "…", "escenas": [{"visual": "…", "voz": "…"}], "cierre": "…"}

`visual` is what the camera shows (the AI video model reads it), `voz` is what is said aloud in that scene (empty =
nothing is said) and `cierre` is the spoken call to action at the end. Without ANTHROPIC_API_KEY, ideas fall back to
safe scripts built from the product's own copy (nothing invented: no prices, no claims) and translation is refused.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Callable

from .offers import unbacked_offers

Log = Callable[[str], None]

LIMITS = {"titulo": 80, "angulo": 160, "visual": 300, "voz": 220, "cierre": 160}
# Money and discount words in the languages of the studio (es, en, pt, fr). A spoken line with any of these, or with a
# number that is not in the product's own data, is refused: the assistant never invents prices, discounts or figures.
PRICE_RE = re.compile(
    r"(\$|€|£|\bUSD\b|\bMXN\b|\bEUR\b|\bBRL\b|\bR\$|%|\bpesos?\b|\bd[oó]lar(es|s)?\b|\bdollars?\b|\bbucks?\b|"
    r"\beuros?\b|\breais\b|\breales\b|\bpounds?\b|\bcentavos?\b|\bcents?\b|\bcentimes?\b|\bgratis\b|\bfree\b|"
    r"\bgr[aá]tis\b|\bgratuit[es]?\b|\bdescuentos?\b|\bdescontos?\b|\bdiscounts?\b|\brabais\b|\bremises?\b|"
    r"\bsoldes?\b|\boff\b|\bpromo(ci[oó]n|[cç][aã]o|tion)?\b|\b\d+\s?x\s?\d+\b)", re.I)
NUMBER_RE = re.compile(r"\d+(?:[.,]\d+)*")
CURRENCY_RE = re.compile(r"([$€£%]|\bUSD\b|\bMXN\b|\bEUR\b|\bBRL\b)", re.I)   # what a visual may never ask to show

SYSTEM = (
    "You are the creative director of a short-form video ad studio for small businesses. You write scripts for "
    "AI-generated vertical videos (Reels, TikTok, Shorts): a strong hook in the first two seconds, one idea per "
    "scene, concrete visuals a camera can film, and short spoken lines that sound like a real person."
)

IDEAS = """Product: {title} — {description}
Product type: {subject_type}
Brand: {brand}. Audience: {audience}. Brand voice: {voice_rules}
Real facts you may mention (nothing else): {facts}
What the business asks for this time (Spanish, may be empty): <<<{brief}>>>
Who speaks: {who}
Video length: {seconds} seconds, {scenes_hint}
Spoken words: at most {max_words} in total (lines + closing), written in {language}.
{base}
Write {n} DIFFERENT script ideas, each with its own angle (problem/solution, demo, testimonial, unboxing, before/after,
myth vs fact, day in the life, ...). Rules:
- The product looks exactly like in its photos: never describe changes to it.
- No prices, discounts, instalments, down payments, numbers, guarantees, awards or claims that are not in the real facts above.
- No text on screen, no logos, no brand names drawn in the image.
- Each visual is one simple physical action and one camera move in an ordinary, specific real place. Leave out what AI
  video gets wrong: close-ups of fingers doing fine work, crowds, mirrors, readable screens or writing, fast spins.
- "visual" in English (for the video model), max 45 words; "voz" and "cierre" in {language}.
- People only as described in "Who speaks"; never famous or real people.
Reply with ONLY JSON:
{{"ideas": [{{"titulo": "short name in Spanish", "angulo": "the angle in one Spanish sentence",
  "escenas": [{{"visual": "...", "voz": "..."}}], "cierre": "spoken call to action"}}]}}"""

WHO = {
    "narrador": "an off-screen narrator; the images show only the product, hands using it and places (no faces)",
    "presentador": "one on-camera presenter ({actor}) who talks to the camera holding or using the product",
    "sin_voz": "nobody speaks: leave every 'voz' and 'cierre' empty; the story is told only with images",
}

ANALYZE = """These are {n} frames, in order, of a short video ad that worked well for a business. Describe its
structure so another product can be filmed the same way. Reply with ONLY JSON:
{{"escenas": [{{"visual": "what the camera shows and how it moves, in English, max 35 words"}}],
  "ritmo": "pacing and cuts in English (one sentence)",
  "camara": "camera style in English (handheld phone, tripod, drone, macro...)",
  "estilo": "look, light and color grade in English (one sentence)",
  "habla": "narrador | presentador | sin_voz"}}
Describe only filming technique and structure: never brand names, text, logos or people's identity."""

TRANSLATE = """Translate these numbered spoken lines of a video ad into {language}. Keep the same meaning and tone,
at most {max_words} words in total (it must fit the same seconds), and keep every number and price exactly as written.
Reply with ONLY JSON: {{"lineas": ["line 1 translated", "line 2 translated", ...]}} with exactly {n} lines, in order.
{lines}"""


# ============================================================================ shape and checks
def _clean(text: Any, limit: int) -> str:
    return " ".join(str(text or "").split())[:limit].strip()


def clean_script(raw: dict, max_scenes: int) -> dict:
    """Trim every field to its limit and drop empty scenes; raises ValueError if nothing usable is left."""
    if not isinstance(raw, dict):
        raise ValueError("el guion no tiene el formato esperado")
    scenes = []
    for sc in raw.get("escenas") or []:
        if not isinstance(sc, dict):
            continue
        visual, voz = _clean(sc.get("visual"), LIMITS["visual"]), _clean(sc.get("voz"), LIMITS["voz"])
        if visual or voz:
            scenes.append({"visual": visual, "voz": voz})
    if not scenes:
        raise ValueError("el guion necesita al menos una escena")
    return {"titulo": _clean(raw.get("titulo"), LIMITS["titulo"]), "angulo": _clean(raw.get("angulo"), LIMITS["angulo"]),
            "escenas": scenes[:max_scenes], "cierre": _clean(raw.get("cierre"), LIMITS["cierre"])}


def spoken_words(script: dict) -> int:
    lines = [sc.get("voz") or "" for sc in script.get("escenas") or []] + [script.get("cierre") or ""]
    return sum(len(str(t).split()) for t in lines)


def max_words(seconds: float, words_per_second: float) -> int:
    return int(float(seconds) * float(words_per_second))


def script_texts(script: dict, with_visual: bool = True) -> list[str]:
    texts = [script.get("cierre") or "", script.get("titulo") or "", script.get("angulo") or ""]
    for sc in script.get("escenas") or []:
        texts += [sc.get("voz") or ""] + ([sc.get("visual") or ""] if with_visual else [])
    return texts


def invented_figures(script: dict, real_prices: list[str] = (), known_text: str = "") -> list[str]:
    """Money/discount words, offers (instalments, no down payment…) and numbers in the script that do not come from the product (empty list = OK).

    A real price may appear only written exactly like the product's own price; a number is accepted only if it is in
    the product's data (specs, title, description: e.g. "100 ml")."""
    known = set(NUMBER_RE.findall(known_text or ""))
    found = []
    for text in script_texts(script, with_visual=False):          # what is said or shown as words
        found += unbacked_offers(text, "\n".join([known_text or "", *map(str, real_prices)]))   # before taking the price out: "$500 al mes"
        for p in real_prices:
            if p:
                text = text.replace(p, " ")
        found += [m.group(0) for m in PRICE_RE.finditer(text)]
        found += [n for n in NUMBER_RE.findall(text) if n not in known]
    for sc in script.get("escenas") or []:                         # visuals: never a price or a discount on screen
        found += [m.group(0) for m in CURRENCY_RE.finditer(sc.get("visual") or "")]
    return found


def mentions_price(script: dict) -> bool:
    return bool(invented_figures(script))


# ============================================================================ Claude
def _client(client: Any = None):
    if client is not None:
        return client
    if not os.getenv("ANTHROPIC_API_KEY"):
        return None
    import anthropic

    return anthropic.Anthropic()


def _json_of(msg) -> dict:
    text = "".join(getattr(b, "text", "") for b in msg.content)
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError("la respuesta no trae JSON")
    return json.loads(match.group(0))


def product_facts(project) -> dict:
    """What the scripts may use about the product and brand. Prices are left out on purpose (never spoken)."""
    data = project.data
    product = data.get("product") or {}
    copy = data.get("copy") or {}
    brand = data.get("brand") or {}
    voice = brand.get("voice") or {}
    audience = brand.get("audience") or {}
    offer = brand.get("offer") or {}
    specs = copy.get("specs") or []
    spec_txt = [f"{s.get('label', '')} {s.get('value', '')}".strip() if isinstance(s, dict) else str(s) for s in specs]
    facts = [copy.get("title"), copy.get("subtitle"), *spec_txt, *(offer.get("value_props") or [])]
    from .voice import rules_text

    return {
        "voice_rules": rules_text(project),
        "title": _clean(product.get("title") or copy.get("title") or data.get("name"), 120) or "el producto",
        "description": _clean(product.get("description") or project.vehicle.get("description"), 600) or "—",
        "subject_type": project.subject_type or "producto",
        "brand": _clean(brand.get("name"), 80) or "—",
        "audience": _clean(audience.get("who") if isinstance(audience, dict) else audience, 300) or "—",
        "voice": _clean(", ".join(voice.get("tone") or []) if isinstance(voice, dict) else voice, 200) or "—",
        "facts": "; ".join(_clean(f, 120) for f in facts if f and not PRICE_RE.search(str(f))) or "—",
    }


def known_text(project) -> str:
    """The product's own data where numbers may come from (specs like "100 ml"); prices are left out on purpose."""
    data = project.data
    copy = data.get("copy") or {}
    product = data.get("product") or {}
    specs = copy.get("specs") or []
    # The brand's value props are given to Claude as facts (product_facts), so a script may repeat them.
    props = [p for p in ((data.get("brand") or {}).get("offer") or {}).get("value_props") or [] if not PRICE_RE.search(str(p))]
    parts = [product.get("title"), product.get("description"), copy.get("title"), copy.get("subtitle"), *props,
             *[f"{s.get('label', '')} {s.get('value', '')}" if isinstance(s, dict) else str(s) for s in specs]]
    return "\n".join(str(p) for p in parts if p)


def write_ideas(project, *, n: int, seconds: float, voice: str, language: str, words_per_second: float,
                max_scenes: int, actor: str = "", base: str = "", brief: str = "", model: str = "claude-sonnet-5-5",
                client: Any = None, log: Log = print) -> list[dict]:
    """`n` script ideas. Ideas that come back too long or mentioning prices are dropped; missing ones are filled
    with safe scripts so the business always gets `n` to choose from."""
    from .voice import avoid_words, avoided_in

    facts = product_facts(project)
    limit = max_words(seconds, words_per_second)
    scenes = max(1, min(max_scenes, round(float(seconds) / 4)))
    claude = _client(client)
    ideas: list[dict] = []
    if claude is not None:
        prompt = IDEAS.format(
            **facts, brief=_clean(brief, 1500), who=WHO[voice].format(actor=actor or "a friendly adult"),
            seconds=int(seconds), scenes_hint=f"about {scenes} scenes", max_words=limit,
            language=language, n=n, base=base)
        try:
            msg = claude.messages.create(model=model, max_tokens=600 * n, system=SYSTEM,
                                         messages=[{"role": "user", "content": prompt}])
            raw = _json_of(msg).get("ideas") or []
        except Exception as exc:  # noqa: BLE001 - ideas never fail the job: the fallback scripts are used
            log(f"  ⚠ Claude no pudo escribir las ideas ({type(exc).__name__}); uso guiones base")
            raw = []
        for item in raw:
            try:
                s = clean_script(item, max_scenes)
            except ValueError:
                continue
            if voice == "sin_voz":
                s = {**s, "escenas": [{**sc, "voz": ""} for sc in s["escenas"]], "cierre": ""}
            if avoided_in(script_texts(s, with_visual=False), avoid_words(project)):
                continue                                          # a word the business said it never uses
            if spoken_words(s) > limit or invented_figures(s, known_text=known_text(project)):
                continue
            ideas.append(s)
    else:
        log("  ⓘ Sin ANTHROPIC_API_KEY: guiones base con los textos del producto")
    for i in range(len(ideas), n):
        ideas.append(fallback_script(project, i, voice, limit, language))
    return ideas[:n]


FALLBACK = [
    ("Presentación", "Muestra el producto de cerca y en uso.",
     ["Slow push-in on the product on a clean surface, soft natural light",
      "Hands pick up the product and use it, close-up",
      "Hero shot of the product, slow push-in"]),
    ("Detalle", "Enseña los detalles que se ven en las fotos.",
     ["Macro shot gliding over the product's texture and finish",
      "The product in its everyday setting, gentle handheld movement",
      "Final wide shot of the product, soft daylight, camera still"]),
    ("Momento de uso", "El producto dentro de un día normal del cliente.",
     ["Morning light in a real home, the product on a table",
      "Someone uses the product, seen from the shoulder, no face",
      "Close-up of the product after use, calm ending"]),
]


def fallback_script(project, i: int, voice: str, limit: int, language: str = "Spanish (Mexico)") -> dict:
    """A safe script from the product's own texts (title/subtitle/CTA): no prices, nothing invented. The product's
    texts are in Spanish, so in another language the fallback has no spoken lines (images and music only)."""
    title, angle, visuals = FALLBACK[i % len(FALLBACK)]
    if not language.lower().startswith("spanish"):
        voice = "sin_voz"
    copy = project.data.get("copy") or {}
    name = _clean((project.data.get("product") or {}).get("title") or copy.get("title"), 80) or "Esto"
    lines = ["" if voice == "sin_voz" else _clean(copy.get("title") or name, 90),
             "" if voice == "sin_voz" else _clean(copy.get("subtitle"), 120), ""]
    lines = [ln if not (PRICE_RE.search(ln) or NUMBER_RE.search(ln)) else "" for ln in lines]
    cierre = "" if voice == "sin_voz" else (_clean(copy.get("cta"), 40) or "Escríbenos para pedir el tuyo")
    script = {"titulo": title, "angulo": angle, "escenas": [{"visual": v, "voz": t} for v, t in zip(visuals, lines)],
              "cierre": cierre if not (PRICE_RE.search(cierre) or NUMBER_RE.search(cierre)) else ""}
    while spoken_words(script) > limit and any(sc["voz"] for sc in script["escenas"]):
        last = max(i for i, sc in enumerate(script["escenas"]) if sc["voz"])
        script["escenas"][last]["voz"] = ""
    if spoken_words(script) > limit:
        script["cierre"] = ""
    return script


def analyze_reference(video: Path, frames_dir: Path, count: int, model: str = "claude-sonnet-5-5",
                      client: Any = None, log: Log = print) -> dict:
    """Structure of a reference video (scenes, pacing, camera, look), cached next to the video by the caller.
    Without Claude it returns {} and the video model follows the reference video by itself."""
    claude = _client(client)
    if claude is None:
        log("  ⓘ Sin ANTHROPIC_API_KEY: el video de referencia se usa tal cual, sin análisis")
        return {}
    import base64

    from .media import extract_frames

    try:
        frames = extract_frames(video, frames_dir, count=count, max_side=768)
        content: list[dict] = [{"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                                            "data": base64.b64encode(f.read_bytes()).decode()}}
                               for f in frames]
        content.append({"type": "text", "text": ANALYZE.format(n=len(frames))})
        data = _json_of(claude.messages.create(model=model, max_tokens=900,
                                               messages=[{"role": "user", "content": content}]))
    except Exception as exc:  # noqa: BLE001 - the analysis is a help, never a blocker
        log(f"  ⚠ No pude analizar el video de referencia ({type(exc).__name__}); se usa tal cual")
        return {}
    scenes = [_clean(sc.get("visual"), LIMITS["visual"]) for sc in data.get("escenas") or [] if isinstance(sc, dict)]
    habla = str(data.get("habla") or "").strip()
    return {"escenas": [s for s in scenes if s][:8], "ritmo": _clean(data.get("ritmo"), 200),
            "camara": _clean(data.get("camara"), 200), "estilo": _clean(data.get("estilo"), 200),
            "habla": habla if habla in WHO else ""}


def structure_text(analysis: dict) -> str:
    """The analysis as one English paragraph for prompts (empty without analysis)."""
    if not analysis:
        return ""
    scenes = " ".join(f"({i}) {s}" for i, s in enumerate(analysis.get("escenas") or [], 1))
    parts = [f"Shot structure: {scenes}" if scenes else "", f"Pacing: {analysis['ritmo']}" if analysis.get("ritmo") else "",
             f"Camera: {analysis['camara']}" if analysis.get("camara") else "",
             f"Look: {analysis['estilo']}" if analysis.get("estilo") else ""]
    return " ".join(p for p in parts if p)


def translate_script(script: dict, language: str, max_words_total: int, model: str = "claude-sonnet-5-5",
                     client: Any = None) -> dict:
    """Spoken lines in another language; visuals, titles and empty lines stay exactly where they were.
    Raises RuntimeError without Claude and ValueError if the answer does not have one line per spoken line."""
    claude = _client(client)
    if claude is None:
        raise RuntimeError("sin ANTHROPIC_API_KEY")
    slots = [("escena", i) for i, sc in enumerate(script["escenas"]) if sc.get("voz")]
    if script.get("cierre"):
        slots.append(("cierre", 0))
    if not slots:
        return dict(script)
    originals = [script["escenas"][i]["voz"] if k == "escena" else script["cierre"] for k, i in slots]
    numbered = "\n".join(f"{n}. {t}" for n, t in enumerate(originals, 1))
    msg = claude.messages.create(model=model, max_tokens=1500, system=SYSTEM, messages=[{"role": "user", "content":
                                 TRANSLATE.format(language=language, max_words=max_words_total, n=len(slots),
                                                  lines=numbered)}])
    lines = _json_of(msg).get("lineas") or []
    if len(lines) != len(slots):
        raise ValueError("la traducción no trae una línea por cada línea hablada")
    scenes = [dict(sc) for sc in script["escenas"]]
    out = {**script, "escenas": scenes}
    for (k, i), text in zip(slots, lines):
        text = _clean(text, LIMITS["voz" if k == "escena" else "cierre"])
        if k == "escena":
            scenes[i]["voz"] = text
        else:
            out["cierre"] = text
    return out
