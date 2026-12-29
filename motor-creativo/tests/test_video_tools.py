"""Higgsfield tools on existing videos (video_tools.py), the cinema level (Cinema Studio 4.0) and the automatic
review of the studio videos. Higgsfield is simulated; ffmpeg is real."""

from __future__ import annotations

import subprocess

import pytest

from tests.test_service import Env, env  # noqa: F401
from tests.test_video_studio import GUION
from tests.test_vidios import FakeHiggsfield, needs_ffmpeg, tiny_mp4  # noqa: F401
from vidios import prompts
from vidios.video_tools import probe

pytestmark = needs_ffmpeg


def _clip(tmp_path_factory, name: str, size: str, seconds: int, source: str = "testsrc2") -> bytes:
    out = tmp_path_factory.mktemp("v") / f"{name}.mp4"
    sep = ":" if "=" in source else "="
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"{source}{sep}s={size}:d={seconds}:r=24",
                    "-f", "lavfi", "-i", f"sine=f=220:d={seconds}", "-shortest", "-pix_fmt", "yuv420p", str(out)],
                   check=True)
    return out.read_bytes()


@pytest.fixture(scope="session")
def clip5(tmp_path_factory):
    """5 s, 720x1280, with sound: big enough for every tool."""
    return _clip(tmp_path_factory, "clip5", "720x1280", 5)


@pytest.fixture(scope="session")
def black5(tmp_path_factory):
    """5 s of black with sound: the free review must catch it."""
    return _clip(tmp_path_factory, "black5", "720x1280", 5, source="color=c=black")


@pytest.fixture(scope="session")
def small5(tmp_path_factory):
    return _clip(tmp_path_factory, "small5", "320x568", 5)


def submits(env, part):
    return [(u, b) for u, b in env.fake.submits if part in u]


def studio_video(env, clip, **extra):
    """Make one studio video (Seedance) and return its id."""
    env.fake.video_bytes = clip
    opts = {"guion": GUION, "duracion": 6, "cantidad": 1, **extra}
    job = env.run("video_guion", opts, budget=env.estimate("video_guion", opts)["worst_usd"])
    assert job["status"] == "done", job
    return job["outputs"][0]["copy"]["video_id"]


def upload_ref(env, clip):
    r = env.post(f"{env.purl}/videos-referencia", files={"file": ("ref.mp4", clip, "video/mp4")})
    assert r.status_code == 200, r.text
    return r.json()["name"]


def estimate_raw(env, kind, options):
    return env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": kind, "options": options})


# ----------------------------------------------------------------------------- tags and controls
def test_reference_tags_follow_the_models_own_syntax():
    cinema = {"reference_syntax": "<<<image_{n}>>>", "video_reference_syntax": "<<<video_{n}>>>"}
    assert prompts.adapt_tags("@Image1 y @Image12 como @Video1", cinema) == \
        "<<<image_1>>> y <<<image_12>>> como <<<video_1>>>"
    assert prompts.adapt_tags("@Image1", {}) == "@Image1"


def test_cine_controls_map_to_fields_and_reject_unknown_values():
    model = {"controls": {"camara": {"field": "camera_movement", "values": ["dolly-in"]}}}
    assert prompts.cine_controls(model, {"camara": "dolly-in", "lente": None}) == {"camera_movement": "dolly-in"}
    with pytest.raises(Exception, match="camara: usa uno de dolly-in"):
        prompts.cine_controls(model, {"camara": "vuelo"})
    with pytest.raises(Exception, match="lente"):
        prompts.cine_controls(model, {"lente": "anamorphic"})


# ----------------------------------------------------------------------------- cinema level in the video studio
def test_cine_video_uses_cinema_studio_with_the_chosen_controls(env, clip5):
    env.product(n_photos=2)
    env.fake.video_bytes = clip5
    opts = {"guion": GUION, "duracion": 8, "cine": {"camara": "drone-orbit", "paleta": "neon-rain-at-midnight",
                                                   "lente": "anamorphic"}}
    est = env.estimate("video_guion", opts)
    assert est["blocked"] is None
    assert est["usd"] == pytest.approx(8 * 0.48, abs=0.01)
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "cinema-studio")
    assert url.endswith("higgsfield/cinema-studio/4.0")
    assert body["camera_movement"] == "drone-orbit" and body["color_palette"] == "neon-rain-at-midnight"
    assert body["camera_lens"] == "anamorphic" and body["resolution"] == "720p"
    assert "<<<image_1>>>" in body["prompt"] and "@Image" not in body["prompt"]
    assert not submits(env, "seedance"), job["log"]


