"""Paquete de anuncios por plataforma (anuncios): formatos, zonas seguras, textos con límites, CSV y ZIP."""

import csv
import json
import zipfile
from types import SimpleNamespace

import pytest
import yaml
from PIL import Image, ImageDraw

from test_vidios import (  # noqa: F401
    FakeHiggsfield, _cli, _fast_cutout, _png, _product_project, make_client, project_dir,
)
from vidios import ad_copy, ads
from vidios import config as cfg
from vidios.design import render_design, resolve_safe_zone, safe_zone_violations

FORMATS = {"meta-feed": (1440, 1800), "meta-cuadrado": (1440, 1440), "meta-historia": (1440, 2560),
           "tiktok": (1080, 1920), "google-horizontal": (1200, 628), "google-cuadrado": (1200, 1200)}
LONG_TITLE = "Un perfume tan intenso que se queda contigo toda la noche y también todo el día siguiente sin falta"
LONG_PRICE = "$1,299,999.00 MXN con IVA incluido y envío"


def _logo(path):
    logo = Image.new("RGBA", (600, 200), (0, 0, 0, 0))
    ImageDraw.Draw(logo).rounded_rectangle((10, 10, 590, 190), 40, fill=(230, 180, 40, 255))
    logo.save(path)


def _ads_project(project_dir, title="Noir, intenso de noche", price="$899 MXN", contact=None, **extra):
    (project_dir / "brand").mkdir(exist_ok=True)
    _logo(project_dir / "brand" / "logo.png")
    brand = {"name": "Casa Noir", "logo": "brand/logo.png"}
    if contact is not None:
        brand["contact"] = contact
    _product_project(project_dir, "perfume", copy={"title": title, "subtitle": "Ámbar y vainilla para tus noches.",
                                                   "cta": "Compra", "price": price}, brand=brand, **extra)
    return cfg.load_project("prueba")


def _with_backgrounds(p, fake=None):
    from vidios.images import generate_images

    fake = fake or FakeHiggsfield()
    generate_images(p, make_client(fake), designs=ads.backgrounds_needed(p, list(ads.PLATFORMS)), include_set=False,
                    log=lambda s: None, sleep=lambda s: None)
    return fake


class CopyClaude:
    """Fake Anthropic client for ad copy: scripted JSON answers in order (repeats the last one)."""

    def __init__(self, answers):
        self.answers, self.calls, self.messages = list(answers), 0, self

    def create(self, **kw):
        self.seen = getattr(self, "seen", []) + [kw]
        ans = self.answers[min(self.calls, len(self.answers) - 1)]
        self.calls += 1
        return SimpleNamespace(content=[SimpleNamespace(text=json.dumps(ans))])


# ----------------------------------------------------------------------------- formats and safe zones
def test_backgrounds_are_shared_by_proportion(project_dir):
    p = _ads_project(project_dir)
    assert ads.backgrounds_needed(p, ["meta", "tiktok", "google"]) == [
        "meta-feed", "meta-cuadrado", "meta-historia", "google-horizontal"]   # tiktok/google-cuadrado reuse
    fake = _with_backgrounds(p)
    assert len(fake.submits) == 4


@pytest.mark.parametrize("title,price", [("Noir", "$899"), (LONG_TITLE, LONG_PRICE)])
def test_every_format_renders_at_size_inside_safe_zone(project_dir, title, price):
    p = _ads_project(project_dir, title=title, price=price, contact={"whatsapp": "81 1234 5678"})
    _with_backgrounds(p)
    res = ads.build_ads(p, log=lambda s: None)
    files = {f.stem: f for r in res.values() for f in r["files"]}
    for fmt, size in FORMATS.items():
        assert Image.open(files[f"{fmt}-1"]).size == size, fmt
    assert all(not r["warnings"] for r in res.values())


