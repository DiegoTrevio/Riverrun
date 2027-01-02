"""Que ninguna pieza muestre algo que el negocio no vende: de dónde sale el producto de cada imagen y qué dijo la revisión.

Cada imagen que entrega el servicio lleva `copy.revision`:
- `producto`: «real» (los pixeles son los de la foto del negocio) «redibujado» (la IA lo volvió a dibujar) o «ninguno» (un aviso o vacante, sin producto).
- `revisada`: si se comparó con las fotos (Claude). Sin ANTHROPIC_API_KEY, o si la revisión falló, es false.
- `ok` y `problemas`: el resultado. Riverrun no deja publicar una pieza con `ok: false`, ni una redibujada sin revisar,
  hasta que una persona la compare con su foto (chatbot-platform/src/creative/fidelity.ts).

Perfiles con `real_only` (inmueble): la IA no los dibuja nunca. Sus diseños, anuncios y video usan las fotos tal cual.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

REAL, REDRAWN = "real", "redibujado"
NO_PRODUCT = "ninguno"            # avisos y vacantes: no muestran producto
# Trabajos que un producto real_only sí puede pedir: se arman con sus fotos, sin que la IA dibuje nada.
REAL_ONLY_KINDS = ("recorte", "disenos", "anuncios", "video_anuncio", "traducir", "editar", "personaje")
REAL_ONLY_MESSAGE = ("Una propiedad solo se anuncia con sus fotos reales: la IA podría inventar muebles, vistas o acabados. "
                     "Pide diseños, anuncios o el video de anuncio, que usan tus fotos tal cual.")


# El perfil `negocio` no tiene producto: solo diseños sobre una escena vacía (avisos, vacantes, servicios).
NO_PRODUCT_KINDS = ("disenos", "traducir", "editar")
NO_PRODUCT_MESSAGE = "Aquí solo se hacen avisos y vacantes, que no muestran un producto. Para fotos o videos elige un producto."


def real_only(project) -> bool:
    return bool(project.vehicle.get("real_only"))


def no_product(project) -> bool:
    return bool(project.vehicle.get("no_product"))


def block(project, kind: str, opts: Any = None) -> dict | None:
    """Why this job can't be made for a real_only product, or for a business without product (before spending), or None."""
    if no_product(project) and kind not in NO_PRODUCT_KINDS:
        return {"code": "invalid", "message": NO_PRODUCT_MESSAGE}
    if not real_only(project):
        return None
    if kind not in REAL_ONLY_KINDS or (kind == "personaje" and getattr(opts, "con_producto", False)):
        return {"code": "invalid", "message": REAL_ONLY_MESSAGE}
    return None


def own_photo(project) -> Path | None:
    """The business's main photo, ready for Pillow (HEIC and huge files become JPEG); None without photos."""
    from .cutout import CutoutError, hero_reference
    from .media import prepare_reference

    try:
        hero = hero_reference(project)
    except CutoutError:
        return None
    return prepare_reference(hero, project.dir / "output" / "refs_ready")[0]


def revision(product: str, review: dict | None) -> dict:
    """`review` = the result of qc.review_take, or None when nobody compared the image with the photos."""
    if not review:
        return {"ok": True, "problemas": [], "revisada": False, "producto": product}
    ok = bool(review.get("passed"))
    problems = [] if ok else (list(review.get("problems") or []) or ["no se parece lo suficiente a tu producto"])
    return {"ok": ok, "problemas": problems, "revisada": True, "producto": product}


OWN_PHOTO = {"ok": True, "problemas": [], "revisada": True, "producto": REAL}
NOTHING_SHOWN = {**OWN_PHOTO, "producto": NO_PRODUCT}


def of_take(take: dict | None) -> dict:
    """Revision of an image job's take. A scene_file means the real cut-out was placed on an empty scene."""
    take = take or {}
    if take.get("no_product"):                       # a scene for a notice: there is no product that could be wrong
        return dict(NOTHING_SHOWN)
    return revision(REAL if take.get("scene_file") else REDRAWN, take.get("qc"))


def of_image(project, job_id: str) -> dict:
    from .images import selected_take

    return of_take(selected_take(project, job_id))


