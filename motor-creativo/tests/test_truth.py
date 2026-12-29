"""Nothing false in the pictures: where the product comes from, what the review rejects, and properties never drawn."""

from __future__ import annotations

from io import BytesIO

import pytest
from PIL import Image

from tests.test_service import Env, env, needs_ffmpeg  # noqa: F401
from tests.test_vidios import FakeHiggsfield  # noqa: F401
from vidios import qc, truth

GOOD = {"vehicle_match": 9, "artifacts": 9, "realism": 9, "follows_shot": 9}


def by_format(job):
    return {o["format"]: (o["copy"] or {}).get("revision") for o in job["outputs"] if o["kind"] == "image"}


def test_an_invented_accessory_fails_even_with_a_perfect_score():
    clean = qc.score({**GOOD, "invented": []}, 7)
    assert clean["passed"] and clean["invented"] == []
    fake = qc.score({**GOOD, "invented": ["un estuche de regalo"], "problems": []}, 7)
    assert not fake["passed"] and fake["problems"] == ["inventado: un estuche de regalo"]
    assert qc.score({**GOOD, "invented": "un sello de garantía"}, 7)["passed"] is False      # a lone string counts too
    assert qc.score(GOOD, 7)["passed"]                                                       # an older reply without the list


def test_photos_say_if_the_product_is_real_or_redrawn_and_unreviewed(env):
    env.product(n_photos=2)
    env.approve_cutout()
    job = env.run("imagenes", {"solo": ["01-hero", "03-lifestyle"]}, budget=5)
    assert job["status"] == "done", job
    rev = by_format(job)
    assert rev["01-hero"]["producto"] == "real"
    assert rev["03-lifestyle"] == {"ok": True, "problemas": [], "revisada": False, "producto": "redibujado"}


