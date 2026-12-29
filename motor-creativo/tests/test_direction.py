"""Dirección creativa (lo que pide el cliente), realismo de los prompts, nivel realista y Publicidad aparte.

Sin red: Claude y Higgsfield simulados."""

from __future__ import annotations

import pytest

from tests.test_service import env  # noqa: F401
from tests.test_vidios import FakeClaude, _fast_cutout, _product_project, project_dir  # noqa: F401
from vidios import brief
from vidios import config as cfg
from vidios import prompts

BRIEF = "En una terraza al atardecer, para Día de las Madres, ambiente cálido con flores"
DIRECTION = {
    "environment": "a sunlit stone terrace with potted bougainvillea and a linen tablecloth",
    "light": "low golden-hour sun from the left, warm 3200K, long soft shadows",
    "mood": "warm, tender and celebratory, gentle film grade",
    "props": "a small bouquet of pink peonies and a ceramic vase",
    "palette": "soft pinks, warm cream and terracotta",
    "avoid": "cold blue light, night scenes",
    "summary_es": "Terraza cálida al atardecer con flores para Día de las Madres",
    "inventado": "se descarta",
}


def _project(project_dir, text=BRIEF):  # noqa: F811
    _product_project(project_dir, "perfume", brief=text)
    return cfg.load_project("prueba")


def _set_job(p, job_id):
    from vidios.images import image_jobs

    return next(j for j in image_jobs(p, designs=[]) if j["id"] == job_id)


# ----------------------------------------------------------------------------- direction
def test_direction_from_claude_drives_every_prompt(project_dir):  # noqa: F811
    p = _project(project_dir)
    fake = FakeClaude([DIRECTION])
    got = brief.ensure_direction(p, log=lambda s: None, client=fake)
    assert got["environment"].startswith("a sunlit stone terrace") and "inventado" not in got
    assert BRIEF in fake.seen[0]["messages"][0]["content"]          # the brief reaches Claude as written
    assert brief.ensure_direction(p, log=lambda s: None, client=FakeClaude([{}])) == got   # cached by brief

    hero = prompts.build_scene_prompt(p, _set_job(p, "01-hero"))
    assert "sunlit stone terrace" in hero and "golden-hour" in hero and "peonies" in hero
    assert "keep every prop out of the clear product area" in hero and "Avoid: cold blue light" in hero
    assert "Surfaces keep their natural texture" in hero            # fotos y escenas: en positivo, sin lista de prohibiciones

    photo = prompts.build_image_prompt(p, _set_job(p, "03-lifestyle"), "perfume bottle", 2)
    assert "Setting: a sunlit stone terrace" in photo and "Mood: warm, tender" in photo
    assert "Camera: 35mm prime at f/2" in photo and "full-frame camera" in photo

    shot = p.shots()[0]
    video = prompts.build_prompt(p, shot, "perfume bottle", 2)
    assert "Lighting: low golden-hour sun" in video and "Art direction:" in video
    assert "180-degree shutter" in video and "Avoid: cold blue light" in video


def test_catalog_photo_ignores_the_brief(project_dir):  # noqa: F811
    p = _project(project_dir)
    brief.ensure_direction(p, log=lambda s: None, client=FakeClaude([DIRECTION]))
    catalog = _set_job(p, "06-catalogo")
    text = prompts.build_scene_prompt(p, catalog)
    assert "terrace" not in text and "peonies" not in text
    assert brief.take_key(p, catalog) == "" and brief.take_key(p, _set_job(p, "01-hero")) == brief.brief_hash(p)


def test_without_claude_the_brief_goes_as_a_note(project_dir):  # noqa: F811
    p = _project(project_dir)
    logs = []
    got = brief.ensure_direction(p, log=logs.append)                # no ANTHROPIC_API_KEY in tests
    assert got["notes"].endswith(BRIEF) and "never draw its text, prices or logos" in got["notes"]
    assert BRIEF in prompts.build_scene_prompt(p, _set_job(p, "01-hero"))
    assert any("dirección creativa" in line for line in logs)


def test_claude_output_is_capped_and_bad_json_falls_back(project_dir):  # noqa: F811
    p = _project(project_dir)
    long = {"environment": "x " * 400, "light": "", "summary_es": "ok"}
    got = brief.ensure_direction(p, log=lambda s: None, client=FakeClaude([long]))
    assert len(got["environment"]) <= brief.MAX_FIELD_CHARS and "light" not in got

    class Broken:
        def __init__(self):
            self.messages = self

        def create(self, **kw):
            raise RuntimeError("sin servicio")

    p2 = _project(project_dir, "Fondo de playa con arena blanca")
    logs = []
    assert "notes" in brief.ensure_direction(p2, log=logs.append, client=Broken())
    assert any("no pude preparar" in line for line in logs)
    # a failure is not cached: the next run asks Claude again and keeps its answer
    assert brief.ensure_direction(p2, log=lambda s: None, client=FakeClaude([DIRECTION]))["mood"].startswith("warm")


def test_prices_and_written_things_never_reach_the_prompt(project_dir):  # noqa: F811
    text = "Playa al atardecer con arena blanca. Pon un letrero con el precio de $899 y 20% de descuento."
    p = _project(project_dir, text)
    note = brief.ensure_direction(p, log=lambda s: None)["notes"]
    assert "Playa al atardecer" in note and "899" not in note and "letrero" not in note and "%" not in note
    dirty = {**DIRECTION, "props": "a wooden sign reading SALE. A straw hat on the sand", "environment": "beach at $99"}
    got = brief.ensure_direction(_project(project_dir, text + " v2"), log=lambda s: None, client=FakeClaude([dirty]))
    assert got["props"] == "A straw hat on the sand" and "$" not in got["environment"]


