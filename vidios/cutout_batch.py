"""Recorte en lote con revisión (Fase 1 · punto 4). Gratis: nunca llama a Higgsfield.

Cada producto de una marca (proyecto con ``marca: <slug>``) se recorta con ``cutout.product_cutout`` y Diego revisa
el resultado antes de gastar: aprobar, rechazar o elegir otra foto como principal.

Dónde se guarda:
- La foto principal es ``subject.hero_ref`` en project.yaml (la misma clave que ya usa ``cutout.hero_reference``).
- La revisión es estado, no configuración: ``projects/<p>/output/cutouts/review.json`` con
  ``{hero_ref, hero_sha, status: ok|error|pending, file, error, plainness, fill, approved: true|false|null,
  cut_at, reviewed_at}``. La aprobación vale solo para la foto con ese ``hero_sha``: si cambias la foto principal
  (en la app, con ``--foto`` o a mano en project.yaml) vuelve a quedar pendiente.

Un producto con review.json y recorte rechazado o sin aprobar no puede generar en modo fiel
(``require_approved``; ``catalog.require_cutout_approval``). Los proyectos sin review.json no se bloquean.
"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Callable

from . import config as cfg
from .cutout import CutoutError

REVIEW_FILE = Path("output") / "cutouts" / "review.json"
DEFAULTS = {"auto_cutout": True, "cutout_workers": 1, "require_cutout_approval": True}

Log = Callable[[str], None]


def settings() -> dict:
    full = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")
    return cfg.deep_merge(DEFAULTS, full.get("catalog") or {})


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def review_path(pdir: Path) -> Path:
    return pdir / REVIEW_FILE


def load_review(pdir: Path) -> dict | None:
    path = review_path(pdir)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _save_review(pdir: Path, data: dict) -> dict:
    path = review_path(pdir)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
    return data


def _rel(pdir: Path, path: Path) -> str:
    try:
        return path.resolve().relative_to(pdir.resolve()).as_posix()
    except ValueError:
        return str(path)


def _hero(project) -> tuple[Path | None, str, str]:
    """(hero path, relative path, sha) or (None, '', '') when there is no usable photo."""
    from .cutout import hero_reference
    from .higgsfield import file_sha256

    try:
        hero = hero_reference(project)
    except CutoutError:
        return None, "", ""
    return hero, _rel(project.dir, hero), file_sha256(hero)


def state_of(review: dict | None, hero_sha: str) -> str:
    """pending | error | review (listo para revisar) | approved | rejected."""
    if not review or not hero_sha or review.get("hero_sha") != hero_sha:
        return "pending"
    if review.get("status") == "error":
        return "error"
    if review.get("status") != "ok":
        return "pending"
    if review.get("approved") is True:
        return "approved"
    if review.get("approved") is False:
        return "rejected"
    return "review"


def review_of(project) -> dict:
    """Review record for the CURRENT hero photo, with `state` computed (stale approvals don't count)."""
    rev = load_review(project.dir)
    _, rel, sha = _hero(project)
    state = state_of(rev, sha)
    out = {"project": project.dir.name, "hero_ref": rel, "state": state, "status": "pending", "file": "",
           "error": "", "approved": None, "plainness": None, "fill": None, "reviewed": rev is not None}
    if rev and state != "pending":
        out.update({k: rev.get(k) for k in ("status", "file", "error", "approved", "plainness", "fill", "cut_at",
                                            "reviewed_at")})
        if out["file"] and not (project.dir / out["file"]).exists():
            out.update(state="pending", status="pending", file="", approved=None)
    if not rel:
        out.update(state="error", status="error", error="No hay fotos en refs/ para recortar el producto")
    return out


def _metrics(hero: Path, cut: Path) -> dict:
    from PIL import Image, ImageOps

    from .cutout import _border_plainness

    out: dict = {}
    try:
        with Image.open(hero) as im:
            out["plainness"] = round(_border_plainness(ImageOps.exif_transpose(im)), 3)
    except Exception:
        pass
    try:
        with Image.open(cut) as im:
            hist = im.convert("RGBA").getchannel("A").histogram()
            out["fill"] = round(sum(hist[128:]) / max(1, im.width * im.height), 3)
    except Exception:
        pass
    return out


def cut_one(name: str, force: bool = False, log: Log = print) -> dict:
    """Cut one product. Keeps the approval if the hero photo and its cut-out did not change (and not force)."""
    from .cutout import product_cutout

    project = cfg.load_project(name)
    pdir = project.dir
    old = load_review(pdir) or {}
    hero, rel, sha = _hero(project)
    base = {"hero_ref": rel, "hero_sha": sha, "cut_at": _now(), "approved": None, "reviewed_at": "",
            "plainness": None, "fill": None, "file": "", "error": ""}
    if hero is None:
        rec = {**base, "status": "error", "error": "No hay fotos en refs/ para recortar el producto"}
        log(f"  ✗ {name}: {rec['error']}")
        return {"project": name, **_save_review(pdir, rec), "state": "error"}
    same = (not force and old.get("hero_sha") == sha and old.get("status") == "ok" and old.get("file")
            and (pdir / old["file"]).exists())
    if same:
        log(f"  = {name}: recorte ya hecho ({old['file']})")
        return {"project": name, **old, "state": state_of(old, sha)}
    if force:                                   # a forced re-cut really runs again (the cache is by photo hash)
        for f in (pdir / "output" / "cutouts").glob(f"{hero.stem}-*.png"):
            f.unlink(missing_ok=True)
    try:
        cut = product_cutout(project)
    except CutoutError as exc:
        rec = {**base, "status": "error", "error": str(exc)}
        log(f"  ✗ {name}: {exc}")
    except Exception as exc:                    # one broken photo never stops the batch
        rec = {**base, "status": "error", "error": f"No pude recortar {hero.name}: {exc}"}
        log(f"  ✗ {name}: {rec['error']}")
    else:
        rec = {**base, "status": "ok", "file": _rel(pdir, cut), **_metrics(hero, cut)}
        log(f"  ✂ {name}: listo para revisar ({rec['file']})")
    _save_review(pdir, rec)
    return {"project": name, **rec, "state": state_of(rec, sha)}


def _brand_projects(slug: str, projects: list[str] | None) -> list[str]:
    from .catalog import list_products

    names = [it["project"] for it in list_products(slug)]
    if projects:
        unknown = [p for p in projects if p not in names]
        if unknown:
            raise cfg.ConfigError(f"No son productos de la marca '{slug}': {', '.join(unknown)}")
        names = [n for n in names if n in set(projects)]
    return names


def cut_all(slug: str, projects: list[str] | None = None, force: bool = False, log: Log = print) -> list[dict]:
    """Cut every product of a brand (or only `projects`). Never stops on one failure. Free."""
    names = _brand_projects(slug, projects)
    workers = max(1, int(settings().get("cutout_workers") or 1))
    log(f"Recortando {len(names)} producto(s) de {slug}" + (f" ({workers} a la vez)" if workers > 1 else "") + "…")

    def one(name: str) -> dict:
        try:
            return cut_one(name, force, log)
        except Exception as exc:                # broken project.yaml etc.: reported, the rest continue
            log(f"  ✗ {name}: {exc}")
            return {"project": name, "status": "error", "state": "error", "error": str(exc), "file": "",
                    "hero_ref": "", "approved": None}

    if workers == 1 or len(names) < 2:
        results = [one(n) for n in names]
    else:                                       # first one alone: the rembg model loads once, not per thread
        first = one(names[0])
        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = [first, *pool.map(one, names[1:])]
    ok = sum(1 for r in results if r.get("status") == "ok")
    log(f"✓ {ok} de {len(results)} recorte(s) listos para revisar"
        + (f" · {len(results) - ok} con error (cambia la foto principal o sube una con fondo liso)" if ok < len(results) else ""))
    return results


def _check_brand(slug: str, name: str):
    project = cfg.load_project(name)
    if project.data.get("marca") != slug:
        raise cfg.ConfigError(f"El proyecto '{name}' no es de la marca '{slug}'")
    return project


def approve(slug: str, name: str, approved: bool | None = True) -> dict:
    """Approve (True), reject (False) or reset (None) the cut-out of the current hero photo."""
    project = _check_brand(slug, name)
    rev = load_review(project.dir)
    _, _, sha = _hero(project)
    state = state_of(rev, sha)
    if approved is True and state not in ("review", "approved", "rejected"):
        raise cfg.ConfigError(f"No hay un recorte listo de '{name}' para aprobar"
                              + (f": {rev.get('error')}" if state == "error" and rev else
                                 f" (recórtalo primero: python -m vidios catalogo recortar {slug} --solo {name})"))
    if rev is None or state == "pending":
        rev = {"hero_ref": _hero(project)[1], "hero_sha": sha, "status": "pending", "file": "", "error": ""}
    rev.update(approved=approved, reviewed_at=_now())
    _save_review(project.dir, rev)
    return review_of(cfg.load_project(name))


def set_hero(slug: str, name: str, photo: str | int, log: Log = print) -> dict:
    """Choose another photo of refs/ as the hero (number 1..N or a path from refs/) and re-cut it."""
    from .catalog import _leading_comments, _write

    project = _check_brand(slug, name)
    refs = list(project.references)
    target: Path | None = None
    if isinstance(photo, int) or str(photo).isdigit():
        i = int(photo)
        if not 1 <= i <= len(refs):
            raise cfg.ConfigError(f"'{name}' tiene {len(refs)} foto(s): elige un número de 1 a {len(refs)}")
        target = refs[i - 1]
    else:
        want = (project.dir / str(photo)).resolve()
        target = next((r for r in refs if r.resolve() == want), None)
        if target is None:
            raise cfg.ConfigError(f"'{photo}' no es una de las fotos de {name} (refs/)")
    pfile = project.dir / "project.yaml"
    data = cfg.load_yaml(pfile)
    key = "subject" if "subject" in data or "vehicle" not in data else "vehicle"
    data.setdefault(key, {})["hero_ref"] = _rel(project.dir, target)
    _write(project.dir, data, _leading_comments(pfile))
    log(f"  📷 {name}: foto principal → {data[key]['hero_ref']}")
    return cut_one(name, False, log)


def require_approved(project) -> None:
    """Raise CutoutError if this product's cut-out is under review and not approved (blocks faithful mode)."""
    if not settings().get("require_cutout_approval", True):
        return
    if load_review(project.dir) is None:        # not a reviewed catalog product: nothing to block
        return
    rev = review_of(project)
    name, marca = project.dir.name, project.data.get("marca") or "<marca>"
    if rev["state"] == "approved":
        return
    if rev["state"] == "rejected":
        raise CutoutError(f"el recorte de {name} está rechazado. Elige otra foto principal "
                          f"(python -m vidios catalogo aprobar {marca} {name} --foto N, o «Cambiar foto» en la app) "
                          "y apruébala antes de generar.")
    if rev["state"] == "error":
        raise CutoutError(f"el recorte de {name} falló: {rev.get('error')}")
    raise CutoutError(f"el recorte de {name} no está aprobado todavía. Revísalo y apruébalo "
                      f"(python -m vidios catalogo aprobar {marca} {name}, o en la app: Marcas → Catálogo) "
                      "antes de gastar en modo fiel.")
