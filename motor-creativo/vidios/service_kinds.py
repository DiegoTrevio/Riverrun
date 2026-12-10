"""Estimate and run each job kind of the motor service on top of the engine's own functions.

Every runner gets a RunContext: `log` (job log), `client()` (Higgsfield client that refuses to submit or upload once
the job was canceled), `budget_left()` (budget_usd minus what this job already charged in the engine's ledger) and
`check_cancel()`. Nothing here asks for confirmation: Riverrun already confirmed the cost with the business.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import config as cfg
from .service_work import (
    ServiceError, Workspace, ad_copy_rows, cutout_block, describe_file, money_up, service_settings,
)


class JobCanceled(Exception):
    """Not a HiggsfieldError on purpose: the engine's per-shot error handling must not swallow it."""


@dataclass
class Estimate:
    usd: float = 0.0
    worst: float = 0.0
    items: list[dict] = field(default_factory=list)
    blocked: dict | None = None

    def add(self, what: str, usd: float, retries: int = 0) -> None:
        self.usd += usd
        self.worst += usd * (1 + retries)
        self.items.append({"what": what, "usd": round(usd, 4)})

    def as_dict(self) -> dict:
        usd, worst = money_up(self.usd), money_up(max(self.worst, self.usd))
        return {"usd": usd, "worst_usd": worst, "free": usd == 0 and worst == 0, "items": self.items,
                "blocked": self.blocked}


class CancelableClient:
    """Wraps the Higgsfield client: once the job is canceled nothing new is uploaded or submitted."""

    def __init__(self, inner, canceled: Callable[[], bool]) -> None:
        self._inner, self._canceled = inner, canceled

    def _check(self) -> None:
        if self._canceled():
            raise JobCanceled()

    def submit(self, *a, **kw):
        self._check()
        return self._inner.submit(*a, **kw)

    def upload_file(self, *a, **kw):
        self._check()
        return self._inner.upload_file(*a, **kw)

    def __getattr__(self, name: str):
        return getattr(self._inner, name)


@dataclass
class RunContext:
    ws: Workspace
    job: dict
    opts: Any
    log: Callable[[str], None]
    client_factory: Callable[[], Any]
    canceled: Callable[[], bool]
    budget_left: Callable[[], float]
    clients: list = field(default_factory=list)

    @property
    def account_id(self) -> str:
        return self.job["account_id"]

    @property
    def product_id(self) -> str:
        return self.job["product_id"]

    def check_cancel(self) -> None:
        if self.canceled():
            raise JobCanceled()

    def client(self):
        self.check_cancel()
        inner = self.client_factory()
        self.clients.append(inner)
        return CancelableClient(inner, self.canceled)

    def close(self) -> None:
        for c in self.clients:
            try:
                c.close()
            except Exception:
                pass


# ============================================================================ shared helpers
def _qc_retries(project) -> int:
    qc = project.settings.get("qc") or {}
    on = bool(qc.get("enabled")) and bool(os.getenv("ANTHROPIC_API_KEY"))
    return int(qc.get("max_retries", 0)) if on else 0


def with_brief(project, opts):
    """A job's own `brief` (what the client asks for this time) replaces the product's brief for this run only."""
    brief = getattr(opts, "brief", None)
    if brief:
        project.data["brief"] = brief
    return project


def _no_refs(project) -> dict | None:
    if not project.references:
        return {"code": "invalid", "message": "Sube al menos una foto del producto"}
    return None


def _image_todo(project, jobs: list[dict]) -> list[dict]:
    from .brief import is_current
    from .images import images_state

    state = images_state(project)
    return [j for j in jobs if not any(t.get("status") == "completed" and t.get("file") and is_current(project, t, j)
                                       for t in state.shot(j["id"])["takes"])]


def _estimate_images(project, todo: list[dict], est: Estimate, label: str) -> None:
    from . import prompts
    from .images import job_mode

    if not todo:
        return
    _, gen = prompts.image_model(project)
    composite = any(job_mode(project, j) == "composite" for j in todo)
    scene = prompts.scene_model(project)[1] if composite else gen
    retries = _qc_retries(project)
    for j in todo:
        model = scene if job_mode(project, j) == "composite" else gen
        est.add(f"{label} {j['id']}", float(model.get("price_per_image_usd", 0)), retries)
    if composite and not est.blocked:
        est.blocked = cutout_block(project)


