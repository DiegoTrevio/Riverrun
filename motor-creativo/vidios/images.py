"""AI product images with the Higgsfield API, adapted to each product.

Same building blocks as the videos (subject profile, style, reference photos, Claude QC with guided retries,
budget, resumable state) but for stills:
  - the image set (config/imagesets/*.yaml): hero, macro detail, lifestyle, frozen interaction, top-down, catalog
  - design backgrounds: one image per design template, generated WITH clean negative space where the text goes
State lives in the same state.json under the tier "imagenes".
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any, Callable

from . import prompts, looks
from .config import Project, load_named
from .higgsfield import GenerationFailed, HiggsfieldClient, HiggsfieldError, extract_output_urls
from .pipeline import (
    BAD, BudgetExceeded, State, _check_budget, _idem_key, best_take, get_description, load_state, upload_references,
)

TIER = "imagenes"
Log = Callable[[str], None]


def images_state(project: Project) -> State:
    return load_state(project, TIER)


def imageset(project: Project) -> dict:
    name = project.data.get("imageset") or (project.settings.get("images") or {}).get("imageset") or "fotos-producto"
    return load_named("imagesets", name, project.dir)


def all_design_names(project: Project) -> list[str]:
    """Every design template (config + project), so editing/recomposing also sees oferta, carrusel, ads…"""
    from .config import list_named

    return list_named("designs", project.dir)


def background_ids(project: Project, name: str, template: dict) -> list[str]:
    """Image jobs a design may be made on, best first. One without product never falls back to the product's photo."""
    from .design import background_id

    own = [background_id(project, name), f"fondo-{name}"]
    return own if (template.get("background") or {}).get("product") is False else [*own, "01-hero"]


def design_image(project: Project, name: str, template: dict) -> Path | None:
    return next((img for img in (selected_image(project, i) for i in background_ids(project, name, template)) if img), None)


def design_names(project: Project, override: list[str] | None = None) -> list[str]:
    if override is not None:
        return override
    return list(project.data.get("designs") or (project.settings.get("designs") or {}).get("templates") or [])


def background_shot(project: Project, template_name: str, template: dict) -> dict:
    """Image job for a design background: the hero scene, recomposed to leave the template's empty space."""
    base = next((s for s in imageset(project).get("shots", []) if s.get("id") == "01-hero"), None) or {}
    bg = template.get("background") or {}
    job = {
        "id": f"fondo-{template_name}",
        "name": f"Fondo para {template.get('label', template_name)}",
        "aspect_ratio": bg.get("aspect_ratio", "4:5"),
        "framing": "advertising key visual composition, the product smaller in frame to leave generous empty space",
        "scene": bg.get("scene") or base.get("scene") or "the {noun} as the hero of the image",
        "layout": bg.get("layout", ""),
        "role": "background",
    }
    if bg.get("product_box"):
        job.update(product_box=bg["product_box"], anchor=bg.get("anchor", "bottom"),
                   empty_scene=bg.get("empty_scene") or base.get("empty_scene"))
    if bg.get("product") is False:           # notices, vacancies: an empty scene is the whole picture (no product at all)
        job.update(mode="scene", framing="advertising background image with generous empty space for text",
                   own_scene=bool(bg.get("scene")))
    elif bg.get("mode"):
        job["mode"] = bg["mode"]
    style = template.get("style_override") or bg.get("style_override")
    if style:
        job["style_override"] = style       # e.g. the racetrack-in-the-rain poster always uses its own scene
    if template.get("composite"):
        job["composite"] = template["composite"]
    return job


def user_background(project: Project, template: dict) -> Path | None:
    """A real photo the user supplies for this design (e.g. their storefront: brand/fachada.jpg). No AI, no cost,
    no invented signage: the product is composited on it exactly like on an AI scene."""
    from .truth import own_photo, real_only

    if real_only(project):               # a property is never drawn: its own photo is the whole picture
        return own_photo(project)
    pattern = (template.get("background") or {}).get("user_photo")
    if not pattern:
        return None
    from .config import IMAGE_EXTS

    hits = sorted(p for p in project.dir.glob(pattern) if p.suffix.lower() in IMAGE_EXTS)
    return hits[0] if hits else None


