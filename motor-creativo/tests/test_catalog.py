"""Catálogo por marca: herencia de marca (solo confirmados), importar productos de la tienda, vincular y listar.
Todo sin red: las fotos llegan por httpx.MockTransport; nunca se llama a Higgsfield ni a Claude reales."""

from __future__ import annotations

import json
from io import BytesIO

import httpx
import pytest
import yaml

from tests.test_vidios import _png
from vidios import brand_dna, catalog
from vidios import config as cfg

CDN = "https://cdn.shopify.com/s/files"


def _img_bytes(tmp_path, name, size=(900, 900), color=(200, 0, 0), fmt="JPEG"):
    from PIL import Image

    p = tmp_path / f"_{name}.png"
    _png(p, color=color, size=size)
    buf = BytesIO()
    Image.open(p).convert("RGB").save(buf, fmt)
    return buf.getvalue()


class FakeCDN:
    def __init__(self, files: dict[str, bytes]):
        self.files = files
        self.requests: list[str] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(str(request.url))
        data = self.files.get(request.url.path)
        if data is None:
            return httpx.Response(404, text="no")
        return httpx.Response(200, content=data, headers={"content-type": "image/jpeg"})

    @property
    def transport(self):
        return httpx.MockTransport(self.handler)


def _product(handle, title, price, compare="", images=(), product_type="Tenis", tags=("piel",)):
    return {"id": abs(hash(handle)) % 10**8, "handle": handle, "title": title, "vendor": "Demo",
            "product_type": product_type, "price": price, "compare_at_price": compare, "currency": "MXN",
            "description_text": f"{title} hecho a mano.", "images": list(images),
            "url": f"https://demo.mx/products/{handle}", "tags": list(tags)}


@pytest.fixture
def env(tmp_path, monkeypatch):
    from vidios import cli

    monkeypatch.setattr(cfg, "BRANDS_DIR", tmp_path / "marcas")
    monkeypatch.setattr(cfg, "PROJECTS_DIR", tmp_path / "projects")
    monkeypatch.setattr(cli, "PROJECTS_DIR", tmp_path / "projects")
    monkeypatch.setattr(brand_dna, "TRANSPORT", None)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("VIDIOS_CUTOUT_METHOD", "colorkey")
    (tmp_path / "projects").mkdir()
    big = _img_bytes(tmp_path, "big", color=(200, 0, 0))
    files = {
        "/s/files/a.jpg": big,
        "/s/files/b.jpg": _img_bytes(tmp_path, "b", color=(0, 120, 0)),
        "/s/files/c.jpg": _img_bytes(tmp_path, "c", color=(0, 0, 160)),
        "/s/files/dup.jpg": big,                                    # same bytes, other URL
        "/s/files/small.jpg": _img_bytes(tmp_path, "small", size=(200, 200)),
        "/s/files/new.jpg": _img_bytes(tmp_path, "new", color=(90, 90, 0)),
    }
    return tmp_path, FakeCDN(files)


def make_brand(root, slug="demo", confirmed=None, products=None):
    bdir = root / "marcas" / slug
    (bdir / "brand").mkdir(parents=True, exist_ok=True)
    (bdir / "fuente").mkdir(exist_ok=True)
    from PIL import Image

    Image.new("RGBA", (300, 100), (10, 61, 145, 255)).save(bdir / "brand" / "logo.png")
    prof = brand_dna.empty_profile()
    prof.update({"name": "Tienda Demo", "description": "Tenis artesanales", "website": "https://demo.mx",
                 "logo": "brand/logo.png"})
    prof["colors"].update({"primary": "#0A3D91", "on_primary": "#FFFFFF", "accent": "#FF5A1F",
                           "on_accent": "#0B0B0C", "text": "#111111", "muted": "#6B7280"})
    prof["voice"]["tone"] = ["artesanal", "cercano"]
    prof["contact"].update({"whatsapp": "+524771234567", "email": "hola@demo.mx"})
    prof["offer"]["guarantees"] = ["Cambio sin costo el primer año"]
    for f, ok in (confirmed or {}).items():
        prof["confirmed"][f] = ok
    (bdir / "brand.yaml").write_text(yaml.safe_dump(prof, allow_unicode=True, sort_keys=False), encoding="utf-8")
    prods = products if products is not None else [
        _product("tenis-leon", "Tenis León", "1299.00", "1599.00", [f"{CDN}/a.jpg?v=1", f"{CDN}/dup.jpg",
                                                                   f"{CDN}/small.jpg", f"{CDN}/b.jpg?v=2",
                                                                   f"{CDN}/a.jpg?v=9"]),
        _product("bolsa-cuero", "Bolsa de cuero", "", "", [f"{CDN}/c.jpg"], product_type="Bolsas", tags=()),
    ]
    (bdir / "fuente" / "productos.json").write_text(json.dumps(prods, ensure_ascii=False), encoding="utf-8")
    return bdir


