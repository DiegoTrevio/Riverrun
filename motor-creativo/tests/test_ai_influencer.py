"""Brand character with AI Influencer (job "personaje") and its use as a presenter. Higgsfield is simulated."""

from __future__ import annotations

import pytest

from tests.test_service import Env, env  # noqa: F401
from tests.test_vidios import FakeHiggsfield  # noqa: F401


def inf_submits(env):
    return [(u, b) for u, b in env.fake.submits if u.endswith("/higgsfield/ai-influencer")]


def test_character_sheet_is_made_and_saved_as_an_own_presenter(env):
    env.product(n_photos=2)
    opts = {"nombre": "Luna", "descripcion": "Mujer de 30 años, cabello rizado, sonrisa amable. Cuesta $500",
            "tipo": "persona", "voz": "femenina", "con_producto": True}
    est = env.estimate("personaje", opts)
    assert est["blocked"] is None and est["usd"] == pytest.approx(0.05)
    job = env.run("personaje", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (_, body), = inf_submits(env)
    assert body["tier"] == "normal" and len(body["item_image_urls"]) == 2
    assert "Luna" in body["brief"] and "$500" not in body["brief"] and "not a real or famous" in body["brief"]
    assert "prompt" not in body                                   # AI Influencer has no prompt field
    out = job["outputs"][0]
    cid = out["copy"]["personaje"]
    assert cid.startswith("pj-") and out["copy"]["nombre"] == "Luna"
    acc_dir = env.root / "cuentas" / env.acc
    assert (acc_dir / "presentadores" / f"{cid}.png").is_file()
    assert (acc_dir / "personajes" / f"{cid}.json").is_file()
    assert job["spent_usd"] == pytest.approx(0.05)


def test_an_animal_without_product_photos_needs_no_photos(env):
    r = env.put(env.purl, json={"title": "Marca", "variants": 1})
    assert r.status_code == 200
    est = env.estimate("personaje", {"nombre": "Coco", "descripcion": "Un gato naranja simpático", "tipo": "gato"})
    assert est["blocked"] is None
    assert env.estimate("personaje", {"nombre": "Coco", "descripcion": "Un gato", "con_producto": True})["blocked"]
    assert env.estimate("personaje", {"nombre": "Coco", "descripcion": "Un gato", "tipo": "dragon"})["blocked"]


def test_the_character_presents_a_video_without_a_new_portrait(env):
    env.product(n_photos=1)
    job = env.run("personaje", {"nombre": "Luna", "descripcion": "Mujer amable de cabello rizado"}, budget=1)
    cid = job["outputs"][0]["copy"]["personaje"]
    guion = {"titulo": "Hola", "escenas": [{"visual": "She shows the perfume to the camera",
                                            "voz": "Este es mi perfume favorito."}], "cierre": "Escríbenos"}
    opts = {"presentador": cid, "guion": guion, "duracion": 5, "resolucion": "480p"}
    est = env.estimate("video_presentador", opts)
    assert est["blocked"] is None, est
    assert not any("retrato" in i["what"] for i in est["items"])  # the sheet is already the portrait
    before = len(env.fake.submits)
    vid = env.run("video_presentador", opts, budget=est["worst_usd"])
    assert vid["status"] == "done", vid
    new = env.fake.submits[before:]
    assert not any("grok" in u for u, _ in new)                  # no portrait generated
    assert any("Luna" in b.get("prompt", "") for _, b in new)


def test_an_unknown_character_is_refused(env):
    env.product(n_photos=1)
    guion = {"titulo": "Hola", "escenas": [{"visual": "x", "voz": "Hola."}], "cierre": ""}
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "video_presentador",
                                   "options": {"presentador": "pj-00000000", "guion": guion, "duracion": 5}})
    assert r.status_code == 400 and "personaje de tu marca" in r.text
