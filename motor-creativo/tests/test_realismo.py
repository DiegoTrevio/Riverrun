"""Videos fieles al producto real: ancla doble, movimiento seguro, revisión gratis de fidelidad, vista previa de
cuadros, realista 1080p y Kling O3 de respaldo (vidios/anchors.py)."""

from __future__ import annotations

import subprocess

import pytest

from tests.test_service import env  # noqa: F401
from tests.test_vidios import (FakeHiggsfield, _fast_cutout, _product_project, make_client,  # noqa: F401
                               needs_ffmpeg, project_dir, tiny_mp4)
from vidios import anchors
from vidios import config as cfg
from vidios import prompts
from vidios.pipeline import generate, load_state

QUIET = {"log": lambda s: None, "sleep": lambda s: None}


# ---------------------------------------------------------------------------- niveles
def test_realista_tiers_anchor_both_ends_and_cost_by_resolution(project_dir):
    _product_project(project_dir, "perfume")
    real = cfg.load_project("prueba", "realista")
    hd = cfg.load_project("prueba", "realista_hd")
    kling = cfg.load_project("prueba", "realista_kling")
    assert anchors.anchors_on(real) and anchors.anchors_on(hd) and anchors.anchors_on(kling)
    assert hd.fmt["resolution"] == "1080p" and hd.price_per_second > real.price_per_second
    assert kling.model_key == "kling-o3-ref" and prompts.composite_first_frame(kling)
    assert not anchors.anchors_on(cfg.load_project("prueba", "final"))
    assert not anchors.anchors_on(cfg.load_project("prueba", "economico"))       # hailuo: sin último cuadro


# ---------------------------------------------------------------------------- movimiento seguro
def test_safe_motion_turns_orbits_into_push_in_and_caps_duration(project_dir):
    _product_project(project_dir, "perfume", shots={"01-revelacion": {"duration": 9}})
    real = cfg.load_project("prueba", "realista")
    shots = {s["id"]: s for s in real.shots()}
    orbit = shots["03-orbita"]
    assert "orbit" not in orbit["camera"] and "push-in" in orbit["camera"]
    assert "circles" not in prompts.pick(real, orbit["action"])               # la cámara ya no gira en la acción
    assert "giro" in orbit["safe_note"]
    assert shots["01-revelacion"]["duration"] == 6 and "6 s" in shots["01-revelacion"]["safe_note"]
    text = prompts.build_prompt(real, orbit, "bottle", 0, has_keyframe=True)
    assert "never show sides of it that are not visible" in text
    # sin movimiento seguro (final) la toma queda como se pidió
    final = {s["id"]: s for s in cfg.load_project("prueba", "final").shots()}
    assert "orbit" in final["03-orbita"]["camera"] and final["01-revelacion"]["duration"] == 9


def test_kling_with_photos_of_other_sides_keeps_the_orbit(project_dir):
    _product_project(project_dir, "perfume")                 # el proyecto de prueba trae 3 fotos (frente, lado, atrás)
    kling = cfg.load_project("prueba", "realista_kling")
    orbit = next(s for s in kling.shots() if s["id"] == "03-orbita")
    assert "orbit" in orbit["camera"] and "safe_note" not in orbit
    assert "never show sides" not in prompts.build_prompt(kling, orbit, "bottle", 3, has_keyframe=True)


# ---------------------------------------------------------------------------- ancla doble
def test_end_move_follows_the_camera(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "realista")
    assert anchors.end_move(p, {"camera": "slow dolly push-in"}) == {"zoom": 1.12, "shift": [0.0, 0.0]}
    assert anchors.end_move(p, {"camera": "the camera pulls back to reveal"}) is None
    side = anchors.end_move(p, {"camera": "the camera slides slowly sideways"})
    assert side["shift"][0] > 0 and side["zoom"] < 1.12
    assert anchors.end_move(p, {"camera": "x", "end_frame": "none"}) is None
    assert anchors.end_move(p, {"camera": "x", "end_frame": {"zoom": 1.3}})["zoom"] == 1.3