def confirm(bdir, *fields):
    data = yaml.safe_load((bdir / "brand.yaml").read_text(encoding="utf-8"))
    for f in fields:
        data["confirmed"][f] = True
    (bdir / "brand.yaml").write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")


def plain_project(root, name="viejo", marca=None, brand=None, settings=None):
    pdir = root / "projects" / name
    (pdir / "refs").mkdir(parents=True)
    _png(pdir / "refs" / "frente.png")
    data = cfg.project_template(name, "perfume", "noche-azul", "producto-5-tomas", "seedance-2.5-ref")
    if marca:
        data["marca"] = marca
    if brand is not None:
        data["brand"] = brand
    if settings:
        data["settings"] = settings
    (pdir / "project.yaml").write_text("# mi comentario\n" + yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    return pdir


# ----------------------------------------------------------------------------- inheritance
def test_brand_inherits_only_confirmed_fields(env):
    root, _ = env
    bdir = make_brand(root, confirmed={"name": True, "colors.primary": True, "voice.tone": True})
    plain_project(root, "p1", marca="demo", brand={})
    b = cfg.load_project("p1").data["brand"]
    assert b["name"] == "Tienda Demo" and b["colors"] == {"primary": "#0A3D91"}
    assert b["voice"] == {"tone": ["artesanal", "cercano"]}
    assert "logo" not in b and "contact" not in b and "offer" not in b
    # confirming later changes the result, no project edit needed; a parent key confirms every child
    confirm(bdir, "logo", "contact", "colors")
    b = cfg.load_project("p1").data["brand"]
    assert b["logo"] == str((bdir / "brand" / "logo.png").resolve())
    assert b["colors"]["accent"] == "#FF5A1F" and b["contact"]["whatsapp"] == "+524771234567"
    assert "sources" not in b and "confirmed" not in b and "shopify" not in b


def test_project_brand_wins_key_by_key(env):
    root, _ = env
    make_brand(root, confirmed={f: True for f in brand_dna.FIELDS})
    plain_project(root, "p2", marca="demo",
                  brand={"name": "", "colors": {"primary": "#FF0000"}, "contact": {"whatsapp": "+520000"}})
    b = cfg.load_project("p2").data["brand"]
    assert b["name"] == "Tienda Demo"                       # empty = not set: the brand applies
    assert b["colors"]["primary"] == "#FF0000" and b["colors"]["accent"] == "#FF5A1F"
    assert b["contact"] == {"whatsapp": "+520000", "email": "hola@demo.mx"}


def test_use_only_confirmed_false_inherits_everything(env):
    root, _ = env
    make_brand(root, confirmed={})
    plain_project(root, "p3", marca="demo", brand={}, settings={"brand_dna": {"use_only_confirmed": False}})
    b = cfg.load_project("p3").data["brand"]
    assert b["name"] == "Tienda Demo" and b["colors"]["muted"] == "#6B7280"
    assert b["offer"]["guarantees"] and b["voice"]["tone"] and b["logo"].endswith("logo.png")


def test_missing_brand_folder_is_clear_spanish_error(env):
    root, _ = env
    plain_project(root, "p4", marca="no-existe")
    with pytest.raises(cfg.ConfigError, match="marca: no-existe"):
        cfg.load_project("p4")


def test_project_without_marca_is_unchanged(env):
    root, _ = env
    make_brand(root, confirmed={f: True for f in brand_dna.FIELDS})
    pdir = plain_project(root, "solo")
    raw = yaml.safe_load((pdir / "project.yaml").read_text(encoding="utf-8"))
    p = cfg.load_project("solo")
    assert p.data == raw and p.data["brand"]["colors"]["primary"] == "#FFFFFF"


# ----------------------------------------------------------------------------- import
def test_import_creates_projects_with_refs_price_and_product(env):
    root, cdn = env
    make_brand(root)
    logs: list[str] = []
    names = catalog.import_products("demo", transport=cdn.transport, log=logs.append)
    assert names == ["demo-tenis-leon", "demo-bolsa-cuero"]
    data = cfg.load_yaml(root / "projects" / "demo-tenis-leon" / "project.yaml")
    assert data["marca"] == "demo" and data["subject"]["type"] == "calzado"      # type_map: product_type "Tenis"
    assert data["copy"]["price"] == "$1,299 MXN" and data["copy"]["price_before"] == "$1,599 MXN"
    assert data["product"] == {"title": "Tenis León", "description": "Tenis León hecho a mano.",
                               "url": "https://demo.mx/products/tenis-leon", "tags": ["piel"],
                               "product_type": "Tenis", "source": "shopify"}
    assert data["brand"] == {}
    refs = sorted(p.name for p in (root / "projects" / "demo-tenis-leon" / "refs").iterdir())
    # a.jpg (query ignored → deduped), dup.jpg (same bytes) and small.jpg skipped; order kept: a then b
    assert len(refs) == 2 and refs[0].startswith("01-") and refs[1].startswith("04-")
    assert any("foto chica" in line for line in logs)
    assert all("?" not in u or "v=1" in u or "v=2" in u for u in cdn.requests)
    bolsa = cfg.load_yaml(root / "projects" / "demo-bolsa-cuero" / "project.yaml")
    assert bolsa["copy"]["price"] == "" and bolsa["copy"]["price_before"] == ""   # never invented
    assert bolsa["subject"]["type"] == "producto"                                  # no match, no key
    assert (root / "projects" / "demo-bolsa-cuero" / "project.yaml").read_text(encoding="utf-8").startswith("# Proyecto")


def test_import_filters_max_photos_and_forced_type(env, monkeypatch):
    root, cdn = env
    make_brand(root)
    orig = catalog.settings

    def small_max():
        st, full = orig()
        return {**st, "max_photos_per_product": 1}, full

    monkeypatch.setattr(catalog, "settings", small_max)
    names = catalog.import_products("demo", handles=["tenis-leon"], subject_type="reloj", transport=cdn.transport,
                                    log=lambda s: None)
    assert names == ["demo-tenis-leon"]
    assert len(list((root / "projects" / "demo-tenis-leon" / "refs").iterdir())) == 1
    assert cfg.load_yaml(root / "projects" / "demo-tenis-leon" / "project.yaml")["subject"]["type"] == "reloj"
    assert catalog.import_products("demo", limit=1, transport=cdn.transport, log=lambda s: None) == ["demo-tenis-leon"]
    with pytest.raises(cfg.ConfigError, match="Tipo"):
        catalog.import_products("demo", subject_type="nave", transport=cdn.transport)


def test_reimport_is_idempotent_and_keeps_hand_edits(env):
    root, cdn = env
    bdir = make_brand(root)
    catalog.import_products("demo", transport=cdn.transport, log=lambda s: None)
    pdir = root / "projects" / "demo-tenis-leon"
    first = (pdir / "project.yaml").read_text(encoding="utf-8")
    catalog.import_products("demo", transport=cdn.transport, log=lambda s: None)
    assert (pdir / "project.yaml").read_text(encoding="utf-8") == first           # nothing changed: not rewritten

    # Diego edits the title and deletes one imported photo; the store changes price and adds a photo
    data = cfg.load_yaml(pdir / "project.yaml")
    data["product"]["title"] = "Tenis León Edición Especial"
    data["copy"]["cta"] = "Pídelos hoy"
    (pdir / "project.yaml").write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    deleted = sorted((pdir / "refs").iterdir())[1]
    deleted.unlink()
    prods = json.loads((bdir / "fuente" / "productos.json").read_text(encoding="utf-8"))
    prods[0]["price"] = "1099.00"
    prods[0]["title"] = "Tenis León 2"
    prods[0]["images"].append(f"{CDN}/new.jpg")
    (bdir / "fuente" / "productos.json").write_text(json.dumps(prods), encoding="utf-8")

    logs: list[str] = []
    catalog.import_products("demo", transport=cdn.transport, log=logs.append)
    data = cfg.load_yaml(pdir / "project.yaml")
    assert data["copy"]["price"] == "$1,099 MXN"                                   # untouched → updated
    assert data["product"]["title"] == "Tenis León Edición Especial"               # edited → kept
    assert data["copy"]["cta"] == "Pídelos hoy"
    refs = sorted(p.name for p in (pdir / "refs").iterdir())
    assert deleted.name not in refs and len(refs) == 2 and refs[-1].startswith("06-")
    assert any("conservo tus cambios en: product.title" in line for line in logs)


def test_project_name_is_slug_safe_and_bounded():
    assert catalog.project_name("demo", "Tenis Ñandú Café") == "demo-tenis-nandu-cafe"
    a = catalog.project_name("demo", "x" * 100 + "-a", 40)
    b = catalog.project_name("demo", "x" * 100 + "-b", 40)
    assert len(a) <= 40 and a != b and a.startswith("demo-xxx")


def test_format_price():
    assert catalog.format_price("899.00", "MXN") == "$899 MXN"
    assert catalog.format_price("1299.5", "MXN") == "$1,299.50 MXN"
    assert catalog.format_price("", "MXN") == ""
    assert catalog.format_price("20", "") == "$20"


def test_unknown_type_uses_claude_only_with_key(env, monkeypatch):
    root, cdn = env
    make_brand(root)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "x")
    import vidios.director as director

    calls = []

    def fake_classify(refs, choices, model):
        calls.append(len(refs))
        return {"type": "perfume", "description": "brown leather tote bag", "noun": "tote bag"}

    monkeypatch.setattr(director, "classify_subject", fake_classify)
    catalog.import_products("demo", transport=cdn.transport, log=lambda s: None)
    assert calls == [1]                                    # only the product type_map could not map
    bolsa = cfg.load_yaml(root / "projects" / "demo-bolsa-cuero" / "project.yaml")
    assert bolsa["subject"]["type"] == "perfume" and bolsa["subject"]["noun"] == "tote bag"


