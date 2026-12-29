"""What the motor service does with the engine: per-account workspace, brand and products, cut-out review,
estimates (with QC worst case and the cut-out gate) and output descriptions.

Layout under MOTOR_DATA_DIR (default /data):
    cuentas/<account_id>/marca/brand.yaml (+ brand/logo.*)     confirmed brand profile (Riverrun sends it)
    cuentas/<account_id>/marca_extraida/                         last Brand DNA extraction (job `marca`)
    cuentas/<account_id>/productos/<product_id>/                 a normal engine project (project.yaml, refs/, output/)
Every path is built from validated UUIDs and engine-made names; nothing from the client becomes a path as-is.
"""

from __future__ import annotations

import csv
import hashlib
import json
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
from io import BytesIO
from pathlib import Path
from typing import Any

import yaml

from . import config as cfg
from .service_models import ProductBody

LOG = logging.getLogger("vidios.service")

ERROR_STATUS = {"auth": 401, "invalid": 400, "not_found": 404, "busy": 409, "blocked_cutout": 409,
                "budget_exceeded": 402, "higgsfield_auth": 502, "higgsfield_balance": 502, "motor_error": 500}
SERVICE_DEFAULTS: dict[str, Any] = {
    "log_lines": 50, "max_photo_bytes": 15_000_000, "max_logo_bytes": 5_000_000, "max_photos": 12,
    "max_variants": 3, "allowed_tiers": ["borrador", "economico", "final"], "max_budget_usd": 200, "max_resumes": 2,
    "video_ad_seconds": [6, 60], "svg_logo_px": 1200, "svg_rasterizer": "rsvg-convert", "classify_type": True,
    "default_type": "producto", "progress_step": 0.04, "max_reference_bytes": 15_000_000, "max_references": 20,
}
STYLE_DIR = "estilo"                       # reference images for `clonar` (looks the business likes; never refs/)
STYLE_FORMATS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp"}
PHOTO_FORMATS = {".jpg": "JPEG", ".jpeg": "JPEG", ".png": "PNG", ".webp": "WEBP", ".heic": "HEIF", ".heif": "HEIF"}
PHOTO_EXT_OUT = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp", "HEIF": ".heic"}
LOGO_FORMATS = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
SERVABLE = ("refs", "output")
NEVER_SERVED = {"project.yaml", "state.json", "shared.json"}
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".heic", ".svg"}
VIDEO_SUFFIXES = {".mp4", ".mov", ".webm"}
PROJECT_HEADER = "# Producto de Riverrun (motor creativo). Lo escribe el servicio desde el panel; marca en ../../marca\n"
UNSAFE_SVG = ("<script", "<!entity", "<!doctype", "javascript:", "<foreignobject", "<iframe", "<embed", "<object")


