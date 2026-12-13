"""Tools on a video that already exists, on top of Higgsfield (settings.yaml → video_tools), plus the automatic review
of the studio videos.

Job kinds of the motor service (options in video_studio_models.py, registered in service_kinds.py):

- video_corregir          Seedance 2.5 video-edit: the same video with what the business asked changed
                          ("que la etiqueta no se deforme"). Shots, timing, people and voice stay.
- video_alargar           Seedance 2.5 video-extend: the same scene continues 4–30 s more. If Higgsfield returns only
                          the new part, it is joined after the original (one video, no cut).
- video_cambiar_producto  Genjutsu object swap: this product replaces the one in a video (camera, light and motion
                          stay). A video that worked is reused for the whole catalog.
- video_mover             Genjutsu motion transfer: the motion and camera of a video, with this product.

The source is a studio video of this product (`video`), an uploaded reference video (`referencia`) or this product's
commercial (`comercial` = its quality). The result is a new studio video ("v-…-1"), so it can be corrected,
extended, varied or translated again.

Review (`review_videos`): every studio video is checked for free (readable, not black, not frozen, has sound when it
should) and, with ANTHROPIC_API_KEY, against the product photos. A video that fails is corrected once when the job's
budget allows it (config/video_studio.yaml → revision): a technical failure is made again (one more take, cheaper than
editing and the only fix for an unreadable file); a content problem uses video-edit, which keeps what came out well.
All corrections are sent at once. Otherwise the video is delivered with its problems listed for «Corregir».
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import uuid
from pathlib import Path

from . import prompts
from .service_work import ServiceError, describe_file

TOOL_OF = {"video_corregir": "corregir", "video_alargar": "alargar", "video_cambiar_producto": "cambiar_producto",
           "video_mover": "mover"}
TOOL_KINDS = tuple(TOOL_OF)
GENJUTSU = ("cambiar_producto", "mover")
_PRICE = re.compile(r"[$€£]\s?\d[\d.,]*|\d[\d.,]*\s?(%|mxn|usd|pesos|dólares|dolares)|\b(mxn|usd|eur)\b", re.I)
NO_NEW_TEXT = "Do not add any new on-screen text, prices, logos or watermarks."


# ============================================================================ settings and media
def tools_settings(project) -> dict:
    return project.settings.get("video_tools") or {}


def tool(project, name: str) -> dict:
    t = tools_settings(project).get(name)
    if not isinstance(t, dict) or not t.get("path"):
        raise ServiceError("motor_error", "Esa herramienta de video no está configurada en el motor")
    return t


def price(model: dict, resolution: str) -> float:
    pps = model.get("price_per_second_usd", 0)
    if isinstance(pps, dict):
        return float(pps.get(resolution) or max(pps.values()))
    return float(pps)


def probe(path: Path) -> dict:
    """{seconds, width, height, audio} of a local video. Raises ServiceError if it is not a readable video."""
    from .media import FF_TIMEOUT, _ffbin

    try:
        out = subprocess.run(
            [_ffbin("ffprobe"), "-v", "error", "-protocol_whitelist", "file", "-show_entries",
             "format=duration:stream=codec_type,width,height", "-of", "json", str(path)],
            capture_output=True, text=True, timeout=FF_TIMEOUT, stdin=subprocess.DEVNULL)
        data = json.loads(out.stdout or "{}")
    except (subprocess.TimeoutExpired, ValueError) as exc:
        raise ServiceError("invalid", "Ese video no se puede leer") from exc
    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    try:
        seconds = float((data.get("format") or {}).get("duration") or 0)
    except (TypeError, ValueError):
        seconds = 0.0
    if not video or seconds <= 0:
        raise ServiceError("invalid", "Ese video no se puede leer")
    return {"seconds": seconds, "width": int(video.get("width") or 0), "height": int(video.get("height") or 0),
            "audio": any(s.get("codec_type") == "audio" for s in streams)}


def clean_instruction(text: str) -> str:
    """What the business asked, without prices or amounts (a video never shows invented figures)."""
    return " ".join(_PRICE.sub("", text or "").split())[:500]


# ============================================================================ the source video
def source_of(project, ws, opts) -> tuple[Path, dict | None]:
    """(file, meta of its studio run or None) of the video the job works on. Only this product's videos."""
    from . import video_studio as vst

    if opts.video:
        return vst.find_video(project, opts.video)
    if opts.referencia:
        return vst.reference_path(project, opts.referencia), None
    from .service_kinds import _comercial_projects

    p = _comercial_projects(ws, project, opts.comercial)[0]
    final = p.output_dir / p.tier / "final.mp4"
    if not final.is_file():
        raise ServiceError("not_found", "Ese comercial todavía no está hecho en esa calidad")
    return final, None


