"""Pantalla Marcas de la app + marca-confirmar: sitio falso (httpx.MockTransport), nunca toca la red."""

from __future__ import annotations

import threading
import time
from io import BytesIO

import pytest
import yaml

from tests.test_brand_dna import ROOT, FakeSite
from vidios import brand_dna, brand_edit
from vidios import config as cfg


def _png(w=60, h=30):
    from PIL import Image

    buf = BytesIO()
    Image.new("RGBA", (w, h), (200, 30, 30, 255)).save(buf, "PNG")
    return buf.getvalue()


@pytest.fixture
def app(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from vidios import webapp

    monkeypatch.setattr(cfg, "BRANDS_DIR", tmp_path / "marcas")
    monkeypatch.setattr(cfg, "PROJECTS_DIR", tmp_path / "projects")
    (tmp_path / "projects").mkdir()
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setattr(brand_dna, "TRANSPORT", FakeSite().transport)
    return TestClient(webapp.create_app())


def _wait(client, job_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        j = client.get(f"/api/trabajos/{job_id}").json()
        if j["status"] != "running":
            return j
        threading.Event().wait(0.05)
    raise AssertionError("el trabajo no terminó")


def _create(client, nombre="demo"):
    r = client.post("/api/marcas", json={"url": ROOT, "nombre": nombre})
    assert r.status_code == 200, r.text
    assert r.json()["slug"] == nombre
    j = _wait(client, r.json()["job"])
    assert j["status"] == "done", j
    assert j["result"] == {"slug": nombre}
    return j


def test_list_create_and_get(app):
    assert app.get("/api/marcas").json() == []
    j = _create(app)
    assert any("Leí" in line for line in j["log"]) and any("Tienda Shopify: 3" in line for line in j["log"])

    lst = app.get("/api/marcas").json()
    assert len(lst) == 1
    b = lst[0]
    assert b["slug"] == "demo" and b["name"] == "Tienda Demo" and b["products"] == 3
    assert b["confirmed"] == 0 and b["total"] == len(brand_dna.FIELDS) and b["extracted_at"]
    assert b["logo"].startswith("/archivos-marca/demo/logo.")
    assert app.get(b["logo"]).status_code == 200

    d = app.get("/api/marcas/demo").json()
    assert d["order"] == brand_dna.FIELDS
    assert [f["id"] for f in d["fields"]] == brand_dna.FIELDS
    by = {f["id"]: f for f in d["fields"]}
    assert by["colors.primary"]["value"] == "#0A3D91" and by["colors.primary"]["kind"] == "hex"
    assert "theme-color" in by["colors.primary"]["source"]["quote"]
    assert by["colors.primary"]["source"]["url"].startswith(ROOT)
    assert by["colors.primary"]["confirmed"] is False and by["colors.primary"]["group"] == "identidad"
    assert by["contact.whatsapp"]["value"] == "+524771234567" and by["contact.whatsapp"]["group"] == "contacto"
    assert by["voice.tone"]["empty"] is True and "voice.tone" in d["empty"]     # no Claude key: empty, never guessed
    assert {g["id"] for g in d["groups"]} == {"identidad", "voz", "publico", "oferta", "contacto"}
    assert d["confirmed"] == 0 and d["total"] == len(brand_dna.FIELDS)


def test_create_rejects_bad_input_and_one_job_per_brand(app, monkeypatch):
    assert app.post("/api/marcas", json={"url": "javascript:alert(1)"}).status_code == 400
    assert app.post("/api/marcas", json={"url": "localhost"}).status_code == 400
    assert app.post("/api/marcas", json={"url": "tiendademo.mx", "otro": 1}).status_code == 400

    from vidios import webapp

    gate = threading.Event()
    monkeypatch.setattr(webapp, "job_brand", lambda log, url, slug: gate.wait(5) and {"slug": slug})
    first = app.post("/api/marcas", json={"url": "tiendademo.mx", "nombre": "x"})
    assert first.status_code == 200
    second = app.post("/api/marcas", json={"url": "tiendademo.mx", "nombre": "x"})
    assert second.status_code == 409
    gate.set()
    _wait(app, first.json()["job"])


def test_site_down_job_reports_spanish_error(app, monkeypatch):
    import httpx

    monkeypatch.setattr(brand_dna, "TRANSPORT", httpx.MockTransport(lambda r: httpx.Response(503)))
    r = app.post("/api/marcas", json={"url": "https://caida.mx"})
    j = _wait(app, r.json()["job"])
    assert j["status"] == "error" and any("No pude abrir" in line for line in j["log"])


def test_update_validation(app):
    _create(app)
    path = cfg.BRANDS_DIR / "demo" / "brand.yaml"
    data = yaml.safe_load(path.read_text())
    data["mi_llave_extra"] = {"nota": "no se pierde"}        # unknown keys survive every save
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    before = path.read_text()

    bad = app.put("/api/marcas/demo", json={"campos": {"colors.primary": "azul"}})
    assert bad.status_code == 400 and bad.json()["campo"] == "colors.primary" and "#RRGGBB" in bad.json()["error"]
    assert app.put("/api/marcas/demo", json={"campos": {"shopify.products": 99}}).status_code == 400   # not a field
    assert app.put("/api/marcas/demo", json={"campos": {"nada": "x"}}).json()["campo"] == "nada"
    assert app.put("/api/marcas/demo", json={"campos": {}, "hack": 1}).status_code == 400            # unknown key
    assert app.put("/api/marcas/demo", json={"campos": {"contact.whatsapp": "llámame"}}).status_code == 400
    assert app.put("/api/marcas/demo", json={"campos": {"contact.email": "no-es-correo"}}).status_code == 400
    assert app.put("/api/marcas/demo", json={"campos": {"website": "javascript:alert(1)"}}).status_code == 400
    assert app.put("/api/marcas/demo", json={"campos": {"voice.tone": ["a", "b", "c", "d"]}}).status_code == 400
    assert app.put("/api/marcas/demo", json={"campos": {"voice.examples": ["x" * 500]}}).status_code == 400
    assert app.put("/api/marcas/demo", json={"campos": {"logo": "../../etc/passwd"}}).status_code == 400
    # a bad field in the batch: nothing is written (all-or-nothing)
    r = app.put("/api/marcas/demo", json={"campos": {"name": "Nuevo", "colors.accent": "#12"}})
    assert r.status_code == 400 and yaml.safe_load(path.read_text())["name"] == "Tienda Demo"
    assert before.count("mi_llave_extra") == 1

    ok = app.put("/api/marcas/demo", json={"campos": {
        "colors.accent": "#f60", "contact.whatsapp": "+52 (81) 1234-5678", "voice.tone": ["cercano", "artesanal"],
        "contact.socials": {"instagram": "instagram.com/demo"}, "colors.primary": "#0A3D91"}})
    assert ok.status_code == 200, ok.text
    by = {f["id"]: f for f in ok.json()["fields"]}
    assert by["colors.accent"]["value"] == "#FF6600" and by["colors.accent"]["confirmed"]
    assert by["colors.accent"]["source"] == {"quote": "editado por el usuario", "url": ""}
    assert by["contact.whatsapp"]["value"] == "+528112345678"
    assert by["contact.socials"]["value"] == {"instagram": "https://instagram.com/demo"}
    # unchanged value: confirmed, keeps the site's source
    assert by["colors.primary"]["confirmed"] and "theme-color" in by["colors.primary"]["source"]["quote"]
    saved = yaml.safe_load(path.read_text())
    assert saved["mi_llave_extra"] == {"nota": "no se pierde"}
    assert saved["confirmed"]["colors.accent"] is True and saved["confirmed"]["name"] is False
    assert not list(path.parent.glob(".brand-*"))            # atomic save leaves no temp files


def test_confirm_one_and_all(app):
    _create(app)
    d = app.post("/api/marcas/demo/confirmar", json={"campos": ["name", "colors.primary"]}).json()
    assert d["confirmed"] == 2
    assert {f["id"] for f in d["fields"] if f["confirmed"]} == {"name", "colors.primary"}
    bad = app.post("/api/marcas/demo/confirmar", json={"campos": ["no.existe"]})
    assert bad.status_code == 400 and bad.json()["campo"] == "no.existe"
    assert app.post("/api/marcas/demo/confirmar", json={}).status_code == 400
    d = app.post("/api/marcas/demo/confirmar", json={"todo": True}).json()
    assert d["confirmed"] == d["total"] == len(brand_dna.FIELDS)
    assert app.get("/api/marcas").json()[0]["confirmed"] == len(brand_dna.FIELDS)
    # PUT can also confirm reviewed fields without editing them
    data = yaml.safe_load((cfg.BRANDS_DIR / "demo" / "brand.yaml").read_text())
    assert all(data["confirmed"][f] for f in brand_dna.FIELDS)


def test_put_confirmar_list(app):
    _create(app)
    d = app.put("/api/marcas/demo", json={"campos": {}, "confirmar": ["description", "web_fonts"]}).json()
    assert {f["id"] for f in d["fields"] if f["confirmed"]} == {"description", "web_fonts"}
    assert app.put("/api/marcas/demo", json={"confirmar": ["x.y"]}).status_code == 400


def test_logo_upload(app):
    _create(app)
    bdir = cfg.BRANDS_DIR / "demo" / "brand"
    r = app.post("/api/marcas/demo/logo", files={"logo": ("mi logo.png", _png(), "image/png")})
    assert r.status_code == 200, r.text
    d = r.json()
    by = {f["id"]: f for f in d["fields"]}
    assert by["logo"]["value"] == "brand/logo.png" and by["logo"]["confirmed"]
    assert by["logo"]["source"]["quote"] == "logo subido por el usuario"
    assert [p.name for p in bdir.glob("logo.*")] == ["logo.png"]        # the extracted logo was replaced
    assert app.get(d["logo"]).content == _png()

    assert app.post("/api/marcas/demo/logo", files={"logo": ("x.svg", b"<svg/>", "image/svg+xml")}).status_code == 400
    assert app.post("/api/marcas/demo/logo", files={"logo": ("x.png", b"not an image", "image/png")}).status_code == 400
    big = b"\x89PNG" + b"0" * (brand_edit.settings()["logo_max_bytes"] + 10)
    r = app.post("/api/marcas/demo/logo", files={"logo": ("big.png", big, "image/png")})
    assert r.status_code == 400 and "pesa demasiado" in r.json()["error"]


def test_products_endpoint(app):
    _create(app)
    r = app.get("/api/marcas/demo/productos").json()
    assert r["count"] == 3 and len(r["items"]) == 3
    first = r["items"][0]
    assert first == {"title": "Tenis Modelo 1", "price": "1299.00", "compare_at_price": "", "currency": "MXN",
                     "image": "https://cdn.shopify.com/p1.jpg", "url": f"{ROOT}/products/tenis-modelo-1"}
    assert r["items"][1]["compare_at_price"] == "1199.00"        # exactly as the store gives it
    assert r["items"][2]["price"] == "" and r["items"][2]["image"] == "https://cdn.shopify.com/p3.jpg"
    assert len(app.get("/api/marcas/demo/productos?limite=1").json()["items"]) == 1


def test_fuente_and_traversal_never_served(app):
    _create(app)
    bdir = cfg.BRANDS_DIR / "demo"
    assert (bdir / "fuente" / "productos.json").exists() and list((bdir / "fuente" / "paginas").glob("*.html"))
    for path in ["/archivos-marca/demo/productos.json", "/archivos-marca/demo/..%2Ffuente%2Fproductos.json",
                 "/archivos-marca/demo/..%2Fbrand.yaml", "/archivos-marca/demo/brand.yaml",
                 "/archivos-marca/demo/fuente/productos.json", "/archivos-marca/demo/../fuente/productos.json",
                 "/archivos-marca/demo/%2E%2E%2Ffuente%2Fpaginas%2Findex.json",
                 "/archivos/demo/fuente/productos.json"]:
        r = app.get(path)
        assert r.status_code in (400, 404), (path, r.status_code)
        assert b"Tenis Modelo" not in r.content and b"<html" not in r.content.lower()
    for slug in ["..", "../demo", "Demo", "demo%2F..", "-x"]:
        assert app.get(f"/api/marcas/{slug}").status_code in (400, 404), slug
    assert app.get("/api/marcas/nope").status_code == 404
    assert app.get("/api/marcas/..%2F..%2Fetc").status_code in (400, 404)
    logo = app.get("/api/marcas").json()[0]["logo"]
    r = app.get(logo)
    assert r.status_code == 200 and "sandbox" in r.headers["content-security-policy"]


def test_sources_with_unsafe_urls_are_not_links(app):
    _create(app)
    path = cfg.BRANDS_DIR / "demo" / "brand.yaml"
    data = yaml.safe_load(path.read_text())
    data["sources"]["name"] = {"quote": "<script>x</script>", "url": "javascript:alert(1)"}
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    by = {f["id"]: f for f in app.get("/api/marcas/demo").json()["fields"]}
    assert by["name"]["source"] == {"quote": "<script>x</script>", "url": ""}   # shown as text by the page


def test_page_has_brand_screen_and_no_keys(app, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-secreta-123")
    html = app.get("/").text
    for needle in ("navBrand", "Nueva marca desde un link", "Confirmar todo lo revisado", "ver en el sitio",
                   "falta — escríbelo o déjalo vacío", "datos confirmados", "/api/marcas"):
        assert needle in html
    assert "sk-secreta-123" not in html
    _create(app)
    assert "sk-secreta-123" not in app.get("/api/marcas/demo").text


def test_cli_marca_confirmar(app, capsys):
    from vidios import cli

    _create(app)
    assert cli.main(["marca-confirmar", "demo", "name,colors.primary"]) == 0
    out = capsys.readouterr().out
    assert f"2 de {len(brand_dna.FIELDS)} datos confirmados" in out and "Sin confirmar" in out
    assert cli.main(["marca-confirmar", "demo", "no.existe"]) == 1
    assert "Campo desconocido" in capsys.readouterr().err
    assert cli.main(["marca-confirmar", "demo"]) == 1
    assert cli.main(["marca-confirmar", "nope", "--todo"]) == 1
    assert cli.main(["marca-confirmar", "demo", "--todo"]) == 0
    assert f"{len(brand_dna.FIELDS)} de {len(brand_dna.FIELDS)}" in capsys.readouterr().out
    data = brand_dna.load_brand("demo")
    assert all(data["confirmed"][f] for f in brand_dna.FIELDS)