class ServiceError(Exception):
    """An error with a contract code; message is Spanish for the business (never internals)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code, self.message, self.status = code, message, ERROR_STATUS[code]


def service_settings() -> dict:
    return cfg.deep_merge(SERVICE_DEFAULTS, cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml").get("service") or {})


def money_up(value: float) -> float:
    """Round UP to cents: an estimate must never reserve less than the engine can charge."""
    return math.ceil(round(float(value), 6) * 100) / 100


def _atomic_bytes(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".up-", dir=path.parent)
    with os.fdopen(fd, "wb") as fh:
        fh.write(content)
    os.replace(tmp, path)


def _write_yaml(path: Path, data: dict, header: str = "") -> None:
    _atomic_bytes(path, (header + yaml.safe_dump(data, sort_keys=False, allow_unicode=True)).encode("utf-8"))


# ============================================================================ workspace
class Workspace:
    def __init__(self, root: Path) -> None:
        self.root = Path(root)

    def account(self, account_id: str) -> Path:
        return self.root / "cuentas" / account_id

    def brand_dir(self, account_id: str) -> Path:
        return self.account(account_id) / "marca"

    def extract_dir(self, account_id: str) -> Path:
        return self.account(account_id) / "marca_extraida"

    def product_path(self, account_id: str, product_id: str) -> Path:
        return self.account(account_id) / "productos" / product_id

    def product(self, account_id: str, product_id: str) -> Path:
        pdir = self.product_path(account_id, product_id)
        if not (pdir / "project.yaml").is_file():
            raise ServiceError("not_found", "No existe ese producto en el motor")
        return pdir

    def load(self, account_id: str, product_id: str, tier: str | None = None, variant: str | None = None):
        pdir = self.product(account_id, product_id)
        try:
            return cfg.load_project(str(pdir), tier, variant)
        except cfg.ConfigError as exc:
            LOG.warning("proyecto %s no carga: %s", pdir, exc)
            raise ServiceError("invalid", "La configuración del producto no es válida; vuelve a guardarlo") from exc


def ledger_total(pdir: Path) -> float:
    """Everything the engine has charged for this product (sum of spent_usd of every tier of every state.json)."""
    total = 0.0
    for f in (pdir / "output").glob("**/state.json") if (pdir / "output").exists() else []:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        total += sum(float((t or {}).get("spent_usd") or 0) for t in (data.get("tiers") or {}).values())
    return round(total, 4)


# ============================================================================ products
def _template(product_id: str, kind: str, n_variants: int) -> dict:
    from .cli import _auto_variants

    settings = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")
    profile = cfg.load_named("subjects", kind)
    shotlist = profile.get("default_shotlist") or "producto-5-tomas"
    style = (profile.get("campaign_styles") or ["noche-azul"])[0]
    variants = _auto_variants(profile, n_variants, shotlist) if n_variants > 1 else None
    tpl = cfg.project_template(product_id, kind, style, shotlist, settings["default_model"], "", variants)
    tpl["brand"] = {}                                   # everything comes from ../../marca; write here to override
    return tpl


def _specs(items: list) -> list[dict]:
    out = []
    for it in items:
        if isinstance(it, str):
            label, _, value = it.partition(":") if ":" in it else ("", "", it)
            label, value = (label.strip(), value.strip()) if value else ("", it.strip())
        else:
            label, value = it.label, it.value
        if value:
            out.append({"label": label[:40], "value": value[:60]})
    return out


def put_product(ws: Workspace, account_id: str, product_id: str, body: ProductBody) -> dict:
    st = service_settings()
    subjects = cfg.list_named("subjects")
    kind = body.subject_type
    if kind and kind not in subjects:
        raise ServiceError("invalid", f"subject_type no válido. Opciones: {', '.join(subjects)}")
    if body.variants > int(st["max_variants"]):
        raise ServiceError("invalid", f"variants: máximo {int(st['max_variants'])}")
    pdir = ws.product_path(account_id, product_id)
    pfile = pdir / "project.yaml"
    data = cfg.load_yaml(pfile) if pfile.exists() else None
    if data is None:
        data = _template(product_id, kind or str(st["default_type"]), body.variants)
        data["motor"] = {"auto_type": not kind}
    else:
        cur = (data.get("subject") or {}).get("type")
        n_cur = len(data.get("variants") or []) or 1
        if (kind and kind != cur) or body.variants != n_cur:
            tpl = _template(product_id, kind or cur, body.variants)
            hero = (data.get("subject") or {}).get("hero_ref")
            data["subject"] = {**tpl["subject"], **({"hero_ref": hero} if hero else {})}
            data.update(style=tpl["style"], shotlist=tpl["shotlist"])
            data.pop("variants", None)
            if tpl.get("variants"):
                data["variants"] = tpl["variants"]
        if kind:
            data.setdefault("motor", {})["auto_type"] = False
    data["name"] = product_id
    data["marca_dir"] = "../../marca"
    data.pop("marca", None)
    data.setdefault("brand", {})
    data["product"] = {**(data.get("product") or {}), "title": body.title, "description": body.description}
    data["brief"] = body.brief                     # what the client asks for: brief.py turns it into art direction
    copy_ = dict(data.get("copy") or {})
    copy_.update(title=body.copy_.title, subtitle=body.copy_.subtitle, cta=body.copy_.cta, price=body.price,
                 price_before=body.price_before, specs=_specs(body.specs))
    copy_.setdefault("language", "es")
    data["copy"] = copy_
    data.setdefault("motor", {}).update(account_id=account_id, product_id=product_id)
    (pdir / "refs").mkdir(parents=True, exist_ok=True)
    _write_yaml(pfile, data, PROJECT_HEADER)
    return {"ok": True, "refs": len(cfg.find_references(pdir, ["refs/*"]))}


def ensure_type(pdir: Path, log=LOG.info) -> None:
    """subject_type left empty: Claude picks the profile from the photos once (needs ANTHROPIC_API_KEY)."""
    pfile = pdir / "project.yaml"
    data = cfg.load_yaml(pfile)
    if not (data.get("motor") or {}).get("auto_type"):
        return
    refs = cfg.find_references(pdir, ["refs/*"])
    st = service_settings()
    settings = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")
    if not refs or not st.get("classify_type", True) or not os.getenv("ANTHROPIC_API_KEY"):
        return
    from .director import classify_subject
    from .media import prepare_reference

    subjects = {k: cfg.load_named("subjects", k).get("label", k) for k in cfg.list_named("subjects")}
    tmp = Path(tempfile.mkdtemp(prefix="motor_classify_"))
    try:
        ready = [prepare_reference(f, tmp)[0] for f in refs[:6]]
        found = classify_subject(ready, subjects, (settings.get("director") or {}).get("model", "claude-sonnet-5-5"))
    except Exception as exc:                            # never blocks: the generic profile stays
        LOG.warning("no pude clasificar %s: %s", pdir.name, exc)
        found = {}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    data.setdefault("motor", {})["auto_type"] = False
    kind = found.get("type")
    if kind in subjects and kind != (data.get("subject") or {}).get("type"):
        tpl = _template(pdir.name, kind, len(data.get("variants") or []) or 1)
        hero = (data.get("subject") or {}).get("hero_ref")
        data["subject"] = {**tpl["subject"], **({"hero_ref": hero} if hero else {})}
        data.update(style=tpl["style"], shotlist=tpl["shotlist"])
        if found.get("noun"):
            data["subject"]["noun"] = found["noun"]
        log(f"  → tipo de producto: {kind}")
    _write_yaml(pfile, data, PROJECT_HEADER)


def add_photo(ws: Workspace, account_id: str, product_id: str, filename: str, content: bytes) -> dict:
    st = service_settings()
    pdir = ws.product(account_id, product_id)
    ext = Path(filename or "").suffix.lower()
    if ext not in PHOTO_FORMATS:
        raise ServiceError("invalid", "file: sube la foto en JPG, PNG, WEBP o HEIC")
    if len(content) > int(st["max_photo_bytes"]):
        raise ServiceError("invalid", f"file: la foto pesa más de {int(st['max_photo_bytes']) // 1_000_000} MB")
    fmt = _image_format(content, heif=True)
    if fmt not in PHOTO_EXT_OUT:
        raise ServiceError("invalid", "file: el archivo no es una foto JPG, PNG, WEBP o HEIC válida")
    refs = pdir / "refs"
    refs.mkdir(exist_ok=True)
    sha8 = hashlib.sha256(content).hexdigest()[:8]
    existing = cfg.find_references(pdir, ["refs/*"])
    same = next((r for r in existing if f"-{sha8}." in r.name), None)
    if same:
        return {"name": same.name, "refs": len(existing)}
    if len(existing) >= int(st["max_photos"]):
        raise ServiceError("invalid", f"file: máximo {int(st['max_photos'])} fotos por producto")
    nums = [int(m.group(1)) for r in existing if (m := re.match(r"^(\d+)-", r.name))]
    name = f"{max(nums, default=0) + 1:02d}-{sha8}{PHOTO_EXT_OUT[fmt]}"
    _atomic_bytes(refs / name, content)
    return {"name": name, "refs": len(existing) + 1}


def add_style_reference(ws: Workspace, account_id: str, product_id: str, filename: str, content: bytes) -> dict:
    """Saves a reference image as estilo/<sha8>.<ext> (same image → same name; oldest dropped past the cap)."""
    st = service_settings()
    pdir = ws.product(account_id, product_id)
    if len(content) > int(st["max_reference_bytes"]):
        raise ServiceError("invalid", f"file: la imagen pesa más de {int(st['max_reference_bytes']) // 1_000_000} MB")
    fmt = _image_format(content)
    if fmt not in STYLE_FORMATS:
        raise ServiceError("invalid", "file: sube la imagen de referencia en JPG, PNG o WEBP")
    folder = pdir / STYLE_DIR
    folder.mkdir(exist_ok=True)
    name = f"{hashlib.sha256(content).hexdigest()[:8]}{STYLE_FORMATS[fmt]}"
    target = folder / name
    if target.exists():
        target.touch()                                   # uploaded again: it is the newest now
    else:
        _atomic_bytes(target, content)                   # write first: a failed write never costs older references
    existing = sorted((p for p in folder.iterdir() if p.is_file() and p != target), key=lambda p: p.stat().st_mtime)
    for old in existing[:max(0, len(existing) + 1 - int(st["max_references"]))]:
        old.unlink(missing_ok=True)
    return {"name": name}


def style_reference(pdir: Path, name: str) -> Path:
    from .service_models import REF_NAME_RE

    target = pdir / STYLE_DIR / name
    if not REF_NAME_RE.fullmatch(name or "") or not target.is_file():
        raise ServiceError("not_found", "No existe esa imagen de referencia: súbela de nuevo")
    return target


def delete_photo(ws: Workspace, account_id: str, product_id: str, name: str) -> dict:
    pdir = ws.product(account_id, product_id)
    target = pdir / "refs" / name
    if not SAFE_NAME.fullmatch(name or "") or not target.is_file() or target.resolve().parent != (pdir / "refs").resolve():
        raise ServiceError("not_found", "No existe esa foto del producto")
    target.unlink()
    data = cfg.load_yaml(pdir / "project.yaml")
    if (data.get("subject") or {}).get("hero_ref") == f"refs/{name}":
        data["subject"].pop("hero_ref")
        _write_yaml(pdir / "project.yaml", data, PROJECT_HEADER)
    return {"ok": True, "refs": len(cfg.find_references(pdir, ["refs/*"]))}


def delete_product(ws: Workspace, account_id: str, product_id: str) -> dict:
    pdir = ws.product(account_id, product_id)
    shutil.rmtree(pdir)
    return {"ok": True}


def _image_format(content: bytes, heif: bool = False) -> str | None:
    from PIL import Image

    if heif:
        try:
            from pillow_heif import register_heif_opener

            register_heif_opener()
        except ImportError:
            pass
    try:
        with Image.open(BytesIO(content)) as im:
            im.verify()
            return im.format
    except Exception:
        return None


# ============================================================================ brand
def _brand_file(ws: Workspace, account_id: str) -> Path:
    return ws.brand_dir(account_id) / "brand.yaml"


def _current_logo(bdir: Path) -> str:
    return next((f"brand/{f.name}" for f in sorted((bdir / "brand").glob("logo.*"))
                 if f.suffix.lower() in (".png", ".jpg", ".webp")), "") if (bdir / "brand").exists() else ""


def put_brand(ws: Workspace, account_id: str, body) -> dict:
    """Riverrun sends only confirmed fields: every non-empty value is stored as confirmed."""
    from . import brand_dna

    bdir = ws.brand_dir(account_id)
    old = cfg.load_yaml(bdir / "brand.yaml") if (bdir / "brand.yaml").exists() else {}
    given = body.model_dump()
    profile = brand_dna.empty_profile()
    for key in ("name", "description", "website", "colors", "voice", "audience", "offer", "contact", "guidelines"):
        profile[key] = given[key]
    fonts = given["fonts"]
    profile["web_fonts"] = [str(v) for v in (fonts.values() if isinstance(fonts, dict) else fonts) if str(v).strip()]
    if body.logo is None:
        profile["logo"] = old.get("logo", "")
    elif not body.logo:
        profile["logo"] = ""
    else:                                       # the uploaded file (name as stored, or whatever logo was uploaded)
        want = bdir / "brand" / body.logo
        ok = SAFE_NAME.fullmatch(body.logo) and want.is_file() and want.suffix.lower() in (".png", ".jpg", ".webp")
        profile["logo"] = f"brand/{body.logo}" if ok else _current_logo(bdir)
    profile["confirmed"] = {f: brand_dna.get_field(profile, f) not in ("", [], {}, None) for f in brand_dna.FIELDS}
    profile["sources"] = {}
    bdir.mkdir(parents=True, exist_ok=True)
    _write_yaml(bdir / "brand.yaml", profile)
    return {"ok": True}


def _svg_to_png(content: bytes, out: Path, st: dict) -> None:
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ServiceError("invalid", "file: el SVG no es texto válido") from exc
    low = text.lower()
    if "<svg" not in low or any(bad in low for bad in UNSAFE_SVG) or re.search(r"""href\s*=\s*["'](?!#|data:image/)""", low):
        raise ServiceError("invalid", "file: el SVG trae scripts o enlaces externos; súbelo en PNG")
    exe = shutil.which(str(st["svg_rasterizer"]))
    if not exe:
        raise ServiceError("invalid", "file: este servidor no convierte SVG; sube el logo en PNG, JPG o WEBP")
    with tempfile.TemporaryDirectory(prefix="motor_svg_") as tmp:
        src = Path(tmp) / "logo.svg"
        src.write_bytes(content)
        proc = subprocess.run([exe, "-w", str(int(st["svg_logo_px"])), "-a", "-o", str(Path(tmp) / "logo.png"), str(src)],
                              capture_output=True, timeout=30)
        png = Path(tmp) / "logo.png"
        if proc.returncode != 0 or not png.exists() or _image_format(png.read_bytes()) != "PNG":
            raise ServiceError("invalid", "file: no pude convertir el SVG; súbelo en PNG")
        _atomic_bytes(out, png.read_bytes())