def test_a_photo_that_fails_the_review_is_delivered_with_its_problems(env, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-de-prueba")
    bad = qc.score({**GOOD, "vehicle_match": 3, "problems": ["la etiqueta cambió"]}, 7)
    monkeypatch.setattr("vidios.qc.review_take", lambda *a, **k: bad)
    monkeypatch.setattr("vidios.cutout.photo_view", lambda *a, **k: None)
    monkeypatch.setattr("vidios.images.get_description", lambda *a, **k: "perfume")
    env.product(n_photos=1)
    job = env.run("imagenes", {"solo": ["03-lifestyle"]}, budget=5)
    assert job["status"] == "done", job
    assert by_format(job)["03-lifestyle"] == {"ok": False, "problemas": ["la etiqueta cambió"], "revisada": True,
                                              "producto": "redibujado"}


@pytest.mark.parametrize("kind,options", [("conceptos", {"cantidad": 1}), ("fotos_estudio", {"cantidad": 1}),
                                          ("anuncios_graficos", {"cantidad": 1, "con_texto": True})])
def test_studio_images_carry_the_truth_rule_and_are_compared_with_the_photos(env, monkeypatch, kind, options):
    env.product(n_photos=1)
    first = env.run(kind, options, budget=5)
    assert first["status"] == "done", first
    assert "do not add accessories" in env.fake.submits[-1][1]["prompt"]
    assert first["outputs"][0]["copy"]["revision"]["revisada"] is False

    seen = {}

    def review(frames, refs, description, text, *a, **k):
        seen.update(refs=refs, text=text)
        return qc.score({**GOOD, "invented": ["una caja de regalo"]}, 7)

    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-de-prueba")
    monkeypatch.setattr("vidios.qc.review_take", review)
    job = env.run(kind, options, budget=5)
    rev = job["outputs"][0]["copy"]["revision"]
    assert rev["revisada"] and not rev["ok"] and rev["problemas"] == ["inventado: una caja de regalo"]
    assert len(seen["refs"]) == 1
    assert ("written exactly" in seen["text"]) == (kind == "anuncios_graficos")


def test_a_review_that_breaks_leaves_the_piece_for_a_person(env, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-de-prueba")
    monkeypatch.setattr("vidios.qc.review_take", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("sin saldo")))
    env.product(n_photos=1)
    job = env.run("conceptos", {"cantidad": 1}, budget=5)
    assert job["status"] == "done", job
    assert job["outputs"][0]["copy"]["revision"]["revisada"] is False


# ----------------------------------------------------------------------------- properties
def house(env):
    """A house with a recognizable photo: blue sky over a green lawn."""
    env.product(n_photos=0, title="Casa en Cumbres", subject_type="inmueble", description="3 recámaras")
    img = Image.new("RGB", (1200, 900), (40, 90, 220))
    img.paste((40, 160, 60), (0, 450, 1200, 900))
    buf = BytesIO()
    img.save(buf, "PNG")
    env.photo(content=buf.getvalue(), name="fachada.png")


@pytest.mark.parametrize("kind,options", [
    ("imagenes", {}), ("fotos_estudio", {}), ("marketplace", {}), ("conceptos", {}), ("anuncios_graficos", {}),
    ("variaciones", {}), ("comercial", {"calidad": "final"}),
    ("personaje", {"nombre": "Luna", "descripcion": "una guía", "con_producto": True}),
])
def test_a_property_is_never_drawn(env, kind, options):
    house(env)
    blocked = env.estimate(kind, options)["blocked"]
    assert blocked and "fotos reales" in blocked["message"]
    r = env.job(kind, options, budget=5)
    if r.status_code == 202:                                    # accepted in the queue: it must stop before spending
        assert env.service.run_next()
        assert env.get(f"/trabajos/{r.json()['job_id']}").json()["status"] == "error"
    assert env.fake.submits == []


def test_property_designs_and_ads_use_its_photo_as_is_for_free(env, monkeypatch):
    monkeypatch.setattr("vidios.cutout.product_cutout", lambda *a, **k: pytest.fail("a house is never cut out"))
    house(env)
    assert env.estimate("disenos", {"plantillas": ["post-feed"]}) == {
        "usd": 0, "worst_usd": 0, "free": True, "items": [], "blocked": None}
    job = env.run("disenos", {"plantillas": ["post-feed"]})
    assert job["status"] == "done", job
    assert by_format(job)["post-feed"] == truth.OWN_PHOTO
    ads = env.run("anuncios", {"plataformas": ["meta"], "objetivo": "whatsapp"})
    assert ads["status"] == "done", ads
    assert by_format(ads) and all(r == truth.OWN_PHOTO for r in by_format(ads).values())
    assert env.fake.submits == []


@needs_ffmpeg
def test_property_video_only_shows_the_uploaded_photos(env):
    house(env)
    project = env.service.ws.load(env.acc, env.pid)
    from vidios.video_ad import still_images

    assert still_images(project) == project.references
    job = env.run("video_anuncio", {"duracion": 6})
    assert job["status"] == "done", job
    assert env.fake.submits == []
    assert job["outputs"][0]["copy"]["revision"] == truth.OWN_PHOTO


# ----------------------------------------------------------------------------- pieces made of other pieces
def test_a_video_ad_leaves_out_the_photos_that_nobody_compared_or_that_failed(env):
    env.product(n_photos=1)
    env.approve_cutout()
    env.run("imagenes", {}, budget=5)
    from vidios.images import image_jobs, images_state
    from vidios.video_ad import ad_revision, still_images

    project = env.service.ws.load(env.acc, env.pid)
    made = {j["id"]: truth.of_image(project, j["id"]) for j in image_jobs(project, designs=[])}
    good = [f for f, _ in truth.good_images(project)]
    assert len(good) == sum(truth.usable(r) for r in made.values()) < len(made)
    assert not set(still_images(project)) - set(good) - set(project.references)
    # a composite with something invented around the product doesn't go in either
    state = images_state(project)
    for job_id, r in made.items():
        if truth.usable(r):
            state.set_take(job_id, 1, qc={"passed": False, "problems": ["inventado: una asa"], "score": 4})
    project = env.service.ws.load(env.acc, env.pid)
    assert still_images(project) == project.references
    assert ad_revision(project) == truth.OWN_PHOTO


def test_a_piece_is_as_good_as_the_worst_of_its_parts():
    good = truth.revision(truth.REDRAWN, {"passed": True})
    bad = truth.revision(truth.REDRAWN, {"passed": False, "problems": ["otro logotipo"]})
    assert truth.usable(truth.merge([good, truth.OWN_PHOTO]))
    assert truth.merge([good, bad, bad]) == {"ok": False, "problemas": ["otro logotipo"], "revisada": True, "producto": "redibujado"}
    assert not truth.usable(truth.merge([good, truth.revision(truth.REDRAWN, None)]))
    assert not truth.usable(truth.merge([]))


def test_a_character_holding_the_product_waits_for_a_person(env):
    env.product(n_photos=1)
    who = {"nombre": "Luna", "descripcion": "Mujer de 30 años con sonrisa amable"}
    held = env.run("personaje", {**who, "con_producto": True}, budget=1)["outputs"][0]["copy"]
    assert not truth.usable(held["revision"])
    assert "revision" not in env.run("personaje", {**who, "con_producto": False}, budget=1)["outputs"][0]["copy"]
