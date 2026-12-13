"""Fase 1 · punto 4: recorte en lote con revisión + catálogo, marca, anuncios y video de anuncio en la app.
Sin red: fotos por httpx.MockTransport, Higgsfield simulado (FakeHiggsfield), sin Claude."""

from __future__ import annotations

import json
import threading
import time
from io import BytesIO

import pytest
import yaml

from tests.test_catalog import CDN, FakeCDN, _img_bytes, _product, env, make_brand  # noqa: F401
from tests.test_vidios import FakeHiggsfield, _png, make_client
from vidios import brand_dna, catalog, cutout_batch
from vidios import config as cfg


def _noise_bytes(size=(900, 900)):
    import random

    from PIL import Image

    rnd = random.Random(7)
    img = Image.new("RGB", size)
    img.putdata([(rnd.randrange(256), rnd.randrange(256), rnd.randrange(256)) for _ in range(size[0] * size[1])])
    buf = BytesIO()
    img.save(buf, "JPEG")
    return buf.getvalue()


PRODUCTS = [
    _product("tenis-leon", "Tenis León", "1299.00", "1599.00", [f"{CDN}/a.jpg", f"{CDN}/b.jpg"]),
    _product("bolsa-cuero", "Bolsa de cuero", "", "", [f"{CDN}/c.jpg"], product_type="Bolsas", tags=()),
    _product("ruido", "Gorra ruidosa", "349.5", "", [f"{CDN}/noise.jpg"], product_type="Gorras", tags=()),
]


@pytest.fixture
def cat(env, monkeypatch):
    root, cdn = env
    cdn.files["/s/files/noise.jpg"] = _noise_bytes()
    make_brand(root, products=PRODUCTS)
    monkeypatch.setattr(brand_dna, "TRANSPORT", cdn.transport)
    return root, cdn


@pytest.fixture
def app(cat, monkeypatch):
    from fastapi.testclient import TestClient

    import vidios.images as im
    import vidios.pipeline as pl
    from vidios import webapp

    fake = FakeHiggsfield()
    monkeypatch.setattr(webapp, "_client", lambda: make_client(fake))
    monkeypatch.setattr(pl.time, "sleep", lambda s: None)
    monkeypatch.setattr(im.time, "sleep", lambda s: None)
    return TestClient(webapp.create_app()), fake, cat[0]