def put_logo(ws: Workspace, account_id: str, filename: str, content: bytes) -> dict:
    from . import brand_dna

    st = service_settings()
    ext = Path(filename or "").suffix.lower()
    if ext not in (".png", ".jpg", ".jpeg", ".webp", ".svg"):
        raise ServiceError("invalid", "file: sube el logo en PNG, JPG, WEBP o SVG")
    if len(content) > int(st["max_logo_bytes"]):
        raise ServiceError("invalid", f"file: el logo pesa más de {int(st['max_logo_bytes']) // 1_000_000} MB")
    bdir = ws.brand_dir(account_id)
    dest = bdir / "brand"
    dest.mkdir(parents=True, exist_ok=True)
    if ext == ".svg":
        tmp_png = dest / ".logo-nuevo.png"
        _svg_to_png(content, tmp_png, st)
        for old in dest.glob("logo.*"):
            old.unlink()
        os.replace(tmp_png, dest / "logo.png")
        name = "logo.png"
    else:
        fmt = _image_format(content)
        if fmt not in LOGO_FORMATS:
            raise ServiceError("invalid", "file: el archivo no es un PNG, JPG ni WEBP válido")
        for old in dest.glob("logo.*"):
            old.unlink()
        name = f"logo{LOGO_FORMATS[fmt]}"
        _atomic_bytes(dest / name, content)
    data = cfg.load_yaml(bdir / "brand.yaml") if (bdir / "brand.yaml").exists() else brand_dna.empty_profile()
    data["logo"] = f"brand/{name}"
    data.setdefault("confirmed", {})["logo"] = True
    _write_yaml(bdir / "brand.yaml", data)
    return {"ok": True, "logo": name}


