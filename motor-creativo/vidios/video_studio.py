"""Video studio: videos made from a script, on top of Higgsfield (Seedance 2.5 by default, config/video_studio.yaml).

Job kinds of the motor service (registered in service_kinds.py, options in video_studio_models.py):

- video_ideas        Claude writes several scripts (free). The business picks one, edits it or writes its own.
- video_guion        A script → 1–4 videos with the real product as reference. With `foto`, that real photo is the
                     first frame (image to video) instead.
- video_presentador  An AI presenter (fictional person from the catalog) says the script holding the product. Their
                     portrait is generated once per account and reused, so the same person appears every time.
- video_clonar       A video the business uploaded (≤30 s) → same structure, pacing and camera, with this product
                     and script. Claude looks at a few frames to describe the structure (cached).
- video_variaciones  A video made here → new versions with another script (hook, angle, format), same look.
- video_traducir     A video made here → the same video in another language (Claude translates the lines; the video
                     is generated again with the original as reference, so visuals stay as close as possible).

Files per product: output/estudio-video/state.json (ledger: what Riverrun charges), videos/<run>/<n>.mp4 +
meta.json (everything needed to make variations and translations), guiones/<run>.json, referencias/<name>.json
(analysis cache). Uploaded reference videos live in videos_ref/<sha8>.<ext>. A video id is "<run>-<n>", e.g.
"v-1a2b3c4d-1", where the run comes from the job id (a resumed job finds its own takes again).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from pathlib import Path
from typing import Any

from . import config as cfg
from . import looks, prompts
from . import video_scripts as vs
from .service_work import ServiceError, describe_file

STUDIO_DIR = ("output", "estudio-video")
TIER = "estudio_video"
VIDEO_ID_RE = re.compile(r"^(v-[0-9a-f]{8})-([1-9])$")
REF_NAME_RE = re.compile(r"^[0-9a-f]{16}\.(mp4|mov|webm)$")
BAD = ("failed", "nsfw", "canceled", "cancelled", "error")
NO_RETRY = ("nsfw",)        # the same prompt would be refused again: never paid twice
VIDEO_KINDS = ("video_ideas", "video_guion", "video_presentador", "video_clonar", "video_variaciones", "video_traducir")


# ============================================================================ settings and lookups
def studio_settings() -> dict:
    return cfg.load_yaml(cfg.CONFIG_DIR / "video_studio.yaml") or {}


def director_model(project) -> str:
    return (project.settings.get("director") or {}).get("model") or "claude-sonnet-5-5"


def language_name(code: str) -> str:
    names = studio_settings().get("idiomas") or {}
    if code not in names:
        raise ServiceError("invalid", f"idioma: usa {', '.join(names)}")
    return str(names[code])


def ratio_of(formato: str) -> str:
    formats = studio_settings().get("formatos") or {}
    if formato not in formats:
        raise ServiceError("invalid", f"formato: usa {', '.join(formats)}")
    return str(formats[formato])


def model_for(project, role: str) -> tuple[str, dict]:
    key = (studio_settings().get("models") or {}).get(role)
    model = (project.settings.get("models") or {}).get(key or "")
    if not model:
        raise ServiceError("motor_error", "El modelo de video del estudio no está configurado")
    return key, model


def price_per_second(model: dict, resolution: str) -> float:
    pps = model.get("price_per_second_usd", 0)
    if isinstance(pps, dict):
        return float(pps.get(resolution) or max(pps.values()))
    return float(pps)


def actor_of(actor_id: str | None, project=None) -> dict | None:
    """A catalog presenter, or (with the project) a brand character the account made with AI Influencer."""
    if not actor_id:
        return None
    actors = studio_settings().get("presentadores") or []
    for a in actors:
        if a.get("id") == actor_id:
            return a
    if project is not None:
        from .ai_influencer import load_character

        own = load_character(project, actor_id)
        if own:
            return own
    raise ServiceError("invalid", f"presentador: usa {', '.join(a.get('id', '') for a in actors)} o un personaje "
                                  "de tu marca")


def studio_dir(project) -> Path:
    return project.dir.joinpath(*STUDIO_DIR)


def studio_state(project):
    from .pipeline import State

    return State(studio_dir(project) / "state.json", TIER)


def run_id(job: dict) -> str:
    return "v-" + hashlib.sha256(str(job["job_id"]).encode()).hexdigest()[:8]


def find_video(project, video_id: str) -> tuple[Path, dict]:
    """A video made by the studio for this product: (file, meta of its run)."""
    m = VIDEO_ID_RE.fullmatch(str(video_id or ""))
    if not m:
        raise ServiceError("invalid", "video: usa el id de un video del estudio (por ejemplo v-1a2b3c4d-1)")
    run_dir = studio_dir(project) / "videos" / m.group(1)
    path, meta_file = run_dir / f"{m.group(2)}.mp4", run_dir / "meta.json"
    if not path.is_file() or not meta_file.is_file():
        raise ServiceError("not_found", "No encontré ese video del estudio en este producto")
    return path, json.loads(meta_file.read_text(encoding="utf-8"))


# ============================================================================ reference videos (upload)
AUDIO_BRANDS = (b"M4A ", b"M4B ", b"M4P ", b"heic", b"heix", b"mif1", b"msf1", b"avif")


def _video_ext(content: bytes) -> str | None:
    if len(content) > 12 and content[4:8] == b"ftyp":
        if content[8:12] in AUDIO_BRANDS:                # audio-only or still images in an MP4 box
            return None
        return ".mov" if content[8:10] == b"qt" else ".mp4"
    if content[:4] == b"\x1a\x45\xdf\xa3":
        return ".webm"
    return None


def save_reference_video(pdir: Path, content: bytes) -> dict:
    """Validate (type by its bytes, size, length) and keep a reference video; the same file twice is one name."""
    rv = studio_settings().get("referencia_video") or {}
    top_bytes = int(rv.get("max_bytes", 50_000_000))
    if len(content) > top_bytes:
        raise ServiceError("invalid", f"El video pesa más de {top_bytes // 1_000_000} MB")
    ext = _video_ext(content)
    if not ext:
        raise ServiceError("invalid", "Sube el video en MP4, MOV o WebM")
    name = hashlib.sha256(content).hexdigest()[:16] + ext
    dest = pdir / "videos_ref" / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{name}.{uuid.uuid4().hex}.tmp")
    from .media import MediaError, video_duration

    try:
        tmp.write_bytes(content)
        try:
            seconds = video_duration(tmp)
        except MediaError as exc:
            raise ServiceError("invalid", "No pude leer el video: súbelo otra vez en MP4") from exc
        top = float(rv.get("max_segundos", 30))
        if seconds > top + 0.5:
            raise ServiceError("invalid", f"El video dura {seconds:.0f} s: recórtalo a {top:.0f} segundos o menos")
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)
    _keep_newest(dest.parent, int(rv.get("max_archivos", 10)))
    return {"name": name, "seconds": round(seconds, 2)}


def _keep_newest(folder: Path, keep: int) -> None:
    """Only the newest `keep` reference videos of a product stay on disk (the disk is shared by every account)."""
    files = sorted((f for f in folder.iterdir() if REF_NAME_RE.fullmatch(f.name)), key=lambda f: f.stat().st_mtime)
    for old in files[:-keep] if keep > 0 else []:
        old.unlink(missing_ok=True)


def reference_path(project, name: str) -> Path:
    if not REF_NAME_RE.fullmatch(str(name or "")):
        raise ServiceError("invalid", "referencia: nombre de video no válido")
    path = project.dir / "videos_ref" / name
    if not path.is_file():
        raise ServiceError("not_found", "No encontré ese video de referencia: súbelo otra vez")
    return path


def reference_analysis(project, name: str, log) -> dict:
    """Structure of an uploaded reference video, analyzed once (Claude) and cached."""
    cache = studio_dir(project) / "referencias" / f"{name}.json"
    if cache.is_file():
        return json.loads(cache.read_text(encoding="utf-8"))
    count = int((studio_settings().get("referencia_video") or {}).get("cuadros_analisis", 6))
    data = vs.analyze_reference(reference_path(project, name), cache.parent / "cuadros", count,
                                director_model(project), log=log)
    if data:
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return data


def photo_path(project, name: str) -> Path:
    path = project.dir / "refs" / str(name or "")
    if "/" in str(name) or "\\" in str(name) or path not in project.references:
        raise ServiceError("not_found", "foto: esa foto no está en el producto")
    return path


# ============================================================================ specs (what one video job makes)
def spec_from(kind: str, project, opts) -> dict:
    """Options of a video job → one spec dict (variations and translations start from the meta of their video)."""
    if kind in ("video_variaciones", "video_traducir"):
        _, meta = find_video(project, opts.video)
        base = dict(meta.get("spec") or {})
        if not base.get("guion"):
            raise ServiceError("invalid", "Ese video no tiene guion: usa «Corregir» o «Alargar» en lugar de esto")
        spec = {**base, "base": opts.video, "referencia": None, "foto": None,
                "modelo": base.get("modelo") if base.get("modelo") in studio_models(project, "referencias") else None,
                "cantidad": int(getattr(opts, "cantidad", None) or 1),
                "modo": "variacion" if kind == "video_variaciones" else "traduccion"}
        if kind == "video_variaciones":
            spec["guion"] = opts.guion.model_dump()
            if opts.cine is not None:
                spec["cine"] = _cine_of(opts)
            for k in ("formato", "duracion", "resolucion"):
                if getattr(opts, k, None):
                    spec[k] = getattr(opts, k)
            if opts.modelo_video:
                spec["modelo"] = opts.modelo_video
            if spec.get("cine") is not None and opts.cine is None and opts.modelo_video:
                spec["cine"] = None                  # another model chosen: the variation is not a cinema video
        else:
            spec.update(idioma_origen=base.get("idioma"), idioma=opts.idioma,
                        resolucion=opts.resolucion or base.get("resolucion"))
        return spec
    actor = getattr(opts, "presentador", None)
    return {"modo": "clonar" if kind == "video_clonar" else "nuevo", "guion": opts.guion.model_dump(),
            "formato": opts.formato, "duracion": int(opts.duracion), "cantidad": int(opts.cantidad),
            "resolucion": opts.resolucion or studio_settings().get("resolucion_defecto", "720p"),
            "idioma": opts.idioma, "voz": _voice(getattr(opts, "voz", None), actor),
            "presentador": actor, "foto": getattr(opts, "foto", None),
            "referencia": getattr(opts, "referencia", None), "base": None, "cine": _cine_of(opts),
            "modelo": getattr(opts, "modelo_video", None)}


def _cine_of(opts) -> dict | None:
    """Cinema Studio controls chosen (None = not a cinema video). An empty object still means «hazlo con cine»."""
    cine = getattr(opts, "cine", None)
    return None if cine is None else {k: v for k, v in cine.model_dump().items() if v}


def _voice(asked: str | None, actor: str | None) -> str:
    """Who speaks: a presenter speaks unless the business asked for no voice at all."""
    if asked == "sin_voz":
        return "sin_voz"
    return "presentador" if actor else (asked or "narrador")


def check_spec(project, spec: dict) -> str | None:
    """First problem that would make Higgsfield fail or the video come out wrong, in Spanish (None = OK)."""
    st = studio_settings()
    dur = st.get("duracion") or {}
    if not int(dur.get("min", 4)) <= int(spec["duracion"]) <= int(dur.get("max", 30)):
        return f"duracion: entre {dur.get('min', 4)} y {dur.get('max', 30)} segundos"
    if int(spec["cantidad"]) > int(st.get("cantidad_max", 4)):
        return f"cantidad: máximo {st.get('cantidad_max', 4)} videos por trabajo"
    if spec["resolucion"] not in (st.get("resoluciones") or []):
        return f"resolucion: usa {', '.join(st.get('resoluciones') or [])}"
    ratio_of(spec["formato"])
    language_name(spec["idioma"])
    actor_of(spec.get("presentador"), project)
    if spec["voz"] == "presentador" and not spec.get("presentador"):
        return "presentador: elige quién habla en el video"
    if spec.get("foto") and spec.get("presentador"):
        return "Un video desde foto no lleva presentador: quita la foto o el presentador"
    if spec.get("foto") and spec.get("cine") is not None:
        return "Un video desde foto no usa el modo cine: quita la foto o el modo cine"
    if spec.get("foto"):
        photo_path(project, spec["foto"])
    _, model = _video_model(project, spec)
    problem = model_problem(model, spec)
    if problem:
        return problem
    try:
        prompts.cine_controls(model, spec.get("cine"))
    except cfg.ConfigError as exc:
        return str(exc)
    if spec.get("referencia"):
        reference_path(project, spec["referencia"])
    if not project.references:
        return "Sube al menos una foto del producto"
    script = spec["guion"]
    if spec["voz"] != "sin_voz":
        limit = vs.max_words(spec["duracion"], float(st.get("palabras_por_segundo", 2.6)))
        words = vs.spoken_words(script)
        if words > limit:
            return (f"El guion tiene {words} palabras habladas y en {spec['duracion']} s caben unas {limit}: "
                    "recórtalo o sube la duración")
    invented = _invented(project, script)
    if invented:
        return (f"El guion dice «{invented[0]}», que no está en los datos del producto: los precios, descuentos y "
                "cifras se escriben igual que en el producto o se quitan")
    if spec.get("modo") == "traduccion" and spec["voz"] == "sin_voz":
        return "Ese video no tiene voz que traducir"
    if spec.get("modo") == "traduccion" and spec.get("idioma_origen") == spec["idioma"]:
        return "Ese video ya está en ese idioma"
    return None


def _invented(project, script: dict) -> list[str]:
    """Prices, discounts and figures the script says that are not in the product (see video_scripts.invented_figures)."""
    copy = project.data.get("copy") or {}
    real = [str(copy.get(k) or "").strip() for k in ("price", "price_before") if copy.get(k)]
    return vs.invented_figures(script, real, vs.known_text(project))


def _video_model(project, spec: dict) -> tuple[str, dict]:
    if spec.get("cine") is not None:
        return model_for(project, "cine")
    role = "primer_cuadro" if spec.get("foto") else "referencias"
    if spec.get("modelo"):
        return chosen_model(project, spec["modelo"], role)
    return model_for(project, role)


ROLE_NAMES = {"referencias": "un video con tu producto como referencia", "primer_cuadro": "un video desde una foto"}


def studio_models(project, role: str) -> list[str]:
    """Video models the business may choose for this role (settings.yaml → models.<key>.studio_role)."""
    return [k for k, m in (project.settings.get("models") or {}).items()
            if isinstance(m, dict) and m.get("studio_role") == role]


def chosen_model(project, key: str, role: str) -> tuple[str, dict]:
    model = (project.settings.get("models") or {}).get(key)
    if not isinstance(model, dict) or model.get("studio_role") != role:
        fit = ", ".join(studio_models(project, role))
        raise ServiceError("invalid", f"modelo_video: para {ROLE_NAMES[role]} usa {fit}")
    return key, model


def model_problem(model: dict, spec: dict) -> str | None:
    """What the chosen video model cannot do with this spec, in Spanish (None = it can)."""
    secs = int(spec["duracion"])
    if model.get("durations"):
        allowed = [int(x) for x in model["durations"]]
        if secs not in allowed:
            return f"duracion: este modelo hace videos de {' o '.join(str(x) for x in allowed)} segundos"
    else:
        lo, hi = model.get("min_duration"), model.get("max_duration")
        if (lo is not None and secs < int(lo)) or (hi is not None and secs > int(hi)):
            return f"duracion: este modelo hace videos de {lo} a {hi} segundos"
    if model.get("resolutions") and spec["resolucion"] not in model["resolutions"]:
        return f"resolucion: este modelo acepta {', '.join(model['resolutions'])}"
    if spec.get("voz") != "sin_voz" and not (model.get("fields") or {}).get("audio"):
        return "Este modelo no hace voz ni sonido: elige «Sin voz» u otro modelo"
    if spec.get("referencia") and not model.get("video_refs_field"):
        return "Este modelo no puede seguir un video de referencia: elige otro modelo"
    if spec.get("presentador") and not model.get("refs_field"):
        return "Este modelo no puede llevar presentador: elige otro modelo"
    return None


def take_cost(project, spec: dict) -> float:
    _, model = _video_model(project, spec)
    return round(price_per_second(model, spec["resolucion"]) * int(spec["duracion"]), 4)


def portrait_file(project, actor_id: str) -> Path:
    return project.dir.parents[1] / "presentadores" / f"{actor_id}.png"


def portrait_cost(project) -> float:
    _, model = prompts.image_model(project, studio_settings().get("retrato_modelo"))
    return prompts.image_cost(model, 1)


# ============================================================================ prompt and payload
def _mode_lines(spec: dict, vtag: str, lang: str, analysis: dict | None) -> list[str]:
    mode = spec.get("modo")
    if mode == "clonar":
        out = [f"Film it like the reference video {vtag}: same shot structure, pacing, camera moves and editing "
               "rhythm, but with this product and this script. Do not copy its people, brand, text or logos."]
        structure = vs.structure_text(analysis or {})
        return out + ([structure] if structure else [])
    if mode == "variacion":
        return [f"Keep the look, setting, people and product of the reference video {vtag}, and tell this new "
                "version of the story."]
    if mode == "traduccion":
        return [f"Recreate the reference video {vtag} as closely as possible: same shots, timing, people, setting "
                f"and product. Only the spoken language changes, to {lang}."]
    return []


def _closed(text: str) -> str:
    """Ends a prompt piece with a period so the video model does not read two sentences as one."""
    text = text.rstrip()
    return text if not text or text.endswith((".", "!", "?", '"', ":")) else text + "."


MIN_DIRECTION = 80           # menos que esto ya no dice nada del pedido


def _scene_lines(spec: dict, speaker: str, lang: str) -> str:
    script, dur = spec["guion"], int(spec["duracion"])
    scenes = script["escenas"]
    step = dur / max(1, len(scenes))
    talk = spec["voz"] != "sin_voz"
    lines = []
    for i, sc in enumerate(scenes):
        line = f"{i + 1}. ({i * step:.0f}-{(i + 1) * step:.0f}s) {_closed(sc.get('visual') or 'Continue the scene.')}"
        if sc.get("voz") and talk:
            line += f' {speaker.capitalize()} says in {lang}: "{sc["voz"]}"'
        lines.append(line)
    if script.get("cierre") and talk:
        lines.append(f'At the end {speaker} says in {lang}: "{script["cierre"]}"')
    return "Scenes in order: " + " ".join(lines)


def build_prompt(project, spec: dict, n_actor: int, n_product: int, has_video: bool,
                 analysis: dict | None = None) -> str:
    """English prompt for the video model: format → people → product → mode → scenes with timing → audio → look."""
    st = studio_settings()
    lang = language_name(spec["idioma"])
    actor = actor_of(spec.get("presentador"), project)
    noun = prompts.noun_of(project)
    vtag = prompts.video_tags(project, 1)[0] if has_video else ""
    shape = "" if spec.get("foto") else f"{ratio_of(spec['formato'])} "      # image to video follows the photo's shape
    real = looks.is_real(project)
    phone = bool(actor) and spec.get("cine") is None      # a presenter talks like a customer recording on a phone
    parts = [f"{shape}social media video ad, {int(spec['duracion'])} seconds, "
             + (("photorealistic, real footage recorded on a phone, not CGI." if phone
                 else "photorealistic, filmed like a real commercial, not CGI.") if real
                else f"{looks.text(project, 'video')}")]
    if actor:
        parts.append(f"The presenter is the person in {prompts.reference_tags(project, 1)[0]}: {actor['descripcion']}. "
                     f"Keep their face, hair and clothes identical in every shot. Voice: {actor.get('voz', '')}.")
    if spec.get("foto"):
        parts.append(f"The video starts exactly from the first frame, a real photo of the {noun}; keep the {noun} "
                     "identical to it while it moves.")
    elif n_product:
        tags = ", ".join(prompts.reference_tags(project, n_product, start=1 + n_actor))
        desc = vs.product_facts(project)["description"][:200]
        parts.append(f"The product is exactly the {noun} in {tags} ({desc}). Keep its shape, colors, label and "
                     "proportions identical to the photos; never redesign it.")
    parts += _mode_lines(spec, vtag, lang, analysis)
    audio = " ".join(str((st.get("voces") or {}).get(spec["voz"]) or "").split())
    if spec["voz"] != "sin_voz":
        audio += f" All speech is in {lang}, clearly pronounced, matching the quoted lines word for word."
    tail = [audio, "No subtitles, no captions, no on-screen text, no logos, no watermarks. "
            + ("Natural hands and realistic physics." if real else looks.text(project, "avoid"))]
    limit = int(_video_model(project, spec)[1].get("prompt_max_chars") or 4000)
    scenes = _scene_lines(spec, "the presenter" if actor else "the off-screen narrator", lang)
    room = limit - len(" ".join(_closed(p) for p in parts + tail if p)) - 2   # -2: the space and its period
    if len(scenes) > room:                      # the spoken lines and the closing rules always stay whole
        scenes = scenes[:max(0, room)].rsplit(" ", 1)[0]
    parts += [scenes] + tail
    from .brief import direction_of

    # Lo que pidió el negocio va primero; si no cabe entero se recorta, y lo que no debe aparecer entra aunque no quepan
    # las demás restricciones.
    avoid = str(direction_of(project).get("avoid") or "").rstrip(". ")
    # Lo mínimo que se intenta: no inventar nada del producto y lo que el negocio no quiere ver; si ni eso cabe, lo segundo.
    never = f"Avoid: {avoid}" if avoid else ""
    least = " ".join(p for p in (prompts.truth_rule(project), never) if p)

    def room_with(rule: str) -> int:
        return limit - len(" ".join(_closed(p) for p in parts + [rule] if p)) - 2

    left = room_with(least)
    if left < MIN_DIRECTION:
        left = room_with(never)
    asked = prompts.art_direction(project)
    if asked and len(asked) > left:
        asked = asked[:left].rsplit(" ", 1)[0] if left >= MIN_DIRECTION else ""
    parts.append(asked)
    # Las restricciones completas; si no caben, sin la lista contra el «look de IA»; si tampoco, lo mínimo.
    for extra in (prompts.constraints_for(project), prompts.constraints_for(project, with_anti_ai=False), least, never):
        if extra and len(" ".join(_closed(p) for p in parts + [extra] if p)) <= limit:
            parts.append(extra)
            break
    # Cómo se ven las personas y lo grabado de verdad, solo si queda lugar.
    settings = project.settings
    human = not actor or actor.get("tipo", "persona") == "persona"      # a brand character may be a cat or a dog
    visuals = " ".join(sc.get("visual") or "" for sc in spec["guion"]["escenas"])
    people = prompts.people_text(project, "person" if actor else visuals) if human else ""
    how = " ".join(str(settings.get("realism_phone" if phone else "realism") or "").split()) if real else ""
    for extra in (people, how):
        if extra and len(" ".join(_closed(p) for p in parts + [extra] if p)) <= limit:
            parts.append(extra)
    return " ".join(_closed(p) for p in parts if p)[:limit]


def build_payload(project, spec: dict, prompt: str, image_urls: list[str], video_urls: list[str],
                  first_frame: str | None) -> tuple[str, dict, dict]:
    key, model = _video_model(project, spec)
    fields = model.get("fields") or {}
    payload: dict[str, Any] = {"prompt": prompts.adapt_tags(prompt, model)}
    if first_frame:
        payload[model.get("first_frame_field", "image_url")] = first_frame
    elif image_urls:
        payload[model.get("refs_field", "image_urls")] = image_urls[: int(model.get("max_refs") or len(image_urls))]
    if video_urls and model.get("video_refs_field"):
        payload[model["video_refs_field"]] = video_urls[: int(model.get("max_video_refs", 1))]
    if fields.get("duration"):
        payload[fields["duration"]] = int(spec["duracion"])
    if fields.get("aspect_ratio"):
        payload[fields["aspect_ratio"]] = ratio_of(spec["formato"])
    if fields.get("resolution"):
        payload[fields["resolution"]] = spec["resolucion"]
    if fields.get("audio"):                      # voice and/or music always come from the model
        values = model.get("audio_values")
        payload[fields["audio"]] = values[0] if values else True
    payload.update(model.get("defaults") or {})
    try:
        payload.update(prompts.cine_controls(model, spec.get("cine")))
        prompts.validate_payload(key, model, payload)
    except cfg.ConfigError as exc:
        raise ServiceError("motor_error", "El pedido de video no es válido para el modelo; revisa la configuración") from exc
    return key, model, payload


# ============================================================================ estimate
def estimate(project, kind: str, opts, est) -> None:
    if kind == "video_ideas":
        if opts.video:
            find_video(project, opts.video)
        if opts.referencia:
            reference_path(project, opts.referencia)
        actor_of(opts.presentador, project)
        language_name(opts.idioma)
        return                                   # free: only Claude
    if kind == "video_traducir" and not os.getenv("ANTHROPIC_API_KEY"):
        est.blocked = {"code": "invalid", "message": "Traducir necesita la IA de textos del motor (ANTHROPIC_API_KEY)"}
        return
    spec = spec_from(kind, project, opts)
    problem = check_spec(project, spec)
    if problem:
        est.blocked = {"code": "invalid", "message": problem}
        return
    if spec.get("presentador") and not portrait_file(project, spec["presentador"]).is_file():
        est.add(f"retrato de {actor_of(spec['presentador'], project)['nombre']} (una sola vez)", portrait_cost(project))
    from .video_tools import fix_cost

    cost, fix = take_cost(project, spec), fix_cost(project, spec)
    for n in range(1, int(spec["cantidad"]) + 1):
        est.add(f"video {n} ({spec['duracion']} s, {spec['resolucion']})", cost)
        est.worst += fix                         # one automatic correction per video if the review finds a problem


# ============================================================================ runners
def run_ideas(ctx, project) -> list[dict]:
    from .service_jobs import write_json_atomic

    st, opts = studio_settings(), ctx.opts
    actor = actor_of(opts.presentador, project)
    voice = _voice(opts.voz, opts.presentador)
    base = ""
    if opts.video:
        _, meta = find_video(project, opts.video)
        base = ("Base video (write new hooks and angles for it, keep what works): "
                + json.dumps((meta.get("spec") or {}).get("guion") or {}, ensure_ascii=False)[:1500])
    elif opts.referencia:
        structure = vs.structure_text(reference_analysis(project, opts.referencia, ctx.log))
        base = f"Follow the structure of a reference video that worked: {structure}" if structure else ""
    ctx.log(f"▶ Escribiendo {opts.cantidad} idea(s) de guion …")
    ideas = vs.write_ideas(
        project, n=int(opts.cantidad), seconds=float(opts.duracion), voice=voice, language=language_name(opts.idioma),
        words_per_second=float(st.get("palabras_por_segundo", 2.6)), max_scenes=int(st.get("escenas_max", 6)),
        actor=actor["descripcion"] if actor else "", base=base, brief=opts.brief or project.data.get("brief") or "",
        model=director_model(project), log=ctx.log)
    out = studio_dir(project) / "guiones" / f"{run_id(ctx.job)}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(out, {"guiones": ideas, "duracion": opts.duracion, "voz": voice, "idioma": opts.idioma})
    ctx.log(f"✓ {len(ideas)} guion(es) listos para escoger o editar")
    return [describe_file(project.dir, out, "json", fmt="guiones", copy={"guiones": ideas})]


def _portrait_url(ctx, project, client, state, actor: dict) -> str:
    from .higgsfield import extract_output_urls
    from .pipeline import _upload_cached

    dest = portrait_file(project, actor["id"])
    if not dest.is_file():
        key, model = prompts.image_model(project, studio_settings().get("retrato_modelo"))
        cost = portrait_cost(project)
        if cost > ctx.budget_left() + 1e-9:
            raise ServiceError("budget_exceeded", "El retrato del presentador pasa el tope de gasto de este trabajo")
        payload = {"prompt": ("Photorealistic vertical portrait photo of a fictional person (not a real or famous "
                              f"person): {actor['descripcion']}. Waist-up, facing the camera, relaxed natural "
                              "expression, in a lived-in real home lit by a window on one side, shot on a phone. "
                              + " ".join(str(project.settings.get("realism_people") or "").split())
                              + " No text, no logos.")}
        fields = model.get("fields") or {}
        if fields.get("aspect_ratio"):
            payload[fields["aspect_ratio"]] = "9:16"
        if fields.get("resolution") and model.get("default_resolution"):
            payload[fields["resolution"]] = model["default_resolution"]
        payload.update(model.get("defaults") or {})
        prompts.validate_payload(key, model, payload)
        sid = f"presentador-{actor['id']}-{run_id(ctx.job)}"
        t = state.take(sid, 1) or {}
        if not t.get("request_id"):
            ctx.log(f"▶ Creando el retrato de {actor['nombre']} (una sola vez por cuenta) …")
            sub = client.submit(model["path"], payload, idempotency_key=f"retrato-{run_id(ctx.job)}-{actor['id']}")
            t = state.set_take(sid, 1, request_id=sub.request_id, status="submitted", charged=False)
        if not t.get("charged"):                 # charged once per run, even if the job restarts in between
            state.charge(sid, 1, cost, "retrato presentador")
            t = state.set_take(sid, 1, charged=True)
        urls = extract_output_urls(client.wait(t["request_id"], on_status=lambda _: ctx.check_cancel()))
        if not urls:
            raise ServiceError("motor_error", "No se pudo crear el retrato del presentador; intenta de nuevo")
        _download(client, urls[0], dest)
        state.set_take(sid, 1, status="completed")
    return _upload_cached(client, state, dest)


def _download(client, url: str, dest: Path) -> None:
    """Download to a private temp file and move it into place: a cut download never leaves a broken file."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex}.tmp")
    try:
        client.download(url, tmp)
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)


