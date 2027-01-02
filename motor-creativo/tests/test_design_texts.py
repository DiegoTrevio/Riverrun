"""Textos propios de un diseño (`textos`), plantillas sin producto y vista previa gratis (vidios/design_texts.py)."""

from __future__ import annotations

import base64
from io import BytesIO

import pytest
import yaml

from tests.test_service import env  # noqa: F401
from tests.test_vidios import _fast_cutout  # noqa: F401
from vidios import config as cfg
from vidios import design_texts
from vidios.design import named_font
from vidios.service_models import DesignTexts, DisenosOpts

JOB_AD = {"titulo": "Auxiliar de ventas", "boton": "Postúlate por WhatsApp", "pie": "Centro, Monterrey",
          "datos": [{"label": "Sueldo", "value": "$10,000 al mes"}]}
DESIGNS = ["post-feed", "historia", "banner", "oferta", "oferta-historia", "novedad", "novedad-historia", "carrusel",
           "financiamiento", "ficha-tecnica", "aviso", "aviso-historia", "vacante", "vacante-historia"]


def _asked(env, plantilla, textos, **more):  # noqa: F811
    return env.estimate("disenos", {"plantillas": [plantilla], "textos": textos, **more})


def _message(est):
    return (est.get("blocked") or {}).get("message", "")


# ----------------------------------------------------------------------------- checked before spending
@pytest.mark.parametrize("plantilla,falta", [
    ("financiamiento", "dato del financiamiento"), ("ficha-tecnica", "al menos un dato"), ("carrusel", "cada beneficio"),
    ("vacante", "al menos un dato"),
])
def test_a_design_that_would_come_out_half_empty_is_stopped(env, plantilla, falta):  # noqa: F811
    env.product(subject_type="perfume", specs=[])
    est = _asked(env, plantilla, {"titulo": "Hola"})
    assert est["blocked"]["code"] == "invalid" and falta in _message(est)


def test_the_title_is_always_needed_and_the_discount_may_come_from_the_prices(env):  # noqa: F811
    env.product()
    assert "título" in _message(_asked(env, "novedad", {"boton": "Compra"}))
    assert "descuento" not in _message(_asked(env, "oferta", {"titulo": "Solo hoy"}))      # $1,199 → $899
    env.product(n_photos=0, price_before="")
    assert "descuento" in _message(_asked(env, "oferta", {"titulo": "Solo hoy"}))
    assert "descuento" not in _message(_asked(env, "oferta", {"titulo": "Solo hoy", "descuento": "2x1"}))
    env.product(n_photos=0, price="", price_before="")
    assert "precio" in _message(_asked(env, "oferta", {"titulo": "Solo hoy", "descuento": "2x1"}))


def test_empty_rows_line_breaks_and_a_title_too_long_for_one_line(env):  # noqa: F811
    env.product()
    env.approve_cutout()
    assert "al menos un dato" in _message(_asked(env, "ficha-tecnica", {"titulo": "Noir", "datos": [{"label": "Medida", "value": " "}]}))
    row = [{"label": "Medi\nda", "value": "50\nml"}]
    assert _asked(env, "ficha-tecnica", {"titulo": "Ámbar\n50 ml", "datos": row})["blocked"] is None
    assert "muy largo" in _message(_asked(env, "ficha-tecnica", {"titulo": "Un nombre de producto larguísimo que nadie podría leer en una sola línea", "datos": row}))


def test_the_price_can_only_be_left_out_with_own_texts(env):  # noqa: F811
    env.product()
    r = env.job("disenos", {"plantillas": ["post-feed"], "con_precio": False}, 1.0)
    assert r.status_code == 400 and "con_precio" in str(r.json())


@pytest.mark.parametrize("textos,motivo", [
    ({"titulo": "Gran venta 🎉"}, "🎉"),
    ({"titulo": "Palabrasinespaciosqueocupamuchísimomáslugardelquehayenlaplantillaparaeltítulodeldiseño"}, "muy largo"),
    ({"titulo": "Hola", "legal": "Aplican restricciones"}, "no muestra «letra pequeña»"),
])
def test_texts_that_would_look_wrong_are_stopped(env, textos, motivo):  # noqa: F811
    env.product()
    assert motivo in _message(_asked(env, "novedad", textos))


def test_common_spanish_text_is_fine(env):  # noqa: F811
    env.product()
    env.approve_cutout()
    est = _asked(env, "novedad", {"titulo": "¡Llegó el Ñandú №1!", "subtitulo": "Más «fresco» — 100 % algodón…", "boton": "Pídelo"})
    assert "№" in _message(est) or est["blocked"] is None
    assert _asked(env, "novedad", {"titulo": "¡Llegó, más fresco! ¿Lo viste?", "subtitulo": "100 % algodón, niñas y niños"})["blocked"] is None


