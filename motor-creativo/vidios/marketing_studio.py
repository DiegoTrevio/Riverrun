"""Product shots, Marketplace design and Graphic ads (settings.yaml → marketing_studio), job kinds "fotos_estudio" and
"marketplace" (Contenido) and "anuncios_graficos" (Publicidad).

On Higgsfield the three are Marketing Studio Image with a preset (`preset_id`) and `enhance_prompt: true`, fed with the
product's main photo. Each style of a studio looks its preset up by name in GET /marketing-studio/image/presets
(cached for `presets_cache_hours`); without a match it uses the studio's own preset (the one of its playground). If
Higgsfield refuses the preset, the same image is asked again without it (a refused request is not charged).

Text: photos and listings come WITHOUT letters. Graphic ads may only show the product's own title, subtitle and button
written exactly (never prices, numbers or discounts); the business reviews every image before using it.

Files: output/marketing/<kind>/state.json (ledger), output/marketing/<kind>/<run>/<n>.png.
"""

from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path

from . import looks, prompts
from . import video_scripts as vs
from .service_work import ServiceError, describe_file

KINDS = ("fotos_estudio", "marketplace", "anuncios_graficos")
VARIATIONS = (
    "", "Use a different camera angle and composition than a straight-on shot.",
    "Use a closer, more intimate framing with a different arrangement of props.",
    "Use a wider framing with a different background treatment.",
)


def settings(project) -> dict:
    st = project.settings.get("marketing_studio") or {}
    if not st.get("path") or not st.get("estudios"):
        raise ServiceError("motor_error", "Marketing Studio no está configurado en el motor")
    return st


def studio_of(project, kind: str) -> dict:
    studio = (settings(project).get("estudios") or {}).get(kind)
    if not studio:
        raise ServiceError("motor_error", f"El estudio {kind} no está configurado en el motor")
    return studio


def style_of(project, kind: str, style: str | None) -> dict | None:
    if not style:
        return None
    styles = studio_of(project, kind).get("estilos") or {}
    if style not in styles:
        raise ServiceError("invalid", f"estilo: usa {', '.join(styles)}")
    return styles[style]


def unit_price(project, resolution: str) -> float:
    price = settings(project).get("price_per_image_usd", 0.8)
    if isinstance(price, dict):
        return float(price.get(resolution) or max(float(v) for v in price.values()))
    return float(price)


def resolution_of(project, opts) -> str:
    st = settings(project)
    res = opts.resolucion or st.get("default_resolution") or "2k"
    if res not in (st.get("resolutions") or [res]):
        raise ServiceError("invalid", f"resolucion: usa {', '.join(st['resolutions'])}")
    return res


def _format_problem(project, fmt: str) -> str | None:
    allowed = settings(project).get("aspect_ratios") or []
    return None if fmt in allowed else f"formato: usa {', '.join(allowed)}"


def check(project, kind: str, opts) -> str | None:
    """Problem that blocks the job before spending, or None."""
    st = settings(project)
    if opts.cantidad > int(st.get("max_images", 4)):
        return f"cantidad: máximo {st.get('max_images', 4)}"
    problem = _format_problem(project, opts.formato)
    if problem:
        return problem
    style_of(project, kind, opts.estilo)
    resolution_of(project, opts)
    if kind == "anuncios_graficos" and getattr(opts, "con_texto", False) and not _ad_words(project):
        return ("Escribe el título o el botón del producto (sin precios ni números) antes de pedir anuncios con texto, "
                "o quita «con texto»")
    return None


def estimate(project, kind: str, opts, est) -> None:
    problem = check(project, kind, opts)
    if problem:
        est.blocked = {"code": "invalid", "message": problem}
        return
    res = resolution_of(project, opts)
    name = studio_of(project, kind).get("nombre", kind)
    unit = unit_price(project, res)
    for n in range(1, int(opts.cantidad) + 1):
        est.add(f"{name}: imagen {n} ({res})", unit)


# ============================================================================ presets
def _cache_file(project) -> Path:
    # one cache per motor data dir (cuentas/<c>/productos/<p> → the data dir is three levels up); per project otherwise
    parents = project.dir.parents
    base = parents[3] if len(parents) > 3 and parents[2].name == "cuentas" else project.output_dir
    return base / "cache" / "marketing-presets.json"


def _read_cache(path: Path, hours: float) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict) or time.time() - float(data.get("at", 0)) > hours * 3600:
        return {}
    return data.get("search") or {}


def _matches(item: dict, term: str) -> bool:
    meta = item.get("metadata") or {}
    text = " ".join(str(x) for x in (item.get("name"), meta.get("group_name"), item.get("type"),
                                     *(item.get("format_slugs") or [])) if x).lower()
    return term.lower() in text


