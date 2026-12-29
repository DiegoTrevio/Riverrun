"""Nada de lo que escribe la IA (anuncios, guiones, letras de diseños y carruseles) promete una oferta que el negocio no
dijo. Los casos son los mismos que revisa Riverrun en las publicaciones (chatbot-platform/test/offer-checks.test.ts)."""

import json
from pathlib import Path

import pytest

from test_vidios import FakeClaude, _product_project, project_dir  # noqa: F401
from vidios import ad_copy, brief, director, studio, video_scripts
from vidios import config as cfg
from vidios.design import resolve_copy, resolve_slides
from vidios.offers import unbacked_offers

CASES = json.loads((Path(__file__).parent / "ofertas.json").read_text(encoding="utf-8"))
KNOWN = "\n".join(CASES["negocio"])


class State:
    def __init__(self, **data):
        self.data = data

    def save(self):
        pass


@pytest.mark.parametrize("text", CASES["inventado"])
def test_invented_offers_are_caught_in_ads_and_scripts(text):
    assert unbacked_offers(text, KNOWN)
    assert ad_copy.invents(text, ad_copy.Facts(price="$4,999", known=KNOWN.lower()))
    script = {"escenas": [{"visual": "", "voz": text}], "cierre": ""}
    assert video_scripts.invented_figures(script, ["$4,999"], KNOWN)


@pytest.mark.parametrize("text", CASES["legitimo"])
def test_ordinary_copy_passes(text):
    assert unbacked_offers(text, KNOWN) == []


def test_what_the_business_offers_can_be_said_and_a_denial_backs_nothing():
    for c in CASES["respaldado"]:
        assert unbacked_offers(c["texto"], c["negocio"]) == [], c
    for c in CASES["no_respalda"]:
        assert unbacked_offers(c["texto"], c["negocio"]), c


def test_neutral_texts_promise_nothing():
    for texts in (director.FALLBACK_COPY, director.FALLBACK_SLIDES, ad_copy.GENERIC, ad_copy.FALLBACK_TITLE):
        assert unbacked_offers(json.dumps(texts, ensure_ascii=False), "") == []


BAD = {"title": "Tuya sin enganche", "subtitle": "Llévatela por $1,999 a meses sin intereses.", "cta": "Compra ya"}


def test_design_letters_never_print_an_invented_price_or_offer(project_dir):  # noqa: F811
    _product_project(project_dir, "perfume", copy={"price": "$899 MXN"})
    p = cfg.load_project("prueba")
    safe = director.FALLBACK_COPY["es"]
    out = resolve_copy(p, None, client=FakeClaude([BAD]))
    assert (out["title"], out["subtitle"], out["cta"]) == (safe["title"], safe["subtitle"], "Compra ya")
    assert out["price"] == "$899 MXN"
    # También lo que se escribió y guardó antes de esta revisión.
    assert resolve_copy(p, State(copy_auto=dict(BAD)))["title"] == safe["title"]


def test_design_letters_keep_what_the_business_wrote_or_offers(project_dir):  # noqa: F811
    _product_project(project_dir, "perfume", copy={"title": "Tuyo sin enganche", "price": "$1,999"},
                     product={"title": "Perfume", "description": "Se paga a meses sin intereses."})
    out = resolve_copy(cfg.load_project("prueba"), None, client=FakeClaude([BAD]))
    assert out["title"] == "Tuyo sin enganche" and out["subtitle"] == BAD["subtitle"]


def test_carousel_slides_with_an_invented_offer_become_neutral(project_dir):  # noqa: F811
    _product_project(project_dir, "perfume", copy={"title": "Noir", "subtitle": "Ámbar.", "cta": "Compra"})
    p = cfg.load_project("prueba")
    slides = [{"role": "portada"}, {}, {}, {"role": "cierre"}]
    good = {"title": "Ámbar y vainilla", "subtitle": "Un aroma para la noche."}
    answer = {"slides": [{"title": "Ahorra hoy", "subtitle": "A mitad de precio."}, good]}
    copy = resolve_copy(p, None)
    out = resolve_slides(p, None, copy, slides, client=FakeClaude([answer]))
    assert out[1] == director.FALLBACK_SLIDES["es"][0] and out[2] == good
    assert resolve_slides(p, State(slides_auto_2=answer["slides"]), copy, slides)[1] == director.FALLBACK_SLIDES["es"][0]


def test_an_offer_is_never_cut_in_half():
    whole = {"title": "Envío gratis en compras mayores a mil pesos", "subtitle": "s", "cta": "c"}
    out = director.write_copy("Envío gratis en compras mayores a mil pesos", "bottle", "es", client=FakeClaude([whole]))
    assert out["title"] == director.FALLBACK_COPY["es"]["title"]


def test_edit_with_words_and_scene_briefs(project_dir):  # noqa: F811
    _product_project(project_dir, "perfume", copy={"title": "Noir", "price": "$899"})
    p = cfg.load_project("prueba")
    assert studio.invented_claim(p, "Noir a meses sin intereses") and studio.invented_claim(p, "$899 al mes")
    assert not studio.invented_claim(p, "Noir para tus noches")
    for ask in ("Pon que hay promociones.", "Que diga 2x1.", "Escribe sin intereses.", "Anuncia gratis el envío."):
        assert brief._scrub(f"Sobre una mesa de madera. {ask}") == "Sobre una mesa de madera."
    assert "4x4" in brief._scrub("Una camioneta 4x4 en la sierra.")
