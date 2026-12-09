"""Vidios web app: promotional images and designs from the browser.

Runs only on your computer (127.0.0.1). Higgsfield/Claude keys are read from .env on the server and never reach the
page. Long jobs (generate, edit, re-typeset) run in a background thread; the page polls their log.

    python -m vidios app            # http://127.0.0.1:8765
"""


import re
import shutil
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any

import yaml

from . import config as cfg
from . import prompts

WEB_DIR = Path(__file__).parent / "web"
SERVABLE = ("output", "refs", "brand")          # only these folders of a project can be downloaded

# ----------------------------------------------------------------------------- jobs


class AppError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status, self.message = status, message


def friendly(exc: Exception) -> str:
    text = str(exc) or exc.__class__.__name__
    return text if len(text) < 600 else text[:600] + "…"


class Jobs:
    """Background jobs with a log. One running job per project (two runs must not write the same state)."""

    def __init__(self) -> None:
        self.items: dict[str, dict] = {}
        self.busy: dict[str, str] = {}
        self.lock = threading.Lock()

    def start(self, project: str, kind: str, fn, *args) -> dict:
        with self.lock:
            running = self.busy.get(project)
            if running and self.items[running]["status"] == "running":
                raise AppError(409, "Ya hay un trabajo corriendo en este proyecto; espera a que termine.")
            job = {"id": uuid.uuid4().hex[:12], "project": project, "kind": kind, "status": "running",
                   "log": [], "result": None, "started": time.time()}
            self.items[job["id"]] = job
            self.busy[project] = job["id"]

        def run() -> None:
            try:
                job["result"] = fn(job["log"].append, *args)
                job["status"] = "done"
            except Exception as exc:  # shown to the user, never crashes the server
                job["log"].append(f"✗ {friendly(exc)}")
                job["trace"] = traceback.format_exc(limit=4)
                job["status"] = "error"

        threading.Thread(target=run, daemon=True).start()
        return job


# ----------------------------------------------------------------------------- project helpers


def _project_dir(name: str) -> Path:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,80}", name or ""):
        raise AppError(400, "Nombre de proyecto inválido")
    pdir = cfg.PROJECTS_DIR / name
    if not (pdir / "project.yaml").exists():
        raise AppError(404, f"No existe el proyecto '{name}'")
    return pdir


def _load(name: str, variant: str | None = None, models: dict | None = None):
    """Load a project; models = {"scene": key, "photo": key} picks the Higgsfield models for this run only."""
    _project_dir(name)
    try:
        if not variant:  # a project with variants opens on the first one (the UI selects it too)
            names = cfg.variant_names(cfg.load_project(name).data)
            variant = names[0] if names else None
        p = cfg.load_project(name, None, variant or None)
    except cfg.ConfigError as exc:
        raise AppError(400, str(exc)) from exc
    available = p.settings.get("image_models") or {}
    for field, key, use in (("scene_model", (models or {}).get("scene"), "escena"),
                            ("image_model", (models or {}).get("photo"), "foto")):
        if key:
            if key not in available or use not in (available[key].get("uses") or []):
                raise AppError(400, f"Modelo de Higgsfield no válido para {use}: {key}")
            p.data[field] = key
    return p


def _models(b: dict) -> dict:
    return {"scene": b.get("modelo_escena") or None, "photo": b.get("modelo_foto") or None}


def _url(project, path: Path) -> str:
    rel = path.resolve().relative_to(project.dir.resolve()).as_posix()
    return f"/archivos/{project.name}/{rel}?v={int(path.stat().st_mtime)}"


def _group(name: str, tpl: dict | None = None) -> str:
    if tpl and tpl.get("group"):
        return str(tpl["group"])
    if name.startswith(("ad-", "google-")) or name == "banner":
        return "Anuncios"
    if name == "oferta":
        return "Promoción"
    return "Redes"


KIND_LABELS = {"logo": "Tu logo", "logo2": "Segundo logo", "logos": "Logos de financieras", "brand": "Nombre de marca",
               "title": "Título / frase", "model": "Modelo", "subtitle": "Subtítulo", "cta": "Botón",
               "price": "Precio", "price_before": "Precio antes", "price_label": "Etiqueta del precio",
               "discount": "Sello de descuento", "tag": "Etiqueta", "deadline": "Vigencia", "tagline": "Frase corta",
               "specs": "Especificaciones", "offer_box": "Sello de financiamiento", "legal": "Letra pequeña",
               "footer": "Sucursales", "line": "Línea indicadora", "text": "Textos fijos"}


def _kinds(tpl: dict) -> list[dict]:
    seen = []
    for el in list(tpl.get("elements") or []) + [e for sl in tpl.get("slides") or [] for e in sl.get("elements") or []]:
        k = el.get("kind")
        if k and k not in [x["id"] for x in seen]:
            seen.append({"id": k, "label": KIND_LABELS.get(k, k)})
    return seen


def templates() -> list[dict]:
    out = []
    for name in sorted(cfg.list_named("designs")):
        tpl = cfg.load_named("designs", name)
        out.append({"id": name, "label": tpl.get("label", name), "size": tpl.get("size"),
                    "slides": len(tpl.get("slides") or []) or 1, "group": _group(name, tpl),
                    "own_photo": bool((tpl.get("background") or {}).get("user_photo")),
                    "style": tpl.get("style_override") or "", "kinds": _kinds(tpl),
                    "has_product": bool((tpl.get("background") or {}).get("product_box"))})
    return out


