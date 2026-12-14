"""Higgsfield extras: video models to choose in the video studio (modelo_video), Genjutsu Restyle (video_estilo),
Genjutsu Light and a presenter in «mover», and the Z-Image Turbo / Recraft 4.1 scene models (brand colors).
Higgsfield is simulated; ffmpeg is real."""

from __future__ import annotations

import pytest
import yaml

from tests.test_service import Env, env  # noqa: F401
from tests.test_video_studio import GUION
from tests.test_video_tools import _clip, clip5, estimate_raw, submits, upload_ref  # noqa: F401
from tests.test_vidios import FakeHiggsfield, needs_ffmpeg, tiny_mp4  # noqa: F401
from vidios import prompts
from vidios.config import ROOT
from vidios.video_tools import probe

pytestmark = needs_ffmpeg
ANIME = {"id": "c2143317-f28d-4c3c-a0b8-39bd547e08a7", "name": "Cel-Shaded CG Anime", "preview_url": "https://x/a.png"}


def settings():
    return yaml.safe_load((ROOT / "config" / "settings.yaml").read_text(encoding="utf-8"))


@pytest.fixture(scope="session")
def clip16(tmp_path_factory):
    """16 s, 720x1280: longer than what Genjutsu Light processes (15 s)."""
    return _clip(tmp_path_factory, "clip16", "720x1280", 16)


# ----------------------------------------------------------------------------- catalog
def test_new_models_are_documented_and_their_payloads_pass_the_schema():
    st = settings()
    models, tools, images = st["models"], st["video_tools"], st["image_models"]
    for key, path in (("minimax-h3-ref", "minimax/h3/reference-to-video"),
                      ("minimax-h3-i2v", "minimax/h3/image-to-video"),
                      ("pixverse-6-i2v", "pixverse/v6/image-to-video")):
        assert models[key]["path"] == path and models[key]["studio_role"]
    assert tools["estilo"]["path"] == "higgsfield/genjutsu/restyle/v1.0" and tools["estilo"]["price_verified"]
    assert tools["mover_ligero"]["path"] == "higgsfield/genjutsu-light/motion-transfer/v1.0"
    assert tools["mover_ligero"]["max_source_seconds"] == 15
    assert images["z-image-turbo"]["path"] == "z-image/turbo"
    assert images["recraft-4-1"]["path"] == "recraft/v4.1/text-to-image"
    # every model the business can pick in the studio has a known role and a price
    roles = {m.get("studio_role") for m in models.values() if isinstance(m, dict)}
    assert roles - {None} == {"referencias", "primer_cuadro"}
    for key, m in models.items():
        if m.get("studio_role"):
            assert m.get("price_per_second_usd"), key


def test_recraft_gets_the_brand_palette_and_nothing_else_does():
    st = settings()

    class P:
        data = {"brand": {"colors": {"primary": "#e3b341", "on_primary": "#111", "accent": "#E3B341", "x": "rojo"}}}
        settings = st

    recraft = st["image_models"]["recraft-4-1"]
    payload = prompts.build_image_payload(P, recraft, "empty marble table", [], "4:5")
    assert payload["colors"] == [{"rgb": [227, 179, 65]}, {"rgb": [17, 17, 17]}]      # repeats and non-colors left out
    assert payload["resolution"] == "1k" and payload["aspect_ratio"] == "4:5"
    prompts.validate_payload("recraft-4-1", recraft, payload)
    grok = prompts.build_image_payload(P, st["image_models"]["grok-image-2"], "x", [], "4:5")
    assert "colors" not in grok
    P.data = {"brand": {}}
    assert "colors" not in prompts.build_image_payload(P, recraft, "x", [], "1:1")


# ----------------------------------------------------------------------------- modelo_video in the video studio
def test_cheap_photo_model_pixverse_follows_the_photo_and_keeps_sound(env, clip5):
    env.fake.video_bytes = clip5
    names = env.product(n_photos=2)
    opts = {"guion": GUION, "duracion": 6, "foto": names[0], "modelo_video": "pixverse-6-i2v"}
    est = env.estimate("video_guion", opts)
    assert est["blocked"] is None and est["usd"] == pytest.approx(6 * 0.06, abs=0.01)
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "pixverse")
    assert url.endswith("pixverse/v6/image-to-video")
    assert body["generate_audio"] is True and "aspect_ratio" not in body and body["duration"] == 6
    assert set(body) <= set(settings()["models"]["pixverse-6-i2v"]["allowed_fields"])
    assert not submits(env, "seedance-2.5/image-to-video")