def test_crop_window_stays_inside_the_frame():
    win = anchors.crop_window((0.0, 0.0, 0.1, 0.1), {"zoom": 1.25, "shift": [-0.5, -0.5]})
    assert win[0] == 0.0 and win[1] == 0.0 and win[2] == pytest.approx(0.8)
    win = anchors.crop_window((0.9, 0.9, 0.1, 0.1), {"zoom": 1.25, "shift": [0, 0]})
    assert win[0] + win[2] == pytest.approx(1.0) and win[1] + win[3] == pytest.approx(1.0)
    rel = anchors.in_window((0.4, 0.4, 0.2, 0.2), (0.25, 0.25, 0.5, 0.5))
    assert rel == pytest.approx((0.3, 0.3, 0.4, 0.4))


def test_make_end_frame_is_a_closer_view_of_the_same_frame(tmp_path):
    from PIL import Image, ImageDraw

    first = tmp_path / "f.png"
    img = Image.new("RGB", (400, 600), (20, 20, 20))
    ImageDraw.Draw(img).rectangle((150, 250, 250, 450), fill=(200, 120, 40))
    img.save(first)
    rect = (0.375, 0.4167, 0.25, 0.3333)
    out, win = anchors.make_end_frame(first, rect, {"zoom": 1.25, "shift": [0, 0]}, tmp_path / "fin.png")
    end = Image.open(out)
    assert end.size == (400, 600) and win[2] == pytest.approx(0.8)
    assert end.getpixel((200, 300))[0] > 150                                   # el producto sigue al centro, más grande
    same = anchors.similarity(anchors._gray(img, rect), anchors._gray(end, anchors.in_window(rect, win)))
    assert same > 0.9


def test_similarity_detects_a_changed_product():
    from PIL import Image, ImageDraw

    a = Image.new("RGB", (100, 100), (10, 10, 10))
    ImageDraw.Draw(a).rectangle((30, 20, 70, 80), fill=(220, 220, 220))
    brighter = a.point(lambda v: min(255, int(v * 1.2) + 10))
    b = Image.new("RGB", (100, 100), (10, 10, 10))
    ImageDraw.Draw(b).ellipse((10, 40, 90, 60), fill=(220, 220, 220))
    box = (0.0, 0.0, 1.0, 1.0)
    assert anchors.similarity(anchors._gray(a, box), anchors._gray(a, box)) == pytest.approx(1.0)
    assert anchors.similarity(anchors._gray(a, box), anchors._gray(brighter, box)) > 0.95   # otra luz: igual
    assert anchors.similarity(anchors._gray(a, box), anchors._gray(b, box)) < 0.5            # otra forma: cambió


# ---------------------------------------------------------------------------- revisión gratis con video real (ffmpeg)
def _video_from(frame, out, zoom_to=None, center=(0.5, 0.5)):
    """Video de 2 s hecho de un cuadro (opcionalmente acercándose a `center`); simula un modelo que respeta el
    producto pero no sigue exacto el camino de la cámara."""
    vf = "scale=320:480"
    if zoom_to:
        cx, cy = center
        vf = (f"zoompan=z='min(1+on/47*{zoom_to - 1:.3f},{zoom_to})':x='iw*{cx}-(iw/zoom/2)':y='ih*{cy}-(ih/zoom/2)'"
              f":d=48:s=320x480:fps=24")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(frame), "-frames:v", "48", "-vf", vf,
                    "-pix_fmt", "yuv420p", "-r", "24", str(out)], check=True)
    return out


def _keyframe(p):
    from PIL import Image, ImageDraw

    kdir = p.dir / "output" / "realista" / "keyframes"
    kdir.mkdir(parents=True, exist_ok=True)
    first = kdir / "01_t1.png"
    img = Image.new("RGB", (640, 960), (25, 30, 40))
    d = ImageDraw.Draw(img)
    d.rectangle((240, 360, 400, 760), fill=(190, 120, 50))
    d.rectangle((270, 480, 370, 560), fill=(250, 250, 250))
    d.ellipse((290, 300, 350, 360), fill=(220, 190, 90))
    img.save(first)
    return first, (240 / 640, 300 / 960, 160 / 640, 460 / 960)


