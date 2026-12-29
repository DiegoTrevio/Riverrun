"""Lineamientos: lo que el negocio pide siempre (o nunca) llega a cada foto, video y texto, y no se pierde en el camino.

Sin red: Claude simulado."""

from __future__ import annotations

import pytest

from tests.test_direction import DIRECTION, _project, _set_job
from tests.test_service import env  # noqa: F401
from tests.test_vidios import FakeClaude, project_dir  # noqa: F401
from vidios import ad_copy, brief, prompts, studio, voice
from vidios import config as cfg
from vidios import video_scripts as vs

RULES = "Siempre fondos claros. Nunca personas ni animales"


def _branded(project_dir, text="", **brand):  # noqa: F811
    p = _project(project_dir, text)
    p.data["brand"] = {**(p.data.get("brand") or {}), **brand}
    return p


# ----------------------------------------------------------------------------- el pedido completo llega a la imagen
@pytest.mark.parametrize("asked, stays, goes", [
    ("Fondo blanco liso, sin texto, con flores rosas", ["Fondo blanco liso, sin texto, con flores rosas"], []),
    ("Mesa de madera, no quiero letreros ni logos, luz de mañana", ["Mesa de madera", "no quiero letreros ni logos", "luz de mañana"], []),
    ("Terraza al sol, sin letreros ni personas", ["Terraza al sol, sin letreros ni personas"], []),
    ("Cocina cálida con flores, y un letrero que diga Feliz día, mamá", ["Cocina cálida con flores"], ["letrero", "mamá", "Feliz"]),
    ("Pon un letrero con el precio de $899", [], ["letrero", "899"]),
    ("White room, no text, soft light", ["White room, no text, soft light"], []),
    # Quitar palabras de una prohibición la volteaba o la borraba.
    ("Sin texto sobre fondos oscuros.", ["Sin texto sobre fondos oscuros"], []),
    ("No uses logos de otras marcas.", ["No uses logos de otras marcas"], []),
    ("Nunca: logos, personas, animales ni mascotas.", ["Nunca: logos, personas, animales ni mascotas"], []),
    ("Nunca pongas texto, personas ni animales.", ["Nunca pongas texto, personas ni animales"], []),
    ("Pon un letrero grande, sin personas", ["sin personas"], ["letrero"]),
    ("Sin personas y pon un letrero que diga Oferta", [], ["letrero", "Oferta"]),
])
def test_asking_for_no_text_does_not_erase_the_rest_of_the_brief(asked, stays, goes):
    got = brief._scrub(asked)
    assert all(x in got for x in stays), got
    assert not any(x in got for x in goes), got


# ----------------------------------------------------------------------------- lineamientos de la marca
def test_guidelines_reach_every_image_without_claude_and_without_a_brief(project_dir):  # noqa: F811
    p = _branded(project_dir, guidelines=RULES)
    brief.ensure_direction(p, log=lambda s: None)
    assert "Nunca personas ni animales" in prompts.build_scene_prompt(p, _set_job(p, "01-hero"))
    assert "Nunca personas ni animales" in prompts.build_image_prompt(p, _set_job(p, "03-lifestyle"), "bottle", 2)
    assert "Nunca personas ni animales" in prompts.build_prompt(p, p.shots()[0], "bottle", 2)


def test_guidelines_go_to_the_art_director_and_the_brief_of_the_piece_wins(project_dir):  # noqa: F811
    p = _branded(project_dir, "Terraza al atardecer", guidelines=RULES)
    fake = FakeClaude([DIRECTION])
    brief.ensure_direction(p, log=lambda s: None, client=fake)
    sent = fake.seen[0]["messages"][0]["content"]
    assert RULES in sent and "Terraza al atardecer" in sent and "the brief wins" in sent


def test_changing_the_guidelines_redoes_the_pieces_and_having_none_changes_nothing(project_dir):  # noqa: F811
    plain = _branded(project_dir, "Terraza")
    before = brief.brief_hash(plain)
    assert brief.brief_hash(_branded(project_dir, "Terraza", guidelines="")) == before
    ruled = _branded(project_dir, "Terraza", guidelines=RULES)
    assert brief.brief_hash(ruled) != before
    assert not brief.is_current(ruled, {"direction": before})