def of_design(project, name: str) -> dict:
    """Revision of a design or ad: the one of the background it was made on (see design.render_designs)."""
    from .design import design_template
    from .images import background_ids, selected_take, user_background

    template = design_template(project, name)
    if user_background(project, template):
        return dict(OWN_PHOTO)
    for job_id in background_ids(project, name, template):
        take = selected_take(project, job_id)
        if take:
            return of_take(take)
    return revision(REDRAWN, None)


def usable(rev: dict) -> bool:
    """Same rule as Riverrun's fidelity.ts: what fails, or was redrawn and nobody compared, waits for a person."""
    return bool(rev["ok"]) and (rev["producto"] == REAL or bool(rev["revisada"]))


def _origin(products: list[str]) -> str:
    """Of a piece made with several images: redrawn if any is, «ninguno» only if none shows a product."""
    shown = [p for p in products if p != NO_PRODUCT]
    if not shown:
        return NO_PRODUCT if products else REAL
    return REAL if all(p == REAL for p in shown) else REDRAWN


def merge(revisions: list[dict]) -> dict:
    """Revision of a piece made of others (a commercial, a video ad): as good as the worst of its parts."""
    if not revisions:
        return revision(REDRAWN, None)
    return {"ok": all(r["ok"] for r in revisions),
            "problemas": list(dict.fromkeys(p for r in revisions for p in r["problemas"])),
            "revisada": all(r["revisada"] for r in revisions),
            "producto": _origin([r["producto"] for r in revisions])}


def of_clips(project, clips: list[Path]) -> dict:
    """Revision of commercial takes: the video model always redraws the product, so only its review counts."""
    from .pipeline import load_state

    takes = {str(project.dir / t["file"]): t for tier in load_state(project).data["tiers"].values()
             for shot in (tier.get("shots") or {}).values() for t in shot["takes"] if t.get("file")}
    return merge([revision(REDRAWN, (takes.get(str(c)) or {}).get("qc")) for c in clips])


def good_images(project) -> list[tuple[Path, dict]]:
    """(photo, revision) of the photos made for this product that can be used in another piece without asking anyone."""
    from .images import image_jobs, selected_image

    found = [(selected_image(project, j["id"]), of_image(project, j["id"])) for j in image_jobs(project, designs=[])]
    return [(p, r) for p, r in found if p and usable(r)]


def review_new(project, path: Path, asked: str, log, client: Any = None, allowed_text: list[str] | None = None) -> dict:
    """Compare an image drawn outside images.py (Ads Studio, Marketing Studio) with the product photos.

    Never stops a delivery: when it can't be reviewed the piece says so and a person has to confirm it."""
    from . import looks, prompts
    from . import video_scripts as vs
    from .media import prepare_reference
    from .qc import review_take

    qc = project.settings.get("qc") or {}
    if not qc.get("enabled") or (client is None and not os.getenv("ANTHROPIC_API_KEY")) or not project.references:
        return revision(REDRAWN, None)
    words = " / ".join(f'"{w}"' for w in allowed_text or [])
    text = asked + (f". The only added text allowed is, written exactly: {words}" if words else ". No added text is allowed")
    try:
        ready = project.dir / "output" / "refs_ready"
        refs = [prepare_reference(p, ready)[0] for p in project.references[:3]]
        result = review_take([Path(path)], refs, vs.product_facts(project)["description"], text,
                             qc.get("model", "claude-sonnet-5-5"), float(qc.get("min_score", 7)), client=client,
                             noun=prompts.noun_of(project), media="image",
                             floors=(project.settings.get("images") or {}).get("qc_floors"),
                             style_rule=looks.qc_rule(project, "image"))
    except Exception as exc:  # noqa: BLE001 - the review never stops a delivery
        log(f"  ⚠ no se pudo comparar {Path(path).name} con tus fotos ({type(exc).__name__}); revísala antes de usarla")
        return revision(REDRAWN, None)
    log(f"  {'✓' if result['passed'] else '✗'} {Path(path).name} comparada con tus fotos: {result['score']}/10"
        + (f" · {'; '.join(result['problems'][:2])}" if result["problems"] else ""))
    return revision(REDRAWN, result)