def test_the_job_is_refused_too_not_only_the_estimate(env):  # noqa: F811
    env.product()
    env.approve_cutout()
    r = env.job("disenos", {"plantillas": ["ficha-tecnica"], "textos": {"titulo": "Noir"}}, 1.0)
    assert r.status_code == 400 and "dato" in r.json()["error"]["message"] and not env.fake.submits


def test_unknown_fields_are_rejected(env):  # noqa: F811
    env.product()
    r = env.job("disenos", {"plantillas": ["novedad"], "textos": {"titulo": "x", "precio": "$1"}})
    assert r.status_code == 400 and "precio" in r.json()["error"]["message"]


# ----------------------------------------------------------------------------- word for word
def test_texts_are_printed_as_written_and_the_price_is_the_products(env, monkeypatch):  # noqa: F811
    printed = []
    from vidios import design

    real = design.render_design

    def spy(template, background, copy, *a, **kw):
        printed.append(dict(copy))
        return real(template, background, copy, *a, **kw)

    monkeypatch.setattr(design, "render_design", spy)
    env.product()
    env.approve_cutout()
    opts = {"plantillas": ["novedad"], "textos": {"titulo": "Ya llegó Noir", "boton": "Pídelo hoy"}}
    job = env.run("disenos", opts, 1.0)
    assert job["status"] == "done", job
    assert printed[-1]["title"] == "Ya llegó Noir" and printed[-1]["cta"] == "Pídelo hoy"
    assert printed[-1]["subtitle"] == "" and printed[-1]["price"] == "$899 MXN"
    made = len(env.fake.submits)

    # only the words change: the same background is used and nothing is paid
    opts["textos"] = {"titulo": "Noir está de vuelta"}
    opts["con_precio"] = False
    est = env.estimate("disenos", opts)
    assert est["usd"] == 0 and est["blocked"] is None
    assert env.run("disenos", opts)["status"] == "done" and len(env.fake.submits) == made
    assert printed[-1]["title"] == "Noir está de vuelta" and printed[-1]["price"] == ""

    # a later design without texts goes back to the product's own
    assert env.run("disenos", {"plantillas": ["novedad"]})["status"] == "done"
    assert printed[-1]["title"] == "Noir, intenso de noche" and printed[-1]["price"] == "$899 MXN"
    saved = yaml.safe_load((env.pdir / "project.yaml").read_text())
    assert not (saved.get("design_overrides") or {}).get("novedad")


# ----------------------------------------------------------------------------- without product
def test_a_vacancy_needs_no_photos_nor_cutout_and_its_scene_has_no_product(env):  # noqa: F811
    env.product(n_photos=0, title="Mi negocio", subject_type="negocio", price="", price_before="", copy={}, specs=[])
    est = _asked(env, "vacante", JOB_AD)
    assert est["blocked"] is None and 0 < est["usd"] == est["worst_usd"]
    job = env.run("disenos", {"plantillas": ["vacante"], "textos": JOB_AD}, 1.0)
    assert job["status"] == "done", job
    assert len(env.fake.submits) == 1
    sent = str(env.fake.submits[0])
    assert "EMPTY place" in sent and "ref" not in sent.lower().split("prompt")[0]
    image = next(o for o in job["outputs"] if o["kind"] == "image")
    assert image["copy"]["revision"]["ok"] and image["copy"]["revision"]["producto"] == "ninguno"


def _business(env):  # noqa: F811
    env.product(n_photos=0, title="Mi negocio", subject_type="negocio", price="", price_before="", copy={}, specs=[])


def test_nobody_but_a_person_writes_a_notice(env):  # noqa: F811
    _business(env)
    assert "los escribe una persona" in _message(env.estimate("disenos", {"plantillas": ["aviso"]}))
    r = env.job("disenos", {"plantillas": ["aviso"]}, 1.0)
    assert r.status_code == 400 and not env.fake.submits


def test_a_notice_can_be_translated(env):  # noqa: F811
    _business(env)
    assert "no hay diseños que traducir" in _message(env.estimate("traducir", {"idioma": "en"}))
    assert env.run("disenos", {"plantillas": ["aviso"], "textos": {"titulo": "Cerramos el lunes"}}, 1.0)["status"] == "done"
    assert "no hay diseños que traducir" not in _message(env.estimate("traducir", {"idioma": "en"}))


def test_a_notice_is_never_made_on_the_photo_of_the_product(env):  # noqa: F811
    env.product()
    env.approve_cutout()
    assert env.run("imagenes", {"solo": ["01-hero"]}, 2.0)["status"] == "done"
    asked = {"textos": {"titulo": "Cerramos el lunes"}, "sin_generar": True}
    assert "no hay fondos" in _message(env.estimate("disenos", {"plantillas": ["aviso"], **asked}))
    assert "no hay fondos" not in _message(env.estimate("disenos", {"plantillas": ["novedad"], **asked}))