def product_over_photo(project: Project) -> Path | None:
    """The cut-out to place on a `user_background`; None for a real_only product (the photo already shows it)."""
    from .cutout import product_cutout
    from .truth import real_only

    return None if real_only(project) else product_cutout(project)


def job_mode(project: Project, job: dict) -> str:
    """composite (real product, pixel-exact) needs a product_box; scene has no product; otherwise the model redraws it."""
    mode = job.get("mode") or (project.settings.get("fidelity") or {}).get("default_mode", "composite")
    if mode == "scene":
        return "scene"
    if not looks.is_real(project):
        return "generate"            # animado o dibujado: pegar la foto real en una escena dibujada no combina
    return "composite" if mode == "composite" and job.get("product_box") else "generate"


def uses_scene_model(mode: str) -> bool:
    """Empty scenes (for the real product or for a notice) come from the scene model, without reference photos."""
    return mode in ("composite", "scene")


def composite_cfg(project: Project, job_or_template: dict | None = None) -> dict:
    cfg = dict(project.settings.get("composite") or {})
    if cfg.get("reflection", "auto") == "auto":
        style = project.style
        if job_or_template and job_or_template.get("style_override"):
            style = load_named("styles", job_or_template["style_override"], project.dir)
        cfg["reflection"] = bool(style.get("floor_reflection"))
    cfg.update((job_or_template or {}).get("composite") or {})
    return cfg


def selected_take(project: Project, job_id: str) -> dict | None:
    ss = images_state(project).tier_data()["shots"].get(job_id)
    if not ss:
        return None
    done = [t for t in ss["takes"] if t.get("file") and (project.dir / t["file"]).exists()]
    return next((x for x in done if x["take"] == ss.get("selected", 1)), None) or (done[0] if done else None)


def compose_take(project: Project, job: dict, scene_path: Path, out_path: Path, log: Log = print,
                 info: dict | None = None) -> Path:
    """Composite the REAL product cut-out into the scene → flat PNG + editable files (editor/PSD/SVG/layers).

    `info` (optional) receives product_rect: where the product landed, relative to the frame (x, y, w, h)."""
    from PIL import Image

    from .composite import compose, flatten
    from .cutout import product_cutout
    from .layers import export_editable

    scene = Image.open(scene_path).convert("RGB")
    product = Image.open(product_cutout(project)).convert("RGBA")
    cfg = composite_cfg(project, job)
    layers = compose(scene, product, job["product_box"], cfg, job.get("anchor", "bottom"))
    up = layers[-1].meta.get("upscale", 1)
    if up > float(cfg.get("max_upscale", 1.5)):
        log(f"  ⚠ {job['id']}: tu foto se amplió {up:.1f}× y puede verse suave; sube una foto más grande "
            f"(al menos {int(product.width * up)} px de ancho de producto)")
    flat = flatten(scene.size, layers)
    if info is not None:
        from .anchors import product_rect

        info["product_rect"] = product_rect(layers, scene.size)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    flat.save(out_path)
    formats = (project.settings.get("editable") or {}).get("formats")
    export_editable(out_path.parent / "editable" / out_path.stem, out_path.stem, scene.size, layers, formats=formats)
    return out_path


def image_jobs(project: Project, only: list[str] | None = None, designs: list[str] | None = None,
               include_set: bool = True, extra: list[dict] | None = None) -> list[dict]:
    """Image set + one background per design + `extra` jobs (studio variations/clones, see studio.py)."""
    jobs: list[dict] = []
    if include_set:
        overrides = project.data.get("images_shots") or {}
        for shot in imageset(project).get("shots", []):
            merged = {**shot, **(overrides.get(shot["id"]) or {})}
            if not merged.get("skip"):
                jobs.append(merged)
    from .design import background_id, design_template

    for name in design_names(project, designs):
        tpl = design_template(project, name)
        if tpl.get("video_only"):
            continue                      # e.g. cierre-video: its background is a frame of the commercial (free)
        if user_background(project, tpl):
            continue                      # your own photo is the background: nothing to generate, nothing to pay
        job = background_shot(project, name, tpl)
        job["id"] = background_id(project, name)
        jobs.append(job)
    jobs.extend(dict(j) for j in extra or [])
    if only:
        jobs = [j for j in jobs if j["id"] in only or j["id"].split("-")[0] in only]
    return jobs