def test_minimax_without_sound_only_for_videos_without_voice(env, clip5):
    env.fake.video_bytes = clip5
    env.product(n_photos=2)
    base = {"guion": GUION, "duracion": 10, "modelo_video": "minimax-h3-ref"}
    talk = env.estimate("video_guion", base)
    assert "no hace voz" in talk["blocked"]["message"]
    long = env.estimate("video_guion", {**base, "voz": "sin_voz", "duracion": 20})
    assert "de 5 a 15 segundos" in long["blocked"]["message"]
    opts = {**base, "voz": "sin_voz"}
    est = env.estimate("video_guion", opts)
    assert est["blocked"] is None and est["usd"] == pytest.approx(10 * 0.065, abs=0.01)
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "minimax/h3")
    assert url.endswith("minimax/h3/reference-to-video") and len(body["image_urls"]) == 2
    assert "resolution" not in body and "generate_audio" not in body and body["aspect_ratio"] == "9:16"


def test_kling_o3_gets_sound_on_and_a_wrong_role_is_refused(env, clip5):
    env.fake.video_bytes = clip5
    names = env.product(n_photos=1)
    opts = {"guion": GUION, "duracion": 6, "modelo_video": "kling-o3-ref"}
    job = env.run("video_guion", opts, budget=env.estimate("video_guion", opts)["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "kling-video/o3")
    assert body["sound"] == "on" and body["mode"] == "pro"
    wrong = estimate_raw(env, "video_guion", {"guion": GUION, "duracion": 6, "modelo_video": "pixverse-6-i2v"})
    assert wrong.status_code == 400 and "modelo_video: para un video con tu producto" in wrong.text
    photo = env.estimate("video_guion", {"guion": GUION, "duracion": 7, "foto": names[0],
                                         "modelo_video": "hailuo-2.3-i2v", "voz": "sin_voz"})
    assert "6 o 10 segundos" in photo["blocked"]["message"]
    both = estimate_raw(env, "video_guion", {"guion": GUION, "cine": {}, "modelo_video": "kling-o3-ref"})
    assert both.status_code == 400 and "modo cine" in both.text


def test_a_variation_can_change_the_model(env, clip5):
    env.fake.video_bytes = clip5
    env.product(n_photos=1)
    opts = {"guion": GUION, "duracion": 6}
    first = env.run("video_guion", opts, budget=env.estimate("video_guion", opts)["worst_usd"])
    vid = first["outputs"][0]["copy"]["video_id"]
    var = {"video": vid, "guion": GUION, "modelo_video": "kling-o3-ref"}
    job = env.run("video_variaciones", var, budget=env.estimate("video_variaciones", var)["worst_usd"])
    assert job["status"] == "done", job
    assert len(submits(env, "kling-video/o3")) == 1


def test_varying_a_photo_video_made_with_a_photo_model_keeps_working(env, clip5):
    names = env.product(n_photos=1)
    env.fake.video_bytes = clip5
    opts = {"guion": GUION, "duracion": 6, "foto": names[0], "modelo_video": "wan-3-i2v"}
    job = env.run("video_guion", opts, budget=env.estimate("video_guion", opts)["worst_usd"])
    assert job["status"] == "done", job
    vid = job["outputs"][0]["copy"]["video_id"]
    var = env.estimate("video_variaciones", {"video": vid, "guion": GUION})
    assert var["blocked"] is None                           # the photo model is not inherited without the photo


# ----------------------------------------------------------------------------- video_estilo (Genjutsu Restyle)
def test_restyle_looks_the_preset_up_once_and_charges_the_published_price(env, clip5):
    env.product(n_photos=1)
    env.fake.restyle_presets = [ANIME, {"id": "x", "name": "Comic 3D"}]
    name = upload_ref(env, clip5)
    opts = {"referencia": name, "estilo": "anime", "instruccion": "que el precio de $999 no salga"}
    est = env.estimate("video_estilo", opts)
    assert est["blocked"] is None and est["usd"] == pytest.approx(5 * 0.681, abs=0.01)
    assert env.fake.restyle_gets == 0                       # estimating never calls Higgsfield
    job = env.run("video_estilo", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "genjutsu/restyle")
    assert body["preset_id"] == ANIME["id"] and body["resolution"] == "720p"
    assert "image_urls" not in body and "$999" not in body["prompt"]
    assert set(body) <= {"video_url", "preset_id", "image_urls", "prompt", "resolution"}
    assert job["outputs"][0]["copy"]["herramienta"] == "estilo"
    job2 = env.run("video_estilo", {"referencia": name, "estilo": "anime"}, budget=est["worst_usd"])
    assert job2["status"] == "done" and env.fake.restyle_gets == 1    # the catalog is cached


def test_restyle_unknown_or_vanished_style_spends_nothing(env, clip5):
    env.product(n_photos=1)
    name = upload_ref(env, clip5)
    bad = estimate_raw(env, "video_estilo", {"referencia": name, "estilo": "acuarela_magica"})
    assert bad.status_code == 400 and "estilo: usa anime" in bad.text
    env.fake.restyle_presets = []                           # Higgsfield removed it
    job = env.run("video_estilo", {"referencia": name, "estilo": "anime"}, budget=5)
    assert job["status"] == "error" and "ya no está disponible" in job["error"]["message"]
    assert not submits(env, "genjutsu") and job["spent_usd"] == 0


# ----------------------------------------------------------------------------- video_mover: económico y presentador
def test_cheap_motion_uses_genjutsu_light_and_bills_only_15_seconds(env, clip16):
    env.product(n_photos=1)
    name = upload_ref(env, clip16)
    opts = {"referencia": name, "economico": True}
    est = env.estimate("video_mover", opts)
    assert est["usd"] == pytest.approx(15 * 0.1471, abs=0.01)
    assert any("primeros 15 s" in i["what"] for i in est["items"])
    job = env.run("video_mover", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "genjutsu-light/motion-transfer")
    assert set(body) <= {"video_url", "image_urls", "prompt", "resolution"} and body["image_urls"]
    run_dir = next((env.pdir / "output").rglob("fuente-15s.mp4"))   # only the 15 s that were estimated are sent
    assert probe(run_dir)["seconds"] == pytest.approx(15, abs=0.2)


def test_a_presenter_does_the_moves_of_a_trend_video(env, clip5):
    env.product(n_photos=2)
    name = upload_ref(env, clip5)
    opts = {"referencia": name, "presentador": "valeria", "economico": True}
    est = env.estimate("video_mover", opts)
    assert any("retrato de Valeria" in i["what"] for i in est["items"])
    job = env.run("video_mover", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "genjutsu-light/motion-transfer")
    assert len(body["image_urls"]) == 3                     # the presenter's portrait first, then the 2 photos
    assert body["prompt"].startswith("The person shown in @Image1 performs exactly the motion")
    assert "@Image2, @Image3" in body["prompt"]
    nobody = estimate_raw(env, "video_mover", {"referencia": name, "presentador": "nadie"})
    assert nobody.status_code == 400 and "presentador: usa" in nobody.text


# ----------------------------------------------------------------------------- new scene models
@pytest.mark.parametrize("key,path,unit", [("z-image-turbo", "/z-image/turbo", 0.015),
                                           ("recraft-4-1", "/recraft/v4.1/text-to-image", 0.035)])
def test_variations_with_the_new_scene_models(env, key, path, unit):
    env.product(n_photos=1)
    env.put(f"/cuentas/{env.acc}/marca", json={"name": "Casa Noir", "colors": {"primary": "#e3b341"}})
    env.approve_cutout()
    opts = {"cantidad": 1, "formato": "1:1", "modelo_escena": key}
    est = env.estimate("variaciones", opts)
    assert est["blocked"] is None and est["usd"] == pytest.approx(unit, abs=0.006)
    job = env.run("variaciones", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = [(u, b) for u, b in env.fake.submits if u.endswith(path)]
    assert len(body["prompt"]) <= int(settings()["image_models"][key].get("prompt_max_chars") or 5000)
    if key == "recraft-4-1":
        assert body["colors"] == [{"rgb": [227, 179, 65]}]
