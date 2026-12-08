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

from . import prompts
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


def design_names(project: Project, override: list[str] | None = None) -> list[str]:
    if override is not None:
        return override
    return list(project.data.get("designs") or (project.settings.get("designs") or {}).get("templates") or [])


def background_shot(project: Project, template_name: str, template: dict) -> dict:
    """Image job for a design background: the hero scene, recomposed to leave the template's empty space."""
    base = next((s for s in imageset(project).get("shots", []) if s.get("id") == "01-hero"), None) or {}
    bg = template.get("background") or {}
    return {
        "id": f"fondo-{template_name}",
        "name": f"Fondo para {template.get('label', template_name)}",
        "aspect_ratio": bg.get("aspect_ratio", "4:5"),
        "framing": "advertising key visual composition, the product smaller in frame to leave generous empty space",
        "scene": bg.get("scene") or base.get("scene") or "the {noun} as the hero of the image",
        "layout": bg.get("layout", ""),
        "role": "background",
    }


def image_jobs(project: Project, only: list[str] | None = None, designs: list[str] | None = None,
               include_set: bool = True) -> list[dict]:
    jobs: list[dict] = []
    if include_set:
        overrides = project.data.get("images_shots") or {}
        for shot in imageset(project).get("shots", []):
            merged = {**shot, **(overrides.get(shot["id"]) or {})}
            if not merged.get("skip"):
                jobs.append(merged)
    for name in design_names(project, designs):
        jobs.append(background_shot(project, name, load_named("designs", name, project.dir)))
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
    t = state.take(job["id"], n) or {}
    try:
        text = f"{prompts.pick(project, job.get('framing'))}. {prompts.pick(project, job.get('scene'))}"
        if job.get("layout"):
            text += f". Layout: {prompts.fill(job['layout'], project)}"
        result = review_take([project.dir / t["file"]], ref_paths, description, text,
                             qc.get("model", "claude-sonnet-5-5"), float(qc.get("min_score", 7)),
                             client=qc_client, noun=prompts.noun_of(project), media="image")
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
    sleep: Callable[[float], None] = time.sleep,
    qc_client: Any = None,
    budget: float | None = None,
    max_retries: int | None = None,
) -> State:
    state = images_state(project)
    model_key, model_cfg = prompts.image_model(project)
    jobs = image_jobs(project, only, designs, include_set)
    if not jobs:
        raise HiggsfieldError("No hay imágenes que generar (revisa el set de imágenes, --solo o los diseños)")
    poll = project.settings.get("polling") or {}
    qc_cfg = project.settings.get("qc") or {}
    qc_on = _qc_on(project, qc_client)
    retries_allowed = (int(qc_cfg.get("max_retries", 0)) if max_retries is None else max_retries) if qc_on else 0
    limit = float(budget if budget is not None else (project.settings.get("images") or {}).get("max_usd", 1e9))
    unit = float(model_cfg.get("price_per_image_usd", 0))

    log(f"▶ {project.name} [imágenes] {len(jobs)} imagen(es) con {model_key} · ~${unit * len(jobs):.2f} · "
        f"tope ${limit:.2f} (gastado ${state.spent:.2f})")
    if not model_cfg.get("verified"):
        log(f"  ⓘ el path '{model_cfg.get('path')}' de {model_key} aún no está verificado en tu consola")
    ref_urls, ref_paths = upload_references(project, client, state, log)
    description = get_description(project, state, log, ref_paths=ref_paths)
    nonce = str(time.time()) if redo else ""
    by_id = {j["id"]: j for j in jobs}
    if redo:
        for j in jobs:
            state.tier_data()["shots"][j["id"]] = {"selected": 1, "takes": []}
        state.save()

    def submit(job: dict, n: int, fix_hint: str = "") -> tuple[str, int, str] | None:
        _check_budget(state, unit, limit)
        prompt = prompts.build_image_prompt(project, job, description, len(ref_urls), job.get("layout", ""),
                                            fix_hint, model_cfg)
        aspect = job.get("aspect_ratio") or project.fmt.get("aspect_ratio", "4:5")
        payload = prompts.build_image_payload(project, model_cfg, prompt, ref_urls, aspect)
        try:
            sub = client.submit(model_cfg["path"], payload, _idem_key(project, TIER, job["id"], n, payload, nonce))
        except HiggsfieldError as exc:
            msg = str(exc)
            if "404" in msg and not model_cfg.get("verified"):
                msg += (f" → El path '{model_cfg['path']}' de {model_key} no existe en tu cuenta. Cópialo desde "
                        "console.higgsfield.ai (API Playground del modelo) en settings.image_models y pon verified: true.")
            state.set_take(job["id"], n, status="error", error=msg, prompt=prompt)
            log(f"  ✗ no se pudo enviar {job['id']}: {msg}")
            return None
        state.charge(job["id"], n, unit, "image")
        state.set_take(job["id"], n, request_id=sub.request_id, status="queued", prompt=prompt, model=model_key,
                       aspect_ratio=payload.get((model_cfg.get("fields") or {}).get("aspect_ratio", ""), aspect),
                       file=None, url=None, error=None, qc=None, fix_hint=fix_hint)
        log(f"  → enviada {job['id']} take {n}{' (corrigiendo)' if fix_hint else ''}")
        return job["id"], n, sub.request_id

    pending: list[tuple[str, int, str]] = []
    try:
        for job in jobs:
            t = state.take(job["id"], 1) or {}
            if not redo and t.get("file") and (project.dir / t["file"]).exists():
                if qc_on and not t.get("qc"):
                    _review(project, state, job, 1, description, ref_paths, qc_client, log)
                continue
            if not redo and t.get("request_id") and t.get("status") not in ("completed", *BAD):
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
                    dest = project.output_dir / "images" / f"{jid}_t{n}{_ext_from_url(urls[0])}"
                    try:
                        client.download(urls[0], dest)
                    except HiggsfieldError as exc:
                        state.set_take(jid, n, url=urls[0], error=f"descarga: {exc}")
                        continue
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
                sleep(every)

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