def _ext_from_url(url: str) -> str:
    tail = url.split("?")[0].rsplit(".", 1)
    ext = tail[-1].lower() if len(tail) == 2 else ""
    return f".{ext}" if ext in {"png", "jpg", "jpeg", "webp"} else ".png"


def _qc_on(project: Project, qc_client: Any) -> bool:
    qc = project.settings.get("qc") or {}
    return bool(qc.get("enabled")) and (qc_client is not None or bool(os.getenv("ANTHROPIC_API_KEY")))


def _review(project: Project, state: State, job: dict, n: int, description: str, ref_paths: list[Path],
            qc_client: Any, log: Log) -> dict | None:
    from .qc import review_take

    qc = project.settings.get("qc") or {}
    if job_mode(project, job) == "scene":
        return None                      # no product in it: nothing to compare with the photos
    t = state.take(job["id"], n) or {}
    composite = bool(t.get("scene_file"))
    floors = None if composite else (project.settings.get("images") or {}).get("qc_floors")
    try:
        text = f"{prompts.pick(project, job.get('framing'))}. {prompts.pick(project, job.get('scene'))}"
        if job.get("layout"):
            text += f". Layout: {prompts.fill(job['layout'], project)}"
        from .brief import direction_of, qc_text

        text += qc_text(direction_of(project, job))
        result = review_take([project.dir / t["file"]], ref_paths, description, text,
                             qc.get("model", "claude-sonnet-5-5"), float(qc.get("min_score", 7)),
                             client=qc_client, noun=prompts.noun_of(project),
                             media="composite" if composite else "image", floors=floors,
                             style_rule=looks.qc_rule(project, "image"))
    except Exception as exc:  # QC must never kill a run
        log(f"  ⚠ QC no pudo revisar {job['id']} take {n}: {exc}")
        return None
    state.set_take(job["id"], n, qc=result)
    probs = f" · {'; '.join(result['problems'][:2])}" if result["problems"] else ""
    log(f"  {'✓' if result['passed'] else '✗'} QC {job['id']} take {n}: {result['score']}/10{probs}")
    return result


def _ok(ss: dict, qc_on: bool) -> bool:
    done = [t for t in ss["takes"] if t.get("file")]
    if not done:
        return False
    if not qc_on:
        return True
    return any((t.get("qc") or {}).get("passed") for t in done) or all(not t.get("qc") for t in done)