def test_guidelines_are_stored_and_reach_the_project(env):  # noqa: F811
    env.product(n_photos=1)
    r = env.put(f"/cuentas/{env.acc}/marca", json={"name": "Demo", "guidelines": RULES})
    assert r.status_code == 200, r.text
    assert brief.guidelines_of(cfg.load_project(str(env.pdir))) == RULES


# ----------------------------------------------------------------------------- lo que no debe aparecer
def test_the_review_checks_what_the_client_does_not_want():
    text = brief.qc_text({"environment": "a terrace", "avoid": "people, animals."})
    assert "a terrace" in text and "does not want to see: people, animals" in text
    assert brief.qc_text({}) == ""


def test_a_short_prompt_model_keeps_what_must_not_appear(project_dir):  # noqa: F811
    p = _project(project_dir)
    brief.ensure_direction(p, log=lambda s: None, client=FakeClaude([DIRECTION]))
    for limit in (800, 1500, 2048):
        text = prompts.build_scene_prompt(p, _set_job(p, "01-hero"), model_cfg={"prompt_max_chars": limit})
        assert len(text) <= limit and text.endswith("Avoid: cold blue light, night scenes."), text[-200:]
        assert "no people" in text


# ----------------------------------------------------------------------------- palabras que el negocio no usa
def test_avoided_words_are_found_in_their_forms_but_not_inside_others():
    assert voice.avoided_in("Los más BARATOS y la barata", ["barato"]) == ["barato"]
    assert voice.avoided_in("Promoción única", ["promocion"]) == ["promocion"]
    assert voice.avoided_in("Un producto abaratado", ["barato"]) == []
    assert voice.avoided_in("En todo caso, ven", ["casa"]) == []
    assert voice.avoided_in("Cuida tu cara en tu casa, a la moda", ["caro", "caso", "modo"]) == []
    assert voice.avoided_in("Una oferta loca", ["oferta loca"]) == ["oferta loca"]


BRAND_VOICE = {"tone": ["cercano"], "formality": "usted", "words_avoid": ["barato"]}


def test_scripts_and_ideas_with_an_avoided_word_are_dropped(project_dir):  # noqa: F811
    p = _branded(project_dir, guidelines=RULES, voice=BRAND_VOICE)
    script = lambda said: {"titulo": "Idea", "angulo": "a", "escenas": [{"visual": "The bottle", "voz": said}], "cierre": "Escríbanos"}  # noqa: E731
    fake = FakeClaude([{"ideas": [script("Es el más barato"), script("Huele a jardín")]}])
    got = vs.write_ideas(p, n=1, seconds=15, voice="narrador", language="Spanish", words_per_second=2.3, max_scenes=4, client=fake)
    assert got[0]["escenas"][0]["voz"] == "Huele a jardín"
    sent = fake.seen[0]["messages"][0]["content"]
    assert "always «usted»" in sent and "NEVER uses: barato" in sent and RULES in sent

    idea = {"titulo": "Jardín", "angulo": "a", "pedido": "Mesa con flores", "texto": {"title": "Barato y rico", "subtitle": "Huele a jardín", "cta": "Ver"}}
    fake = FakeClaude([{"ideas": [idea]}])
    texto = studio.make_ideas(p, 1, client=fake)[0]["texto"]
    assert "title" not in texto and texto["subtitle"] == "Huele a jardín"
    assert "NEVER uses: barato" in str(fake.seen[0]["messages"])


def test_ad_copy_with_an_avoided_word_is_asked_again_and_never_used():
    facts = ad_copy.Facts(avoid=("barato",))
    lim = ad_copy.DEFAULT_LIMITS
    fallback = ad_copy.fallback_pack({"title": "Aroma de jardín", "subtitle": "Dura todo el día", "cta": "Ver"}, "Demo", "Ver", "", 1, lim)
    bad = {**fallback, "meta": {**fallback["meta"], "primary_texts": ["El perfume más barato."], "headlines": ["Baratos hoy"]}}
    assert sum("never uses: barato" in x for x in ad_copy.problems(bad, lim, 1, facts)) == 2
    fixed = ad_copy.enforce(bad, fallback, lim, 1, facts)
    assert not voice.avoided_in(str(fixed), ["barato"])