def options() -> dict:
    settings = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")
    subjects = {k: cfg.load_named("subjects", k).get("label", k) for k in cfg.list_named("subjects")}
    models = settings.get("image_models") or {}

    def pick(use: str) -> list[dict]:
        return [{"id": k, "label": v.get("label", k), "usd": float(v.get("price_per_image_usd", 0)),
                 "verified": bool(v.get("verified"))} for k, v in models.items() if use in (v.get("uses") or [])]

    styles = {k: cfg.load_named("styles", k).get("label", k) for k in cfg.list_named("styles")}
    return {"subjects": subjects, "templates": templates(), "styles": styles,
            "title_fonts": {"display": "Póster condensada (Anton)", "wide": "Ancha gruesa (Archivo Black)",
                            "italic": "Itálica deportiva (Barlow)", "bold": "Limpia (Barlow Bold)"},
            "scene_models": pick("escena"), "photo_models": pick("foto"),
            "default_scene_model": settings.get("default_scene_model"),
            "default_photo_model": settings.get("default_image_model"),
            "default_templates": (settings.get("designs") or {}).get("templates", []),
            "images_max_usd": float((settings.get("images") or {}).get("max_usd", 5)),
            **_ads_options(settings)}


AD_PLATFORM_LABELS = {"meta": "Meta (Facebook e Instagram)", "tiktok": "TikTok", "google": "Google"}
AD_OBJECTIVE_LABELS = {"whatsapp": "Mensajes por WhatsApp", "formulario": "Formulario de contacto",
                       "visita": "Visitas a la tienda", "sitio": "Visitas al sitio"}


def _ads_options(settings: dict) -> dict:
    ads_s = settings.get("ads") or {}
    plats = list((ads_s.get("platforms") or {}).keys()) or ["meta", "tiktok", "google"]
    objs = list((ads_s.get("objectives") or {}).keys()) or ["whatsapp"]
    return {"ad_platforms": [{"id": k, "label": AD_PLATFORM_LABELS.get(k, k)} for k in plats],
            "ad_objectives": [{"id": k, "label": AD_OBJECTIVE_LABELS.get(k, k),
                               "cta": str(((ads_s.get("objectives") or {}).get(k) or {}).get("cta") or "")} for k in objs],
            "ad_default_objective": ads_s.get("default_objective") or objs[0],
            "ad_variants": int(ads_s.get("variants", 1)), "ad_max_variants": int(ads_s.get("app_max_variants", 5)),
            "video_ad_seconds": float((settings.get("video_ad") or {}).get("duration", 15))}


def status() -> dict:
    import os

    from .higgsfield import HiggsfieldError, credentials_from_env

    try:
        credentials_from_env()
        hf = True
    except HiggsfieldError:
        hf = False
    return {"higgsfield": hf, "claude": bool(os.getenv("ANTHROPIC_API_KEY"))}   # booleans only, never the keys


def list_projects() -> list[dict]:
    out = []
    root = cfg.PROJECTS_DIR
    for pdir in sorted(root.iterdir() if root.exists() else [], key=lambda p: p.stat().st_mtime, reverse=True):
        if pdir.name.startswith(".") or not (pdir / "project.yaml").exists():
            continue
        try:
            p = cfg.load_project(pdir.name)
        except Exception:
            continue
        thumb = next(iter(p.references), None)
        out.append({"name": p.name, "type": p.subject_type, "photos": len(p.references),
                    "variants": cfg.variant_names(p.data), "thumb": _url(p, thumb) if thumb else None})
    return out


def project_detail(name: str, variant: str | None = None) -> dict:
    from .images import all_design_names, image_jobs, images_state, selected_take

    p = _load(name, variant)
    state = images_state(p)
    ddir = p.output_dir / "designs"
    designs = []
    for png in sorted(ddir.glob("*.png")) if ddir.exists() else []:
        ed = ddir / "editable" / png.stem

        def opt(f: Path) -> str | None:
            return _url(p, f) if f.exists() else None

        from .design import background_id

        base = next((n for n in sorted(cfg.list_named("designs", p.dir), key=len, reverse=True)
                     if png.stem == n or re.fullmatch(rf"{re.escape(n)}-\d\d", png.stem)), png.stem)
        designs.append({"id": png.stem, "template": base, "background": background_id(p, base),
                        "png": _url(p, png), "jpg": opt(png.with_suffix(".jpg")),
                        "editor": opt(ed / "editor.html"), "psd": opt(ed / f"{png.stem}.psd"),
                        "svg": opt(ed / f"{png.stem}.svg")})
    images = []
    for job in image_jobs(p, None, all_design_names(p), True):
        take = selected_take(p, job["id"])
        if not take or not take.get("file") or not (p.dir / take["file"]).exists():
            continue
        ed = p.dir / take["editable"] if take.get("editable") else None
        images.append({"id": job["id"], "name": job.get("name", job["id"]), "png": _url(p, p.dir / take["file"]),
                       "editor": _url(p, ed / "editor.html") if ed and (ed / "editor.html").exists() else None,
                       "faithful": bool(take.get("composite")), "edits": take.get("edits") or [],
                       "background": job["id"].startswith("fondo-")})
    return {"name": p.name, "variant": p.variant, "variants": cfg.variant_names(p.data), "type": p.subject_type,
            "noun": prompts.noun_of(p), "photos": [_url(p, r) for r in p.references],
            "brand": p.data.get("brand") or {}, "copy": p.data.get("copy") or {},
            "assets": {k: _url(p, f) for k, f in _brand_files(p).items()},
            "design_overrides": p.data.get("design_overrides") or {},
            "spent": round(state.spent, 4), "designs": designs, "images": images, **_phase1_detail(p)}


def _phase1_detail(p) -> dict:
    """Brand it inherits from, cut-out review, finished takes, ad packs and video ads of a product."""
    from .cutout_batch import load_review, review_of
    from .pipeline import selected_clips

    marca = None
    slug = str(p.data.get("marca") or "")
    if slug:
        from . import brand_dna, brand_edit

        marca = {"slug": slug, "name": slug, "unconfirmed": 0}
        try:
            data = brand_edit._read(slug)
            confirmed = data.get("confirmed") or {}
            empty = set(brand_dna.empty_fields(data))
            marca["name"] = data.get("name") or slug
            marca["unconfirmed"] = sum(1 for f in brand_dna.FIELDS if not confirmed.get(f) and f not in empty)
        except Exception:
            pass
    review = review_of(p) if load_review(p.dir) is not None else None
    try:
        has_takes = bool(selected_clips(p))
    except Exception:
        has_takes = False
    root = p.output_dir / "anuncios"
    ads_out = {}
    for plat in sorted(d.name for d in root.iterdir() if d.is_dir() and d.name != "video") if root.exists() else []:
        files = sorted((root / plat).glob("*.jpg"))
        z, csv = root / f"anuncios-{plat}.zip", root / plat / "textos.csv"
        ads_out[plat] = {"images": [{"name": f.stem, "url": _url(p, f)} for f in files],
                         "zip": _url(p, z) if z.exists() else None, "csv": _url(p, csv) if csv.exists() else None}
    vids = sorted((root / "video").glob("*.mp4")) if (root / "video").exists() else []
    return {"marca": marca, "cutout_review": review, "has_takes": has_takes, "ads": ads_out,
            "video_ads": [{"name": v.name, "url": _url(p, v)} for v in vids]}