def generate_images(
    project: Project,
    client: HiggsfieldClient,
    only: list[str] | None = None,
    designs: list[str] | None = None,
    include_set: bool = True,
    redo: bool = False,
    log: Log = print,
    sleep: Callable[[float], None] | None = None,
    qc_client: Any = None,
    budget: float | None = None,
    max_retries: int | None = None,
    extra_jobs: list[dict] | None = None,
) -> State:
    state = images_state(project)
    jobs = image_jobs(project, only, designs, include_set, extra_jobs)
    if not jobs:
        raise HiggsfieldError("No hay imágenes que generar (revisa el set de imágenes, --solo o los diseños)")
    gen_key, gen_cfg = prompts.image_model(project)
    modes = {j["id"]: job_mode(project, j) for j in jobs}
    scene_key, scene_cfg = prompts.scene_model(project) if any(map(uses_scene_model, modes.values())) else (gen_key, gen_cfg)
    poll = project.settings.get("polling") or {}
    qc_cfg = project.settings.get("qc") or {}
    qc_on = _qc_on(project, qc_client)
    retries_allowed = (int(qc_cfg.get("max_retries", 0)) if max_retries is None else max_retries) if qc_on else 0
    limit = float(budget if budget is not None else (project.settings.get("images") or {}).get("max_usd", 1e9))

    def model_for(job):
        return (scene_key, scene_cfg) if uses_scene_model(modes[job["id"]]) else (gen_key, gen_cfg)

    est = sum(float(model_for(j)[1].get("price_per_image_usd", 0)) for j in jobs)
    n_fiel = sum(1 for m in modes.values() if m == "composite")
    n_scene = sum(1 for m in modes.values() if m == "scene")
    log(f"▶ {project.name} [imágenes] {len(jobs)} imagen(es): {n_fiel} fieles (producto real) con {scene_key} + "
        + (f"{n_scene} fondos sin producto con {scene_key} + " if n_scene else "") +
        f"{len(jobs) - n_fiel - n_scene} generadas con {gen_key} · ~${est:.2f} · tope ${limit:.2f} (gastado ${state.spent:.2f})")
    for key, cfg in {model_for(j)[0]: model_for(j)[1] for j in jobs}.items():
        if not cfg.get("verified"):
            log(f"  ⓘ el path '{cfg.get('path')}' de {key} aún no está verificado en tu consola")
    if n_fiel:
        from .cutout import CutoutError, product_cutout

        try:
            cut = product_cutout(project)
            from .cutout_batch import require_approved

            require_approved(project)            # catalog review: rejected/pending cut-outs never spend
            log(f"  ✂ producto recortado de tu foto: {cut.name}")
        except CutoutError as exc:
            raise HiggsfieldError(f"Modo fiel: {exc}") from exc
        if (project.settings.get("fidelity") or {}).get("match_camera", True):
            from .cutout import photo_view

            view = photo_view(project, None, log)
            for j in jobs:
                if modes[j["id"]] == "composite" and view:
                    j["view"] = view
    from .brief import ensure_direction, is_current, take_key

    ensure_direction(project, log)                      # what the client asked for → art direction (cached)
    only_scenes = n_scene == len(jobs)                  # the photos are not used: don't upload or describe them
    ref_urls, ref_paths = ([], []) if only_scenes else upload_references(project, client, state, log)
    description = "" if only_scenes else get_description(project, state, log, ref_paths=ref_paths)
    nonce = str(time.time()) if redo else ""
    by_id = {j["id"]: j for j in jobs}
    if redo:
        for j in jobs:
            state.tier_data()["shots"][j["id"]] = {"selected": 1, "takes": []}
        state.save()
    else:     # takes made for another brief never compete with the new ones (files stay on disk; spend stays in ledger)
        stale = [j for j in jobs if any(not is_current(project, t, j) for t in state.shot(j["id"])["takes"])]
        for j in stale:
            state.tier_data()["shots"][j["id"]] = {"selected": 1, "takes": []}
        if stale:
            state.save()
            log(f"  ↻ el pedido del cliente cambió: se rehacen {len(stale)} imagen(es)")

    def submit(job: dict, n: int, fix_hint: str = "") -> tuple[str, int, str] | None:
        model_key, model_cfg = model_for(job)
        unit = float(model_cfg.get("price_per_image_usd", 0))
        _check_budget(state, unit, limit)
        aspect = job.get("aspect_ratio") or project.fmt.get("aspect_ratio", "4:5")
        if uses_scene_model(modes[job["id"]]):   # empty scene only: the product never goes to the model
            prompt = prompts.build_scene_prompt(project, job, job.get("layout", ""), fix_hint, model_cfg)
            payload = prompts.build_image_payload(project, model_cfg, prompt, [], aspect)
        else:
            prompt = prompts.build_image_prompt(project, job, description, len(ref_urls), job.get("layout", ""),
                                                fix_hint, model_cfg)
            payload = prompts.build_image_payload(project, model_cfg, prompt, ref_urls, aspect)
        try:
            prompts.validate_payload(model_key, model_cfg, payload)
            sub = client.submit(model_cfg["path"], payload, _idem_key(project, TIER, job["id"], n, payload, nonce))
        except HiggsfieldError as exc:
            if getattr(exc, "status_code", None) in (401, 403):
                raise                                   # bad keys / no balance: stop now, same for every image
            msg = str(exc)
            if getattr(exc, "status_code", None) == 404 or "HTTP 404" in msg:
                if model_cfg.get("verified"):
                    msg += (f" → {model_key} ({model_cfg['path']}) no está disponible para tu cuenta. Revisa en "
                            "console.higgsfield.ai que tengas acceso a ese modelo, o elige otro en la app o en "
                            "settings.yaml (default_image_model / default_scene_model).")
                else:
                    msg += (f" → El path '{model_cfg['path']}' de {model_key} no existe en tu cuenta. Cópialo desde "
                            "console.higgsfield.ai (API Playground del modelo) en settings.image_models y pon verified: true.")
            state.set_take(job["id"], n, status="error", error=msg, prompt=prompt)
            log(f"  ✗ no se pudo enviar {job['id']}: {msg}")
            return None
        state.charge(job["id"], n, unit, "image")
        state.set_take(job["id"], n, request_id=sub.request_id, status="queued", prompt=prompt, model=model_key,
                       no_product=modes[job["id"]] == "scene",
                       direction=take_key(project, job),
                       aspect_ratio=payload.get((model_cfg.get("fields") or {}).get("aspect_ratio", ""), aspect),
                       file=None, url=None, error=None, qc=None, fix_hint=fix_hint)
        log(f"  → enviada {job['id']} take {n}{' (corrigiendo)' if fix_hint else ''}")
        return job["id"], n, sub.request_id

    pending: list[tuple[str, int, str]] = []
    try:
        for job in jobs:
            t = state.take(job["id"], 1) or {}
            fresh = is_current(project, t, job)       # made for the brief in effect (else: redo it)
            if project.data.get("_models_chosen") and t.get("model") and t["model"] != model_for(job)[0]:
                fresh = False                         # the business chose another model for this job
            if not redo and fresh and t.get("file") and (project.dir / t["file"]).exists():
                if qc_on and not t.get("qc"):
                    _review(project, state, job, 1, description, ref_paths, qc_client, log)
                continue
            if not redo and fresh and t.get("request_id") and t.get("status") not in ("completed", *BAD):
                pending.append((job["id"], 1, t["request_id"]))
                continue
            got = submit(job, 1)
            if got:
                pending.append(got)
    except BudgetExceeded as exc:
        log(f"  ⛔ {exc}")

    retries: dict[str, int] = {}
    every = float(poll.get("every_seconds", 6))
    while True:
        deadline = time.monotonic() + float(poll.get("timeout_seconds", 2400))
        while pending:
            still = []
            for jid, n, rid in pending:
                try:
                    data = client.status(rid)
                except HiggsfieldError as exc:
                    log(f"  ⚠ estado de {jid} no disponible ({exc}); reintento")
                    still.append((jid, n, rid))
                    continue
                st = str(data.get("status", "")).lower()
                if st != (state.take(jid, n) or {}).get("status"):
                    state.set_take(jid, n, status=st)
                if st == "completed":
                    urls = extract_output_urls(data)
                    if not urls:
                        state.set_take(jid, n, status="failed", error="completado sin URL de imagen")
                        continue
                    fiel = modes[jid] == "composite"
                    suffix = "_escena" if fiel else ""
                    dest = project.output_dir / "images" / f"{jid}_t{n}{suffix}{_ext_from_url(urls[0])}"
                    try:
                        client.download(urls[0], dest)
                    except HiggsfieldError as exc:
                        state.set_take(jid, n, url=urls[0], error=f"descarga: {exc}")
                        continue
                    if fiel:
                        try:
                            final = compose_take(project, by_id[jid], dest, project.output_dir / "images" / f"{jid}_t{n}.png", log)
                        except Exception as exc:
                            state.set_take(jid, n, url=urls[0], error=f"composición: {exc}")
                            log(f"  ✗ {jid} take {n}: no se pudo componer el producto ({exc})")
                            continue
                        state.set_take(jid, n, url=urls[0], scene_file=str(dest.relative_to(project.dir)),
                                       file=str(final.relative_to(project.dir)), composite=True,
                                       editable=str((final.parent / "editable" / final.stem).relative_to(project.dir)))
                        log(f"  ✓ {jid} take {n} lista (producto real, editable)")
                    else:
                        state.set_take(jid, n, url=urls[0], file=str(dest.relative_to(project.dir)))
                        log(f"  ✓ {jid} take {n} lista")
                    if qc_on:
                        _review(project, state, by_id[jid], n, description, ref_paths, qc_client, log)
                elif st in BAD:
                    err = str(GenerationFailed(rid, st, data))
                    state.set_take(jid, n, error=err)
                    log(f"  ✗ {err}")
                else:
                    still.append((jid, n, rid))
            pending = still
            if pending:
                if time.monotonic() > deadline:
                    raise HiggsfieldError(f"Timeout: {len(pending)} imágenes siguen en proceso; vuelve a correr el comando.")
                (sleep or time.sleep)(every)

        retry_jobs = []
        try:
            for job in jobs:
                ss = state.shot(job["id"])
                if _ok(ss, qc_on) or retries.get(job["id"], 0) >= retries_allowed:
                    continue
                reviewed = [t for t in ss["takes"] if t.get("qc")]
                newest = reviewed[-1]["qc"].get("fix_hint", "") if reviewed else ""
                prev = next((t.get("fix_hint") for t in reversed(ss["takes"]) if t.get("fix_hint")), "")
                hint = " ".join(dict.fromkeys(h for h in (prev, newest) if h))[-500:]
                n_new = max((t["take"] for t in ss["takes"]), default=0) + 1
                retries[job["id"]] = retries.get(job["id"], 0) + 1
                log(f"  ↺ reintento {retries[job['id']]}/{retries_allowed} de {job['id']}: {newest or 'nueva variación'}")
                got = submit(job, n_new, hint)
                if got:
                    retry_jobs.append(got)
        except BudgetExceeded as exc:
            log(f"  ⛔ {exc}")
        if not retry_jobs:
            break
        pending = retry_jobs

    missing = []
    for job in jobs:
        ss = state.shot(job["id"])
        if not ss.get("manual"):
            bt = best_take(ss)
            if bt:
                ss["selected"] = bt["take"]
        if not _ok(ss, qc_on):
            missing.append(job["id"])
    state.save()
    log(f"■ gastado en imágenes: ${state.spent:.2f}")
    if missing:
        log(f"⚠ Sin imagen aprobada: {', '.join(missing)}. Revisa 'estado --imagenes' o agrega images_shots.<id>.extra")
    return state


