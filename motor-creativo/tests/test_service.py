"""Motor creativo como servicio interno de Riverrun (contrato: chatbot-platform/docs/motor-creativo.md).

Sin red: Higgsfield simulado (FakeHiggsfield), sitio de marca por httpx.MockTransport, sin Claude.
Los trabajos se corren con Service.run_next() en el hilo de la prueba (determinista)."""

from __future__ import annotations

import json
import os
import shutil
import uuid
from io import BytesIO

import httpx
import pytest
import yaml
from fastapi.testclient import TestClient

from tests.test_vidios import FakeHiggsfield, _fast_cutout, _png, make_client, needs_ffmpeg, tiny_mp4  # noqa: F401
from vidios import brand_dna
from vidios import config as cfg
from vidios.service import Service, create_app

TOKEN = "token-de-prueba-123"
H = {"Authorization": f"Bearer {TOKEN}"}


# ----------------------------------------------------------------------------- fixtures
class Env:
    def __init__(self, root, fake):
        self.root, self.fake = root, fake
        self.factory = lambda: make_client(self.fake)
        self.service = Service(root, start=False, client_factory=lambda: self.factory())
        self.client = TestClient(create_app(self.service, token=TOKEN))
        self.acc, self.pid = str(uuid.uuid4()), str(uuid.uuid4())

    def restart(self):
        self.service = Service(self.root, start=False, client_factory=lambda: self.factory())
        self.client = TestClient(create_app(self.service, token=TOKEN))

    # http helpers
    def get(self, url, **kw):
        return self.client.get(url, headers=H, **kw)

    def post(self, url, **kw):
        return self.client.post(url, headers=H, **kw)

    def put(self, url, **kw):
        return self.client.put(url, headers=H, **kw)

    def delete(self, url, **kw):
        return self.client.delete(url, headers=H, **kw)

    @property
    def purl(self):
        return f"/cuentas/{self.acc}/productos/{self.pid}"

    @property
    def pdir(self):
        return self.root / "cuentas" / self.acc / "productos" / self.pid

    def product(self, n_photos=2, **body):
        payload = {"title": "Perfume Noir", "description": "Ámbar y vainilla", "price": "$899 MXN",
                   "price_before": "$1,199 MXN", "subject_type": "perfume",
                   "copy": {"title": "Noir, intenso de noche", "subtitle": "Ámbar y vainilla para tus noches.",
                            "cta": "Compra"}, "specs": [{"label": "Contenido", "value": "100 ml"}], "variants": 1}
        payload.update(body)
        r = self.put(self.purl, json=payload)
        assert r.status_code == 200, r.text
        names = [self.photo(color=(60 * i, 0, 0))["name"] for i in range(n_photos)]
        return names

    def photo(self, color=(200, 0, 0), name="foto.png", content=None):
        if content is None:
            buf = BytesIO()
            tmp = self.root / f"tmp-{uuid.uuid4().hex}.png"
            _png(tmp, color=color)
            content = tmp.read_bytes()
            tmp.unlink()
            buf.write(content)
        r = self.post(f"{self.purl}/fotos", files={"file": (name, content, "image/png")})
        assert r.status_code == 200, r.text
        return r.json()

    def job(self, kind, options=None, budget=0.0, key=None, product=True):
        body = {"account_id": self.acc, "product_id": self.pid if product else None, "kind": kind,
                "options": options or {}, "budget_usd": budget}
        if key:
            body["idempotency_key"] = key
        return self.post("/trabajos", json=body)

    def estimate(self, kind, options=None):
        r = self.post("/estimar", json={"account_id": self.acc, "product_id": self.pid, "kind": kind,
                                        "options": options or {}})
        assert r.status_code == 200, r.text
        return r.json()

    def run(self, kind, options=None, budget=0.0, **kw):
        r = self.job(kind, options, budget, **kw)
        assert r.status_code == 202, r.text
        jid = r.json()["job_id"]
        assert self.service.run_next()
        return self.get(f"/trabajos/{jid}").json()

    def approve_cutout(self):
        job = self.run("recorte")
        assert job["status"] == "done", job
        r = self.post(f"{self.purl}/recorte/aprobar", json={"aprobar": True})
        assert r.json()["status"] == "approved"


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("HF_API_KEY_ID", "id-secreto-123")
    monkeypatch.setenv("HF_API_KEY_SECRET", "valor-secreto-456")
    return Env(tmp_path / "data", FakeHiggsfield())


