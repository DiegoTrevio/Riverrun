"""Que las piezas no parezcan hechas con IA: personas y manos, presentador como grabado con celular, reglas que nunca se
recortan, piso de realismo en la revisión y cuadros por segundo de la grabación original."""

from __future__ import annotations

import subprocess

import pytest

from tests.test_service import env  # noqa: F401
from tests.test_vidios import _product_project, needs_ffmpeg, project_dir  # noqa: F401
from tests.test_video_studio import GUION, video_submits
from vidios import brief
from vidios import config as cfg
from vidios import prompts
from vidios.assemble import assemble, edit_fps, frame_rate, probe
from vidios.images import image_jobs
from vidios.qc import score

PEOPLE = "real, unretouched people"
RULES = "no products, no packaging, no vehicles, no people, no hands, no text"


def _load(project_dir, kind="perfume", tier=None, text=""):  # noqa: F811
    _product_project(project_dir, kind, brief=text)
    return cfg.load_project("prueba", tier) if tier else cfg.load_project("prueba")


def _with_direction(monkeypatch, **fields):
    monkeypatch.setattr(brief, "direction_of", lambda *a, **k: fields)


# ----------------------------------------------------------------------------- personas y manos
def test_people_are_described_only_when_the_piece_shows_them(project_dir):  # noqa: F811
    p = _load(project_dir, "reloj")
    jobs = {j["id"]: j for j in image_jobs(p, designs=[])}
    assert PEOPLE in prompts.build_image_prompt(p, jobs["03-lifestyle"], "watch", 2)      # en una muñeca
    assert PEOPLE not in prompts.build_image_prompt(p, jobs["02-detalle"], "watch", 2)
    assert PEOPLE not in prompts.build_scene_prompt(p, jobs["01-hero"])                   # escena vacía: nadie
    assert PEOPLE in prompts.build_prompt(p, {"action": "a woman picks up the watch"}, "watch", 2)


@pytest.mark.parametrize("text,shown", [
    ("una mujer lo sostiene", True), ("two hands open the box", True), ("a man walks by", True),
    ("the bottle on a table, no faces", False), ("sin personas, solo el producto", False),
    ("the product on a wooden table", False), ("human-scale manual", False), ("without any people", False),
    ("the seconds hand sweeps across the dial", False), ("hand-stitched leather, man-made lake", False),
    ("at the foot of dark mountains, a well-worn table, a chair leg", False), ("bolsa tejida a mano", False),
    ("the sneaker worn on a foot", True), ("only the hand visible", True), ("en manos de una clienta", True),
])
def test_people_text_reads_spanish_and_english(project_dir, text, shown):  # noqa: F811
    assert bool(prompts.people_text(_load(project_dir), text)) is shown


def test_drawn_style_does_not_ask_for_real_skin(project_dir):  # noqa: F811
    p = _load(project_dir)
    p.data["look"] = "caricatura"
    assert prompts.people_text(p, "a woman smiles") == ""


def test_photos_never_mention_dust_or_scratches(project_dir):  # noqa: F811
    p = _load(project_dir)
    for job in image_jobs(p, designs=[]):
        text = prompts.build_image_prompt(p, job, "bottle", 2).lower()
        assert "scratches" not in text and "fine dust" not in text


# ----------------------------------------------------------------------------- lo que nunca se recorta
@pytest.mark.parametrize("model", ["z-image-turbo", "ideogram-4", "grok-image-2"])
def test_scene_rules_survive_every_model_limit(project_dir, monkeypatch, model):  # noqa: F811
    p = _load(project_dir)
    _with_direction(monkeypatch, environment="e " * 140, light="l " * 140, mood="m " * 100, props="p " * 140,
                    palette="q " * 100, avoid="a " * 140)
    mcfg = p.settings["image_models"][model]
    limit = int(mcfg.get("prompt_max_chars", 3000))
    for job in image_jobs(p):
        text = prompts.build_scene_prompt(p, job, job.get("layout", ""), "lower the camera " * 8, mcfg)
        assert len(text) <= limit, job["id"]
        assert RULES in text, job["id"]


def test_short_limit_keeps_the_realism_sentence_and_the_constraints(project_dir):  # noqa: F811
    p = _load(project_dir, tier="realista_kling")
    p.model["prompt_max_chars"] = 1500
    text = prompts.build_prompt(p, p.shots()[0], "bottle", 2)
    assert len(text) <= 1500 and text.startswith("Real live-action footage") and "No morphing" in text


def test_fit_sections_drops_low_priority_first_and_keeps_the_end():
    parts = [("", "start " * 20, 9), ("Look", "look " * 20, 3), ("Light", "light " * 5, 7), ("Rules", "no text", 9)]
    text = prompts.fit_sections(parts, 180)
    assert "look" not in text and "light" in text and text.endswith("Rules: no text.")
    tight = prompts.fit_sections(parts, 60)
    assert len(tight) <= 60 and tight.endswith("Rules: no text.")