def _brand_files(p) -> dict:
    out = {}
    bdir = p.dir / "brand"
    for stem in ("logo", "logo2", "fachada"):
        hit = next(iter(sorted(bdir.glob(f"{stem}.*"))), None) if bdir.exists() else None
        if hit:
            out[stem] = hit
    for i, rel in enumerate((p.data.get("brand") or {}).get("partner_logos") or []):
        if (p.dir / rel).exists():
            out[f"aliado{i + 1}"] = p.dir / rel
    return out


def _is_hex(val: Any) -> bool:
    return isinstance(val, str) and bool(re.fullmatch(r"#[0-9a-fA-F]{6}", val))


def save_project(name: str, body: dict) -> dict:
    """Update only brand and copy in project.yaml; every other key stays as it was."""
    from .cli import HEADER, _write_project

    pdir = _project_dir(name)
    data = yaml.safe_load((pdir / "project.yaml").read_text(encoding="utf-8")) or {}
    given_brand = body.get("brand") or {}
    brand = {**(data.get("brand") or {})}
    if "name" in given_brand:
        brand["name"] = str(given_brand["name"] or "").strip()
    colors = {**(brand.get("colors") or {})}
    for key, val in (given_brand.get("colors") or {}).items():
        if key in ("primary", "on_primary", "accent", "on_accent", "text", "muted") and _is_hex(val):
            colors[key] = val
    brand["colors"] = colors
    data["brand"] = brand
    given_copy = body.get("copy") or {}
    copy = {**(data.get("copy") or {})}
    for key in ("title", "subtitle", "cta", "price", "price_before", "discount", "deadline", "tag", "language",
                "model", "tagline", "price_label", "footer", "legal", "finance_label", "finance_value", "finance_term"):
        if key in given_copy:
            copy[key] = str(given_copy[key] or "").strip()
    if "specs" in given_copy:      # only what you write: specs are never invented
        copy["specs"] = [{"label": str(r.get("label", "")).strip()[:40], "value": str(r.get("value", "")).strip()[:30]}
                         for r in given_copy["specs"] or [] if isinstance(r, dict) and str(r.get("value", "")).strip()][:8]
    if "slides" in given_copy:
        copy["slides"] = [{"title": str(s.get("title", "")).strip(), "subtitle": str(s.get("subtitle", "")).strip()}
                          for s in given_copy["slides"] or [] if isinstance(s, dict)]
    data["copy"] = copy
    if "design_overrides" in body:
        data["design_overrides"] = _clean_overrides(body.get("design_overrides") or {}, data.get("design_overrides") or {})
    _write_project(pdir, data, HEADER)
    return project_detail(name)


def _clean_overrides(given: dict, current: dict) -> dict:
    """Only known, safe settings get into project.yaml (the page can't write arbitrary template keys)."""
    styles, designs = set(cfg.list_named("styles")), set(cfg.list_named("designs"))
    out = {k: v for k, v in current.items() if k in designs}
    for name, ov in given.items():
        if name not in designs or not isinstance(ov, dict):
            continue
        clean: dict = {}
        if ov.get("style") in styles:
            clean["style"] = ov["style"]
        if ov.get("title_font") in ("display", "wide", "italic", "bold", "regular"):
            clean["title_font"] = ov["title_font"]
        tc = ov.get("title_color")
        if tc in ("text", "accent", "primary", "dark", "muted") or _is_hex(tc):
            clean["title_color"] = tc
        try:
            scale = float(ov.get("product_scale") or 1)
            if abs(scale - 1) > 0.005:
                clean["product_scale"] = round(min(1.6, max(0.6, scale)), 3)
            dy = float((ov.get("product_shift") or [0, 0])[1])
            if abs(dy) > 0.001:
                clean["product_shift"] = [0, round(min(0.2, max(-0.2, dy)), 3)]
        except (TypeError, ValueError, IndexError):
            pass
        hide = [k for k in ov.get("hide") or [] if isinstance(k, str) and k in KIND_LABELS]
        if hide:
            clean["hide"] = hide
        if clean:
            out[name] = clean
        else:
            out.pop(name, None)
    return out


def _check_templates(designs: list[str]) -> None:
    bad = [d for d in designs if d not in set(cfg.list_named("designs"))]
    if bad:
        raise AppError(400, f"Plantilla desconocida: {', '.join(bad)}")


def estimate(name: str, variant: str | None, designs: list[str], photos: bool, models: dict | None = None) -> dict:
    """Cost of what is still missing: images already generated are never charged again."""
    from .images import image_jobs, images_state, job_mode

    p = _load(name, variant, models)
    _check_templates(designs)
    state = images_state(p)
    _, gen = prompts.image_model(p)
    _, scene = prompts.scene_model(p)
    todo, total = [], 0.0
    for j in image_jobs(p, None, designs, photos):
        if any(t.get("status") == "completed" for t in state.shot(j["id"])["takes"]):
            continue
        todo.append(j["id"])
        total += float((scene if job_mode(p, j) == "composite" else gen).get("price_per_image_usd", 0))
    retries = int((p.settings.get("qc") or {}).get("max_retries", 1))
    return {"jobs": todo, "usd": round(total, 2), "worst_usd": round(total * (1 + retries), 2),
            "spent": round(state.spent, 2)}