# ============================================================================ cut-out review
def cutout_status(project) -> dict:
    from .cutout_batch import review_of

    rev = review_of(project)
    state = rev["state"]
    return {"status": state, "hero_ref": rev.get("hero_ref") or "",
            "file": (rev.get("file") or None) if state not in ("pending", "error") else None,
            "error": (rev.get("error") or None) if state == "error" else None}


def cutout_decide(ws: Workspace, account_id: str, product_id: str, aprobar: bool, foto: str | None) -> dict:
    from . import cutout_batch

    project = ws.load(account_id, product_id)
    pdir = project.dir
    if foto:
        target = next((r for r in project.references
                       if f"refs/{r.name}" == foto and SAFE_NAME.fullmatch(r.name)), None)
        if target is None:
            raise ServiceError("invalid", "foto: elige una de las fotos del producto (refs/…)")
        data = cfg.load_yaml(pdir / "project.yaml")
        data.setdefault("subject", {})["hero_ref"] = foto
        _write_yaml(pdir / "project.yaml", data, PROJECT_HEADER)
        cutout_batch.cut_one(str(pdir), False, log=lambda m: LOG.info("%s", m))
        return cutout_status(ws.load(account_id, product_id))
    status = cutout_status(project)
    if status["status"] not in ("review", "approved", "rejected"):
        raise ServiceError("invalid", "Todavía no hay un recorte listo para revisar: córrelo primero")
    rev = cutout_batch.load_review(pdir) or {}
    rev.update(approved=bool(aprobar), reviewed_at=cutout_batch._now())
    cutout_batch._save_review(pdir, rev)
    return cutout_status(ws.load(account_id, product_id))