# ----------------------------------------------------------------------------- link & list
def test_link_existing_project(env):
    root, _ = env
    make_brand(root, confirmed={"name": True, "colors.primary": True, "logo": True})
    pdir = plain_project(root, "viejo")
    refs_before = sorted(p.name for p in (pdir / "refs").iterdir())
    assert catalog.link_projects("demo", ["viejo"], log=lambda s: None) == ["viejo"]
    text = (pdir / "project.yaml").read_text(encoding="utf-8")
    assert text.startswith("# mi comentario")
    data = cfg.load_yaml(pdir / "project.yaml")
    assert data["marca"] == "demo" and "colors" not in data["brand"]               # template defaults dropped
    assert sorted(p.name for p in (pdir / "refs").iterdir()) == refs_before
    b = cfg.load_project("viejo").data["brand"]
    assert b["colors"]["primary"] == "#0A3D91" and b["name"] == "Tienda Demo" and b["logo"].endswith("logo.png")
    assert catalog.link_projects("demo", ["viejo"], log=lambda s: None) == ["viejo"]   # twice: no change
    with pytest.raises(cfg.ConfigError):
        catalog.link_projects("otra", ["viejo"])


def test_list_products(env):
    root, cdn = env
    make_brand(root)
    catalog.import_products("demo", transport=cdn.transport, log=lambda s: None)
    plain_project(root, "ajeno")                                                   # other brand: not listed
    pdir = root / "projects" / "demo-tenis-leon"
    (pdir / "output" / "designs").mkdir(parents=True)
    _png(pdir / "output" / "designs" / "post-feed.png")
    items = {i["project"]: i for i in catalog.list_products("demo")}
    assert set(items) == {"demo-tenis-leon", "demo-bolsa-cuero"}
    it = items["demo-tenis-leon"]
    assert it["title"] == "Tenis León" and it["price"] == "$1,299 MXN" and it["refs"] == 2
    assert it["cutout"] is False and it["imported"] and it["outputs"]["designs"] == ["output/designs/post-feed.png"]
    assert it["outputs"]["last_modified"]
    from vidios.cutout import product_cutout

    product_cutout(cfg.load_project("demo-tenis-leon"))
    assert {i["project"]: i for i in catalog.list_products("demo")}["demo-tenis-leon"]["cutout"] is True