@pytest.mark.parametrize("fmt", list(FORMATS))
def test_validator_reports_no_layer_outside_zone_even_with_long_text(project_dir, tmp_path, fmt):
    from vidios.design import design_template

    p = _ads_project(project_dir)
    tpl = design_template(p, fmt)
    assert tpl.get("safe_zone") is not None
    bg = tmp_path / "bg.png"
    Image.new("RGB", (900, 900), (200, 200, 200)).save(bg)    # light background: worst case for veils
    report = {}
    brand = ads.brand_of(p)
    copy = {"title": LONG_TITLE, "subtitle": LONG_TITLE, "price": LONG_PRICE,
            "cta": "Escríbenos por WhatsApp · +52 81 1234 5678 extensión 1234", "cta_detail": "+52 81 1234 5678"}
    out = render_design(tpl, bg, copy, brand, tmp_path / fmt, editable=False, report=report)
    assert Image.open(out).size == FORMATS[fmt]
    assert safe_zone_violations(report) == []
    kinds = {lay["kind"] for lay in report["layers"]}
    assert {"text", "button", "logo"} <= kinds
    x0, y0, x1, y1 = report["safe_zone"]
    for lay in report["layers"]:
        if lay["kind"] in ("text", "button", "logo"):
            bx0, by0, bx1, by1 = lay["bbox"]
            assert x0 <= bx0 and y0 <= by0 and bx1 <= x1 and by1 <= y1, lay


def test_elements_outside_zone_are_moved_in_and_validator_catches_unclamped(project_dir, tmp_path):
    bg = tmp_path / "bg.png"
    Image.new("RGB", (500, 500), (20, 20, 20)).save(bg)
    tpl = {"size": [1080, 1920], "safe_zone": "meta_stories",
           "elements": [{"kind": "title", "box": [0.0, 0.9, 1.0, 0.1], "size": 0.05, "weight": "bold"},
                        {"kind": "cta", "box": [0.0, 0.0, 0.5, 0.05], "size": 0.03}]}
    report = {}
    render_design(tpl, bg, {"title": "Fuera de la zona", "cta": "Ver más"}, {}, tmp_path / "x", editable=False,
                  report=report)
    assert report["safe_zone"] == [65, 269, 1015, 1248]
    assert safe_zone_violations(report) == []
    # the validator itself: a layer outside the zone is reported
    fake = {"safe_zone": [100, 100, 200, 200], "layers": [{"name": "texto: x", "kind": "text", "bbox": [90, 120, 150, 150]},
                                                          {"name": "fondo", "kind": "image", "bbox": [0, 0, 300, 300]}]}
    assert len(safe_zone_violations(fake)) == 1


def test_safe_zone_resolution_and_debug_overlay(project_dir, tmp_path):
    assert resolve_safe_zone("meta_stories") == {"top": 0.14, "bottom": 0.35, "left": 0.06, "right": 0.06}
    assert resolve_safe_zone({"top": 0.1}) == {"top": 0.1, "bottom": 0.0, "left": 0.0, "right": 0.0}
    with pytest.raises(RuntimeError, match="Zona segura desconocida"):
        resolve_safe_zone("snapchat")
    bg = tmp_path / "bg.png"
    Image.new("RGB", (400, 400), (0, 0, 0)).save(bg)
    tpl = {"size": [400, 400], "safe_zone": "google", "elements": []}
    plain = render_design(tpl, bg, {}, {}, tmp_path / "a", editable=False)
    debug = render_design({**tpl, "safe_zone_debug": True}, bg, {}, {}, tmp_path / "b", editable=False)
    assert Image.open(plain).getpixel((5, 5)) == (0, 0, 0)
    assert Image.open(debug).getpixel((5, 5))[0] > 40          # outside the zone is tinted for review
    assert Image.open(debug).getpixel((200, 200)) == (0, 0, 0)


# ----------------------------------------------------------------------------- copy
def test_trim_words_never_cuts_mid_word_or_ends_on_loose_words():
    assert ad_copy.trim_words("Hola mundo", 30) == "Hola mundo"
    out = ad_copy.trim_words("Un perfume tan intenso que se queda contigo", 30)
    assert len(out) <= 30 and out == "Un perfume tan intenso"
    assert ad_copy.trim_words("Supercalifragilisticoespialidoso", 10) == "Supercalif"


def test_invented_prices_are_detected():
    assert ad_copy.invents_price("Ahora a $499", "$899 MXN")
    assert ad_copy.invents_price("30% de descuento", "")
    assert not ad_copy.invents_price("Llévalo en $899 MXN", "$899 MXN")
    assert not ad_copy.invents_price("Escríbenos al 81 1234 5678", "")


