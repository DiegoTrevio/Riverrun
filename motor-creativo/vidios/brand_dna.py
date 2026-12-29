"""Brand DNA desde un link: URL de una marca (sitio o tienda Shopify) -> perfil de marca confirmable campo por campo.

Pasos:
  1. ``fetch_site``: home + /sitemap.xml + páginas clave (nosotros/contacto…) con httpx (transport inyectable).
  2. Extracción determinista del HTML: nombre, descripción, logo, colores, fuentes, contacto, redes.
  3. Shopify: catálogo completo vía /products.json (precio SIEMPRE de las variantes; nunca se inventa).
  4. Claude (opcional, con ANTHROPIC_API_KEY): voz, audiencia y oferta. Cada campo trae su cita textual y URL;
     una cita que no aparece en el texto descargado se descarta (el campo queda vacío). Nunca precios.
  5. ``build_brand`` escribe marcas/<slug>/brand.yaml + brand/logo.* + fuente/productos.json + fuente/paginas/.

Contrato de brand.yaml: ver ``FIELDS`` y ``empty_profile``. Todo lo no encontrado queda vacío ("" o []).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from datetime import date
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urljoin, urlparse

import httpx
import yaml

from . import config as cfg
from .public_net import PublicTransport

# Tests inject an httpx.MockTransport here (the CLI has no --transport flag).
TRANSPORT: httpx.BaseTransport | None = None

DEFAULTS: dict[str, Any] = {
    "timeout_seconds": 20,
    "max_pages": 6,
    "max_page_bytes": 3_000_000,
    "max_products": 2000,
    "max_product_pages": 20,
    "user_agent": "Mozilla/5.0 (compatible; VidiosBrandDNA/1.0)",
    "model": "claude-sonnet-5-5",
    "max_text_chars": 30000,
    "max_logo_downloads": 5,
    "require_verbatim_quotes": True,
    "pages": [],
    "page_keywords": [],
}

SOCIAL_HOSTS = {
    "instagram": ("instagram.com",),
    "facebook": ("facebook.com", "fb.com"),
    "tiktok": ("tiktok.com",),
    "youtube": ("youtube.com", "youtu.be"),
    "x": ("twitter.com", "x.com"),
    "linkedin": ("linkedin.com",),
    "pinterest": ("pinterest.com", "pinterest.com.mx"),
    "threads": ("threads.net",),
}
SHARE_HINTS = ("sharer", "/share", "intent/tweet", "pin/create", "shareArticle")
GENERIC_FONTS = {
    "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "inherit", "initial", "unset",
    "-apple-system", "blinkmacsystemfont", "ui-sans-serif", "ui-serif", "ui-monospace", "emoji", "math",
    "segoe ui", "helvetica neue", "helvetica", "arial", "roboto", "apple color emoji", "segoe ui emoji",
    "segoe ui symbol", "noto color emoji", "times new roman", "times", "courier new", "courier", "revert",
}
ORG_TYPES = {"organization", "localbusiness", "store", "onlinestore", "corporation", "autodealer",
             "clothingstore", "shoestore", "jewelrystore", "electronicsstore", "motorcycledealer", "website"}
PRICE_RE = re.compile(
    r"(\$\s?\d|€\s?\d|\d[\d.,]*\s?(mxn|usd|eur|pesos|d[oó]lares)\b|\b(mxn|usd)\s?\$?\s?\d)", re.I)
HEX_RE = re.compile(r"#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-zA-Z])")
RGB_RE = re.compile(r"rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})")
ON_COLORS = ("#FFFFFF", "#0B0B0C")

# Claude fields: dotted path -> kind ("list" or "str"). Order = order in brand.yaml.
CLAUDE_FIELDS: dict[str, str] = {
    "voice.tone": "list", "voice.words_use": "list", "voice.words_avoid": "list",
    "voice.formality": "str", "voice.examples": "list",
    "audience.who": "str", "audience.pains": "list", "audience.motives": "list", "audience.objections": "list",
    "offer.value_props": "list", "offer.guarantees": "list", "offer.shipping": "str",
}
# Every confirmable field of brand.yaml (all start as confirmed: false).
FIELDS: list[str] = [
    "name", "description", "website", "logo",
    "colors.primary", "colors.on_primary", "colors.accent", "colors.on_accent", "colors.text", "colors.muted",
    "web_fonts", *CLAUDE_FIELDS,
    "contact.whatsapp", "contact.phone", "contact.email", "contact.address", "contact.hours", "contact.website",
    "contact.socials", "guidelines",
]


def settings() -> dict:
    data = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml").get("brand_dna") or {}
    return cfg.deep_merge(DEFAULTS, data)


# ----------------------------------------------------------------------------------------------- HTML parsing


class _Page(HTMLParser):
    """One pass over the HTML: metas, links, imgs, anchors, styles, JSON-LD, inline SVG logos and visible text."""

    SKIP = {"script", "style", "noscript", "svg", "template", "head"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.metas: list[dict] = []
        self.links: list[dict] = []
        self.imgs: list[dict] = []
        self.anchors: list[str] = []
        self.styles: list[str] = []
        self.style_attrs: list[str] = []
        self.jsonld: list[str] = []
        self.scripts: list[str] = []
        self.text: list[str] = []
        self._stack: list[str] = []
        self._buf: list[str] | None = None
        self._buf_kind = ""

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if a.get("style"):
            self.style_attrs.append(a["style"])
        if tag == "meta":
            self.metas.append(a)
        elif tag == "link":
            self.links.append(a)
        elif tag == "img":
            self.imgs.append(a)
        elif tag == "a" and a.get("href"):
            self.anchors.append(a["href"])
        if tag in ("meta", "link", "img", "br", "hr", "input", "source"):
            return
        self._stack.append(tag)
        if tag == "title":
            self._buf, self._buf_kind = [], "title"
        elif tag == "style":
            self._buf, self._buf_kind = [], "style"
        elif tag == "script":
            self._buf = []
            self._buf_kind = "jsonld" if "ld+json" in a.get("type", "") else "script"

    def handle_endtag(self, tag):
        if tag in self._stack:
            while self._stack and self._stack.pop() != tag:
                pass
        if self._buf is not None and tag in ("title", "style", "script"):
            text = "".join(self._buf)
            {"title": lambda: setattr(self, "title", " ".join(text.split())),
             "style": lambda: self.styles.append(text),
             "jsonld": lambda: self.jsonld.append(text),
             "script": lambda: self.scripts.append(text)}[self._buf_kind]()
            self._buf = None

    def handle_data(self, data):
        if self._buf is not None:
            self._buf.append(data)
            return
        if not any(t in self.SKIP for t in self._stack) and data.strip():
            self.text.append(" ".join(data.split()))


def parse_html(html: str) -> _Page:
    page = _Page()
    try:
        page.feed(html)
        page.close()
    except Exception:  # malformed HTML: keep what was parsed
        pass
    return page


def visible_text(html: str) -> str:
    return " ".join(parse_html(html).text)


def _meta(page: _Page, *names: str) -> str:
    for want in names:
        for m in page.metas:
            if want in (m.get("property", "").lower(), m.get("name", "").lower(), m.get("itemprop", "").lower()):
                if m.get("content", "").strip():
                    return " ".join(m["content"].split())
    return ""


def _jsonld_nodes(page: _Page) -> list[dict]:
    nodes: list[dict] = []

    def walk(x):
        if isinstance(x, dict):
            nodes.append(x)
            for v in x.values():
                walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)

    for raw in page.jsonld:
        try:
            walk(json.loads(raw.strip()))
        except (ValueError, TypeError):
            continue
    return nodes


def _types(node: dict) -> set[str]:
    t = node.get("@type") or []
    return {str(x).lower() for x in (t if isinstance(t, list) else [t])}


# ------------------------------------------------------------------------------------------------- fetching


def normalize_url(url: str) -> str:
    url = url.strip()
    if not re.match(r"^https?://", url, re.I):
        url = "https://" + url
    return url


def _same_site(url: str, base: str) -> bool:
    h1, h2 = urlparse(url).netloc.lower(), urlparse(base).netloc.lower()
    return h1.removeprefix("www.") == h2.removeprefix("www.")


def _client(transport, st: dict) -> httpx.Client:
    return httpx.Client(transport=transport or PublicTransport(), timeout=float(st["timeout_seconds"]), follow_redirects=True,
                        headers={"User-Agent": st["user_agent"], "Accept-Language": "es-MX,es;q=0.9,en;q=0.5"})


def _get(client: httpx.Client, url: str, max_bytes: int) -> httpx.Response | None:
    try:
        r = client.get(url)
    except httpx.HTTPError:
        return None
    if r.status_code != 200 or len(r.content) > max_bytes:
        return None
    return r


def _sitemap_locs(xml: str) -> list[str]:
    return [unescape(x.strip()) for x in re.findall(r"<loc>\s*([^<]+?)\s*</loc>", xml, re.I)]


def fetch_site(url: str, transport: httpx.BaseTransport | None = None, st: dict | None = None) -> dict:
    """Download home + sitemap + key pages. Returns {url, pages: {url: html}, sitemap: [urls], shopify_probe}."""
    st = st or settings()
    transport = transport or TRANSPORT
    url = normalize_url(url)
    max_bytes = int(st["max_page_bytes"])
    with _client(transport, st) as client:
        home = _get(client, url, max_bytes)
        if home is None:
            raise RuntimeError(f"No pude abrir {url} (¿la dirección es correcta y el sitio está en línea?)")
        base = str(home.url)
        if not urlparse(base).path:
            base += "/"
        root = f"{urlparse(base).scheme}://{urlparse(base).netloc}"
        pages: dict[str, str] = {base: home.text}

        sitemap: list[str] = []
        sm = _get(client, root + "/sitemap.xml", max_bytes)
        if sm is not None and "<loc>" in sm.text.lower():
            locs = _sitemap_locs(sm.text)
            children = [x for x in locs if x.lower().endswith(".xml")]
            sitemap = [x for x in locs if not x.lower().endswith(".xml")]
            for child in children:
                if "page" in child.lower():  # Shopify: sitemap_pages_1.xml lists about/contact pages
                    r = _get(client, child, max_bytes)
                    if r is not None:
                        sitemap += [x for x in _sitemap_locs(r.text) if not x.lower().endswith(".xml")]

        keywords = [k.lower() for k in st.get("page_keywords") or []]
        links = [urljoin(base, h.split("#")[0]) for h in parse_html(home.text).anchors if not h.startswith(("#", "mailto:", "tel:", "javascript:"))]
        discovered = [u for u in [*links, *sitemap]
                      if _same_site(u, base) and any(k in urlparse(u).path.lower() for k in keywords)]
        fixed = [root + p for p in st.get("pages") or []]
        candidates: list[str] = []
        for u in [*discovered, *fixed]:
            u = u.rstrip("/")
            if u and u not in candidates and u.rstrip("/") != base.rstrip("/"):
                candidates.append(u)
        max_pages = int(st["max_pages"])
        for u in candidates[: max_pages * 3]:
            if len(pages) >= max_pages:
                break
            r = _get(client, u, max_bytes)
            if r is not None and "html" in r.headers.get("content-type", "text/html"):
                pages[str(r.url)] = r.text
    return {"url": base, "root": root, "pages": pages, "sitemap": sitemap}


# --------------------------------------------------------------------------------------------- deterministic


def _src(quote: str, url: str) -> dict:
    return {"quote": " ".join(str(quote).split())[:300], "url": url}


def extract_identity(site: dict) -> tuple[dict, dict]:
    """Name, description, website. Returns (values, sources)."""
    base = site["url"]
    page = parse_html(site["pages"][base])
    vals, srcs = {"name": "", "description": "", "website": site["root"]}, {}
    srcs["website"] = _src(site["root"], base)
    name = _meta(page, "og:site_name", "application-name")
    if name:
        srcs["name"] = _src(f'og:site_name="{name}"', base)
    else:
        for node in _jsonld_nodes(page):
            if _types(node) & ORG_TYPES and isinstance(node.get("name"), str) and node["name"].strip():
                name = node["name"].strip()
                srcs["name"] = _src(f'JSON-LD name="{name}"', base)
                break
    if not name and page.title:
        name = re.split(r"\s+[|\-–—·:]\s+", page.title)[0].strip()
        srcs["name"] = _src(f"<title>{page.title}</title>", base)
    vals["name"] = name
    desc = _meta(page, "description", "og:description")
    if desc:
        vals["description"] = desc
        srcs["description"] = _src(desc, base)
    return vals, srcs


def logo_candidates(site: dict) -> list[dict]:
    """Ordered logo candidates: {url | svg, kind, priority, quote, page}. Lower priority = better."""
    out: list[dict] = []
    seen: set[str] = set()

    def add(kind, prio, quote, page_url, url=None, svg=None):
        key = url or (svg or "")[:200]
        if not key or key in seen:
            return
        seen.add(key)
        out.append({"kind": kind, "priority": prio, "url": url, "svg": svg, "quote": quote, "page": page_url})

    for page_url, html in site["pages"].items():
        page = parse_html(html)
        for img in page.imgs:
            hay = " ".join(img.get(k, "") for k in ("class", "id", "alt", "src", "data-src")).lower()
            src = img.get("src") or img.get("data-src") or ""
            if "logo" in hay and src and not src.startswith("data:"):
                add("img", 0, f'<img src="{src}" alt="{img.get("alt", "")}">', page_url, url=urljoin(page_url, src))
        for m in re.finditer(r"<svg\b[^>]*>.*?</svg>", html, re.S | re.I):
            opening = m.group(0)[: m.group(0).find(">") + 1].lower()
            context = html[max(0, m.start() - 300): m.start()].lower()
            if "logo" in opening or re.search(r"class=\"[^\"]*logo[^\"]*\"[^<]*$", context):
                add("svg-inline", 0, opening[:200], page_url, svg=m.group(0))
        for link in page.links:
            rel, href = link.get("rel", "").lower(), link.get("href", "")
            if not href:
                continue
            if "apple-touch-icon" in rel:
                add("apple-touch-icon", 2, f'<link rel="{rel}" href="{href}">', page_url, url=urljoin(page_url, href))
            elif "icon" in rel.split() or rel == "shortcut icon":
                add("icon", 3, f'<link rel="{rel}" href="{href}">', page_url, url=urljoin(page_url, href))
        og = _meta(page, "og:image")
        if og:
            add("og:image", 4, f'og:image="{og}"', page_url, url=urljoin(page_url, og))
    return sorted(out, key=lambda c: c["priority"])


def _norm_hex(h: str) -> str:
    h = h.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    return "#" + h.upper()


def _hsv_sat(hexc: str) -> tuple[float, float]:
    r, g, b = (int(hexc[i:i + 2], 16) / 255 for i in (1, 3, 5))
    mx, mn = max(r, g, b), min(r, g, b)
    return (0.0 if mx == 0 else (mx - mn) / mx), mx


def _lum(hexc: str) -> float:
    from .design import _luminance, _rgb
    return _luminance(_rgb(hexc))


def _contrast(a: str, b: str) -> float:
    from .design import _rgb, contrast
    return contrast(_rgb(a), _rgb(b))


def _dist(a: str, b: str) -> float:
    return sum((int(a[i:i + 2], 16) - int(b[i:i + 2], 16)) ** 2 for i in (1, 3, 5)) ** 0.5


def _times(n: int) -> str:
    return f"{n} vez" if n == 1 else f"{n} veces"


def best_on_color(bg: str) -> tuple[str, float]:
    """White or near-black, whichever reads better on bg (WCAG contrast)."""
    return max(((c, _contrast(c, bg)) for c in ON_COLORS), key=lambda x: x[1])


def extract_colors(site: dict) -> tuple[dict, dict, list[dict]]:
    """Hex colors in <style>/style= (+ meta theme-color) mapped to roles. Returns (colors, sources, palette)."""
    counts: dict[str, int] = {}
    first_page: dict[str, str] = {}
    theme, theme_page = "", ""
    for page_url, html in site["pages"].items():
        page = parse_html(html)
        tc = _meta(page, "theme-color")
        if tc and HEX_RE.fullmatch(tc.strip()) and not theme:
            theme, theme_page = _norm_hex(tc.strip()), page_url
        for css in [*page.styles, *page.style_attrs]:
            found = [_norm_hex(m.group(1)) for m in HEX_RE.finditer(css)]
            found += ["#%02X%02X%02X" % tuple(min(255, int(x)) for x in m.groups()) for m in RGB_RE.finditer(css)]
            for h in found:
                counts[h] = counts.get(h, 0) + 1
                first_page.setdefault(h, page_url)
    palette = [{"hex": h, "count": n} for h, n in sorted(counts.items(), key=lambda kv: -kv[1])[:10]]
    colors = {k: "" for k in ("primary", "on_primary", "accent", "on_accent", "text", "muted")}
    srcs: dict[str, dict] = {}

    def chromatic(h):
        s, v = _hsv_sat(h)
        return s >= 0.25 and v >= 0.2

    def css_src(h):
        return _src(f"{h} aparece {_times(counts.get(h, 0))} en el CSS", first_page.get(h, site["url"]))

    chrom = sorted((h for h in counts if chromatic(h)), key=lambda h: -counts[h])
    if theme and chromatic(theme):
        colors["primary"] = theme
        srcs["colors.primary"] = _src(f'<meta name="theme-color" content="{theme}">', theme_page)
    elif chrom:
        colors["primary"] = chrom[0]
        srcs["colors.primary"] = css_src(chrom[0])
    elif theme:
        colors["primary"] = theme
        srcs["colors.primary"] = _src(f'<meta name="theme-color" content="{theme}">', theme_page)
    elif palette:
        colors["primary"] = palette[0]["hex"]
        srcs["colors.primary"] = css_src(palette[0]["hex"])

    rest = [h for h in chrom if colors["primary"] and _dist(h, colors["primary"]) > 60]
    if rest:
        accent = max(rest, key=lambda h: (_hsv_sat(h)[0] * _hsv_sat(h)[1], counts[h]))
        colors["accent"] = accent
        srcs["colors.accent"] = css_src(accent)

    neutrals = [h for h in counts if not chromatic(h)]
    light = sum(counts[h] for h in neutrals if _lum(h) > 0.7)
    dark = sum(counts[h] for h in neutrals if _lum(h) < 0.06)
    if neutrals and (light or dark):
        bg_is_light = light >= dark
        bg = "#FFFFFF" if bg_is_light else "#000000"
        texts = [h for h in neutrals if (_lum(h) < 0.06 if bg_is_light else _lum(h) > 0.7)]
        if texts:
            t = max(texts, key=lambda h: counts[h])
            colors["text"] = t
            srcs["colors.text"] = _src(f"{t} aparece {_times(counts[t])} en el CSS (fondo "
                                       f"{'claro' if bg_is_light else 'oscuro'})", first_page[t])
        mids = [h for h in neutrals if 0.06 <= _lum(h) <= 0.7 and _contrast(h, bg) >= 3]
        if mids:
            m = max(mids, key=lambda h: counts[h])
            colors["muted"] = m
            srcs["colors.muted"] = css_src(m)

    for role in ("primary", "accent"):
        if colors[role]:
            on, ratio = best_on_color(colors[role])
            colors[f"on_{role}"] = on
            srcs[f"colors.on_{role}"] = _src(f"calculado: contraste WCAG {ratio:.1f}:1 sobre {role} {colors[role]}", "")
    return colors, srcs, palette


def extract_fonts(site: dict) -> tuple[list[str], dict]:
    """Font family names from Google Fonts links, @font-face and font-family declarations (most used first)."""
    counts: dict[str, int] = {}
    where: dict[str, str] = {}

    def add(name, quote, n=1):
        name = name.strip().strip("'\"").strip()
        if not name or name.lower() in GENERIC_FONTS or name.startswith(("var(", "$", "{")) or len(name) > 60:
            return
        counts[name] = counts.get(name, 0) + n
        where.setdefault(name, quote)

    for page_url, html in site["pages"].items():
        page = parse_html(html)
        for link in page.links:
            href = link.get("href", "")
            if "fonts.googleapis.com" in href:
                for fam in parse_qs(urlparse(unescape(href)).query).get("family", []):
                    for f in fam.split("|"):
                        add(f.split(":")[0].replace("+", " "), f"Google Fonts: {href}", 5)
        for css in [*page.styles, *page.style_attrs]:
            for m in re.finditer(r"font-family\s*:\s*([^;}{]+)", css, re.I):
                first = m.group(1).split(",")[0]
                add(first, f"font-family: {m.group(1).strip()[:120]}")
    fonts = sorted(counts, key=lambda k: -counts[k])[:4]
    srcs = {"web_fonts": _src("; ".join(dict.fromkeys(where[f] for f in fonts)), site["url"])} if fonts else {}
    return fonts, srcs


def _digits(s: str) -> str:
    return re.sub(r"\D", "", s)


def extract_contact(site: dict) -> tuple[dict, dict]:
    c: dict[str, Any] = {"whatsapp": "", "phone": "", "email": "", "address": "", "hours": "",
                         "website": site["root"], "socials": {}}
    srcs: dict[str, dict] = {"contact.website": _src(site["root"], site["url"])}
    social_quotes: list[str] = []
    for page_url, html in site["pages"].items():
        page = parse_html(html)
        for href in page.anchors:
            h = unescape(href).strip()
            low = h.lower()
            if not c["whatsapp"] and ("wa.me/" in low or "whatsapp.com/send" in low):
                num = _digits(urlparse(h).path) if "wa.me/" in low else _digits(parse_qs(urlparse(h).query).get("phone", [""])[0])
                if len(num) >= 8:
                    c["whatsapp"] = "+" + num
                    srcs["contact.whatsapp"] = _src(h, page_url)
            elif low.startswith("tel:") and not c["phone"]:
                num = h[4:].strip()
                if len(_digits(num)) >= 7:
                    c["phone"] = num
                    srcs["contact.phone"] = _src(h, page_url)
            elif low.startswith("mailto:") and not c["email"]:
                mail = h[7:].split("?")[0].strip()
                if "@" in mail:
                    c["email"] = mail
                    srcs["contact.email"] = _src(h, page_url)
            elif low.startswith("http") and not any(s in h for s in SHARE_HINTS):
                host = urlparse(h).netloc.lower().removeprefix("www.").removeprefix("m.")
                for net, hosts in SOCIAL_HOSTS.items():
                    if host in hosts and net not in c["socials"] and urlparse(h).path.strip("/"):
                        c["socials"][net] = h
                        social_quotes.append(h)
        for node in _jsonld_nodes(page):
            if not (_types(node) & ORG_TYPES or isinstance(node.get("address"), dict)):
                continue
            addr = node.get("address")
            if isinstance(addr, list):
                addr = addr[0] if addr else None
            if isinstance(addr, dict) and not c["address"]:
                parts = [addr.get(k) for k in ("streetAddress", "addressLocality", "addressRegion", "postalCode",
                                                "addressCountry")]
                parts = [p.get("name", "") if isinstance(p, dict) else str(p) for p in parts if p]
                if parts:
                    c["address"] = ", ".join(x.strip() for x in parts if x.strip())
                    srcs["contact.address"] = _src(f"JSON-LD address: {json.dumps(addr, ensure_ascii=False)}", page_url)
            elif isinstance(addr, str) and addr.strip() and not c["address"]:
                c["address"] = addr.strip()
                srcs["contact.address"] = _src(f'JSON-LD address="{addr.strip()}"', page_url)
            if node.get("telephone") and not c["phone"]:
                c["phone"] = str(node["telephone"]).strip()
                srcs["contact.phone"] = _src(f'JSON-LD telephone="{c["phone"]}"', page_url)
            if node.get("email") and not c["email"]:
                c["email"] = str(node["email"]).removeprefix("mailto:").strip()
                srcs["contact.email"] = _src(f'JSON-LD email="{c["email"]}"', page_url)
            hours = node.get("openingHours")
            if hours and not c["hours"]:
                c["hours"] = ", ".join(hours) if isinstance(hours, list) else str(hours)
                srcs["contact.hours"] = _src(f"JSON-LD openingHours: {c['hours']}", page_url)
            spec = node.get("openingHoursSpecification")
            if spec and not c["hours"]:
                spec = spec if isinstance(spec, list) else [spec]
                bits = []
                for s in spec:
                    if isinstance(s, dict):
                        days = s.get("dayOfWeek", "")
                        days = ", ".join(str(d).rsplit("/", 1)[-1] for d in days) if isinstance(days, list) else str(days).rsplit("/", 1)[-1]
                        bits.append(f"{days} {s.get('opens', '')}-{s.get('closes', '')}".strip())
                if bits:
                    c["hours"] = "; ".join(bits)
                    srcs["contact.hours"] = _src(f"JSON-LD openingHoursSpecification: {c['hours']}", page_url)
            for same in node.get("sameAs") or []:
                host = urlparse(str(same)).netloc.lower().removeprefix("www.")
                for net, hosts in SOCIAL_HOSTS.items():
                    if host in hosts and net not in c["socials"]:
                        c["socials"][net] = str(same)
                        social_quotes.append(str(same))
    if c["socials"]:
        srcs["contact.socials"] = _src(" ".join(social_quotes), site["url"])
    return c, srcs


# -------------------------------------------------------------------------------------------------- Shopify


def detect_shopify(site: dict) -> bool:
    html = " ".join(site["pages"].values())
    return any(s in html for s in ("cdn.shopify.com", "Shopify.theme", "Shopify.shop", "myshopify.com"))


def detect_currency(site: dict) -> str:
    html = " ".join(site["pages"].values())
    for pat in (r'Shopify\.currency\s*=\s*\{[^}]*"active"\s*:\s*"([A-Z]{3})"',
                r'property="og:price:currency"\s+content="([A-Z]{3})"', r'"priceCurrency"\s*:\s*"([A-Z]{3})"'):
        m = re.search(pat, html)
        if m:
            return m.group(1)
    return ""


def _html_to_text(html: str) -> str:
    return " ".join(parse_html(f"<body>{html or ''}</body>").text)


def normalize_product(p: dict, root: str, currency: str = "") -> dict:
    """Shopify /products.json item -> contract. Price = lowest variant price, exactly as Shopify gives it."""
    variants = [v for v in p.get("variants") or [] if isinstance(v, dict)]
    priced = [v for v in variants if v.get("price") not in (None, "")]

    def num(v):
        try:
            return float(str(v.get("price")).replace(",", ""))
        except ValueError:
            return float("inf")

    cheapest = min(priced, key=num) if priced else {}
    tags = p.get("tags") or []
    if isinstance(tags, str):
        tags = [t.strip() for t in tags.split(",") if t.strip()]
    handle = p.get("handle") or ""
    return {
        "id": p.get("id"),
        "handle": handle,
        "title": p.get("title") or "",
        "vendor": p.get("vendor") or "",
        "product_type": p.get("product_type") or "",
        "price": str(cheapest["price"]) if cheapest else "",
        "compare_at_price": str(cheapest["compare_at_price"]) if cheapest.get("compare_at_price") else "",
        "currency": currency,
        "description_text": _html_to_text(p.get("body_html") or ""),
        "images": [i.get("src") for i in p.get("images") or [] if isinstance(i, dict) and i.get("src")],
        "url": f"{root}/products/{handle}" if handle else "",
        "tags": list(tags),
    }


def fetch_shopify_products(root: str, transport: httpx.BaseTransport | None = None, st: dict | None = None,
                           currency: str = "") -> list[dict] | None:
    """Full catalog via /products.json?limit=250&page=N. None = not a Shopify store (no products.json)."""
    st = st or settings()
    transport = transport or TRANSPORT
    root = normalize_url(root).rstrip("/")
    out: list[dict] = []
    with _client(transport, st) as client:
        for page in range(1, int(st["max_product_pages"]) + 1):
            try:
                r = client.get(f"{root}/products.json", params={"limit": 250, "page": page})
                data = r.json() if r.status_code == 200 else None
            except (httpx.HTTPError, ValueError):
                data = None
            if not isinstance(data, dict) or not isinstance(data.get("products"), list):
                return out if page > 1 else None
            if not data["products"]:
                break
            out += [normalize_product(p, root, currency) for p in data["products"] if isinstance(p, dict)]
            if len(out) >= int(st["max_products"]):
                return out[: int(st["max_products"])]
    return out


# --------------------------------------------------------------------------------------------------- Claude

SYSTEM = (
    "You are a meticulous brand strategist. You extract a brand's voice, audience and offer ONLY from the website "
    "text you are given. You never guess, never generalize from the industry and never output prices."
)

INSTRUCTION = """Below is text downloaded from a brand's website, page by page (each page starts with === URL ===),
plus facts already extracted. Build the brand profile. Rules:
- Every field is an object {{"value": ..., "quote": "...", "url": "..."}}.
- "quote" is a VERBATIM excerpt (max 200 characters, copied exactly, same language) from the page text that proves
  the value; "url" is the === URL === of the page where that excerpt appears.
