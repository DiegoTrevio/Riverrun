"""Estudio de imagen: ideas, variaciones, clonar estilo, traducir y editar con palabras (vidios/studio.py).

Sin red: Higgsfield simulado (FakeHiggsfield) y Claude simulado (FakeClaude en studio.claude_client)."""

from __future__ import annotations

import json

import pytest
import yaml

from tests.test_service import env  # noqa: F401
from tests.test_vidios import FakeClaude, _fast_cutout, _png  # noqa: F401
from vidios import studio

GROK = "xai/grok-imagine-image-2.0"


@pytest.fixture
def claude(monkeypatch):
    """Scripted Claude for the studio only (QC and art direction stay off: no ANTHROPIC_API_KEY)."""
    fake = FakeClaude([{}])
    monkeypatch.setattr(studio, "has_claude", lambda: True)
    monkeypatch.setattr(studio, "claude_client", lambda: fake)

    def script(*replies):
        fake.reviews, fake.calls = list(replies), 0
        return fake
    return script


def _png_bytes(env, color=(20, 120, 200)):  # noqa: F811
    tmp = env.root / "ref-tmp.png"
    tmp.parent.mkdir(parents=True, exist_ok=True)
    _png(tmp, color=color)
    data = tmp.read_bytes()
    tmp.unlink()
    return data


def _scene_submits(env):  # noqa: F811
    return [b for url, b in env.fake.submits if url.endswith(GROK)]


def _estimate_status(env, kind, options):  # noqa: F811
    return env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": kind, "options": options})


# ----------------------------------------------------------------------------- ideas
def test_ideas_need_claude_and_never_bring_invented_prices(env, monkeypatch):  # noqa: F811
    env.product(n_photos=0)
    est = env.estimate("ideas", {"cantidad": 3})
    assert est["free"] is True and est["blocked"]["code"] == "invalid" and "Claude" in est["blocked"]["message"]

    fake = FakeClaude([{"ideas": [
        {"titulo": "Regalo de aniversario", "angulo": "Para regalar en pareja",
         "pedido": "En una mesa con velas y pétalos de rosa. Un letrero con el precio a un lado.",
         "texto": {"title": "Solo hoy $499", "subtitle": "Un aroma de 100 ml que dura toda la noche", "cta": "Regálalo"}},
        {"titulo": "Sin escena", "pedido": "", "texto": {}},
        "basura",
    ]}])
    monkeypatch.setattr(studio, "has_claude", lambda: True)
    monkeypatch.setattr(studio, "claude_client", lambda: fake)
    assert env.estimate("ideas", {"cantidad": 3})["blocked"] is None     # ideas don't need product photos
    job = env.run("ideas", {"cantidad": 3, "tema": "San Valentín"})
    assert job["status"] == "done", job
    out = job["outputs"][0]
    assert out["kind"] == "json" and out["format"] == "ideas" and job["spent_usd"] == 0
    ideas = json.loads((env.pdir / out["path"]).read_text())["ideas"]
    assert len(ideas) == 1
    idea = ideas[0]
    assert "velas" in idea["pedido"] and "letrero" not in idea["pedido"]       # no signs/prices in the scene
    assert "title" not in idea["texto"]                                         # $499 is not in the product data
    assert idea["texto"]["subtitle"].startswith("Un aroma de 100 ml")           # 100 ml is (specs)
    assert "San Valentín" in fake.seen[0]["messages"][0]["content"]