# ----------------------------------------------------------------------------- auth, health, startup
def test_auth_missing_and_wrong_token(env):
    for headers in ({}, {"Authorization": "Bearer otro"}, {"Authorization": TOKEN}):
        r = env.client.get("/salud", headers=headers)
        assert r.status_code == 401 and r.json()["error"]["code"] == "auth"
    r = env.client.put(env.purl, json={"title": "x"})
    assert r.status_code == 401


def test_salud_booleans_only(env):
    r = env.get("/salud")
    assert r.status_code == 200
    data = r.json()
    assert data["ok"] is True and data["higgsfield"] is True and data["claude"] is False
    assert {"version", "ffmpeg", "rembg", "workers", "queued", "running"} <= set(data)
    assert "secreto" not in r.text


def test_refuses_to_start_without_token(env, monkeypatch):
    monkeypatch.delenv("MOTOR_TOKEN", raising=False)
    monkeypatch.delenv("MOTOR_ALLOW_NO_TOKEN", raising=False)
    with pytest.raises(RuntimeError, match="MOTOR_TOKEN"):
        create_app(env.service)
    monkeypatch.setenv("MOTOR_ALLOW_NO_TOKEN", "1")
    assert TestClient(create_app(env.service)).get("/salud").status_code == 200
    monkeypatch.setenv("MOTOR_TOKEN", "x" * 20)
    assert TestClient(create_app(env.service)).get("/salud").status_code == 401


def test_cli_servicio_without_token_fails_clearly(monkeypatch, capsys):
    from vidios import cli

    monkeypatch.delenv("MOTOR_TOKEN", raising=False)
    monkeypatch.delenv("MOTOR_ALLOW_NO_TOKEN", raising=False)
    monkeypatch.setenv("MOTOR_DATA_DIR", str(os.getcwd()))
    monkeypatch.setattr("vidios.service.Service", lambda *a, **k: None)
    assert cli.main(["servicio"]) == 1
    assert "MOTOR_TOKEN" in capsys.readouterr().err


# ----------------------------------------------------------------------------- validation
def test_validation_ids_fields_and_files(env):
    r = env.put("/cuentas/no-es-uuid/productos/" + env.pid, json={"title": "x"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid" and "account_id" in r.json()["error"]["message"]
    r = env.put(env.purl, json={"title": "x", "inventado": 1})
    assert r.status_code == 400 and "inventado" in r.json()["error"]["message"]
    r = env.put(env.purl, json={"subject_type": "nave-espacial"})
    assert r.status_code == 400 and "subject_type" in r.json()["error"]["message"]
    r = env.put(env.purl, json={"variants": 99})
    assert r.status_code == 400
    env.product(n_photos=0)
    r = env.post(f"{env.purl}/fotos", files={"file": ("virus.exe", b"MZ...", "application/octet-stream")})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid"
    r = env.post(f"{env.purl}/fotos", files={"file": ("foto.jpg", b"esto no es una imagen", "image/jpeg")})
    assert r.status_code == 400
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "pintar"})
    assert r.status_code == 400
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "imagenes",
                                   "options": {"solo": ["../../etc"]}})
    assert r.status_code == 400 and "options" in r.json()["error"]["message"]
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": str(uuid.uuid4()), "kind": "recorte"})
    assert r.status_code == 404 and r.json()["error"]["code"] == "not_found"
    assert env.get("/trabajos/nada").status_code == 400
    assert env.get(f"/trabajos/{uuid.uuid4()}").status_code == 404


