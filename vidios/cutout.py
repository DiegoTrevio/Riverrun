"""Cut the REAL product out of the user's photo, so it can be composited pixel-exact into AI scenes.

Methods (settings.cutout.method):
  auto     -> transparent PNG as-is if it already has alpha, else rembg (local AI, free), else color key
  rembg    -> local background-removal model (pip install rembg onnxruntime; model downloads once)
  colorkey -> no AI: removes a plain studio background (white/gray/solid) sampled from the photo border
  alpha    -> only accept PNGs that already have transparency
"""

from __future__ import annotations

from pathlib import Path

from .higgsfield import file_sha256


class CutoutError(RuntimeError):
    pass


def _has_real_alpha(img) -> bool:
    if img.mode not in ("RGBA", "LA") and not (img.mode == "P" and "transparency" in img.info):
        return False
    alpha = img.convert("RGBA").getchannel("A")
    lo, hi = alpha.getextrema()
    return lo < 250 and hi > 5


def _colorkey(img, tolerance: int = 38):
    """Remove a near-uniform background estimated from the border pixels."""
    from PIL import Image, ImageChops, ImageDraw, ImageFilter

    rgb = img.convert("RGB")
    w, h = rgb.size
    px = rgb.load()
    border = [px[x, y] for x in range(0, w, max(1, w // 64)) for y in (0, h - 1)]
    border += [px[x, y] for y in range(0, h, max(1, h // 64)) for x in (0, w - 1)]
    bg = tuple(sorted(c[i] for c in border)[len(border) // 2] for i in range(3))
    diff = ImageChops.difference(rgb, Image.new("RGB", rgb.size, bg)).convert("L")
    mask = diff.point(lambda v: 255 if v > tolerance else 0)
    mask = mask.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5))   # close small holes
    # Only background CONNECTED to the border is removed: a white label or a light area inside the product stays.
    scale = min(1.0, 768 / max(w, h))
    small = mask.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.NEAREST)
    sw, sh = small.size
    spx = small.load()
    seeds = [(x, y) for x in range(sw) for y in (0, sh - 1)] + [(x, y) for y in range(sh) for x in (0, sw - 1)]
    for sx, sy in seeds:
        if spx[sx, sy] == 0:
            ImageDraw.floodfill(small, (sx, sy), 128, thresh=0)
    small = small.point(lambda v: 0 if v == 128 else 255)
    region = small.resize((w, h), Image.BILINEAR).point(lambda v: 255 if v > 127 else 0)
    interior = region.filter(ImageFilter.MinFilter(5))            # solid inside (fills light labels/holes)
    near = region.filter(ImageFilter.MaxFilter(7))                # band where the full-res edge decides
    mask = ImageChops.lighter(ImageChops.multiply(mask, near), interior)
    mask = mask.filter(ImageFilter.GaussianBlur(1.2))
    out = rgb.convert("RGBA")
    out.putalpha(mask)
    return out


_SESSIONS: dict = {}


def _rembg(img, model: str):
    try:
        from rembg import new_session, remove
    except ImportError as exc:
        raise CutoutError("rembg no está instalado: pip install rembg onnxruntime") from exc
    if model not in _SESSIONS:
        _SESSIONS[model] = new_session(model)
    return remove(img.convert("RGB"), session=_SESSIONS[model]).convert("RGBA")


def cut_out(path: Path, out_dir: Path, method: str = "auto", model: str = "isnet-general-use",
            pad: float = 0.02) -> Path:
    """Return a cached RGBA PNG of the product, cropped to its bounds."""
    from PIL import Image, ImageOps

    out_dir.mkdir(parents=True, exist_ok=True)
    dest = out_dir / f"{path.stem}-{file_sha256(path)[:10]}-{method}.png"
    if dest.exists():
        return dest
    try:
        img = ImageOps.exif_transpose(Image.open(path))
    except Exception as exc:
        raise CutoutError(f"No pude abrir {path.name}: {exc}") from exc

    if method in ("auto", "alpha") and _has_real_alpha(img):
        cut = img.convert("RGBA")
    elif method == "alpha":
        raise CutoutError(f"{path.name} no tiene fondo transparente (cutout.method: alpha)")
    elif method == "colorkey":
        cut = _colorkey(img)
    elif method in ("auto", "rembg"):
        try:
            cut = _rembg(img, model)
        except CutoutError:
            if method == "rembg":
                raise
            cut = _colorkey(img)
    else:
        raise CutoutError(f"cutout.method desconocido: {method}")

    alpha = cut.getchannel("A")
    hist = alpha.histogram()
    coverage = sum(hist[128:]) / max(1, cut.width * cut.height)
    if not 0.01 <= coverage <= 0.97:
        raise CutoutError(
            f"No pude separar el producto de {path.name} (cubre {coverage:.0%} de la foto). Usa una foto con fondo "
            "liso, instala rembg o pon un PNG con fondo transparente en refs/."
        )
    box = alpha.point(lambda v: 255 if v > 16 else 0).getbbox()
    cut = cut.crop(box)
    p = int(max(cut.size) * pad)
    framed = Image.new("RGBA", (cut.width + 2 * p, cut.height + 2 * p), (0, 0, 0, 0))
    framed.paste(cut, (p, p))
    framed.save(dest)
    return dest


def hero_reference(project) -> Path:
    """The photo used for compositing: subject.hero_ref if set, else the first reference."""
    ref = project.vehicle.get("hero_ref")
    if ref:
        p = Path(ref) if Path(ref).is_absolute() else project.dir / ref
        if not p.exists():
            raise CutoutError(f"subject.hero_ref no existe: {p}")
        return p
    if not project.references:
        raise CutoutError("No hay fotos en refs/ para recortar el producto")
    return project.references[0]


def product_cutout(project) -> Path:
    import os

    cfg = project.settings.get("cutout") or {}
    method = os.getenv("VIDIOS_CUTOUT_METHOD") or cfg.get("method", "auto")
    return cut_out(hero_reference(project), project.dir / "output" / "cutouts",
                   method, cfg.get("model", "isnet-general-use"))