# ----------------------------------------------------------------------------- CLI end to end
def test_cli_catalog_then_plan_and_designs_use_confirmed_brand(env, monkeypatch, capsys):
    from vidios import cli, design

    root, cdn = env
    bdir = make_brand(root)
    monkeypatch.setattr(brand_dna, "TRANSPORT", cdn.transport)
    assert cli.main(["catalogo", "importar", "demo", "--solo", "tenis-leon"]) == 0
    assert "1 producto(s)" in capsys.readouterr().out
    assert cli.main(["catalogo", "lista", "demo"]) == 0
    assert "$1,299 MXN" in capsys.readouterr().out
    assert cli.main(["plan", "demo-tenis-leon"]) == 0
    assert "calzado" in capsys.readouterr().out

    pdir = root / "projects" / "demo-tenis-leon"
    (pdir / "brand").mkdir()
    _png(pdir / "brand" / "fachada.png", size=(1400, 1000))
    data = cfg.load_yaml(pdir / "project.yaml")
    data["copy"].update({"title": "Tenis León", "subtitle": "Hechos a mano", "cta": "Cómpralos"})
    (pdir / "project.yaml").write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    seen = []
    real = design.render_design

    def spy(template, background, copy, brand, *a, **k):
        seen.append(brand)
        return real(template, background, copy, brand, *a, **k)

    monkeypatch.setattr(design, "render_design", spy)
    args = ["disenos", "demo-tenis-leon", "--sin-generar", "--plantillas", "agencia"]
    assert cli.main(args) == 0
    assert not (seen[-1].get("colors") or {}).get("primary") and not seen[-1].get("logo")  # nothing confirmed yet
    confirm(bdir, "colors", "logo", "name")
    assert cli.main(args) == 0
    assert seen[-1]["colors"]["primary"] == "#0A3D91" and seen[-1]["logo"] == str((bdir / "brand" / "logo.png").resolve())
    assert (pdir / "output" / "designs" / "agencia.png").exists()
    assert cli.main(["catalogo", "vincular", "demo", "demo-tenis-leon"]) == 0
    assert cli.main(["catalogo", "importar", "nadie"]) == 1