def check_source(project, name: str, info: dict) -> str | None:
    st = tools_settings(project)
    low = float(st.get("fuente_min_segundos", 4))
    if info["seconds"] < low - 0.05:
        return f"El video dura {info['seconds']:.1f} s y esta herramienta necesita al menos {low:g} s"
    if name in GENJUTSU and info["width"] * info["height"] < int(st.get("genjutsu_min_pixeles", 409600)):
        return (f"El video mide {info['width']}x{info['height']} y esta herramienta necesita más resolución "
                "(al menos 640x640 o 720x568)")
    return None


def billable_seconds(project, name: str, opts, info: dict) -> int:
    if name == "alargar":
        return int(opts.duracion)
    return min(math.ceil(info["seconds"]), int(tools_settings(project).get("fuente_max_segundos", 30)))


def resolution_of(opts, meta: dict | None) -> str:
    from . import video_studio as vst

    return opts.resolucion or ((meta or {}).get("spec") or {}).get("resolucion") or \
        vst.studio_settings().get("resolucion_defecto", "720p")


def _problem(project, kind: str, name: str, model: dict, opts, meta, info: dict) -> str | None:
    if not project.references:
        return "Sube al menos una foto del producto"
    if kind == "video_corregir" and len(clean_instruction(opts.instruccion)) < 3:
        return "Escribe qué hay que corregir (sin precios ni cantidades)"
    res = resolution_of(opts, meta)
    if res not in (model.get("resolutions") or []):
        return f"resolucion: usa {', '.join(model.get('resolutions') or [])}"
    return check_source(project, name, info)


# ============================================================================ estimate
def estimate(project, ws, kind: str, opts, est) -> None:
    name = TOOL_OF[kind]
    model = tool(project, name)
    path, meta = source_of(project, ws, opts)
    info = probe(path)
    problem = _problem(project, kind, name, model, opts, meta, info)
    if problem:
        est.blocked = {"code": "invalid", "message": problem}
        return
    res = resolution_of(opts, meta)
    secs = billable_seconds(project, name, opts, info)
    est.add(f"{model.get('label', name)} ({secs} s, {res})", round(price(model, res) * secs, 4))


# ============================================================================ prompts and payloads
def build_prompt(project, name: str, opts, n_refs: int) -> str:
    from . import video_scripts as vs

    noun = prompts.noun_of(project)
    tags = ", ".join(prompts.reference_tags(project, n_refs))
    desc = vs.product_facts(project)["description"][:200]
    ask = clean_instruction(getattr(opts, "instruccion", ""))
    product = (f"The {noun} must look exactly like {tags} ({desc}): same shape, colors, label and proportions."
               if n_refs else "")
    if name == "corregir":
        parts = [f"Edit this video: {ask}.",
                 "Keep everything else exactly as it is: same shots, timing, camera, people, voice and sound.", product]
    elif name == "alargar":
        what = ask or "the same scene continues naturally with a slow, smooth camera move"
        parts = [f"Continue this video seamlessly for {int(opts.duracion)} more seconds: {what}.",
                 "Same setting, light, people, product and sound, no cuts.", product]
    elif name == "cambiar_producto":
        parts = [f"Replace the main product in the video with the {noun} shown in {tags} ({desc}).",
                 "Keep its exact shape, colors, label and proportions. Keep the camera, lighting, motion and timing "
                 "of the video.", f"{ask}." if ask else ""]
    else:
        parts = [f"Apply the motion, camera work and timing of the source video to the {noun} shown in {tags} "
                 f"({desc}).", "Keep the product identical to the photos.", f"{ask}." if ask else ""]
    parts.append(NO_NEW_TEXT)
    return " ".join(p for p in parts if p)