def test_claude_copy_too_long_is_retried_once_then_trimmed(project_dir):
    p = _ads_project(project_dir)
    lim = ad_copy.limits_of(p.settings)
    long = "palabra " * 40
    bad = {"meta": {"primary_text": long, "headlines": [long, "Corto", "Otra"], "description": long},
           "google": {"headlines": [long, "A", "A"], "long_headline": long, "descriptions": [long, "Solo $10"],
                      "business_name": long},
           "tiktok": {"text": long + " 50% menos", "headlines": [long]}}
    fake = CopyClaude([bad, bad])
    state = SimpleNamespace(data={}, save=lambda: None)
    pack = ads.resolve_ad_copy(p, "whatsapp", 3, state=state, client=fake, log=lambda s: None)
    assert fake.calls == 2                                         # one fix request, no more
    assert "Fix these problems" in fake.seen[1]["messages"][-1]["content"]
    assert ad_copy.problems(pack, lim, 3, "$899 MXN") == []
    assert len(pack["meta"]["primary_text"]) <= 125 and len(pack["meta"]["description"]) <= 30
    assert len(pack["google"]["headlines"]) == 5 and len({h.lower() for h in pack["google"]["headlines"]}) == 5
    assert all(len(h) <= 30 for h in pack["google"]["headlines"])
    assert all(len(h) <= 40 for h in pack["meta"]["headlines"] + pack["tiktok"]["headlines"])
    assert not any("$10" in d for d in pack["google"]["descriptions"])      # invented price dropped
    assert "50%" not in pack["tiktok"]["text"]
    assert state.data["ads_copy_auto"]["whatsapp-3-es"]                       # cached like copy_auto
    again = ads.resolve_ad_copy(p, "whatsapp", 3, state=state, client=fake, log=lambda s: None)
    assert fake.calls == 2 and again == pack


def test_good_claude_copy_uses_brand_voice_and_one_call(project_dir):
    p = _ads_project(project_dir)
    data = yaml.safe_load((project_dir / "project.yaml").read_text())
    data["brand"]["voice"] = "cercana, directa, de tú"
    (project_dir / "project.yaml").write_text(yaml.safe_dump(data))
    p = cfg.load_project("prueba")
    good = {"meta": {"primary_text": "Ámbar y vainilla para tus noches. Escríbenos.", "headlines": ["Noir de noche"],
                     "description": "Pide el tuyo"},
            "google": {"headlines": ["Noir", "Ámbar y vainilla", "Casa Noir", "Pide el tuyo", "Aroma de noche"],
                       "long_headline": "Noir: ámbar y vainilla", "descriptions": ["Hecho para la noche.", "Escríbenos."],
                       "business_name": "Casa Noir"},
            "tiktok": {"text": "Noir, ámbar y vainilla. Escríbenos por WhatsApp.", "headlines": ["Noir de noche"]}}
    fake = CopyClaude([good])
    pack = ads.resolve_ad_copy(p, "whatsapp", 1, state=SimpleNamespace(data={}, save=lambda: None), client=fake)
    assert fake.calls == 1 and pack["google"]["headlines"] == good["google"]["headlines"]
    prompt = fake.seen[0]["messages"][0]["content"]
    assert "cercana, directa" in prompt and '"$899 MXN"' in prompt and "WhatsApp message" in prompt


def test_fallback_copy_without_key_uses_project_fields(project_dir):
    p = _ads_project(project_dir, contact={"whatsapp": "81 1234 5678"})
    pack = ads.resolve_ad_copy(p, "whatsapp", 2, log=lambda s: None)
    assert pack["meta"]["headlines"][0] == "Noir, intenso de noche"
    assert "$899 MXN" in pack["meta"]["primary_text"] and "81 1234 5678" in pack["meta"]["primary_text"]
    assert pack["google"]["business_name"] == "Casa Noir"
    assert ad_copy.problems(pack, ad_copy.limits_of(p.settings), 2, "$899 MXN") == []