def _translate(project, spec: dict, ctx) -> dict:
    try:
        words = vs.max_words(spec["duracion"], float(studio_settings().get("palabras_por_segundo", 2.6)))
        guion = vs.translate_script(spec["guion"], language_name(spec["idioma"]), words, director_model(project))
    except Exception as exc:  # noqa: BLE001 - a translation that fails stops before spending anything
        raise ServiceError("motor_error", "No se pudo traducir el guion; intenta de nuevo") from exc
    ctx.log("✓ Guion traducido")
    return {**spec, "guion": guion}


def _prepare_spec(ctx, project, kind: str, run_dir: Path) -> dict:
    """The spec of this run, frozen in meta.json: a resumed job reuses it (same translation, same prompt)."""
    from .service_jobs import write_json_atomic

    meta_file = run_dir / "meta.json"
    if meta_file.is_file():
        return json.loads(meta_file.read_text(encoding="utf-8"))["spec"]
    spec = spec_from(kind, project, ctx.opts)
    if spec["modo"] == "traduccion":
        spec = _translate(project, spec, ctx)
    problem = check_spec(project, spec)
    if problem:
        raise ServiceError("invalid", problem)
    run_dir.mkdir(parents=True, exist_ok=True)
    write_json_atomic(meta_file, {"spec": spec, "kind": kind, "files": []})
    return spec