def _variant_project(ws: Workspace, ctx_ids: tuple[str, str], tier: str | None = None):
    """The base project, or its first variant when the product has several commercials (takes live there)."""
    acc, pid = ctx_ids
    base = ws.load(acc, pid)
    names = cfg.variant_names(base.data)
    return ws.load(acc, pid, tier, names[0]) if names else base


AD_SECTION = "publicidad"


def is_ad_template(project, name: str) -> bool:
    """Ad formats (Meta, TikTok, Google, end card of the ad video) live in the Publicidad section, not in Diseños."""
    return str(cfg.load_named("designs", name, project.dir).get("section") or "") == AD_SECTION


def _check_designs(project, names: list[str]) -> None:
    known = set(cfg.list_named("designs", project.dir))
    bad = [n for n in names if n not in known]
    if bad:
        raise ServiceError("invalid", f"plantillas: no existe {', '.join(bad)}")
    ads_only = [n for n in names if is_ad_template(project, n)]
    if ads_only:
        raise ServiceError("invalid", f"plantillas: {', '.join(ads_only)} es de Publicidad; pídela como anuncio")


def _has_background(project, design: str) -> bool:
    from .design import background_id
    from .images import selected_image, user_background

    if user_background(project, cfg.load_named("designs", design, project.dir)):
        return True
    return bool(selected_image(project, background_id(project, design)) or selected_image(project, "01-hero"))


def _ads_args(project, opts) -> tuple[list[str], str, int]:
    from . import ads

    try:
        plats = ads.platforms_of(project, opts.plataformas or None)
        objective = ads.objective_of(project, opts.objetivo or None)
    except ads.AdsError as exc:
        raise ServiceError("invalid", f"plataformas/objetivo: {exc}") from exc
    cap = int(ads.ads_cfg(project).get("app_max_variants", 5))
    n = int(opts.variantes or ads.ads_cfg(project).get("variants", 1))
    if n > cap:
        raise ServiceError("invalid", f"variantes: máximo {cap}")
    return plats, objective, n


def _missing_ad_designs(project, plats: list[str]) -> list[str]:
    from . import ads
    from .cutout import CutoutError

    try:
        missing = ads.missing_backgrounds(project, plats)
    except CutoutError as exc:
        raise ServiceError("invalid", "No se pudo recortar el producto: elige otra foto principal con fondo liso") from exc
    srcs = {ads.background_source(project, f) for f in missing}
    needed = ads.backgrounds_needed(project, plats)
    return [d for d in needed if d in srcs or d in _stale_backgrounds(project, needed)]


def _stale_backgrounds(project, designs: list[str]) -> set[str]:
    """Designs whose generated background was made for another brief (it exists, so missing_backgrounds misses it)."""
    from .brief import is_current
    from .design import background_id
    from .images import image_jobs, images_state

    state = images_state(project)
    stale_ids = set()
    for j in image_jobs(project, None, designs, False):
        done = [t for t in state.shot(j["id"])["takes"] if t.get("status") == "completed" and t.get("file")]
        if done and not any(is_current(project, t, j) for t in done):
            stale_ids.add(j["id"])
    return {d for d in designs if background_id(project, d) in stale_ids}


# ============================================================================ estimates
def _est_video_studio(kind: str):
    def est_fn(ws, project, opts, est: Estimate) -> None:
        from . import video_studio

        video_studio.estimate(project, kind, opts, est)
    return est_fn


def estimate(ws: Workspace, account_id: str, product_id: str | None, kind: str, opts) -> dict:
    est = Estimate()
    if kind == "marca":
        _marca_url(opts.url)
        return est.as_dict()
    if not product_id:
        raise ServiceError("invalid", "product_id es obligatorio para este trabajo")
    project = with_brief(ws.load(account_id, product_id), opts)
    est.blocked = _no_refs(project) if kind != "video_anuncio" else None
    if kind != "recorte":
        ESTIMATORS[kind](ws, project, opts, est)
    return est.as_dict()


