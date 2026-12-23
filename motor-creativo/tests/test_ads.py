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
    assert [k for k in state.data["ads_copy_auto"] if k.startswith("whatsapp-3-es-")]     # cached like copy_auto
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


def _pack(heads, texts):
    """Well formed Claude answer for len(heads) versions."""
    return {"meta": {"primary_texts": texts, "headlines": heads, "description": "Pide el tuyo"},
            "google": {"headlines": ["Noir", "Ámbar y vainilla", "Casa Noir", "Pide el tuyo", "Aroma de noche"],
                       "long_headline": "Noir: ámbar y vainilla", "descriptions": ["Hecho para la noche.", "Escríbenos."],
                       "business_name": "Casa Noir"},
            "tiktok": {"texts": texts, "headlines": heads}}


def _state():
    return SimpleNamespace(data={}, save=lambda: None)


def test_each_version_has_its_own_angle_headline_and_text(project_dir):
    p = _ads_project(project_dir)
    _with_backgrounds(p)
    heads, texts = ["Huele a ti", "¿Sin aroma a media noche?"], ["Ámbar que se queda.", "El tuyo dura contigo."]
    fake = CopyClaude([_pack(heads, texts)])
    res = ads.build_ads(p, ["meta", "tiktok"], variants=2, log=lambda s: None, client=fake)
    assert fake.calls == 1
    prompt = fake.seen[0]["messages"][0]["content"]
    assert "version 1: the main benefit" in prompt and "version 2: the everyday problem" in prompt
    rows = list(csv.DictReader(res["meta"]["csv"].open(encoding="utf-8-sig")))
    feed = [r for r in rows if r["formato"] == "meta-feed"]
    assert [(r["encabezado"], r["texto_principal"], r["angulo"]) for r in feed] == [
        (heads[0], texts[0], "beneficio"), (heads[1], texts[1], "problema")]
    tt = list(csv.DictReader(res["tiktok"]["csv"].open(encoding="utf-8-sig")))
    assert [r["texto"] for r in tt] == texts


def test_a_bad_version_is_replaced_without_moving_the_others(project_dir):
    p = _ads_project(project_dir)
    bad = _pack(["Con 50% menos", "Huele a ti"], ["Solo $10 hoy.", "Ámbar que se queda."])
    pack = ads.resolve_ad_copy(p, "whatsapp", 2, state=_state(), client=CopyClaude([bad]), log=lambda s: None)
    assert pack["meta"]["headlines"][1] == "Huele a ti" and pack["meta"]["primary_texts"][1] == "Ámbar que se queda."
    assert "50%" not in pack["meta"]["headlines"][0] and "$10" not in pack["meta"]["primary_texts"][0]
    assert pack["angles"] == ["", "problema"]                 # the replaced version no longer claims an angle


def test_brief_and_business_description_reach_the_copy_and_change_it(project_dir):
    p = _ads_project(project_dir, product={"title": "Noir", "description": "Perfume de 100 ml con ámbar de Oaxaca."})
    state, fake = _state(), CopyClaude([_pack(["Huele a ti"], ["Ámbar que se queda."]), _pack(["Para mamá"], ["Un regalo."])])
    ads.resolve_ad_copy(p, "whatsapp", 1, state=state, client=fake, log=lambda s: None)
    assert "ámbar de Oaxaca" in fake.seen[0]["messages"][0]["content"]
    ads.resolve_ad_copy(p, "whatsapp", 1, state=state, client=fake, log=lambda s: None)
    assert fake.calls == 1                                    # same request: not written (nor paid) twice
    p.data["brief"] = "Para el Día de las Madres"
    pack = ads.resolve_ad_copy(p, "whatsapp", 1, state=state, client=fake, log=lambda s: None)
    assert "Día de las Madres" in fake.seen[1]["messages"][0]["content"] and pack["meta"]["headlines"] == ["Para mamá"]
    p.data["copy"]["price"] = "$950 MXN"
    ads.resolve_ad_copy(p, "whatsapp", 1, state=state, client=fake, log=lambda s: None)
    assert "$950 MXN" in fake.seen[2]["messages"][0]["content"]