@needs_ffmpeg
def test_check_take_passes_a_faithful_video_and_fails_a_changed_one(project_dir, tiny_mp4):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "realista")
    first, rect = _keyframe(p)
    take = {"keyframe_file": str(first.relative_to(p.dir)), "keyframe_rect": list(rect)}
    good = _video_from(first, p.dir / "bueno.mp4")
    res = anchors.check_take(p, take, good, p.dir / "frames")
    assert res["passed"] and res["source"] == "fidelidad" and min(res["similarity"].values()) > 0.9

    (p.dir / "malo.mp4").write_bytes(tiny_mp4)                                   # otra imagen: el producto cambió
    res = anchors.check_take(p, take, p.dir / "malo.mp4", p.dir / "frames")
    assert not res["passed"] and res["problems"] and "rigid" in res["fix_hint"]


@needs_ffmpeg
def test_check_take_follows_the_camera_to_the_last_frame(project_dir):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "realista")
    first, rect = _keyframe(p)
    move = {"zoom": 1.12, "shift": [0, 0]}
    win = anchors.crop_window(rect, move)
    take = {"keyframe_file": str(first.relative_to(p.dir)), "keyframe_rect": list(rect),
            "end_keyframe_window": list(win)}
    zoomed = _video_from(first, p.dir / "zoom.mp4", zoom_to=1.12)                # la cámara se acerca de verdad
    res = anchors.check_take(p, take, zoomed, p.dir / "frames")
    assert res["passed"], res


# ---------------------------------------------------------------------------- en la corrida
def test_realista_sends_first_and_last_frame_and_retries_a_changed_product(project_dir, monkeypatch, tiny_mp4):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "realista")
    verdicts = iter([{"passed": False, "score": 3.0, "problems": ["el producto cambió"], "fix_hint": "Keep it rigid.",
                      "source": "fidelidad"}])
    monkeypatch.setattr(anchors, "check_take", lambda *a, **k: next(verdicts, {
        "passed": True, "score": 9.5, "problems": [], "fix_hint": "", "source": "fidelidad"}))
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    generate(p, make_client(fake), only=["01", "03"], qc_client=None, **QUIET)   # sin Claude: la revisión gratis basta
    videos = [b for u, b in fake.submits if u.endswith("/bytedance/seedance-2.5/image-to-video")]
    scenes = [u for u, _ in fake.submits if u.endswith("/xai/grok-imagine-image-2.0")]
    assert len(videos) == 3 and len(scenes) == 2                    # 2 tomas + 1 repetición que reutiliza los cuadros
    for b in videos:
        prompts.validate_payload(p.model_key, p.model, b)
        assert b["end_image_url"] != b["image_url"] and b["duration"] <= 6
        assert "last frame is exactly where this shot ends" in b["prompt"]
    assert "Keep it rigid." in videos[2]["prompt"]
    assert videos[2]["image_url"] == videos[0]["image_url"] and videos[2]["end_image_url"] == videos[0]["end_image_url"]
    st = load_state(p, "realista")
    t = st.take("01-revelacion", 1)
    assert (p.dir / t["end_keyframe_file"]).exists() and len(t["keyframe_rect"]) == 4
    assert st.shot("01-revelacion")["selected"] == 2                 # gana la toma que pasó la revisión


def test_realista_kling_sends_first_last_frame_and_photos(project_dir, monkeypatch, tiny_mp4):
    _product_project(project_dir, "perfume")
    monkeypatch.setattr(anchors, "check_take", lambda *a, **k: None)
    p = cfg.load_project("prueba", "realista_kling")
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    generate(p, make_client(fake), only=["01"], qc_client=None, **QUIET)
    (b,) = [b for u, b in fake.submits if u.endswith("/kling-video/o3/image-reference")]
    prompts.validate_payload(p.model_key, p.model, b)
    assert b["first_frame_url"] and b["last_frame_url"] and b["last_frame_url"] != b["first_frame_url"]
    assert len(b["image_urls"]) >= 2                                  # el cuadro inicial + tus fotos del producto