- If the text does not clearly support a field, return {{"value": {empty}, "quote": "", "url": ""}}. Empty is
  always better than a guess.
- Never include prices, amounts or discounts in any value.
- Values in the same language as the site (usually Spanish).

Fields (value types):
voice.tone: list of exactly 3 adjectives describing how the brand writes
voice.words_use: list of words/phrases the brand actually repeats
voice.words_avoid: list of words that clash with this voice (quote the passage that shows the voice)
voice.formality: "tu" if it addresses the reader informally (tú/vos), "usted" if formally, "" if unclear
voice.examples: list of 1-3 short sentences copied from the site that sound most like the brand
audience.who: string, who the site is talking to
audience.pains: list of problems the customer has that the site mentions
audience.motives: list of reasons to buy the site mentions
audience.objections: list of doubts the site answers (FAQ, guarantees, shipping…)
offer.value_props: list of value propositions
offer.guarantees: list of guarantees/returns policies stated
offer.shipping: string, shipping promise as stated (no amounts)

Reply with ONLY JSON shaped like:
{{"voice": {{"tone": {{"value": [], "quote": "", "url": ""}}, ...}}, "audience": {{...}}, "offer": {{...}}}}

FACTS:
{facts}

SITE TEXT:
{text}"""


def _norm_text(s: str) -> str:
    s = unicodedata.normalize("NFKC", s or "").lower()
    s = s.replace("“", '"').replace("”", '"').replace("’", "'").replace("‘", "'")
    return " ".join(s.split())


def site_corpus(site: dict, products: list[dict] | None, st: dict) -> tuple[str, dict[str, str]]:
    """Text sent to Claude (truncated) and {url: full visible text} used to verify quotes."""
    texts: dict[str, str] = {}
    for u, html in site["pages"].items():
        page = parse_html(html)
        texts[u] = " ".join([_meta(page, "description"), *page.text]).strip()
    for p in (products or [])[:30]:
        if p.get("url") and p.get("description_text"):
            texts[p["url"]] = f"{p['title']}. {p['description_text']}"
    budget = int(st["max_text_chars"])
    chunks = []
    per = max(1500, budget // max(1, len(texts)))
    for u, t in texts.items():
        chunk = f"=== {u} ===\n{t[:per]}"
        if sum(len(c) for c in chunks) + len(chunk) > budget:
            break
        chunks.append(chunk)
    return "\n\n".join(chunks), texts


def _clean_value(value: Any, kind: str) -> Any:
    if kind == "list":
        items = value if isinstance(value, list) else ([value] if isinstance(value, str) and value.strip() else [])
        return [" ".join(str(x).split()) for x in items if str(x).strip() and not PRICE_RE.search(str(x))]
    text = " ".join(str(value or "").split()) if not isinstance(value, (list, dict)) else ""
    return "" if PRICE_RE.search(text) else text


def analyze_voice(site: dict, facts: dict, products: list[dict] | None, client, cache_dir: Path,
                  st: dict, log: Callable[[str], None] = print) -> tuple[dict, dict]:
    """Claude step -> ({dotted: value}, {dotted: {quote, url}}). Cached by hash of the text sent."""
    text, texts = site_corpus(site, products, st)
    model = st["model"]
    prompt = INSTRUCTION.format(facts=json.dumps(facts, ensure_ascii=False), text=text, empty='"" or []')
    key = hashlib.sha256(f"{model}\n{prompt}".encode()).hexdigest()[:16]
    cache = cache_dir / f"claude-{key}.json"
    if cache.exists():
        data = json.loads(cache.read_text(encoding="utf-8"))
    else:
        msg = client.messages.create(model=model, max_tokens=3000, system=SYSTEM,
                                     messages=[{"role": "user", "content": prompt}])
        raw = "".join(getattr(b, "text", "") for b in msg.content)
        m = re.search(r"\{.*\}", raw, re.S)
        try:
            data = json.loads(m.group(0)) if m else {}
        except ValueError:
            data = {}
        cache_dir.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    norm = {u: _norm_text(t) for u, t in texts.items()}
    values, srcs, dropped = {}, {}, []
    for dotted, kind in CLAUDE_FIELDS.items():
        group, leaf = dotted.split(".")
        item = (data.get(group) or {}).get(leaf) if isinstance(data.get(group), dict) else None
        if not isinstance(item, dict):
            continue
        value = _clean_value(item.get("value"), kind)
        if dotted == "voice.formality" and value not in ("tu", "usted"):
            value = {"tú": "tu"}.get(value, "")
        if dotted == "voice.tone":
            value = value[:3]
        quote, url = " ".join(str(item.get("quote") or "").split()), str(item.get("url") or "")
        if not value:
            continue
        if not quote:
            dropped.append(dotted)
            continue
        if st.get("require_verbatim_quotes", True):
            q = _norm_text(quote)
            if q not in norm.get(url, ""):
                url = next((u for u, t in norm.items() if q in t), "")
                if not url:
                    dropped.append(dotted)
                    continue
        values[dotted] = value
        srcs[dotted] = _src(quote, url)
    if dropped:
        log(f"  ! Descarté {len(dropped)} campo(s) de Claude sin cita textual verificable: {', '.join(dropped)}")
    return values, srcs


# ----------------------------------------------------------------------------------------------------- logo


def download_logo(candidates: list[dict], dest_dir: Path, transport=None, st: dict | None = None) -> tuple[str, dict | None]:
    """SVG first (inline or file) among 'logo' elements, else the largest PNG/raster; icons, then og:image last.
    Returns (relative path 'brand/logo.<ext>' or '', chosen candidate)."""
    st = st or settings()
    transport = transport or TRANSPORT
    dest_dir.mkdir(parents=True, exist_ok=True)
    limit = int(st["max_logo_downloads"])
    tiers = [[c for c in candidates if c["priority"] == 0],
             [c for c in candidates if c["priority"] in (2, 3)],
             [c for c in candidates if c["priority"] == 4]]
    with _client(transport, st) as client:
        for tier in tiers:
            svgs = [c for c in tier if c["svg"] or (c["url"] and urlparse(c["url"]).path.lower().endswith(".svg"))]
            for c in svgs:
                body = c["svg"].encode() if c["svg"] else None
                if body is None:
                    r = _get(client, c["url"], int(st["max_page_bytes"]))
                    body = r.content if r is not None and b"<svg" in r.content[:2000].lower() else None
                if body:
                    if b"xmlns" not in body[:300]:
                        body = body.replace(b"<svg", b'<svg xmlns="http://www.w3.org/2000/svg"', 1)
                    (dest_dir / "logo.svg").write_bytes(body)
                    return "brand/logo.svg", c
            best: tuple[int, int, bytes, str, dict] | None = None
            for c in [c for c in tier if c not in svgs][:limit]:
                r = _get(client, c["url"], int(st["max_page_bytes"]))
                if r is None:
                    continue
                size = _image_size(r.content)
                if not size:
                    continue
                fmt, area = size
                score = (1 if fmt == "png" else 0, area)
                if best is None or score > best[:2]:
                    best = (score[0], score[1], r.content, fmt, c)
            if best:
                ext = {"jpeg": "jpg"}.get(best[3], best[3])
                (dest_dir / f"logo.{ext}").write_bytes(best[2])
                return f"brand/logo.{ext}", best[4]
    return "", None


def _image_size(data: bytes) -> tuple[str, int] | None:
    try:
        from io import BytesIO

        from PIL import Image

        with Image.open(BytesIO(data)) as im:
            return (im.format or "png").lower(), im.width * im.height
    except Exception:
        return None


# ---------------------------------------------------------------------------------------------------- build


def slugify(text: str) -> str:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", text).strip("-") or "marca"


def empty_profile() -> dict:
    return {
        "name": "", "description": "", "website": "", "logo": "",
        "colors": {k: "" for k in ("primary", "on_primary", "accent", "on_accent", "text", "muted")},
        "font": "", "fonts": {}, "web_fonts": [], "palette": [],
        "voice": {"tone": [], "words_use": [], "words_avoid": [], "formality": "", "examples": []},
        "audience": {"who": "", "pains": [], "motives": [], "objections": []},
        "offer": {"value_props": [], "guarantees": [], "shipping": ""},
        "contact": {"whatsapp": "", "phone": "", "email": "", "address": "", "hours": "", "website": "", "socials": {}},
        "guidelines": "",
        "shopify": {"detected": False, "products": 0, "currency": ""},
        "sources": {}, "confirmed": {f: False for f in FIELDS}, "extracted_at": "",
    }


def get_field(data: dict, dotted: str) -> Any:
    cur: Any = data
    for part in dotted.split("."):
        if not isinstance(cur, dict):
            return None
        cur = cur.get(part)
    return cur


def set_field(data: dict, dotted: str, value: Any) -> None:
    parts = dotted.split(".")
    cur = data
    for part in parts[:-1]:
        cur = cur.setdefault(part, {})
    cur[parts[-1]] = value


def empty_fields(profile: dict) -> list[str]:
    return [f for f in FIELDS if get_field(profile, f) in ("", [], {}, None)]


def build_brand(url: str, name: str | None = None, transport: httpx.BaseTransport | None = None, client=None,
                log: Callable[[str], None] = print, dest: Path | None = None) -> Path:
    """URL -> marcas/<slug>/ (brand.yaml, brand/logo.*, fuente/productos.json, fuente/paginas/). Returns the folder.
    dest = write into that folder instead of marcas/<slug>/ (the motor service extracts per account)."""
    st = settings()
    transport = transport or TRANSPORT
    site = fetch_site(url, transport, st)
    log(f"  Leí {len(site['pages'])} página(s) de {site['root']}"
        + (f" y {len(site['sitemap'])} URL(s) del sitemap" if site["sitemap"] else ""))

    profile = empty_profile()
    srcs: dict[str, dict] = {}
    ident, s = extract_identity(site)
    profile.update(ident)
    srcs.update(s)

    slug = slugify(name) if name else slugify(urlparse(site["root"]).netloc.removeprefix("www.").split(".")[0])
    bdir = Path(dest) if dest is not None else cfg.BRANDS_DIR / slug
    fuente = bdir / "fuente"
    (fuente / "paginas").mkdir(parents=True, exist_ok=True)
    index = {}
    for i, (u, html) in enumerate(site["pages"].items(), 1):
        fname = f"{i:02d}-{slugify(urlparse(u).path or 'home')[:50] or 'home'}.html"
        (fuente / "paginas" / fname).write_text(html, encoding="utf-8")
        index[fname] = u
    (fuente / "paginas" / "index.json").write_text(json.dumps({"pages": index, "sitemap": site["sitemap"]},
                                                              ensure_ascii=False, indent=2), encoding="utf-8")

    colors, s, palette = extract_colors(site)
    profile["colors"], profile["palette"] = colors, palette
    srcs.update(s)
    fonts, s = extract_fonts(site)
    profile["web_fonts"] = fonts
    srcs.update(s)
    contact, s = extract_contact(site)
    profile["contact"] = contact
    srcs.update(s)

    products: list[dict] | None = None
    currency = detect_currency(site)
    # Always probe /products.json (one request): answering is itself the Shopify signal, even on custom themes
    # that hide cdn.shopify.com. detect_shopify() only labels the HTML signal in the log.
    products = fetch_shopify_products(site["root"], transport, st, currency)
    if products is None and detect_shopify(site):
        log("  ! Parece Shopify pero /products.json no respondió: sin catálogo")
    if products is not None:
        profile["shopify"] = {"detected": True, "products": len(products), "currency": currency}
        log(f"  Tienda Shopify: {len(products)} producto(s)")
    (fuente / "productos.json").write_text(json.dumps(products or [], ensure_ascii=False, indent=2), encoding="utf-8")

    rel, chosen = download_logo(logo_candidates(site), bdir / "brand", transport, st)
    if rel:
        profile["logo"] = rel
        srcs["logo"] = _src(chosen["quote"], chosen["url"] or chosen["page"])

    if client is None and os.getenv("ANTHROPIC_API_KEY"):
        try:
            import anthropic
        except ImportError:  # the `director` extra is optional: keep the deterministic profile
            log("  ! Falta el paquete anthropic (pip install '.[director]'): no analicé voz, audiencia ni oferta.")
        else:
            client = anthropic.Anthropic()
    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            log("  ! Sin ANTHROPIC_API_KEY: no analicé voz, audiencia ni oferta (quedan vacías). "
                "Define la llave en .env y vuelve a correr el comando.")
    else:
        facts = {"name": profile["name"], "description": profile["description"],
                 "products": [p["title"] for p in (products or [])[:40]]}
        try:
            values, s = analyze_voice(site, facts, products, client, fuente, st, log)
        except Exception as exc:  # Claude failing never loses the deterministic profile
            log(f"  ! Claude falló ({exc}); voz/audiencia/oferta quedan vacías")
            values, s = {}, {}
        for dotted, value in values.items():
            set_field(profile, dotted, value)
        srcs.update(s)

    profile["sources"] = {k: v for k, v in srcs.items() if get_field(profile, k) not in ("", [], {}, None)}
    profile["extracted_at"] = date.today().isoformat()

    out = bdir / "brand.yaml"
    if out.exists():  # re-extracting keeps what Diego already confirmed
        try:
            old = cfg.load_yaml(out)
        except Exception:
            old = {}
        for f, ok in (old.get("confirmed") or {}).items():
            if ok and f in profile["confirmed"]:
                set_field(profile, f, get_field(old, f))
                profile["confirmed"][f] = True
                if f in (old.get("sources") or {}):
                    profile["sources"][f] = old["sources"][f]
    out.write_text(yaml.safe_dump(profile, allow_unicode=True, sort_keys=False, width=110), encoding="utf-8")
    return bdir


# ------------------------------------------------------------------------------------------- for other code


def load_brand(slug_or_path: str | Path) -> dict:
    p = Path(slug_or_path)
    path = p / "brand.yaml" if p.is_dir() else (p if p.suffix in (".yaml", ".yml") else cfg.BRANDS_DIR / str(slug_or_path) / "brand.yaml")
    if not path.exists():
        raise cfg.ConfigError(f"No existe la marca '{slug_or_path}' ({path})")
    return cfg.load_yaml(path)


def brand_for_project(slug_or_path: str | Path) -> dict:
    """brand.yaml -> a project `brand:` block: absolute logo path, empty colors/fields dropped (defaults then apply)."""
    data = load_brand(slug_or_path)
    p = Path(slug_or_path)
    bdir = p if p.is_dir() else (p.parent if p.suffix in (".yaml", ".yml") else cfg.BRANDS_DIR / str(slug_or_path))
    out = {k: v for k, v in data.items() if k not in ("sources", "confirmed", "palette") and v not in ("", [], {}, None)}
    out["colors"] = {k: v for k, v in (data.get("colors") or {}).items() if v}
    if data.get("logo"):
        out["logo"] = str((bdir / data["logo"]).resolve())
    return out


def load_products(slug_or_path: str | Path) -> list[dict]:
    p = Path(slug_or_path)
    bdir = p if p.is_dir() else cfg.BRANDS_DIR / str(slug_or_path)
    f = bdir / "fuente" / "productos.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.exists() else []


def summary(bdir: Path) -> list[str]:
    data = load_brand(bdir)
    colors = ", ".join(f"{k} {v}" for k, v in (data.get("colors") or {}).items() if v) or "(ninguno)"
    empty = empty_fields(data)
    lines = [
        f"Marca: {data.get('name') or '(sin nombre)'}  —  {data.get('website', '')}",
        f"  Colores: {colors}",
        f"  Logo: {'sí (' + data['logo'] + ')' if data.get('logo') else 'no encontrado'}",
        f"  Fuentes web: {', '.join(data.get('web_fonts') or []) or '(ninguna)'}",
        f"  Productos: {(data.get('shopify') or {}).get('products', 0)}"
        + (" (Shopify)" if (data.get("shopify") or {}).get("detected") else ""),
        f"  WhatsApp: {(data.get('contact') or {}).get('whatsapp') or '(no encontrado)'}",
        f"  Campos vacíos ({len(empty)}): {', '.join(empty) or 'ninguno'}",
        f"  Revisa y confirma cada campo en: {bdir / 'brand.yaml'}",
    ]
    return lines
