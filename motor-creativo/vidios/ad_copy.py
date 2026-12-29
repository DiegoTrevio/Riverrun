"""Ad copy per platform (Meta, Google, TikTok) with each platform's character limits.

Claude writes the copy for the objective (WhatsApp, form, store visit, website) in the brand's voice; the result is
validated (lengths, counts, no invented prices or discounts), Claude gets ONE chance to fix it, and anything still
too long is trimmed at a word boundary. Without ANTHROPIC_API_KEY a deterministic copy is built from the project's
own copy fields. The only figures and offers that may ever appear are the ones the business gave (Facts).

Each version (n) sells from a different angle (ANGLES): its headline and its text belong together, so the business can
test one idea against another instead of the same text with another title.

Structure (primary_texts/texts/headlines have one item per version; primary_text/text = the first one):
    {"meta":   {"primary_text": str, "primary_texts": [str, ...], "headlines": [str, ...], "description": str},
     "google": {"headlines": [str x5], "long_headline": str, "descriptions": [str, ...], "business_name": str},
     "tiktok": {"text": str, "texts": [str, ...], "headlines": [str, ...]},
     "angles": [str, ...]}        # angle of each version ("" when that version is not from Claude)
"""

from __future__ import annotations

import json
import os
import re
import unicodedata
from dataclasses import dataclass

from .offers import unbacked_offers
from .voice import avoided_in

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
_MONEY = re.compile(r"(?:[$€£]\s?\d[\d.,]*|\b(?:mxn|usd|eur)\s?\d[\d.,]*|\d[\d.,]*\s?(?:mxn|usd|pesos|dólares|dolares|eur)\b"
                    r"|\d+(?:[.,]\d+)?\s?(?:%|por ciento\b|percent\b)|\b(?:solo|sólo|only|just)\s+\d[\d.,]*)", re.I)
_NUMBER = re.compile(r"\d[\d.,]*")
_N_FOR_M = re.compile(r"\b(\d+)\s?(?:x|por)\s?(\d+)\b", re.I)       # 2x1, 3 x 2, 2 por 1

# Offer and claim words, without accents (see _plain). FREE_WORDS say that something costs nothing: they only count as
# given together with the thing they go with ("cotización gratis" does not allow "envío gratis").
FREE_WORDS = [r"gratis", r"gratuit\w*", r"free", r"sin costo", r"sin cargo", r"de regalo", r"(?:te )?regalamos", r"incluid[oa]s?"]
OFFER_WORDS = [r"descuentos?", r"rebaj\w*", r"ofertas?", r"promocion\w*", r"promos?", r"liquidacion\w*", r"mitad de precio",
               r"por ciento", r"(?:dos|tres|cuatro) por (?:uno|dos|tres)", r"al costo", r"(?:meses )?sin interes\w*",
               r"(?:el|la|los|las) mas barat\w*", r"garanti\w*", r"certificad\w*", r"premiad\w*",
               r"(?:el|la|los|las) mejor(?:es)?", r"numero uno", r"discount\w*", r"off", r"half price",
               r"buy one get one", r"percent", r"no interest", r"interest free", r"cheapest", r"clearance", r"warrant\w*",
               r"guarantee\w*", r"certified", r"best", r"award\w*"]

# Angle of each version, in order: key (what the panel shows) → what Claude is asked for.
ANGLES = {
    "beneficio": "the main benefit the customer gets",
    "problema": "the everyday problem or doubt it solves",
    "uso": "a concrete moment or place where it is used",
    "emocion": "how it feels to have it or to give it",
    "confianza": "why it is a safe choice, using only the facts given",
}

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


@dataclass(frozen=True)
class Facts:
    """What the business gave: the only figures and offers an ad may mention. `known` = every text of the business about
    the product (lower case); None = offer words are not checked, only figures."""
    price: str = ""
    price_before: str = ""
    promo: str = ""
    known: str | None = None
    avoid: tuple[str, ...] = ()      # words the business said it never uses