# ----------------------------------------------------------------------------- brand
def _logo_png():
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (600, 200), (0, 0, 0, 0))
    ImageDraw.Draw(img).rounded_rectangle((10, 10, 590, 190), 40, fill=(230, 180, 40, 255))
    buf = BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def test_brand_put_logo_and_inheritance(env):
    brand = {"name": "Casa Noir", "colors": {"primary": "#e3b341", "on_primary": "#111111"},
             "contact": {"whatsapp": "+52 81 1234 5678"}, "voice": {"tone": ["cercano"]}, "fonts": ["Inter"]}
    r = env.put(f"/cuentas/{env.acc}/marca", json=brand)
    assert r.status_code == 200 and r.json() == {"ok": True}
    r = env.post(f"/cuentas/{env.acc}/marca/logo", files={"file": ("mi logo.png", _logo_png(), "image/png")})
    assert r.status_code == 200 and r.json()["logo"] == "logo.png"
    bfile = env.root / "cuentas" / env.acc / "marca" / "brand.yaml"
    data = yaml.safe_load(bfile.read_text())
    assert data["confirmed"]["name"] and data["confirmed"]["logo"] and not data["confirmed"]["contact.email"]
    assert data["colors"]["primary"] == "#E3B341" and data["web_fonts"] == ["Inter"]

    env.product(n_photos=1)
    p = cfg.load_project(str(env.pdir))
    assert p.data["brand"]["name"] == "Casa Noir"
    assert p.data["brand"]["contact"]["whatsapp"] == "+52 81 1234 5678"
    assert p.data["brand"]["logo"].endswith("marca/brand/logo.png") and os.path.isabs(p.data["brand"]["logo"])

    # a later PUT without the logo key keeps it; logo "" (not confirmed) drops it from the designs
    env.put(f"/cuentas/{env.acc}/marca", json={"name": "Casa Noir 2"})
    assert yaml.safe_load(bfile.read_text())["logo"] == "brand/logo.png"
    env.put(f"/cuentas/{env.acc}/marca", json={"name": "Casa Noir 2", "logo": ""})
    assert "logo" not in cfg.load_project(str(env.pdir)).data["brand"]

    assert env.put(f"/cuentas/{env.acc}/marca", json={"colors": {"primary": "rojo"}}).status_code == 400
    r = env.post(f"/cuentas/{env.acc}/marca/logo", files={"file": ("x.gif", b"GIF89a", "image/gif")})
    assert r.status_code == 400
    evil = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    r = env.post(f"/cuentas/{env.acc}/marca/logo", files={"file": ("x.svg", evil, "image/svg+xml")})
    assert r.status_code == 400 and r.json()["error"]["code"] == "invalid"


@pytest.mark.skipif(not shutil.which("rsvg-convert"), reason="rsvg-convert no instalado")
def test_svg_logo_is_rasterized(env):
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#0A3D91"/></svg>'
    r = env.post(f"/cuentas/{env.acc}/marca/logo", files={"file": ("logo.svg", svg, "image/svg+xml")})
    assert r.status_code == 200 and r.json()["logo"] == "logo.png"
    from PIL import Image

    with Image.open(env.root / "cuentas" / env.acc / "marca" / "brand" / "logo.png") as im:
        assert im.format == "PNG" and im.width == 1200


# ----------------------------------------------------------------------------- products and photos
def test_product_put_photos_and_delete(env):
    r = env.put(env.purl, json={"title": "Tenis", "price": "$899 MXN", "subject_type": "", "specs": ["Talla: 26"]})
    assert r.json() == {"ok": True, "refs": 0}
    data = yaml.safe_load((env.pdir / "project.yaml").read_text())
    assert data["subject"]["type"] == "producto" and data["motor"]["auto_type"] is True
    assert data["copy"]["price"] == "$899 MXN" and data["copy"]["specs"] == [{"label": "Talla", "value": "26"}]
    assert data["marca_dir"] == "../../marca" and data["product"]["title"] == "Tenis"

    first = env.photo(color=(10, 10, 10))
    assert first["refs"] == 1 and first["name"].startswith("01-") and first["name"].endswith(".png")
    again = env.photo(color=(10, 10, 10))
    assert again == first                                  # same photo: no duplicate
    second = env.photo(color=(90, 10, 10))
    assert second["name"].startswith("02-") and second["refs"] == 2

    # updating keeps photos; changing the type re-templates the commercial
    r = env.put(env.purl, json={"title": "Tenis", "subject_type": "calzado", "variants": 2})
    assert r.json()["refs"] == 2
    data = yaml.safe_load((env.pdir / "project.yaml").read_text())
    assert data["subject"]["type"] == "calzado" and len(data["variants"]) == 2

    assert env.delete(f"{env.purl}/fotos/../project.yaml").status_code == 404
    assert env.delete(f"{env.purl}/fotos/nada.png").status_code == 404
    r = env.delete(f"{env.purl}/fotos/{first['name']}")
    assert r.json() == {"ok": True, "refs": 1}
    assert env.delete(env.purl).json() == {"ok": True}
    assert not env.pdir.exists()
    assert env.get(f"{env.purl}/recorte").status_code == 404


