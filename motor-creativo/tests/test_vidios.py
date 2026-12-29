import json
import shutil
import subprocess
from types import SimpleNamespace

import httpx
import pytest
import yaml

from vidios import config as cfg
from vidios import prompts
from vidios.higgsfield import GenerationFailed, HiggsfieldClient, extract_output_urls
from vidios.pipeline import State, generate, load_state, select_take, selected_clips
from vidios.qc import score

HAS_FFMPEG = bool(shutil.which("ffmpeg"))
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg no instalado")


def _png(path, color=(200, 0, 0), size=(800, 600)):
    """Synthetic product photo: a bottle with a label on a plain light studio background."""
    from PIL import Image, ImageDraw

    w, h = size
    img = Image.new("RGB", size, (236, 236, 238))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((w * 0.38, h * 0.3, w * 0.62, h * 0.88), radius=int(w * 0.04), fill=color)
    d.rectangle((w * 0.46, h * 0.16, w * 0.54, h * 0.3), fill=(212, 175, 55))
    d.rectangle((w * 0.41, h * 0.5, w * 0.59, h * 0.66), fill=(250, 248, 240))
    d.text((w * 0.43, h * 0.56), "NOIR", fill=(20, 20, 20))
    img.save(path)


@pytest.fixture(autouse=True)
def _fast_cutout(monkeypatch):
    monkeypatch.setenv("VIDIOS_CUTOUT_METHOD", "colorkey")   # deterministic, no model download in tests


@pytest.fixture(scope="session")
def tiny_mp4(tmp_path_factory):
    if not HAS_FFMPEG:
        return b"fake-mp4"
    out = tmp_path_factory.mktemp("v") / "clip.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=320x568:d=2",
                    "-f", "lavfi", "-i", "sine=f=200:d=2", "-shortest", str(out)], check=True)
    return out.read_bytes()