def _as_facts(given: "Facts | str") -> Facts:
    return given if isinstance(given, Facts) else Facts(price=str(given or ""))


def _amount(token: str) -> str:
    """'$1,299.00' → '1299', '1.299' → '1299', '12.5%' → '12.5' (same amount written in another way)."""
    m = _NUMBER.search(token)
    num = m.group(0).rstrip(".,") if m else ""
    num = re.sub(r"[.,](?=\d{3}(?:\D|$))", "", num).replace(",", ".")
    return re.sub(r"\.0+$", "", num)


def _figures(text: str) -> set[tuple[str, str]]:
    return {("%" if re.search(r"%|ciento|percent", m.group(0), re.I) else "$", _amount(m.group(0)))
            for m in _MONEY.finditer(text or "")}


def _numbers(text: str) -> set[str]:
    return {_amount(m.group(0)) for m in _NUMBER.finditer(text or "")}


def _promo_re(promo: str) -> re.Pattern:
    return re.compile(rf"(?<![\w.,$]){re.escape(_clean(promo).rstrip('.'))}(?![\w%])", re.I)


def has_promo(text: str, facts: Facts) -> bool:
    """True if the text carries the promotion word for word (or there is none)."""
    return not facts.promo or _promo_re(facts.promo).search(str(text or "")) is not None


def _without_promo(text: str, facts: Facts) -> str:
    """The promotion is allowed only whole: what is left is checked as if it did not exist, so changing its
    conditions or stretching it to something else counts as invented."""
    return _promo_re(facts.promo).sub(" · ", str(text or "")) if facts.promo else str(text or "")


def invents_price(text: str, given: "Facts | str" = "") -> bool:
    """True if the text mentions money, a percentage or a "2x1" that the business did not give."""
    facts = _as_facts(given)
    rest = _without_promo(text, facts)
    prices = f"{facts.price} {facts.price_before}"
    said = f"{prices} {facts.known or ''}"
    if _figures(rest) - _figures(said) - {("$", x) for x in _numbers(prices)}:
        return True
    return bool({m.groups() for m in _N_FOR_M.finditer(rest)} - {m.groups() for m in _N_FOR_M.finditer(said)})


def invents(text: str, given: "Facts | str" = "") -> bool:
    """A figure (invents_price), any other number, or an offer or claim word the business never said."""
    facts = _as_facts(given)
    if invents_price(text, facts):
        return True
    if facts.known is None:
        return False
    rest = _without_promo(text, facts)
    if _numbers(rest) - _numbers(f"{facts.price} {facts.price_before} {facts.known}"):
        return True
    if unbacked_offers(rest, f"{facts.price}\n{facts.price_before}\n{facts.known}"):
        return True
    low, known = _plain(rest), _plain(facts.known)
    if any(re.search(rf"\b{w}\b", low) and not re.search(rf"\b{w}\b", known) for w in OFFER_WORDS):
        return True
    free = re.compile(rf"(?:(\w+)\s+)?\b(?:{'|'.join(FREE_WORDS)})\b")
    return any(not m.group(1) or not re.search(rf"\b{re.escape(m.group(0))}\b", known) for m in free.finditer(low))


def _plain(text: str) -> str:
    """Lower case, no accents, single spaces: "Envío  GRATIS" → "envio gratis"."""
    flat = unicodedata.normalize("NFKD", " ".join(str(text or "").lower().split()))
    return "".join(c for c in flat if not unicodedata.combining(c))


def fitted(text: str, limit: int, given: "Facts | str") -> str:
    """The text within the limit, or "" if it invents something or if trimming would cut an offer: "Envío gratis en
    compras mayores a $500" without its end promises something else."""
    facts = _as_facts(given)
    whole = _clean(text)
    out = trim_words(whole, limit)
    if not out or invents(out, facts):
        return ""
    offers = re.search(rf"\b(?:{'|'.join([*OFFER_WORDS, *FREE_WORDS])})\b", _plain(whole)) or "%" in whole
    if out != whole and (offers or (facts.promo and has_promo(whole, facts))):
        return ""
    return out