def test_design_copy_follows_the_voice_and_is_written_again_when_it_changes(project_dir):  # noqa: F811
    from vidios.design import resolve_copy
    from vidios.images import images_state

    p = _branded(project_dir, voice=BRAND_VOICE)
    p.data["copy"] = {}
    state = images_state(p)
    first = FakeClaude([{"title": "Barato y bueno", "subtitle": "Dura todo el día", "cta": "Conózcalo"}])
    got = resolve_copy(p, state, first)
    assert "arato" not in got["title"] and got["cta"] == "Conózcalo"
    assert "NEVER uses: barato" in first.seen[0]["messages"][0]["content"]
    assert resolve_copy(p, state, FakeClaude([{"title": "No se usa"}])) == got      # misma voz: no se vuelve a escribir
    p.data["brand"]["voice"] = {**BRAND_VOICE, "formality": "tu"}
    assert resolve_copy(p, state, FakeClaude([{"title": "Otro título", "subtitle": "s", "cta": "Ver"}]))["title"] == "Otro título"


def test_when_claude_fails_the_saved_copy_stays_and_is_written_again_later(project_dir):  # noqa: F811
    from vidios.design import resolve_copy
    from vidios.images import images_state

    class Down:
        class messages:  # noqa: N801
            @staticmethod
            def create(**_):
                raise RuntimeError("sin servicio")

    p = _branded(project_dir, voice=BRAND_VOICE)
    p.data["copy"] = {}
    state = images_state(p)
    good = resolve_copy(p, state, FakeClaude([{"title": "Aroma de jardín", "subtitle": "Dura todo el día", "cta": "Conózcalo"}]))
    p.data["brand"]["voice"] = {**BRAND_VOICE, "formality": "tu"}
    assert resolve_copy(p, state, Down()) == good
    assert resolve_copy(p, state, FakeClaude([{"title": "Tu jardín", "subtitle": "s", "cta": "Ver"}]))["title"] == "Tu jardín"


def test_long_guidelines_reach_the_image_note_complete(project_dir):  # noqa: F811
    rules = "Siempre " + "fondos claros y luz suave, " * 30 + "madera. Nunca personas."
    assert "Nunca personas" in brief.guidelines_note(_branded(project_dir, guidelines=rules))


@pytest.mark.parametrize("limit", [900, 1100, 1300, 1500, 2500])
def test_a_video_prompt_that_is_too_long_never_loses_what_must_not_appear(project_dir, monkeypatch, limit):  # noqa: F811
    from vidios import video_studio

    p = _project(project_dir)
    brief.ensure_direction(p, log=lambda s: None, client=FakeClaude([DIRECTION]))
    monkeypatch.setattr(video_studio, "_video_model", lambda *_: ("x", {"prompt_max_chars": limit}))
    monkeypatch.setattr(prompts, "art_direction", lambda _: "Terrace at sunset with warm light. " * 60)
    spec = {"idioma": "es", "formato": "vertical", "duracion": 15, "voz": "sin_voz",
            "guion": {"titulo": "t", "angulo": "a", "escenas": [{"visual": "The bottle on a table", "voz": ""}], "cierre": ""}}
    text = video_studio.build_prompt(p, spec, 0, 0, False)
    assert len(text) <= limit and "cold blue light, night scenes" in text
    assert "do not add accessories" in text or limit < 1100      # la regla contra productos falsos tampoco se pierde


def test_an_offer_that_starts_with_sin_is_not_a_prohibition():
    """Lineamientos y ofertas juntos: «sin personas» se respeta; «sin intereses» no llega a dibujarse."""
    assert brief._scrub("Mesa de madera. Escribe sin intereses.") == "Mesa de madera."
    assert brief._scrub("Mesa de madera, con un letrero sin enganche.") == "Mesa de madera"
    assert "sin personas" in brief._scrub("Mesa de madera, sin personas ni letreros.")
