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
from . import truth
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
    from .pipeline import fidelity_on

    qc = project.settings.get("qc") or {}
    on = bool(qc.get("enabled")) and bool(os.getenv("ANTHROPIC_API_KEY"))
    return int(qc.get("max_retries", 0)) if on or fidelity_on(project) else 0   # la revisión gratis también repite


def with_brief(project, opts):
    """A job's own `brief` (what the client asks for this time) replaces the product's brief for this run only.
    Its image models (`modelo_foto` / `modelo_escena`), if any, replace the default ones for this run too."""
    brief = getattr(opts, "brief", None)
    if brief:
        project.data["brief"] = brief
    with_look(project, opts)
    return with_models(project, opts)


def with_look(project, opts=None) -> str:
    """El estilo visual de la corrida (elegido o dicho en el brief; vidios/looks.py) en project.data['look']."""
    from . import looks

    try:
        return looks.apply(project, opts)
    except ValueError as exc:
        raise ServiceError("invalid", str(exc)) from exc


MODEL_ROLES = (("modelo_foto", "image_model", "foto"), ("modelo_escena", "scene_model", "escena"))


def with_models(project, opts):
    """Use the image models the business chose for this job (checked against settings.yaml → image_models.uses)."""
    models = project.settings.get("image_models") or {}
    for field_name, data_key, use in MODEL_ROLES:
        key = getattr(opts, field_name, None)
        if not key:
            continue
        cfg_m = models.get(key)
        if not cfg_m or use not in (cfg_m.get("uses") or []):
            fit = [k for k, v in models.items() if use in (v.get("uses") or [])]
            raise ServiceError("invalid", f"{field_name}: usa {', '.join(fit)}")
        project.data[data_key] = key
        project.data["_models_chosen"] = True
    return project


def _job_model(project, job: dict) -> str:
    from . import prompts
    from .images import job_mode, uses_scene_model

    return (prompts.scene_model(project) if uses_scene_model(job_mode(project, job)) else prompts.image_model(project))[0]


def _model_matches(project, job: dict, take: dict) -> bool:
    """With a model chosen for this job, an image made with another model counts as still to do."""
    if not project.data.get("_models_chosen") or not take.get("model"):
        return True
    return take.get("model") == _job_model(project, job)


def _no_refs(project) -> dict | None:
    if not project.references:
        return {"code": "invalid", "message": "Sube al menos una foto del producto"}
    return None


def _only_scenes(project, kind: str, opts) -> bool:
    """Notices and vacancies show no product: they don't need its photos."""
    names = (getattr(opts, "plantillas", None) or []) if kind == "disenos" else \
        [opts.pieza] if kind == "editar" else []
    return truth.no_product(project) or (bool(names) and all(_without_product(project, n) for n in names))


def _without_product(project, name: str) -> bool:
    return (name in cfg.list_named("designs", project.dir)
            and (cfg.load_named("designs", name, project.dir).get("background") or {}).get("product") is False)


def _image_todo(project, jobs: list[dict]) -> list[dict]:
    from .brief import is_current
    from .images import images_state

    state = images_state(project)
    return [j for j in jobs if not any(t.get("status") == "completed" and t.get("file") and is_current(project, t, j)
                                       and _model_matches(project, j, t) for t in state.shot(j["id"])["takes"])]


def _estimate_images(project, todo: list[dict], est: Estimate, label: str) -> None:
    from . import prompts
    from .images import job_mode, uses_scene_model

    if not todo:
        return
    _, gen = prompts.image_model(project)
    composite = any(job_mode(project, j) == "composite" for j in todo)
    scene = prompts.scene_model(project)[1] if any(uses_scene_model(job_mode(project, j)) for j in todo) else gen
    retries = _qc_retries(project)
    for j in todo:
        mode = job_mode(project, j)
        model = scene if uses_scene_model(mode) else gen
        # a scene without product has nothing to compare, so it is never made again by the review
        est.add(f"{label} {j['id']}", float(model.get("price_per_image_usd", 0)), 0 if mode == "scene" else retries)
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
    if truth.no_product(project) and not all(_without_product(project, n) for n in names):
        raise ServiceError("invalid", "Esa plantilla muestra un producto: elige de qué producto es el diseño")