def find_preset(project, client, term: str, log) -> str | None:
    """Id of the first preset whose name or group has `term` (cached); None if there is none or the list fails."""
    st = settings(project)
    path = _cache_file(project)
    cache = _read_cache(path, float(st.get("presets_cache_hours", 24)))
    if term in cache:
        return cache[term] or None
    try:
        data = client.get_json(st.get("presets_path", "/marketing-studio/image/presets"), {"search": term, "size": 20})
    except Exception as exc:  # noqa: BLE001 - the list is a nicety: the studio's own preset still works
        log(f"  ⓘ No se pudo leer la lista de estilos de Higgsfield ({str(exc)[:120]}); uso el del estudio")
        return None
    items = [i for i in (data.get("items") or []) if isinstance(i, dict) and i.get("id")]
    found = next((i["id"] for i in items if _matches(i, term)), None)
    from .service_jobs import write_json_atomic

    cache[term] = found or ""
    try:
        write_json_atomic(path, {"at": time.time(), "search": cache})
    except OSError:
        pass
    return found


def resolve_preset(project, client, kind: str, opts, log) -> str | None:
    style = style_of(project, kind, opts.estilo)
    if style and style.get("buscar"):
        found = find_preset(project, client, str(style["buscar"]), log)
        if found:
            return str(found)
    return studio_of(project, kind).get("preset_id") or None


# ============================================================================ prompt and payload
def _ad_words(project) -> list[str]:
    """The product's own title, subtitle and button to write on a graphic ad. A line with a price, a number or a
    discount word is left out: the image never shows figures (Riverrun adds them from the product data)."""
    copy = project.data.get("copy") or {}
    words = [str(copy.get(k) or "").strip() for k in ("title", "subtitle", "cta")]
    return [w for w in words if w and not vs.PRICE_RE.search(w) and not vs.NUMBER_RE.search(w)]


def build_prompt(project, kind: str, opts, n: int) -> str:
    from .brief import _scrub, brief_of, guidelines_note

    studio = studio_of(project, kind)
    facts = vs.product_facts(project)
    product = f"{facts['title']} ({prompts.noun_of(project)})"
    style = style_of(project, kind, opts.estilo)
    rules = guidelines_note(project)
    ask = _scrub(opts.brief or brief_of(project) or "")
    parts = [str(studio.get("pedido", "Campaign image of {product}.")).format(product=product).strip(),
             prompts.truth_rule(project),
             f"Style: {style['nota']}." if style and style.get("nota") else "",
             f"What the business wants: {ask}." if ask else "",
             f"{rules.rstrip('. ')}." if rules else "",
             f"Brand voice: {facts['voice']}." if facts["voice"] != "—" else "",
             VARIATIONS[(n - 1) % len(VARIATIONS)]]
    if kind != "anuncios_graficos" and looks.is_real(project):                       # a graphic ad is a design; these two are photographs
        nota = str((style or {}).get("nota") or "")
        parts += ["It must pass for a photograph taken with a real camera.", prompts.anti_ai(project, still=True),
                  prompts.people_text(project, nota, ask)]
    words = _ad_words(project)
    if kind == "anuncios_graficos" and getattr(opts, "con_texto", False) and words:
        parts.append("The only words allowed in the image are, written exactly: " + " / ".join(f'"{w}"' for w in words)
                     + ". No prices, numbers, discounts, percentages or any other text.")
    else:
        parts.append("No text, no letters, no prices, no numbers and no logos added to the image.")
    return " ".join(p for p in parts if p)[:5000]


def build_payload(project, kind: str, opts, n: int, refs: list[str], preset: str | None) -> dict:
    st = settings(project)
    payload = {"prompt": build_prompt(project, kind, opts, n), "resolution": resolution_of(project, opts),
               "aspect_ratio": opts.formato, "quality": "high"}
    if preset:
        payload.update({"preset_id": preset, "enhance_prompt": True, "image_urls": refs[:1]})
    else:
        payload.update({"enhance_prompt": False, "image_urls": refs[: int(st.get("max_refs_sin_preset", 4))]})
    try:
        prompts.validate_payload("marketing-studio", {"allowed_fields": st.get("allowed_fields")}, payload)
    except Exception as exc:  # noqa: BLE001 - a config mistake must never reach Higgsfield
        raise ServiceError("motor_error", "El pedido a Marketing Studio no es válido; revisa la configuración") from exc
    return payload


# ============================================================================ run
def _dir(project, kind: str) -> Path:
    return project.output_dir / "marketing" / kind


def _state(project, kind: str):
    from .pipeline import State

    return State(_dir(project, kind) / "state.json", kind)


def run_id(job: dict) -> str:
    return "m-" + hashlib.sha256(str(job["job_id"]).encode()).hexdigest()[:8]


