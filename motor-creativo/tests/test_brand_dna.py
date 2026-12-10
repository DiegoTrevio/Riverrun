"""Brand DNA desde un link: sitio falso (httpx.MockTransport) + Claude falso. Nunca toca la red."""

from __future__ import annotations

import json
from io import BytesIO

import httpx
import pytest
import yaml

from tests.test_vidios import FakeClaude
from vidios import brand_dna
from vidios import config as cfg

ROOT = "https://www.tiendademo.mx"

HOME = """<!doctype html><html><head>
<title>Tienda Demo | Tenis hechos en México</title>
<meta property="og:site_name" content="Tienda Demo">
<meta name="description" content="Tenis artesanales hechos a mano en León, Guanajuato.">
<meta name="theme-color" content="#0A3D91">
<meta property="og:image" content="/cdn/share.jpg">
<link rel="icon" href="/favicon.png">
<link rel="apple-touch-icon" href="/apple-touch.png">
<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700&amp;family=Inter:wght@400;600" rel="stylesheet">
<script src="https://cdn.shopify.com/s/files/theme.js"></script>
<script>Shopify.theme = {"name": "Dawn"}; Shopify.currency = {"active":"MXN","rate":"1.0"};</script>
<style>
 body { background: #FFFFFF; color: #111111; font-family: 'Inter', sans-serif; }
 h1, h2 { font-family: "Playfair Display", serif; color: #111111; }
 .btn { background: #0A3D91; color: #fff; } .btn:hover { background: #0A3D91; }
 .sale { color: #FF5A1F; } .muted { color: #6B7280; } .muted2 { color: #6B7280; }
 .border { border-color: #EEEEEE; }
</style>
<script type="application/ld+json">
{"@context": "https://schema.org", "@type": "Store", "name": "Tienda Demo",
 "address": {"@type": "PostalAddress", "streetAddress": "Av. Madero 123", "addressLocality": "León",
             "addressRegion": "Guanajuato", "postalCode": "37000", "addressCountry": "MX"},
 "telephone": "+52 477 123 4567", "openingHours": "Mo-Sa 10:00-19:00",
 "sameAs": ["https://www.tiktok.com/@tiendademo"]}
</script>
</head><body>
<header><a class="site-logo" href="/"><svg class="logo" viewBox="0 0 10 10"><rect width="10" height="10" fill="#0A3D91"/></svg></a>
<img class="header__logo" src="/logo.png" alt="Tienda Demo logo"></header>
<h1>Hechos a mano para durar toda la vida</h1>
<p>Cada par lo cose a mano un artesano de León. Si tus tenis se despegan en el primer año, te los cambiamos sin costo.</p>
<p>Envío gratis a todo México en compras mayores a $999 MXN.</p>
<p>¿Te preocupa la talla? Te cambiamos la talla sin preguntas.</p>
<a href="/pages/nosotros">Nosotros</a> <a href="/pages/contacto">Contacto</a>
<a href="https://wa.me/524771234567?text=Hola">WhatsApp</a>
<a href="mailto:hola@tiendademo.mx">Correo</a>
<a href="https://instagram.com/tiendademo">IG</a>
<a href="https://www.facebook.com/sharer/sharer.php?u=x">Compartir</a>
</body></html>"""

ABOUT = """<html><head><title>Nosotros</title></head><body>
<h1>Nuestra historia</h1><p>Somos una familia de zapateros desde 1985. Tú eliges el diseño, nosotros lo hacemos.</p>
</body></html>"""

CONTACT = """<html><body><p>Escríbenos</p><a href="tel:+524771234567">Llámanos</a></body></html>"""

SITEMAP = f"""<?xml version="1.0"?><sitemapindex><sitemap><loc>{ROOT}/sitemap_pages_1.xml</loc></sitemap>
<sitemap><loc>{ROOT}/sitemap_products_1.xml</loc></sitemap></sitemapindex>"""
SITEMAP_PAGES = f"""<urlset><url><loc>{ROOT}/pages/nosotros</loc></url><url><loc>{ROOT}/pages/envios</loc></url></urlset>"""
ENVIOS = """<html><body><p>Enviamos en 3 a 5 días hábiles por paquetería.</p></body></html>"""


def _product(i, prices, compare=None, tags="tenis, piel"):
    return {
        "id": 1000 + i, "title": f"Tenis Modelo {i}", "handle": f"tenis-modelo-{i}", "vendor": "Tienda Demo",
        "product_type": "Tenis", "tags": tags, "body_html": f"<p>Piel <strong>genuina</strong> modelo {i}.</p>",
        "variants": [{"id": i * 10 + n, "price": p, "compare_at_price": (compare if n == 0 else None)}
                     for n, p in enumerate(prices)],
        "images": [{"src": f"https://cdn.shopify.com/p{i}.jpg"}],
    }