def build_payload(name: str, model: dict, prompt: str, source_url: str, ref_urls: list[str], opts, res: str) -> dict:
    payload = {"prompt": prompt, model.get("source_field", "video_url"): source_url}
    refs = ref_urls[: int(model.get("max_refs") or len(ref_urls))]
    if refs:
        payload[model.get("refs_field", "image_urls")] = refs
    if model.get("duration_field"):
        payload[model["duration_field"]] = int(opts.duracion)
    payload["resolution"] = res
    payload.update(model.get("defaults") or {})
    try:
        prompts.validate_payload(name, model, payload)
    except Exception as exc:  # noqa: BLE001 - a config mistake must never reach Higgsfield
        raise ServiceError("motor_error", "El pedido no es válido para el modelo; revisa la configuración") from exc
    return payload


# ============================================================================ run
def run(kind: str, ctx) -> list[dict]:
    from . import video_studio as vst
    from .pipeline import _upload_cached, upload_references
    from .service_jobs import write_json_atomic
    from .service_kinds import with_brief

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    name, opts = TOOL_OF[kind], ctx.opts
    model = tool(project, name)
    src, meta = source_of(project, ctx.ws, opts)
    info = probe(src)
    problem = _problem(project, kind, name, model, opts, meta, info)
    if problem:
        raise ServiceError("invalid", problem)
    sid = vst.run_id(ctx.job)
    run_dir = vst.studio_dir(project) / "videos" / sid
    res = resolution_of(opts, meta)
    state = vst.studio_state(project)
    client = ctx.client()
    ref_urls, _ = upload_references(project, client, state, ctx.log)
    source_url = _upload_cached(client, state, src)
    n_refs = min(len(ref_urls), int(model.get("max_refs") or len(ref_urls)))
    payload = build_payload(name, model, build_prompt(project, name, opts, n_refs), source_url, ref_urls, opts, res)
    cost = round(price(model, res) * billable_seconds(project, name, opts, info), 4)
    vst._submit_all(ctx, state, sid, run_dir, 1, name, model, payload, cost, kind, client)
    if not vst._collect(ctx, project, state, sid, run_dir, 1, client):
        raise ServiceError("motor_error", "El video no quedó listo; intenta de nuevo")
    out = run_dir / "1.mp4"
    if name == "alargar":
        _join_if_only_extension(src, out, info, int(opts.duracion), ctx.log)
    base_spec = dict((meta or {}).get("spec") or {})
    spec = {**base_spec, "resolucion": res, "herramienta": name, "instruccion": clean_instruction(opts.instruccion),
            "fuente": opts.video or opts.referencia or f"comercial-{opts.comercial}"}
    if name == "alargar" and base_spec.get("duracion"):
        spec["duracion"] = int(base_spec["duracion"]) + int(opts.duracion)
    write_json_atomic(run_dir / "meta.json", {"spec": spec, "kind": kind, "files": [f"{sid}-1"]})
    ctx.log("✓ Video listo")
    copy = {"video_id": f"{sid}-1", "herramienta": name, "fuente": spec["fuente"]}
    if base_spec.get("guion"):
        copy.update(guion=base_spec["guion"], idioma=base_spec.get("idioma"))
    return [describe_file(project.dir, out, "video", fmt=f"{sid}-1", copy=copy)]