def test_style_color_grade_yields_to_the_light_of_the_brief(project_dir, monkeypatch):  # noqa: F811
    p = _load(project_dir)
    grade = " ".join(str(p.style["grade"]).split())[:20].lower()
    assert grade in prompts.look_of(p).lower()
    _with_direction(monkeypatch, light="warm morning sun")
    assert grade not in prompts.look_of(p).lower() and prompts.look_of(p)      # la cámara del estilo sigue en video
    assert prompts.look_of(p, still=True) == ""


# ----------------------------------------------------------------------------- estudio de video
def test_presenter_looks_recorded_on_a_phone_and_product_video_filmed(env):  # noqa: F811
    env.product(n_photos=1)
    for kind, extra in (("video_guion", {}), ("video_presentador", {"presentador": "sofia"})):
        opts = {"guion": GUION, "duracion": 8, **extra}
        job = env.run(kind, opts, budget=env.estimate(kind, opts)["worst_usd"])
        assert job["status"] == "done", job
    sent = [b["prompt"] for _, b in video_submits(env.fake)]
    product = sent[0]
    presenter = next(t for t in sent if "The presenter is the person" in t)
    assert "filmed like a real commercial" in product and "real cinema camera" in product
    assert "recent smartphone" in presenter and "real cinema camera" not in presenter and PEOPLE in presenter
    assert "filmed like a real commercial" not in presenter
    portrait = next(b["prompt"] for u, b in env.fake.submits if "grok-imagine" in u)
    assert PEOPLE in portrait


# ----------------------------------------------------------------------------- revisión
def test_a_faithful_product_that_looks_like_cgi_does_not_pass():
    fake_look = {"vehicle_match": 10, "artifacts": 9, "realism": 3, "follows_shot": 9}
    got = score(fake_look, 7)
    assert got["score"] >= 7 and not got["passed"]                # antes pasaba por el promedio
    assert score({**fake_look, "realism": 7}, 7)["passed"]


def test_default_macro_of_a_watch_has_no_people(project_dir):  # noqa: F811
    p = _load(project_dir, "reloj")
    macro = next(s for s in p.shots() if s["id"].startswith("02"))
    assert "seconds hand" in prompts.pick(p, macro["action"]) and PEOPLE not in prompts.build_prompt(p, macro, "watch", 2)


@pytest.mark.parametrize("tier,passed", [("borrador", True), ("final", False)])
def test_a_draft_is_not_repeated_for_its_finish(project_dir, monkeypatch, tier, passed):  # noqa: F811
    from tests.test_vidios import FakeClaude
    from vidios import media
    from vidios.pipeline import load_state, run_qc

    p = _load(project_dir, tier=tier)
    monkeypatch.setattr(media, "extract_frames", lambda *a, **k: list(p.references))
    state = load_state(p)
    state.set_take("01", 1, file="x.mp4")
    fake = FakeClaude([{"vehicle_match": 9, "artifacts": 9, "realism": 5, "follows_shot": 9}])
    got = run_qc(p, state, "01", 1, p.shots()[0], "bottle", list(p.references), fake, lambda s: None)
    assert got["passed"] is passed


def test_presenter_with_a_short_prompt_model_keeps_the_product_rules(env):  # noqa: F811
    env.product(n_photos=1)
    opts = {"guion": GUION, "duracion": 10, "presentador": "sofia", "modelo_video": "kling-o3-ref"}
    job = env.run("video_presentador", opts, budget=env.estimate("video_presentador", opts)["worst_usd"])
    assert job["status"] == "done", job
    prompt = next(b["prompt"] for u, b in env.fake.submits if "kling-video" in u)
    assert "No morphing" in prompt and len(prompt) <= 2500


# ----------------------------------------------------------------------------- cuadros por segundo
def test_frame_rate_reads_ffprobe():
    assert [frame_rate(x) for x in ("24/1", "24000/1001", "30/1", "0/0", "", None)] == [24, 24, 30, 0, 0, 0]


def _clip(path, fps):
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc=s=320x568:r={fps}:d=1.5",
                    "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


@needs_ffmpeg
def test_edit_keeps_the_frame_rate_of_the_clips(project_dir, tmp_path):  # noqa: F811
    p = _load(project_dir)
    clips = [_clip(tmp_path / "a.mp4", 24), _clip(tmp_path / "b.mp4", 24)]
    out = assemble(p, clips, tmp_path / "final.mp4", log=lambda s: None)
    assert probe(out)["fps"] == 24
    assert edit_fps(30, clips) == 30 and edit_fps("auto", []) == 30       # si se pide un número, manda
    assert edit_fps("auto", [_clip(tmp_path / "c.mp4", 12)]) == 30        # muy pocos cuadros para las redes


@needs_ffmpeg
def test_joined_extension_keeps_the_original_frame_rate(tmp_path):
    from vidios.video_tools import concat

    concat(_clip(tmp_path / "a.mp4", 24), _clip(tmp_path / "b.mp4", 24), tmp_path / "j.mp4", with_audio=False)
    assert probe(tmp_path / "j.mp4")["fps"] == 24