def shot_keyframe(project: Project, client: HiggsfieldClient, state, shot: dict, n: int, log: Log = print,
                  limit: float | None = None) -> str:
    """Faithful first frame for a video shot: cheap EMPTY scene + the REAL product composited pixel-exact.

    Used by image-to-video models (economico tier): the product is exact from frame one, so a cheap video model
    only has to add motion. Returns the uploaded URL of the frame."""
    from .pipeline import _check_budget

    kf = project.settings.get("keyframes") or {}
    model_key, mcfg = prompts.scene_model(project)
    job = {"id": f"kf-{shot['id']}", "product_box": shot.get("keyframe_box") or kf.get("default_box") or [0.15, 0.36, 0.7, 0.5],
           "anchor": shot.get("keyframe_anchor", "bottom"),
           "framing": shot.get("keyframe_framing") or f"the opening frame of this shot ({prompts.pick(project, shot.get('camera'))})",
           "empty_scene": shot.get("empty_scene"), "composite": shot.get("composite")}
    if (project.settings.get("fidelity") or {}).get("match_camera", True):
        from .cutout import photo_view

        view = photo_view(project, None, log)
        if view:
            job["view"] = view
    prompt = prompts.build_scene_prompt(project, job, "", "", mcfg)
    payload = prompts.build_image_payload(project, mcfg, prompt, [], project.fmt.get("aspect_ratio", "9:16"))
    prompts.validate_payload(model_key, mcfg, payload)
    price = float(mcfg.get("price_per_image_usd", 0))
    if limit is not None:
        _check_budget(state, price, limit)
    poll = project.settings.get("polling") or {}
    log(f"  🖼  primer cuadro fiel {shot['id']} (take {n}): escena con {model_key} + tu producto real")
    sub = client.submit(mcfg["path"], payload, _idem_key(project, project.tier, shot["id"] + ":kf", n, payload))
    state.charge(shot["id"], n, price, "keyframe")
    data = client.wait(sub.request_id, timeout=poll.get("timeout_seconds", 2400), poll_every=poll.get("every_seconds", 6))
    urls = extract_output_urls(data)
    if not urls:
        raise HiggsfieldError(f"La escena del primer cuadro de {shot['id']} terminó sin imagen")
    folder = project.output_dir / project.tier / "keyframes"
    scene = folder / f"{shot['id']}_t{n}_escena{_ext_from_url(urls[0])}"
    client.download(urls[0], scene)
    info: dict = {}
    frame = compose_take(project, job, scene, folder / f"{shot['id']}_t{n}.png", log, info=info)
    url = client.upload_file(frame)
    from .brief import take_key

    rect = info.get("product_rect")
    state.set_take(shot["id"], n, keyframe_url=url, keyframe_file=str(frame.relative_to(project.dir)),
                   keyframe_direction=take_key(project),
                   keyframe_scene=str(scene.relative_to(project.dir)),
                   keyframe_rect=list(rect) if rect else None)
    end_keyframe(project, client, state, shot, n, frame, rect, log)
    return url