def _has_background(project, design: str) -> bool:
    from .images import design_image, user_background

    template = cfg.load_named("designs", design, project.dir)
    return bool(user_background(project, template) or design_image(project, design, template))   # your own photo or a made one


def preview_design(ws: Workspace, account_id: str, product_id: str, body) -> dict:
    """Free preview of one design with the texts of the request (design_texts.preview)."""
    from . import design_texts

    project = ws.load(account_id, product_id)
    _check_designs(project, [body.plantilla])
    design_texts.apply(project, [body.plantilla], body)
    return design_texts.preview(project, body.plantilla)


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
    est.blocked = truth.block(project, kind, opts)
    if est.blocked:
        return est.as_dict()
    est.blocked = _no_refs(project) if kind not in NO_PHOTOS_NEEDED and not _only_scenes(project, kind, opts) else None
    if kind != "recorte":
        ESTIMATORS[kind](ws, project, opts, est)
    return est.as_dict()


def _est_imagenes(ws, project, opts, est: Estimate) -> None:
    from .images import image_jobs

    jobs = image_jobs(project, opts.solo or None, designs=[], include_set=True)
    if opts.solo and not jobs:
        raise ServiceError("invalid", "solo: ninguna foto coincide con esos ids")
    _estimate_images(project, _image_todo(project, jobs), est, "foto")


def _design_texts(project, names: list[str], opts, est: Estimate | None = None) -> None:
    """The texts of this request in the run; what is missing or does not fit is said before spending."""
    from . import design_texts

    notices = opts.textos is None and any(_without_product(project, n) for n in names)
    design_texts.apply(project, names, opts)
    if notices:                                   # there is no product data to lean on: nobody invents a notice
        problem = "Los textos de un aviso o una vacante los escribe una persona en Contenido → Pedir un diseño"
    elif opts.textos is None and opts.sin_generar:
        problem = ""                              # free touch-up of a design that is already made and paid
    else:
        problem = design_texts.check(project, names)
    if problem and est is None:
        raise ServiceError("invalid", problem)
    if problem and not est.blocked:
        est.blocked = {"code": "invalid", "message": problem}


def _est_disenos(ws, project, opts, est: Estimate) -> None:
    from .images import design_names, image_jobs

    names = opts.plantillas or design_names(project)
    _check_designs(project, names)
    _design_texts(project, names, opts, est)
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
    from .video_ad import still_images

    _video_seconds(opts)
    try:
        ads.objective_of(project, opts.objetivo or None)
    except ads.AdsError as exc:
        raise ServiceError("invalid", f"objetivo: {exc}") from exc
    vp = _variant_project(ws, (project.data["motor"]["account_id"], project.dir.name))
    if not selected_clips(vp) and not still_images(vp, project):
        est.blocked = {"code": "invalid", "message": "Sube al menos una foto del producto para hacer su video de anuncio"}


def _comercial_projects(ws: Workspace, project, calidad: str, cine=None) -> list:
    from . import prompts

    st = service_settings()
    tiers = project.settings.get("tiers") or {}
    if calidad not in st["allowed_tiers"] or calidad not in tiers:
        allowed = [t for t in st["allowed_tiers"] if t in tiers]
        raise ServiceError("invalid", f"calidad: usa {', '.join(allowed)}")
    acc = project.data["motor"]["account_id"]
    names = cfg.variant_names(project.data) or [None]
    from . import looks

    brief = project.data.get("brief")
    look = project.data.get("look")
    try:                                            # las calidades realista* pegan tu foto real: solo con estilo realista
        looks.check_tier(project.settings, look or looks.DEFAULT, calidad)
    except ValueError as exc:
        raise ServiceError("invalid", str(exc)) from exc
    out = [ws.load(acc, project.dir.name, calidad, v) for v in names]
    chosen = cine.model_dump() if cine is not None else {}
    if any(chosen.values()) and not out[0].model.get("controls"):
        raise ServiceError("invalid", "Los controles de cine (cámara, lente, luz…) son solo para la calidad cine")
    for p in out:                                   # the job's brief and style reach every variant (all the same)
        if brief:
            p.data["brief"] = brief
        if look:
            p.data["look"] = look
        try:                                        # camera, lens, light… chosen by the business (Cinema Studio)
            controls = prompts.cine_controls(p.model, chosen)
        except cfg.ConfigError as exc:
            raise ServiceError("invalid", str(exc)) from exc
        if controls:
            p.data["model_args"] = {**(p.data.get("model_args") or {}), **controls}
    return out