def _est_imagenes(ws, project, opts, est: Estimate) -> None:
    from .images import image_jobs

    jobs = image_jobs(project, opts.solo or None, designs=[], include_set=True)
    if opts.solo and not jobs:
        raise ServiceError("invalid", "solo: ninguna foto coincide con esos ids")
    _estimate_images(project, _image_todo(project, jobs), est, "foto")


def _est_disenos(ws, project, opts, est: Estimate) -> None:
    from .images import design_names, image_jobs

    names = opts.plantillas or design_names(project)
    _check_designs(project, names)
    if opts.sin_generar:
        if not est.blocked and not any(_has_background(project, d) for d in names):
            est.blocked = {"code": "invalid", "message": "Todavía no hay fondos para esos diseños: genéralos primero"}
        return
    _estimate_images(project, _image_todo(project, image_jobs(project, None, names, False)), est, "fondo")


def _est_anuncios(ws, project, opts, est: Estimate) -> None:
    from .images import image_jobs

    plats, _, _ = _ads_args(project, opts)
    designs = _missing_ad_designs(project, plats)
    if opts.sin_generar:
        if designs and not est.blocked:
            est.blocked = {"code": "invalid", "message": "Faltan fondos para estos anuncios: genéralos primero "
                                                         "(sin_generar: false)"}
        return
    if designs:
        _estimate_images(project, _image_todo(project, image_jobs(project, None, designs, False)), est, "fondo")


def _video_seconds(opts) -> float | None:
    if opts.duracion is None:
        return None
    lo, hi = (float(x) for x in service_settings()["video_ad_seconds"])
    if not lo <= float(opts.duracion) <= hi:
        raise ServiceError("invalid", f"duracion: entre {lo:g} y {hi:g} segundos")
    return float(opts.duracion)


def _est_video_ad(ws, project, opts, est: Estimate) -> None:
    from . import ads
    from .pipeline import selected_clips

    _video_seconds(opts)
    try:
        ads.objective_of(project, opts.objetivo or None)
    except ads.AdsError as exc:
        raise ServiceError("invalid", f"objetivo: {exc}") from exc
    vp = _variant_project(ws, (project.data["motor"]["account_id"], project.dir.name))
    if not selected_clips(vp):
        est.blocked = {"code": "invalid", "message": "Todavía no hay tomas de video: genera el comercial primero"}


def _comercial_projects(ws: Workspace, project, calidad: str) -> list:
    st = service_settings()
    tiers = project.settings.get("tiers") or {}
    if calidad not in st["allowed_tiers"] or calidad not in tiers:
        allowed = [t for t in st["allowed_tiers"] if t in tiers]
        raise ServiceError("invalid", f"calidad: usa {', '.join(allowed)}")
    acc = project.data["motor"]["account_id"]
    names = cfg.variant_names(project.data) or [None]
    brief = project.data.get("brief")
    out = [ws.load(acc, project.dir.name, calidad, v) for v in names]
    for p in out:                                   # the job's brief (if any) reaches every variant
        if brief:
            p.data["brief"] = brief
    return out


def _est_comercial(ws, project, opts, est: Estimate) -> None:
    from . import prompts
    from .pipeline import BAD, load_state, match_shots

    for p in _comercial_projects(ws, project, opts.calidad):
        problems = cfg.validate_project(p)
        if problems and not est.blocked:
            est.blocked = {"code": "invalid", "message": "Sube al menos una foto del producto" if not p.references
                           else "El comercial no se puede generar con esta configuración del producto"}
        shots = match_shots(p, opts.tomas or None)
        if not shots:
            raise ServiceError("invalid", "tomas: ninguna toma coincide")
        from .brief import is_current

        state = load_state(p)
        retries = _qc_retries(p)
        kf = prompts.keyframe_cost(p) if prompts.first_frame_needed(p) else 0.0
        label = f"{p.variant} · " if p.variant else ""
        for shot in shots:
            for n in range(1, p.takes + 1):
                t = state.take(shot["id"], n) or {}
                if not is_current(p, t):
                    pass                                # made for another brief: it is redone (and paid)
                elif t.get("status") == "completed" and t.get("file"):
                    continue
                elif t.get("request_id") and t.get("status") not in ("completed", *BAD):
                    continue                            # already submitted and charged: it is re-polled, not paid
                est.add(f"toma {label}{shot['id']} ({p.tier})", prompts.shot_cost(p, shot) + kf, retries)
        composite_kf = (p.settings.get("keyframes") or {}).get("mode", "composite") == "composite"
        if prompts.first_frame_needed(p) and (composite_kf or p.model.get("input") == "image") and not est.blocked:
            est.blocked = cutout_block(p)