@pytest.fixture
def project_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(cfg, "PROJECTS_DIR", tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    pdir = tmp_path / "prueba"
    (pdir / "refs").mkdir(parents=True)
    for i, name in enumerate(("frente.png", "lado.png", "atras.png")):
        _png(pdir / "refs" / name, color=(50 * i, 0, 0))
    data = cfg.project_template("prueba", "moto", "noche-azul", "comercial-5-tomas", "seedance-2.5-ref")
    data["subject"]["description"] = "matte black sport motorcycle with gold wheels"
    data["shots"] = {"04-detalle-faro": {"skip": True}, "02-macro-rueda": {"duration": 6, "extra": "wet gravel"}}
    (pdir / "project.yaml").write_text(yaml.safe_dump(data), encoding="utf-8")
    return pdir


def _set(project_dir, **changes):
    data = yaml.safe_load((project_dir / "project.yaml").read_text())
    for k, v in changes.items():
        data[k] = v
    (project_dir / "project.yaml").write_text(yaml.safe_dump(data))


# ----------------------------------------------------------------------------- config / prompts
def test_load_project_and_overrides(project_dir):
    p = cfg.load_project("prueba")
    ids = [s["id"] for s in p.shots()]
    assert "04-detalle-faro" not in ids and len(ids) == 4
    macro = next(s for s in p.shots() if s["id"] == "02-macro-rueda")
    assert macro["duration"] == 6 and macro["extra"] == "wet gravel"
    assert len(p.references) == 3
    assert cfg.validate_project(p) == []


def test_tiers_control_resolution_audio_and_price(project_dir):
    b, f, h = (cfg.load_project("prueba", t) for t in ("borrador", "final", "hd"))
    assert (b.fmt["resolution"], b.fmt["audio"]) == ("480p", False)
    assert (f.fmt["resolution"], h.fmt["resolution"]) == ("720p", "1080p")
    assert b.price_per_second < f.price_per_second < h.price_per_second
    assert prompts.estimate_cost(b) < prompts.estimate_cost(f) < prompts.estimate_cost(h)
    payload = prompts.build_payload(b, b.shots()[0], "x", ["u"])
    assert payload["resolution"] == "480p" and payload["generate_audio"] is False
    with pytest.raises(cfg.ConfigError):
        cfg.load_project("prueba", "ultra")


def test_unknown_resolution_price_assumes_worst():
    assert cfg.price_per_second({"price_per_second_usd": {"480p": 1, "1080p": 5}}, "4k") == 5
    assert cfg.price_per_second({"price_per_second_usd": 0.1}, "480p") == 0.1


def test_every_vehicle_type_style_and_shot_builds(project_dir):
    subjects = cfg.list_named("subjects")
    assert {"moto", "carro", "racer", "producto", "calzado", "reloj", "bebida", "perfume", "tecnologia"} <= set(subjects)
    for vtype in subjects:
        for style in cfg.list_named("styles"):
            data = yaml.safe_load((project_dir / "project.yaml").read_text())
            data["subject"]["type"] = vtype
            data["style"] = style
            (project_dir / "project.yaml").write_text(yaml.safe_dump(data))
            p = cfg.load_project("prueba")
            for shot in p.shots():
                text = prompts.build_prompt(p, shot, "red bike", 3)
                assert "@Image1, @Image2, @Image3" in text
                assert len(text) <= p.model["prompt_max_chars"]
                assert "{" not in text


def test_moto_prompt_uses_moto_action_and_rider(project_dir):
    p = cfg.load_project("prueba")
    text = prompts.build_prompt(p, p.shots()[0], "matte black sport motorcycle", 3)
    assert "leaning deep into the corner" in text
    assert "ridden by" in text and "leather racing suit" in text
    assert "Constraints:" in text


def test_racer_uses_track_environment(project_dir):
    data = yaml.safe_load((project_dir / "project.yaml").read_text())
    data["subject"].update(type="racer", rider=False)
    (project_dir / "project.yaml").write_text(yaml.safe_dump(data))
    p = cfg.load_project("prueba")
    text = prompts.build_prompt(p, p.shots()[0], "white GT3 race car", 3)
    assert "racetrack" in text and "ridden by" not in text and "at the limit" in text


def test_prompt_trimmed_but_keeps_essentials_and_fix(project_dir):
    p = cfg.load_project("prueba")
    p.model = {**p.model, "prompt_max_chars": 900}
    text = prompts.build_prompt(p, p.shots()[0], "bike", 3, fix_hint="keep exactly two wheels")
    assert len(text) <= 900
    assert "Action:" in text and "Camera:" in text and "keep exactly two wheels" in text


def test_video_reference_prompt_modes(project_dir):
    p = cfg.load_project("prueba")
    draft = prompts.build_prompt(p, p.shots()[0], "bike", 3, n_videos=1, video_mode="draft")
    motion = prompts.build_prompt(p, p.shots()[0], "bike", 3, n_videos=1)
    assert "@Video1 is an approved low-resolution draft" in draft
    assert "Match the camera movement" in motion and "do not copy its subject" in motion


def test_payload_seedance_and_kling(project_dir):
    p = cfg.load_project("prueba", "hd")
    shot = next(s for s in p.shots() if s["id"] == "02-macro-rueda")
    payload = prompts.build_payload(p, shot, "x", ["u1", "u2"], video_urls=["v1"])
    assert payload["image_urls"] == ["u1", "u2"] and payload["video_urls"] == ["v1"]
    assert payload["duration"] == 6 and payload["aspect_ratio"] == "9:16" and payload["resolution"] == "1080p"
    assert payload["generate_audio"] is True and payload["bitrate_mode"] == "high"

    p.model = p.settings["models"]["kling-o3-ref"]
    payload = prompts.build_payload(p, {**shot, "duration": 40}, "x", ["u1"], keyframe_url="kf", video_urls=["v"])
    assert payload["image_urls"] == ["kf", "u1"] and payload["first_frame_url"] == "kf"
    assert payload["duration"] == 15 and payload["sound"] == "on" and payload["mode"] == "pro"
    assert "resolution" not in payload and "video_urls" not in payload


def test_extract_output_urls():
    assert extract_output_urls({"video": {"url": "v"}}) == ["v"]
    assert extract_output_urls({"images": [{"url": "a"}, {"url": "b"}]}) == ["a", "b"]


def test_qc_score_hard_floors():
    good = score({"vehicle_match": 9, "artifacts": 9, "realism": 8, "follows_shot": 7}, 7)
    assert good["passed"] and good["score"] >= 8
    # high average but the vehicle changed -> must fail
    bad = score({"vehicle_match": 5, "artifacts": 10, "realism": 10, "follows_shot": 10}, 7)
    assert not bad["passed"]
    junk = score({"vehicle_match": "n/a"}, 7)
    assert junk["score"] == 0 and not junk["passed"]


# ----------------------------------------------------------------------------- fake Higgsfield
class FakeHiggsfield:
    """In-memory fake of the Higgsfield REST API."""

    def __init__(self, video_bytes=b"fake-mp4", fail_shot=None, missing_paths=()):
        self.requests, self.submits, self.uploads = {}, [], []
        self.fail_shot = fail_shot
        self.video_bytes = video_bytes
        self.missing_paths = tuple(missing_paths)   # model paths that answer 404 (unverified path)
        self._png = None
        self.presets = []                # items of GET /marketing-studio/image/presets
        self.preset_gets = []            # search terms asked for
        self.reject_presets = False      # True: a submit with preset_id answers 422 (preset gone)
        self.restyle_presets = []        # items of GET /models/higgsfield/genjutsu/restyle/v1.0/presets
        self.restyle_gets = 0

    def png_bytes(self):
        if self._png is None:
            from io import BytesIO

            from PIL import Image, ImageDraw

            img = Image.new("RGB", (1024, 1280), (18, 22, 30))
            ImageDraw.Draw(img).ellipse((360, 620, 660, 1100), fill=(150, 90, 40))
            buf = BytesIO()
            img.save(buf, "PNG")
            self._png = buf.getvalue()
        return self._png

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/files/generate-upload-url"):
            assert request.headers["Authorization"] == "Key id:secret"
            ctype = json.loads(request.content)["content_type"]
            self.uploads.append(ctype)
            n = len(self.uploads)
            return httpx.Response(200, json={
                "upload_url": f"https://storage.test/put/{n}", "public_url": f"https://cdn.test/ref{n}",
                "content_type": ctype, "upload_headers": {"x-amz-tagging": "temp=1"},
            })
        if url.startswith("https://storage.test/put/"):
            assert "Authorization" not in request.headers  # never leak credentials to storage
            return httpx.Response(200)
        if url.startswith("https://cdn.test/out/"):
            return httpx.Response(200, content=self.png_bytes() if url.endswith(".png") else self.video_bytes)
        if "/requests/" in url and url.endswith("/status"):
            rid = url.split("/requests/")[1].split("/")[0]
            if rid not in self.requests:  # like the real API: unknown id -> 404 (the key check relies on it)
                return httpx.Response(404, json={"detail": "Request not found"})
            r = self.requests[rid]
            r["polls"] += 1
            if r["polls"] < 2:
                return httpx.Response(200, json={"status": "in_progress"})
            if r["fail"]:
                return httpx.Response(200, json={"status": "failed", "error": "boom"})
            if r.get("image"):
                return httpx.Response(200, json={"status": "completed", "images": [{"url": f"https://cdn.test/out/{rid}.png"}]})
            return httpx.Response(200, json={"status": "completed", "video": {"url": f"https://cdn.test/out/{rid}.mp4"}})
        if request.method == "GET" and "/marketing-studio/image/presets" in url:
            assert request.headers["Authorization"] == "Key id:secret"
            term = request.url.params.get("search", "")
            self.preset_gets.append(term)
            items = [p for p in self.presets if term.lower() in json.dumps(p).lower()]
            return httpx.Response(200, json={"total": len(items), "cursor": None, "items": items})
        if request.method == "GET" and url.endswith("/models/higgsfield/genjutsu/restyle/v1.0/presets"):
            assert request.headers["Authorization"] == "Key id:secret"
            self.restyle_gets += 1
            return httpx.Response(200, json={"model": "higgsfield/genjutsu/restyle/v1.0", "items": self.restyle_presets})
        if request.method == "POST" and url.startswith("https://api.higgsfield.ai/"):
            assert request.headers.get("Idempotency-Key")
            if self.reject_presets and b"preset_id" in request.content:
                return httpx.Response(422, json={"detail": "preset not found"})
            if any(url.endswith(m) for m in self.missing_paths):
                return httpx.Response(404, text="model not found")
            body = json.loads(request.content)
            rid = f"req{len(self.submits) + 1}"
            self.requests[rid] = {"polls": 0, "fail": bool(self.fail_shot and self.fail_shot in body.get("prompt", "")),
                                  "image": not any(v in url for v in ("seedance", "kling-video", "-to-video",
                                                                         "cinema-studio", "genjutsu"))}
            self.submits.append((url, body))
            return httpx.Response(200, json={"status": "queued", "request_id": rid})
        return httpx.Response(404, text=url)


class FakeClaude:
    """Fake Anthropic client for QC: returns scripted reviews in order (repeats the last one)."""

    def __init__(self, reviews):
        self.reviews = list(reviews)
        self.calls = 0
        self.messages = self

    def create(self, **kw):
        self.seen = getattr(self, "seen", []) + [kw]
        review = self.reviews[min(self.calls, len(self.reviews) - 1)]
        self.calls += 1
        return SimpleNamespace(content=[SimpleNamespace(text=json.dumps(review))])


GOOD = {"vehicle_match": 9, "artifacts": 9, "realism": 9, "follows_shot": 8, "problems": [], "fix_hint": ""}
BAD = {"vehicle_match": 4, "artifacts": 3, "realism": 6, "follows_shot": 6,
       "problems": ["rear wheel melts into the body"], "fix_hint": "keep exactly two round wheels at all times"}


def make_client(fake):
    return HiggsfieldClient("id", "secret", transport=httpx.MockTransport(fake.handler), sleep=lambda s: None)


def run(p, fake, **kw):
    logs = []
    kw.setdefault("sleep", lambda s: None)
    generate(p, make_client(fake), log=logs.append, **kw)
    return logs


# ----------------------------------------------------------------------------- pipeline
def test_generation_without_qc_resume_and_select(project_dir):
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    run(p, fake, takes=2)
    assert len(fake.uploads) == 3 and len(fake.submits) == 8  # 4 shots x 2 takes
    url, body = fake.submits[0]
    assert url.endswith("/bytedance/seedance-2.5/reference-to-video")
    assert body["image_urls"] == [f"https://cdn.test/ref{i}" for i in (1, 2, 3)]
    assert body["resolution"] == "720p"  # default tier = final
    state = load_state(p)
    assert state.spent == pytest.approx(prompts.estimate_cost(p, 2), abs=0.01)
    run(p, fake, takes=2)  # resume: nothing re-uploaded or re-submitted
    assert len(fake.uploads) == 3 and len(fake.submits) == 8
    select_take(p, "01-dron-drift", 2)
    assert selected_clips(p)[0].name == "01-dron-drift_t2.mp4"
    assert load_state(p).shot("01-dron-drift")["manual"] is True


@needs_ffmpeg
def test_qc_retries_with_fix_hint_and_picks_best(project_dir, tiny_mp4):
    p = cfg.load_project("prueba")
    p.data["shots"]["03-tracking-lateral"] = {"skip": True}
    p.data["shots"]["05-hero-final"] = {"skip": True}  # 2 shots: 01, 02
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    # order of QC calls: shot01 t1, shot02 t1 (bad), then retry of shot02 t2 (good)
    qc = FakeClaude([GOOD, BAD, GOOD])
    logs = run(p, fake, qc_client=qc)
    state = load_state(p)
    s02 = state.shot("02-macro-rueda")
    assert [t["take"] for t in s02["takes"]] == [1, 2]
    assert s02["selected"] == 2 and s02["takes"][1]["qc"]["passed"]
    retry_prompt = fake.submits[-1][1]["prompt"]
    assert "Important fix: keep exactly two round wheels at all times" in retry_prompt
    assert len(fake.submits) == 3 and qc.calls == 3
    assert any("reintento 1/2" in line for line in logs)


@needs_ffmpeg
def test_qc_gives_up_after_max_retries_and_keeps_best(project_dir, tiny_mp4):
    p = cfg.load_project("prueba")
    for sid in ("02-macro-rueda", "03-tracking-lateral", "05-hero-final"):
        p.data["shots"][sid] = {"skip": True}
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    logs = run(p, fake, qc_client=FakeClaude([BAD]))
    assert len(fake.submits) == 3  # 1 + 2 retries, then stops spending
    assert any("Sin take aprobado: 01-dron-drift" in line for line in logs)


def test_budget_cap_stops_submissions(project_dir):
    p = cfg.load_project("prueba")
    one = prompts.shot_cost(p, p.shots()[0])
    fake = FakeHiggsfield()
    logs = run(p, fake, budget=one * 1.5)
    assert len(fake.submits) == 1
    assert load_state(p).spent <= one * 1.5
    assert any("Tope de presupuesto" in line for line in logs)


def test_failed_take_is_reported_not_fatal(project_dir):
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield(fail_shot="Camera: extreme low-angle")
    run(p, fake)
    state = load_state(p)
    assert state.take("02-macro-rueda", 1)["status"] == "failed"
    assert "boom" in state.take("02-macro-rueda", 1)["error"]
    assert state.take("01-dron-drift", 1)["status"] == "completed"


def test_final_uses_approved_draft_as_motion_reference(project_dir):
    fake = FakeHiggsfield()
    draft = cfg.load_project("prueba", "borrador")
    run(draft, fake)
    assert fake.submits[0][1]["resolution"] == "480p" and "video_urls" not in fake.submits[0][1]
    n_draft = len(fake.submits)
    final = cfg.load_project("prueba", "final")
    run(final, fake)
    body = fake.submits[n_draft][1]
    assert body["resolution"] == "720p"
    assert body["video_urls"][0].startswith("https://cdn.test/ref")  # re-uploaded from the local draft file
    assert "video/mp4" in fake.uploads
    assert "approved low-resolution draft" in body["prompt"]
    st = load_state(final)
    assert st.tier_data("borrador")["spent_usd"] < st.tier_data("final")["spent_usd"]
    # montar without tier picks the best quality per shot
    assert all("/final/" in str(c) for c in selected_clips(final))


def test_shot_video_refs_uploaded(project_dir):
    (project_dir / "mov").mkdir()
    (project_dir / "mov" / "lateral.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42")
    p = cfg.load_project("prueba")
    p.data["shots"]["03-tracking-lateral"] = {"video_refs": ["mov/lateral.mp4"]}
    fake = FakeHiggsfield()
    run(p, fake, only=["03"])
    body = fake.submits[0][1]
    assert body["video_urls"] == ["https://cdn.test/ref4"] and "video/mp4" in fake.uploads
    assert "Match the camera movement" in body["prompt"]


def test_heic_like_and_huge_refs_are_converted(project_dir):
    _png(project_dir / "refs" / "enorme.png", size=(4000, 3000))
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    run(p, fake, only=["01"])
    from PIL import Image

    ready = project_dir / "output" / "refs_ready" / "enorme-png.jpg"
    assert ready.exists() and max(Image.open(ready).size) == 2048
    assert "image/jpeg" in fake.uploads
    # a transparent product PNG becomes white-background JPEG, never black
    from vidios.media import prepare_reference

    t = Image.new("RGBA", (3000, 3000), (0, 0, 0, 0))
    t.paste((200, 30, 30, 255), (1000, 1000, 2000, 2000))
    t.save(project_dir / "transparente.png")
    out, _ = prepare_reference(project_dir / "transparente.png", project_dir / "rr")
    assert Image.open(out).convert("RGB").getpixel((5, 5)) == (255, 255, 255)


def test_legacy_state_is_migrated(project_dir):
    out = project_dir / "output"
    out.mkdir()
    (out / "state.json").write_text(json.dumps({"uploads": {}, "shots": {"01-dron-drift": {"selected": 1, "takes": []}}}))
    st = State(out / "state.json", "final")
    assert "01-dron-drift" in st.tier_data()["shots"] and "shots" not in st.data


def test_retry_on_429():
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, headers={"Retry-After": "0"})
        return httpx.Response(200, json={"status": "completed", "video": {"url": "u"}})

    client = HiggsfieldClient("a", "b", transport=httpx.MockTransport(handler), sleep=lambda s: None)
    assert client.status("r")["status"] == "completed" and calls["n"] == 2


def test_wait_raises_on_nsfw():
    client = HiggsfieldClient("a", "b", transport=httpx.MockTransport(
        lambda r: httpx.Response(200, json={"status": "nsfw"})), sleep=lambda s: None)
    with pytest.raises(GenerationFailed):
        client.wait("r")


@needs_ffmpeg
def test_assemble_real_ffmpeg(project_dir, tmp_path):
    from vidios.assemble import assemble, probe

    p = cfg.load_project("prueba")
    clips = []
    for i, color in enumerate(("navy", "gray", "black")):
        out = tmp_path / f"c{i}.mp4"
        if i == 1:  # landscape clip without audio, must be normalized
            cmd = ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"color={color}:s=1280x720:d=2", str(out)]
        else:
            cmd = ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"color={color}:s=720x1280:d=2",
                   "-f", "lavfi", "-i", "sine=f=220:d=2", "-shortest", str(out)]
        subprocess.run(cmd, check=True)
        clips.append(out)
    p.data["edit"] = {"crossfade": 0.3, "title": "Ducati: 0-100 en 2.6\" 100%", "outro_text": "@vidios"}
    final = assemble(p, clips, log=lambda s: None)
    info = probe(final)
    assert info["has_audio"] and 5.0 < info["duration"] < 5.8