def _est_comercial(ws, project, opts, est: Estimate) -> None:
    from . import prompts
    from .pipeline import BAD, load_state, match_shots

    for p in _comercial_projects(ws, project, opts.calidad, opts.cine):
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
        if opts.vista_previa and not prompts.composite_first_frame(p):
            raise ServiceError("invalid", "La vista previa de cuadros es para las calidades realista, realista_hd, "
                                          "realista_kling y económico")
        for shot in shots:
            for n in range(1, p.takes + 1):
                t = state.take(shot["id"], n) or {}
                current = is_current(p, t)
                frame_ready = current and bool(t.get("keyframe_url"))   # ya hecho (p. ej. en la vista previa)
                if opts.vista_previa:
                    if not frame_ready:
                        est.add(f"cuadros de inicio y fin {label}{shot['id']} ({p.tier})", kf)
                    continue
                if not current:
                    pass                                # made for another brief: it is redone (and paid)
                elif t.get("status") == "completed" and t.get("file"):
                    continue
                elif t.get("request_id") and t.get("status") not in ("completed", *BAD):
                    continue                            # already submitted and charged: it is re-polled, not paid
                est.add(f"toma {label}{shot['id']} ({p.tier})", prompts.shot_cost(p, shot) + (0.0 if frame_ready else kf),
                        retries)
        if prompts.composite_first_frame(p) and not est.blocked:
            est.blocked = cutout_block(p)


# ============================================================================ image studio (studio.py)
NO_PHOTOS_NEEDED = {"video_anuncio", "ideas", "personaje"}   # personaje con producto lo revisa él mismo
NEEDS_CLAUDE = "{} necesita Claude configurado en el motor; avisa al administrador"


def _studio(fn, *a, **kw):
    """studio.StudioError carries a Spanish message for the business: it becomes an `invalid` error."""
    from .studio import StudioError

    try:
        return fn(*a, **kw)
    except StudioError as exc:
        raise ServiceError("invalid", str(exc)) from exc


def _claude_block(est: Estimate, what: str) -> None:
    from .studio import has_claude

    if not has_claude() and not est.blocked:
        est.blocked = {"code": "invalid", "message": NEEDS_CLAUDE.format(what)}


def _est_ideas(ws, project, opts, est: Estimate) -> None:
    _claude_block(est, "Proponer ideas")


def _variation_setup(project, opts, prefix: str, extra: str, job_id: str | None):
    """(key, jobs) of a variation/clone set. `nuevas` makes a new set per job (its id), so it is never reused."""
    from . import studio

    if opts.nuevas:
        extra = f"{extra}|{job_id or 'nuevas'}"
    if project.data.get("_models_chosen"):            # another model → another set (the old one is kept)
        extra = f"{extra}|{project.data.get('scene_model') or ''}|{project.data.get('image_model') or ''}"
    key = _studio(studio.variation_key, project, prefix, opts.formato, extra)
    return key, _studio(studio.variation_jobs, project, opts.cantidad, opts.formato, key, prefix)


def _est_variaciones(ws, project, opts, est: Estimate) -> None:
    _, jobs = _variation_setup(project, opts, "var", "", None)
    _estimate_images(project, _image_todo(project, jobs), est, "variación")


def _clone_setup(ws, project, opts, job_id: str | None, log=None):
    """Points the project's brief at the reference's style (described once by Claude, then cached)."""
    from . import studio
    from .service_work import style_reference

    ref = style_reference(project.dir, opts.referencia)
    notes = opts.brief or ""
    project.data["brief"] = notes                    # the key depends on the reference + notes, not on Claude's words
    key, jobs = _variation_setup(project, opts, "clon", opts.referencia, job_id)
    cache = studio.studio_dir(project) / f"estilo-{studio.file_sha8(ref)}.json"
    if log is not None or cache.exists():
        desc = _studio(studio.describe_reference, project, ref, log=log or (lambda s: None))
        project.data["brief"] = studio.clone_brief(desc["estilo"], notes)
    return key, jobs, cache.exists()