def test_new_texts_on_request_avoid_the_ones_already_used(project_dir):
    p = _ads_project(project_dir)
    state, fake = _state(), CopyClaude([_pack(["Huele a ti"], ["Ámbar que se queda."]), _pack(["Noche tuya"], ["Vainilla suave."])])
    ads.resolve_ad_copy(p, "whatsapp", 1, state=state, client=fake, log=lambda s: None)
    pack = ads.resolve_ad_copy(p, "whatsapp", 1, state=state, client=fake, log=lambda s: None, fresh=True)
    assert fake.calls == 2 and "Huele a ti" in fake.seen[1]["messages"][0]["content"].split("Already used")[1]
    assert pack["meta"]["headlines"] == ["Noche tuya"]


def test_offers_come_only_from_the_promotion_the_business_wrote(project_dir):
    p = _ads_project(project_dir)
    texts = ["15% de descuento hasta el domingo."]
    client = CopyClaude([_pack(["Llévatelo con descuento"], texts)])
    pack = ads.resolve_ad_copy(p, "whatsapp", 1, state=_state(), client=client, log=lambda s: None)
    assert "15%" not in pack["meta"]["primary_text"] and "descuento" not in pack["meta"]["headlines"][0].lower()
    promo = "15% de descuento hasta el domingo"
    client = CopyClaude([_pack(["Huele a ti"], texts)])
    pack = ads.resolve_ad_copy(p, "whatsapp", 1, state=_state(), client=client, log=lambda s: None, promo=promo)
    assert client.calls == 1 and pack["meta"]["primary_text"] == texts[0]
    assert promo in client.seen[0]["messages"][0]["content"]
    no_claude = ads.resolve_ad_copy(p, "whatsapp", 3, log=lambda s: None, promo=promo)
    assert all(promo in t for t in no_claude["meta"]["primary_texts"])


@pytest.mark.parametrize("text,invented", [
    ("15% en perfumes. Pide el tuyo", False), ("Hoy 15% en todo", True), ("Todo al 5%", True), ("Todo al 51%", True),
    ("3x2 en sábado", True), ("Lleva 2 por 1", True),
    ("Llévalo en $899", False), ("Llévalo en $899.00 MXN", False), ("Llévalo en $89", True), ("Antes $1,200", False),
    ("Envío gratis", True), ("Con garantía", False), ("El mejor del mundo", True),
    ("Un regalo para mamá", False), ("Llévate una bolsa de regalo", True), ("Un aroma para ti", False),
    ("Por solo 499", True), ("MXN 500", True), ("50 por ciento menos", True), ("Meses sin intereses", True),
    ("Con envío sin costo", True), ("Rebajas hoy", True), ("Ofertas", True), ("Garantizado", False),
    ("Envío incluido", True), ("Rinde 500 aplicaciones", True), ("Frasco de 100 ml", False), ("A solo $100", True),
    ("Muestra gratis en tienda", False), ("Perfume gratis", True), ("20% de descuento en tu pedido", False),
])
def test_only_given_figures_and_claims_pass(text, invented):
    facts = ad_copy.Facts(price="$899 MXN", price_before="$1200 MXN", promo="15% en perfumes",
                          known="con garantía de un año y garantizado. frasco de 100 ml. muestra gratis en tienda. 20% de descuento en tu pedido")
    assert ad_copy.invents(text, facts) is invented


PROMOS = ["Envío gratis en compras mayores a $500", "15% de descuento en toda la línea hasta el 31 de diciembre",
          "Tercera pieza a mitad de precio pagando en efectivo hoy"]


@pytest.mark.parametrize("promo", PROMOS)
def test_a_long_promotion_is_whole_or_absent_and_never_cuts_the_contact(project_dir, promo):
    p = _ads_project(project_dir, contact={"whatsapp": "81 1234 5678"},
                     product={"title": "Noir", "description": "Hecho a mano en Oaxaca. Viene en caja."})
    pack = ads.resolve_ad_copy(p, "whatsapp", 3, log=lambda s: None, promo=promo)
    main = [*pack["meta"]["primary_texts"], *pack["tiktok"]["texts"]]
    assert all(promo in t for t in main)
    assert len(set(pack["meta"]["primary_texts"])) == 3 and len(set(pack["tiktok"]["texts"])) == 3
    google = [*pack["google"]["headlines"], pack["google"]["long_headline"], *pack["google"]["descriptions"]]
    start = " ".join(promo.split()[:3])
    assert all(promo in t for t in google if start in t) and any(promo in t for t in google)
    assert all("81 1234 5678" in t for t in main + google if "81" in t)