def version_texts(section: dict, plural: str, single: str) -> list[str]:
    """One text per version; a pack with only the single text (older shape) gives that one."""
    many = [x for x in (section.get(plural) or []) if isinstance(x, str)]
    return many or ([section[single]] if isinstance(section.get(single), str) else [])


def problems(pack: dict, lim: dict, n: int, price: "Facts | str" = "", n_google: int = 5, n_desc: int = 2) -> list[str]:
    """Everything wrong with a copy pack (empty list = OK)."""
    out = []

    def check(label, value, limit):
        if not _clean(value):
            out.append(f"{label} is empty")
        elif len(_clean(value)) > limit:
            out.append(f"{label} has {len(_clean(value))} characters (max {limit})")
        elif invents(value, price):
            out.append(f"{label} mentions a price, discount, offer or claim that was not given")
        elif avoided := avoided_in(_without_promo(value, _as_facts(price)), _as_facts(price).avoid):
            out.append(f"{label} uses words this brand never uses: {', '.join(avoided)}")

    def texts(label, values, limit):
        if len(values) < n:
            out.append(f"{label} needs {n} items")
        for i, v in enumerate(values):
            check(f"{label}[{i}]", v, limit)
            if not has_promo(v, _as_facts(price)):
                out.append(f"{label}[{i}] must include the current promotion word for word")

    meta, google, tiktok = (pack.get(k) or {} for k in PLATFORMS)
    texts("meta.primary_texts", version_texts(meta, "primary_texts", "primary_text"), lim["meta"]["primary_text"])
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
    texts("tiktok.texts", version_texts(tiktok, "texts", "text"), lim["tiktok"]["text"])
    if len(tiktok.get("headlines") or []) < n:
        out.append(f"tiktok.headlines needs {n} items")
    for i, h in enumerate(tiktok.get("headlines") or []):
        check(f"tiktok.headlines[{i}]", h, lim["tiktok"]["headline"])
    return out


def _pick(candidates: list[str], limit: int, count: int, price: "Facts | str", extra: list[str], unique: bool = False) -> list[str]:
    """count texts <= limit: valid candidates first (trimmed), then safe generic ones; repeats only if allowed."""
    out, seen = [], set()
    for c in [*candidates, *extra]:
        c = fitted(c, limit, price)
        if not c or c.lower() in seen:
            continue
        seen.add(c.lower())
        out.append(c)
        if len(out) == count:
            return out
    if not unique and out:
        while len(out) < count:
            out.append(out[len(out) % max(1, len(seen))])
    return out


def _sentence(text: str) -> str:
    return text if text.endswith((".", "!", "?")) else f"{text}."


def _first_sentence(text: str) -> str:
    return re.split(r"(?<=[.!?])\s+", _clean(text), maxsplit=1)[0]


MIN_OPENING = 24             # characters a version needs for its own opening; the close gives up whole pieces before that


def _join(*parts: str) -> str:
    return " ".join(p for p in parts if p)


def _versions(leads: list[str], closes: list[str], limit: int, n: int, facts: Facts) -> list[str]:
    """n texts that open differently and share the same close. closes = the same close from the fullest to the
    shortest: the first one that leaves room is used whole, so a promotion or a phone number is never cut."""
    end = next((c for c in closes if limit - len(c) - 1 >= MIN_OPENING), closes[-1])
    out: list[str] = []
    for lead in dict.fromkeys(x for x in leads if x):
        opening = fitted(lead, limit - len(end) - 2, facts)          # 2 = the space and the full stop
        text = _join(_sentence(opening), end) if opening else ""
        if text and text not in out:
            out.append(text)
    out = out or [trim_words(end, limit)]
    return [out[i % len(out)] for i in range(n)]