def _inputs(ctx, project, spec: dict, client, state) -> tuple[list[str], list[str], list[str], str | None]:
    """Upload what the model sees: (presenter urls, product urls, video urls, first frame url)."""
    from .pipeline import _upload_cached, upload_references

    actor = actor_of(spec.get("presentador"), project)
    actor_urls = [_portrait_url(ctx, project, client, state, actor)] if actor else []
    first_frame, product_urls = None, []
    if spec.get("foto"):
        from .media import prepare_reference

        prepared, _ = prepare_reference(photo_path(project, spec["foto"]), studio_dir(project) / "refs_ready")
        first_frame = _upload_cached(client, state, prepared)
    else:
        product_urls, _ = upload_references(project, client, state, ctx.log)
    video_urls = []
    if spec.get("referencia"):
        video_urls.append(_upload_cached(client, state, reference_path(project, spec["referencia"])))
    elif spec.get("base"):
        video_urls.append(_upload_cached(client, state, find_video(project, spec["base"])[0]))
    return actor_urls, product_urls, video_urls, first_frame


def _submit_all(ctx, state, sid: str, run_dir: Path, n_total: int, key: str, model: dict, payload: dict,
                cost: float, kind: str, client) -> None:
    for n in range(1, n_total + 1):
        ctx.check_cancel()
        t = state.take(sid, n) or {}
        if t.get("request_id") and not t.get("charged") and t.get("status") not in BAD:
            state.charge(sid, n, cost, f"video estudio ({kind})")     # sent, then the motor stopped before charging
            state.set_take(sid, n, charged=True)
            continue
        if (t.get("status") == "completed" and (run_dir / f"{n}.mp4").is_file()) or \
                (t.get("request_id") and t.get("status") not in BAD) or t.get("status") in NO_RETRY:
            continue                             # done, already sent and charged (only polled again), or refused
        if cost > ctx.budget_left() + 1e-9:
            raise ServiceError("budget_exceeded", "El siguiente video pasa el tope de gasto de este trabajo")
        attempt = int(t.get("attempts") or 0) + 1
        idem = hashlib.sha256(json.dumps([sid, n, attempt, payload], sort_keys=True).encode()).hexdigest()[:40]
        ctx.log(f"▶ Higgsfield: video {n} de {n_total} ({key}, {payload.get('duration', '')} s)")
        sub = client.submit(model["path"], payload, idempotency_key=idem)
        state.set_take(sid, n, request_id=sub.request_id, status="submitted", attempts=attempt, model=key, charged=False)
        state.charge(sid, n, cost, f"video estudio ({kind})")
        state.set_take(sid, n, charged=True)