# ----------------------------------------------------------------------------- cut-out review
def test_recorte_flow(env):
    names = env.product(n_photos=2)
    st = env.get(f"{env.purl}/recorte").json()
    assert st["status"] == "pending" and st["file"] is None and st["hero_ref"] == f"refs/{names[0]}"
    assert env.post(f"{env.purl}/recorte/aprobar", json={"aprobar": True}).status_code == 400

    est = env.estimate("recorte")
    assert est["free"] is True and est["usd"] == 0
    job = env.run("recorte")
    assert job["status"] == "done" and job["outputs"][0]["kind"] == "image"
    assert job["outputs"][0]["path"].startswith("output/cutouts/") and job["outputs"][0]["width"]
    st = env.get(f"{env.purl}/recorte").json()
    assert st["status"] == "review" and st["file"].startswith("output/cutouts/")

    assert env.post(f"{env.purl}/recorte/aprobar", json={"aprobar": True}).json()["status"] == "approved"
    st = env.post(f"{env.purl}/recorte/aprobar", json={"aprobar": True, "foto": f"refs/{names[1]}"}).json()
    assert st["status"] == "review" and st["hero_ref"] == f"refs/{names[1]}"
    assert env.post(f"{env.purl}/recorte/aprobar", json={"aprobar": False}).json()["status"] == "rejected"
    r = env.post(f"{env.purl}/recorte/aprobar", json={"foto": "refs/../project.yaml"})
    assert r.status_code == 400


# ----------------------------------------------------------------------------- estimates and the cut-out gate
def test_estimar_blocked_cutout_then_price(env):
    env.product(n_photos=1)
    est = env.estimate("imagenes")
    assert est["blocked"]["code"] == "blocked_cutout" and est["usd"] > 0
    r = env.job("imagenes", budget=50)
    assert r.status_code == 409 and r.json()["error"]["code"] == "blocked_cutout"
    env.approve_cutout()
    est = env.estimate("imagenes")
    assert est["blocked"] is None and est["free"] is False and est["usd"] > 0 and est["worst_usd"] >= est["usd"]
    assert est["items"] and all({"what", "usd"} <= set(i) for i in est["items"])
    one = env.estimate("imagenes", {"solo": ["01-hero"]})
    assert one["usd"] < est["usd"] and len(one["items"]) == 1


def test_worst_case_includes_qc_retries(env, monkeypatch):
    env.product(n_photos=1)
    base = env.estimate("comercial", {"calidad": "borrador"})
    monkeypatch.setenv("ANTHROPIC_API_KEY", "x")          # QC on: each shot may be retried max_retries times
    with_qc = env.estimate("comercial", {"calidad": "borrador"})
    retries = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")["qc"]["max_retries"]
    assert with_qc["usd"] == base["usd"] and with_qc["worst_usd"] == pytest.approx(base["usd"] * (1 + retries), abs=0.02)
    bad = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "comercial",
                                     "options": {"calidad": "ultra"}})
    assert bad.status_code == 400


def test_budget_exceeded(env):
    env.product(n_photos=1)
    env.approve_cutout()
    r = env.job("anuncios", {"plataformas": ["meta"]}, budget=0.01)
    assert r.status_code == 402 and r.json()["error"]["code"] == "budget_exceeded"
    assert not [j for j in env.service.queue.jobs.values() if j["kind"] == "anuncios"]