# ----------------------------------------------------------------------------- products & campaigns
def _product_project(project_dir, kind="perfume", **extra):
    data = cfg.project_template("prueba", kind, "estudio-negro", "producto-5-tomas", "seedance-2.5-ref",
                                "tall frosted glass perfume bottle with a gold cap")
    data.update(extra)
    (project_dir / "project.yaml").write_text(yaml.safe_dump(data), encoding="utf-8")


def test_every_product_profile_and_style_builds_clean_prompts(project_dir):
    products = [s for s in cfg.list_named("subjects") if cfg.load_named("subjects", s).get("category") == "product"]
    assert len(products) >= 6
    for kind in products:
        for style in cfg.list_named("styles"):
            _product_project(project_dir, kind, style=style)
            p = cfg.load_project("prueba")
            assert p.category == "product" and len(p.shots()) == 5
            for shot in p.shots():
                text = prompts.build_prompt(p, shot, "item", 2)
                assert "{" not in text and "}" not in text, (kind, style, shot["id"])
                low = text.lower()
                assert "vehicle" not in low and "headlights" not in low and "wheel" not in low, (kind, style)


def test_product_interaction_and_overrides(project_dir):
    _product_project(project_dir, "perfume", style="noche-azul")
    p = cfg.load_project("prueba")
    inter = next(s for s in p.shots() if s["id"] == "04-interaccion")
    text = prompts.build_prompt(p, inter, "tall frosted glass perfume bottle", 2)
    assert "fragrance mist sprays from the nozzle" in text            # profile interaction filled in
    assert "black volcanic rock used as a pedestal" in text            # style environment for products
    assert "key light on the perfume bottle" in text                   # light override with {noun}
    assert "Keep the perfume bottle identical" in text                 # generic constraints with {noun}
    assert "Keep the exact bottle shape" in text                       # profile extra constraints
    reloj = cfg.load_named("subjects", "reloj")
    assert prompts.pick_for_type({"default": "a", "reloj": "b", "product": "c"}, "reloj", "product") == "b"
    assert prompts.pick_for_type({"default": "a", "product": "c"}, "reloj", reloj["category"]) == "c"


def test_legacy_vehicle_key_still_loads(project_dir):
    data = yaml.safe_load((project_dir / "project.yaml").read_text())
    data["vehicle"] = data.pop("subject")
    data.pop("shotlist")  # falls back to the profile's default shot list
    (project_dir / "project.yaml").write_text(yaml.safe_dump(data))
    p = cfg.load_project("prueba")
    assert p.subject_type == "moto" and p.vehicle_type == "moto" and p.category == "vehicle"
    assert p.shots()[0]["id"] == "01-dron-drift"


def test_variants_have_own_output_and_share_uploads(project_dir):
    variants = [{"name": "v1-estudio", "style": "estudio-negro"},
                {"name": "v2-ciudad", "style": "ciudad-lluvia", "extra_prompt": "rain heavier"}]
    _product_project(project_dir, "calzado", variants=variants)
    v1, v2 = (cfg.load_project("prueba", None, v["name"]) for v in variants)
    assert v1.output_dir != v2.output_dir and v1.output_dir.name == "v1-estudio"
    assert "rooftop" in prompts.environment_for(v2) and v2.data["extra_prompt"] == "rain heavier"
    with pytest.raises(cfg.ConfigError):
        cfg.load_project("prueba", None, "no-existe")
    fake = FakeHiggsfield()
    run(v1, fake, only=["01"])
    run(v2, fake, only=["01"])
    assert len(fake.uploads) == 3  # photos uploaded once for the whole campaign
    assert fake.submits[0][1]["prompt"] != fake.submits[1][1]["prompt"]


def test_classify_subject_falls_back_on_unknown_type(project_dir):
    from vidios.director import classify_subject

    refs = sorted((project_dir / "refs").iterdir())
    choices = {"producto": "Producto", "perfume": "Perfume"}
    ok = classify_subject(refs, choices, "m", client=FakeClaude([{"type": "perfume", "description": "gold bottle", "noun": "perfume bottle"}]))
    assert ok == {"type": "perfume", "description": "gold bottle", "noun": "perfume bottle"}
    bad = classify_subject(refs, choices, "m", client=FakeClaude([{"type": "spaceship", "description": "x"}]))
    assert bad["type"] == "producto"


def _cli(monkeypatch, tmp_path):
    from vidios import cli

    monkeypatch.setattr(cfg, "PROJECTS_DIR", tmp_path / "projects")
    monkeypatch.setattr(cli, "PROJECTS_DIR", tmp_path / "projects")
    (tmp_path / "projects").mkdir(exist_ok=True)
    photos = tmp_path / "fotos"
    photos.mkdir()
    for i in range(2):
        _png(photos / f"IMG_{i}.png", color=(0, 90 * i, 200))
    return cli, photos


def test_crear_without_key_uses_generic_product(monkeypatch, tmp_path):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    assert cli.main(["crear", str(photos), "--nombre", "termo", "--variantes", "2"]) == 0
    data = yaml.safe_load((tmp_path / "projects" / "termo" / "project.yaml").read_text())
    assert data["subject"]["type"] == "producto" and data["shotlist"] == "producto-5-tomas"
    assert [v["style"] for v in data["variants"]] == ["estudio-negro", "noche-azul"]
    assert len(list((tmp_path / "projects" / "termo" / "refs").iterdir())) == 2


def test_crear_with_claude_detects_type(monkeypatch, tmp_path):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "x")
    import vidios.director as director

    monkeypatch.setattr(director, "classify_subject", lambda refs, choices, model: {
        "type": "reloj", "description": "steel dive watch with a black ceramic bezel", "noun": "dive watch"})
    assert cli.main(["crear", str(photos / "IMG_0.png"), str(photos / "IMG_1.png"), "--nombre", "reloj1"]) == 0
    p = cfg.load_project("reloj1", None, "v1-estudio-negro")
    assert p.subject_type == "reloj" and p.vehicle["noun"] == "dive watch"
    assert p.vehicle["description"].startswith("steel dive watch")
    assert not (tmp_path / "projects" / ".tmp_classify").exists()