def _collect(ctx, project, state, sid: str, run_dir: Path, n_total: int, client) -> list[int]:
    from .higgsfield import GenerationFailed, HiggsfieldError, extract_output_urls

    done = []
    for n in range(1, n_total + 1):
        t = state.take(sid, n) or {}
        dest = run_dir / f"{n}.mp4"
        if t.get("status") == "completed" and dest.is_file():
            done.append(n)
            continue
        if not t.get("request_id") or t.get("status") in BAD:
            continue
        try:
            urls = extract_output_urls(client.wait(t["request_id"], on_status=lambda _: ctx.check_cancel()))
            if not urls:
                state.set_take(sid, n, status="failed", error="respuesta sin video")
                ctx.log(f"  ✗ el video {n} llegó vacío")
                continue
            _download(client, urls[0], dest)
        except GenerationFailed as exc:
            state.set_take(sid, n, status=exc.status if exc.status in BAD else "failed", error=str(exc)[:300])
            ctx.log(f"  ✗ el video {n} no salió ({exc.status})")
            continue
        except (HiggsfieldError, OSError) as exc:     # paid and maybe ready: a later resume polls it again
            ctx.log(f"  ⚠ el video {n} todavía no se pudo traer ({type(exc).__name__}); se reintenta al retomar")
            continue
        state.set_take(sid, n, status="completed", file=dest.relative_to(project.dir).as_posix())
        ctx.log(f"  ✓ video {n} listo")
        done.append(n)
    return done