def test_no_brief_changes_nothing(project_dir):  # noqa: F811
    p = _project(project_dir, "")
    assert brief.ensure_direction(p, log=lambda s: None) == {} and brief.brief_hash(p) == ""
    assert brief.is_current(p, {}) and brief.is_current(p, {"direction": ""})
    assert not brief.is_current(_project(project_dir), {"direction": ""})   # brief added → old pieces are pending


# ----------------------------------------------------------------------------- service: brief, staleness, tiers
def test_brief_in_product_and_job_marks_pieces_pending(env):  # noqa: F811
    env.product(n_photos=1, brief=BRIEF)
    data = cfg.load_yaml(env.pdir / "project.yaml")
    assert data["brief"] == BRIEF
    env.approve_cutout()
    est = env.estimate("imagenes")
    job = env.run("imagenes", budget=est["worst_usd"])
    assert job["status"] == "done", job
    assert (env.pdir / "output" / "direccion.json").is_file()
    assert env.estimate("imagenes")["free"] is True                 # everything made for this brief

    other = env.estimate("imagenes", {"brief": "Fondo de playa con arena blanca"})
    whats = {i["what"] for i in other["items"]}
    assert other["usd"] > 0 and "foto 01-hero" in whats
    assert "foto 06-catalogo" not in whats                          # catalog keeps its clean background
    assert env.estimate("imagenes")["free"] is True                 # a job's brief never changes the product

    env.product(n_photos=0, brief="Fondo de playa con arena blanca")
    assert env.estimate("imagenes")["usd"] == other["usd"]
    again = env.run("imagenes", budget=other["worst_usd"])
    assert again["status"] == "done" and again["spent_usd"] == pytest.approx(other["usd"], abs=0.01)
    assert env.estimate("imagenes")["free"] is True
    from vidios.images import images_state

    p = env.service.ws.load(env.acc, env.pid)
    st = images_state(p)
    hero = st.shot("01-hero")["takes"]
    assert len(hero) == 1 and brief.is_current(p, hero[0])     # old takes never compete with the new one


def test_ad_backgrounds_follow_the_brief(env):  # noqa: F811
    env.product(n_photos=1, brief=BRIEF)
    env.approve_cutout()
    opts = {"plataformas": ["meta"], "objetivo": "whatsapp"}
    est = env.estimate("anuncios", opts)
    assert env.run("anuncios", opts, budget=est["worst_usd"])["status"] == "done"
    assert env.estimate("anuncios", opts)["free"] is True
    changed = env.estimate("anuncios", {**opts, "brief": "Fondo de playa con arena blanca"})
    assert changed["usd"] == pytest.approx(est["usd"], abs=0.01)    # same backgrounds again, for the new brief


def test_brief_is_validated(env):  # noqa: F811
    r = env.put(env.purl, json={"title": "X", "brief": "a" * 1501})
    assert r.status_code == 400
    env.product(n_photos=1)
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "imagenes",
                                   "options": {"brief": "b" * 1501}})
    assert r.status_code == 400


def test_realista_tier_uses_seedance_from_the_real_product(env):  # noqa: F811
    env.product(n_photos=1)
    est = env.estimate("comercial", {"calidad": "realista"})
    assert est["blocked"]["code"] == "blocked_cutout"              # the first frame needs the approved cut-out
    env.approve_cutout()
    est = env.estimate("comercial", {"calidad": "realista"})
    final = env.estimate("comercial", {"calidad": "final"})
    assert est["blocked"] is None and est["usd"] > final["usd"]     # same per second + one scene per shot

    p = env.service.ws.load(env.acc, env.pid, "realista")
    assert p.model_key == "seedance-2.5-i2v" and prompts.first_frame_needed(p)
    shot = p.shots()[0]
    payload = prompts.build_payload(p, shot, "prompt", [], keyframe_url="https://cdn.example/frame.png")
    assert payload["image_url"] == "https://cdn.example/frame.png" and "image_urls" not in payload
    prompts.validate_payload(p.model_key, p.model, payload)        # matches the documented schema


def test_grok_scene_payload_matches_its_schema(project_dir):  # noqa: F811
    p = _project(project_dir, "")
    key, model = prompts.scene_model(p)
    assert key == "grok-image-2"
    payload = prompts.build_image_payload(p, model, "scene", [], "4:5")
    assert payload["aspect_ratio"] == "3:4" and payload["resolution"] == "2k" and payload["quality"] == "medium"
    prompts.validate_payload(key, model, payload)


# ----------------------------------------------------------------------------- Publicidad is its own section
def test_ad_formats_are_not_designs(env):  # noqa: F811
    env.product(n_photos=1)
    env.approve_cutout()
    for name in ("meta-feed", "tiktok", "google-rectangulo", "ad-cuadrado"):
        r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "disenos",
                                       "options": {"plantillas": [name]}})
        assert r.status_code == 400 and "Publicidad" in r.json()["error"]["message"], name
    assert env.estimate("disenos", {"plantillas": ["post-feed"]})["usd"] > 0
    assert env.estimate("anuncios", {"plataformas": ["google"]})["usd"] > 0


@pytest.mark.parametrize("name", ["meta-feed", "meta-cuadrado", "meta-historia", "tiktok", "google-horizontal",
                                  "google-cuadrado", "google-rectangulo", "ad-cuadrado", "cierre-video"])
def test_every_ad_template_is_marked(name):
    assert cfg.load_named("designs", name).get("section") == "publicidad"


def test_platform_formats_are_all_in_publicidad():
    ads = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")["ads"]
    for platform in ads["platforms"].values():
        for name in platform["formats"]:
            assert cfg.load_named("designs", name).get("section") == "publicidad", name