# ----------------------------------------------------------------------------- job bodies (run in a thread)


def _client():
    from .higgsfield import HiggsfieldClient

    return HiggsfieldClient()


def job_generate(log, name: str, variant: str | None, designs: list[str], photos: bool, budget: float | None,
                 models: dict | None = None):
    from .design import render_designs
    from .images import generate_images

    p = _load(name, variant, models)
    log(f"▶ Higgsfield: escenas con {p.data.get('scene_model') or p.settings.get('default_scene_model')}, "
        f"fotos con {p.data.get('image_model') or p.settings.get('default_image_model')}")
    client = _client()
    try:
        generate_images(p, client, designs=designs, include_set=photos, budget=budget, log=log)
    finally:
        client.close()
    paths = render_designs(p, designs, log=log) if designs else []
    log(f"✓ Listo: {len(paths)} diseño(s)")
    return {"designs": len(paths)}


def _has_background(p, design: str) -> bool:
    from .images import selected_image, user_background

    if user_background(p, cfg.load_named("designs", design, p.dir)):
        return True                                     # your own storefront photo
    from .design import background_id

    return bool(selected_image(p, background_id(p, design)) or selected_image(p, "01-hero"))


def job_retext(log, name: str, variant: str | None, designs: list[str]):
    """Free: re-typeset designs (new texts, colors, logo) over the backgrounds already generated."""
    from .design import render_designs
    from .images import recompose

    p = _load(name, variant)
    recompose(p, log=log)
    have = [d for d in designs if _has_background(p, d)]
    paths = render_designs(p, have, log=log) if have else []
    missing = sorted(set(designs) - set(have))
    if missing:
        log(f"ⓘ Sin fondo todavía (genéralos primero): {', '.join(missing)}")
    log(f"✓ {len(paths)} diseño(s) actualizados sin costo")
    return {"designs": len(paths)}


def job_edit(log, name: str, variant: str | None, image: str, instruction: str, models: dict | None = None):
    from .design import render_designs
    from .images import edit_image

    p = _load(name, variant, models)
    client = _client()
    try:
        take = edit_image(p, client, image, instruction, log=log)
    finally:
        client.close()
    from .design import design_of_background

    name = design_of_background(p, image)
    if name:
        render_designs(p, [name], log=log)
    return {"file": take.get("file")}


def job_check(log, name: str | None, probe: bool):
    from . import doctor

    from .higgsfield import HiggsfieldError

    try:
        client = _client()
    except HiggsfieldError:
        client = None                                   # no keys: doctor reports it without connecting
    try:
        report = doctor.run(name, probe, False, log=log, client=client)
    finally:
        if client is not None:
            client.close()
    return {"blocking": len(report.blocking)}


# ----------------------------------------------------------------------------- brands (marcas/<slug>/)


def _brand_slug(slug: str) -> Path:
    from . import brand_edit

    try:
        bdir = brand_edit.brand_dir(slug)
    except brand_edit.BrandEditError as exc:
        raise AppError(400, str(exc)) from exc
    if not (bdir / "brand.yaml").exists():
        raise AppError(404, f"No existe la marca '{slug}'")
    return bdir


def _brand_logo_url(slug: str, bdir: Path, data: dict) -> str | None:
    rel = str(data.get("logo") or "")
    target = (bdir / rel).resolve() if rel else None
    if not target or not target.is_file() or not target.is_relative_to((bdir / "brand").resolve()):
        return None
    return f"/archivos-marca/{slug}/{target.name}?v={int(target.stat().st_mtime)}"


def list_brands() -> list[dict]:
    from . import brand_edit

    root = cfg.BRANDS_DIR
    out = []
    dirs = [d for d in (root.iterdir() if root.exists() else []) if (d / "brand.yaml").exists()]
    for bdir in sorted(dirs, key=lambda d: (d / "brand.yaml").stat().st_mtime, reverse=True):
        if not brand_edit.SLUG_RE.fullmatch(bdir.name):
            continue
        try:
            data = yaml.safe_load((bdir / "brand.yaml").read_text(encoding="utf-8")) or {}
        except Exception:
            continue
        done, total = brand_edit.counts(data)
        out.append({"slug": bdir.name, "name": data.get("name") or bdir.name, "website": data.get("website") or "",
                    "logo": _brand_logo_url(bdir.name, bdir, data),
                    "products": int((data.get("shopify") or {}).get("products") or 0),
                    "confirmed": done, "total": total, "extracted_at": str(data.get("extracted_at") or "")})
    return out


def brand_detail(slug: str) -> dict:
    from . import brand_dna, brand_edit

    bdir = _brand_slug(slug)
    data = brand_edit._read(slug)
    done, total = brand_edit.counts(data)
    return {"slug": slug, "name": data.get("name") or slug, "website": data.get("website") or "",
            "logo": _brand_logo_url(slug, bdir, data), "palette": data.get("palette") or [],
            "shopify": data.get("shopify") or {}, "extracted_at": str(data.get("extracted_at") or ""),
            "fields": brand_edit.field_view(data), "order": list(brand_dna.FIELDS),
            "empty": brand_dna.empty_fields(data), "groups": [{"id": g, "label": lb} for g, lb in brand_edit.GROUPS],
            "confirmed": done, "total": total}


def _brand_url(url: str) -> str:
    from urllib.parse import urlparse

    from . import brand_dna

    url = brand_dna.normalize_url(str(url or ""))
    p = urlparse(url)
    if p.scheme not in ("http", "https") or "." not in p.netloc or len(url) > 500 or " " in url:
        raise AppError(400, "Pega el link completo del sitio o tienda (p. ej. https://mitienda.com)")
    return url


def job_brand(log, url: str, slug: str):
    from . import brand_dna

    log(f"▶ Leyendo {url} …")
    bdir = brand_dna.build_brand(url, name=slug, log=log)
    for line in brand_dna.summary(bdir)[:-1]:
        log(line)
    log("✓ Listo: revisa y confirma cada dato")
    return {"slug": bdir.name}