def test_pull_back_shot_has_no_last_frame(project_dir, monkeypatch, tiny_mp4):
    _product_project(project_dir, "perfume", shots={"01-revelacion": {"camera": "the camera pulls back slowly"}})
    monkeypatch.setattr(anchors, "check_take", lambda *a, **k: None)
    p = cfg.load_project("prueba", "realista")
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    generate(p, make_client(fake), only=["01"], qc_client=None, **QUIET)
    (b,) = [b for u, b in fake.submits if u.endswith("/bytedance/seedance-2.5/image-to-video")]
    assert "end_image_url" not in b and "last frame" not in b["prompt"]


# ---------------------------------------------------------------------------- servicio: vista previa
def test_preview_frames_then_video_reuses_them(env, monkeypatch):  # noqa: F811
    monkeypatch.setattr(anchors, "check_take", lambda *a, **k: None)
    env.product(n_photos=1)
    env.approve_cutout()
    full = env.estimate("comercial", {"calidad": "realista"})
    prev = env.estimate("comercial", {"calidad": "realista", "vista_previa": True})
    assert 0 < prev["usd"] < full["usd"] / 10                          # solo escenas (~$0.04 por toma)
    assert prev["items"] and all("cuadros de inicio y fin" in i["what"] for i in prev["items"])

    job = env.run("comercial", {"calidad": "realista", "vista_previa": True}, budget=5)
    assert job["status"] == "done", job
    files = job["outputs"]
    assert files and all(f["kind"] == "image" for f in files)
    names = {f["format"] for f in files}
    assert any(n.startswith("inicio-") for n in names) and any(n.startswith("fin-") for n in names)
    assert not [u for u, _ in env.fake.submits if "image-to-video" in u]            # nada de video todavía

    after = env.estimate("comercial", {"calidad": "realista"})
    assert after["usd"] < full["usd"]                                   # los cuadros ya están pagados
    assert after["usd"] == pytest.approx(full["usd"] - prev["usd"], abs=0.02)


def test_preview_is_only_for_tiers_that_start_from_the_real_product(env):  # noqa: F811
    env.product(n_photos=1)
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "comercial",
                                   "options": {"calidad": "final", "vista_previa": True}})
    assert r.status_code == 400 and "vista previa" in r.json()["error"]["message"]


@needs_ffmpeg
def test_shot_without_last_frame_is_only_checked_at_the_start(project_dir, tiny_mp4):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "realista")
    first, rect = _keyframe(p)
    take = {"keyframe_file": str(first.relative_to(p.dir)), "keyframe_rect": list(rect)}
    res = anchors.check_take(p, take, _video_from(first, p.dir / "aleja.mp4"), p.dir / "frames")
    assert list(res["similarity"]) == ["inicio"] and res["passed"]          # se aleja: el final no se puede prever


def test_reused_first_frame_recovers_a_missing_last_frame(project_dir, monkeypatch, tiny_mp4):
    _product_project(project_dir, "perfume")
    monkeypatch.setattr(anchors, "check_take", lambda *a, **k: None)
    p = cfg.load_project("prueba", "realista")
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    generate(p, make_client(fake), only=["01"], qc_client=None, preview=True, **QUIET)
    st = load_state(p, "realista")
    st.set_take("01-revelacion", 1, end_keyframe_url=None, end_keyframe_file=None, end_keyframe_window=None)
    generate(p, make_client(fake), only=["01"], qc_client=None, **QUIET)
    (b,) = [b for u, b in fake.submits if u.endswith("/bytedance/seedance-2.5/image-to-video")]
    assert b.get("end_image_url")                                              # recuperado sin otra escena
    assert len([u for u, _ in fake.submits if u.endswith("/xai/grok-imagine-image-2.0")]) == 1


def test_preview_fails_instead_of_delivering_part_of_the_frames(project_dir):
    from vidios.pipeline import BudgetExceeded

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "realista")
    with pytest.raises(BudgetExceeded):
        generate(p, make_client(FakeHiggsfield()), only=["01", "03"], qc_client=None, preview=True, budget=0.05,
                 **QUIET)