def run_videos(ctx, project, kind: str) -> list[dict]:
    from .brief import ensure_direction
    from .service_jobs import write_json_atomic

    sid = run_id(ctx.job)
    run_dir = studio_dir(project) / "videos" / sid
    spec = _prepare_spec(ctx, project, kind, run_dir)
    ensure_direction(project, log=ctx.log)
    state = studio_state(project)
    client = ctx.client()
    analysis = reference_analysis(project, spec["referencia"], ctx.log) if spec.get("referencia") else None
    actor_urls, product_urls, video_urls, first_frame = _inputs(ctx, project, spec, client, state)
    prompt = build_prompt(project, spec, len(actor_urls), len(product_urls), bool(video_urls), analysis)
    key, model, payload = build_payload(project, spec, prompt, actor_urls + product_urls, video_urls, first_frame)
    n_total = int(spec["cantidad"])
    _submit_all(ctx, state, sid, run_dir, n_total, key, model, payload, take_cost(project, spec), kind, client)
    done = _collect(ctx, project, state, sid, run_dir, n_total, client)
    if not done:
        raise ServiceError("motor_error", "Ningún video quedó listo; intenta de nuevo")
    from .video_tools import review_videos

    review = review_videos(ctx, project, state, sid, run_dir, done, spec, client, retake=(model, payload))
    write_json_atomic(run_dir / "meta.json", {"spec": spec, "kind": kind, "files": [f"{sid}-{n}" for n in done]})
    outs = []
    for n in done:
        copy = {"video_id": f"{sid}-{n}", "guion": spec["guion"], "idioma": spec["idioma"], "revision": review[n]}
        outs.append(describe_file(project.dir, run_dir / f"{n}.mp4", "video", fmt=f"{sid}-{n}", copy=copy))
    return outs


def run(kind: str, ctx) -> list[dict]:
    from .service_kinds import with_brief

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    if kind == "video_ideas":
        return run_ideas(ctx, project)
    return run_videos(ctx, project, kind)