@needs_ffmpeg
def test_end_to_end_photos_to_campaign(monkeypatch, tmp_path, tiny_mp4):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    import vidios.higgsfield as hf
    import vidios.pipeline as pl

    monkeypatch.setattr(hf, "HiggsfieldClient", lambda *a, **k: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    code = cli.main(["crear", str(photos), "--nombre", "camp", "--tipo", "bebida", "--variantes", "2",
                     "--generar", "--calidad", "borrador", "--que", "videos", "-s"])
    assert code == 0
    finals = sorted((tmp_path / "projects" / "camp" / "output" / "variants").glob("*/final_borrador.mp4"))
    assert len(finals) == 2
    assert len(fake.submits) == 10 and all(b["resolution"] == "480p" for _, b in fake.submits)
    assert len(fake.uploads) == 2


@needs_ffmpeg
def test_commands_act_on_every_variant_and_pick_the_right_tier(monkeypatch, tmp_path, tiny_mp4, capsys):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    import vidios.higgsfield as hf
    import vidios.pipeline as pl

    monkeypatch.setattr(hf, "HiggsfieldClient", lambda *a, **k: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    assert cli.main(["crear", str(photos), "--nombre", "camp", "--tipo", "perfume", "--variantes", "2",
                     "--generar", "--calidad", "borrador", "-s"]) == 0
    vdir = tmp_path / "projects" / "camp" / "output" / "variants"
    names = sorted(p.name for p in vdir.iterdir())
    for p in vdir.glob("*/final*.mp4"):
        p.unlink()
    # without --variante: every variant (never a hidden extra commercial outside the variants)
    assert cli.main(["montar", "camp"]) == 0
    assert all((vdir / n / "final.mp4").exists() for n in names)
    assert not (tmp_path / "projects" / "camp" / "output" / "final.mp4").exists()
    assert cli.main(["disenos", "camp", "--sin-generar"]) == 0
    assert cli.main(["imagenes", "camp", "--recomponer"]) == 0
    # elegir/editar change one item: they ask which variant
    capsys.readouterr()
    assert cli.main(["elegir", "camp", "01", "1"]) == 1
    assert "--variante" in capsys.readouterr().err
    # no --calidad: finds the tier where the take exists (only borrador here, default tier is final)
    assert cli.main(["elegir", "camp", "01", "1", "--variante", names[0]]) == 0
    p = cfg.load_project("camp", "borrador", names[0])
    sid = p.shots()[0]["id"]
    assert pl.load_state(p).shot(sid).get("manual") is True
    # best quality first: realista_hd (product exact at 1080p) first, realista after hd; economico never wins over final
    assert pl.tier_order(p)[:7] == ["realista_hd", "hd", "cine", "realista", "realista_kling", "final", "economico"]


# ----------------------------------------------------------------------------- images & designs
def _text_of(call) -> str:
    content = call["messages"][0]["content"]
    if isinstance(content, str):
        return content
    return " ".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")


def test_image_prompts_adapt_to_every_subject(project_dir):
    from vidios.images import image_jobs

    for kind in cfg.list_named("subjects"):
        _product_project(project_dir, kind, style="noche-azul")
        p = cfg.load_project("prueba")
        _, model_cfg = prompts.image_model(p)
        jobs = image_jobs(p)
        assert [j["id"] for j in jobs][:6] == ["01-hero", "02-detalle", "03-lifestyle", "04-interaccion",
                                              "05-cenital", "06-catalogo"]
        scenes = {"fondo-post-feed", "fondo-historia", "fondo-banner"} & {j["id"] for j in jobs}
        # A property's designs use its own photo: there is no scene to generate.
        assert len(scenes) == (0 if p.vehicle.get("real_only") else 3), kind
        for job in jobs:
            text = prompts.build_image_prompt(p, job, "item", 3, job.get("layout", ""), model_cfg=model_cfg)
            assert "{" not in text and "}" not in text, (kind, job["id"])
            assert "@Image1, @Image2, @Image3" in text and "no added text" in text
            assert len(text) <= 3000
    # category-specific scenes and the neutral catalog override
    _product_project(project_dir, "calzado", style="noche-azul")
    p = cfg.load_project("prueba")
    jobs = {j["id"]: j for j in image_jobs(p)}
    life = prompts.build_image_prompt(p, jobs["03-lifestyle"], "white sneaker", 2)
    assert "worn on a foot mid-stride" in life and "volcanic" in life
    cat = prompts.build_image_prompt(p, jobs["06-catalogo"], "white sneaker", 2)
    assert "light-gray studio sweep" in cat and "volcanic" not in cat
    bg = prompts.build_image_prompt(p, jobs["fondo-banner"], "white sneaker", 2, jobs["fondo-banner"]["layout"])
    assert "right third of the frame" in bg and "left half of the image is clean" in bg


def test_image_payload_mapping():
    from types import SimpleNamespace as NS

    p = NS(settings={"images": {"resolution": "2K"}}, data={"image_model_args": {"seed": 7}})
    cfg_nb = {"refs_field": "image_urls", "max_refs": 2, "aspect_ratios": ["1:1", "4:5", "16:9"],
              "fields": {"aspect_ratio": "aspect_ratio", "resolution": "resolution", "num_images": "num_images"},
              "resolutions": ["1K", "4K"], "defaults": {"output_format": "png"}}
    out = prompts.build_image_payload(p, cfg_nb, "x", ["a", "b", "c"], "9:16")
    assert out["image_urls"] == ["a", "b"]           # max_refs respected
    assert out["aspect_ratio"] == "4:5"              # closest supported ratio to 9:16
    assert out["resolution"] == "4K"                 # unsupported 2K, no default -> the model's best
    cfg_lower = {**cfg_nb, "resolutions": ["1k", "2k", "4k"], "default_resolution": "2k"}
    assert prompts.build_image_payload(p, cfg_lower, "x", [], "1:1")["resolution"] == "2k"   # "2K" -> "2k"
    cfg_soul = {**cfg_nb, "resolutions": ["720p", "1080p"], "default_resolution": "1080p"}
    assert prompts.build_image_payload(p, cfg_soul, "x", [], "1:1")["resolution"] == "1080p"
    assert out["num_images"] == 1 and out["output_format"] == "png" and out["seed"] == 7


def test_generate_images_with_qc_retry_and_budget(project_dir):
    from vidios.images import generate_images, images_state, selected_images

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    # first review fails for every image (one retry each), then everything passes
    reviews = [BAD] + [GOOD] * 40
    qc = FakeClaude(reviews)
    logs = []
    generate_images(p, make_client(fake), log=logs.append, sleep=lambda s: None, qc_client=qc)
    scenes = [b for u, b in fake.submits if u.endswith("/xai/grok-imagine-image-2.0")]
    edits = [b for u, b in fake.submits if u.endswith("/marketing-studio/image")]
    # 01, 06, 07 + 3 design backgrounds are faithful (empty scene, NO product photos sent); 02-05 are generated
    assert len(edits) == 4 and all(len(b["image_urls"]) == 3 for b in edits)
    assert len(scenes) == 7 and all("image_urls" not in b for b in scenes)   # 6 + 1 guided retry of 01
    assert all("EMPTY scene" in b["prompt"] and "no perfume bottle" in b["prompt"] for b in scenes)
    retry = scenes[-1]["prompt"]
    assert "Important fix: keep exactly two round wheels" in retry
    assert "REAL product photo composited" in _text_of(qc.seen[0])          # 01 is reviewed as a composite
    assert any("GENERATED commercial photograph" in _text_of(c) for c in qc.seen)
    ratios = [b["aspect_ratio"] for _, b in fake.submits[:10]]
    assert ratios.count("1:1") == 2 and "16:9" in ratios and "9:16" in ratios
    st = images_state(p)
    assert st.spent == pytest.approx(7 * 0.04 + 4 * 0.48)
    picks = selected_images(p)
    assert len(picks) == 7 and all(x.suffix == ".png" for x in picks)
    # resume: nothing re-submitted
    generate_images(p, make_client(fake), log=logs.append, sleep=lambda s: None, qc_client=qc)
    assert len(fake.submits) == 11
    # images budget stops spending
    _product_project(project_dir, "perfume", name="otro")
    p2 = cfg.load_project("prueba", None)
    fake2 = FakeHiggsfield()
    (p2.output_dir / "state.json").unlink()
    logs2 = []
    generate_images(p2, make_client(fake2), log=logs2.append, sleep=lambda s: None, budget=0.53, designs=[])
    assert len(fake2.submits) == 2 and any("Tope de presupuesto" in l for l in logs2)   # 0.04 + 0.48, next won't fit


def test_unverified_image_path_gives_actionable_error(project_dir):
    from vidios.images import generate_images

    _product_project(project_dir, "reloj")
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield(missing_paths=("/marketing-studio/image", "/xai/grok-imagine-image-2.0"))
    logs = []
    st = generate_images(p, make_client(fake), only=["01", "02"], designs=[], log=logs.append, sleep=lambda s: None)
    for jid, model in (("01-hero", "grok-image-2"), ("02-detalle", "marketing-studio-image")):
        err = st.take(jid, 1)["error"]
        assert "404" in err and "console.higgsfield.ai" in err and "no está disponible para tu cuenta" in err and model in err
    assert st.spent == 0


def test_fit_text_and_contrast_guarantees():
    from PIL import Image, ImageDraw

    from vidios.design import _ensure_contrast, _font_path, contrast, fit_text

    img = Image.new("RGB", (800, 600), (250, 250, 250))
    draw = ImageDraw.Draw(img)
    long = "Un título larguísimo que jamás cabría en una sola línea del diseño con letra enorme"
    font, lines, lh = fit_text(draw, long, _font_path({}, True), 500, 160, 120)
    assert len(lines) * lh <= 160 and all(draw.textlength(l, font=font) <= 500 for l in lines)
    assert font.size < 120 and " ".join(lines) == long          # nothing dropped or altered
    fixed = _ensure_contrast(img, (100, 100, 600, 260), (255, 255, 255))
    from PIL import ImageStat

    avg = tuple(int(v) for v in ImageStat.Stat(fixed.crop((100, 100, 600, 260))).mean[:3])
    assert contrast(avg, (255, 255, 255)) >= 4.5


def test_copy_resolution(project_dir):
    from vidios.design import resolve_copy
    from vidios.director import write_copy

    _product_project(project_dir, "perfume", copy={"title": "Noir Absolu", "price": "$1,299 MXN"})
    p = cfg.load_project("prueba")
    claude = FakeClaude([{"title": "Una palabra dos tres cuatro cinco seis siete ocho", "subtitle": "Ámbar y vainilla.",
                          "cta": "Compra ya"}])
    out = resolve_copy(p, None, client=claude)
    assert out["title"] == "Noir Absolu" and out["price"] == "$1,299 MXN"   # what you write always wins
    assert out["subtitle"] == "Ámbar y vainilla." and out["cta"] == "Compra ya"
    assert "Spanish" in _text_of(claude.seen[0]) and "no prices" in _text_of(claude.seen[0])
    trimmed = write_copy("x", "bottle", "es", client=FakeClaude([{"title": "a b c d e f g h", "subtitle": "s", "cta": "c"}]))
    assert trimmed["title"] == "a b c d e f"                                # hard word limits
    import os

    os.environ.pop("ANTHROPIC_API_KEY", None)
    assert write_copy("x", "bottle", "es")["cta"] == "Compra ahora"         # safe fallback without Claude


def test_render_designs_after_images(project_dir):
    from PIL import Image

    from vidios.design import render_designs
    from vidios.images import generate_images

    _product_project(project_dir, "bebida", copy={"title": "Frío de verdad", "subtitle": "Hecha para el calor de Monterrey.",
                                                   "cta": "Pídela hoy", "price": "$39 MXN"},
                     brand={"name": "Agua Ñ", "colors": {"primary": "#00A3FF", "on_primary": "#00A3FF"}})
    p = cfg.load_project("prueba")
    generate_images(p, make_client(FakeHiggsfield()), include_set=False, log=lambda s: None, sleep=lambda s: None)
    out = render_designs(p, log=lambda s: None)
    sizes = {o.stem: Image.open(o).size for o in out}
    assert sizes == {"post-feed": (1080, 1350), "historia": (1080, 1920), "banner": (1200, 628)}
    assert all(o.with_suffix(".jpg").exists() for o in out)


def test_cli_crear_generates_images_and_designs(monkeypatch, tmp_path):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    fake = FakeHiggsfield()
    import vidios.higgsfield as hf
    import vidios.images as im
    import vidios.pipeline as pl

    monkeypatch.setattr(hf, "HiggsfieldClient", lambda *a, **k: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    monkeypatch.setattr(im.time, "sleep", lambda s: None)
    assert cli.main(["crear", str(photos), "--nombre", "lata", "--tipo", "bebida", "--variantes", "2", "--generar",
                     "--que", "imagenes,disenos", "-s"]) == 0
    root = tmp_path / "projects" / "lata" / "output" / "variants"
    assert len(list(root.glob("*/designs/*.png"))) == 6           # 3 designs x 2 variants
    assert len(list(root.glob("*/images/0*_t1.png"))) == 14        # 7 photos x 2 variants
    assert len(list(root.glob("*/images/editable/*/editor.html"))) == 2 * (3 + 3)   # faithful photos + backgrounds
    assert len(list(root.glob("*/designs/editable/*/editor.html"))) == 6
    assert not any("/reference-to-video" in u for u, _ in fake.submits)  # no video spend when not asked
    n = len(fake.submits)
    assert cli.main(["disenos", "lata", "--variante", "v1-noche-azul", "--sin-generar", "-s"]) == 0
    assert len(fake.submits) == n                                   # re-typesetting is free
    assert cli.main(["campana", "lata", "--que", "pelis"]) == 1     # clear error for bad --que


# ---------- fidelidad del producto y edición ----------

def test_cutout_colorkey_and_rejects_unseparable(tmp_path):
    from PIL import Image

    from vidios.cutout import CutoutError, cut_out

    photo = tmp_path / "bote.png"
    _png(photo, color=(180, 20, 40))
    out = Image.open(cut_out(photo, tmp_path / "c", method="colorkey"))
    assert out.mode == "RGBA" and out.width < 800 and out.height < 600       # cropped to the product
    alpha = out.getchannel("A")
    assert alpha.getpixel((out.width // 2, out.height // 2)) == 255           # bottle body kept
    assert alpha.getpixel((0, 0)) < 40                                        # studio background removed
    flat = tmp_path / "liso.png"
    Image.new("RGB", (400, 300), (40, 40, 200)).save(flat)
    with pytest.raises(CutoutError):
        cut_out(flat, tmp_path / "c", method="colorkey")


def test_colorkey_refuses_busy_backgrounds_but_allows_edge_touching_products(tmp_path):
    import random

    from PIL import Image, ImageDraw

    from vidios.cutout import CutoutError, cut_out

    random.seed(3)
    busy = Image.new("RGB", (800, 600), (120, 80, 60))   # garage/brick-like: blocks of different colors
    d = ImageDraw.Draw(busy)
    for x in range(0, 800, 40):
        for y in range(0, 600, 30):
            d.rectangle((x, y, x + 38, y + 28), fill=tuple(random.randint(40, 220) for _ in range(3)))
    d.rectangle((300, 200, 500, 450), fill=(200, 0, 0))
    busy.save(tmp_path / "garaje.png")
    with pytest.raises(CutoutError, match="no es liso"):
        cut_out(tmp_path / "garaje.png", tmp_path / "c", method="colorkey")
    # plain studio with a soft gradient, product cropped by the bottom edge: still accepted
    studio = Image.new("RGB", (800, 600))
    for y in range(600):
        ImageDraw.Draw(studio).line((0, y, 800, y), fill=(236 - y // 20,) * 3)
    ImageDraw.Draw(studio).rectangle((250, 250, 550, 599), fill=(20, 20, 20))
    studio.save(tmp_path / "estudio.png")
    assert cut_out(tmp_path / "estudio.png", tmp_path / "c", method="colorkey").exists()


def test_composite_keeps_product_pixels_exact(tmp_path):
    from PIL import Image

    from vidios.composite import EXACT, compose, flatten

    photo = tmp_path / "p.png"
    _png(photo, color=(180, 20, 40))
    from vidios.cutout import cut_out

    product = Image.open(cut_out(photo, tmp_path / "c", method="colorkey")).convert("RGBA")
    scene = Image.new("RGB", (1000, 1250), (20, 24, 30))
    layers = compose(scene, product, [0.2, 0.2, 0.6, 0.6], {**EXACT, "reflection": True})
    names = [l.name for l in layers]
    assert names[0] == "fondo" and names[-1] == "producto" and "sombra" in names and "reflejo" in names
    prod = layers[-1]
    flat = flatten(scene.size, layers)
    x, y, w, h = prod.meta["rect"]
    a = prod.image.getchannel("A")
    checked = 0
    for py in range(0, h, 7):
        for px in range(0, w, 7):
            if a.getpixel((px, py)) == 255:
                assert flat.getpixel((x + px, y + py)) == prod.image.getpixel((px, py))[:3]
                checked += 1
    assert checked > 200
    # product body colour is the photo's, not repainted
    assert prod.image.getpixel((w // 2, int(h * 0.8)))[:3] == pytest.approx((180, 20, 40), abs=6)


def test_editable_exports_have_layers_text_and_editor(tmp_path):
    from PIL import Image

    from vidios.composite import Layer
    from vidios.layers import export_editable

    layers = [Layer("fondo", Image.new("RGBA", (300, 400), (10, 10, 10, 255)), 0, 0, "image"),
              Layer("producto", Image.new("RGBA", (100, 150), (200, 0, 0, 255)), 100, 120, "product",
                    {"rect": [100, 120, 100, 150]})]
    texts = [{"id": "titulo", "kind": "title", "text": "Noir & Oro <2026>", "color": "#FFFFFF", "size": 48,
              "used_size": 40, "bold": True, "placed": [(20, 30, "Noir & Oro <2026>")], "box": [20, 30, 260, 60]}]
    out = export_editable(tmp_path / "ed", "post", (300, 400), layers, texts)
    doc = json.loads((tmp_path / "ed" / "doc.json").read_text())
    assert [l["name"] for l in doc["layers"]] == ["fondo", "producto"] and doc["texts"][0]["text"] == "Noir & Oro <2026>"
    assert (tmp_path / "ed" / "capas" / "01-producto.png").exists()
    svg = out["svg"].read_text()
    assert "<text" in svg and "Noir &amp; Oro &lt;2026&gt;" in svg                # live, escaped text
    html = out["editor"].read_text()
    assert "<canvas" in html and "producto" in html and "Noir" in html
    assert "<script src=" not in html                                          # self-contained, works offline
    pytoshop = pytest.importorskip("pytoshop")
    with open(out["psd"], "rb") as fh:
        psd = pytoshop.PsdFile.read(fh)
    names = {r.name for r in psd.layer_and_mask_info.layer_info.layer_records}
    assert {"fondo", "producto"} <= names                                      # real Photoshop layers


def test_faithful_design_uses_real_product_and_recompose_is_free(project_dir):
    from vidios.design import render_designs
    from vidios.images import generate_images, images_state, recompose, selected_take

    _product_project(project_dir, "perfume", copy={"title": "Noir", "subtitle": "Ámbar.", "cta": "Compra"})
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    generate_images(p, make_client(fake), include_set=False, log=lambda s: None, sleep=lambda s: None)
    take = selected_take(p, "fondo-post-feed")
    assert take["composite"] and (p.dir / take["scene_file"]).exists()
    out = render_designs(p, ["post-feed"], log=lambda s: None)
    ed = out[0].parent / "editable" / "post-feed"
    doc = json.loads((ed / "doc.json").read_text())
    kinds = [l["kind"] for l in doc["layers"]]
    assert "product" in kinds and {t["kind"] for t in doc["texts"]} >= {"title", "cta"}
    n, spent = len(fake.submits), images_state(p).spent
    assert recompose(p, log=lambda s: None) == 3                     # 3 backgrounds re-composited
    assert len(fake.submits) == n and images_state(p).spent == spent


def test_edit_image_faithful_and_generated(project_dir):
    from vidios.images import edit_image, generate_images, images_state, selected_take

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    generate_images(p, make_client(fake), only=["01", "02"], designs=[], log=lambda s: None, sleep=lambda s: None)
    client = make_client(fake)
    import vidios.higgsfield as hf

    t = edit_image(p, client, "01", "white marble floor", log=lambda s: None)
    url, body = fake.submits[-1]
    assert url.endswith("/xai/grok-imagine-image-2.0") and "image_urls" not in body   # product never sent to the AI
    assert "white marble floor" in body["prompt"] and t["composite"] and t["take"] == 2
    t2 = edit_image(p, client, "01", "add morning fog", log=lambda s: None)
    assert "white marble floor; add morning fog" in fake.submits[-1][1]["prompt"]  # edits accumulate
    ss = images_state(p).shot("01-hero")
    assert ss["selected"] == 3 and ss["manual"] and t2["edits"] == ["white marble floor", "add morning fog"]
    edit_image(p, client, "02", "make the label sharper", log=lambda s: None)
    url, body = fake.submits[-1]
    assert url.endswith("/marketing-studio/image") and len(body["image_urls"]) == 4   # current + 3 refs
    assert "Edit the FIRST image" in body["prompt"] and selected_take(p, "02-detalle")["take"] == 2
    with pytest.raises(hf.HiggsfieldError):
        edit_image(p, client, "99", "x", log=lambda s: None)


def test_cli_editar_and_recomponer(monkeypatch, tmp_path):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    fake = FakeHiggsfield()
    import vidios.higgsfield as hf
    import vidios.images as im
    import vidios.pipeline as pl

    monkeypatch.setattr(hf, "HiggsfieldClient", lambda *a, **k: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    monkeypatch.setattr(im.time, "sleep", lambda s: None)
    assert cli.main(["crear", str(photos), "--nombre", "lata", "--tipo", "bebida", "--variantes", "1", "--generar",
                     "--que", "imagenes,disenos", "-s"]) == 0
    n = len(fake.submits)
    assert cli.main(["imagenes", "lata", "--recomponer"]) == 0
    assert len(fake.submits) == n                                       # free
    assert cli.main(["editar", "lata", "fondo-post-feed", "fondo de mármol blanco"]) == 0
    assert len(fake.submits) == n + 1 and "mármol" in fake.submits[-1][1]["prompt"]
    assert cli.main(["editar", "lata", "zz", "x"]) == 1                 # clear error, no crash



def test_realism_contacts_follow_perspective_and_shadows_ground_it():
    """A bike shot from above touches the floor at two heights: both wheels must get contact shadow."""
    from PIL import Image, ImageDraw

    from vidios.composite import compose, flatten, ground_line

    prod = Image.new("RGBA", (600, 360), (0, 0, 0, 0))
    d = ImageDraw.Draw(prod)
    d.ellipse((20, 140, 200, 320), fill=(30, 30, 30, 255))      # rear wheel, higher in the image (farther away)
    d.ellipse((400, 170, 590, 360), fill=(30, 30, 30, 255))     # front wheel, lower (closer)
    d.polygon([(110, 200), (500, 230), (450, 120), (150, 110)], fill=(200, 20, 20, 255))
    g = ground_line(prod.getchannel("A"), (0, 0, 600, 360))
    xs = sorted(round(c[0]) for c in g["contacts"])
    assert len(xs) == 2 and abs(xs[0] - 110) < 25 and abs(xs[1] - 495) < 25
    scene = Image.new("RGB", (1000, 800), (200, 200, 205))
    layers = compose(scene, prod, [0.1, 0.3, 0.8, 0.6], {"grain": 0})
    names = [l.name for l in layers]
    assert {"sombra", "oclusion", "sombra-proyectada"} <= set(names)
    flat = flatten(scene.size, layers)
    for cx, cy in layers[-1].meta["contacts"]:
        assert sum(flat.getpixel((cx, cy + 3))) < sum((200, 200, 205)) - 60    # dark right under each wheel


def test_harmonize_is_global_and_keeps_detail():
    from PIL import Image, ImageDraw

    from vidios.composite import harmonize

    prod = Image.new("RGBA", (200, 200), (0, 0, 0, 0))
    d = ImageDraw.Draw(prod)
    d.rectangle((20, 20, 180, 180), fill=(230, 180, 120, 255))     # warm studio-lit product
    d.rectangle((60, 80, 140, 120), fill=(250, 250, 250, 255))     # white label
    d.text((70, 92), "NOIR", fill=(10, 10, 10, 255))
    night = Image.new("RGB", (300, 300), (25, 35, 70))
    out = harmonize(prod, night, 0.5)
    body, label = out.getpixel((30, 30)), out.getpixel((62, 82))
    ink = min((out.getpixel((x, y)) for x in range(66, 136) for y in range(86, 116)), key=sum)
    assert body[2] / body[0] > 120 / 230                            # cooler, like the blue-hour light
    assert label[0] < 255 and label[0] > body[0] and ink[0] < 60    # label still the brightest, text still legible
    assert out.getchannel("A").tobytes() == prod.getchannel("A").tobytes()   # silhouette untouched
    assert harmonize(prod, night, 0).tobytes() == prod.tobytes()


def test_clean_cutout_and_defringe():
    from PIL import Image, ImageDraw

    from vidios.composite import clean_alpha, defringe

    prod = Image.new("RGBA", (300, 300), (0, 0, 0, 0))
    d = ImageDraw.Draw(prod)
    d.ellipse((50, 50, 250, 250), fill=(200, 30, 30, 255))
    d.rectangle((270, 10, 285, 25), fill=(90, 120, 60, 255))       # leftover blob of the old background
    for r in range(3):                                            # brown halo from the old wooden table
        d.ellipse((50 - r - 1, 50 - r - 1, 250 + r + 1, 250 + r + 1), outline=(110, 70, 30, 120))
    d.ellipse((50, 50, 250, 250), fill=(200, 30, 30, 255))
    cleaned = clean_alpha(prod)
    assert cleaned.getchannel("A").getpixel((277, 17)) == 0 and cleaned.getchannel("A").getpixel((150, 150)) == 255
    fixed = defringe(cleaned, 3)
    assert fixed.getpixel((150, 150)) == prod.getpixel((150, 150))      # opaque product pixels never change
    edge = fixed.getpixel((48, 150))
    assert edge[0] > 150 and edge[3] == cleaned.getpixel((48, 150))[3]  # halo now takes the product's color


def test_scene_prompt_matches_camera_and_light(project_dir):
    from vidios.cutout import photo_view

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba")
    view = photo_view(p, log=lambda s: None)                    # no Claude: heuristic light side, cached
    assert view.get("light", "").startswith("main light from")
    assert list((p.dir / "output" / "cutouts").glob("view-*.json"))
    p.vehicle["hero_view"] = {"camera": "eye level, straight-on, 85mm", "light": "soft key from the left"}
    view = photo_view(p, log=lambda s: None)
    job = {"id": "01-hero", "product_box": [0.2, 0.2, 0.6, 0.6], "view": view}
    model_key, model_cfg = prompts.scene_model(p)
    text = prompts.build_scene_prompt(p, job, "", "", model_cfg)
    assert "eye level, straight-on, 85mm" in text and "soft key from the left" in text and "EMPTY scene" in text


def test_motion_physics_only_in_moving_shots(project_dir):
    """A static shot must not inherit drift/splash/lean physics (contradictions cause AI artifacts)."""
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba")
    shots = {s["id"]: s for s in p.shots()}
    still = prompts.build_prompt(p, shots["02-macro-textura"], "", 3)
    moving = prompts.build_prompt(p, shots["04-interaccion"], "", 3)
    assert "spray" not in still.split("Physics:")[1].split("Realism:")[0] and "mist from the spray" in moving
    assert "precision rich" not in still and ". " in still.split("Look:")[1].split("Physics:")[0]
    img = prompts.build_image_prompt(p, {"id": "x", "scene": "on a table"}, "", 1)
    assert "mist from the spray" not in img                                     # photos are stills
    for name in ("moto", "carro", "racer", "bebida", "perfume", "calzado", "reloj", "producto"):
        prof = cfg.load_named("subjects", name)
        assert prof.get("physics_motion"), name                                 # every dynamic profile is split


# ---------- formatos promocionales nuevos ----------

def test_discount_text_never_invents():
    from vidios.design import discount_text

    assert discount_text({"price": "$89,900", "price_before": "$109,900"}) == "-18%"
    assert discount_text({"price": "$1.299,00", "price_before": "$1.999,00"}) == "-35%"
    assert discount_text({"discount": "30"}) == "-30%" and discount_text({"discount": "2x1"}) == "2x1"
    assert discount_text({"price": "$99"}) == "" and discount_text({"price": "$120", "price_before": "$100"}) == ""


def test_offer_carousel_and_ads_render(project_dir):
    from PIL import Image

    from vidios.design import render_designs
    from vidios.images import generate_images

    _product_project(project_dir, "perfume", copy={"title": "Noir", "subtitle": "Ámbar y vainilla.", "cta": "Compra",
                                                   "price": "$899", "price_before": "$1,199", "deadline": "31 dic",
                                                   "slides": [{}, {"title": "Notas de ámbar", "subtitle": "Cálido."}]})
    p = cfg.load_project("prueba")
    names = ["oferta", "carrusel", "ad-cuadrado", "google-rectangulo"]
    fake = FakeHiggsfield()
    generate_images(p, make_client(fake), designs=names, include_set=False, log=lambda s: None, sleep=lambda s: None)
    assert len(fake.submits) == 4                                  # carousel = ONE background for its 4 slides
    out = {o.stem: o for o in render_designs(p, names, log=lambda s: None)}
    assert set(out) == {"oferta", "carrusel-01", "carrusel-02", "carrusel-03", "carrusel-04", "ad-cuadrado",
                        "google-rectangulo"}
    assert Image.open(out["ad-cuadrado"]).size == (1080, 1080) and Image.open(out["google-rectangulo"]).size == (300, 250)
    doc = json.loads((out["oferta"].parent / "editable" / "oferta" / "doc.json").read_text())
    texts = {t["kind"]: t for t in doc["texts"]}
    assert texts["discount"]["text"] == "-25%" and texts["discount"]["button"]["shape"] == "circle"
    assert texts["price_before"]["strike"] and texts["deadline"]["text"] == "Válido hasta 31 dic"
    assert texts["tag"]["text"] == "OFERTA"
    svg = (out["oferta"].parent / "editable" / "oferta" / "oferta.svg").read_text()
    assert 'text-decoration="line-through"' in svg
    s2 = json.loads((out["carrusel-02"].parent / "editable" / "carrusel-02" / "doc.json").read_text())
    assert {t["kind"]: t["text"] for t in s2["texts"]}["title"] == "Notas de ámbar"   # your slide text wins
    s3 = json.loads((out["carrusel-03"].parent / "editable" / "carrusel-03" / "doc.json").read_text())
    assert {t["kind"]: t["text"] for t in s3["texts"]}["title"] == "Hecho para tu día"  # safe fallback, no Claude


# ---------- app web ----------

def _app(monkeypatch, tmp_path, fake=None):
    from fastapi.testclient import TestClient

    import vidios.images as im
    import vidios.pipeline as pl
    from vidios import webapp

    monkeypatch.setattr(cfg, "PROJECTS_DIR", tmp_path / "projects")
    import vidios.cli as cli

    monkeypatch.setattr(cli, "PROJECTS_DIR", tmp_path / "projects")
    (tmp_path / "projects").mkdir(exist_ok=True)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    fake = fake or FakeHiggsfield()
    monkeypatch.setattr(webapp, "_client", lambda: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    monkeypatch.setattr(im.time, "sleep", lambda s: None)
    return TestClient(webapp.create_app()), fake


def _wait(client, job_id, timeout=60):
    import threading
    import time as _t

    deadline = _t.monotonic() + timeout          # time.sleep is patched to a no-op in these tests: use the clock
    while _t.monotonic() < deadline:
        j = client.get(f"/api/trabajos/{job_id}").json()
        if j["status"] != "running":
            return j
        threading.Event().wait(0.05)
    raise AssertionError("el trabajo no terminó")


def test_webapp_end_to_end(monkeypatch, tmp_path):
    client, fake = _app(monkeypatch, tmp_path)
    monkeypatch.setenv("HF_API_KEY_ID", "id")
    monkeypatch.setenv("HF_API_KEY_SECRET", "secret")
    assert client.get("/").status_code == 200 and "Vidios" in client.get("/").text
    st = client.get("/api/estado").json()
    assert st == {"higgsfield": True, "claude": False}                     # booleans only, never the keys
    opts = client.get("/api/opciones").json()
    ids = {t["id"] for t in opts["templates"]}
    assert {"oferta", "carrusel", "ad-cuadrado", "google-rectangulo", "post-feed"} <= ids
    assert {"soul-cinema", "soul-2"} <= {m["id"] for m in opts["scene_models"]}
    assert "marketing-studio-image" in {m["id"] for m in opts["photo_models"]}

    photo = tmp_path / "bote.png"
    _png(photo, color=(30, 60, 160))
    r = client.post("/api/proyectos", files=[("fotos", ("bote.png", photo.read_bytes(), "image/png"))],
                    data={"nombre": "termo", "tipo": "producto"})
    assert r.status_code == 200 and r.json()["name"] == "termo"
    assert client.post("/api/proyectos", files=[("fotos", ("x.txt", b"hola", "text/plain"))]).status_code == 400

    body = {"brand": {"name": "Termos MTY", "colors": {"primary": "#F2C230", "accent": "#E63946", "text": "nope"}},
            "copy": {"title": "Frío 24 horas", "subtitle": "Acero doble pared.", "cta": "Compra",
                     "price": "$499", "price_before": "$699"}}
    d = client.put("/api/proyectos/termo", json=body).json()
    assert d["brand"]["colors"]["primary"] == "#F2C230" and d["brand"]["colors"].get("text") != "nope"  # bad hex ignored
    saved = yaml.safe_load((tmp_path / "projects" / "termo" / "project.yaml").read_text())
    assert saved["copy"]["price_before"] == "$699" and saved["subject"]["type"] == "producto"    # rest untouched

    choice = {"plantillas": ["oferta", "carrusel"], "fotos": False}
    est = client.post("/api/proyectos/termo/estimar", json=choice).json()
    cheap = client.post("/api/proyectos/termo/estimar", json={**choice, "modelo_escena": "soul-2"}).json()
    assert est["usd"] == pytest.approx(0.08) and cheap["usd"] == pytest.approx(0.01) and len(est["jobs"]) == 2
    assert client.post("/api/proyectos/termo/estimar", json={**choice, "modelo_escena": "nano-banana-pro-edit"}).status_code == 400

    job = _wait(client, client.post("/api/proyectos/termo/generar", json={**choice, "modelo_escena": "soul-2"}).json()["job"])
    assert job["status"] == "done", job["log"]
    assert all(u.endswith("/higgsfield-ai/soul/v2/standard") for u, _ in fake.submits) and len(fake.submits) == 2
    d = client.get("/api/proyectos/termo").json()
    assert {x["id"] for x in d["designs"]} == {"oferta", "carrusel-01", "carrusel-02", "carrusel-03", "carrusel-04"}
    first = d["designs"][0]
    assert client.get(first["png"]).status_code == 200 and client.get(first["editor"]).status_code == 200
    assert client.post("/api/proyectos/termo/estimar", json=choice).json()["usd"] == 0      # never charged twice

    n = len(fake.submits)
    client.put("/api/proyectos/termo", json={"copy": {"title": "Nuevo título"}})
    job = _wait(client, client.post("/api/proyectos/termo/textos", json=choice).json()["job"])
    assert job["status"] == "done" and len(fake.submits) == n                              # re-typesetting is free
    oferta = tmp_path / "projects" / "termo" / "output" / "designs" / "editable" / "oferta" / "doc.json"
    assert {t["kind"]: t["text"] for t in json.loads(oferta.read_text())["texts"]}["title"] == "Nuevo título"

    job = _wait(client, client.post("/api/proyectos/termo/editar",
                                    json={"imagen": "fondo-oferta", "instruccion": "mármol blanco"}).json()["job"])
    assert job["status"] == "done", job["log"] and len(fake.submits) == n + 1
    assert "mármol blanco" in fake.submits[-1][1]["prompt"]


def test_webapp_security_and_errors(monkeypatch, tmp_path):
    client, _ = _app(monkeypatch, tmp_path)
    for var in ("HF_API_KEY_ID", "HF_API_KEY_SECRET", "HF_KEY"):
        monkeypatch.delenv(var, raising=False)
    photo = tmp_path / "p.png"
    _png(photo)
    client.post("/api/proyectos", files=[("fotos", ("p.png", photo.read_bytes(), "image/png"))], data={"nombre": "x1"})
    (tmp_path / "projects" / "x1" / ".env").write_text("HF_KEY=secreto")
    assert client.get("/archivos/x1/.env").status_code == 404                      # only output/refs/brand
    assert client.get("/archivos/x1/project.yaml").status_code == 404
    assert client.get("/archivos/x1/refs/../../x1/.env").status_code == 404
    assert client.get("/api/proyectos/..%2Fetc").status_code in (400, 404)
    r = client.post("/api/proyectos/x1/generar", json={"plantillas": ["oferta"]})
    assert r.status_code == 400 and "HF_API_KEY_ID" in r.json()["error"]            # clear message without keys
    assert client.post("/api/proyectos/x1/generar", json={"plantillas": ["inventada"]}).status_code == 400
    assert client.get("/api/proyectos/no-existe").status_code == 404



# ---------- a prueba de fallos con la API real ----------

def test_every_payload_matches_documented_schema(project_dir):
    """Every image/video request Vidios can build passes the documented schema (no 422 on the first real run)."""
    from vidios.images import all_design_names, image_jobs, job_mode

    for kind in ("perfume", "moto"):
        _product_project(project_dir, kind)
        p = cfg.load_project("prueba")
        refs = ["https://cdn.test/a.jpg", "https://cdn.test/b.jpg", "https://cdn.test/c.jpg"]
        for key, mcfg in p.settings["image_models"].items():
            assert mcfg.get("allowed_fields"), key
            for job in image_jobs(p, None, all_design_names(p), True):
                prompt = (prompts.build_scene_prompt(p, job, job.get("layout", ""), "", mcfg)
                          if job_mode(p, job) == "composite" else
                          prompts.build_image_prompt(p, job, "a bottle", 3, job.get("layout", ""), "", mcfg))
                use_refs = refs if "foto" in mcfg["uses"] and job_mode(p, job) != "composite" else []
                if mcfg.get("min_refs") and not use_refs:
                    continue
                payload = prompts.build_image_payload(p, mcfg, prompt, use_refs, job.get("aspect_ratio") or "4:5")
                prompts.validate_payload(key, mcfg, payload)          # raises with a clear message if not
        for tier in p.settings["tiers"]:
            pv = cfg.load_project("prueba", tier)
            kf = "https://cdn.test/frame.png" if prompts.first_frame_needed(pv) else None
            for shot in pv.shots():
                prompt = prompts.build_prompt(pv, shot, "a bottle", 3, has_keyframe=bool(kf))
                payload = prompts.build_payload(pv, shot, prompt, refs, kf)
                prompts.validate_payload(pv.model_key, pv.model, payload)
        for key in ("wan-3-i2v", "kling-2.5-turbo-i2v"):                 # the other cheap models too
            pv = cfg.load_project("prueba", "economico")
            pv.model_key, pv.model = key, pv.settings["models"][key]
            for shot in pv.shots():
                payload = prompts.build_payload(pv, shot, prompts.build_prompt(pv, shot, "", 0, True), refs, "https://cdn.test/f.png")
                prompts.validate_payload(key, pv.model, payload)


def test_validate_payload_catches_mistakes_before_spending():
    from vidios.config import ConfigError

    mcfg = {"path": "x/y", "allowed_fields": ["prompt", "aspect_ratio"], "fields": {"aspect_ratio": "aspect_ratio"},
            "aspect_ratios": ["1:1", "16:9"], "min_refs": 1, "refs_field": "image_urls"}
    with pytest.raises(ConfigError) as e:
        prompts.validate_payload("m", mcfg, {"prompt": "hola", "aspect_ratio": "4:5", "num_images": 1})
    msg = str(e.value)
    assert "num_images" in msg and "4:5" in msg and "al menos 1" in msg and "no se gastó nada" in msg


def test_api_errors_are_clear_and_stop_on_balance(project_dir):
    from vidios.higgsfield import HiggsfieldError
    from vidios.images import generate_images

    def handler(request):
        if request.url.path.endswith("/files/generate-upload-url"):
            return httpx.Response(200, json={"upload_url": "https://storage.test/put/1",
                                             "public_url": "https://cdn.test/r1", "upload_headers": {}})
        if request.url.host == "storage.test":
            return httpx.Response(200)
        return httpx.Response(403, json={"detail": "Insufficient balance"}, headers={"X-Correlation-ID": "abc-123"})

    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba")
    client = HiggsfieldClient("id", "secret", transport=httpx.MockTransport(handler), sleep=lambda s: None)
    with pytest.raises(HiggsfieldError) as e:
        generate_images(p, client, designs=[], log=lambda s: None, sleep=lambda s: None)
    msg = str(e.value)
    assert "Saldo insuficiente" in msg and "Insufficient balance" in msg and "abc-123" in msg
    assert e.value.status_code == 403

    calls = {"n": 0}

    def flaky(request):                       # 423 / 503 are retried, 422 explains the field
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(423, json={"detail": "blocked"})
        if calls["n"] == 2:
            return httpx.Response(503, json={"detail": "admission_control_unavailable"})
        return httpx.Response(422, json={"detail": [{"loc": ["body", "aspect_ratio"], "msg": "Input should be '1:1'"}]})

    c2 = HiggsfieldClient("id", "secret", transport=httpx.MockTransport(flaky), sleep=lambda s: None)
    with pytest.raises(HiggsfieldError) as e2:
        c2.submit("x/y", {"prompt": "hola"})
    assert calls["n"] == 3 and "aspect_ratio: Input should be '1:1'" in str(e2.value)


def test_status_url_from_submit_is_used_and_key_stays_on_api_host():
    seen = []

    def handler(request):
        seen.append(str(request.url))
        if request.method == "POST":
            return httpx.Response(200, json={"request_id": "r1", "status_url": "https://api.higgsfield.ai/requests/r1/status"})
        return httpx.Response(200, json={"status": "canceled"})

    c = HiggsfieldClient("id", "secret", transport=httpx.MockTransport(handler), sleep=lambda s: None)
    c.submit("a/b", {"prompt": "x"})
    with pytest.raises(GenerationFailed):
        c.wait("r1", poll_every=0)                             # 'canceled' is terminal (no endless polling)
    assert seen[-1] == "https://api.higgsfield.ai/requests/r1/status"


def test_revisar_preflight_and_real_probe(project_dir, monkeypatch):
    from vidios import doctor

    _product_project(project_dir, "perfume")
    monkeypatch.setenv("HF_API_KEY_ID", "id")
    monkeypatch.setenv("HF_API_KEY_SECRET", "secret")
    fake = FakeHiggsfield()
    real_handler = fake.handler

    def handler(request):
        if "/requests/vidios-check-" in str(request.url):
            return httpx.Response(404, json={"detail": "Request not found"})   # valid keys, unknown id
        return real_handler(request)

    fake.handler = handler
    lines = []
    r = doctor.run("prueba", probe=True, video=True, log=lines.append, client=make_client(fake))
    text = "\n".join(lines)
    assert not r.blocking, text
    assert "Higgsfield acepta tus llaves" in text and "pasan el esquema de Higgsfield" in text
    assert "Imagen real generada" in text and "Video real generado" in text
    paths = [u for u, _ in fake.submits]
    assert paths[0].endswith("/higgsfield-ai/soul/v2/standard")              # cheapest scene model for the probe
    assert paths[1].endswith("/bytedance/seedance-2.5/reference-to-video") and fake.submits[1][1]["resolution"] == "480p"

    def bad_keys(request):
        return httpx.Response(401, json={"detail": "Invalid credentials"})

    lines = []
    r = doctor.run(None, probe=True, log=lines.append,
                   client=HiggsfieldClient("id", "secret", transport=httpx.MockTransport(bad_keys), sleep=lambda s: None))
    assert any("rechazó tus llaves" in b for b in r.blocking)
    assert not any("Prueba real" in l for l in lines)                       # never spends with bad keys


def test_webapp_revisar_button(monkeypatch, tmp_path):
    client, _ = _app(monkeypatch, tmp_path)
    for var in ("HF_API_KEY_ID", "HF_API_KEY_SECRET", "HF_KEY"):
        monkeypatch.delenv(var, raising=False)
    job_id = client.post("/api/revisar", json={"probar": False}).json()["job"]
    job = _wait(client, job_id)
    assert job["status"] == "done" and job["result"]["blocking"] >= 1
    log = client.get(f"/api/trabajos/{job_id}").json()["log"]
    assert any("HF_API_KEY_ID" in line for line in log) and any("Todo listo" in l or "corregir" in l for l in log)



# ---------- modo económico: producto real + imagen a video barata ----------

def test_economico_tier_uses_faithful_first_frame_and_cheap_model(project_dir, tiny_mp4):
    _product_project(project_dir, "perfume")
    p = cfg.load_project("prueba", "economico")
    assert p.model_key == "hailuo-2.3-i2v" and prompts.first_frame_needed(p)
    final = cfg.load_project("prueba", "final")
    assert prompts.estimate_cost(p) < prompts.estimate_cost(final) / 3          # several times cheaper
    fake = FakeHiggsfield(video_bytes=tiny_mp4)
    qc = FakeClaude([BAD] + [GOOD] * 20)                                         # first take of 01 fails QC once
    generate(p, make_client(fake), only=["01", "02"], log=lambda s: None, sleep=lambda s: None, qc_client=qc)
    scenes = [(u, b) for u, b in fake.submits if u.endswith("/xai/grok-imagine-image-2.0")]
    videos = [(u, b) for u, b in fake.submits if u.endswith("/minimax/hailuo-2.3/standard/image-to-video")]
    assert len(scenes) == 2                                   # one faithful first frame per shot, reused on retry
    assert all("image_urls" not in b and "EMPTY scene" in b["prompt"] for _, b in scenes)
    assert len(videos) == 3                                   # 2 shots + 1 QC retry
    for _, b in videos:
        assert set(b) <= {"prompt", "duration", "image_url", "prompt_optimizer"}
        assert b["image_url"].startswith("https://cdn.test/ref") and b["duration"] == 6
        assert "Animate the provided opening frame" in b["prompt"] and "@Image" not in b["prompt"]
    assert videos[0][1]["image_url"] == videos[2][1]["image_url"]        # retry reused the same first frame
    st = load_state(p, "economico")
    frame = st.take("01-revelacion", 1)["keyframe_file"]
    assert (p.dir / frame).exists() and (p.dir / frame).parent.name == "keyframes"
    assert prompts.shot_duration({"durations": [6, 10]}, {"duration": 8}) == 6
    assert prompts.shot_duration({"durations": [6, 10]}, {"duration": 9}) == 10


# ---------- pósters de motos: pista, ficha técnica, agencia, financiamiento ----------

def _logo_png(path, text="MARCA"):
    from PIL import Image, ImageDraw

    im = Image.new("RGBA", (400, 100), (0, 0, 0, 0))
    ImageDraw.Draw(im).rectangle((10, 20, 390, 80), fill=(255, 255, 255, 255))
    im.save(path)
    return path


def test_moto_poster_templates_render_exact_text(project_dir):
    from PIL import Image

    from vidios.design import render_designs
    from vidios.images import generate_images, image_jobs

    _product_project(project_dir, "moto", copy={
        "model": "250SR", "title": "Hecha para explorar", "tagline": "Play to win!", "price": "$95,200 MXN",
        "price_label": "Precio 2026", "footer": "Matriz / San Pedro / Cumbres",
        "specs": [{"label": "Motor", "value": "249cc"}, {"label": "Potencia", "value": "27.5 hp"}],
        "finance_label": "Enganche", "finance_value": "10%", "finance_term": "60 meses",
        "legal": "Consulta términos y condiciones con tu asesor."})
    (project_dir / "brand").mkdir()
    p = cfg.load_project("prueba")
    p.data["brand"] = {"name": "Moto Norte", "logo": str(_logo_png(project_dir / "brand" / "logo.png")),
                       "logo2": str(_logo_png(project_dir / "brand" / "logo2.png")),
                       "partner_logos": [str(_logo_png(project_dir / "brand" / "a1.png")),
                                         str(_logo_png(project_dir / "brand" / "a2.png"))]}
    names = ["poster-pista", "ficha-tecnica", "agencia", "financiamiento"]
    # your real storefront photo replaces the AI scene for "agencia": nothing generated, nothing paid
    _png(project_dir / "brand" / "fachada.png", color=(90, 100, 120))
    assert "fondo-agencia" not in {j["id"] for j in image_jobs(p, None, names, False)}
    fake = FakeHiggsfield()
    generate_images(p, make_client(fake), designs=names, include_set=False, log=lambda s: None, sleep=lambda s: None)
    assert len(fake.submits) == 3
    pista = next(b for u, b in fake.submits if "racetrack" in b["prompt"])
    assert "no text" in pista["prompt"].lower() or "text" in pista["prompt"].lower()
    assert any("neon" in b["prompt"] for _, b in fake.submits)                 # each template brings its scene
    out = {o.stem: o for o in render_designs(p, names, log=lambda s: None)}
    assert Image.open(out["poster-pista"]).size == (1080, 1920)

    def doc(name):
        return json.loads((out[name].parent / "editable" / name / "doc.json").read_text())

    poster = {t["kind"]: t for t in doc("poster-pista")["texts"]}
    assert poster["model"]["text"] == "250SR" and poster["model"]["raster"]       # typed by Vidios, as artwork
    assert poster["tagline"]["text"] == "Play to win!"
    ficha = doc("ficha-tecnica")
    assert "Motor: 249cc; Potencia: 27.5 hp" in next(t["text"] for t in ficha["texts"] if t["kind"] == "specs")
    assert {l["name"] for l in ficha["layers"]} >= {"logo", "logo distribuidor", "especificaciones"}
    assert any(t["kind"] == "footer" and t["text"] == "Matriz / San Pedro / Cumbres" for t in ficha["texts"])
    agencia = {t["kind"]: t["text"] for t in doc("agencia")["texts"]}
    assert agencia["price_label"] == "Precio 2026" and agencia["price"] == "$95,200 MXN"
    fin = doc("financiamiento")
    assert {"financiamiento", "logos aliados"} <= {l["name"] for l in fin["layers"]}
    # layer files with "/" in their text are saved safely
    capas = list((out["ficha-tecnica"].parent / "editable" / "ficha-tecnica" / "capas").glob("*.png"))
    assert capas and all("/" not in c.name for c in capas)
    editor = (out["poster-pista"].parent / "editable" / "poster-pista" / "editor.html").read_text()
    assert json.dumps("título: 250SR")[1:-1] in editor     # the artwork title is a movable layer in the editor


def test_specs_and_financing_are_never_invented(project_dir):
    from PIL import Image

    from vidios.design import render_design

    tpl_f = cfg.load_named("designs", "ficha-tecnica")
    tpl_n = cfg.load_named("designs", "financiamiento")
    bg = project_dir / "bg.png"
    Image.new("RGB", (1080, 1350), (230, 230, 232)).save(bg)
    out = render_design(tpl_f, bg, {"model": "X1"}, {}, project_dir / "f", None)
    doc = json.loads((out.parent / "editable" / "f" / "doc.json").read_text())
    assert not any(l["name"] == "especificaciones" for l in doc["layers"])       # no specs given → none drawn
    out = render_design(tpl_n, bg, {"title": "Hola", "finance_label": "Enganche"}, {}, project_dir / "n", None)
    doc = json.loads((out.parent / "editable" / "n" / "doc.json").read_text())
    assert not any(l["name"] == "financiamiento" for l in doc["layers"])         # no value → no credit terms


def test_webapp_moto_fields_and_brand_assets(monkeypatch, tmp_path):
    client, _ = _app(monkeypatch, tmp_path)
    photo = tmp_path / "m.png"
    _png(photo)
    client.post("/api/proyectos", files=[("fotos", ("m.png", photo.read_bytes(), "image/png"))], data={"nombre": "moto1"})
    body = {"copy": {"model": "250NK", "tagline": "Play to win", "price_label": "Precio 2026", "footer": "Matriz / Sur",
                     "finance_value": "10%", "specs": [{"label": "Motor", "value": "249cc"}, {"label": "Peso", "value": ""}]}}
    d = client.put("/api/proyectos/moto1", json=body).json()
    assert d["copy"]["model"] == "250NK" and d["copy"]["specs"] == [{"label": "Motor", "value": "249cc"}]
    logo = _logo_png(tmp_path / "l.png")
    for tipo in ("logo2", "aliado", "aliado", "fachada"):
        r = client.post("/api/proyectos/moto1/logo", files=[("logo", ("l.png", logo.read_bytes(), "image/png"))],
                        data={"tipo": tipo})
        assert r.status_code == 200
    d = r.json()
    assert set(d["assets"]) >= {"logo2", "fachada", "aliado1", "aliado2"}
    assert len(d["brand"]["partner_logos"]) == 2
    assert client.delete("/api/proyectos/moto1/aliados").json()["brand"]["partner_logos"] == []
    assert client.post("/api/proyectos/moto1/logo", files=[("logo", ("l.png", b"x", "image/png"))],
                       data={"tipo": "../../etc"}).status_code == 400
    opts = client.get("/api/opciones").json()
    groups = {t["id"]: t["group"] for t in opts["templates"]}
    assert groups["poster-pista"] == "Redes" and groups["financiamiento"] == "Promoción"
    est = client.post("/api/proyectos/moto1/estimar", json={"plantillas": ["agencia"], "fotos": False}).json()
    assert est["usd"] == 0 and est["jobs"] == []                                  # storefront photo: free


# ---------- personalización por proyecto ----------

def test_design_overrides_and_scene_ids(project_dir):
    from vidios.design import apply_design_overrides, background_id, design_template, render_designs
    from vidios.images import generate_images, image_jobs

    tpl = cfg.load_named("designs", "poster-pista")
    t2 = apply_design_overrides(tpl, {"product_scale": 0.5, "product_shift": [0, -0.05], "hide": ["tagline"],
                                      "title_font": "wide", "title_color": "accent"})
    x, y, w, h = tpl["background"]["product_box"]
    nx, ny, nw, nh = t2["background"]["product_box"]
    assert nw == pytest.approx(w * 0.5, abs=1e-3) and ny + nh == pytest.approx(y + h - 0.05, abs=1e-3)   # floor kept
    assert nx + nw / 2 == pytest.approx(x + w / 2, abs=1e-3)
    assert not any(e["kind"] == "tagline" for e in t2["elements"])
    model = next(e for e in t2["elements"] if e["kind"] == "model")
    assert model["font"] == "wide" and model["color"] == "accent" and model["effect"] == "grunge"
    assert tpl["background"]["product_box"] == [x, y, w, h]                       # the template file is untouched

    _product_project(project_dir, "moto", copy={"model": "250SR", "tagline": "Play"})
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    generate_images(p, make_client(fake), designs=["poster-pista"], include_set=False, log=lambda s: None, sleep=lambda s: None)
    assert len(fake.submits) == 1 and background_id(p, "poster-pista") == "fondo-poster-pista"
    # moving / resizing the product: same scene, free
    p.data["design_overrides"] = {"poster-pista": {"product_scale": 0.8}}
    assert background_id(p, "poster-pista") == "fondo-poster-pista"
    generate_images(p, make_client(fake), designs=["poster-pista"], include_set=False, log=lambda s: None, sleep=lambda s: None)
    assert len(fake.submits) == 1
    render_designs(p, ["poster-pista"], log=lambda s: None)
    # another scene: a new background is generated, rendering keeps the old one until then
    p.data["design_overrides"] = {"poster-pista": {"style": "neon-rojo"}}
    new_id = background_id(p, "poster-pista")
    assert new_id.startswith("fondo-poster-pista-") and new_id in {j["id"] for j in image_jobs(p, None, ["poster-pista"], False)}
    assert render_designs(p, ["poster-pista"], log=lambda s: None)                 # falls back to the old scene
    generate_images(p, make_client(fake), designs=["poster-pista"], include_set=False, log=lambda s: None, sleep=lambda s: None)
    assert len(fake.submits) == 2 and "neon" in fake.submits[-1][1]["prompt"]
    p.data["design_overrides"] = {}                                              # back to the original: free
    generate_images(p, make_client(fake), designs=["poster-pista"], include_set=False, log=lambda s: None, sleep=lambda s: None)
    assert len(fake.submits) == 2
    p.data["design_overrides"] = {"poster-pista": {"style": "neon-rojo"}}
    from vidios.images import edit_image

    edit_image(p, make_client(fake), "fondo-poster-pista", "más neblina", log=lambda s: None)   # alias → current scene
    assert "más neblina" in fake.submits[-1][1]["prompt"] and "neon" in fake.submits[-1][1]["prompt"]


def test_webapp_tune_saves_only_safe_overrides(monkeypatch, tmp_path):
    client, _ = _app(monkeypatch, tmp_path)
    photo = tmp_path / "m.png"
    _png(photo)
    client.post("/api/proyectos", files=[("fotos", ("m.png", photo.read_bytes(), "image/png"))], data={"nombre": "m2"})
    opts = client.get("/api/opciones").json()
    poster = next(t for t in opts["templates"] if t["id"] == "poster-pista")
    assert poster["style"] == "pista-lluvia" and {"model", "tagline"} <= {k["id"] for k in poster["kinds"]}
    assert "neon-rojo" in opts["styles"] and "display" in opts["title_fonts"]
    body = {"design_overrides": {"poster-pista": {"style": "neon-rojo", "title_font": "wide", "title_color": "#FF0000",
                                                  "product_scale": 9, "product_shift": [0, 3], "hide": ["tagline", "<script>"],
                                                  "elements": {"model": {"font": "/etc/passwd"}}},
                                 "no-existe": {"style": "neon-rojo"}}}
    d = client.put("/api/proyectos/m2", json=body).json()
    ov = d["design_overrides"]
    assert set(ov) == {"poster-pista"}
    assert ov["poster-pista"] == {"style": "neon-rojo", "title_font": "wide", "title_color": "#FF0000",
                                  "product_scale": 1.6, "product_shift": [0, 0.2], "hide": ["tagline"]}
    d = client.put("/api/proyectos/m2", json={"design_overrides": {"poster-pista": {}}}).json()
    assert d["design_overrides"] == {}                                            # "como la plantilla"