ESTIMATORS = {"imagenes": _est_imagenes, "disenos": _est_disenos, "anuncios": _est_anuncios,
              "video_anuncio": _est_video_ad, "comercial": _est_comercial}


def _marca_url(url: str) -> str:
    from urllib.parse import urlparse

    from . import brand_dna

    norm = brand_dna.normalize_url(str(url or ""))
    parsed = urlparse(norm)
    if parsed.scheme not in ("http", "https") or "." not in parsed.netloc or " " in norm or len(norm) > 500:
        raise ServiceError("invalid", "url: pega el link completo del sitio o tienda (https://…)")
    return norm


# ============================================================================ runners
def run(kind: str, ctx: RunContext) -> list[dict]:
    return RUNNERS[kind](ctx)


def run_marca(ctx: RunContext) -> list[dict]:
    from . import brand_dna
    from .service_jobs import write_json_atomic

    url = _marca_url(ctx.opts.url)
    dest = ctx.ws.extract_dir(ctx.account_id)
    ctx.log(f"▶ Leyendo {url} …")
    brand_dna.build_brand(url, dest=dest, log=ctx.log)
    profile = brand_dna.load_brand(dest)
    perfil = dest / "perfil.json"
    write_json_atomic(perfil, {"profile": profile, "products": brand_dna.load_products(dest)})
    base = ctx.ws.account(ctx.account_id)
    outs = [describe_file(base, perfil, "json", fmt="perfil-marca")]
    logo = dest / str(profile.get("logo") or "")
    if profile.get("logo") and logo.is_file():
        outs.append(describe_file(base, logo, "image", fmt="logo"))
    ctx.log("✓ Perfil de marca listo para revisar y confirmar")
    return outs


def run_recorte(ctx: RunContext) -> list[dict]:
    from .cutout_batch import cut_one

    pdir = ctx.ws.product(ctx.account_id, ctx.product_id)
    rec = cut_one(str(pdir), bool(ctx.opts.forzar), log=ctx.log)
    if rec.get("status") != "ok":
        raise ServiceError("motor_error", "No se pudo recortar el producto: elige otra foto principal con fondo liso")
    return [describe_file(pdir, pdir / rec["file"], "image", fmt="recorte")]


def _gen_images(ctx: RunContext, project, todo_designs: list[str] | None, include_set: bool,
                only: list[str] | None) -> None:
    from .images import generate_images, images_state

    client = ctx.client()
    generate_images(project, client, only=only, designs=todo_designs if todo_designs is not None else [],
                    include_set=include_set, budget=images_state(project).spent + ctx.budget_left(), log=ctx.log)


def run_imagenes(ctx: RunContext) -> list[dict]:
    from .images import image_jobs, selected_image

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    jobs = image_jobs(project, ctx.opts.solo or None, designs=[], include_set=True)
    if _image_todo(project, jobs):
        _gen_images(ctx, project, [], True, ctx.opts.solo or None)
    else:
        ctx.log("▶ Todas las fotos ya existen: no se cobra nada")
    outs = []
    for j in jobs:
        img = selected_image(project, j["id"])
        if img:
            outs.append(describe_file(project.dir, img, "image", fmt=j["id"]))
    return outs