def end_keyframe(project: Project, client: HiggsfieldClient, state, shot: dict, n: int, first: Path,
                 rect, log: Log = print) -> str | None:
    """Ancla doble: el último cuadro = el primero con la cámara más cerca (recorte, sin costo). Ver vidios/anchors.py."""
    from .anchors import anchors_on, end_move, make_end_frame

    clear = {"end_keyframe_url": None, "end_keyframe_file": None, "end_keyframe_window": None}
    move = end_move(project, shot) if anchors_on(project) and rect else None
    if not move:
        state.set_take(shot["id"], n, **clear)
        return None
    out, win = make_end_frame(first, tuple(rect), move, first.with_name(f"{first.stem}_fin.png"))
    url = client.upload_file(out)
    state.set_take(shot["id"], n, end_keyframe_url=url, end_keyframe_file=str(out.relative_to(project.dir)),
                   end_keyframe_window=list(win))
    log(f"  🖼  último cuadro fiel {shot['id']} (take {n}): tu producto real, cámara {move['zoom']:.2f}× más cerca")
    return url


def recompose(project: Project, only: list[str] | None = None, log: Log = print) -> int:
    """Free: re-composite the real product into already generated scenes (after changing the photo, product_box,
    shadows or light). No API calls."""
    state = images_state(project)
    count = 0
    for job in image_jobs(project, only, all_design_names(project)):
        if job_mode(project, job) != "composite":
            continue
        for t in state.shot(job["id"])["takes"]:
            if t.get("scene_file") and (project.dir / t["scene_file"]).exists():
                out = project.dir / t["file"] if t.get("file") else project.output_dir / "images" / f"{job['id']}_t{t['take']}.png"
                compose_take(project, job, project.dir / t["scene_file"], out, log)
                state.set_take(job["id"], t["take"], file=str(out.relative_to(project.dir)), composite=True)
                count += 1
    log(f"  ✓ {count} imagen(es) recompuesta(s) sin costo")
    return count


