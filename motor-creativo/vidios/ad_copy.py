"""Ad copy per platform (Meta, Google, TikTok) with each platform's character limits.

Claude writes the copy for the objective (WhatsApp, form, store visit, website) in the brand's voice; the result is
validated (lengths, counts, no invented prices or discounts), Claude gets ONE chance to fix it, and anything still
too long is trimmed at a word boundary. Without ANTHROPIC_API_KEY a deterministic copy is built from the project's
own copy fields. The only price that may ever appear is the project's copy.price.

Structure:
    {"meta":   {"primary_text": str, "headlines": [str, ...], "description": str},
     "google": {"headlines": [str x5], "long_headline": str, "descriptions": [str, ...], "business_name": str},
     "tiktok": {"text": str, "headlines": [str, ...]}}
"""

from __future__ import annotations

import json
import os
import re

PLATFORMS = ("meta", "google", "tiktok")
DEFAULT_LIMITS = {
    "meta": {"primary_text": 125, "headline": 40, "description": 30},
    "google": {"headline": 30, "long_headline": 90, "description": 90, "business_name": 25},
    "tiktok": {"text": 100, "headline": 40},
}
TRAILING = " ,;:-–—|·/"
DANGLING = {"que", "se", "de", "del", "la", "el", "los", "las", "un", "una", "y", "o", "a", "al", "en", "con", "para",
            "por", "tu", "tus", "su", "sus", "mi", "lo", "le", "the", "a", "an", "and", "or", "of", "to", "for", "with",
            "your", "in", "on"}

# money or percentages in a text (a price or discount we did not get from the project = invented)
_MONEY = re.compile(r"(?:[$€£]\s?\d[\d.,]*|\d[\d.,]*\s?(?:mxn|usd|pesos|dólares|dolares|eur)\b|\d+(?:[.,]\d+)?\s?%)", re.I)

GENERIC = {
    "es": ["Calidad que se nota", "Conoce más hoy", "Diseño que destaca", "Hecho para ti", "Pide informes"],
    "en": ["Quality you can see", "Learn more today", "Design that stands out", "Made for you", "Ask for details"],
}
FALLBACK_TITLE = {"es": "Diseñado para destacar", "en": "Made to stand out"}
PRICE_WORD = {"es": "Precio", "en": "Price"}


def limits_of(settings: dict) -> dict:
    given = ((settings or {}).get("ads") or {}).get("copy_limits") or {}
    return {p: {**DEFAULT_LIMITS[p], **(given.get(p) or {})} for p in PLATFORMS}


def trim_words(text: str, limit: int) -> str:
    """Shorten to <= limit characters cutting at a word boundary (never mid-word unless one word is too long)."""
    text = " ".join(str(text or "").split())
    if len(text) <= limit:
        return text
    cut = text[:limit + 1]
    idx = cut.rfind(" ")
    out = text[:idx] if idx > 0 else text[:limit]
    words = out.rstrip(TRAILING).split()
    while len(words) > 1 and words[-1].lower().strip(TRAILING) in DANGLING:   # never end on "que", "de", "the"…
        words.pop()
    return " ".join(words).rstrip(TRAILING).strip()


def _clean(text) -> str:
    return " ".join(str(text or "").split()).strip("'\"")


def invents_price(text: str, price: str = "") -> bool:
    """True if the text mentions money or a percentage that is not the project's own price."""
    price_norm = re.sub(r"\s", "", str(price or "")).lower()
    for m in _MONEY.finditer(text or ""):
        found = re.sub(r"\s", "", m.group(0)).lower()
        if not price_norm or (found not in price_norm and price_norm not in found):
            return True
    return False


def problems(pack: dict, lim: dict, n: int, price: str = "", n_google: int = 5, n_desc: int = 2) -> list[str]:
    """Everything wrong with a copy pack (empty list = OK)."""
    out = []

    def check(label, value, limit):
        if not _clean(value):
            out.append(f"{label} is empty")
        elif len(_clean(value)) > limit:
            out.append(f"{label} has {len(_clean(value))} characters (max {limit})")
        elif invents_price(value, price):
            out.append(f"{label} mentions a price, discount or percentage that was not given")

    meta, google, tiktok = (pack.get(k) or {} for k in PLATFORMS)
    check("meta.primary_text", meta.get("primary_text"), lim["meta"]["primary_text"])
    check("meta.description", meta.get("description"), lim["meta"]["description"])
    if len(meta.get("headlines") or []) < n:
        out.append(f"meta.headlines needs {n} items")
    for i, h in enumerate(meta.get("headlines") or []):
        check(f"meta.headlines[{i}]", h, lim["meta"]["headline"])
    heads = google.get("headlines") or []
    if len(heads) < n_google or len({_clean(h).lower() for h in heads}) < len(heads):
        out.append(f"google.headlines needs {n_google} different items")
    for i, h in enumerate(heads):
        check(f"google.headlines[{i}]", h, lim["google"]["headline"])
    check("google.long_headline", google.get("long_headline"), lim["google"]["long_headline"])
    descs = google.get("descriptions") or []
    if len(descs) < n_desc:
        out.append(f"google.descriptions needs {n_desc} items")
    for i, d in enumerate(descs):
        check(f"google.descriptions[{i}]", d, lim["google"]["description"])
    check("google.business_name", google.get("business_name"), lim["google"]["business_name"])
    check("tiktok.text", tiktok.get("text"), lim["tiktok"]["text"])
    if len(tiktok.get("headlines") or []) < n:
        out.append(f"tiktok.headlines needs {n} items")
    for i, h in enumerate(tiktok.get("headlines") or []):
        check(f"tiktok.headlines[{i}]", h, lim["tiktok"]["headline"])
    return out


