"""Estudio de video (vidios/video_studio.py): ideas de guion, video desde guion o foto, presentador con IA, clonar un
video, variaciones y traducción. Sin red: Higgsfield simulado (FakeHiggsfield) y Claude simulado (FakeClaude)."""

from __future__ import annotations

import json
import re
from types import SimpleNamespace

import pytest

from tests.test_service import Env, env  # noqa: F401
from tests.test_vidios import FakeHiggsfield, needs_ffmpeg, tiny_mp4  # noqa: F401
from vidios import video_scripts

SEEDANCE_PPS_720 = 0.275

GUION = {"titulo": "Prueba", "angulo": "Demostración",
         "escenas": [{"visual": "Close-up of the bottle on a marble table", "voz": "Tu noche empieza aquí."},
                     {"visual": "A hand sprays the perfume on a wrist", "voz": "Ámbar y vainilla que duran."}],
         "cierre": "Escríbenos y pide el tuyo"}


@pytest.fixture(autouse=True)
def real_videos(request, tiny_mp4):
    """Higgsfield answers with a real (tiny) mp4, so the free review of each video passes like in production."""
    if "env" in request.fixturenames:
        request.getfixturevalue("env").fake.video_bytes = tiny_mp4


class FakeClaude:
    """Answers every messages.create with the next canned JSON (as a text block)."""

    def __init__(self, *answers):
        self.answers, self.calls = list(answers), []
        self.messages = self

    def create(self, **kw):
        self.calls.append(kw)
        text = json.dumps(self.answers.pop(0), ensure_ascii=False)
        return SimpleNamespace(content=[SimpleNamespace(text=text)])


def use_claude(monkeypatch, fake):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "llave-de-prueba")
    monkeypatch.setattr(video_scripts, "_client", lambda client=None: fake)


def video_submits(fake):
    return [(url, body) for url, body in fake.submits if "seedance" in url]


# ----------------------------------------------------------------------------- ideas
def test_ideas_without_claude_are_free_safe_and_from_the_product(env):
    env.product(n_photos=1)
    est = env.estimate("video_ideas", {"cantidad": 3, "duracion": 10})
    assert est["free"] and est["blocked"] is None
    job = env.run("video_ideas", {"cantidad": 3, "duracion": 10})
    assert job["status"] == "done", job
    out = job["outputs"][0]
    assert out["kind"] == "json" and out["format"] == "guiones"
    ideas = out["copy"]["guiones"]
    assert len(ideas) == 3 and all(i["escenas"] for i in ideas)
    assert all(not video_scripts.mentions_price(i) for i in ideas)             # the product's price is never spoken
    assert all(video_scripts.spoken_words(i) <= 26 for i in ideas)             # fits 10 s
    assert env.fake.submits == [] and job["spent_usd"] == 0


def test_ideas_with_claude_drop_invented_prices_and_too_long_scripts(env, monkeypatch):
    env.product(n_photos=1)
    good = {"titulo": "Noche", "angulo": "Ritual", "escenas": [{"visual": "Bottle at night", "voz": "Tu ritual de noche."}],
            "cierre": "Pídelo hoy"}
    price = {**good, "cierre": "Solo $499 hoy"}
    long = {**good, "escenas": [{"visual": "x", "voz": "palabra " * 80}]}
    fake = FakeClaude({"ideas": [good, price, long]})
    use_claude(monkeypatch, fake)
    job = env.run("video_ideas", {"cantidad": 3, "duracion": 15, "brief": "para Día de las Madres"})
    ideas = job["outputs"][0]["copy"]["guiones"]
    assert ideas[0]["titulo"] == "Noche" and len(ideas) == 3
    assert all("$" not in i["cierre"] for i in ideas)
    prompt = fake.calls[0]["messages"][0]["content"]
    assert "Día de las Madres" in prompt and "$899" not in prompt                # prices never go to Claude