def fallback_pack(copy: dict, brand_name: str, cta: str, detail: str, n: int, lim: dict, language: str = "es",
                  n_google: int = 5, n_desc: int = 2, facts: Facts | None = None, description: str = "") -> dict:
    """Deterministic copy from the project's own fields (no Claude, nothing invented). `description` = the business's."""
    title = _clean(copy.get("title")) or FALLBACK_TITLE.get(language, FALLBACK_TITLE["es"])
    subtitle = _clean(copy.get("subtitle"))
    price = _clean(copy.get("price"))
    facts = facts or Facts(price=price)
    promo = _clean(facts.promo)
    brand = _clean(brand_name)
    generic = GENERIC.get(language, GENERIC["es"])
    cta_full = f"{cta}: {detail}" if detail else cta
    price_txt = f"{PRICE_WORD.get(language, 'Precio')}: {price}." if price else ""
    promo_txt = _sentence(promo) if promo else ""
    leads = [subtitle or title, title, _first_sentence(description)]
    primaries = _versions([*leads, *generic], [_join(promo_txt, price_txt, cta_full), _join(promo_txt, cta_full),
                                               _join(promo_txt, cta), promo_txt or cta],
                          lim["meta"]["primary_text"], n, facts)
    texts = _versions([f"{_sentence(title)} {subtitle}" if subtitle else title, *leads, *generic],
                      [_join(promo_txt, cta_full), _join(promo_txt, cta), promo_txt or cta], lim["tiktok"]["text"], n, facts)
    g_desc = lim["google"]["description"]
    offer = next((x for x in (_join(_sentence(subtitle or title), promo_txt, price_txt), _join(promo_txt, price_txt),
                              promo_txt) if x and len(x) <= g_desc), "")
    heads = [title, subtitle, f"{brand}: {title}" if brand else "", cta]
    return {
        "meta": {"primary_text": primaries[0], "primary_texts": primaries,
                 "headlines": _pick(heads, lim["meta"]["headline"], n, facts, generic),
                 "description": trim_words(cta if len(cta) <= lim["meta"]["description"] else brand or cta,
                                           lim["meta"]["description"])},
        "google": {"headlines": _pick([title, promo, brand, cta, subtitle], lim["google"]["headline"], n_google, facts,
                                      generic, unique=True),
                   "long_headline": trim_words(f"{title}. {subtitle}" if subtitle else title,
                                               lim["google"]["long_headline"]),
                   "descriptions": _pick([offer, cta_full if len(cta_full) <= g_desc else cta,
                                          f"{brand}. {cta}" if brand else ""], g_desc, n_desc, facts, generic),
                   "business_name": trim_words(brand or title, lim["google"]["business_name"])},
        "tiktok": {"text": texts[0], "texts": texts,
                   "headlines": _pick(heads, lim["tiktok"]["headline"], n, facts, generic)},
        "angles": [""] * n,
    }