# ----------------------------------------------------------------------------- variations
def test_variations_real_product_each_format_and_reused_for_free(env):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    opts = {"cantidad": 2, "formato": "9:16"}
    est = env.estimate("variaciones", opts)
    assert est["usd"] == pytest.approx(0.08) and len(est["items"]) == 2
    job = env.run("variaciones", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    scenes = _scene_submits(env)
    assert len(scenes) == 2 and {s["aspect_ratio"] for s in scenes} == {"9:16"}
    assert scenes[0]["prompt"] != scenes[1]["prompt"]                     # a different composition each
    assert all("no products" in s["prompt"] for s in scenes)              # empty scene: the product is the real photo
    formats = [o["format"] for o in job["outputs"]]
    assert len(formats) == 2 and all(f.startswith("var-") for f in formats) and formats[0][:-1] == formats[1][:-1]
    assert job["spent_usd"] == pytest.approx(0.08)

    assert env.estimate("variaciones", opts)["free"] is True             # same brief + format: already made
    more = env.estimate("variaciones", {**opts, "cantidad": 3})
    assert more["usd"] == pytest.approx(0.04)                             # only the third is new
    assert env.estimate("variaciones", {**opts, "nuevas": True})["usd"] == pytest.approx(0.08)
    assert env.estimate("variaciones", {**opts, "brief": "En la playa al amanecer"})["usd"] == pytest.approx(0.08)


def test_variations_validate_options_and_need_the_cutout(env):  # noqa: F811
    env.product(n_photos=1)
    r = _estimate_status(env, "variaciones", {"formato": "3:2"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid"
    assert _estimate_status(env, "variaciones", {"cantidad": 9}).status_code == 400
    assert env.estimate("variaciones", {"cantidad": 1})["blocked"]["code"] == "blocked_cutout"


# ----------------------------------------------------------------------------- clone
def test_clone_style_from_a_reference_without_copying_its_text(env, claude):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    r = env.post(f"{env.purl}/referencias", files={"file": ("me-gusta.png", _png_bytes(env), "image/png")})
    assert r.status_code == 200, r.text
    name = r.json()["name"]
    assert (env.pdir / "estilo" / name).is_file() and not (env.pdir / "refs" / name).exists()
    again = env.post(f"{env.purl}/referencias", files={"file": ("otra.png", _png_bytes(env), "image/png")})
    assert again.json()["name"] == name                                   # same image, same name
    bad = env.post(f"{env.purl}/referencias", files={"file": ("x.png", b"no soy imagen", "image/png")})
    assert bad.status_code == 400

    assert _estimate_status(env, "clonar", {"referencia": "00000000.png"}).status_code == 404
    assert _estimate_status(env, "clonar", {"referencia": "../refs/x.png"}).status_code == 400
    opts = {"referencia": name, "cantidad": 1, "formato": "1:1", "brief": "Que se vea fresco"}
    est = env.estimate("clonar", opts)
    assert est["usd"] == pytest.approx(0.04) and est["blocked"] is None

    fake = claude({"estilo": "A white marble countertop by a sunny window, soft morning light from the left, "
                             "eucalyptus sprigs. A neon sign reads OPEN.", "resumen_es": "Mármol blanco junto a la ventana"})
    job = env.run("clonar", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    prompt = _scene_submits(env)[-1]["prompt"]
    assert "marble countertop" in prompt and "neon sign" not in prompt and "OPEN" not in prompt
    assert fake.calls == 1 and fake.seen[0]["messages"][0]["content"][0]["type"] == "image"
    assert job["outputs"][0]["format"].startswith("clon-")
    assert env.estimate("clonar", opts)["free"] is True                   # described once, made once


# ----------------------------------------------------------------------------- translate
def test_translate_designs_for_free_and_keep_every_figure(env, claude):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    made = env.run("disenos", {"plantillas": ["post-feed"]}, budget=1)
    assert made["status"] == "done", made
    before = len(env.fake.submits)
    assert env.estimate("traducir", {"idioma": "en"})["free"] is True
    assert _estimate_status(env, "traducir", {"idioma": "xx"}).status_code == 400

    claude({"copy.title": "Noir, intense at night", "copy.subtitle": "Amber and vanilla for your nights.",
            "copy.cta": "Buy now", "copy.specs.0.label": "Content", "copy.specs.0.value": "200 ml"})
    job = env.run("traducir", {"idioma": "en", "plantillas": ["post-feed"]})
    assert job["status"] == "done", job
    assert len(env.fake.submits) == before and job["spent_usd"] == 0          # no Higgsfield
    out = job["outputs"][0]
    assert out["path"] == "output/traducciones/en/post-feed.png" and out["format"] == "post-feed-en"
    assert any("sin traducir 1" in line for line in job["log"])                # 100 ml → 200 ml was refused
    cache = next((env.pdir / "output" / "estudio").glob("traduccion-en-*.json"))
    saved = json.loads(cache.read_text())
    assert saved["copy.title"] == "Noir, intense at night" and saved["copy.specs.0.value"] == "100 ml"
    assert "copy.price" not in saved                                            # prices are never sent
    assert (env.pdir / "output" / "designs" / "post-feed.png").exists()         # the Spanish design stays


# ----------------------------------------------------------------------------- edit with words
def test_edit_title_for_free_refuse_invented_figures_and_change_scene(env, claude):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    assert env.run("disenos", {"plantillas": ["post-feed"]}, budget=1)["status"] == "done"
    est = env.estimate("editar", {"pieza": "post-feed", "instruccion": "cambia el título"})
    assert est["usd"] == pytest.approx(0.04) and est["blocked"] is None        # at most one new scene
    before = len(env.fake.submits)

    claude({"texto": {"title": "Nueva colección", "subtitle": "Ahora 30% menos"}, "color_titulo": "accent",
            "escena": ""})
    job = env.run("editar", {"pieza": "post-feed", "instruccion": "pon el título Nueva colección en color de acento"},
                  budget=est["worst_usd"])
    assert job["status"] == "done", job
    assert len(env.fake.submits) == before and job["spent_usd"] == 0
    assert any("subtitle" in line for line in job["log"])                      # 30% is not in the product data
    ov = yaml.safe_load((env.pdir / "project.yaml").read_text())["design_overrides"]["post-feed"]
    assert ov["copy"] == {"title": "Nueva colección"} and ov["title_color"] == "accent"
    assert job["outputs"][0]["path"] == "output/designs/post-feed.png"
    r = env.put(env.purl, json={"title": "Perfume Noir", "subject_type": "perfume"})
    assert r.status_code == 200                                                # editing the product keeps the edit
    assert "design_overrides" in yaml.safe_load((env.pdir / "project.yaml").read_text())

    claude({"texto": {}, "color_titulo": "", "escena": "a white marble surface with soft daylight"})
    job = env.run("editar", {"pieza": "post-feed", "instruccion": "fondo de mármol blanco"}, budget=est["worst_usd"])
    assert job["status"] == "done", job
    assert "white marble" in _scene_submits(env)[-1]["prompt"] and job["spent_usd"] == pytest.approx(0.04)

    claude({"texto": {}, "color_titulo": "", "escena": ""})
    job = env.run("editar", {"pieza": "post-feed", "instruccion": "hazlo bonito"}, budget=est["worst_usd"])
    assert job["status"] == "error" and job["error"]["code"] == "invalid"

    assert _estimate_status(env, "editar", {"pieza": "no-existe", "instruccion": "algo"}).status_code == 404


def test_edit_a_variation_keeps_its_own_look(env, claude):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    job = env.run("variaciones", {"cantidad": 1, "formato": "1:1", "brief": "Sobre arena en la playa"}, budget=1)
    assert job["status"] == "done", job
    piece = job["outputs"][0]["format"]
    claude({"texto": {"title": "x"}, "color_titulo": "", "escena": "add a few small seashells"})
    edited = env.run("editar", {"pieza": piece, "instruccion": "agrega conchitas"}, budget=1)
    assert edited["status"] == "done", edited
    prompt = _scene_submits(env)[-1]["prompt"]
    assert "seashells" in prompt and "playa" in prompt                         # the variation's brief, not the product's
    assert edited["outputs"][0]["format"] == piece


def test_clone_in_a_chosen_style_and_edit_keeps_that_style(env, claude):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    name = env.post(f"{env.purl}/referencias", files={"file": ("me-gusta.png", _png_bytes(env), "image/png")}).json()["name"]
    opts = {"referencia": name, "cantidad": 1, "formato": "1:1", "estilo_visual": "caricatura"}
    claude({"estilo": "A white marble countertop by a sunny window, eucalyptus sprigs.", "resumen_es": "Mármol blanco"})
    real = env.estimate("clonar", {**opts, "estilo_visual": "realista"})
    job = env.run("clonar", opts, budget=1)
    assert job["status"] == "done", job
    prompt = env.fake.submits[-1][1]["prompt"]
    assert "marble countertop" in prompt and "2D cartoon" in prompt                # la referencia, en el estilo pedido
    assert "EMPTY scene" not in prompt              # se dibuja el producto en el estilo, no se pega la foto real
    assert real["free"] is False                                                  # otro estilo = otra imagen

    piece = job["outputs"][0]["format"]
    claude({"texto": {"title": "x"}, "color_titulo": "", "escena": "add a few lemons"})
    edited = env.run("editar", {"pieza": piece, "instruccion": "agrega limones"}, budget=1)
    assert edited["status"] == "done", edited
    last = env.fake.submits[-1][1]["prompt"]
    assert "lemons" in last and "2D cartoon" in last                              # la edición no la vuelve foto


# ----------------------------------------------------------------------------- never invent (review)
def test_guards_keep_figures_as_written_and_block_invented_offers(env, claude):  # noqa: F811
    assert studio.numbers_in("1.5 kg") != studio.numbers_in("15 kg")
    assert studio.numbers_in("$11.99") != studio.numbers_in("$1,199")
    assert studio.without_figures("Warm wood table. A poster says 50 OFF. Soft light.") == "Warm wood table. Soft light."
    env.product(n_photos=0)
    project = env.service.ws.load(env.acc, env.pid)
    assert studio.invented_claim(project, "Envío gratis hoy") and studio.invented_claim(project, "Llévalo 2x1")
    assert not studio.invented_claim(project, "Contenido de 100 ml") and not studio.invented_claim(project, "Ámbar y vainilla")

    fake = claude({"ideas": [
        {"titulo": "Dos por uno", "pedido": "Dos frascos juntos, promoción 2x1 en la mesa", "texto": {"title": "Noir"}},
        {"titulo": "Noche", "angulo": "El mejor del mundo", "pedido": "Sobre mármol negro de noche",
         "texto": {"title": "Envío gratis hoy", "cta": "Compra"}},
    ]})
    job = env.run("ideas", {"cantidad": 2})
    assert job["status"] == "done", job
    assert fake.calls == 1
    ideas = json.loads((env.pdir / job["outputs"][0]["path"]).read_text())["ideas"]
    assert [i["titulo"] for i in ideas] == ["Noche"]                            # the 2x1 scene is dropped
    assert ideas[0]["texto"] == {"cta": "Compra"} and ideas[0]["angulo"] == ""


def test_edit_refuses_offers_without_digits_and_damaged_piece_log_is_set_aside(env, claude):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    assert env.run("disenos", {"plantillas": ["post-feed"]}, budget=1)["status"] == "done"
    claude({"texto": {"cta": "Gratis hoy"}, "color_titulo": "", "escena": ""})
    job = env.run("editar", {"pieza": "post-feed", "instruccion": "pon que es gratis"}, budget=1)
    assert job["status"] == "error" and job["error"]["code"] == "invalid"       # refused, so nothing changed
    assert any("cta" in line for line in job["log"])

    piezas = env.pdir / "output" / "estudio" / "piezas.json"
    piezas.parent.mkdir(parents=True, exist_ok=True)
    piezas.write_text("{roto")
    job = env.run("variaciones", {"cantidad": 1, "formato": "1:1"}, budget=1)
    assert job["status"] == "done", job
    assert list(piezas.parent.glob("piezas.danado-*.json")) and json.loads(piezas.read_text())["jobs"]