# ----------------------------------------------------------------------------- CTA per objective
@pytest.mark.parametrize("objective,contact,expected", [
    ("whatsapp", {"whatsapp": "81 1234 5678"}, ("Escríbenos por WhatsApp", "81 1234 5678")),
    ("whatsapp", {}, ("Escríbenos por WhatsApp", "")),
    ("visita", {"address": "Av. Constitución 100, Monterrey"}, ("Visítanos", "Av. Constitución 100, Monterrey")),
    ("visita", {"whatsapp": "81"}, ("Visítanos", "")),
    ("sitio", {"website": "casanoir.mx"}, ("Ver más", "casanoir.mx")),
    ("formulario", {"whatsapp": "81"}, ("Pide informes", "")),
])
def test_cta_per_objective_never_invents_contact(project_dir, objective, contact, expected):
    p = _ads_project(project_dir, contact=contact)
    assert ads.cta_for(p, objective) == expected


def test_cta_without_contact_key_and_unknown_objective(project_dir):
    p = _ads_project(project_dir)                       # brand without contact: at all
    assert ads.cta_for(p, "whatsapp") == ("Escríbenos por WhatsApp", "")
    with pytest.raises(RuntimeError, match="Objetivo desconocido"):
        ads.objective_of(p, "llamadas")


def test_cta_text_on_the_images(project_dir):
    p = _ads_project(project_dir, contact={"whatsapp": "81 1234 5678"})
    _with_backgrounds(p)
    p.settings["ads"]["editable"] = True
    ads.build_ads(p, ["meta"], "whatsapp", log=lambda s: None)
    root = p.output_dir / "anuncios" / "meta" / "editable"
    feed = {t["kind"]: t["text"] for t in json.loads((root / "meta-feed-1" / "doc.json").read_text())["texts"]}
    assert feed["cta"] == "Escríbenos por WhatsApp" and feed["contact"] == "81 1234 5678"
    story = {t["kind"]: t["text"] for t in json.loads((root / "meta-historia-1" / "doc.json").read_text())["texts"]}
    assert story["cta"] == "Escríbenos por WhatsApp · 81 1234 5678"      # inline: no room for another line
    assert story["price"] == "$899 MXN"


# ----------------------------------------------------------------------------- files
def test_google_files_fit_5mb_and_quality_drops_when_needed(project_dir, tmp_path):
    import random

    p = _ads_project(project_dir)
    _with_backgrounds(p)
    res = ads.build_ads(p, ["google"], log=lambda s: None)
    assert all(f.stat().st_size <= 5120 * 1024 for f in res["google"]["files"])
    noisy = Image.new("RGB", (1200, 1200))
    rnd = random.Random(1)
    noisy.putdata([(rnd.randrange(256), rnd.randrange(256), rnd.randrange(256)) for _ in range(1200 * 1200)])
    png = tmp_path / "noise.png"
    noisy.save(png)
    out, q = ads.fit_file_size(png, tmp_path / "noise.jpg", 300, 92, 40)
    assert out.stat().st_size <= 300 * 1024 and q < 92


def test_zip_csv_logos_and_variants(project_dir):
    p = _ads_project(project_dir, contact={"whatsapp": "81 1234 5678"})
    _with_backgrounds(p)
    res = ads.build_ads(p, variants=2, log=lambda s: None)
    root = p.output_dir / "anuncios"
    meta_rows = list(csv.DictReader(res["meta"]["csv"].open(encoding="utf-8-sig")))
    assert [r["archivo"] for r in meta_rows] == [f"{f}-{i}.jpg" for f in ("meta-feed", "meta-cuadrado", "meta-historia")
                                                 for i in (1, 2)]
    for r in meta_rows:
        assert r["objetivo"] == "whatsapp"
        for field in ("texto_principal", "encabezado", "descripcion"):
            assert int(r[f"{field}_caracteres"]) == len(r[field])
    assert int(meta_rows[0]["texto_principal_caracteres"]) <= 125
    g_rows = list(csv.DictReader(res["google"]["csv"].open(encoding="utf-8-sig")))
    assert {"titulo_5", "titulo_largo", "descripcion_1", "nombre_negocio"} <= set(g_rows[0])
    assert all(int(r[f"titulo_{k}_caracteres"]) <= 30 for r in g_rows for k in range(1, 6))
    assert "google-horizontal-limpia.jpg" in [r["archivo"] for r in g_rows]     # no-text version for Display
    tt = list(csv.DictReader(res["tiktok"]["csv"].open(encoding="utf-8-sig")))
    assert len(tt) == 2 and int(tt[0]["texto_caracteres"]) <= 100
    names = zipfile.ZipFile(root / "anuncios-google.zip").namelist()
    assert "google/textos.csv" in names and "google/logo-1200x1200.png" in names and "google/logo-1200x300.png" in names
    assert Image.open(root / "google" / "logo-1200x300.png").size == (1200, 300)
    assert Image.open(root / "google" / "logo-1200x300.png").mode == "RGBA"
    assert sorted(zipfile.ZipFile(root / "anuncios-meta.zip").namelist()) == sorted(
        [f"meta/{r['archivo']}" for r in meta_rows] + ["meta/textos.csv"])
    # a rerun with fewer variants leaves no stale files behind
    ads.build_ads(p, ["meta"], variants=1, log=lambda s: None)
    assert sorted(f.name for f in (root / "meta").glob("*.jpg")) == ["meta-cuadrado-1.jpg", "meta-feed-1.jpg",
                                                                     "meta-historia-1.jpg"]