def test_claude_cannot_change_stretch_or_leave_out_the_promotion(project_dir):
    p = _ads_project(project_dir)
    promo = "Envío gratis en Monterrey"
    pack = _pack(["Huele a ti", "Noche tuya", "Para ella"],
                 ["Envío gratis en todo México.", "Envío gratis en Monterrey. Perfume gratis.", "Ámbar que se queda."])
    pack["google"]["headlines"][0] = "Envío gratis en compras de hoy en Monterrey"
    out = ads.resolve_ad_copy(p, "whatsapp", 3, state=_state(), client=CopyClaude([pack, pack]), log=lambda s: None, promo=promo)
    texts = out["meta"]["primary_texts"]
    assert all(promo in t for t in texts) and not any("México" in t or "Perfume gratis" in t for t in texts)
    assert texts[2] == f"Ámbar que se queda. {promo}."                 # left out: added, the version keeps its angle
    assert out["angles"] == ["", "", "uso"]
    assert not any(h.startswith("Envío gratis en compras") for h in out["google"]["headlines"])


def test_a_long_promotion_stays_readable_on_a_phone(project_dir):
    """A promotion near the longest allowed wraps instead of shrinking: 9 px or more with the ad 390 px wide."""
    p = _ads_project(project_dir)
    _with_backgrounds(p)
    p.settings["ads"]["editable"] = True
    promo = "2x1 en todos los perfumes de la colección Noir este sábado"
    ads.build_ads(p, ["meta", "tiktok"], log=lambda s: None, promo=promo)
    for plat, fmt in (("meta", "meta-feed"), ("meta", "meta-cuadrado"), ("meta", "meta-historia"), ("tiktok", "tiktok")):
        doc = json.loads((p.output_dir / "anuncios" / plat / "editable" / f"{fmt}-1" / "doc.json").read_text())
        tag = next(t for t in doc["texts"] if t["kind"] == "tag")
        assert tag["text"] == promo and tag["used_size"] * 390 / 1080 >= 9, (fmt, tag["used_size"])


def test_promotion_is_drawn_word_for_word_inside_the_safe_zone(project_dir):
    p = _ads_project(project_dir)
    _with_backgrounds(p)
    p.settings["ads"]["editable"] = True
    promo = "15% de descuento en toda la línea hasta el 31 de diciembre"
    res = ads.build_ads(p, ["meta", "tiktok"], log=lambda s: None, promo=promo)
    assert all(not r["warnings"] for r in res.values())
    for plat, fmt in (("meta", "meta-feed"), ("meta", "meta-cuadrado"), ("meta", "meta-historia"), ("tiktok", "tiktok")):
        doc = json.loads((p.output_dir / "anuncios" / plat / "editable" / f"{fmt}-1" / "doc.json").read_text())
        assert [t["text"] for t in doc["texts"] if t["kind"] == "tag"] == [promo], fmt
    ads.build_ads(p, ["meta"], log=lambda s: None)
    doc = json.loads((p.output_dir / "anuncios" / "meta" / "editable" / "meta-feed-1" / "doc.json").read_text())
    assert not [t for t in doc["texts"] if t["kind"] == "tag"]


def test_fallback_versions_open_differently_and_keep_price_and_contact(project_dir):
    p = _ads_project(project_dir, contact={"whatsapp": "81 1234 5678"},
                     product={"title": "Noir", "description": "Hecho a mano en Oaxaca. Viene en caja."})
    texts = ads.resolve_ad_copy(p, "whatsapp", 3, log=lambda s: None)["meta"]["primary_texts"]
    assert len(set(texts)) == 3 and all("$899 MXN" in t and "81 1234 5678" in t and len(t) <= 125 for t in texts)
    assert texts[2].startswith("Hecho a mano en Oaxaca.")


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