def cutout_block(project) -> dict | None:
    """The contract's blocked_cutout: faithful mode needs the product's cut-out approved first."""
    from .cutout_batch import settings as catalog_settings

    if not catalog_settings().get("require_cutout_approval", True):
        return None
    state = cutout_status(project)["status"]
    if state == "approved":
        return None
    msg = {"rejected": "El recorte del producto está rechazado: elige otra foto principal y apruébala antes de generar.",
           "error": "No se pudo recortar el producto: elige otra foto principal con fondo liso.",
           "review": "Revisa y aprueba el recorte del producto antes de generar.",
           }.get(state, "El producto todavía no tiene recorte aprobado: córrelo y apruébalo antes de generar.")
    return {"code": "blocked_cutout", "message": msg}


# ============================================================================ outputs
def describe_file(base: Path, path: Path, kind: str | None = None, platform: str | None = None,
                  fmt: str | None = None, copy: dict | None = None) -> dict:
    path = Path(path)
    rel = path.resolve().relative_to(base.resolve()).as_posix()
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    suffix = path.suffix.lower()
    kind = kind or ("image" if suffix in IMAGE_SUFFIXES else "video" if suffix in VIDEO_SUFFIXES
                    else suffix.lstrip(".") if suffix in (".zip", ".csv", ".json") else "file")
    width = height = duration = None
    if kind == "image" and suffix != ".svg":
        try:
            from PIL import Image

            with Image.open(path) as im:
                width, height = im.size
        except Exception:
            pass
    if kind == "video":
        try:
            from .assemble import probe

            duration = round(float(probe(path)["duration"]), 3)
        except Exception:
            pass
    return {"id": hashlib.sha256(rel.encode()).hexdigest()[:16], "kind": kind, "platform": platform,
            "format": fmt or path.stem, "path": rel, "bytes": path.stat().st_size, "sha256": h.hexdigest(),
            "width": width, "height": height, "duration": duration, "copy": copy}