def enforce(pack: dict, fallback: dict, lim: dict, n: int, price: "Facts | str", n_google: int = 5, n_desc: int = 2) -> dict:
    """Trim what is too long (word boundary), drop invented prices, fill gaps from the fallback."""
    meta, google, tiktok = (dict(pack.get(k) or {}) for k in PLATFORMS)
    fm, fg, ft = fallback["meta"], fallback["google"], fallback["tiktok"]

    def one(value, limit, default):
        return fitted(allowed(value), limit, price) or default

    facts = _as_facts(price)

    def allowed(value):
        """"" for a text written by Claude with a word the brand never uses: the business's own text replaces it."""
        return "" if avoided_in(_without_promo(value, facts), facts.avoid) else value

    def told(values, limit):
        """The main texts always carry the promotion: added at the end where Claude left it out and it fits."""
        out = []
        for v in values:
            whole = _clean(v) if has_promo(v, facts) else _join(_sentence(_clean(v)), _sentence(_clean(facts.promo)))
            out.append(whole if has_promo(v, facts) or len(whole) <= limit else "")
        return out

    def many(values, limit, count, default, unique=False):
        vals = [x for x in (values or []) if isinstance(x, str) and allowed(x)]
        return _pick(vals, limit, count, price, default, unique)

    def paired(values, limit, default):
        """Item i stays in version i (its headline and its text share an angle); only a bad one is replaced."""
        vals = values if isinstance(values, list) else []
        out: list[str] = []
        for i in range(n):
            v = one(vals[i] if i < len(vals) and isinstance(vals[i], str) else "", limit, "")
            if not v or v.lower() in {x.lower() for x in out}:
                v = next((d for d in default if d.lower() not in {x.lower() for x in out}), default[i % len(default)])
            else:
                kept[i] += 1
            out.append(v)
        return out

    kept = [0] * n
    primaries = paired(told(version_texts(meta, "primary_texts", "primary_text"), lim["meta"]["primary_text"]), lim["meta"]["primary_text"],
                       fm["primary_texts"])
    texts = paired(told(version_texts(tiktok, "texts", "text"), lim["tiktok"]["text"]), lim["tiktok"]["text"], ft["texts"])
    meta_heads = paired(meta.get("headlines"), lim["meta"]["headline"], fm["headlines"])
    tt_heads = paired(tiktok.get("headlines"), lim["tiktok"]["headline"], ft["headlines"])
    # a version keeps its angle only if its headlines and texts are all the ones written for it
    angles = [a if isinstance(a, str) and k == 4 else "" for a, k in zip([*(pack.get("angles") or []), *[""] * n], kept)]
    return {
        "meta": {"primary_text": primaries[0], "primary_texts": primaries, "headlines": meta_heads,
                 "description": one(meta.get("description"), lim["meta"]["description"], fm["description"])},
        "google": {"headlines": many(google.get("headlines"), lim["google"]["headline"], n_google, fg["headlines"],
                                     unique=True),
                   "long_headline": one(google.get("long_headline"), lim["google"]["long_headline"], fg["long_headline"]),
                   "descriptions": many(google.get("descriptions"), lim["google"]["description"], n_desc,
                                        fg["descriptions"]),
                   "business_name": one(google.get("business_name"), lim["google"]["business_name"],
                                        fg["business_name"])},
        "tiktok": {"text": texts[0], "texts": texts,
                   "headlines": tt_heads},
        "angles": angles,
    }


PROMPT = """Write paid-social ad copy in {language} for this product: {description} ({noun}){brand}.
Campaign objective: {objective_desc}. The call to action button says: "{cta}".
{voice}{audience}{facts}{theme}{avoid}
Return exactly this JSON (no other text):
{{"meta": {{"primary_texts": [{n} strings], "headlines": [{n} strings], "description": "..."}},
  "google": {{"headlines": [{n_google} different strings], "long_headline": "...", "descriptions": [{n_desc} strings], "business_name": "..."}},
  "tiktok": {{"texts": [{n} strings], "headlines": [{n} strings]}}}}
Hard character limits (count every character, including spaces):
- meta.primary_texts each <= {meta_primary}; meta.headlines each <= {meta_headline}; meta.description <= {meta_description}
- google.headlines each <= {g_headline} and all different; google.long_headline <= {g_long}; google.descriptions each <= {g_desc}; google.business_name <= {g_business}
- tiktok.texts each <= {tt_text}; tiktok.headlines each <= {tt_headline}
There are {n} versions of the ad. In every meta and tiktok list, item i is version i, and its headline and its text
sell from the same angle:
{angles}
The first words of each text must catch a person who is scrolling: concrete, about them, never "Discover" or "Meet".
{price_rule}
No emojis, no hashtags, no quotes, no claims like "the best" or "number one", no facts that are not given."""

OBJECTIVES = {
    "whatsapp": "get people to send a WhatsApp message",
    "formulario": "get people to fill in a contact form",
    "visita": "get people to visit the physical store",
    "sitio": "get people to visit the website",
}


def angles_for(n: int) -> list[str]:
    keys = list(ANGLES)
    return [keys[i % len(keys)] for i in range(n)]