def _pick(candidates: list[str], limit: int, count: int, price: str, extra: list[str], unique: bool = False) -> list[str]:
    """count texts <= limit: valid candidates first (trimmed), then safe generic ones; repeats only if allowed."""
    out, seen = [], set()
    for c in [*candidates, *extra]:
        c = trim_words(_clean(c), limit)
        if not c or invents_price(c, price) or c.lower() in seen:
            continue
        seen.add(c.lower())
        out.append(c)
        if len(out) == count:
            return out
    if not unique and out:
        while len(out) < count:
            out.append(out[len(out) % max(1, len(seen))])
    return out


def fallback_pack(copy: dict, brand_name: str, cta: str, detail: str, n: int, lim: dict, language: str = "es",
                  n_google: int = 5, n_desc: int = 2) -> dict:
    """Deterministic copy from the project's own fields (no Claude, nothing invented)."""
    title = _clean(copy.get("title")) or FALLBACK_TITLE.get(language, FALLBACK_TITLE["es"])
    subtitle = _clean(copy.get("subtitle"))
    price = _clean(copy.get("price"))
    brand = _clean(brand_name)
    generic = GENERIC.get(language, GENERIC["es"])
    cta_full = f"{cta}: {detail}" if detail else cta
    price_txt = f"{PRICE_WORD.get(language, 'Precio')}: {price}." if price else ""
    lead = subtitle or title
    primary = " ".join(x for x in (lead if lead.endswith((".", "!", "?")) else lead + ".", price_txt, cta_full) if x)
    heads = [title, subtitle, f"{brand}: {title}" if brand else "", cta]
    return {
        "meta": {"primary_text": trim_words(primary, lim["meta"]["primary_text"]),
                 "headlines": _pick(heads, lim["meta"]["headline"], n, price, generic),
                 "description": trim_words(cta if len(cta) <= lim["meta"]["description"] else brand or cta,
                                           lim["meta"]["description"])},
        "google": {"headlines": _pick([title, brand, cta, subtitle], lim["google"]["headline"], n_google, price,
                                      generic, unique=True),
                   "long_headline": trim_words(f"{title}. {subtitle}" if subtitle else title,
                                               lim["google"]["long_headline"]),
                   "descriptions": _pick([" ".join(x for x in (subtitle or title, price_txt) if x), cta_full,
                                          f"{brand}. {cta}" if brand else ""],
                                         lim["google"]["description"], n_desc, price, generic),
                   "business_name": trim_words(brand or title, lim["google"]["business_name"])},
        "tiktok": {"text": trim_words(" ".join(x for x in (title + ".", subtitle, cta_full) if x), lim["tiktok"]["text"]),
                   "headlines": _pick(heads, lim["tiktok"]["headline"], n, price, generic)},
    }


def enforce(pack: dict, fallback: dict, lim: dict, n: int, price: str, n_google: int = 5, n_desc: int = 2) -> dict:
    """Trim what is too long (word boundary), drop invented prices, fill gaps from the fallback."""
    meta, google, tiktok = (dict(pack.get(k) or {}) for k in PLATFORMS)
    fm, fg, ft = fallback["meta"], fallback["google"], fallback["tiktok"]

    def one(value, limit, default):
        v = trim_words(_clean(value), limit)
        return v if v and not invents_price(v, price) else default

    def many(values, limit, count, default, unique=False):
        vals = [x for x in (values or []) if isinstance(x, str)]
        return _pick(vals, limit, count, price, default, unique)

    return {
        "meta": {"primary_text": one(meta.get("primary_text"), lim["meta"]["primary_text"], fm["primary_text"]),
                 "headlines": many(meta.get("headlines"), lim["meta"]["headline"], n, fm["headlines"]),
                 "description": one(meta.get("description"), lim["meta"]["description"], fm["description"])},
        "google": {"headlines": many(google.get("headlines"), lim["google"]["headline"], n_google, fg["headlines"],
                                     unique=True),
                   "long_headline": one(google.get("long_headline"), lim["google"]["long_headline"], fg["long_headline"]),
                   "descriptions": many(google.get("descriptions"), lim["google"]["description"], n_desc,
                                        fg["descriptions"]),
                   "business_name": one(google.get("business_name"), lim["google"]["business_name"],
                                        fg["business_name"])},
        "tiktok": {"text": one(tiktok.get("text"), lim["tiktok"]["text"], ft["text"]),
                   "headlines": many(tiktok.get("headlines"), lim["tiktok"]["headline"], n, ft["headlines"])},
    }