# ----------------------------------------------------------------------------- anuncios
def test_anuncios_with_generation_then_free_recompose(env):
    env.put(f"/cuentas/{env.acc}/marca", json={"name": "Casa Noir", "contact": {"whatsapp": "+52 81 1234 5678"}})
    env.post(f"/cuentas/{env.acc}/marca/logo", files={"file": ("logo.png", _logo_png(), "image/png")})
    env.product(n_photos=1)
    env.approve_cutout()
    opts = {"plataformas": ["meta", "tiktok"], "objetivo": "whatsapp", "variantes": 1}
    est = env.estimate("anuncios", opts)
    assert est["usd"] > 0 and not est["free"]
    job = env.run("anuncios", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    assert job["spent_usd"] == pytest.approx(est["usd"], abs=0.01) and job["spent_usd"] <= est["worst_usd"]
    images = [o for o in job["outputs"] if o["kind"] == "image"]
    assert {o["platform"] for o in images} == {"meta", "tiktok"}
    story = next(o for o in images if o["format"] == "meta-historia")
    assert (story["width"], story["height"]) == (1440, 2560) and story["copy"]["headline"]
    assert story["path"] == "output/anuncios/meta/meta-historia-1.jpg" and len(story["sha256"]) == 64
    assert {o["kind"] for o in job["outputs"]} == {"image", "zip", "csv"}
    assert all(o["bytes"] > 0 for o in job["outputs"])

    free = env.estimate("anuncios", {**opts, "sin_generar": True})
    assert free["free"] is True and free["blocked"] is None
    again = env.run("anuncios", {**opts, "sin_generar": True, "promocion": "2x1 este sábado", "textos_nuevos": True})
    assert all("2x1 este sábado" in (o["copy"].get("texto_principal") or o["copy"].get("texto"))
               for o in again["outputs"] if o["kind"] == "image")
    assert again["status"] == "done" and again["spent_usd"] == 0
    google = env.estimate("anuncios", {"plataformas": ["google"], "sin_generar": True})
    assert google["blocked"]["code"] == "invalid"            # google backgrounds were never generated


# ----------------------------------------------------------------------------- comercial and video_anuncio
@needs_ffmpeg
def test_comercial_borrador_then_video_anuncio(env, tiny_mp4):
    env.fake = FakeHiggsfield(video_bytes=tiny_mp4)
    env.product(n_photos=0)
    blocked = env.estimate("video_anuncio")
    assert blocked["blocked"]["code"] == "invalid" and "foto" in blocked["blocked"]["message"] and blocked["free"]
    env.product(n_photos=1)
    fotos = env.run("video_anuncio", {"duracion": 6, "gancho": "Tu noche empieza aquí"})     # no commercial yet: free
    assert fotos["status"] == "done" and fotos["spent_usd"] == 0, fotos
    assert fotos["outputs"][0]["kind"] == "video" and abs(fotos["outputs"][0]["duration"] - 6) < 0.3
    opts = {"calidad": "borrador", "tomas": ["01", "02"]}
    est = env.estimate("comercial", opts)
    assert len(est["items"]) == 2 and est["usd"] > 0
    job = env.run("comercial", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    final = next(o for o in job["outputs"] if o["format"] == "comercial")
    assert final["path"] == "output/borrador/final.mp4" and final["duration"] > 0
    assert job["spent_usd"] == pytest.approx(est["usd"], abs=0.01)
    assert env.estimate("comercial", opts)["usd"] == 0       # finished takes are never charged again

    va = env.estimate("video_anuncio", {"objetivo": "whatsapp", "duracion": 8})
    assert va["free"] and va["blocked"] is None
    job = env.run("video_anuncio", {"objetivo": "whatsapp", "duracion": 8})
    assert job["status"] == "done", job
    out = job["outputs"][0]
    assert out["kind"] == "video" and out["path"].endswith(".mp4") and 0 < out["duration"] <= 8.5   # short takes: shorter ad
    assert out["width"] is None and job["spent_usd"] == 0
    bad = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "video_anuncio",
                                     "options": {"duracion": 500}})
    assert bad.status_code == 400


# ----------------------------------------------------------------------------- marca (Brand DNA)
def test_marca_job_with_mock_site(env, monkeypatch):
    from tests.test_brand_dna import ROOT, FakeSite

    monkeypatch.setattr(brand_dna, "TRANSPORT", FakeSite().transport)
    assert env.post("/estimar", json={"account_id": env.acc, "kind": "marca",
                                      "options": {"url": "no es link"}}).status_code == 400
    job = env.run("marca", {"url": ROOT}, product=False)
    assert job["status"] == "done", job
    assert job["product_id"] is None
    perfil = next(o for o in job["outputs"] if o["kind"] == "json")
    assert perfil["path"] == "marca_extraida/perfil.json"
    r = env.get(f"/archivos/{env.acc}/marca/marca_extraida/perfil.json")
    data = r.json()
    assert data["profile"]["name"] == "Tienda Demo" and len(data["products"]) > 0
    logo = next((o for o in job["outputs"] if o["kind"] == "image"), None)
    if logo:
        assert env.get(f"/archivos/{env.acc}/marca/{logo['path']}").status_code == 200
    assert not (env.root / "cuentas" / env.acc / "marca" / "brand.yaml").exists()   # confirmed brand untouched
    for bad in ("marca_extraida/fuente/productos.json", "marca_extraida/brand/../fuente/productos.json",
                "marca_extraida/brand.yaml", "marca/brand/../brand.yaml", f"productos/{env.pid}/project.yaml"):
        assert env.get(f"/archivos/{env.acc}/marca/{bad}").status_code == 404, bad


