import json
import shutil

import httpx
import pytest
import yaml

from vidios import config as cfg
from vidios import prompts
from vidios.higgsfield import GenerationFailed, HiggsfieldClient, extract_output_urls
from vidios.pipeline import generate, load_state, select_take, selected_clips

PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082"
)


@pytest.fixture
def project_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(cfg, "PROJECTS_DIR", tmp_path)
    pdir = tmp_path / "prueba"
    (pdir / "refs").mkdir(parents=True)
    for i, name in enumerate(("frente.png", "lado.png", "atras.png")):
        (pdir / "refs" / name).write_bytes(PNG + bytes([i]))  # distinct files -> distinct uploads
    data = cfg.project_template("prueba", "moto", "noche-azul", "comercial-5-tomas", "seedance-2.5-ref")
    data["vehicle"]["description"] = "matte black sport motorcycle with gold wheels"
    data["shots"] = {"04-detalle-faro": {"skip": True}, "02-macro-rueda": {"duration": 6, "extra": "wet gravel"}}
    (pdir / "project.yaml").write_text(yaml.safe_dump(data), encoding="utf-8")
    return pdir


def test_load_project_and_overrides(project_dir):
    p = cfg.load_project("prueba")
    ids = [s["id"] for s in p.shots()]
    assert "04-detalle-faro" not in ids and len(ids) == 4
    macro = next(s for s in p.shots() if s["id"] == "02-macro-rueda")
    assert macro["duration"] == 6 and macro["extra"] == "wet gravel"
    assert len(p.references) == 3
    assert cfg.validate_project(p) == []


def test_every_vehicle_type_style_and_shot_builds(project_dir):
    for vtype in cfg.list_named("vehicles"):
        for style in cfg.list_named("styles"):
            data = yaml.safe_load((project_dir / "project.yaml").read_text())
            data["vehicle"]["type"] = vtype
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
    data["vehicle"]["type"] = "racer"
    data["vehicle"]["rider"] = False
    (project_dir / "project.yaml").write_text(yaml.safe_dump(data))
    p = cfg.load_project("prueba")
    text = prompts.build_prompt(p, p.shots()[0], "white GT3 race car", 3)
    assert "racetrack" in text and "ridden by" not in text and "at the limit" in text


def test_prompt_trimmed_to_model_limit(project_dir):
    p = cfg.load_project("prueba")
    p.model = {**p.model, "prompt_max_chars": 900}
    text = prompts.build_prompt(p, p.shots()[0], "bike", 3)
    assert len(text) <= 900
    assert "Action:" in text and "Camera:" in text  # essentials survive


def test_payload_seedance_and_kling(project_dir):
    p = cfg.load_project("prueba")
    shot = next(s for s in p.shots() if s["id"] == "02-macro-rueda")
    payload = prompts.build_payload(p, shot, "x", ["u1", "u2"])
    assert payload["image_urls"] == ["u1", "u2"]
    assert payload["duration"] == 6 and payload["aspect_ratio"] == "9:16" and payload["resolution"] == "1080p"
    assert payload["generate_audio"] is True and payload["bitrate_mode"] == "high"

    p.model = p.settings["models"]["kling-o3-ref"]
    payload = prompts.build_payload(p, {**shot, "duration": 40}, "x", ["u1"], keyframe_url="kf")
    assert payload["image_urls"] == ["kf", "u1"] and payload["first_frame_url"] == "kf"
    assert payload["duration"] == 15 and payload["sound"] == "on" and payload["mode"] == "pro"
    assert "resolution" not in payload


def test_extract_output_urls():
    assert extract_output_urls({"video": {"url": "v"}}) == ["v"]
    assert extract_output_urls({"images": [{"url": "a"}, {"url": "b"}]}) == ["a", "b"]


class FakeHiggsfield:
    """In-memory fake of the Higgsfield REST API."""

    def __init__(self, fail_shot=None):
        self.requests = {}
        self.submits = []
        self.uploads = 0
        self.fail_shot = fail_shot

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/files/generate-upload-url"):
            assert request.headers["Authorization"] == "Key id:secret"
            self.uploads += 1
            n = self.uploads
            return httpx.Response(200, json={
                "upload_url": f"https://storage.test/put/{n}", "public_url": f"https://cdn.test/ref{n}.png",
                "content_type": "image/png", "upload_headers": {"x-amz-tagging": "temp=1"},
            })
        if url.startswith("https://storage.test/put/"):
            assert "Authorization" not in request.headers  # never leak credentials to storage
            assert request.headers["x-amz-tagging"] == "temp=1"
            return httpx.Response(200)
        if url.startswith("https://cdn.test/out/"):
            return httpx.Response(200, content=b"fake-mp4")
        if "/requests/" in url and url.endswith("/status"):
            rid = url.split("/requests/")[1].split("/")[0]
            r = self.requests[rid]
            r["polls"] += 1
            if r["polls"] < 2:
                return httpx.Response(200, json={"status": "in_progress", "request_id": rid})
            if r["fail"]:
                return httpx.Response(200, json={"status": "failed", "request_id": rid, "error": "boom"})
            return httpx.Response(200, json={"status": "completed", "request_id": rid,
                                             "video": {"url": f"https://cdn.test/out/{rid}.mp4"}})
        if request.method == "POST" and url.startswith("https://api.higgsfield.ai/"):
            assert request.headers.get("Idempotency-Key")
            body = json.loads(request.content)
            rid = f"req{len(self.submits) + 1}"
            fail = bool(self.fail_shot and self.fail_shot in body["prompt"])
            self.requests[rid] = {"polls": 0, "fail": fail}
            self.submits.append((url, body))
            return httpx.Response(200, json={"status": "queued", "request_id": rid, "status_url": "x"})
        return httpx.Response(404, text=url)


def make_client(fake):
    return HiggsfieldClient("id", "secret", transport=httpx.MockTransport(fake.handler), sleep=lambda s: None)


def test_full_generation_resume_and_select(project_dir):
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield()
    client = make_client(fake)
    logs = []
    generate(p, client, takes=2, log=logs.append, sleep=lambda s: None)

    assert fake.uploads == 3
    assert len(fake.submits) == 8  # 4 shots x 2 takes
    url, body = fake.submits[0]
    assert url.endswith("/bytedance/seedance-2.5/reference-to-video")
    assert body["image_urls"] == [f"https://cdn.test/ref{i}.png" for i in (1, 2, 3)]
    state = load_state(p)
    for shot in state.data["shots"].values():
        assert all(t["status"] == "completed" and (p.dir / t["file"]).exists() for t in shot["takes"])

    # second run: nothing re-uploaded or re-submitted
    generate(p, client, takes=2, log=logs.append, sleep=lambda s: None)
    assert fake.uploads == 3 and len(fake.submits) == 8

    select_take(p, "01-dron-drift", 2)
    clips = selected_clips(p)
    assert clips[0].name == "01-dron-drift_t2.mp4" and len(clips) == 4


def test_failed_take_is_reported_not_fatal(project_dir):
    p = cfg.load_project("prueba")
    fake = FakeHiggsfield(fail_shot="Camera: extreme low-angle")
    logs = []
    generate(p, make_client(fake), log=logs.append, sleep=lambda s: None)
    state = load_state(p)
    assert state.take("02-macro-rueda", 1)["status"] == "failed"
    assert "boom" in state.take("02-macro-rueda", 1)["error"]
    assert state.take("01-dron-drift", 1)["status"] == "completed"
    assert any("fallaron" in line for line in logs)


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


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg no instalado")
def test_assemble_real_ffmpeg(project_dir, tmp_path):
    import subprocess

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
