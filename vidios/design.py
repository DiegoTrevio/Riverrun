"""Ad designs (feed post, story, banner) with CORRECT text.

AI image models still misspell text, so the AI only makes the photograph (with clean empty space where the text
goes) and the text is typeset here with real fonts: exact spelling, accents and prices, auto-fit to its box,
guaranteed readable contrast (WCAG 4.5:1), brand colors, logo and CTA button.
"""

from __future__ import annotations

from pathlib import Path

from .config import Project, load_named

BOLD_FONTS = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
REGULAR_FONTS = [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]
DEFAULT_COLORS = {"text": "#FFFFFF", "muted": "#D5D9DF", "primary": "#FFFFFF", "on_primary": "#0B0B0C"}


class DesignError(RuntimeError):
    pass


# ----------------------------------------------------------------------------- helpers
def _font_path(brand: dict, bold: bool) -> str:
    key = "font" if bold else "font_regular"
    if brand.get(key) and Path(brand[key]).exists():
        return brand[key]
    if not bold and brand.get("font") and Path(brand["font"]).exists():
        return brand["font"]
    for f in (BOLD_FONTS if bold else REGULAR_FONTS):
        if Path(f).exists():
            return f
    raise DesignError("No encontré una fuente .ttf; define brand.font con la ruta de tu tipografía")


def _rgb(color: str) -> tuple[int, int, int]:
    c = str(color).lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        raise DesignError(f"Color inválido: {color} (usa #RRGGBB)")
    return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))


def _luminance(rgb) -> float:
    def ch(v):
        v = v / 255
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = rgb[:3]
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)


def contrast(a, b) -> float:
    la, lb = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def cover(img, size: tuple[int, int]):
    """Scale + center-crop to fill exactly `size`."""
    from PIL import Image

    w, h = size
    scale = max(w / img.width, h / img.height)
    img = img.resize((max(w, round(img.width * scale)), max(h, round(img.height * scale))), Image.LANCZOS)
    left, top = (img.width - w) // 2, (img.height - h) // 2
    return img.crop((left, top, left + w, top + h))


def _scrim(img, side: str, size: float, opacity: float):
    """Dark gradient on one side so text is always readable."""
    from PIL import Image

    w, h = img.size
    vertical = side in ("top", "bottom")
    length = h if vertical else w
    span = max(1, int(length * size))
    ramp = [int(255 * opacity * (1 - i / span) ** 1.3) if i < span else 0 for i in range(length)]
    if side in ("bottom", "right"):
        ramp = ramp[::-1]
    strip = Image.new("L", (1, length) if vertical else (length, 1))
    strip.putdata(ramp)
    mask = strip.resize((w, h))
    return Image.composite(Image.new("RGB", (w, h), (0, 0, 0)), img, mask)


def _wrap(draw, text: str, font, max_w: int) -> list[str]:
    lines, line = [], ""
    for word in text.split():
        trial = f"{line} {word}".strip()
        if draw.textlength(trial, font=font) <= max_w or not line:
            line = trial
        else:
            lines.append(line)
            line = word
    if line:
        lines.append(line)
    return lines


def fit_text(draw, text: str, font_path: str, box_w: int, box_h: int, start_px: int, min_px: int = 12,
             line_gap: float = 1.12):
    """Largest font size (<= start_px) whose wrapped text fits the box. Returns (font, lines, line_height)."""
    from PIL import ImageFont

    size = max(min_px, start_px)
    while True:
        font = ImageFont.truetype(font_path, size)
        lines = _wrap(draw, text, font, box_w)
        asc, desc = font.getmetrics()
        lh = int((asc + desc) * line_gap)
        widest = max((draw.textlength(ln, font=font) for ln in lines), default=0)
        if (lh * len(lines) <= box_h and widest <= box_w) or size <= min_px:
            return font, lines, lh
        size = max(min_px, int(size * 0.92))