def _est_clonar(ws, project, opts, est: Estimate) -> None:
    _, jobs, described = _clone_setup(ws, project, opts, None)
    if not described:
        _claude_block(est, "Clonar un estilo")
    _estimate_images(project, _image_todo(project, jobs), est, "clon")


def _studio_designs(project, plantillas) -> list[str]:
    from . import design_texts
    from .images import design_names

    names = list(plantillas or [])
    if not names:                                 # the usual ones, plus those a person asked for with their own texts
        usual = [] if truth.no_product(project) else [d for d in design_names(project) if not is_ad_template(project, d)]
        names = list(dict.fromkeys([*usual, *design_texts.own_designs(project)]))
    _check_designs(project, names)
    return names


def _est_traducir(ws, project, opts, est: Estimate) -> None:
    from . import studio

    _studio(studio.check_language, project, opts.idioma)
    names = _studio_designs(project, opts.plantillas)
    if not any(_has_background(project, d) for d in names) and not est.blocked:
        est.blocked = {"code": "invalid", "message": "Todavía no hay diseños que traducir: genéralos primero"}
    _claude_block(est, "Traducir")


def _keep_look(project, job: dict) -> str:
    """Editar una pieza conserva el estilo visual con que se hizo (lo guarda _run_studio_images); si no lo trae, el del
    proyecto o realista."""
    from . import looks

    if job.get("look") in looks.catalog(project.settings):
        project.data["look"] = job["look"]
        return job["look"]
    return with_look(project)


def _edit_target(project, pieza: str) -> tuple[str | None, dict]:
    """(design name or None, image job) of the piece to edit; ServiceError if it doesn't exist."""
    from . import studio
    from .design import background_id
    from .images import all_design_names, image_jobs

    designs = [d for d in all_design_names(project) if not is_ad_template(project, d)]
    if pieza in designs:
        bid = background_id(project, pieza)
        job = next((j for j in image_jobs(project, None, [pieza], False) if j["id"] == bid), None)
        return pieza, job or {}
    if truth.real_only(project):                     # only its designs can be edited: a photo is never redrawn
        raise ServiceError("invalid", truth.REAL_ONLY_MESSAGE)
    jobs = {j["id"]: j for j in image_jobs(project, None, [], True, extra=studio.saved_jobs(project))}
    if pieza not in jobs:
        raise ServiceError("not_found", "pieza: no existe esa imagen o diseño de este producto")
    return None, jobs[pieza]


def _est_editar(ws, project, opts, est: Estimate) -> None:
    from . import prompts
    from .images import job_mode, selected_image, uses_scene_model

    design, job = _edit_target(project, opts.pieza)
    ready = _has_background(project, design) if design else bool(selected_image(project, job["id"]))
    if not ready and not est.blocked:
        est.blocked = {"code": "invalid", "message": "Esa pieza todavía no existe: genérala primero"}
    if job:                                          # a design on your own photo has no AI scene to change
        composite = job_mode(project, job) == "composite"
        model = prompts.scene_model(project)[1] if uses_scene_model(job_mode(project, job)) else prompts.image_model(project)[1]
        est.add("escena nueva (solo si pides cambiar el fondo o la escena)", float(model.get("price_per_image_usd", 0)))
        if composite and not est.blocked:
            est.blocked = cutout_block(project)
    _claude_block(est, "Editar con palabras")


ESTIMATORS = {"imagenes": _est_imagenes, "disenos": _est_disenos, "anuncios": _est_anuncios,
              "video_anuncio": _est_video_ad, "comercial": _est_comercial, "ideas": _est_ideas,
              "variaciones": _est_variaciones, "clonar": _est_clonar, "traducir": _est_traducir,
              "editar": _est_editar}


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
    if ctx.product_id:
        blocked = truth.block(ctx.ws.load(ctx.account_id, ctx.product_id), kind, ctx.opts)
        if blocked:
            raise ServiceError(blocked["code"], blocked["message"])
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
            outs.append(describe_file(project.dir, img, "image", fmt=j["id"],
                                      copy={"revision": truth.of_image(project, j["id"])}))
    return outs


def _design_copy(project, names: list[str], stem: str) -> dict:
    """`copy` of a rendered design; a carousel's slides (<design>-01…) share the background of their design."""
    name = next((n for n in sorted(names, key=len, reverse=True) if stem == n or stem.startswith(f"{n}-")), stem)
    return {"revision": truth.of_design(project, name)}