def ad_copy_rows(csv_path: Path) -> dict[str, dict]:
    """textos.csv -> {archivo: copy} (character counts dropped; `headline` = the text on that image)."""
    rows: dict[str, dict] = {}
    if not csv_path.exists():
        return rows
    with csv_path.open(encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            name = row.get("archivo") or ""
            copy = {k: v for k, v in row.items()
                    if k not in ("archivo", "formato", "objetivo") and not k.endswith("_caracteres") and v}
            copy["headline"] = row.get("encabezado") or row.get("texto_en_imagen") or ""
            rows[name] = copy
    return rows


def resolve_served(base: Path, rel: str, allowed: tuple[tuple[str, ...], ...]) -> Path:
    """File under base whose RESOLVED path starts with one of the allowed folder prefixes (e.g. ("refs",)).
    Symlinks are resolved first, so traversal (../) and links that leave the folder are rejected; hidden, YAML and
    engine state files are never served."""
    root = base.resolve()
    try:
        target = (root / rel).resolve()
        parts = target.relative_to(root).parts
    except (ValueError, OSError) as exc:
        raise ServiceError("not_found", "No existe ese archivo") from exc
    ok_prefix = any(parts[:len(pre)] == pre and len(parts) > len(pre) or parts == pre for pre in allowed)
    if (not ok_prefix or not target.is_file() or target.name in NEVER_SERVED
            or any(p.startswith(".") for p in parts) or target.suffix.lower() in (".yaml", ".yml", ".tmp")):
        raise ServiceError("not_found", "No existe ese archivo")
    return target