# ----------------------------------------------------------------------------- video desde guion
def test_video_from_script_estimate_run_and_payload(env):
    env.product(n_photos=2)
    opts = {"guion": GUION, "duracion": 8, "cantidad": 2, "formato": "vertical"}
    est = env.estimate("video_guion", opts)
    assert est["blocked"] is None and len(est["items"]) == 2
    assert est["usd"] == pytest.approx(2 * 8 * SEEDANCE_PPS_720, abs=0.01)
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    subs = video_submits(env.fake)
    assert len(subs) == 2
    url, body = subs[0]
    assert url.endswith("bytedance/seedance-2.5/reference-to-video")
    assert body["aspect_ratio"] == "9:16" and body["duration"] == 8 and body["generate_audio"] is True
    assert len(body["image_urls"]) == 2 and "video_urls" not in body
    assert '"Tu noche empieza aquí."' in body["prompt"] and "Spanish (Mexico)" in body["prompt"]
    assert "no on-screen text" in body["prompt"]
    ids = [o["format"] for o in job["outputs"]]
    assert len(ids) == 2 and all(o["kind"] == "video" for o in job["outputs"])
    assert job["outputs"][0]["copy"]["video_id"] == ids[0] and ids[0].endswith("-1")
    assert job["spent_usd"] == pytest.approx(est["usd"], abs=0.01)


def test_prompt_sentences_are_closed_so_scenes_and_lines_do_not_run_together(env):
    env.product(n_photos=1)
    opts = {"guion": GUION, "duracion": 8, "cantidad": 1, "formato": "vertical"}
    job = env.run("video_guion", opts, budget=env.estimate("video_guion", opts)["worst_usd"])
    assert job["status"] == "done", job
    prompt = video_submits(env.fake)[0][1]["prompt"]
    assert "on a marble table. The off-screen narrator says" in prompt
    assert "on a wrist. The off-screen narrator says" in prompt
    assert re.search(r"[a-z0-9] (The|At the end|Keep|No subtitles|All speech|Client brief)\b", prompt) is None, prompt


def test_script_too_long_or_with_invented_price_is_blocked_before_spending(env):
    env.product(n_photos=1)
    long = {**GUION, "escenas": [{"visual": "x", "voz": "uno dos tres " * 6}, {"visual": "y", "voz": "uno dos tres " * 6}]}
    est = env.estimate("video_guion", {"guion": long, "duracion": 5})
    assert est["blocked"]["code"] == "invalid" and "palabras" in est["blocked"]["message"]
    invented = {**GUION, "cierre": "Hoy a solo $499"}
    est = env.estimate("video_guion", {"guion": invented, "duracion": 15})
    assert est["blocked"] and "precio" in est["blocked"]["message"]
    real = {**GUION, "cierre": "Llévatelo en $899 MXN"}                        # written exactly like the product
    assert env.estimate("video_guion", {"guion": real, "duracion": 15})["blocked"] is None
    r = env.job("video_guion", {"guion": invented, "duracion": 15}, budget=50)
    assert r.status_code == 400 and env.fake.submits == []


def test_video_from_photo_uses_the_real_photo_as_first_frame(env):
    names = env.product(n_photos=2)
    opts = {"guion": GUION, "duracion": 6, "foto": names[1]}
    est = env.estimate("video_guion", opts)
    job = env.run("video_guion", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    url, body = video_submits(env.fake)[0]
    assert url.endswith("bytedance/seedance-2.5/image-to-video")
    assert body["image_url"].startswith("https://cdn.test/") and "image_urls" not in body and "aspect_ratio" not in body
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "video_guion",
                                   "options": {**opts, "foto": "no-existe.png"}})
    assert r.status_code == 404


def test_budget_lower_than_one_video_is_refused(env):
    env.product(n_photos=1)
    r = env.job("video_guion", {"guion": GUION, "duracion": 10}, budget=0.5)
    assert r.status_code == 402 and env.fake.submits == []


# ----------------------------------------------------------------------------- presentador
def test_presenter_portrait_is_made_once_per_account_and_reused(env):
    env.product(n_photos=1)
    opts = {"guion": GUION, "duracion": 8, "presentador": "sofia"}
    est = env.estimate("video_presentador", opts)
    assert any("retrato de Sofía" in i["what"] for i in est["items"])
    job = env.run("video_presentador", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    grok = [b for u, b in env.fake.submits if "grok-imagine" in u]
    assert len(grok) == 1 and "fictional person" in grok[0]["prompt"]
    _, body = video_submits(env.fake)[0]
    assert len(body["image_urls"]) == 2                                       # presenter first, then the product
    assert "The presenter is the person in @Image1" in body["prompt"] and "@Image2" in body["prompt"]
    assert "The presenter says in Spanish (Mexico)" in body["prompt"]
    again = env.estimate("video_presentador", opts)
    assert not any("retrato" in i["what"] for i in again["items"])
    bad = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "video_presentador",
                                     "options": {**opts, "presentador": "nadie"}})
    assert bad.status_code == 400