def _join_if_only_extension(src: Path, out: Path, src_info: dict, seconds: int, log) -> None:
    """video-extend may return the whole video or only the new part: in the second case, join them (no cut)."""
    got = probe(out)
    if got["seconds"] >= src_info["seconds"] + seconds * 0.5:
        return                                           # Higgsfield already returned original + extension
    joined = out.with_name(f".{out.stem}.{uuid.uuid4().hex}.mp4")
    try:
        concat(src, out, joined, with_audio=src_info["audio"] and got["audio"])
        os.replace(joined, out)
        log("  ✓ la extensión se unió después del video original")
    finally:
        joined.unlink(missing_ok=True)


def concat(first: Path, second: Path, dest: Path, with_audio: bool) -> None:
    from .media import FF_TIMEOUT, _ffbin

    info = probe(first)
    w, h = info["width"] - info["width"] % 2, info["height"] - info["height"] % 2
    scale = (f"[0:v]scale={w}:{h},setsar=1,fps=30[a];[1:v]scale={w}:{h}:force_original_aspect_ratio=increase,"
             f"crop={w}:{h},setsar=1,fps=30[b];")
    if with_audio:
        graph, maps = scale + "[a][0:a][b][1:a]concat=n=2:v=1:a=1[v][au]", ["-map", "[v]", "-map", "[au]"]
    else:
        graph, maps = scale + "[a][b]concat=n=2:v=1:a=0[v]", ["-map", "[v]"]
    try:
        subprocess.run([_ffbin("ffmpeg"), "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file",
                        "-i", str(first), "-i", str(second), "-filter_complex", graph, *maps, "-c:v", "libx264",
                        "-pix_fmt", "yuv420p", "-c:a", "aac", str(dest)],
                       check=True, timeout=FF_TIMEOUT * 4, capture_output=True, stdin=subprocess.DEVNULL)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        raise ServiceError("motor_error", "No se pudo unir la extensión con el video original") from exc