PRODUCT_PAGES = {
    1: [_product(1, ["1499.00", "1299.00"], compare=None), _product(2, ["899.00"], compare="1199.00")],
    2: [_product(3, [], tags=["edición", "limitada"])],
    3: [],
}


def _png(w, h):
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (w, h), (10, 61, 145)).save(buf, "PNG")
    return buf.getvalue()


class FakeSite:
    def __init__(self, shopify=True, inline_svg=True):
        self.shopify = shopify
        self.inline_svg = inline_svg
        self.requests: list[str] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.requests.append(url)
        assert "VidiosBrandDNA" in request.headers["user-agent"]
        path = request.url.path
        home = HOME if self.inline_svg else (HOME.replace('<svg class="logo"', '<svg class="icon"')
                                             .replace('class="site-logo"', 'class="home-link"'))
        html = {"/": home,
                "/pages/nosotros": ABOUT, "/pages/contacto": CONTACT, "/pages/envios": ENVIOS}
        if path in html:
            return httpx.Response(200, text=html[path], headers={"content-type": "text/html; charset=utf-8"})
        if path == "/sitemap.xml":
            return httpx.Response(200, text=SITEMAP, headers={"content-type": "application/xml"})
        if path == "/sitemap_pages_1.xml":
            return httpx.Response(200, text=SITEMAP_PAGES, headers={"content-type": "application/xml"})
        if path == "/products.json" and self.shopify:
            assert request.url.params["limit"] == "250"
            return httpx.Response(200, json={"products": PRODUCT_PAGES.get(int(request.url.params["page"]), [])})
        if path == "/logo.png":
            return httpx.Response(200, content=_png(400, 120), headers={"content-type": "image/png"})
        if path == "/apple-touch.png":
            return httpx.Response(200, content=_png(180, 180), headers={"content-type": "image/png"})
        if path == "/favicon.png":
            return httpx.Response(200, content=_png(32, 32), headers={"content-type": "image/png"})
        return httpx.Response(404, text="no")

    @property
    def transport(self):
        return httpx.MockTransport(self.handler)


def _q(field, value, quote, url=ROOT + "/"):
    return {field: {"value": value, "quote": quote, "url": url}}


CLAUDE_REPLY = {
    "voice": {
        **_q("tone", ["artesanal", "cercano", "orgulloso", "extra"], "Cada par lo cose a mano un artesano de León."),
        **_q("words_use", ["hecho a mano", "artesano"], "Hechos a mano para durar toda la vida"),
        **_q("words_avoid", ["barato"], "INVENTED QUOTE that is nowhere on the site"),       # dropped: not verbatim
        **_q("formality", "tú", "Tú eliges el diseño, nosotros lo hacemos.", ROOT + "/"),     # url fixed to /nosotros
        **_q("examples", [], ""),
    },
    "audience": {
        **_q("who", "", ""),
        **_q("pains", ["miedo a que la talla no quede"], "¿Te preocupa la talla?"),
        **_q("motives", ["calzado que dura"], "Hechos a mano para durar toda la vida"),
        **_q("objections", ["talla incorrecta"], "Te cambiamos la talla sin preguntas."),
    },
    "offer": {
        **_q("value_props", ["Hecho a mano en León", "Desde $899 MXN"], "Cada par lo cose a mano un artesano de León."),
        **_q("guarantees", ["Cambio sin costo si se despegan en el primer año"],
             "Si tus tenis se despegan en el primer año, te los cambiamos sin costo."),
        **_q("shipping", "Envío gratis en compras mayores a $999 MXN",
             "Envío gratis a todo México en compras mayores a $999 MXN."),                    # dropped: price
    },
}


@pytest.fixture
def brands(tmp_path, monkeypatch):
    monkeypatch.setattr(cfg, "BRANDS_DIR", tmp_path / "marcas")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    return tmp_path / "marcas"


def _build(site, client=None, name=None, logs=None):
    return brand_dna.build_brand(ROOT, name=name, transport=site.transport, client=client,
                                 log=(logs.append if logs is not None else lambda m: None))