# ----------------------------------------------------------------------------- clonar
@needs_ffmpeg
def test_reference_video_upload_and_clone(env, tiny_mp4, monkeypatch):
    env.product(n_photos=1)
    up = env.post(f"{env.purl}/videos-referencia", files={"file": ("mi.mp4", tiny_mp4, "video/mp4")})
    assert up.status_code == 200, up.text
    name = up.json()["name"]
    assert name.endswith(".mp4") and up.json()["seconds"] == pytest.approx(2, abs=0.3)
    bad = env.post(f"{env.purl}/videos-referencia", files={"file": ("x.mp4", b"no es video" * 10, "video/mp4")})
    assert bad.status_code == 400
    audio = b"\x00\x00\x00\x20ftypM4A " + b"\x00" * 40                        # audio-only MP4: not a video
    assert env.post(f"{env.purl}/videos-referencia", files={"file": ("a.m4a", audio, "audio/mp4")}).status_code == 400

    analysis = {"escenas": [{"visual": "Fast handheld push-in"}, {"visual": "Overhead reveal"}], "ritmo": "quick cuts",
                "camara": "handheld phone", "estilo": "warm daylight", "habla": "narrador"}
    use_claude(monkeypatch, FakeClaude(analysis))
    opts = {"guion": GUION, "duracion": 8, "referencia": name}
    est = env.estimate("video_clonar", opts)
    job = env.run("video_clonar", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    _, body = video_submits(env.fake)[0]
    assert len(body["video_urls"]) == 1 and "reference video @Video1" in body["prompt"]
    assert "Fast handheld push-in" in body["prompt"] and "quick cuts" in body["prompt"]
    missing = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "video_clonar",
                                         "options": {**opts, "referencia": "deadbeefdeadbeef.mp4"}})
    assert missing.status_code == 404


# ----------------------------------------------------------------------------- variaciones y traducir
def test_variations_and_translation_start_from_a_studio_video(env, monkeypatch):
    env.product(n_photos=1)
    first = env.run("video_guion", {"guion": GUION, "duracion": 8}, budget=10)
    vid = first["outputs"][0]["format"]

    hook = {**GUION, "escenas": [{"visual": "Extreme close-up of the cap opening", "voz": "¿Hueles eso?"}]}
    est = env.estimate("video_variaciones", {"video": vid, "guion": hook, "formato": "cuadrado", "cantidad": 2})
    assert est["blocked"] is None and len(est["items"]) == 2
    var = env.run("video_variaciones", {"video": vid, "guion": hook, "formato": "cuadrado", "cantidad": 2}, budget=10)
    assert var["status"] == "done", var
    _, body = video_submits(env.fake)[-1]
    assert body["aspect_ratio"] == "1:1" and len(body["video_urls"]) == 1 and '"¿Hueles eso?"' in body["prompt"]

    blocked = env.estimate("video_traducir", {"video": vid, "idioma": "en"})
    assert blocked["blocked"]["code"] == "invalid"                           # no text AI: it is said, nothing spent
    translated = {"lineas": ["Your night starts here.", "Amber and vanilla that last.", "Message us to get yours"]}
    use_claude(monkeypatch, FakeClaude(translated))
    assert env.estimate("video_traducir", {"video": vid, "idioma": "es"})["blocked"]["message"].startswith("Ese video ya")
    tr = env.run("video_traducir", {"video": vid, "idioma": "en"}, budget=10)
    assert tr["status"] == "done", tr
    _, body = video_submits(env.fake)[-1]
    assert '"Your night starts here."' in body["prompt"] and "English (US)" in body["prompt"]
    assert "Close-up of the bottle on a marble table" in body["prompt"]      # visuals are never translated
    assert tr["outputs"][0]["copy"]["idioma"] == "en"
    nope = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "video_variaciones",
                                      "options": {"video": "v-00000000-1", "guion": hook}})
    assert nope.status_code == 404