def test_missing_backgrounds_give_clear_error(project_dir):
    p = _ads_project(project_dir)
    with pytest.raises(RuntimeError, match="No hay fondo"):
        ads.build_ads(p, ["tiktok"], log=lambda s: None)


# ----------------------------------------------------------------------------- CLI
def test_cli_anuncios_generates_then_sin_generar_is_free(monkeypatch, tmp_path):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    fake = FakeHiggsfield()
    import vidios.higgsfield as hf
    import vidios.images as im
    import vidios.pipeline as pl

    monkeypatch.setattr(hf, "HiggsfieldClient", lambda *a, **k: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    monkeypatch.setattr(im.time, "sleep", lambda s: None)
    assert cli.main(["crear", str(photos), "--nombre", "lata", "--tipo", "bebida", "--variantes", "2"]) == 0
    assert cli.main(["anuncios", "lata", "--plataformas", "meta,tiktok", "--objetivo", "visita", "-s"]) == 0
    root = tmp_path / "projects" / "lata" / "output" / "variants"
    assert len(fake.submits) == 2 * 3                    # per variant: 4:5 + 1:1 + 9:16 (tiktok shares the 9:16)
    assert len(list(root.glob("*/anuncios/anuncios-meta.zip"))) == 2
    assert len(list(root.glob("*/anuncios/tiktok/tiktok-1.jpg"))) == 2
    n = len(fake.submits)
    v1 = sorted(d for d in root.iterdir() if d.is_dir())[0]
    assert cli.main(["anuncios", "lata", "--variante", v1.name, "--plataformas", "meta,tiktok", "--sin-generar",
                     "--variantes", "3"]) == 0
    assert len(fake.submits) == n                        # recompose only: no Higgsfield calls
    assert len(list((v1 / "anuncios" / "meta").glob("*.jpg"))) == 3 * 3
    assert cli.main(["anuncios", "lata", "--plataformas", "snap", "--sin-generar"]) == 1


# ----------------------------------------------------------------------------- Mexico credit ads stay intact
def test_financiamiento_still_renders_with_legal_text(project_dir):
    from vidios.design import render_designs
    from vidios.images import generate_images

    _product_project(project_dir, "perfume", copy={"title": "Estrena hoy", "model": "Noir 2027", "finance_label": "ENGANCHE",
                                                   "finance_value": "10%", "finance_term": "60 MESES",
                                                   "legal": "CAT promedio 32.5% sin IVA. Informativo. Sujeto a aprobación."})
    p = cfg.load_project("prueba")
    generate_images(p, make_client(FakeHiggsfield()), designs=["financiamiento"], include_set=False,
                    log=lambda s: None, sleep=lambda s: None)
    out = render_designs(p, ["financiamiento"], log=lambda s: None)
    assert Image.open(out[0]).size == (1080, 1350)
    doc = json.loads((out[0].parent / "editable" / "financiamiento" / "doc.json").read_text())
    texts = {t["kind"]: t["text"] for t in doc["texts"]}
    assert texts["legal"].startswith("CAT promedio 32.5%")