PROMPT = """Write paid-social ad copy in {language} for this product: {description} ({noun}){brand}.
Campaign objective: {objective_desc}. The call to action button says: "{cta}".
{voice}{facts}
Return exactly this JSON (no other text):
{{"meta": {{"primary_text": "...", "headlines": [{n} strings], "description": "..."}},
  "google": {{"headlines": [{n_google} different strings], "long_headline": "...", "descriptions": [{n_desc} strings], "business_name": "..."}},
  "tiktok": {{"text": "...", "headlines": [{n} strings]}}}}
Hard character limits (count every character, including spaces):
- meta.primary_text <= {meta_primary}; meta.headlines each <= {meta_headline}; meta.description <= {meta_description}
- google.headlines each <= {g_headline} and all different; google.long_headline <= {g_long}; google.descriptions each <= {g_desc}; google.business_name <= {g_business}
- tiktok.text <= {tt_text}; tiktok.headlines each <= {tt_headline}
Each meta/tiktok headline must be a different angle (benefit, use, feeling, urgency without dates).
{price_rule}
No emojis, no hashtags, no quotes, no claims like "the best" or "number one", no facts that are not given."""

OBJECTIVES = {
    "whatsapp": "get people to send a WhatsApp message",
    "formulario": "get people to fill in a contact form",
    "visita": "get people to visit the physical store",
    "sitio": "get people to visit the website",
}


def _voice_text(voice) -> str:
    if not voice:
        return ""
    if isinstance(voice, (dict, list)):
        voice = json.dumps(voice, ensure_ascii=False)
    return f"Brand voice to follow: {voice}\n"


def _parse(msg) -> dict:
    raw = "".join(getattr(b, "text", "") for b in msg.content)
    m = re.search(r"\{.*\}", raw, re.S)
    data = json.loads(m.group(0)) if m else {}
    return data if isinstance(data, dict) else {}


def write_ad_copy(description: str, noun: str, objective: str, cta: str, detail: str, copy: dict, brand_name: str = "",
                  voice=None, n: int = 1, language: str = "es", model: str = "claude-sonnet-5-5", lim: dict | None = None,
                  n_google: int = 5, n_desc: int = 2, client=None) -> tuple[dict, str]:
    """Copy pack for every platform. Returns (pack, source) with source 'claude' or 'fallback'."""
    from .director import LANG_NAMES

    lim = lim or {p: dict(v) for p, v in DEFAULT_LIMITS.items()}
    n = max(1, int(n))
    price = _clean(copy.get("price"))
    fallback = fallback_pack(copy, brand_name, cta, detail, n, lim, language, n_google, n_desc)
    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            return fallback, "fallback"
        try:
            import anthropic

            client = anthropic.Anthropic()
        except Exception:
            return fallback, "fallback"
    facts = [f"Headline idea from the client: {copy['title']}" if copy.get("title") else "",
             f"Key benefit from the client: {copy['subtitle']}" if copy.get("subtitle") else ""]
    prompt = PROMPT.format(
        language=LANG_NAMES.get(language, language), description=description or noun, noun=noun,
        brand=f", brand {brand_name}" if brand_name else "",
        objective_desc=OBJECTIVES.get(objective, objective), cta=cta, voice=_voice_text(voice),
        facts="".join(f + "\n" for f in facts if f), n=n, n_google=n_google, n_desc=n_desc,
        meta_primary=lim["meta"]["primary_text"], meta_headline=lim["meta"]["headline"],
        meta_description=lim["meta"]["description"], g_headline=lim["google"]["headline"],
        g_long=lim["google"]["long_headline"], g_desc=lim["google"]["description"],
        g_business=lim["google"]["business_name"], tt_text=lim["tiktok"]["text"], tt_headline=lim["tiktok"]["headline"],
        price_rule=(f'The only price you may mention is exactly "{price}". Never mention discounts or percentages.'
                    if price else "Never mention prices, discounts, percentages or numbers you were not given."))
    messages = [{"role": "user", "content": prompt}]
    try:
        msg = client.messages.create(model=model, max_tokens=1200, messages=messages)
        pack = _parse(msg)
        issues = problems(pack, lim, n, price, n_google, n_desc)
        if issues:                                  # one chance to fix it, then trim ourselves
            answer = "".join(getattr(b, "text", "") for b in msg.content)
            messages += [{"role": "assistant", "content": answer or "{}"},
                         {"role": "user", "content": "Fix these problems and return the full JSON again:\n- "
                                                     + "\n- ".join(issues)}]
            retry = _parse(client.messages.create(model=model, max_tokens=1200, messages=messages))
            if retry:
                pack = retry
    except Exception:
        return fallback, "fallback"
    return enforce(pack, fallback, lim, n, price, n_google, n_desc), "claude"