def edit_image(project: Project, client: HiggsfieldClient, job_id: str, instruction: str, log: Log = print,
               qc_client: Any = None, budget: float | None = None) -> dict:
    """Edit an image with words, keeping the product intact. Creates a new take and selects it.

    Faithful images: only the EMPTY scene is regenerated with the instruction, then the real product is composited
    again (the product cannot change). Generated images: true AI edit of the current image with the product photos
    as references.
    """
    from .pipeline import _upload_cached

    from .studio import saved_jobs

    jobs = {j["id"]: j for j in image_jobs(project, None, all_design_names(project), extra=saved_jobs(project))}
    from .design import background_id, design_of_background

    alias = design_of_background(project, job_id)
    if alias:                                   # 'fondo-<plantilla>' always means its current scene
        job_id = background_id(project, alias)
    jid = next((i for i in jobs if job_id in (i, i.split("-")[0])), None)
    if not jid:
        raise HiggsfieldError(f"No existe la imagen '{job_id}'. Opciones: {', '.join(jobs)}")
    job = dict(jobs[jid])
    state = images_state(project)
    current = selected_take(project, jid)
    mode = job_mode(project, job)
    fiel = mode == "composite"
    poll = project.settings.get("polling") or {}
    limit = float(budget if budget is not None else (project.settings.get("images") or {}).get("max_usd", 1e9))
    n = max((t["take"] for t in state.shot(jid)["takes"]), default=0) + 1
    aspect = job.get("aspect_ratio") or project.fmt.get("aspect_ratio", "4:5")

    if uses_scene_model(mode):
        if fiel and (project.settings.get("fidelity") or {}).get("match_camera", True):
            from .cutout import photo_view

            job["view"] = photo_view(project, None, log)
        model_key, model_cfg = prompts.scene_model(project)
        prev_edits = (current or {}).get("edits") or []
        job["edit"] = "; ".join([*prev_edits, instruction])
        prompt = prompts.build_scene_prompt(project, job, job.get("layout", ""), "", model_cfg)
        payload = prompts.build_image_payload(project, model_cfg, prompt, [], aspect)
        edits = [*prev_edits, instruction]
    else:
        if not current:
            raise HiggsfieldError(f"Primero genera la imagen {jid} (python -m vidios imagenes … --solo {jid})")
        model_key, model_cfg = prompts.image_model(project)
        ref_urls, _ = upload_references(project, client, state, log)
        cur_url = _upload_cached(client, state, project.dir / current["file"])
        noun = prompts.noun_of(project)
        prompt = (f"Edit the FIRST image: {instruction}. Keep everything else in the first image unchanged. The {noun} "
                  f"must stay exactly identical to the reference photos (the other images): same shape, proportions, "
                  "colors, materials, labels, logos and printed text. "
                  + ("Photorealistic, no added text or watermarks." if looks.is_real(project) else
                     f"{looks.adjective(project)}, in the same visual style as the first image, no added text or "
                     "watermarks."))
        payload = prompts.build_image_payload(project, model_cfg, prompt, [cur_url, *ref_urls], aspect)
        edits = [*((current or {}).get("edits") or []), instruction]

    unit = float(model_cfg.get("price_per_image_usd", 0))
    _check_budget(state, unit, limit)
    prompts.validate_payload(model_key, model_cfg, payload)
    sub = client.submit(model_cfg["path"], payload, _idem_key(project, TIER, jid, n, payload, instruction))
    state.charge(jid, n, unit, "edit")
    state.set_take(jid, n, request_id=sub.request_id, status="queued", prompt=prompt, model=model_key, edits=edits,
                   no_product=mode == "scene")
    log(f"  ✎ editando {jid} (take {n}): {instruction}")
    data = client.wait(sub.request_id, timeout=poll.get("timeout_seconds", 2400), poll_every=poll.get("every_seconds", 6))
    urls = extract_output_urls(data)
    if not urls:
        raise HiggsfieldError("La edición terminó sin imagen")
    if fiel:
        scene = project.output_dir / "images" / f"{jid}_t{n}_escena{_ext_from_url(urls[0])}"
        client.download(urls[0], scene)
        final = compose_take(project, job, scene, project.output_dir / "images" / f"{jid}_t{n}.png", log)
        state.set_take(jid, n, status="completed", url=urls[0], scene_file=str(scene.relative_to(project.dir)),
                       file=str(final.relative_to(project.dir)), composite=True,
                       editable=str((final.parent / "editable" / final.stem).relative_to(project.dir)))
    else:
        final = project.output_dir / "images" / f"{jid}_t{n}{_ext_from_url(urls[0])}"
        client.download(urls[0], final)
        state.set_take(jid, n, status="completed", url=urls[0], file=str(final.relative_to(project.dir)))
    ss = state.shot(jid)
    ss["selected"], ss["manual"] = n, True
    state.save()
    if _qc_on(project, qc_client):
        _, ref_paths = upload_references(project, client, state, lambda s: None)
        _review(project, state, job, n, project.vehicle.get("description") or
                (state.data.get("description") or {}).get("text", ""), ref_paths, qc_client, log)
    log(f"  ✓ {jid} editada → {final.relative_to(project.dir)} (el take anterior sigue disponible con 'elegir')")
    return state.take(jid, n)


def selected_image(project: Project, job_id: str) -> Path | None:
    ss = images_state(project).tier_data()["shots"].get(job_id)
    if not ss:
        return None
    done = [t for t in ss["takes"] if t.get("file") and (project.dir / t["file"]).exists()]
    t = next((x for x in done if x["take"] == ss.get("selected", 1)), None) or (done[0] if done else None)
    return project.dir / t["file"] if t else None


def selected_images(project: Project) -> list[Path]:
    """Selected take of every image-set shot, in order (design backgrounds excluded)."""
    out = []
    for job in image_jobs(project, designs=[]):
        p = selected_image(project, job["id"])
        if p:
            out.append(p)
    return out