def run_disenos(ctx: RunContext) -> list[dict]:
    from . import design_texts
    from .design import render_designs
    from .images import design_names, image_jobs, recompose

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    names = ctx.opts.plantillas or design_names(project)
    _check_designs(project, names)
    _design_texts(project, names, ctx.opts)
    design_texts.save(project, names)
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
        outs.append(describe_file(project.dir, png, "image", fmt=png.stem, copy=_design_copy(project, have, png.stem)))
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
    res = ads.build_ads(project, plats, objective, n, log=ctx.log, promo=ctx.opts.promocion or "",
                        fresh=ctx.opts.textos_nuevos)
    outs = []
    for platform, r in res.items():
        rows = ad_copy_rows(Path(r["csv"]))
        for f in r["files"]:
            row = rows.get(Path(f).name)
            fmt = Path(f).stem.rsplit("-", 1)[0] if row else Path(f).stem
            if row:                                  # without a row it is a logo, not a picture of the product
                row = {**row, "revision": truth.of_design(project, ads.background_source(project, fmt))}
            outs.append(describe_file(project.dir, f, "image", platform, fmt, row))
        outs.append(describe_file(project.dir, r["csv"], "csv", platform, "textos"))
        outs.append(describe_file(project.dir, r["zip"], "zip", platform, f"anuncios-{platform}"))
    return outs


def run_video_anuncio(ctx: RunContext) -> list[dict]:
    from . import video_ad

    vp = _variant_project(ctx.ws, (ctx.account_id, ctx.product_id))
    base = ctx.ws.load(ctx.account_id, ctx.product_id)       # its photos are the takes when there is no commercial yet
    out = video_ad.make_video_ad(vp, ctx.opts.objetivo or None, _video_seconds(ctx.opts), log=ctx.log,
                                 hook=ctx.opts.gancho, photos_from=base)
    return [describe_file(vp.dir, out, "video", fmt="video-anuncio-9x16",
                          copy={"revision": video_ad.ad_revision(vp, base)})]


def run_comercial(ctx: RunContext) -> list[dict]:
    from .assemble import assemble
    from .pipeline import generate, load_state, match_shots, preview_files, selected_clips

    base = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    outs = []
    for p in _comercial_projects(ctx.ws, base, ctx.opts.calidad, ctx.opts.cine):
        ctx.check_cancel()
        client = ctx.client()
        if ctx.opts.vista_previa:               # cuadros de inicio y fin para aprobar antes de pagar el video
            generate(p, client, only=ctx.opts.tomas or None, budget=load_state(p).spent + ctx.budget_left(),
                     log=ctx.log, preview=True)
            prefix = f"{p.variant}-" if p.variant else ""
            frames = preview_files(p, match_shots(p, ctx.opts.tomas or None))
            if not frames:
                raise ServiceError("motor_error", "No se pudo preparar ningún cuadro; intenta de nuevo")
            # these frames carry the real cut-out (preview only exists for the qualities that start from it)
            outs.extend(describe_file(p.dir, f, "image", fmt=f"{prefix}{name}",
                                      copy={"revision": truth.revision(truth.REAL, None)}) for name, f in frames)
            continue
        generate(p, client, only=ctx.opts.tomas or None, budget=load_state(p).spent + ctx.budget_left(), log=ctx.log)
        ctx.check_cancel()
        clips = selected_clips(p, p.tier)
        if not clips:
            raise ServiceError("motor_error", "Ninguna toma del comercial quedó lista; intenta de nuevo")
        final = assemble(p, clips, p.output_dir / p.tier / "final.mp4", log=ctx.log)
        prefix = f"{p.variant}-" if p.variant else ""
        for c in clips:
            outs.append(describe_file(p.dir, c, "video", fmt=f"{prefix}toma-{c.stem.split('_t')[0]}",
                                      copy={"revision": truth.of_clips(p, [c])}))
        outs.append(describe_file(p.dir, final, "video", fmt=f"{prefix}comercial",
                                  copy={"revision": truth.of_clips(p, clips)}))
    return outs