def test_create_project_with_marca(env):
    from vidios import cli

    root, _ = env
    make_brand(root, confirmed={"colors.primary": True})
    photo = root / "foto.png"
    _png(photo)
    name = cli.create_project([photo], "nuevo-de-marca", "perfume", "glass perfume bottle", 1, log=lambda s: None,
                              marca="demo")
    data = cfg.load_yaml(root / "projects" / name / "project.yaml")
    assert data["marca"] == "demo" and data["brand"] == {}
    assert cfg.load_project(name).data["brand"]["colors"] == {"primary": "#0A3D91"}
    with pytest.raises(cfg.ConfigError):
        cli.create_project([photo], "otro", "perfume", "x", 1, log=lambda s: None, marca="nadie")


def test_import_from_brand_built_by_brand_dna(env, monkeypatch):
    """Contract check with the real Brand DNA output (fake site + CDN, no Claude)."""
    from tests.test_brand_dna import FakeSite

    root, cdn = env
    site = FakeSite()
    big = cdn.files["/s/files/a.jpg"]

    def handler(request):
        if request.url.host == "cdn.shopify.com" and request.url.path.startswith("/p"):
            return httpx.Response(200, content=big, headers={"content-type": "image/jpeg"})
        return site.handler(request)

    monkeypatch.setattr(brand_dna, "TRANSPORT", httpx.MockTransport(handler))
    brand_dna.build_brand("https://www.tiendademo.mx", log=lambda s: None)
    slug = next(p.name for p in (root / "marcas").iterdir())
    names = catalog.import_products(slug, log=lambda s: None)
    assert names and all(n.startswith(f"{slug}-") for n in names)
    data = cfg.load_yaml(root / "projects" / names[0] / "project.yaml")
    assert data["copy"]["price"].endswith("MXN") and data["subject"]["type"] == "calzado"
    assert len(list((root / "projects" / names[0] / "refs").iterdir())) == 1
    p = cfg.load_project(names[0])
    assert p.data["brand"] == {}                       # freshly extracted: nothing confirmed, nothing inherited