def _wait(client, job_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        j = client.get(f"/api/trabajos/{job_id}").json()
        if j["status"] != "running":
            return j
        threading.Event().wait(0.05)
    raise AssertionError("el trabajo no terminó")


def _import(log=lambda s: None):
    return catalog.import_products("demo", log=log)


# ----------------------------------------------------------------------------- batch cut-out + review
def test_cut_all_statuses_with_one_failure(cat):
    names = _import()
    logs: list[str] = []
    res = {r["project"]: r for r in cutout_batch.cut_all("demo", log=logs.append)}
    assert set(res) == set(names) and len(res) == 3
    ok = res["demo-tenis-leon"]
    assert ok["status"] == "ok" and ok["state"] == "review" and ok["approved"] is None
    assert ok["file"].startswith("output/cutouts/") and ok["hero_ref"].startswith("refs/01-")
    assert ok["plainness"] > 0.9 and 0 < ok["fill"] <= 1
    bad = res["demo-ruido"]
    assert bad["status"] == "error" and "no es liso" in bad["error"] and not bad["file"]
    assert res["demo-bolsa-cuero"]["status"] == "ok"                 # the failure did not stop the batch
    assert any("demo-ruido" in line and "✗" in line for line in logs)
    stored = json.loads((cfg.PROJECTS_DIR / "demo-tenis-leon" / "output" / "cutouts" / "review.json").read_text())
    assert stored["status"] == "ok" and stored["approved"] is None and stored["hero_sha"]
    # only some, and a second run reuses the cut-out (approval kept unless --forzar)
    cutout_batch.approve("demo", "demo-tenis-leon", True)
    again = cutout_batch.cut_all("demo", ["demo-tenis-leon"], log=lambda s: None)
    assert [r["state"] for r in again] == ["approved"]
    forced = cutout_batch.cut_all("demo", ["demo-tenis-leon"], force=True, log=lambda s: None)
    assert forced[0]["state"] == "review"
    with pytest.raises(cfg.ConfigError, match="no son productos|No son productos"):
        cutout_batch.cut_all("demo", ["otro"])


def test_approve_reject_and_pick_hero_are_persisted(cat):
    _import()
    cutout_batch.cut_all("demo", log=lambda s: None)
    rev = cutout_batch.approve("demo", "demo-tenis-leon", True)
    assert rev["state"] == "approved"
    p = cfg.load_project("demo-tenis-leon")
    assert cutout_batch.review_of(p)["approved"] is True
    rev = cutout_batch.approve("demo", "demo-bolsa-cuero", False)
    assert rev["state"] == "rejected"
    with pytest.raises(cfg.ConfigError, match="No hay un recorte listo"):
        cutout_batch.approve("demo", "demo-ruido", True)              # an error can't be approved
    # pick photo 2 as hero: project.yaml gets subject.hero_ref, the cut-out is redone and needs review again
    rec = cutout_batch.set_hero("demo", "demo-tenis-leon", 2, log=lambda s: None)
    data = yaml.safe_load((cfg.PROJECTS_DIR / "demo-tenis-leon" / "project.yaml").read_text())
    assert data["subject"]["hero_ref"].startswith("refs/02-") and rec["hero_ref"] == data["subject"]["hero_ref"]
    assert rec["status"] == "ok" and rec["state"] == "review"
    assert (cfg.PROJECTS_DIR / "demo-tenis-leon" / "project.yaml").read_text().startswith("# Proyecto Vidios")
    with pytest.raises(cfg.ConfigError, match="elige un número"):
        cutout_batch.set_hero("demo", "demo-tenis-leon", 9)
    with pytest.raises(cfg.ConfigError, match="no es una de las fotos"):
        cutout_batch.set_hero("demo", "demo-tenis-leon", "project.yaml")
    # hand-editing the hero in project.yaml also invalidates the approval
    cutout_batch.approve("demo", "demo-tenis-leon", True)
    data["subject"]["hero_ref"] = sorted(p.dir.glob("refs/01-*"))[0].relative_to(p.dir).as_posix()
    (p.dir / "project.yaml").write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    assert cutout_batch.review_of(cfg.load_project("demo-tenis-leon"))["state"] in ("review", "pending")


def test_rejected_cutout_blocks_faithful_generation_but_plan_works(cat, monkeypatch, capsys):
    from vidios import cli
    from vidios.higgsfield import HiggsfieldError
    from vidios.images import generate_images

    _import()
    cutout_batch.cut_all("demo", log=lambda s: None)
    cutout_batch.approve("demo", "demo-tenis-leon", False)
    p = cfg.load_project("demo-tenis-leon")
    fake = FakeHiggsfield()
    with pytest.raises(HiggsfieldError, match="rechazado"):
        generate_images(p, make_client(fake), designs=["post-feed"], include_set=False, log=lambda s: None,
                        sleep=lambda s: None)
    assert fake.submits == []                                          # nothing was spent
    p2 = cfg.load_project("demo-bolsa-cuero")                         # pending (never reviewed)
    with pytest.raises(HiggsfieldError, match="no está aprobado"):
        generate_images(p2, make_client(fake), designs=["post-feed"], include_set=False, log=lambda s: None,
                        sleep=lambda s: None)
    assert cli.main(["plan", "demo-tenis-leon"]) == 0                 # free commands still work
    assert cli.main(["catalogo", "lista", "demo"]) == 0
    # option off -> not blocked
    real = cutout_batch.settings
    monkeypatch.setattr(cutout_batch, "settings", lambda: {**real(), "require_cutout_approval": False})
    cutout_batch.require_approved(p)


def test_cli_import_auto_cuts_and_aprobar(cat, capsys):
    from vidios import cli

    assert cli.main(["catalogo", "importar", "demo", "--sin-recorte"]) == 0
    assert not (cfg.PROJECTS_DIR / "demo-tenis-leon" / "output" / "cutouts" / "review.json").exists()
    assert cli.main(["catalogo", "importar", "demo"]) == 0
    out = capsys.readouterr().out
    assert "listos para revisar" in out and "catalogo aprobar demo" in out
    assert cli.main(["catalogo", "aprobar", "demo", "demo-tenis-leon", "demo-bolsa-cuero"]) == 0
    assert "recorte aprobado" in capsys.readouterr().out
    assert cli.main(["catalogo", "aprobar", "demo", "demo-bolsa-cuero", "--rechazar"]) == 0
    assert cutout_batch.review_of(cfg.load_project("demo-bolsa-cuero"))["state"] == "rejected"
    assert cli.main(["catalogo", "aprobar", "demo", "demo-tenis-leon", "--foto", "2"]) == 0
    p = cfg.load_project("demo-tenis-leon")
    assert p.vehicle["hero_ref"].startswith("refs/02-") and cutout_batch.review_of(p)["state"] == "approved"
    assert cli.main(["catalogo", "recortar", "demo", "--solo", "demo-ruido", "--forzar"]) == 0
    assert cli.main(["catalogo", "aprobar", "demo", "demo-ruido"]) == 1        # error can't be approved


# ----------------------------------------------------------------------------- app: catálogo
def test_import_job_and_grid(app):
    client, fake, root = app
    r = client.post("/api/marcas/demo/importar", json={})
    j = _wait(client, r.json()["job"])
    assert j["status"] == "done", j["log"]
    assert len(j["result"]["projects"]) == 3 and any("listos para revisar" in x for x in j["log"])
    g = client.get("/api/marcas/demo/catalogo").json()
    items = {i["project"]: i for i in g["items"]}
    assert g["running"] is None and len(items) == 3
    leon = items["demo-tenis-leon"]
    assert leon["price"] == "$1,299 MXN" and leon["price_before"] == "$1,599 MXN" and leon["title"] == "Tenis León"
    assert items["demo-bolsa-cuero"]["price"] == ""                    # never invented
    assert leon["state"] == "review" and leon["cutout"].startswith("/archivos/demo-tenis-leon/output/cutouts/")
    assert leon["photo"].startswith("/archivos/demo-tenis-leon/refs/") and len(leon["refs"]) == 2
    assert client.get(leon["cutout"]).status_code == 200 and client.get(leon["refs"][1]["url"]).status_code == 200
    assert items["demo-ruido"]["state"] == "error" and "no es liso" in items["demo-ruido"]["error"]
    assert fake.submits == [] and fake.uploads == []                   # free: Higgsfield never called

    a = client.post("/api/marcas/demo/aprobar", json={"proyectos": ["demo-tenis-leon", "demo-ruido"]}).json()
    st = {i["project"]: i["state"] for i in a["items"]}
    assert a["done"] == ["demo-tenis-leon"] and "demo-ruido" in a["errors"] and st["demo-tenis-leon"] == "approved"
    a = client.post("/api/marcas/demo/aprobar", json={"proyectos": ["demo-bolsa-cuero"], "rechazar": True}).json()
    assert {i["project"]: i["state"] for i in a["items"]}["demo-bolsa-cuero"] == "rejected"
    h = client.post("/api/marcas/demo/foto-principal", json={"proyecto": "demo-tenis-leon", "foto": leon["refs"][1]["path"]})
    assert h.status_code == 200 and h.json()["status"] == "ok"
    leon2 = {i["project"]: i for i in h.json()["items"]}["demo-tenis-leon"]
    assert leon2["hero_ref"] == leon["refs"][1]["path"] and leon2["state"] == "review"
    j = _wait(client, client.post("/api/marcas/demo/recortar", json={"proyectos": [], "forzar": True}).json()["job"])
    assert j["status"] == "done" and j["result"] == {"ok": 2, "total": 3}


def test_new_routes_reject_traversal_and_other_brands(app):
    client, _, root = app
    _wait(client, client.post("/api/marcas/demo/importar", json={"recortar": False}).json()["job"])
    make_brand(root, slug="otra", products=[])
    (root / "secreto.txt").write_text("x")
    assert client.get("/archivos/demo-tenis-leon/../../secreto.txt").status_code == 404
    assert client.get("/archivos/demo-tenis-leon/%2e%2e/%2e%2e/secreto.txt").status_code == 404
    assert client.get("/archivos/demo-tenis-leon/project.yaml").status_code == 404
    assert client.get("/api/marcas/..%2Fx/catalogo").status_code in (400, 404)
    for foto in ("refs/../project.yaml", "../secreto.txt", "/etc/passwd", "output/cutouts/review.json", "refs/a/b.jpg"):
        r = client.post("/api/marcas/demo/foto-principal", json={"proyecto": "demo-tenis-leon", "foto": foto})
        assert r.status_code == 400, foto
    assert client.post("/api/marcas/demo/foto-principal",
                       json={"proyecto": "demo-tenis-leon", "foto": "refs/no-existe.jpg"}).status_code == 400
    assert client.post("/api/marcas/otra/aprobar", json={"proyectos": ["demo-tenis-leon"]}).status_code == 400
    assert client.post("/api/marcas/demo/aprobar", json={"proyectos": ["../x"]}).status_code == 400
    assert client.post("/api/marcas/demo/aprobar", json={"proyectos": "demo-tenis-leon"}).status_code == 400
    assert client.post("/api/marcas/demo/recortar", json={"proyectos": ["../../etc"]}).status_code == 400
    assert client.post("/api/proyectos/..%2Fx/anuncios/estimar", json={}).status_code in (400, 404)
    assert client.post("/api/proyectos/demo-tenis-leon/video-anuncio", json={"objetivo": "../x"}).status_code == 400


def test_create_project_with_marca_from_api(app):
    client, _, root = app
    photo = root / "foto.png"
    _png(photo)
    files = [("fotos", ("foto.png", photo.read_bytes(), "image/png"))]
    r = client.post("/api/proyectos", files=files, data={"nombre": "termo", "tipo": "producto", "marca": "demo"})
    assert r.status_code == 200, r.text
    data = yaml.safe_load((root / "projects" / "termo" / "project.yaml").read_text())
    assert data["marca"] == "demo" and data["brand"] == {}
    d = client.get("/api/proyectos/termo").json()
    assert d["marca"]["slug"] == "demo" and d["marca"]["name"] == "Tienda Demo" and d["marca"]["unconfirmed"] > 0
    assert d["cutout_review"] is None and d["has_takes"] is False
    assert client.post("/api/proyectos", files=files, data={"nombre": "otro", "marca": "nadie"}).status_code == 404
    assert client.post("/api/proyectos", files=files, data={"nombre": "otro2", "marca": "../x"}).status_code == 400
    assert not (root / "projects" / "otro2").exists()


# ----------------------------------------------------------------------------- app: anuncios y video
def test_ads_estimate_generate_then_free_recompose(app, monkeypatch):
    client, fake, root = app
    monkeypatch.setenv("HF_API_KEY_ID", "id")
    monkeypatch.setenv("HF_API_KEY_SECRET", "secret")
    _wait(client, client.post("/api/marcas/demo/importar", json={}).json()["job"])
    name = "demo-tenis-leon"
    body = {"plataformas": ["meta", "google"], "objetivo": "whatsapp", "variantes": 2}
    est = client.post(f"/api/proyectos/{name}/anuncios/estimar", json=body).json()
    assert est["backgrounds"] == ["meta-feed", "meta-cuadrado", "meta-historia", "google-horizontal"]
    assert est["usd"] > 0 and not est["free"] and est["variants"] == 2 and len(est["jobs"]) == 4
    assert "no está aprobado" in est["blocked"]                         # the page shows this instead of confirming
    assert client.post(f"/api/proyectos/{name}/anuncios/estimar", json={**body, "plataformas": ["snap"]}).status_code == 400
    assert client.post(f"/api/proyectos/{name}/anuncios/estimar", json={**body, "objetivo": "x"}).status_code == 400
    assert client.post(f"/api/proyectos/{name}/anuncios/estimar", json={**body, "variantes": 99}).json()["variants"] == 5
    # cut-out not approved yet: blocked before spending
    r = client.post(f"/api/proyectos/{name}/anuncios", json=body)
    assert r.status_code == 400 and "no está aprobado" in r.json()["error"] and fake.submits == []
    client.post("/api/marcas/demo/aprobar", json={"proyectos": [name]})
    j = _wait(client, client.post(f"/api/proyectos/{name}/anuncios", json=body).json()["job"])
    assert j["status"] == "done", j["log"]
    assert len(fake.submits) == 4 and set(j["result"]) == {"meta", "google"}
    d = client.get(f"/api/proyectos/{name}").json()
    assert set(d["ads"]) == {"meta", "google"}
    assert "/anuncios/anuncios-meta.zip" in d["ads"]["meta"]["zip"] and "textos.csv" in d["ads"]["google"]["csv"]
    assert len(d["ads"]["meta"]["images"]) == 6                        # 3 formats x 2 variants
    assert client.get(d["ads"]["meta"]["zip"].split("?")[0]).status_code == 200
    # everything exists now: estimate is free and the job never calls Higgsfield
    est = client.post(f"/api/proyectos/{name}/anuncios/estimar", json=body).json()
    assert est["free"] and est["usd"] == 0 and est["backgrounds"] == [] and est["blocked"] == ""
    monkeypatch.delenv("HF_API_KEY_ID")                                # even without keys
    j = _wait(client, client.post(f"/api/proyectos/{name}/anuncios", json={**body, "variantes": 1}).json()["job"])
    assert j["status"] == "done", j["log"]
    assert len(fake.submits) == 4 and any("gratis" in x for x in j["log"])


def test_video_ad_disabled_without_takes(app):
    client, fake, root = app
    _wait(client, client.post("/api/marcas/demo/importar", json={"recortar": False}).json()["job"])
    d = client.get("/api/proyectos/demo-tenis-leon").json()
    assert d["has_takes"] is False and d["video_ads"] == []
    r = client.post("/api/proyectos/demo-tenis-leon/video-anuncio", json={"objetivo": "whatsapp"})
    assert r.status_code == 400 and "no hay tomas" in r.json()["error"].lower() and fake.submits == []


def test_no_keys_in_pages(app, monkeypatch):
    client, _, root = app
    monkeypatch.setenv("HF_API_KEY_ID", "hf-id-SECRETO-123")
    monkeypatch.setenv("HF_API_KEY_SECRET", "hf-secret-SECRETO-456")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-SECRETO-789")
    _wait(client, client.post("/api/marcas/demo/importar", json={"recortar": False}).json()["job"])
    pages = [client.get("/").text, client.get("/api/opciones").text, client.get("/api/estado").text,
             client.get("/api/marcas/demo/catalogo").text, client.get("/api/proyectos/demo-tenis-leon").text,
             client.post("/api/proyectos/demo-tenis-leon/anuncios/estimar", json={}).text]
    for text in pages:
        assert "SECRETO" not in text
    html = pages[0]
    assert "Importar productos de la tienda" in html and "Video de anuncio" in html and "Aprobar todos" in html