# ============================================================================ image studio runners
def run_ideas(ctx: RunContext) -> list[dict]:
    from . import studio

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    ctx.log(f"▶ Preparando {ctx.opts.cantidad} idea(s) para el producto …")
    ideas = _studio(studio.make_ideas, project, ctx.opts.cantidad, ctx.opts.tema or "")
    path = studio.save_ideas(project, ctx.job["job_id"], ideas)
    ctx.log(f"✓ {len(ideas)} idea(s) listas para elegir")
    return [describe_file(project.dir, path, "json", fmt="ideas")]


def _run_studio_images(ctx: RunContext, project, jobs: list[dict], label: str) -> list[dict]:
    from . import studio
    from .images import generate_images, images_state, selected_image

    brief = str(project.data.get("brief") or "")
    look = project.data.get("look")
    jobs = [{**j, "brief": brief, "look": look} for j in jobs]   # editing one later keeps the brief and style it was made with
    studio.save_jobs(project, jobs, ctx.log)
    if _image_todo(project, jobs):
        client = ctx.client()
        generate_images(project, client, only=[j["id"] for j in jobs], designs=[], include_set=False,
                        extra_jobs=jobs, budget=images_state(project).spent + ctx.budget_left(), log=ctx.log)
    else:
        ctx.log(f"▶ Esas {label} ya existen: no se cobra nada")
    outs = []
    for j in jobs:
        img = selected_image(project, j["id"])
        if img:
            outs.append(describe_file(project.dir, img, "image", fmt=j["id"],
                                      copy={"revision": truth.of_image(project, j["id"])}))
    if not outs:
        raise ServiceError("motor_error", f"Ninguna de las {label} quedó lista; intenta de nuevo")
    return outs


def run_variaciones(ctx: RunContext) -> list[dict]:
    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    _, jobs = _variation_setup(project, ctx.opts, "var", "", ctx.job["job_id"])
    return _run_studio_images(ctx, project, jobs, "variaciones")