# ----------------------------------------------------------------------------- catálogo (Fase 1 · punto 4)


def _file_url(name: str, pdir: Path, rel: str) -> str | None:
    """URL through /archivos/ only for files inside refs/ or output/ of the project."""
    if not rel:
        return None
    target = (pdir / rel).resolve()
    root = pdir.resolve()
    if not target.is_file() or not target.is_relative_to(root) or target.relative_to(root).parts[0] not in SERVABLE:
        return None
    return f"/archivos/{name}/{target.relative_to(root).as_posix()}?v={int(target.stat().st_mtime)}"


def _catalog_key(slug: str) -> str:
    return f"catalogo:{slug}"


def catalog_grid(slug: str, jobs: Jobs | None = None) -> dict:
    """One card per product: photo/cut-out, title, price exactly as stored, review state and the photos."""
    from . import catalog
    from .cutout_batch import review_of

    _brand_slug(slug)
    running = None
    if jobs:
        jid = jobs.busy.get(_catalog_key(slug))
        if jid and jobs.items[jid]["status"] == "running":
            running = {"id": jid, "kind": jobs.items[jid]["kind"]}
    items = []
    for it in catalog.list_products(slug):
        name = it["project"]
        pdir = cfg.PROJECTS_DIR / name
        try:
            p = cfg.load_project(name)
            rev = review_of(p)
            refs = [{"path": _rel_to(pdir, r), "url": _file_url(name, pdir, _rel_to(pdir, r))} for r in p.references]
        except Exception as exc:   # a broken product never hides the rest of the catalog
            rev = {"state": "error", "error": friendly(exc), "hero_ref": "", "file": "", "approved": None}
            refs = []
        items.append({"project": name, "title": it["title"], "price": it["price"], "price_before": it["price_before"],
                      "subject_type": it["subject_type"], "url": it["url"], "state": rev["state"],
                      "error": rev.get("error") or "", "hero_ref": rev.get("hero_ref") or "",
                      "photo": _file_url(name, pdir, rev.get("hero_ref") or ""),
                      "cutout": _file_url(name, pdir, rev.get("file") or "") if rev["state"] != "pending" else None,
                      "plainness": rev.get("plainness"), "fill": rev.get("fill"), "refs": [r for r in refs if r["url"]],
                      "outputs": it["outputs"]})
    return {"slug": slug, "items": items, "running": running}


def _rel_to(pdir: Path, path: Path) -> str:
    try:
        return path.resolve().relative_to(pdir.resolve()).as_posix()
    except ValueError:
        return ""


def job_import(log, slug: str, cut: bool):
    from . import catalog, cutout_batch

    names = catalog.import_products(slug, log=log)
    log(f"✓ {len(names)} producto(s) importados")
    if names and cut:
        cutout_batch.cut_all(slug, names, log=log)
    return {"projects": names}


def job_cut(log, slug: str, projects: list[str] | None, force: bool):
    from . import cutout_batch

    res = cutout_batch.cut_all(slug, projects, force, log=log)
    return {"ok": sum(1 for r in res if r.get("status") == "ok"), "total": len(res)}


def _brand_project(slug: str, name: str) -> Path:
    pdir = _project_dir(name)
    data = yaml.safe_load((pdir / "project.yaml").read_text(encoding="utf-8")) or {}
    if data.get("marca") != slug:
        raise AppError(400, f"El producto '{name}' no es de la marca '{slug}'")
    return pdir


def _ads_args(b: dict, p) -> tuple[list[str], str, int]:
    from . import ads

    try:
        plats = ads.platforms_of(p, [str(x) for x in (b.get("plataformas") or [])] or None)
        objective = ads.objective_of(p, str(b.get("objetivo") or "") or None)
    except ads.AdsError as exc:
        raise AppError(400, str(exc)) from exc
    cap = int(ads.ads_cfg(p).get("app_max_variants", 5))
    try:
        n = int(b.get("variantes") or ads.ads_cfg(p).get("variants", 1))
    except (TypeError, ValueError) as exc:
        raise AppError(400, "Número de variantes no válido") from exc
    return plats, objective, max(1, min(cap, n))


def _missing_ad_backgrounds(p, plats: list[str]) -> list[str]:
    """Design names whose background must be generated (spends); the rest is recomposed for free."""
    from . import ads
    from .cutout import CutoutError

    try:
        missing = ads.missing_backgrounds(p, plats)
    except CutoutError as exc:
        raise AppError(400, f"Modo fiel: {exc}") from exc
    needed = ads.backgrounds_needed(p, plats)
    srcs = {ads.background_source(p, f) for f in missing}
    return [d for d in needed if d in srcs]


def _cutout_gate(p, designs: list[str], photos: bool) -> None:
    """Fail before spending: a catalog product with its cut-out rejected/not approved can't use faithful mode."""
    from .cutout import CutoutError
    from .cutout_batch import load_review, require_approved
    from .images import image_jobs, images_state, job_mode

    if load_review(p.dir) is None:
        return
    state = images_state(p)
    todo = [j for j in image_jobs(p, None, designs, photos)
            if not any(t.get("status") == "completed" for t in state.shot(j["id"])["takes"])]
    if any(job_mode(p, j) == "composite" for j in todo):
        try:
            require_approved(p)
        except CutoutError as exc:
            raise AppError(400, f"Modo fiel: {exc}") from exc


def ads_estimate(name: str, b: dict) -> dict:
    p = _load(name, b.get("variante"), _models(b))
    plats, objective, n = _ads_args(b, p)
    designs = _missing_ad_backgrounds(p, plats)
    est = estimate(name, b.get("variante"), designs, False, _models(b)) if designs else \
        {"jobs": [], "usd": 0.0, "worst_usd": 0.0, "spent": 0.0}
    blocked = ""
    if designs:
        try:
            _cutout_gate(p, designs, False)
        except AppError as exc:                         # shown instead of the spend dialog
            blocked = exc.message
    return {**est, "blocked": blocked, "backgrounds": designs, "platforms": plats, "objective": objective, "variants": n,
            "free": not est["jobs"]}