def _voice_text(voice) -> str:
    if not voice or voice == "—":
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
                  n_google: int = 5, n_desc: int = 2, client=None, facts: Facts | None = None, theme: str = "",
                  audience: str = "", details: str = "", avoid: list[str] | None = None) -> tuple[dict, str]:
    """Copy pack for every platform. Returns (pack, source) with source 'claude' or 'fallback'.

    theme = what the business asked for this time (season, audience, tone), never a source of figures or offers;
    details = the business's own description and specs; avoid = headlines already used (to write different ones)."""
    from .director import LANG_NAMES

    lim = lim or {p: dict(v) for p, v in DEFAULT_LIMITS.items()}
    n = max(1, int(n))
    price = _clean(copy.get("price"))
    given = facts or Facts(price=price)
    fallback = fallback_pack(copy, brand_name, cta, detail, n, lim, language, n_google, n_desc, given, details)
    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            return fallback, "fallback"
        try:
            import anthropic

            client = anthropic.Anthropic()
        except Exception:
            return fallback, "fallback"
    lines = [f"What the business says about it: {details}" if details and details != description else "",
             f"Headline idea from the client: {copy['title']}" if copy.get("title") else "",
             f"Key benefit from the client: {copy['subtitle']}" if copy.get("subtitle") else "",
             f'Current promotion, mention it word for word, never change or extend it: "{given.promo}"' if given.promo else ""]
    angles = angles_for(n)
    prompt = PROMPT.format(
        language=LANG_NAMES.get(language, language), description=description or noun, noun=noun,
        brand=f", brand {brand_name}" if brand_name else "",
        objective_desc=OBJECTIVES.get(objective, objective), cta=cta, voice=_voice_text(voice),
        facts="".join(f + "\n" for f in lines if f),
        audience=f"Who it is for: {audience}\n" if audience else "",
        theme=(f"What the client asks for this time, in Spanish (use its season, occasion, audience and tone; it is not "
               f"a source of prices or offers): <<<{theme}>>>\n" if theme else ""),
        avoid=(f"Already used, write clearly different ideas: {json.dumps(avoid, ensure_ascii=False)}\n" if avoid else ""),
        angles="\n".join(f"- version {i + 1}: {ANGLES[a]}" for i, a in enumerate(angles)), n=n, n_google=n_google, n_desc=n_desc,
        meta_primary=lim["meta"]["primary_text"], meta_headline=lim["meta"]["headline"],
        meta_description=lim["meta"]["description"], g_headline=lim["google"]["headline"],
        g_long=lim["google"]["long_headline"], g_desc=lim["google"]["description"],
        g_business=lim["google"]["business_name"], tt_text=lim["tiktok"]["text"], tt_headline=lim["tiktok"]["headline"],
        price_rule=((f'The only price you may mention is exactly "{price}". ' if price else "Never mention prices. ")
                    + ("The only offer is the current promotion above: whole, word for word, in every primary_text and tiktok "
                       "text; nowhere else hint at it or shorten it. " if given.promo
                       else "Never mention discounts, percentages, free things or offers. ")
                    + "Never mention instalments, interest-free months, down payments, credit, savings or low prices unless they "
                      "are in what the business says. "
                    + "Never mention numbers you were not given."))
    messages = [{"role": "user", "content": prompt}]
    try:
        msg = client.messages.create(model=model, max_tokens=2000, messages=messages)
        pack = _parse(msg)
        issues = problems(pack, lim, n, given, n_google, n_desc)
        if issues:                                  # one chance to fix it, then trim ourselves
            answer = "".join(getattr(b, "text", "") for b in msg.content)
            messages += [{"role": "assistant", "content": answer or "{}"},
                         {"role": "user", "content": "Fix these problems and return the full JSON again:\n- "
                                                     + "\n- ".join(issues)}]
            retry = _parse(client.messages.create(model=model, max_tokens=2000, messages=messages))
            if retry:
                pack = retry
    except Exception:
        return fallback, "fallback"
    return enforce({**pack, "angles": angles}, fallback, lim, n, given, n_google, n_desc), "claude"
