"""Choosing the Higgsfield image model per job (modelo_foto / modelo_escena). Higgsfield is simulated."""

from __future__ import annotations

import pytest
import yaml

from tests.test_service import Env, env  # noqa: F401
from tests.test_vidios import FakeHiggsfield  # noqa: F401
from vidios import prompts
from vidios.config import ROOT


def settings():
    return yaml.safe_load((ROOT / "config" / "settings.yaml").read_text(encoding="utf-8"))


def test_new_models_are_in_the_catalog_with_documented_fields():
    models = settings()["image_models"]
    for key, path in (("ideogram-4", "ideogram/v4.0"), ("soul-standard", "higgsfield-ai/soul/standard"),
                      ("seedream-5-pro", "bytedance/seedream/v5.0/pro/text-to-image"),
                      ("seedream-5-pro-edit", "bytedance/seedream/v5.0/pro/edit")):
        assert models[key]["path"] == path and models[key]["price_per_image_usd"] > 0
    # Ideogram rejects extra fields: a scene payload passes its schema
    m = models["ideogram-4"]
    payload = {"prompt": "empty marble table", m["fields"]["aspect_ratio"]: "4:5", **m["defaults"]}
    prompts.validate_payload("ideogram-4", m, payload)


def test_variations_with_a_chosen_scene_model(env):
    env.product(n_photos=1)
    env.approve_cutout()
    opts = {"cantidad": 1, "formato": "1:1", "modelo_escena": "ideogram-4"}
    est = env.estimate("variaciones", opts)
    assert est["blocked"] is None and est["usd"] == pytest.approx(0.03, abs=0.01)
    job = env.run("variaciones", opts, budget=est["worst_usd"])
    assert job["status"] == "done", job
    assert any(u.endswith("/ideogram/v4.0") for u, _ in env.fake.submits)
    # same ask with the default model is another set (the ideogram one is kept and not reused)
    est2 = env.estimate("variaciones", {"cantidad": 1, "formato": "1:1"})
    assert est2["usd"] == pytest.approx(0.04, abs=0.01)


def test_a_model_for_the_wrong_role_is_refused(env):
    env.product(n_photos=1)
    for opts in ({"modelo_escena": "seedream-5-pro-edit"}, {"modelo_foto": "ideogram-4"}, {"modelo_foto": "no-existe"}):
        r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "imagenes",
                                       "options": opts})
        assert r.status_code == 400 and "modelo_" in r.text, (opts, r.text)


def test_photos_made_with_another_model_are_made_again(env):
    env.product(n_photos=1)
    env.approve_cutout()
    first = env.run("imagenes", {"solo": ["01-hero"]}, budget=5)
    assert first["status"] == "done", first
    before = len(env.fake.submits)
    assert env.estimate("imagenes", {"solo": ["01-hero"]})["usd"] == 0           # same model: nothing to do
    est = env.estimate("imagenes", {"solo": ["01-hero"], "modelo_escena": "soul-2"})
    assert est["usd"] > 0
    again = env.run("imagenes", {"solo": ["01-hero"], "modelo_escena": "soul-2"}, budget=est["worst_usd"])
    assert again["status"] == "done", again
    new = env.fake.submits[before:]
    assert new and all(u.endswith("/higgsfield-ai/soul/v2/standard") for u, _ in new)