def test_cine_rejects_unknown_controls_1080p_and_photo_start(env):
    names = env.product(n_photos=1)
    base = {"guion": GUION, "duracion": 6}
    bad = env.estimate("video_guion", {**base, "cine": {"camara": "vuelo-loco"}})
    assert "camara: usa" in bad["blocked"]["message"]
    hd = env.estimate("video_guion", {**base, "cine": {}, "resolucion": "1080p"})
    assert "480p, 720p" in hd["blocked"]["message"]
    photo = env.estimate("video_guion", {**base, "cine": {}, "foto": names[0]})
    assert "modo cine" in photo["blocked"]["message"]


def test_commercial_at_cine_quality_sends_controls_and_cinema_tags(env, clip5):
    env.product(n_photos=1)
    env.fake.video_bytes = clip5
    opts = {"calidad": "cine", "tomas": ["01"], "cine": {"camara": "dolly-in", "luz": "contre-jour"}}
    est = env.estimate("comercial", opts)
    assert est["blocked"] is None and est["usd"] > 0
    job = env.run("comercial", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "cinema-studio")
    assert body["camera_movement"] == "dolly-in" and body["light"] == "contre-jour"
    assert "<<<image_1>>>" in body["prompt"] and "@Image" not in body["prompt"]
    other = estimate_raw(env, "comercial", {"calidad": "borrador", "cine": {"camara": "dolly-in"}})
    assert other.status_code == 400 and "solo para la calidad cine" in other.text


# ----------------------------------------------------------------------------- corregir
def test_correct_a_studio_video_with_an_instruction(env, clip5):
    env.product(n_photos=2)
    vid = studio_video(env, clip5)
    opts = {"video": vid, "instruccion": "que la etiqueta no se deforme y quita el letrero de $999"}
    est = env.estimate("video_corregir", opts)
    assert est["blocked"] is None
    assert est["usd"] == pytest.approx(5 * 0.35, abs=0.01)
    job = env.run("video_corregir", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "video-edit")
    assert url.endswith("bytedance/seedance-2.5/video-edit")
    assert body["video_url"].startswith("https://cdn.test/") and len(body["image_urls"]) == 2
    assert "duration" not in body and "que la etiqueta no se deforme" in body["prompt"]
    assert "$999" not in body["prompt"] and "no new" not in body["prompt"]
    out = job["outputs"][0]
    assert out["copy"]["herramienta"] == "corregir" and out["copy"]["fuente"] == vid
    assert out["copy"]["video_id"] != vid and out["copy"]["guion"]["titulo"] == GUION["titulo"]
    again = env.estimate("video_alargar", {"video": out["copy"]["video_id"], "duracion": 4})
    assert again["blocked"] is None                       # a corrected video can be worked on again


def test_correct_needs_a_real_instruction_and_a_long_enough_video(env, clip5, tiny_mp4):
    env.product(n_photos=1)
    vid = studio_video(env, clip5)
    only_price = env.estimate("video_corregir", {"video": vid, "instruccion": "$1,299 MXN"})
    assert "qué hay que corregir" in only_price["blocked"]["message"]
    short = upload_ref(env, tiny_mp4)
    blocked = env.estimate("video_corregir", {"referencia": short, "instruccion": "más luz"})
    assert "al menos 4 s" in blocked["blocked"]["message"]
    two = estimate_raw(env, "video_corregir", {"video": vid, "referencia": short, "instruccion": "más luz"})
    assert two.status_code == 400


# ----------------------------------------------------------------------------- alargar
def test_extend_joins_the_new_part_after_the_original(env, clip5):
    env.product(n_photos=1)
    vid = studio_video(env, clip5)
    opts = {"video": vid, "duracion": 5, "instruccion": "la cámara se aleja hasta ver toda la mesa"}
    est = env.estimate("video_alargar", opts)
    assert est["usd"] == pytest.approx(5 * 0.35, abs=0.01)
    job = env.run("video_alargar", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "video-extend")
    assert body["duration"] == 5 and "la cámara se aleja" in body["prompt"]
    out = job["outputs"][0]
    assert probe(env.pdir / out["path"])["seconds"] == pytest.approx(10, abs=0.6)   # 5 s original + 5 s new


