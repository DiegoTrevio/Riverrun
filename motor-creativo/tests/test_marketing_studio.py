"""Product shots, Marketplace design and Graphic ads (Marketing Studio presets). Higgsfield is simulated."""

from __future__ import annotations

import pytest

from tests.test_service import Env, env  # noqa: F401
from tests.test_vidios import FakeHiggsfield  # noqa: F401

PRODUCT_SHOTS_PRESET = "05d695d1-ea1f-5d1a-92ef-1ed8642558b5"


def ms_submits(env):
    return [(u, b) for u, b in env.fake.submits if u.endswith("/marketing-studio/image")]


def test_product_shots_use_the_studio_preset_with_the_main_photo_and_no_text(env):
    env.product(n_photos=3, brief="Sobre mármol blanco con luz de mañana. Con letrero de $500 de descuento")
    est = env.estimate("fotos_estudio", {"cantidad": 2, "formato": "3:4"})
    assert est["blocked"] is None and est["usd"] == pytest.approx(2 * 0.48, abs=0.01)
    job = env.run("fotos_estudio", {"cantidad": 2, "formato": "3:4"}, budget=est["worst_usd"])
    assert job["status"] == "done", job
    subs = ms_submits(env)
    assert len(subs) == 2 and len(job["outputs"]) == 2
    for _, body in subs:
        assert body["preset_id"] == PRODUCT_SHOTS_PRESET and body["enhance_prompt"] is True
        assert body["quality"] == "high" and body["resolution"] == "2k" and body["aspect_ratio"] == "3:4"
        assert len(body["image_urls"]) == 1                     # enhance_prompt: 1–2 photos, product first
        assert "mármol blanco" in body["prompt"] and "$500" not in body["prompt"]
        assert "No text, no letters, no prices" in body["prompt"]
    assert subs[0][1]["prompt"] != subs[1][1]["prompt"]          # each image asks for another composition
    assert job["outputs"][0]["copy"]["estudio"] == "fotos_estudio"


def test_a_style_finds_its_preset_by_name_and_the_list_is_cached(env):
    env.fake.presets = [{"id": "11111111-1111-1111-1111-111111111111", "type": "ads", "name": "White background",
                         "metadata": {"group_name": "Marketplace"}, "format_slugs": []}]
    env.product(n_photos=1)
    assert env.run("marketplace", {"cantidad": 1, "estilo": "fondo_blanco"}, budget=2)["status"] == "done"
    assert env.run("marketplace", {"cantidad": 1, "estilo": "fondo_blanco", "brief": "otra"}, budget=2)["status"] == "done"
    assert all(b["preset_id"] == "11111111-1111-1111-1111-111111111111" for _, b in ms_submits(env))
    assert env.fake.preset_gets == ["white"]                     # second job reads the cache


def test_without_a_matching_preset_the_studio_preset_is_used(env):
    env.product(n_photos=1)
    job = env.run("marketplace", {"cantidad": 1, "estilo": "podio"}, budget=2)
    assert job["status"] == "done", job
    (_, body), = ms_submits(env)
    assert body["preset_id"] == "f188a40a-098a-5fb3-bffc-eedfeaf9ecd7"
    assert "stepped podiums" in body["prompt"]


def test_a_refused_preset_is_asked_again_without_it_and_charged_once(env):
    env.fake.reject_presets = True
    env.product(n_photos=2)
    job = env.run("fotos_estudio", {"cantidad": 1}, budget=1)
    assert job["status"] == "done", job
    (_, body), = ms_submits(env)
    assert "preset_id" not in body and body["enhance_prompt"] is False and len(body["image_urls"]) == 2
    assert job["spent_usd"] == pytest.approx(0.48, abs=0.01)


def test_graphic_ads_only_write_the_products_own_words_never_prices(env):
    env.product(n_photos=1)
    est = env.estimate("anuncios_graficos", {"cantidad": 1, "formato": "9:16", "resolucion": "4k"})
    assert est["usd"] == pytest.approx(0.80, abs=0.01)
    job = env.run("anuncios_graficos", {"cantidad": 1, "formato": "9:16"}, budget=1)
    assert job["status"] == "done", job
    (_, body), = ms_submits(env)
    assert body["preset_id"] == "ef84af61-57cd-5f2e-b3ca-209d8038563c"
    assert '"Noir, intenso de noche" / "Ámbar y vainilla para tus noches." / "Compra"' in body["prompt"]
    assert "No prices, numbers, discounts" in body["prompt"] and "$899" not in body["prompt"]
    sin = env.run("anuncios_graficos", {"cantidad": 1, "con_texto": False, "brief": "x"}, budget=1)
    assert "No text, no letters" in ms_submits(env)[-1][1]["prompt"] and sin["status"] == "done"


def test_graphic_ads_with_text_need_the_products_words(env):
    env.product(n_photos=1, copy={"title": "", "subtitle": "", "cta": ""})
    est = env.estimate("anuncios_graficos", {"cantidad": 1})
    assert est["blocked"] and "título" in est["blocked"]["message"]


def test_limits_formats_styles_and_budget(env):
    env.product(n_photos=1)
    bad_style = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "fotos_estudio",
                                           "options": {"estilo": "inventado"}})
    assert bad_style.status_code == 400 and "estilo" in bad_style.text
    for opts in ({"cantidad": 5}, {"formato": "4:5"}, {"resolucion": "8k"}):
        r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "fotos_estudio",
                                       "options": opts})
        assert r.status_code == 400, opts
    assert env.job("fotos_estudio", {"cantidad": 2}, budget=0.5).status_code == 402   # the cap is checked first
    assert not ms_submits(env)


def test_needs_photos(env):
    r = env.put(env.purl, json={"title": "Sin fotos", "variants": 1})
    assert r.status_code == 200
    assert env.estimate("marketplace", {"cantidad": 1})["blocked"] is not None


def test_graphic_ads_leave_out_lines_with_prices_or_numbers(env):
    env.product(n_photos=1, copy={"title": "Desde $499", "subtitle": "-20% hoy", "cta": "Compra ya"})
    job = env.run("anuncios_graficos", {"cantidad": 1}, budget=1)
    assert job["status"] == "done", job
    prompt = ms_submits(env)[-1][1]["prompt"]
    assert '"Compra ya"' in prompt and "$499" not in prompt and "20%" not in prompt
    env.product(n_photos=0, copy={"title": "2x1", "subtitle": "", "cta": "$100"})
    est = env.estimate("anuncios_graficos", {"cantidad": 1})
    assert est["blocked"] and "sin precios" in est["blocked"]["message"]


def test_a_restart_sends_the_same_request_and_charges_once(env):
    from vidios import marketing_studio as ms

    env.product(n_photos=1)
    calls = []
    real = ms.resolve_preset
    ms.resolve_preset = lambda *a, **k: calls.append(1) or real(*a, **k)
    try:
        job = env.run("fotos_estudio", {"cantidad": 1}, budget=1)
        assert job["status"] == "done"
        st = ms._state(env.service.ws.load(env.acc, env.pid), "fotos_estudio")
        rid = next(iter(st.data["presets"]))
        assert st.data["presets"][rid] == "05d695d1-ea1f-5d1a-92ef-1ed8642558b5" and len(calls) == 1
        assert sum(e["usd"] for e in st.tier_data()["ledger"]) == pytest.approx(0.48)
    finally:
        ms.resolve_preset = real