def job_ads(log, name: str, variant: str | None, plats: list[str], objective: str, n: int, designs: list[str],
            budget: float | None, models: dict | None):
    from . import ads
    from .images import generate_images

    p = _load(name, variant, models)
    if designs:
        log(f"▶ Higgsfield: {len(designs)} fondo(s) nuevo(s): {', '.join(designs)}")
        client = _client()
        try:
            generate_images(p, client, designs=designs, include_set=False, budget=budget, log=log)
        finally:
            client.close()
    else:
        log("▶ Todos los fondos ya existen: se recomponen gratis")
    res = ads.build_ads(p, plats, objective, n, log=log)
    log(f"✓ Listo: {sum(len(r['files']) for r in res.values())} archivo(s) de anuncios")
    return {k: {"files": len(v["files"])} for k, v in res.items()}


def job_video_ad(log, name: str, variant: str | None, objective: str | None):
    from .video_ad import make_video_ad

    p = _load(name, variant)
    out = make_video_ad(p, objective, log=log)
    log(f"✓ Listo: {out.name}")
    return {"file": out.name}


# ----------------------------------------------------------------------------- app


def create_app():
    from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
    from fastapi.responses import FileResponse, HTMLResponse, JSONResponse

    app = FastAPI(title="Vidios", docs_url=None, redoc_url=None, openapi_url=None)
    jobs = Jobs()
    app.state.jobs = jobs

    @app.exception_handler(AppError)
    async def _app_error(_: Request, exc: AppError):
        return JSONResponse({"error": exc.message}, status_code=exc.status)

    @app.exception_handler(cfg.ConfigError)
    async def _cfg_error(_: Request, exc: Exception):
        return JSONResponse({"error": str(exc)}, status_code=400)

    @app.get("/", response_class=HTMLResponse)
    def index():
        return (WEB_DIR / "index.html").read_text(encoding="utf-8")

    @app.get("/api/estado")
    def api_status():
        return status()

    @app.get("/api/opciones")
    def api_options():
        return options()

    @app.get("/api/proyectos")
    def api_projects():
        return list_projects()

    @app.post("/api/proyectos")
    def api_create(fotos: list[UploadFile] = File(...), nombre: str = Form(""), tipo: str = Form(""),
                   marca: str = Form("")):
        from .cli import create_project

        marca = marca.strip()
        if marca:
            _brand_slug(marca)                         # validated slug of an existing brand (never a path)
        tmp = Path(tempfile.mkdtemp(prefix="vidios_up_"))
        try:
            files = []
            for i, up in enumerate(fotos):
                ext = Path(up.filename or "").suffix.lower()
                if ext not in cfg.IMAGE_EXTS:
                    raise AppError(400, f"{up.filename}: no es una imagen (jpg, png, webp, heic)")
                stem = re.sub(r"[^\w-]+", "-", Path(up.filename or "").stem)[:40].strip("-") or "foto"
                (tmp / f"{i:02d}").mkdir()
                dest = tmp / f"{i:02d}" / f"{stem}{ext}"       # keep the original name; one folder each avoids clashes
                with dest.open("wb") as fh:
                    shutil.copyfileobj(up.file, fh)
                files.append(dest)
            if not files:
                raise AppError(400, "Sube al menos una foto")
            logs: list[str] = []
            name = create_project(files, nombre.strip().lower() or None, tipo.strip() or None, "",
                                  n_variants=1, log=logs.append, marca=marca or None)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        return {"name": name, "log": logs}

    @app.get("/api/proyectos/{name}")
    def api_project(name: str, variante: str = ""):
        return project_detail(name, variante or None)

    @app.put("/api/proyectos/{name}")
    async def api_save(name: str, request: Request):
        return save_project(name, await request.json())

    @app.post("/api/proyectos/{name}/logo")
    def api_logo(name: str, logo: UploadFile = File(...), tipo: str = Form("logo")):
        """tipo: logo (tuyo) · logo2 (marca de la moto / distribuidor) · aliado (financieras, se acumulan) ·
        fachada (foto real de tu agencia para la plantilla 'agencia') · quitar-aliados."""
        from .cli import HEADER, _write_project

        pdir = _project_dir(name)
        if tipo not in ("logo", "logo2", "aliado", "fachada"):
            raise AppError(400, "Tipo de archivo de marca no válido")
        ext = Path(logo.filename or "").suffix.lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp"):
            raise AppError(400, "Sube PNG (ideal con fondo transparente para logos), JPG o WEBP")
        bdir = pdir / "brand"
        bdir.mkdir(exist_ok=True)
        data = yaml.safe_load((pdir / "project.yaml").read_text(encoding="utf-8")) or {}
        brand = data.setdefault("brand", {})
        if tipo == "aliado":
            partners = [p for p in brand.get("partner_logos") or [] if (pdir / p).exists()][:5]
            stem = f"aliado-{len(partners) + 1}"
        else:
            stem = tipo
            for old in bdir.glob(f"{stem}.*"):
                old.unlink()
        with (bdir / f"{stem}{ext}").open("wb") as fh:
            shutil.copyfileobj(logo.file, fh)
        if tipo == "aliado":
            brand["partner_logos"] = partners + [f"brand/{stem}{ext}"]
        elif tipo != "fachada":                       # the storefront is found by the template (brand/fachada.*)
            brand[tipo] = f"brand/{stem}{ext}"
        _write_project(pdir, data, HEADER)
        return project_detail(name)

    @app.delete("/api/proyectos/{name}/aliados")
    def api_clear_partners(name: str):
        from .cli import HEADER, _write_project

        pdir = _project_dir(name)
        data = yaml.safe_load((pdir / "project.yaml").read_text(encoding="utf-8")) or {}
        for p in (data.get("brand") or {}).get("partner_logos") or []:
            if (pdir / p).exists() and (pdir / p).parent.name == "brand":
                (pdir / p).unlink()
        data.setdefault("brand", {})["partner_logos"] = []
        _write_project(pdir, data, HEADER)
        return project_detail(name)

    @app.post("/api/proyectos/{name}/estimar")
    async def api_estimate(name: str, request: Request):
        b = await request.json()
        return estimate(name, b.get("variante"), list(b.get("plantillas") or []), bool(b.get("fotos")), _models(b))

    @app.post("/api/proyectos/{name}/generar")
    async def api_generate(name: str, request: Request):
        b = await request.json()
        designs, photos = list(b.get("plantillas") or []), bool(b.get("fotos"))
        _check_templates(designs)
        if not designs and not photos:
            raise AppError(400, "Elige al menos un formato o las fotos de producto")
        if not status()["higgsfield"]:
            raise AppError(400, "Faltan las llaves de Higgsfield en el archivo .env (HF_API_KEY_ID y HF_API_KEY_SECRET)")
        _cutout_gate(_load(name, b.get("variante"), _models(b)), designs, photos)
        budget = b.get("presupuesto")
        job = jobs.start(name, "generar", job_generate, name, b.get("variante"), designs, photos,
                         float(budget) if budget not in (None, "") else None, _models(b))
        return {"job": job["id"]}

    @app.post("/api/proyectos/{name}/textos")
    async def api_retext(name: str, request: Request):
        b = await request.json()
        designs = list(b.get("plantillas") or [])
        _check_templates(designs)
        _load(name, b.get("variante"))
        return {"job": jobs.start(name, "textos", job_retext, name, b.get("variante"), designs)["id"]}

    @app.post("/api/proyectos/{name}/editar")
    async def api_edit(name: str, request: Request):
        b = await request.json()
        image, instruction = str(b.get("imagen") or ""), str(b.get("instruccion") or "").strip()
        if not image or not instruction:
            raise AppError(400, "Indica la imagen y qué cambiar")
        if not status()["higgsfield"]:
            raise AppError(400, "Faltan las llaves de Higgsfield en el archivo .env")
        _load(name, b.get("variante"), _models(b))
        return {"job": jobs.start(name, "editar", job_edit, name, b.get("variante"), image, instruction,
                                  _models(b))["id"]}

    @app.post("/api/revisar")
    async def api_check(request: Request):
        b = await request.json()
        name = b.get("proyecto") or None
        if name:
            _project_dir(name)
        return {"job": jobs.start(name or "_revision", "revisar", job_check, name, bool(b.get("probar")))["id"]}

    @app.get("/api/trabajos/{job_id}")
    def api_job(job_id: str, desde: int = 0):
        job = jobs.items.get(job_id)
        if not job:
            raise HTTPException(404, "Trabajo no encontrado")
        return {"status": job["status"], "log": job["log"][desde:], "total": len(job["log"]),
                "result": job["result"], "kind": job["kind"]}

    # ---------------- marcas

    from . import brand_edit

    @app.exception_handler(brand_edit.BrandEditError)
    async def _brand_error(_: Request, exc: brand_edit.BrandEditError):
        return JSONResponse({"error": str(exc), "campo": exc.field}, status_code=400)

    @app.get("/api/marcas")
    def api_brands():
        return list_brands()

    @app.post("/api/marcas")
    async def api_brand_create(request: Request):
        from urllib.parse import urlparse

        from . import brand_dna

        b = await request.json()
        if not isinstance(b, dict) or set(b) - {"url", "nombre"}:
            raise AppError(400, "Solo se aceptan 'url' y 'nombre'")
        url = _brand_url(b.get("url"))
        nombre = str(b.get("nombre") or "").strip()
        slug = brand_dna.slugify(nombre) if nombre else brand_dna.slugify(
            urlparse(url).netloc.lower().removeprefix("www.").split(".")[0])
        slug = slug[:60].strip("-") or "marca"
        job = jobs.start(f"marca:{slug}", "marca", job_brand, url, slug)
        return {"job": job["id"], "slug": slug}

    @app.get("/api/marcas/{slug}")
    def api_brand(slug: str):
        return brand_detail(slug)

    @app.put("/api/marcas/{slug}")
    async def api_brand_save(slug: str, request: Request):
        _brand_slug(slug)
        b = await request.json()
        if not isinstance(b, dict) or set(b) - {"campos", "confirmar"}:
            raise AppError(400, "Solo se aceptan 'campos' y 'confirmar'")
        campos, confirmar = b.get("campos") or {}, b.get("confirmar") or []
        if not isinstance(campos, dict) or not isinstance(confirmar, list):
            raise AppError(400, "Formato no válido")
        brand_edit.update_fields(slug, campos, [str(x) for x in confirmar])
        return brand_detail(slug)

    @app.post("/api/marcas/{slug}/confirmar")
    async def api_brand_confirm(slug: str, request: Request):
        _brand_slug(slug)
        b = await request.json()
        if not isinstance(b, dict):
            raise AppError(400, "Formato no válido")
        if b.get("todo"):
            brand_edit.confirm_fields(slug, "all")
        else:
            campos = b.get("campos")
            if not isinstance(campos, list) or not campos:
                raise AppError(400, "Indica los campos a confirmar o 'todo'")
            brand_edit.confirm_fields(slug, [str(x) for x in campos])
        return brand_detail(slug)

    @app.post("/api/marcas/{slug}/logo")
    def api_brand_logo(slug: str, logo: UploadFile = File(...)):
        _brand_slug(slug)
        cap = int(brand_edit.settings()["logo_max_bytes"])
        content = logo.file.read(cap + 1)
        brand_edit.replace_logo(slug, logo.filename or "", content)
        return brand_detail(slug)

    @app.get("/api/marcas/{slug}/productos")
    def api_brand_products(slug: str, limite: int | None = None):
        _brand_slug(slug)
        return brand_edit.products_preview(slug, None if limite is None else max(0, min(limite, 60)))

    # ---------------- catálogo: importar, recortar y revisar (gratis)

    def _body_dict(b) -> dict:
        if not isinstance(b, dict):
            raise AppError(400, "Formato no válido")
        return b

    def _names(b: dict, key: str = "proyectos") -> list[str]:
        names = b.get(key) or []
        if not isinstance(names, list) or not all(isinstance(x, str) for x in names):
            raise AppError(400, f"'{key}' debe ser una lista de productos")
        return names

    @app.get("/api/marcas/{slug}/catalogo")
    def api_catalog(slug: str):
        return catalog_grid(slug, jobs)

    @app.post("/api/marcas/{slug}/importar")
    async def api_catalog_import(slug: str, request: Request):
        from . import cutout_batch

        _brand_slug(slug)
        raw = await request.body()
        b = _body_dict(await request.json()) if raw.strip() else {}
        cut = bool(b.get("recortar", cutout_batch.settings().get("auto_cutout", True)))
        return {"job": jobs.start(_catalog_key(slug), "importar", job_import, slug, cut)["id"]}

    @app.post("/api/marcas/{slug}/recortar")
    async def api_catalog_cut(slug: str, request: Request):
        _brand_slug(slug)
        b = _body_dict(await request.json())
        names = _names(b)
        for n in names:
            _brand_project(slug, n)
        return {"job": jobs.start(_catalog_key(slug), "recortar", job_cut, slug, names or None,
                                  bool(b.get("forzar")))["id"]}

    @app.post("/api/marcas/{slug}/aprobar")
    async def api_catalog_approve(slug: str, request: Request):
        from . import cutout_batch

        _brand_slug(slug)
        b = _body_dict(await request.json())
        names = _names(b)
        if not names:
            raise AppError(400, "Elige al menos un producto")
        for n in names:
            _brand_project(slug, n)
        verdict = False if b.get("rechazar") else True
        done, errors = [], {}
        for n in names:
            try:
                cutout_batch.approve(slug, n, verdict)
                done.append(n)
            except cfg.ConfigError as exc:
                errors[n] = str(exc)
        return {**catalog_grid(slug, jobs), "done": done, "errors": errors}

    @app.post("/api/marcas/{slug}/foto-principal")
    async def api_catalog_hero(slug: str, request: Request):
        from . import cutout_batch

        b = _body_dict(await request.json())
        name, foto = str(b.get("proyecto") or ""), str(b.get("foto") or "")
        _brand_project(slug, name)
        if not re.fullmatch(r"refs/[^/\\]+", foto) or ".." in foto:
            raise AppError(400, "Elige una de las fotos del producto")
        running = jobs.busy.get(_catalog_key(slug))
        if running and jobs.items[running]["status"] == "running":
            raise AppError(409, "Hay un recorte corriendo en esta marca; espera a que termine.")
        logs: list[str] = []
        rec = cutout_batch.set_hero(slug, name, foto, log=logs.append)
        return {**catalog_grid(slug, jobs), "project": name, "status": rec.get("status"), "log": logs}

    # ---------------- anuncios y video de anuncio de un producto

    @app.post("/api/proyectos/{name}/anuncios/estimar")
    async def api_ads_estimate(name: str, request: Request):
        return ads_estimate(name, _body_dict(await request.json()))

    @app.post("/api/proyectos/{name}/anuncios")
    async def api_ads(name: str, request: Request):
        b = _body_dict(await request.json())
        p = _load(name, b.get("variante"), _models(b))
        plats, objective, n = _ads_args(b, p)
        designs = _missing_ad_backgrounds(p, plats)
        if designs:
            if not status()["higgsfield"]:
                raise AppError(400, "Faltan las llaves de Higgsfield en el archivo .env (HF_API_KEY_ID y HF_API_KEY_SECRET)")
            _cutout_gate(p, designs, False)
        budget = b.get("presupuesto")
        try:
            budget = float(budget) if budget not in (None, "") else None
        except (TypeError, ValueError) as exc:
            raise AppError(400, "Presupuesto no válido") from exc
        return {"job": jobs.start(name, "anuncios", job_ads, name, b.get("variante"), plats, objective, n, designs,
                                  budget, _models(b))["id"]}

    @app.post("/api/proyectos/{name}/video-anuncio")
    async def api_video_ad(name: str, request: Request):
        from . import ads
        from .pipeline import selected_clips

        b = _body_dict(await request.json())
        p = _load(name, b.get("variante"))
        try:
            objective = ads.objective_of(p, str(b.get("objetivo") or "") or None)
        except ads.AdsError as exc:
            raise AppError(400, str(exc)) from exc
        if not selected_clips(p):
            raise AppError(400, "Todavía no hay tomas de video terminadas: genera el comercial primero "
                                f"(python -m vidios generar {name}). El video de anuncio las reutiliza gratis.")
        return {"job": jobs.start(name, "video-anuncio", job_video_ad, name, b.get("variante"), objective)["id"]}

    @app.get("/archivos-marca/{slug}/{filename}")
    def api_brand_file(slug: str, filename: str):
        """Only files directly inside marcas/<slug>/brand/ (the logo). Never fuente/ (raw pages, products)."""
        bdir = _brand_slug(slug)
        root = (bdir / "brand").resolve()
        target = (root / filename).resolve()
        if "/" in filename or "\\" in filename or not target.is_file() or target.parent != root:
            raise HTTPException(404, "Archivo no encontrado")
        # an SVG logo comes from the brand's site: never let it run scripts in our origin
        return FileResponse(target, headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                                             "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox"})

    @app.get("/archivos/{name}/{path:path}")
    def api_file(name: str, path: str):
        pdir = _project_dir(name).resolve()
        target = (pdir / path).resolve()
        if (not target.is_file() or not target.is_relative_to(pdir)
                or target.relative_to(pdir).parts[0] not in SERVABLE):
            raise HTTPException(404, "Archivo no encontrado")
        return FileResponse(target, headers={"Cache-Control": "no-store"})

    return app


def serve(port: int = 8765, open_browser: bool = False) -> None:
    import uvicorn

    url = f"http://127.0.0.1:{port}"
    print(f"Vidios corriendo en {url}  (Ctrl+C para detener; solo accesible desde esta computadora)")
    if open_browser:
        import webbrowser

        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    uvicorn.run(create_app(), host="127.0.0.1", port=port, log_level="warning")