def _preset_refused(exc) -> bool:
    return getattr(exc, "status_code", None) in (400, 404, 422)


def _submit(ctx, project, client, refs: list[str], rid: str, n: int, payload: dict, kind: str):
    from .higgsfield import HiggsfieldError

    st = settings(project)
    idem = hashlib.sha256(json.dumps([rid, n, payload], sort_keys=True).encode()).hexdigest()[:40]
    try:
        return client.submit(st["path"], payload, idempotency_key=idem), payload
    except HiggsfieldError as exc:
        if not payload.get("preset_id") or not _preset_refused(exc):
            raise
        ctx.log(f"  ⓘ Higgsfield no aceptó el estilo ({str(exc)[:120]}); pido la imagen {n} sin estilo")
        plain = build_payload(project, kind, ctx.opts, n, refs, None)
        idem = hashlib.sha256(json.dumps([rid, n, plain], sort_keys=True).encode()).hexdigest()[:40]
        return client.submit(st["path"], plain, idempotency_key=idem), plain


def run(kind: str, ctx) -> list[dict]:
    from .higgsfield import GenerationFailed, HiggsfieldError, extract_output_urls
    from .pipeline import upload_references
    from .service_jobs import write_json_atomic
    from .service_kinds import with_brief
    from .truth import review_new
    from .video_studio import _download

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    opts = ctx.opts
    problem = check(project, kind, opts)
    if problem:
        raise ServiceError("invalid", problem)
    state, client = _state(project, kind), ctx.client()
    rid = run_id(ctx.job)
    run_dir = _dir(project, kind) / rid
    refs, _ = upload_references(project, client, state, ctx.log)
    if not refs:
        raise ServiceError("invalid", "Sube al menos una foto del producto")
    presets = state.data.setdefault("presets", {})
    if rid not in presets:                                   # resolved once per job: a restart sends the same request
        presets[rid] = resolve_preset(project, client, kind, opts, ctx.log) or ""
        state.save()
    preset = presets[rid] or None
    unit = unit_price(project, resolution_of(project, opts))
    name = studio_of(project, kind).get("nombre", kind)
    ctx.log(f"▶ Higgsfield Marketing Studio · {name}: {opts.cantidad} imagen(es)"
            + ("" if preset else " (sin estilo de Higgsfield)"))
    for n in range(1, int(opts.cantidad) + 1):              # send them all, then wait
        t = state.take(rid, n) or {}
        if not t.get("request_id"):
            if unit > ctx.budget_left() + 1e-9:
                if n == 1:
                    raise ServiceError("budget_exceeded", f"{name} pasa el tope de gasto de este trabajo")
                ctx.log(f"  ⓘ La imagen {n} ya no cabe en el tope de gasto")
                break
            payload = build_payload(project, kind, opts, n, refs, preset)
            sub, sent = _submit(ctx, project, client, refs, rid, n, payload, kind)
            t = state.set_take(rid, n, request_id=sub.request_id, status="submitted", charged=False,
                               preset=sent.get("preset_id"))
        if not t.get("charged"):
            state.charge(rid, n, unit, name, mark=True)
    outs = []
    for n in range(1, int(opts.cantidad) + 1):
        t = state.take(rid, n) or {}
        if not t.get("request_id"):
            continue
        dest = run_dir / f"{n}.png"
        if not dest.is_file():
            try:
                urls = extract_output_urls(client.wait(t["request_id"], on_status=lambda _: ctx.check_cancel()))
            except (GenerationFailed, HiggsfieldError) as exc:
                ctx.log(f"  ⚠ La imagen {n} no salió: {str(exc)[:160]}")
                state.set_take(rid, n, status="failed")
                continue
            if not urls:
                ctx.log(f"  ⚠ La imagen {n} terminó sin archivo")
                state.set_take(rid, n, status="failed")
                continue
            _download(client, urls[0], dest)
        state.set_take(rid, n, status="completed")
        with_text = kind == "anuncios_graficos" and bool(getattr(opts, "con_texto", False))
        revision = review_new(project, dest, f"a commercial image of the product ({name})", ctx.log,
                              allowed_text=_ad_words(project) if with_text else None)
        outs.append(describe_file(project.dir, dest, "image", fmt=f"{rid}-{n}",
                                  copy={"estudio": kind, "estilo": opts.estilo or "",
                                        "con_texto": bool(getattr(opts, "con_texto", False)),
                                        "revision": revision}))
    if not outs:
        raise ServiceError("motor_error", f"{name}: ninguna imagen quedó lista; intenta de nuevo")
    write_json_atomic(run_dir / "meta.json", {"opts": opts.model_dump(), "files": [o["path"] for o in outs]})
    ctx.log(f"✓ {len(outs)} imagen(es) listas")
    return outs
