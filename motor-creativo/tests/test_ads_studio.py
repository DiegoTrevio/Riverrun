"""Ad concepts with Higgsfield Ads Studio (job "conceptos"). Higgsfield is simulated."""

from __future__ import annotations

import pytest

from tests.test_service import Env, env  # noqa: F401
from tests.test_vidios import FakeHiggsfield  # noqa: F401


def ads_submits(env):
    return [(u, b) for u, b in env.fake.submits if "ads-studio" in u]


def test_concepts_come_without_text_by_default_and_follow_the_brief(env):
    env.product(n_photos=2, brief="En una terraza al atardecer, ambiente cálido. Con letrero de $500 de descuento")
    est = env.estimate("conceptos", {"cantidad": 3, "formato": "4:5"})
    assert est["blocked"] is None and est["usd"] == pytest.approx(3 * 0.12, abs=0.01)
    job = env.run("conceptos", {"cantidad": 3, "formato": "4:5"}, budget=est["worst_usd"])
    assert job["status"] == "done", job
    (url, body), = ads_submits(env)
    assert url.endswith("higgsfield/ads-studio/v1.0")
    assert body["batch_size"] == 3 and body["aspect_ratio"] == "4:5" and len(body["image_urls"]) == 2
    assert body["language"] == "es" and body["niche"] == "perfume"
    assert "terraza al atardecer" in body["prompt"] and "$500" not in body["prompt"]
    assert "No text, no letters, no prices" in body["prompt"]
    assert job["outputs"] and job["outputs"][0]["kind"] == "image"


def test_with_text_only_the_products_own_words_are_allowed(env):
    env.product(n_photos=1)
    job = env.run("conceptos", {"cantidad": 1, "con_texto": True}, budget=1)
    assert job["status"] == "done", job
    (_, body), = ads_submits(env)
    assert '"Noir, intenso de noche" / "Compra"' in body["prompt"]
    assert "No prices, numbers, discounts" in body["prompt"] and "$899" not in body["prompt"]


def test_concepts_need_photos_and_a_supported_format(env):
    r = env.put(env.purl, json={"title": "Sin fotos", "variants": 1})
    assert r.status_code == 200, r.text
    assert env.estimate("conceptos", {"cantidad": 2})["blocked"] is not None
    bad = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "conceptos",
                                     "options": {"cantidad": 9}})
    assert bad.status_code == 400