# ----------------------------------------------------------------------------- cambiar producto y mover
def test_swap_the_product_into_an_uploaded_video(env, clip5, small5):
    env.product(n_photos=3)
    name = upload_ref(env, clip5)
    est = env.estimate("video_cambiar_producto", {"referencia": name})
    assert est["blocked"] is None
    job = env.run("video_cambiar_producto", {"referencia": name, "instruccion": "en la mano derecha"},
                  budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "genjutsu/object-swap")
    assert set(body) <= {"video_url", "image_urls", "prompt", "resolution"}
    assert 1 <= len(body["image_urls"]) <= 8 and "Replace the main product" in body["prompt"]
    tiny = upload_ref(env, small5)
    small = env.estimate("video_cambiar_producto", {"referencia": tiny})
    assert "más resolución" in small["blocked"]["message"]
    vid = job["outputs"][0]["copy"]["video_id"]           # no script: it cannot be varied, only edited
    var = estimate_raw(env, "video_variaciones", {"video": vid, "guion": GUION})
    assert var.status_code == 400 and "no tiene guion" in var.text


def test_motion_transfer_uses_genjutsu(env, clip5):
    env.product(n_photos=1)
    name = upload_ref(env, clip5)
    est = env.estimate("video_mover", {"referencia": name, "resolucion": "1080p"})
    assert est["usd"] == pytest.approx(5 * 0.85, abs=0.01)
    job = env.run("video_mover", {"referencia": name, "resolucion": "1080p"}, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = submits(env, "genjutsu/motion-transfer")
    assert body["resolution"] == "1080p" and "Apply the motion" in body["prompt"]


# ----------------------------------------------------------------------------- automatic review
def test_black_video_is_corrected_once_when_the_budget_allows_it(env, black5):
    env.product(n_photos=1)
    env.fake.video_bytes = black5
    opts = {"guion": GUION, "duracion": 6}
    est = env.estimate("video_guion", opts)
    assert est["worst_usd"] > est["usd"]                  # the possible correction is reserved
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    assert not submits(env, "video-edit")                 # a technical failure is made again: cheaper than editing
    assert len(submits(env, "seedance-2.5")) == 2
    rev = job["outputs"][0]["copy"]["revision"]
    assert rev["corregido"] is True and "negro" in " ".join(rev["problemas"])   # the fake answers black again
    assert job["spent_usd"] == pytest.approx(2 * est["usd"], abs=0.02) and job["spent_usd"] <= est["worst_usd"]


def test_content_problems_use_video_edit_and_all_fixes_are_sent_before_waiting(env, clip5, monkeypatch):
    from vidios import video_tools

    env.product(n_photos=1)
    env.fake.video_bytes = clip5
    monkeypatch.setattr(video_tools, "_claude_problems", lambda *a, **k: (["el producto se deforma"], "keep the label straight", True))
    opts = {"guion": GUION, "duracion": 6, "cantidad": 2}
    est = env.estimate("video_guion", opts)
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    edits = submits(env, "video-edit")
    assert len(edits) == 2 and all("keep the label straight" in body["prompt"] for _, body in edits)
    assert all("video-edit" in u for u, _ in env.fake.submits[-2:])        # both fixes sent after the two takes
    # the corrected video is compared again: here it still fails, so a person decides
    assert all(o["copy"]["revision"] == {"ok": False, "problemas": ["el producto se deforma"], "corregido": True,
                                         "revisada": True, "producto": "redibujado"} for o in job["outputs"])
    assert job["spent_usd"] <= est["worst_usd"] + 1e-6


def test_without_budget_for_it_the_video_is_delivered_with_its_problems(env, black5):
    env.product(n_photos=1)
    env.fake.video_bytes = black5
    opts = {"guion": GUION, "duracion": 6}
    est = env.estimate("video_guion", opts)
    job = env.run("video_guion", opts, budget=est["usd"])
    assert job["status"] == "done", job
    assert not submits(env, "video-edit")
    rev = job["outputs"][0]["copy"]["revision"]
    assert rev == {"ok": False, "problemas": ["tiene partes en negro"], "corregido": False,
                   "revisada": False, "producto": "redibujado"}


def test_a_good_video_passes_the_review_without_extra_cost(env, clip5):
    env.product(n_photos=1)
    studio_video(env, clip5)
    assert not submits(env, "video-edit")