def test_resumed_job_does_not_pay_twice(env):
    env.product(n_photos=1)
    from vidios import video_studio

    r = env.job("video_guion", {"guion": GUION, "duracion": 6}, budget=10)
    jid = r.json()["job_id"]
    assert env.service.run_next()
    first = len(video_submits(env.fake))
    project = env.service.ws.load(env.acc, env.pid)
    state = video_studio.studio_state(project)
    sid = video_studio.run_id({"job_id": jid})
    assert state.take(sid, 1)["status"] == "completed" and first == 1
    spent = state.spent
    # same run again (what a restart does): nothing new is sent or charged
    from vidios.service_kinds import RunContext
    from vidios.video_studio_models import VideoGuionOpts

    ctx = RunContext(ws=env.service.ws, job={"job_id": jid, "account_id": env.acc, "product_id": env.pid},
                     opts=VideoGuionOpts.model_validate({"guion": GUION, "duracion": 6}), log=lambda s: None,
                     client_factory=env.factory, canceled=lambda: False, budget_left=lambda: 10.0)
    outs = video_studio.run("video_guion", ctx)
    assert len(outs) == 1 and len(video_submits(env.fake)) == first
    assert video_studio.studio_state(project).spent == spent


def test_invented_figures_in_any_language_are_blocked_and_product_data_is_allowed(env):
    env.product(n_photos=1)                                   # specs: "Contenido 100 ml", price "$899 MXN"
    cases = {"Only 19 dollars today": True, "Hoy con 30 de descuento": True, "Frete grátis": True, "Compra 2x1": True,
             "Dura 24 horas": True, "Botella de 100 ml": False, "Llévatelo en $899 MXN": False}
    for line, blocked in cases.items():
        g = {**GUION, "cierre": line}
        est = env.estimate("video_guion", {"guion": g, "duracion": 15, "idioma": "en" if "dollars" in line else "es"})
        assert bool(est["blocked"]) is blocked, (line, est["blocked"])
    shown = {**GUION, "escenas": [{"visual": "A sign that says 50% off next to the bottle", "voz": ""}]}
    assert env.estimate("video_guion", {"guion": shown, "duracion": 8})["blocked"]


def test_silent_video_cannot_be_translated_and_presenter_can_stay_silent(env, monkeypatch):
    env.product(n_photos=1)
    silent = {**GUION, "escenas": [{"visual": "Bottle on a table", "voz": ""}], "cierre": ""}
    first = env.run("video_guion", {"guion": silent, "duracion": 6, "voz": "sin_voz"}, budget=10)
    vid = first["outputs"][0]["format"]
    use_claude(monkeypatch, FakeClaude())
    est = env.estimate("video_traducir", {"video": vid, "idioma": "en"})
    assert est["blocked"]["message"] == "Ese video no tiene voz que traducir"
    from vidios import video_studio

    assert video_studio._voice("sin_voz", "sofia") == "sin_voz" and video_studio._voice(None, "sofia") == "presentador"


def test_a_video_that_cannot_be_downloaded_does_not_lose_the_others(env, monkeypatch):
    env.product(n_photos=1)
    from vidios.higgsfield import HiggsfieldClient, HiggsfieldError

    real = HiggsfieldClient.download
    calls = {"n": 0}

    def flaky(self, url, dest):
        calls["n"] += 1
        if calls["n"] == 1:
            raise HiggsfieldError("se cortó la descarga")
        return real(self, url, dest)

    monkeypatch.setattr(HiggsfieldClient, "download", flaky)
    job = env.run("video_guion", {"guion": GUION, "duracion": 6, "cantidad": 2}, budget=10)
    assert job["status"] == "done", job
    assert [o["format"][-1] for o in job["outputs"]] == ["2"]           # video 1 is paid and polled again on resume
    assert job["spent_usd"] == pytest.approx(2 * 6 * SEEDANCE_PPS_720, abs=0.01)
    assert not list(env.pdir.glob("output/estudio-video/videos/*/.*.tmp"))
