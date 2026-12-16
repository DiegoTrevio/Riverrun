"""Estilo visual elegible (vidios/looks.py): realista o no realista según se pida, y el mismo en todas las tomas,
primeros cuadros, escenas, fotos y revisión de una corrida."""

from __future__ import annotations

import pytest

from tests.test_service import env  # noqa: F401
from tests.test_vidios import (FakeHiggsfield, _fast_cutout, _product_project, make_client,  # noqa: F401
                               project_dir, tiny_mp4)
from vidios import brief, looks, prompts, qc
from vidios import config as cfg
from vidios.pipeline import generate

QUIET = {"log": lambda s: None, "sleep": lambda s: None}


# ---------------------------------------------------------------------------- lo que pide la gente
@pytest.mark.parametrize("text,expected", [
    ("Quiero un video animado tipo caricatura", "caricatura"),
    ("hazlo en animación 3D", "animacion_3d"),
    ("un comercial animado para niños", "animacion_3d"),
    ("que no sea realista", "animacion_3d"),
    ("que no sea realista, mejor estilo ilustración con acuarela", "ilustracion"),
    ("estilo plastilina, como stop motion", "plastilina"),
    ("tipo anime", "anime"),
    ("estilo 2D, colores planos", "caricatura"),
    ("personajes 3D estilo Pixar", "animacion_3d"),
    ("todo en animación", "animacion_3d"),
    ("que se vea real, como de película", "realista"),
    ("Video REALISTA en una terraza", "realista"),
])
def test_infer_reads_the_style_from_plain_spanish(text, expected):
    assert looks.infer(text) == expected


@pytest.mark.parametrize("text", ["en una terraza al atardecer", "ambiente animado de fiesta",
                                  "para Día de las Madres", "con una animación del logo al final",
                                  "caja de 30x20 cm, medidas 3d en la ficha", ""])
def test_infer_ignores_briefs_that_say_nothing_about_style(text):
    assert looks.infer(text) is None