def run_clonar(ctx: RunContext) -> list[dict]:
    project = with_models(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    with_look(project, ctx.opts)                     # copia el estilo de la referencia, pero en el estilo visual pedido
    _, jobs, _ = _clone_setup(ctx.ws, project, ctx.opts, ctx.job["job_id"], log=ctx.log)
    return _run_studio_images(ctx, project, jobs, "imágenes con ese estilo")


def run_traducir(ctx: RunContext) -> list[dict]:
    from . import studio
    from .design import render_designs

    project = ctx.ws.load(ctx.account_id, ctx.product_id)
    lang = _studio(studio.check_language, project, ctx.opts.idioma)
    names = [d for d in _studio_designs(project, ctx.opts.plantillas) if _has_background(project, d)]
    if not names:
        raise ServiceError("invalid", "Todavía no hay diseños que traducir: genéralos primero")
    ctx.log(f"▶ Traduciendo {len(names)} diseño(s) a {studio.languages(project)[lang]} (sin costo de Higgsfield) …")
    _studio(studio.translate_project_copy, project, names, lang, log=ctx.log)
    paths = render_designs(project, names, log=ctx.log, out_dir=project.output_dir / "traducciones" / lang)
    return [describe_file(project.dir, png, "image", fmt=f"{png.stem}-{lang}",
                          copy=_design_copy(project, names, png.stem)) for png in paths]


def run_editar(ctx: RunContext) -> list[dict]:
    from . import studio
    from .design import background_id, design_overrides, render_designs, resolve_copy
    from .images import edit_image, images_state, selected_image

    project = ctx.ws.load(ctx.account_id, ctx.product_id)
    design, job = _edit_target(project, ctx.opts.pieza)
    _keep_look(project, job)
    current = {**resolve_copy(project, images_state(project)), **(design_overrides(project, design).get("copy") or {})} \
        if design else {}
    plan = _studio(studio.plan_edit, project, bool(design), current, ctx.opts.instruccion)
    changed = False
    if design:
        refused = studio.apply_design_edit(project, design, plan["texto"], plan["color_titulo"])
        for key in refused:
            ctx.log(f"ⓘ No cambié «{key}»: trae cifras que no están en los datos del producto (cámbialas en el producto)")
        changed = bool(set(plan["texto"]) - set(refused) or plan["color_titulo"])
        if changed:
            ctx.log("✓ Textos o colores cambiados (gratis)")
    if plan["escena"]:
        if not job:
            ctx.log("ⓘ Este diseño usa tu propia foto de fondo: la escena no se puede cambiar con IA")
        else:
            from .brief import ensure_direction

            target = background_id(project, design) if design else job["id"]
            if not design and job.get("role") == "studio":
                project.data["brief"] = job.get("brief") or ""
            ensure_direction(project, ctx.log)
            budget = images_state(project).spent + ctx.budget_left()
            edit_image(project, ctx.client(), target, plan["escena"], log=ctx.log, budget=budget)
            changed = True
    if not changed:
        raise ServiceError("invalid", "No entendí qué cambiar; dilo de otra forma, por ejemplo: «cambia el título a "
                                      "Nueva colección» o «fondo de mármol blanco»")
    ctx.check_cancel()
    if design:
        return [describe_file(project.dir, p, "image", fmt=p.stem, copy=_design_copy(project, [design], p.stem))
                for p in render_designs(project, [design], log=ctx.log)]
    img = selected_image(project, job["id"])
    return [describe_file(project.dir, img, "image", fmt=job["id"], copy={"revision": truth.of_image(project, job["id"])})]


RUNNERS = {"marca": run_marca, "recorte": run_recorte, "imagenes": run_imagenes, "disenos": run_disenos,
           "anuncios": run_anuncios, "video_anuncio": run_video_anuncio, "comercial": run_comercial,
           "ideas": run_ideas, "variaciones": run_variaciones, "clonar": run_clonar, "traducir": run_traducir,
           "editar": run_editar}
def _run_video_studio(kind: str):
    def run_fn(ctx: RunContext) -> list[dict]:
        from . import video_studio

        return video_studio.run(kind, ctx)
    return run_fn


VIDEO_STUDIO = ("video_ideas", "video_guion", "video_presentador", "video_clonar", "video_variaciones", "video_traducir")
ESTIMATORS.update({k: _est_video_studio(k) for k in VIDEO_STUDIO})
RUNNERS.update({k: _run_video_studio(k) for k in VIDEO_STUDIO})


# ============================================================================ tools on an existing video
def _est_video_tool(kind: str):
    def est(ws, project, opts, e: Estimate) -> None:
        from . import video_tools

        video_tools.estimate(project, ws, kind, opts, e)
    return est


def _run_video_tool(kind: str):
    def run(ctx: RunContext) -> list[dict]:
        from . import video_tools

        return video_tools.run(kind, ctx)
    return run


def _est_conceptos(ws, project, opts, e: Estimate) -> None:
    from . import ads_studio

    ads_studio.estimate(project, opts, e)


def _run_conceptos(ctx: RunContext) -> list[dict]:
    from . import ads_studio

    return ads_studio.run(ctx)


ESTIMATORS["conceptos"], RUNNERS["conceptos"] = _est_conceptos, _run_conceptos
VIDEO_TOOLS = ("video_corregir", "video_alargar", "video_cambiar_producto", "video_mover", "video_estilo")
ESTIMATORS.update({k: _est_video_tool(k) for k in VIDEO_TOOLS})
RUNNERS.update({k: _run_video_tool(k) for k in VIDEO_TOOLS})


# ============================================================================ Marketing Studio and AI Influencer
def _est_marketing(kind: str):
    def est(ws, project, opts, e: Estimate) -> None:
        from . import marketing_studio

        marketing_studio.estimate(project, kind, opts, e)
    return est


def _run_marketing(kind: str):
    def run(ctx: RunContext) -> list[dict]:
        from . import marketing_studio

        return marketing_studio.run(kind, ctx)
    return run


def _est_personaje(ws, project, opts, e: Estimate) -> None:
    from . import ai_influencer

    ai_influencer.estimate(project, opts, e)


def _run_personaje(ctx: RunContext) -> list[dict]:
    from . import ai_influencer

    return ai_influencer.run(ctx)


MARKETING_KINDS = ("fotos_estudio", "marketplace", "anuncios_graficos")
ESTIMATORS.update({k: _est_marketing(k) for k in MARKETING_KINDS})
RUNNERS.update({k: _run_marketing(k) for k in MARKETING_KINDS})
ESTIMATORS["personaje"], RUNNERS["personaje"] = _est_personaje, _run_personaje