def _ensure_contrast(img, box: tuple[int, int, int, int], text_rgb, feather: int = 40):
    """Return img with a soft, feathered veil behind the text box until contrast >= 4.5:1 (WCAG AA)."""
    from PIL import Image, ImageDraw, ImageFilter, ImageStat

    x0, y0, x1, y1 = box
    if x1 <= x0 or y1 <= y0:
        return img
    tone = (0, 0, 0) if _luminance(text_rgb) > 0.4 else (255, 255, 255)
    base = img
    for step in range(1, 9):
        avg = tuple(int(v) for v in ImageStat.Stat(img.crop(box)).mean[:3])
        if contrast(avg, text_rgb) >= 4.5:
            return img
        mask = Image.new("L", img.size, 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            (x0 - feather // 2, y0 - feather // 2, x1 + feather // 2, y1 + feather // 2), radius=feather,
            fill=int(255 * min(0.9, 0.12 * step)))
        mask = mask.filter(ImageFilter.GaussianBlur(feather / 2))
        img = Image.composite(Image.new("RGB", img.size, tone), base, mask)
    return img


def _soft_shadow(img, lines_pos: list[tuple[float, float, str]], font, tone=(0, 0, 0), strength: float = 0.55):
    """Blurred drop shadow under text (reads as real typography, not a hard offset copy)."""
    from PIL import Image, ImageDraw, ImageFilter

    mask = Image.new("L", img.size, 0)
    d = ImageDraw.Draw(mask)
    off = max(1, font.size // 28)
    for x, y, ln in lines_pos:
        d.text((x + off, y + off * 2), ln, font=font, fill=int(255 * strength))
    mask = mask.filter(ImageFilter.GaussianBlur(max(2, font.size // 14)))
    return Image.composite(Image.new("RGB", img.size, tone), img, mask)


def _color(colors: dict, value: str | None, default: str = "text") -> tuple[int, int, int]:
    value = value or default
    return _rgb(colors[value]) if value in colors else _rgb(value)


# ----------------------------------------------------------------------------- render
def render_design(template: dict, background: Path, copy: dict, brand: dict, out_path: Path) -> Path:
    from PIL import Image, ImageDraw

    W, H = template["size"]
    colors = {**DEFAULT_COLORS, **(brand.get("colors") or {})}
    img = cover(Image.open(background).convert("RGB"), (W, H))
    scrim = template.get("scrim")
    if scrim:
        img = _scrim(img, scrim.get("side", "top"), float(scrim.get("size", 0.5)), float(scrim.get("opacity", 0.5)))
    draw = ImageDraw.Draw(img)

    for el in template.get("elements", []):
        kind = el["kind"]
        x, y, bw, bh = (round(v * d) for v, d in zip(el["box"], (W, H, W, H)))
        align = el.get("align", "left")

        if kind == "logo":
            logo_path = brand.get("logo")
            if not logo_path or not Path(logo_path).exists():
                continue
            logo = Image.open(logo_path).convert("RGBA")
            logo.thumbnail((bw, bh), Image.LANCZOS)
            lx = x if align == "left" else x + bw - logo.width if align == "right" else x + (bw - logo.width) // 2
            img.paste(logo, (lx, y + (bh - logo.height) // 2), logo)
            draw = ImageDraw.Draw(img)
            continue

        text = {"brand": brand.get("name", ""), "title": copy.get("title", ""), "subtitle": copy.get("subtitle", ""),
                "cta": copy.get("cta", ""), "price": copy.get("price", "")}.get(kind, el.get("text", ""))
        text = " ".join(str(text or "").split())
        if not text:
            continue
        if el.get("upper"):
            text = text.upper()
        bold = el.get("weight") == "bold" or kind in ("cta", "title", "price")
        font_path = _font_path(brand, bold)
        start = int(float(el.get("size", 0.04)) * H)

        if kind == "cta":
            fg, bg = _rgb(colors["on_primary"]), _rgb(colors["primary"])
            if contrast(fg, bg) < 4.5:  # never ship an unreadable button
                fg = (0, 0, 0) if _luminance(bg) > 0.4 else (255, 255, 255)
            font, lines, lh = fit_text(draw, text, font_path, int(bw * 0.8), int(bh * 0.6), start)
            tw = max(draw.textlength(ln, font=font) for ln in lines)
            btn_w = min(bw, int(tw + bh * 1.1))
            bx = x if align == "left" else x + bw - btn_w if align == "right" else x + (bw - btn_w) // 2
            draw.rounded_rectangle((bx, y, bx + btn_w, y + bh), radius=bh // 2, fill=bg)
            ty = y + (bh - lh * len(lines)) // 2
            for ln in lines:
                draw.text((bx + (btn_w - draw.textlength(ln, font=font)) / 2, ty), ln, font=font, fill=fg)
                ty += lh
            continue

        fg = _color(colors, el.get("color"))
        font, lines, lh = fit_text(draw, text, font_path, bw, bh, start)
        text_h = lh * len(lines)
        widest = int(max(draw.textlength(ln, font=font) for ln in lines))
        tx0 = x if align == "left" else x + bw - widest if align == "right" else x + (bw - widest) // 2
        img = _ensure_contrast(img, (max(0, tx0), max(0, y), min(W, tx0 + widest), min(H, y + text_h)), fg,
                               feather=max(16, lh // 2))
        positions, ty = [], y
        for ln in lines:
            lw = draw.textlength(ln, font=font)
            lx = x if align == "left" else x + bw - lw if align == "right" else x + (bw - lw) / 2
            positions.append((lx, ty, ln))
            ty += lh
        img = _soft_shadow(img, positions, font, (0, 0, 0) if _luminance(fg) > 0.4 else (255, 255, 255))
        draw = ImageDraw.Draw(img)
        for lx, ly, ln in positions:
            draw.text((lx, ly), ln, font=font, fill=fg)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path.with_suffix(".png"))
    img.save(out_path.with_suffix(".jpg"), quality=95)
    return out_path.with_suffix(".png")


def resolve_copy(project: Project, state=None, client=None) -> dict:
    """Project copy wins; missing title/subtitle/cta are written by Claude once and cached."""
    from .director import write_copy

    given = {k: str(v) for k, v in (project.data.get("copy") or {}).items() if v not in (None, "")}
    if all(given.get(k) for k in ("title", "subtitle", "cta")):
        return given
    cached = (state.data.get("copy_auto") if state else None) or {}
    if not cached:
        from . import prompts

        lang = given.get("language") or (project.settings.get("designs") or {}).get("copy_language", "es")
        desc = project.vehicle.get("description") or ((state.data.get("description") or {}).get("text", "") if state else "")
        cached = write_copy(desc, prompts.noun_of(project), lang,
                            (project.settings.get("director") or {}).get("model", "claude-sonnet-5-5"),
                            (project.data.get("brand") or {}).get("name", ""), client=client)
        if state is not None:
            state.data["copy_auto"] = cached
            state.save()
    return {**cached, **given}


def render_designs(project: Project, names: list[str] | None = None, log=print, client=None) -> list[Path]:
    from .images import design_names, images_state, selected_image

    names = design_names(project, names)
    if not names:
        raise DesignError("No hay plantillas de diseño (settings.designs.templates o designs: en el proyecto)")
    state = images_state(project)
    copy = resolve_copy(project, state, client)
    brand = dict(project.data.get("brand") or {})
    for key in ("logo", "font", "font_regular"):
        if brand.get(key) and not Path(brand[key]).is_absolute():
            brand[key] = str(project.dir / brand[key])
    out = []
    for name in names:
        tpl = load_named("designs", name, project.dir)
        bg = selected_image(project, f"fondo-{name}") or selected_image(project, "01-hero")
        if not bg:
            raise DesignError(f"No hay fondo para '{name}': corre primero 'imagenes' (o 'disenos', que lo genera)")
        path = render_design(tpl, bg, copy, brand, project.output_dir / "designs" / name)
        log(f"  🖼  diseño {name} → {path.name} ({tpl['size'][0]}x{tpl['size'][1]})")
        out.append(path)
    return out