# ----------------------------------------------------------------------------- queue: idempotency, busy, cancel
def test_idempotency_and_busy(env):
    env.product(n_photos=1)
    a = env.job("recorte", key="k-1")
    b = env.job("recorte", key="k-1")
    assert a.status_code == b.status_code == 202 and a.json() == b.json()
    busy = env.job("recorte", key="k-2")
    assert busy.status_code == 409 and busy.json()["error"]["code"] == "busy"
    other = env.job("disenos", {"sin_generar": True}, key="k-1")
    assert other.status_code == 400
    assert env.post(f"{env.purl}/fotos", files={"file": ("f.png", b"x", "image/png")}).status_code == 409
    assert env.delete(env.purl).status_code == 409
    assert env.service.run_next()
    assert env.job("recorte", key="k-1").json() == a.json()      # finished: same key, same job
    assert env.get(f"/trabajos/{a.json()['job_id']}").json()["status"] == "done"


def test_cancel_queued_and_running(env):
    env.product(n_photos=1)
    env.approve_cutout()
    jid = env.job("imagenes", budget=50).json()["job_id"]
    r = env.post(f"/trabajos/{jid}/cancelar")
    assert r.json()["status"] == "canceled"
    assert not env.service.run_next()

    service = env.service

    class CancelOnFirstSubmit(FakeHiggsfield):
        def handler(self, request):
            resp = super().handler(request)
            if request.method == "POST" and "/files/" not in str(request.url) and len(self.submits) == 1:
                service.queue.cancel(current["id"])
            return resp

    env.fake = CancelOnFirstSubmit()
    current = {"id": env.job("imagenes", budget=50).json()["job_id"]}
    assert env.service.run_next()
    job = env.get(f"/trabajos/{current['id']}").json()
    assert job["status"] == "canceled" and len(env.fake.submits) == 1
    assert job["spent_usd"] > 0 and any("Cancel" in line for line in job["log"])
    assert env.post(f"/trabajos/{uuid.uuid4()}/cancelar").status_code == 404


def test_restart_recovery_and_retention(env):
    env.product(n_photos=1)
    jid = env.job("recorte").json()["job_id"]
    assert env.service.queue.claim()["job_id"] == jid           # running when the motor "dies"
    env.restart()
    job = env.get(f"/trabajos/{jid}").json()
    assert job["status"] == "queued" and "reinició" in job["log"][-1]
    assert env.service.run_next()
    assert env.get(f"/trabajos/{jid}").json()["status"] == "done"

    # too many restarts: error with a clear Spanish message
    path = env.root / "trabajos" / f"{jid}.json"
    data = json.loads(path.read_text())
    data.update(status="running", resumes=2, finished_at=None)
    path.write_text(json.dumps(data))
    env.restart()
    job = env.get(f"/trabajos/{jid}").json()
    assert job["status"] == "error" and job["error"]["code"] == "motor_error" and "reinició" in job["error"]["message"]

    # retention: finished long ago -> deleted on load
    data = json.loads(path.read_text())
    data["finished_at"] = "2020-01-01T00:00:00Z"
    path.write_text(json.dumps(data))
    env.restart()
    assert not path.exists() and env.get(f"/trabajos/{jid}").status_code == 404


def test_queue_file_writes_are_atomic(env):
    env.product(n_photos=1)
    jid = env.job("recorte").json()["job_id"]
    files = list((env.root / "trabajos").iterdir())
    assert [f.name for f in files] == [f"{jid}.json"]
    assert json.loads(files[0].read_text())["status"] == "queued"


# ----------------------------------------------------------------------------- Higgsfield errors
class StatusHiggsfield(FakeHiggsfield):
    def __init__(self, status):
        super().__init__()
        self.status = status

    def handler(self, request):
        if str(request.url).startswith("https://api.higgsfield.ai/"):
            return httpx.Response(self.status, json={"detail": "nope"})
        return super().handler(request)