def test_brand_yaml_contract_with_claude(brands):
    site, claude = FakeSite(), FakeClaude([CLAUDE_REPLY])
    bdir = _build(site, client=claude, name="Tienda Demo")
    assert bdir == brands / "tienda-demo"
    data = yaml.safe_load((bdir / "brand.yaml").read_text(encoding="utf-8"))

    for key in ("name", "logo", "colors", "font", "fonts", "website", "voice", "audience", "offer", "contact",
                "sources", "confirmed", "extracted_at"):
        assert key in data, key
    assert set(data["colors"]) >= {"primary", "on_primary", "accent", "on_accent", "text", "muted"}
    assert set(data["contact"]) == {"whatsapp", "phone", "email", "address", "hours", "website", "socials"}
    assert data["name"] == "Tienda Demo" and data["website"] == ROOT
    assert data["description"].startswith("Tenis artesanales")

    # colors: theme-color = primary, most saturated other color = accent, light background -> dark text
    c = data["colors"]
    assert c["primary"] == "#0A3D91" and c["on_primary"] == "#FFFFFF"
    assert c["accent"] == "#FF5A1F" and c["on_accent"] in ("#FFFFFF", "#0B0B0C")
    assert c["text"] == "#111111" and c["muted"] == "#6B7280"
    assert data["web_fonts"] == ["Playfair Display", "Inter"]   # Google Fonts first; generic families skipped
    assert data["font"] == "" and data["fonts"] == {}    # only real .ttf paths go there (design.named_font)

    ct = data["contact"]
    assert ct["whatsapp"] == "+524771234567"
    assert ct["email"] == "hola@tiendademo.mx"
    assert ct["phone"] in ("+52 477 123 4567", "+524771234567")
    assert ct["address"] == "Av. Madero 123, León, Guanajuato, 37000, MX"
    assert ct["hours"] == "Mo-Sa 10:00-19:00"
    assert ct["socials"] == {"instagram": "https://instagram.com/tiendademo", "tiktok": "https://www.tiktok.com/@tiendademo"}

    # Claude fields: verbatim-quoted ones kept, invented quote and prices dropped, url corrected
    assert data["voice"]["tone"] == ["artesanal", "cercano", "orgulloso"]
    assert data["voice"]["formality"] == "tu"
    assert data["sources"]["voice.formality"]["url"] == ROOT + "/pages/nosotros"
    assert data["voice"]["words_avoid"] == [] and "voice.words_avoid" not in data["sources"]
    assert data["offer"]["value_props"] == ["Hecho a mano en León"]
    assert data["offer"]["shipping"] == ""
    assert data["audience"]["who"] == ""
    for f in ("voice.tone", "voice.words_use", "audience.pains", "audience.motives", "audience.objections",
              "offer.value_props", "offer.guarantees"):
        assert data["sources"][f]["quote"] and data["sources"][f]["url"].startswith(ROOT), f

    # every non-empty field has a source; every field starts unconfirmed
    for f in brand_dna.FIELDS:
        if brand_dna.get_field(data, f) not in ("", [], {}, None):
            assert f in data["sources"], f
    assert set(data["confirmed"]) == set(brand_dna.FIELDS) and not any(data["confirmed"].values())

    # no price anywhere in the Claude-derived blocks
    blob = json.dumps([data["voice"], data["audience"], data["offer"]], ensure_ascii=False)
    assert "$" not in blob and "MXN" not in blob

    # prompt was in English, asked for verbatim quotes and no prices; product prices were not sent
    prompt = claude.seen[0]["messages"][0]["content"]
    assert "VERBATIM" in prompt and "Never include prices" in prompt
    assert "1299.00" not in prompt and "899.00" not in prompt

    # raw pages saved (home + nosotros + contacto + envios from the sitemap)
    index = json.loads((bdir / "fuente" / "paginas" / "index.json").read_text(encoding="utf-8"))
    assert set(index["pages"].values()) >= {ROOT + "/", ROOT + "/pages/nosotros", ROOT + "/pages/contacto",
                                            ROOT + "/pages/envios"}

    # cached: a second run does not call Claude again
    _build(site, client=claude, name="Tienda Demo")
    assert claude.calls == 1


def test_shopify_products_paginated_and_normalized(brands):
    site = FakeSite()
    bdir = _build(site, name="demo")
    products = json.loads((bdir / "fuente" / "productos.json").read_text(encoding="utf-8"))
    assert [p["handle"] for p in products] == ["tenis-modelo-1", "tenis-modelo-2", "tenis-modelo-3"]
    pages = sorted(int(httpx.URL(u).params["page"]) for u in site.requests if "/products.json" in u)
    assert pages == [1, 2, 3]                                   # stops on the empty page

    p1, p2, p3 = products
    assert set(p1) == {"id", "handle", "title", "vendor", "product_type", "price", "compare_at_price", "currency",
                       "description_text", "images", "url", "tags"}
    assert p1["price"] == "1299.00" and p1["compare_at_price"] == ""   # lowest variant, exactly as given
    assert p2["price"] == "899.00" and p2["compare_at_price"] == "1199.00"
    assert p3["price"] == "" and p3["tags"] == ["edición", "limitada"]  # no variants -> no price, never invented
    assert p1["currency"] == "MXN" and p1["tags"] == ["tenis", "piel"]
    assert p1["description_text"] == "Piel genuina modelo 1."
    assert p1["url"] == ROOT + "/products/tenis-modelo-1" and p1["images"] == ["https://cdn.shopify.com/p1.jpg"]

    data = brand_dna.load_brand(bdir)
    assert data["shopify"] == {"detected": True, "products": 3, "currency": "MXN"}
    assert brand_dna.load_products(bdir) == products