# ============================================================================ review of studio videos
def technical_problems(path: Path, expect_sound: bool, cfg_rev: dict) -> list[str]:
    """Free checks with ffmpeg, in Spanish for the business (empty = looks fine)."""
    import shutil

    from .media import FF_TIMEOUT, _ffbin

    if not (shutil.which("ffprobe") and shutil.which("ffmpeg")):
        return []                                         # without ffmpeg the free review cannot run: skip it
    try:
        info = probe(path)
    except ServiceError:
        return ["el archivo de video no se puede reproducir"]
    problems = []
    if expect_sound and not info["audio"]:
        problems.append("no tiene sonido y debía llevar voz")
    try:
        out = subprocess.run(
            [_ffbin("ffmpeg"), "-nostdin", "-v", "info", "-protocol_whitelist", "file", "-i", str(path), "-an",
             "-vf", "blackdetect=d=0.3:pix_th=0.10,freezedetect=n=-60dB:d=1", "-f", "null", "-"],
            capture_output=True, text=True, timeout=FF_TIMEOUT * 2, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return problems
    black = sum(float(x) for x in re.findall(r"black_duration:([\d.]+)", out.stderr))
    frozen = sum(float(x) for x in re.findall(r"freeze_duration: ([\d.]+)", out.stderr))
    if black / info["seconds"] > float(cfg_rev.get("max_negro", 0.4)):
        problems.append("tiene partes en negro")
    if frozen / info["seconds"] > float(cfg_rev.get("max_congelado", 0.6)):
        problems.append("la imagen se queda congelada")
    return problems


def _claude_problems(project, path: Path, spec: dict, cfg_rev: dict, log) -> tuple[list[str], str]:
    """With ANTHROPIC_API_KEY: frames vs product photos. ([], '') when it passes, is off or cannot run."""
    if not cfg_rev.get("revisar_con_ia", True) or not os.getenv("ANTHROPIC_API_KEY") or not project.references:
        return [], ""
    from . import video_scripts as vs
    from .media import extract_frames
    from .qc import review_take
    from .video_studio import director_model

    try:
        frames = extract_frames(path, path.parent / "revision", count=int(cfg_rev.get("cuadros", 4)))
        visuals = "; ".join(sc.get("visual") or "" for sc in (spec.get("guion") or {}).get("escenas") or [])
        qc_cfg = project.settings.get("qc") or {}
        review = review_take(frames, list(project.references), vs.product_facts(project)["description"],
                             visuals or "product video ad", director_model(project),
                             min_score=float(qc_cfg.get("min_score", 7)), noun=prompts.noun_of(project))
    except Exception as exc:  # noqa: BLE001 - the review never stops a delivery
        log(f"  ⚠ no se pudo revisar con IA ({type(exc).__name__}); se entrega sin esa revisión")
        return [], ""
    if review.get("passed"):
        return [], ""
    return (review.get("problems") or ["no se parece lo suficiente al producto"]), review.get("fix_hint") or ""


def _edit_cost(project, spec: dict) -> float:
    model = tools_settings(project).get("corregir")
    if not isinstance(model, dict) or spec.get("resolucion") not in (model.get("resolutions") or []):
        return 0.0
    return round(price(model, spec["resolucion"]) * int(spec["duracion"]), 4)


def fix_cost(project, spec: dict) -> float:
    """The most one automatic correction of a studio video of this spec may cost (0 = off).

    A technical failure (black, frozen, no sound, unreadable) is fixed by making the same video again, which costs one
    take and is cheaper than video-edit; a content problem Claude finds (product deformed) uses video-edit, which keeps
    what came out well. The worst case is the dearer of the two.
    """
    from .video_studio import studio_settings, take_cost

    rev = studio_settings().get("revision") or {}
    if not rev.get("activa", True) or not rev.get("auto_corregir", True):
        return 0.0
    return max(take_cost(project, spec), _edit_cost(project, spec))


def review_videos(ctx, project, state, sid: str, run_dir: Path, done: list[int], spec: dict, client,
                  retake: tuple[dict, dict] | None = None) -> dict:
    """{n: {"ok": bool, "problemas": [...], "corregido": bool}} for the videos just made (see module doc).

    `retake` = (model, payload) the videos were made with. All corrections are sent first and collected after, so a
    job with several videos waits for Higgsfield once, not once per video.
    """
    from .video_studio import studio_settings

    cfg_rev = studio_settings().get("revision") or {}
    if not cfg_rev.get("activa", True):
        return {}
    expect_sound = spec.get("voz") != "sin_voz"
    found: dict[int, tuple[list[str], str, str]] = {}
    for n in done:
        path = run_dir / f"{n}.mp4"
        problems, hint, how = technical_problems(path, expect_sound, cfg_rev), "", "repetir"
        if not problems:
            problems, hint = _claude_problems(project, path, spec, cfg_rev, ctx.log)
            how = "editar"
        if problems:
            ctx.log(f"  ⚠ video {n}: {'; '.join(problems)}")
            found[n] = (problems, hint, how)
    fid = f"{sid}-revision"
    if found and cfg_rev.get("auto_corregir", True):
        for n, (problems, hint, how) in found.items():
            _submit_fix(ctx, project, state, fid, run_dir, n, spec, problems, hint, how, retake, client)
    out = {}
    for n in done:
        if n not in found:
            continue
        problems = found[n][0]
        fixed = _collect_fix(ctx, state, fid, run_dir, n, client)
        if fixed:
            problems = technical_problems(run_dir / f"{n}.mp4", expect_sound, cfg_rev)
        out[n] = {"ok": not problems, "problemas": problems, "corregido": fixed}
    return out


def _fix_payload(project, model: dict, spec: dict, source_url: str, refs: list[str], ask: str) -> dict:
    n_refs = min(len(refs), int(model.get("max_refs") or len(refs)))
    tags = ", ".join(prompts.reference_tags(project, n_refs))
    product = f" The product must look exactly like {tags}." if n_refs else ""
    payload = {"prompt": (f"Edit this video: {ask}. Keep the shots, timing, people, voice and sound.{product} "
                          f"{NO_NEW_TEXT}"),
               model.get("source_field", "video_url"): source_url, "resolution": spec["resolucion"]}
    if n_refs:
        payload[model.get("refs_field", "image_urls")] = refs[:n_refs]
    payload.update(model.get("defaults") or {})
    prompts.validate_payload("corregir", model, payload)
    return payload


def _fix_request(project, state, run_dir, n, spec, problems, hint, how, retake, client):
    """(path, payload, cost, label) of the correction, or None when there is no way to make it."""
    from .pipeline import _upload_cached, upload_references
    from .video_studio import take_cost

    edit = tool(project, "corregir")
    if how == "editar" and _edit_cost(project, spec):
        refs, _ = upload_references(project, client, state, lambda *_: None)
        ask = clean_instruction(hint) or ("fix these problems: " + "; ".join(problems))
        payload = _fix_payload(project, edit, spec, _upload_cached(client, state, run_dir / f"{n}.mp4"), refs, ask)
        return edit["path"], payload, _edit_cost(project, spec), "Seedance video-edit"
    if retake:                                    # technical failure: the same request again is cheaper and cleaner
        model, payload = retake
        return model["path"], payload, take_cost(project, spec), "otra toma"
    return None


def _submit_fix(ctx, project, state, fid, run_dir, n, spec, problems, hint, how, retake, client) -> None:
    """Send one correction, resumable and charged once."""
    t = state.take(fid, n) or {}
    if t.get("request_id"):
        if not t.get("charged"):
            state.charge(fid, n, float(t.get("cost") or 0), "corrección automática")
            state.set_take(fid, n, charged=True)
        return
    if t.get("status") in ("skipped", "failed", "completed"):
        return
    req = _fix_request(project, state, run_dir, n, spec, problems, hint, how, retake, client)
    if not req:
        return
    path, payload, cost, label = req
    if cost > ctx.budget_left() + 1e-9:
        ctx.log(f"  ⓘ no alcanza el tope de gasto para corregir el video {n} solo: se puede pedir «Corregir» después")
        state.set_take(fid, n, status="skipped")
        return
    idem = hashlib.sha256(json.dumps([fid, n, payload], sort_keys=True).encode()).hexdigest()[:40]
    ctx.log(f"▶ Corrigiendo el video {n} ({label}) …")
    sub = client.submit(path, payload, idempotency_key=idem)
    state.set_take(fid, n, request_id=sub.request_id, status="submitted", cost=cost, charged=False)
    state.charge(fid, n, cost, "corrección automática")
    state.set_take(fid, n, charged=True)


def _collect_fix(ctx, state, fid, run_dir, n, client) -> bool:
    """Wait for a correction that was sent; the original is kept as <n>-original.mp4."""
    from .higgsfield import GenerationFailed, HiggsfieldError, extract_output_urls
    from .video_studio import _download

    t = state.take(fid, n) or {}
    if t.get("status") == "completed":
        return True
    if not t.get("request_id") or t.get("status") != "submitted":
        return False
    try:
        urls = extract_output_urls(client.wait(t["request_id"], on_status=lambda _: ctx.check_cancel()))
    except (GenerationFailed, HiggsfieldError, OSError) as exc:
        ctx.log(f"  ⚠ la corrección del video {n} no salió ({type(exc).__name__}); se entrega el original")
        state.set_take(fid, n, status="failed")
        return False
    if not urls:
        state.set_take(fid, n, status="failed")
        return False
    original = run_dir / f"{n}-original.mp4"
    if not original.is_file():
        os.replace(run_dir / f"{n}.mp4", original)
    _download(client, urls[0], run_dir / f"{n}.mp4")
    state.set_take(fid, n, status="completed")
    ctx.log(f"  ✓ video {n} corregido")
    return True