def test_product_templates_ask_for_a_product(env):  # noqa: F811
    env.product(n_photos=0, title="Mi negocio", subject_type="negocio", price="", copy={}, specs=[])
    r = env.post("/estimar", json={"account_id": env.acc, "product_id": env.pid, "kind": "disenos",
                                   "options": {"plantillas": ["novedad"], "textos": {"titulo": "Hola"}}})
    assert "producto" in str(r.json())


def test_the_ai_never_classifies_a_product_as_negocio():
    assert "negocio" not in cfg.classifiable_subjects() and "perfume" in cfg.classifiable_subjects()


# ----------------------------------------------------------------------------- free preview
@pytest.mark.parametrize("plantilla", DESIGNS)
def test_preview_is_free_for_every_template(env, plantilla):  # noqa: F811
    from PIL import Image

    env.product()
    r = env.post(f"{env.purl}/disenos/vista", json={"plantilla": plantilla, "textos": {"titulo": "Hola"}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body["images"]) == (4 if plantilla == "carrusel" else 1) and body["sample_background"] is True
    w, h = Image.open(BytesIO(base64.b64decode(body["images"][0]))).size
    size = cfg.load_named("designs", plantilla)["size"]
    assert abs(w / h - size[0] / size[1]) < 0.01
    assert not env.fake.submits and not (env.pdir / "output" / "designs").exists()


def test_preview_says_what_is_missing_and_validates(env):  # noqa: F811
    env.product()
    url = f"{env.purl}/disenos/vista"
    assert "dato" in env.post(url, json={"plantilla": "ficha-tecnica", "textos": {"titulo": "Noir"}}).json()["problem"]
    assert env.post(url, json={"plantilla": "novedad", "textos": {"titulo": "Noir"}}).json()["problem"] == ""
    assert env.post(url, json={"plantilla": "../secreto", "textos": {}}).status_code == 400
    assert env.post(url, json={"plantilla": "no-existe", "textos": {}}).status_code == 400
    assert env.client.post(url, json={}).status_code == 401


# ----------------------------------------------------------------------------- templates
@pytest.mark.parametrize("plantilla", DESIGNS)
def test_every_fixed_word_of_a_template_can_be_drawn(plantilla):
    template = cfg.load_named("designs", plantilla)
    for page, _ in design_texts._pages(template, {}):
        for el in page["elements"]:
            if el.get("text"):
                assert design_texts._unprintable(el["text"], named_font({}, el.get("font"), True)) == ""
                assert design_texts._unprintable(el["text"], named_font({}, el.get("font"), False)) == ""


def test_previews_do_not_take_every_thread(env, monkeypatch):  # noqa: F811
    import threading

    from vidios import service

    env.product()
    gate, waiting = threading.Event(), threading.Semaphore(0)

    def slow(*a):
        waiting.release()
        gate.wait(20)
        return {"images": [], "problem": "", "sample_background": True}

    monkeypatch.setattr(service, "preview_design", slow)
    body, codes = {"plantilla": "novedad", "textos": {"titulo": "Hola"}}, []
    ask = lambda: codes.append(env.post(f"{env.purl}/disenos/vista", json=body).status_code)  # noqa: E731
    many = [threading.Thread(target=ask) for _ in range(service.PREVIEWS_WAITING + 3)]
    for t in many:
        t.start()
    assert waiting.acquire(timeout=20)
    for _ in range(200):
        if len(codes) == 3:
            break
        threading.Event().wait(0.05)
    gate.set()
    for t in many:
        t.join(20)
    assert sorted(codes) == [200] * service.PREVIEWS_WAITING + [409] * 3


def test_what_was_edited_with_words_comes_back():
    class P:
        data = {"design_overrides": {"novedad": {"copy": {"title": "editado"}}}}

    own = DisenosOpts(textos=DesignTexts(titulo="nuevo"))
    design_texts.apply(P, ["novedad"], own)
    design_texts.apply(P, ["novedad"], own)
    assert P.data["design_overrides"]["novedad"]["copy"]["title"] == "nuevo"
    design_texts.apply(P, ["novedad"], DisenosOpts())
    assert P.data["design_overrides"]["novedad"] == {"copy": {"title": "editado"}}


def test_an_older_request_does_not_stay():
    class P:
        data = {"design_overrides": {"novedad": {"size": [1, 1], "copy": {"title": "viejo"}, "copy_from": "pedido"}}}

    assert design_texts.apply(P, ["novedad"], DisenosOpts()) is False
    assert P.data["design_overrides"]["novedad"] == {"size": [1, 1]}
    design_texts.apply(P, ["novedad"], DisenosOpts(textos=DesignTexts(titulo="nuevo")))
    assert P.data["design_overrides"]["novedad"]["copy"]["title"] == "nuevo"