@pytest.mark.parametrize("status,code", [(401, "higgsfield_auth"), (403, "higgsfield_balance")])
def test_higgsfield_errors_are_mapped(env, status, code):
    env.product(n_photos=1)
    env.approve_cutout()
    env.fake = StatusHiggsfield(status)
    job = env.run("imagenes", budget=50)
    assert job["status"] == "error" and job["error"]["code"] == code
    assert "secreto" not in json.dumps(job) and "Traceback" not in json.dumps(job)


def test_unexpected_request_error_is_contract_json(env, monkeypatch):
    import vidios.service as service_module

    monkeypatch.setattr(service_module.Service, "health", lambda self: 1 / 0)
    client = TestClient(create_app(env.service, token=TOKEN), raise_server_exceptions=False)
    r = client.get("/salud", headers=H)
    assert r.status_code == 500 and r.json()["error"]["code"] == "motor_error" and "division" not in r.text


def test_unexpected_engine_error_is_motor_error(env, monkeypatch):
    env.product(n_photos=1)
    import vidios.cutout_batch as cb

    monkeypatch.setattr(cb, "cut_one", lambda *a, **k: (_ for _ in ()).throw(KeyError("/ruta/interna")))
    job = env.run("recorte")
    assert job["status"] == "error" and job["error"]["code"] == "motor_error"
    assert "/ruta/interna" not in job["error"]["message"]


# ----------------------------------------------------------------------------- files
def test_archivos_only_refs_and_output(env, tmp_path):
    names = env.product(n_photos=1)
    env.run("recorte")
    base = f"/archivos/{env.acc}/{env.pid}"
    r = env.get(f"{base}/refs/{names[0]}")
    assert r.status_code == 200 and r.headers["x-content-type-options"] == "nosniff"
    assert r.content == (env.pdir / "refs" / names[0]).read_bytes()
    (env.pdir / "output" / "state.json").write_text("{}")
    for bad in ("project.yaml", "output/state.json", "refs/../project.yaml", "refs/%2e%2e/project.yaml",
                "..%2f..%2f..%2ftrabajos", "output", "refs/nada.png"):
        assert env.get(f"{base}/{bad}").status_code == 404, bad
    secret = tmp_path / "secreto.txt"
    secret.write_text("no")
    (env.pdir / "output" / "enlace.txt").symlink_to(secret)
    assert env.get(f"{base}/output/enlace.txt").status_code == 404
    other = str(uuid.uuid4())
    assert env.get(f"/archivos/{other}/{env.pid}/refs/{names[0]}").status_code == 404
    assert env.get(f"/archivos/{env.acc}/no-uuid/refs/x").status_code == 400


# ----------------------------------------------------------------------------- real worker threads and uvicorn entry
def test_worker_threads_run_jobs_and_capture_prints(env, monkeypatch):
    import time

    import vidios.cutout_batch as cb

    env.product(n_photos=1)
    real = cb.cut_one

    def noisy(*a, **k):
        print("línea impresa por el motor")
        return real(*a, **k)

    monkeypatch.setattr(cb, "cut_one", noisy)
    svc = Service(env.root, workers=2, client_factory=env.factory)
    client = TestClient(create_app(svc, token=TOKEN))
    try:
        assert client.get("/salud", headers=H).json()["workers"] == 2
        jid = client.post("/trabajos", headers=H, json={"account_id": env.acc, "product_id": env.pid,
                                                        "kind": "recorte"}).json()["job_id"]
        deadline = time.time() + 30
        while time.time() < deadline:
            job = client.get(f"/trabajos/{jid}", headers=H).json()
            if job["status"] in ("done", "error", "canceled"):
                break
            time.sleep(0.05)
        assert job["status"] == "done" and job["progress"] == 1.0
        assert "línea impresa por el motor" in job["log"]
    finally:
        svc.stop()


def test_module_app_for_uvicorn(env, monkeypatch):
    import importlib

    import vidios.service as service_module

    monkeypatch.setenv("MOTOR_TOKEN", TOKEN)
    monkeypatch.setenv("MOTOR_DATA_DIR", str(env.root))
    monkeypatch.setattr(service_module, "Service", lambda: Service(env.root, start=False))
    service_module.__dict__.pop("app", None)
    try:
        app = importlib.import_module("vidios.service").app
        assert TestClient(app).get("/salud", headers=H).status_code == 200
    finally:
        service_module.__dict__.pop("app", None)