def test_max_products_setting(brands, monkeypatch):
    st = brand_dna.settings()
    st["max_products"] = 2
    got = brand_dna.fetch_shopify_products(ROOT, FakeSite().transport, st)
    assert len(got) == 2


def test_not_shopify(brands):
    site = FakeSite(shopify=False)
    bdir = _build(site, name="demo")
    assert brand_dna.load_brand(bdir)["shopify"]["detected"] is False
    assert json.loads((bdir / "fuente" / "productos.json").read_text()) == []


def test_logo_prefers_svg_then_largest_png(brands):
    bdir = _build(FakeSite(), name="svg")
    data = brand_dna.load_brand(bdir)
    assert data["logo"] == "brand/logo.svg"
    svg = (bdir / "brand" / "logo.svg").read_text()
    assert svg.startswith("<svg") and "xmlns" in svg
    assert data["sources"]["logo"]["quote"]

    bdir = _build(FakeSite(inline_svg=False), name="png")
    data = brand_dna.load_brand(bdir)
    assert data["logo"] == "brand/logo.png"
    from PIL import Image

    assert Image.open(bdir / "brand" / "logo.png").size == (400, 120)    # the <img class=logo>, not the favicon
    assert data["sources"]["logo"]["url"] == ROOT + "/logo.png"


def test_without_anthropic_key_only_deterministic(brands):
    logs: list[str] = []
    bdir = _build(FakeSite(), name="sinllave", logs=logs)
    data = brand_dna.load_brand(bdir)
    assert any("Sin ANTHROPIC_API_KEY" in m for m in logs)
    assert data["voice"]["tone"] == [] and data["audience"]["pains"] == [] and data["offer"]["value_props"] == []
    assert not any(k.startswith(("voice.", "audience.", "offer.")) for k in data["sources"])
    assert data["colors"]["primary"] == "#0A3D91" and data["contact"]["whatsapp"]
    assert "voice.tone" in brand_dna.empty_fields(data)


def test_reextract_keeps_confirmed_fields(brands):
    bdir = _build(FakeSite(), name="demo")
    path = bdir / "brand.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    data["name"] = "Tienda Demo Oficial"
    data["confirmed"]["name"] = True
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    _build(FakeSite(), name="demo")
    again = brand_dna.load_brand(bdir)
    assert again["name"] == "Tienda Demo Oficial" and again["confirmed"]["name"] is True


def test_brand_for_project_is_compatible(brands):
    bdir = _build(FakeSite(), name="demo")
    block = brand_dna.brand_for_project("demo")
    assert block["name"] == "Tienda Demo"
    assert block["logo"].endswith("brand/logo.svg") and (bdir / "brand" / "logo.svg").exists()
    assert all(block["colors"].values())
    assert "sources" not in block and "confirmed" not in block


def test_site_down_raises_spanish_error(brands):
    dead = httpx.MockTransport(lambda r: httpx.Response(503))
    with pytest.raises(RuntimeError, match="No pude abrir"):
        brand_dna.build_brand(ROOT, transport=dead, log=lambda m: None)


def test_cli_marca(brands, monkeypatch, capsys):
    from vidios import cli

    monkeypatch.setattr(brand_dna, "TRANSPORT", FakeSite().transport)
    assert cli.main(["marca", "tiendademo.mx", "--nombre", "demo"]) == 0
    out = capsys.readouterr().out
    assert "Tienda Demo" in out and "#0A3D91" in out and "Logo: sí" in out and "Productos: 3" in out
    assert "Campos vacíos" in out and str(brands / "demo" / "brand.yaml") in out
    assert (brands / "demo" / "brand.yaml").exists()


def test_key_without_anthropic_package_keeps_profile(brands, monkeypatch):
    import builtins

    real_import = builtins.__import__

    def no_anthropic(name, *args, **kwargs):
        if name == "anthropic":
            raise ImportError("No module named 'anthropic'")
        return real_import(name, *args, **kwargs)

    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-prueba")
    monkeypatch.setattr(builtins, "__import__", no_anthropic)
    logs: list[str] = []
    bdir = _build(FakeSite(), name="sinpaquete", logs=logs)
    data = brand_dna.load_brand(bdir)
    assert any("Falta el paquete anthropic" in m for m in logs)
    assert data["voice"]["tone"] == [] and data["colors"]["primary"] == "#0A3D91"