def run_disenos(ctx: RunContext) -> list[dict]:
    from .design import render_designs
    from .images import design_names, image_jobs, recompose

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    names = ctx.opts.plantillas or design_names(project)
    _check_designs(project, names)
    if not ctx.opts.sin_generar and _image_todo(project, image_jobs(project, None, names, False)):
        _gen_images(ctx, project, names, False, None)
    elif ctx.opts.sin_generar:
        recompose(project, log=ctx.log)
    ctx.check_cancel()
    have = [d for d in names if _has_background(project, d)]
    missing = sorted(set(names) - set(have))
    if missing:
        ctx.log(f"ⓘ Sin fondo todavía: {', '.join(missing)}")
    paths = render_designs(project, have, log=ctx.log) if have else []
    outs = []
    for png in paths:
        outs.append(describe_file(project.dir, png, "image", fmt=png.stem))
    return outs


def run_anuncios(ctx: RunContext) -> list[dict]:
    from . import ads
    from .images import image_jobs

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    plats, objective, n = _ads_args(project, ctx.opts)
    designs = _missing_ad_designs(project, plats)
    if designs and not ctx.opts.sin_generar and _image_todo(project, image_jobs(project, None, designs, False)):
        ctx.log(f"▶ Higgsfield: {len(designs)} fondo(s) nuevo(s): {', '.join(designs)}")
        _gen_images(ctx, project, designs, False, None)
    ctx.check_cancel()
    res = ads.build_ads(project, plats, objective, n, log=ctx.log)
    outs = []
    for platform, r in res.items():
        rows = ad_copy_rows(Path(r["csv"]))
        for f in r["files"]:
            row = rows.get(Path(f).name)
            fmt = Path(f).stem.rsplit("-", 1)[0] if row else Path(f).stem
            outs.append(describe_file(project.dir, f, "image", platform, fmt, row))
        outs.append(describe_file(project.dir, r["csv"], "csv", platform, "textos"))
        outs.append(describe_file(project.dir, r["zip"], "zip", platform, f"anuncios-{platform}"))
    return outs


def run_video_anuncio(ctx: RunContext) -> list[dict]:
    from .video_ad import make_video_ad

    vp = _variant_project(ctx.ws, (ctx.account_id, ctx.product_id))
    out = make_video_ad(vp, ctx.opts.objetivo or None, _video_seconds(ctx.opts), log=ctx.log)
    return [describe_file(vp.dir, out, "video", fmt="video-anuncio-9x16")]


def run_comercial(ctx: RunContext) -> list[dict]:
    from .assemble import assemble
    from .pipeline import generate, load_state, selected_clips

    base = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    outs = []
    for p in _comercial_projects(ctx.ws, base, ctx.opts.calidad):
        ctx.check_cancel()
        client = ctx.client()
        generate(p, client, only=ctx.opts.tomas or None, budget=load_state(p).spent + ctx.budget_left(), log=ctx.log)
        ctx.check_cancel()
        clips = selected_clips(p, p.tier)
        if not clips:
            raise ServiceError("motor_error", "Ninguna toma del comercial quedó lista; intenta de nuevo")
        final = assemble(p, clips, p.output_dir / p.tier / "final.mp4", log=ctx.log)
        prefix = f"{p.variant}-" if p.variant else ""
        for c in clips:
            outs.append(describe_file(p.dir, c, "video", fmt=f"{prefix}toma-{c.stem.split('_t')[0]}"))
        outs.append(describe_file(p.dir, final, "video", fmt=f"{prefix}comercial"))
    return outs


def _run_video_studio(kind: str):
    def run_fn(ctx: RunContext) -> list[dict]:
        from . import video_studio

        return video_studio.run(kind, ctx)
    return run_fn


RUNNERS = {"marca": run_marca, "recorte": run_recorte, "imagenes": run_imagenes, "disenos": run_disenos,
           "anuncios": run_anuncios, "video_anuncio": run_video_anuncio, "comercial": run_comercial}
VIDEO_STUDIO = ("video_ideas", "video_guion", "video_presentador", "video_clonar", "video_variaciones", "video_traducir")
ESTIMATORS.update({k: _est_video_studio(k) for k in VIDEO_STUDIO})
RUNNERS.update({k: _run_video_studio(k) for k in VIDEO_STUDIO})