def test_apply_chosen_beats_brief_and_brief_beats_default(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")

    class Opts:
        estilo_visual = None
        brief = "un video animado tipo caricatura"

    assert looks.apply(p, Opts()) == "caricatura"
    Opts.estilo_visual = "plastilina"
    assert looks.apply(p, Opts()) == "plastilina"                  # lo elegido en el pedido gana
    q = cfg.load_project("prueba", "final")
    assert looks.apply(q, None) == "realista"                       # sin nada: realista, como siempre
    Opts.estilo_visual = "inventado"
    with pytest.raises(ValueError, match="estilo_visual"):
        looks.apply(q, Opts())


# ---------------------------------------------------------------------------- un solo estilo en todos los prompts
def test_realistic_prompts_do_not_change(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    shot = p.shots()[0]
    text = prompts.build_prompt(p, shot, "bottle", 2)
    assert "Realism: Photorealistic live-action footage" in text and "Style:" not in text
    assert "No plastic or waxy surfaces" in text                    # la lista anti-«look de IA» sigue
    assert brief.brief_hash(p) == ""                                # sin pedido ni estilo: nada se rehace


def test_cartoon_reaches_every_prompt_and_drops_photorealism(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    p.data["look"] = "caricatura"
    shot = p.shots()[0]
    texts = {
        "video": prompts.build_prompt(p, shot, "bottle", 2),
        "keyframe": prompts.build_keyframe_prompt(p, shot, "bottle", 2),
        "photo": prompts.build_image_prompt(p, {"framing": "hero", "scene": "on a table"}, "bottle", 2),
        "scene": prompts.build_scene_prompt(p, {"framing": "hero"}),
    }
    for name, text in texts.items():
        assert "Photorealistic" not in text and "Real photograph" not in text, name
        assert "cartoon" in text.lower(), name
    assert "Style: 2D cartoon animation" in texts["video"]
    assert "recognizable as the reference product" in texts["video"]   # el producto se reconoce, aunque dibujado
    assert "No plastic or waxy surfaces" not in texts["video"]


def test_style_section_is_never_dropped_for_long_prompts(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    p.data["look"] = "anime"
    p.model["prompt_max_chars"] = 900
    text = prompts.build_prompt(p, p.shots()[0], "bottle", 2)
    assert "anime-style animation" in text.lower()


def test_drawn_style_never_pastes_the_real_photo(project_dir):
    _product_project(project_dir, "perfume")
    eco = cfg.load_project("prueba", "economico")                   # imagen a video: pegaba tu foto real
    assert prompts.composite_first_frame(eco)
    eco.data["look"] = "animacion_3d"
    assert not prompts.composite_first_frame(eco)                   # el primer cuadro lo dibuja la IA en el estilo


def test_realistic_tiers_refuse_a_drawn_style(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    with pytest.raises(ValueError, match="no combina con el estilo «Caricatura 2D»"):
        looks.check_tier(p.settings, "caricatura", "realista_hd")
    looks.check_tier(p.settings, "caricatura", "final")
    looks.check_tier(p.settings, "realista", "realista")


def test_changing_the_style_redoes_pieces(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    p.data["brief"] = "en una terraza"
    real = brief.brief_hash(p)
    p.data["look"] = "caricatura"
    drawn = brief.brief_hash(p)
    assert real and drawn and real != drawn
    p.data["brief"] = ""
    assert brief.brief_hash(p)                                       # solo el estilo también cuenta
    assert brief.ensure_direction(p, log=lambda s: None) == {}       # sin pedido no hay dirección que pedir a Claude


def test_qc_judges_style_consistency_instead_of_realism(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    assert looks.qc_rule(p) == ""
    p.data["look"] = "plastilina"
    rule = looks.qc_rule(p)
    assert "clay" in rule
    seen = {}

    class Fake:
        class messages:  # noqa: N801
            @staticmethod
            def create(**kw):
                seen.update(kw)

                class Msg:
                    content = [type("B", (), {"text": '{"vehicle_match": 9, "artifacts": 9, "realism": 9, '
                                                      '"follows_shot": 9, "problems": [], "fix_hint": ""}'})()]
                return Msg()

    ref = next(iter(p.references))
    qc.review_take([ref], [ref], "bottle", "shot", "m", client=Fake(), style_rule=rule)
    assert seen["system"] == qc.STYLED_SYSTEM
    text = seen["messages"][0]["content"][-1]["text"]
    assert "clay" in text and "real footage" not in text and "materials may be stylized" in text


# ---------------------------------------------------------------------------- en la corrida y en el servicio
def test_economico_cartoon_run_draws_the_first_frame_in_style(project_dir, tiny_mp4):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "economico")
    p.data["look"] = "caricatura"
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    generate(p, make_client(fake), only=["01"], qc_client=None, **QUIET)
    kf = [b for u, b in fake.submits if u.endswith("/marketing-studio/image")]
    vids = [b for u, b in fake.submits if "image-to-video" in u or "hailuo" in u]
    assert kf and vids
    assert "cartoon" in kf[0]["prompt"].lower() and kf[0]["image_urls"]   # dibuja con tus fotos como referencia
    assert all("cartoon" in b["prompt"].lower() for b in vids)


def test_service_takes_the_style_from_options_or_brief(env):  # noqa: F811
    env.product(n_photos=1)
    est = env.estimate("comercial", {"calidad": "final", "estilo_visual": "animacion_3d"})
    assert est["usd"] > 0
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "comercial",
                                   "options": {"calidad": "realista", "brief": "quiero un video animado tipo caricatura"}})
    assert r.status_code == 400 and "no combina con el estilo" in r.json()["error"]["message"]
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "comercial",
                                   "options": {"calidad": "final", "estilo_visual": "acuarela"}})
    assert r.status_code == 400 and "estilo_visual" in r.json()["error"]["message"]


def test_product_brief_does_not_decide_the_style(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    p.data["brief"] = "Perfume para niñas, caja con monitos y dibujos animados"
    assert looks.apply(p, None) == "realista"                       # describe el producto, no cómo se quiere la pieza


def test_editing_a_piece_keeps_the_style_it_was_made_with(project_dir):
    from vidios.service_kinds import _keep_look

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    assert _keep_look(p, {"id": "var-1", "look": "plastilina"}) == "plastilina"
    assert p.data["look"] == "plastilina"
    q = cfg.load_project("prueba", "final")
    assert _keep_look(q, {"id": "var-2"}) == "realista"            # pieza vieja sin estilo guardado: realista
    assert _keep_look(q, {"id": "var-3", "look": "inventado"}) == "realista"


def test_art_direction_prompt_stays_the_same_for_realistic_and_names_the_style_otherwise(project_dir):
    from types import SimpleNamespace

    from vidios import brief

    seen = []

    class Client:
        class messages:  # noqa: N801
            @staticmethod
            def create(**kw):
                seen.append(kw)
                return SimpleNamespace(content=[SimpleNamespace(text='{"scene": "x"}')])

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "final")
    p.data["brief"] = "En una terraza al atardecer"
    looks.apply(p, None)
    brief.ask_claude(p, "modelo", Client())
    assert seen[-1]["system"] == brief.SYSTEM and "photorealistic" in seen[-1]["system"]
    assert "Visual style" not in seen[-1]["messages"][0]["content"]
    assert "Real-world, photographable" in seen[-1]["messages"][0]["content"]

    class Opts:
        estilo_visual = "plastilina"
        brief = None

    looks.apply(p, Opts())
    brief.ask_claude(p, "modelo", Client())
    assert seen[-1]["system"] == brief.SYSTEM_DRAWN
    assert "Visual style of every image and video" in seen[-1]["messages"][0]["content"]
    assert "photographable" not in seen[-1]["messages"][0]["content"]
