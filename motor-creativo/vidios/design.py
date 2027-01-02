"""Ad designs (feed post, story, banner) with CORRECT text.

AI image models still misspell text, so the AI only makes the photograph (with clean empty space where the text
goes) and the text is typeset here with real fonts: exact spelling, accents and prices, auto-fit to its box,
guaranteed readable contrast (WCAG 4.5:1), brand colors, logo and CTA button.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

from .config import Project, load_named
from .voice import avoided_in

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
DEFAULT_COLORS = {"text": "#FFFFFF", "muted": "#D5D9DF", "primary": "#FFFFFF", "on_primary": "#0B0B0C",
                  "accent": "#E63946", "on_accent": "#FFFFFF", "dark": "#121417", "dark_muted": "#4A5058"}
ART_KEYS = ("effect", "skew", "outline", "marks", "watermark", "underline", "rotate")
BADGE_KINDS = {"cta", "discount", "tag"}          # drawn as a filled shape with text inside (button / seal / label)


def _number(text: str) -> float | None:
    """'$1,299.00 MXN' → 1299.0 (None if there is no number)."""
    import re

    m = re.search(r"\d[\d.,]*", str(text or ""))
    if not m:
        return None
    raw = m.group(0)
    if raw.count(",") and raw.count("."):
        raw = raw.replace(",", "") if raw.rfind(".") > raw.rfind(",") else raw.replace(".", "").replace(",", ".")
    elif raw.count(",") == 1 and len(raw.split(",")[1]) != 3:
        raw = raw.replace(",", ".")
    else:
        raw = raw.replace(",", "")
    try:
        return float(raw)
    except ValueError:
        return None


def discount_text(copy: dict) -> str:
    """User's discount ('30', '30%', '-30%', '2x1') or computed from price_before → price. Never invented."""
    given = str(copy.get("discount") or "").strip()
    if given:
        if given.replace(".", "").isdigit():
            return f"-{given}%"
        if given.endswith("%") and not given.startswith("-") and given[:-1].replace(".", "").isdigit():
            return f"-{given}"
        return given
    now, before = _number(copy.get("price")), _number(copy.get("price_before"))
    if now and before and before > now:
        pct = round((1 - now / before) * 100)
        return f"-{pct}%" if pct >= 1 else ""
    return ""


class DesignError(RuntimeError):
    pass


# ----------------------------------------------------------------------------- helpers
FONT_DIR = Path(__file__).parent / "fonts"
# Bundled OFL fonts (vidios/fonts/OFL-*.txt), so designs look the same on every computer
NAMED_FONTS = {"display": "Anton-Regular.ttf", "wide": "ArchivoBlack-Regular.ttf", "italic": "Barlow-ExtraBoldItalic.ttf",
               "bold": "Barlow-Bold.ttf", "regular": "Barlow-Regular.ttf"}


def named_font(brand: dict, name: str | None, bold: bool) -> str:
    """Element font: display | wide | italic | bold | regular | a .ttf path. brand.fonts.<name> overrides each one."""
    if name:
        custom = (brand.get("fonts") or {}).get(name)
        if custom and Path(custom).exists():
            return custom
        if name in NAMED_FONTS and (FONT_DIR / NAMED_FONTS[name]).exists():
            return str(FONT_DIR / NAMED_FONTS[name])
        if Path(name).exists():
            return name
    return _font_path(brand, bold)


def _font_path(brand: dict, bold: bool) -> str:
    key = "font" if bold else "font_regular"
    if brand.get(key) and Path(brand[key]).exists():
        return brand[key]
    if not bold and brand.get("font") and Path(brand["font"]).exists():
        return brand["font"]
    bundled = FONT_DIR / NAMED_FONTS["bold" if bold else "regular"]
    if bundled.exists():
        return str(bundled)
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


def _balance(draw, lines: list[str], font) -> list[str]:
    """Same number of lines, as even as possible: no single word left alone on the last one."""
    text = " ".join(lines)
    width = int(max((draw.textlength(ln, font=font) for ln in lines), default=0))
    best = lines
    while len(lines) > 1 and width > 0:
        width = int(width * 0.95)
        trial = _wrap(draw, text, font, width)
        if len(trial) > len(lines) or max(draw.textlength(ln, font=font) for ln in trial) > width:
            break
        best = trial
    return best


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


def _veil_mask(img, box: tuple[int, int, int, int], text_rgb, feather: int = 40):
    """Feathered mask (and tone) that brings the area behind text to contrast >= 4.5:1, or (None, tone)."""
    from PIL import Image, ImageDraw, ImageFilter, ImageStat

    x0, y0, x1, y1 = box
    tone = (0, 0, 0) if _luminance(text_rgb) > 0.4 else (255, 255, 255)
    if x1 <= x0 or y1 <= y0:
        return None, tone
    for step in range(0, 9):
        if step == 0:
            test, mask = img, None
        else:
            mask = Image.new("L", img.size, 0)
            ImageDraw.Draw(mask).rounded_rectangle(
                (x0 - feather // 2, y0 - feather // 2, x1 + feather // 2, y1 + feather // 2), radius=feather,
                fill=int(255 * min(0.9, 0.12 * step)))
            mask = mask.filter(ImageFilter.GaussianBlur(feather / 2))
            test = Image.composite(Image.new("RGB", img.size, tone), img, mask)
        avg = tuple(int(v) for v in ImageStat.Stat(test.crop(box)).mean[:3])
        if contrast(avg, text_rgb) >= 4.5:
            return mask, tone
    return mask, tone


def _ensure_contrast(img, box: tuple[int, int, int, int], text_rgb, feather: int = 40):
    """Return img with a soft, feathered veil behind the text box until contrast >= 4.5:1 (WCAG AA)."""
    from PIL import Image

    mask, tone = _veil_mask(img, box, text_rgb, feather)
    return img if mask is None else Image.composite(Image.new("RGB", img.size, tone), img, mask)


def _color(colors: dict, value: str | None, default: str = "text") -> tuple[int, int, int]:
    value = value or default
    return _rgb(colors[value]) if value in colors else _rgb(value)


def _hex(rgb) -> str:
    return "#%02X%02X%02X" % tuple(rgb[:3])


def _mask_layer(name: str, mask, tone, kind: str):
    """Turn a full-canvas L mask into a cropped RGBA Layer."""
    from PIL import Image

    from .composite import Layer

    box = mask.getbbox()
    if not box:
        return None
    rgba = Image.new("RGBA", mask.size, tone + (0,))
    rgba.putalpha(mask)
    return Layer(name, rgba.crop(box), box[0], box[1], kind)


def _scrim_mask(size, side: str, size_frac: float, opacity: float):
    from PIL import Image

    w, h = size
    vertical = side in ("top", "bottom")
    length = h if vertical else w
    span = max(1, int(length * size_frac))
    ramp = [int(255 * opacity * (1 - i / span) ** 1.3) if i < span else 0 for i in range(length)]
    if side in ("bottom", "right"):
        ramp = ramp[::-1]
    strip = Image.new("L", (1, length) if vertical else (length, 1))
    strip.putdata(ramp)
    return strip.resize((w, h))


# ----------------------------------------------------------------------------- art text & promo elements
def _seed(text: str) -> int:

    return int(hashlib.sha1(text.encode("utf-8")).hexdigest()[:8], 16)


def _grunge(mask, strength: float, seed: int):
    """Worn print look: random speckles and thin scratches eaten out of the letters (deterministic per text)."""
    import random

    from PIL import Image, ImageChops, ImageDraw, ImageFilter

    rnd = random.Random(seed)
    w, h = mask.size
    holes = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(holes)
    area = mask.getbbox()
    if not area:
        return mask
    x0, y0, x1, y1 = area
    n = int((x1 - x0) * (y1 - y0) / 900 * strength)
    for _ in range(n):
        cx, cy = rnd.uniform(x0, x1), rnd.uniform(y0, y1)
        r = rnd.uniform(0.6, 2.6) * (1 + strength)
        d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=255)
    for _ in range(int(14 * strength)):            # dry-brush scratches
        cx, cy = rnd.uniform(x0, x1), rnd.uniform(y0, y1)
        length = rnd.uniform(0.05, 0.25) * (x1 - x0)
        d.line((cx, cy, cx + length, cy + rnd.uniform(-3, 3)), fill=255, width=max(1, int(rnd.uniform(1, 3))))
    holes = holes.filter(ImageFilter.GaussianBlur(0.7))
    return ImageChops.subtract(mask, holes)


def _skew(img, skew: float, center_y: float):
    """Italic-style shear around a horizontal line (positive = leans right)."""
    from PIL import Image

    if not skew:
        return img
    return img.transform(img.size, Image.AFFINE, (1, skew, -skew * center_y, 0, 1, 0), Image.BICUBIC)


def _art_text(W: int, H: int, el: dict, text: str, font_path: str, start: int, colors: dict, probe):
    """Display text rendered as artwork (effects the live editor can't redraw): returns (RGBA canvas, meta)."""
    from PIL import Image, ImageChops, ImageDraw, ImageFont

    x, y, bw, bh = (round(v * d) for v, d in zip(el["box"], (W, H, W, H)))
    align = el.get("align", "left")
    marks = el.get("marks") or ""
    mark_font = None
    font, lines, lh = fit_text(probe, text, font_path, bw, bh, start, line_gap=float(el.get("line_gap", 1.02)))
    top_trim = 0
    if el.get("fit") == "width":
        # one line that fills the box width, sized by the real glyph height (posters: "250SR" edge to edge)
        size = max(12, start)
        for _ in range(40):
            f = ImageFont.truetype(font_path, size)
            l, t, r, b = f.getbbox(text)
            if (r - l) <= bw and (b - t) <= bh:
                grow = min(bw / max(1, r - l), bh / max(1, b - t))
                if grow < 1.02:
                    break
                size = int(size * min(grow, 1.25))
            else:
                size = max(12, int(size * 0.94))
        one = ImageFont.truetype(font_path, size)
        l, t, r, b = one.getbbox(text)
        if (b - t) < bh * float(el.get("min_fill", 0.5)) and " " in text.strip():
            # a long name would be tiny on one line: wrap it and fill the box height instead
            font, lines, lh = fit_text(probe, text, font_path, bw, int(bh * 1.25), int(bh * 0.75), line_gap=0.98)
            top_trim = font.getbbox(lines[0])[1]
        else:
            font, lines = one, [text]
            lh, top_trim = b - t, t
    if marks:
        mark_font = ImageFont.truetype(named_font({}, "italic", True), font.size)
        mark_w = probe.textlength(marks + " ", font=mark_font)
        if max(probe.textlength(ln, font=font) for ln in lines) + mark_w > bw:   # keep marks + text inside the box
            font, lines, lh = fit_text(probe, text, font_path, int(bw - mark_w), bh, start)
            mark_font = ImageFont.truetype(named_font({}, "italic", True), font.size)
    fg = _color(colors, el.get("color"))
    glyphs = Image.new("L", (W, H), 0)
    accents = Image.new("L", (W, H), 0)
    gd, ad = ImageDraw.Draw(glyphs), ImageDraw.Draw(accents)
    placed, ty = [], y - top_trim
    for i, ln in enumerate(lines):
        lead = marks and i == 0                      # "///" only before the first line
        lw = probe.textlength(ln, font=font) + (probe.textlength(marks + " ", font=mark_font) if lead else 0)
        lx = x if align == "left" else x + bw - lw if align == "right" else x + (bw - lw) / 2
        if lead:
            ad.text((lx, ty), marks, font=mark_font, fill=255)
            lx += probe.textlength(marks + " ", font=mark_font)
        gd.text((lx, ty), ln, font=font, fill=255)
        placed.append((lx, ty, ln))
        ty += lh
    if el.get("outline"):
        width = max(2, int(font.size * float(el["outline"])))
        outer = Image.new("L", (W, H), 0)
        od = ImageDraw.Draw(outer)
        for lx, ly, ln in placed:
            od.text((lx, ly), ln, font=font, fill=255, stroke_width=width, stroke_fill=255)
        inner = glyphs.copy()
        glyphs = ImageChops.subtract(outer, inner)
    if el.get("underline"):
        gb = glyphs.getbbox() or (x, y, x + bw, y + bh)
        ux0, ux1 = gb[0], gb[2]
        uy = gb[3] + max(4, font.size // 9)            # below the real bottom of the letters, never through them
        ImageDraw.Draw(accents).rectangle((ux0, uy, ux1, uy + max(3, font.size // 14)), fill=255)
    holes = None
    if el.get("effect") == "grunge":
        worn = _grunge(glyphs, float(el.get("grunge", 1.0)), _seed(text))
        holes = ImageChops.subtract(glyphs, worn)       # where the print is worn away
        glyphs = worn
    opacity = float(el.get("opacity", 1.0))
    if opacity < 1:
        glyphs = glyphs.point(lambda v: int(v * opacity))
        accents = accents.point(lambda v: int(v * opacity))
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if el.get("shadow", not (el.get("outline") or el.get("watermark"))):
        from PIL import ImageFilter

        sm = glyphs.filter(ImageFilter.GaussianBlur(max(2, font.size // 16))).point(lambda v: int(v * 0.5))
        sm = ImageChops.offset(sm, max(1, font.size // 40), max(2, font.size // 22))
        if holes is not None:
            sm = ImageChops.subtract(sm, holes.filter(ImageFilter.MaxFilter(3)))   # worn spots show the scene
        shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        shadow.putalpha(sm)
        canvas = Image.alpha_composite(canvas, shadow)
    fill = Image.new("RGBA", (W, H), fg + (0,))
    fill.putalpha(glyphs)
    canvas = Image.alpha_composite(canvas, fill)
    if accents.getbbox():
        acc = Image.new("RGBA", (W, H), _color(colors, el.get("accent_color"), "accent") + (0,))
        acc.putalpha(accents)
        canvas = Image.alpha_composite(canvas, acc)
    canvas = _skew(canvas, float(el.get("skew", 0)), y + bh / 2)
    if el.get("rotate"):
        canvas = canvas.rotate(float(el["rotate"]), resample=Image.BICUBIC, center=(x + bw / 2, y + bh / 2))
    return canvas, {"color": _hex(fg), "used_size": font.size, "placed": placed, "raster": True}


def _chevron(size: int, color, light):
    """Double arrow icon (spec sheets): a solid triangle with a lighter one behind it."""
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = size
    d.polygon([(s * 0.05, s * 0.1), (s * 0.62, s * 0.5), (s * 0.05, s * 0.9), (s * 0.22, s * 0.5)], fill=light)
    d.polygon([(s * 0.3, s * 0.1), (s * 0.95, s * 0.5), (s * 0.3, s * 0.9), (s * 0.48, s * 0.5)], fill=color)
    return img


def spec_row_height(el: dict, H: int, rows: int) -> float:
    """Height of each row of a spec list; `row_max` keeps a list of one or two rows from growing out of proportion."""
    return min(el["box"][3], rows * float(el.get("row_max", 1))) * H / rows


def _specs(W: int, H: int, el: dict, specs: list, brand: dict, colors: dict, probe):
    """Spec list: arrow icon + LABEL (small caps) + value (big), one row per spec, optional zig-zag."""
    from PIL import Image, ImageDraw

    x, y, bw, bh = (round(v * d) for v, d in zip(el["box"], (W, H, W, H)))
    rows = [r for r in specs if isinstance(r, dict) and str(r.get("value", "")).strip()][: int(el.get("max", 8))]
    if not rows:
        return None
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    rh = spec_row_height(el, H, len(rows))
    icon = int(rh * 0.62)
    acc = _color(colors, el.get("accent_color"), "accent")
    light = tuple(int(c + (255 - c) * 0.55) for c in acc) + (255,)
    fg = _color(colors, el.get("color"), "dark")
    bold = named_font(brand, "bold", True)
    regular = bold                                   # labels are bold small caps too (like dealer spec sheets)
    stagger = float(el.get("stagger", 0.0)) * W
    for i, r in enumerate(rows):
        ry = y + i * rh
        rx = x + (stagger if i % 2 else 0)
        canvas.alpha_composite(_chevron(icon, acc + (255,), light), (int(rx), int(ry + (rh - icon) / 2)))
        tx, tw = rx + icon * 1.08, bw - icon * 1.1 - stagger
        label = str(r.get("label", "")).upper()
        f_label, l_lines, _ = fit_text(probe, label, regular, int(tw), int(rh * 0.36), int(rh * 0.34), min_px=10)
        f_value, v_lines, _ = fit_text(probe, str(r["value"]), bold, int(tw), int(rh * 0.5), int(rh * 0.44), min_px=10)
        top = ry + (rh - (f_label.size + f_value.size * 1.05)) / 2
        d.text((tx, top), " ".join(l_lines), font=f_label, fill=fg + (255,))
        d.text((tx, top + f_label.size * 1.05), " ".join(v_lines), font=f_value, fill=fg + (255,))
    return canvas


def _offer_box(W: int, H: int, el: dict, copy: dict, brand: dict, colors: dict, probe):
    """Financing seal: outlined box with LABEL / desde / VALUE / hasta / TERM, slightly rotated."""
    from PIL import Image, ImageDraw

    value = str(copy.get("finance_value") or "").strip()
    if not value:
        return None
    x, y, bw, bh = (round(v * d) for v, d in zip(el["box"], (W, H, W, H)))
    fg = _color(colors, el.get("color"), "text")
    pad = int(min(bw, bh) * 0.08)
    rows = [(str(copy.get("finance_label") or "").upper(), "italic", 0.2),
            (str(el.get("from_text", "desde")).upper(), "regular", 0.07),
            (value.upper(), "display", 0.36),
            (str(el.get("until_text", "hasta")).upper() if copy.get("finance_term") else "", "regular", 0.07),
            (str(copy.get("finance_term") or "").upper(), "italic", 0.18)]
    rows = [r for r in rows if r[0]]
    total = sum(r[2] for r in rows)
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    d.rectangle((x, y, x + bw, y + bh), fill=(0, 0, 0, 70))                 # light tint so it reads on any scene
    d.rectangle((x, y, x + bw, y + bh), outline=fg + (255,), width=max(3, bw // 70))
    cy = y + pad
    inner_h, inner_w = bh - 2 * pad, bw - 2 * pad
    for text, fname, frac in rows:
        hh = inner_h * frac / total
        font, lines, _ = fit_text(probe, text, named_font(brand, fname, True), inner_w, int(hh * 1.05), int(hh * 1.1), min_px=8)
        tw = probe.textlength(lines[0], font=font)
        d.text((x + (bw - tw) / 2, cy), lines[0], font=font, fill=fg + (255,))
        cy += hh
    return canvas.rotate(float(el.get("rotate", -3)), resample=Image.BICUBIC, center=(x + bw / 2, y + bh / 2))


def _logo_luma(logo) -> float:
    from PIL import ImageStat

    a = logo.getchannel("A")
    if not a.getbbox():
        return 0.5
    return _luminance(tuple(ImageStat.Stat(logo.convert("RGB"), a.point(lambda v: 255 if v > 128 else 0)).mean[:3]))


def _plated(logo, behind, mode: str = "auto"):
    """Put a soft plate behind a logo that wouldn't be readable on this part of the scene (white logo on a light
    backdrop, black logo at night). mode: auto | always | never."""
    from PIL import Image, ImageDraw, ImageStat

    if mode == "never" or behind is None:
        return logo
    ll = _logo_luma(logo)
    bl = _luminance(tuple(ImageStat.Stat(behind.convert("RGB")).mean[:3]))
    if mode != "always" and (max(ll, bl) + 0.05) / (min(ll, bl) + 0.05) >= 2.2:
        return logo
    pad = max(6, int(logo.height * 0.22))
    tone = (14, 15, 18, 225) if ll > 0.4 else (255, 255, 255, 235)
    plate = Image.new("RGBA", (logo.width + 2 * pad, logo.height + 2 * pad), (0, 0, 0, 0))
    ImageDraw.Draw(plate).rounded_rectangle((0, 0, plate.width - 1, plate.height - 1), radius=pad, fill=tone)
    plate.alpha_composite(logo, (pad, pad))
    return plate


def _logo_row(W: int, H: int, el: dict, paths: list[str], behind=None):
    from PIL import Image

    x, y, bw, bh = (round(v * d) for v, d in zip(el["box"], (W, H, W, H)))
    logos = []
    region = behind.crop((x, y, x + bw, y + bh)) if behind is not None else None
    for pth in paths:
        if pth and Path(pth).exists():
            im = Image.open(pth).convert("RGBA")
            bb = im.getchannel("A").getbbox()
            im = im.crop(bb) if bb else im
            im.thumbnail((bw, bh), Image.LANCZOS)
            im = _plated(im, region, el.get("plate", "auto"))
            im.thumbnail((bw, bh), Image.LANCZOS)
            logos.append(im)
    if not logos:
        return None
    gap = int(bh * 0.6)
    while sum(i.width for i in logos) + gap * (len(logos) - 1) > bw and logos[0].height > 8:
        logos = [i.resize((max(1, int(i.width * 0.9)), max(1, int(i.height * 0.9))), Image.LANCZOS) for i in logos]
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    cx = x
    for im in logos:
        canvas.alpha_composite(im, (int(cx), int(y + (bh - im.height) / 2)))
        cx += im.width + gap
    return canvas


def _line(W: int, H: int, el: dict, colors: dict, anchors: dict | None = None):
    from PIL import Image, ImageDraw

    anchors = anchors or {}
    if el.get("from"):
        src, dst = anchors.get(el["from"]), anchors.get(el.get("to", "product"))
        if not src or not dst:
            return None                               # no price (or no product): no pointer floating in the air
        sx = (src[0] + src[2]) / 2
        sy = src[3] + H * 0.012
        ex = min(max(sx, dst[0] + (dst[2] - dst[0]) * 0.1), dst[0] + (dst[2] - dst[0]) * 0.9)
        ey = dst[1] + (dst[3] - dst[1]) * float(el.get("depth", 0.12))
        if ey <= sy + H * 0.02:
            return None
        pts = [(sx, sy), (sx, ey)] if abs(ex - sx) < 2 else [(sx, sy), (sx, (sy + ey) / 2), (ex, ey)]
    else:
        pts = [(px * W, py * H) for px, py in el.get("points") or []]
    if len(pts) < 2:
        return None
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    col = _color(colors, el.get("color")) + (255,)
    d.line(pts, fill=col, width=max(2, int(W * float(el.get("width", 0.003)))))
    if el.get("dot", True):
        r = max(4, int(W * 0.008))
        ex, ey = pts[-1]
        d.ellipse((ex - r, ey - r, ex + r, ey + r), fill=col)
    return canvas


def _art_layer(name: str, canvas, kind: str = "art"):
    from .composite import Layer

    if canvas is None:
        return None
    box = canvas.getchannel("A").getbbox()
    return Layer(name[:60], canvas.crop(box), box[0], box[1], kind) if box else None


# ----------------------------------------------------------------------------- safe zones (ads)
SAFE_LAYER_KINDS = ("text", "button", "logo", "art")   # what must stay inside a platform's safe zone
SAFE_ALPHA_MIN = 64                                    # ignore the faint tail of soft text shadows


def resolve_safe_zone(zone, settings: dict | None = None) -> dict | None:
    """Template `safe_zone:` → {top, bottom, left, right} fractions. A name (meta_stories, tiktok…) is looked up in
    settings.ads.safe_zones (the global settings.yaml when no settings are given); a dict is used as is."""
    if not zone:
        return None
    if isinstance(zone, str):
        if settings is None:
            from .config import CONFIG_DIR, load_yaml

            settings = load_yaml(CONFIG_DIR / "settings.yaml")
        zones = ((settings or {}).get("ads") or {}).get("safe_zones") or {}
        if zone not in zones:
            raise DesignError(f"Zona segura desconocida: '{zone}'. Usa una de: {', '.join(zones) or '(ninguna)'} "
                              "(settings.yaml → ads.safe_zones)")
        zone = zones[zone]
    return {k: float(zone.get(k) or 0) for k in ("top", "bottom", "left", "right")}


def safe_zone_rect(template: dict, W: int, H: int) -> tuple[int, int, int, int] | None:
    """Safe zone of a template in pixels (x0, y0, x1, y1), or None if the template declares none."""
    z = resolve_safe_zone(template.get("safe_zone"))
    if z is None:
        return None
    return (round(z["left"] * W), round(z["top"] * H), round(W - z["right"] * W), round(H - z["bottom"] * H))


def _fit_box_in(box: list, zone_frac: tuple[float, float, float, float]) -> list:
    """Move (and shrink only if it is bigger) a fractional [x, y, w, h] box so it lies inside the zone."""
    zx0, zy0, zx1, zy1 = zone_frac
    x, y, w, h = (float(v) for v in box)
    w, h = min(w, zx1 - zx0), min(h, zy1 - zy0)
    x = min(max(x, zx0), zx1 - w)
    y = min(max(y, zy0), zy1 - h)
    return [x, y, w, h]


def _strict_lines(draw, lines: list[str], font, box_w: int, box_h: int, lh: int) -> list[str]:
    """Never let text spill out of its box: drop extra lines and end with '…'; cut a word that is too wide."""
    keep = max(1, box_h // max(1, lh))
    out = list(lines)
    if len(out) > keep:
        out = out[:keep]
        out[-1] = out[-1].rstrip(" ,.;:") + "…"
    fixed = []
    for ln in out:
        while draw.textlength(ln, font=font) > box_w and len(ln) > 1:
            cut = ln[:-2].rstrip(" ,.;:…") if ln.endswith("…") else ln[:-1].rstrip(" ,.;:")
            ln = cut + "…"
        fixed.append(ln)
    return fixed


def layer_bbox(layer, alpha_min: int = SAFE_ALPHA_MIN) -> tuple[int, int, int, int] | None:
    """Canvas bbox of what is really visible in a layer (alpha >= alpha_min)."""
    a = layer.image.getchannel("A").point(lambda v: 255 if v >= alpha_min else 0)
    bb = a.getbbox()
    return (layer.x + bb[0], layer.y + bb[1], layer.x + bb[2], layer.y + bb[3]) if bb else None


def safe_zone_violations(report: dict, kinds: tuple[str, ...] = SAFE_LAYER_KINDS) -> list[str]:
    """Layers (text, price, logo, CTA…) whose visible bbox leaves the safe zone. report = render_design(report=…)."""
    zone = report.get("safe_zone")
    if not zone:
        return []
    x0, y0, x1, y1 = zone
    bad = []
    for lay in report.get("layers") or []:
        bb = lay.get("bbox")
        if lay.get("kind") in kinds and bb and (bb[0] < x0 or bb[1] < y0 or bb[2] > x1 or bb[3] > y1):
            bad.append(f"{lay['name']} {tuple(bb)} fuera de la zona segura {tuple(zone)}")
    return bad


def _draw_safe_zone(img, zone: tuple[int, int, int, int]):
    """Review overlay: tint what the platform's interface covers and outline the safe zone."""
    from PIL import Image, ImageDraw

    over = Image.new("RGBA", img.size, (255, 0, 120, 70))
    ImageDraw.Draw(over).rectangle(zone, fill=(0, 0, 0, 0))
    out = Image.alpha_composite(img.convert("RGBA"), over)
    ImageDraw.Draw(out).rectangle(zone, outline=(255, 0, 120, 255), width=max(2, img.width // 300))
    return out


def element_text(el: dict, copy: dict, brand: dict) -> str:
    """What a text element of a template prints with this copy ('' = nothing)."""
    kind = el["kind"]
    raw = {"brand": brand.get("name", ""), "title": copy.get("title", ""), "subtitle": copy.get("subtitle", ""),
           "cta": copy.get("cta", ""), "price": copy.get("price", ""),
           "price_before": copy.get("price_before", ""), "discount": discount_text(copy),
           "deadline": (el.get("prefix", "") + " " + str(copy["deadline"])).strip() if copy.get("deadline") else "",
           "tag": copy.get("tag") or el.get("text", ""),
           "model": copy.get("model") or copy.get("title", ""),
           "tagline": copy.get("tagline", ""), "legal": copy.get("legal", ""), "footer": copy.get("footer", ""),
           "price_label": copy.get("price_label", "")}.get(kind, el.get("text", ""))
    if el.get("field"):                       # any copy key, e.g. field: model, with optional fallbacks
        raw = next((copy.get(k) for k in [el["field"], *(el.get("fallback") or [])] if copy.get(k)), "")
    return " ".join(str(raw or "").split())


# ----------------------------------------------------------------------------- render
def render_design(template: dict, background: Path, copy: dict, brand: dict, out_path: Path,
                  product: Path | None = None, comp_cfg: dict | None = None, editable: bool = True,
                  report: dict | None = None) -> Path:
    """Compose a design as layers and save flat PNG/JPG + editable files (editor.html, PSD, SVG, layers).

    background: the AI scene (or a finished image). product: optional cut-out of the REAL product; when given and
    the template defines background.product_box, the product is composited pixel-exact on its own layer.
    safe_zone (template): every text/price/logo/CTA box is moved inside the platform's safe zone and text never
    spills out of its box. report: optional dict filled with the safe zone and each layer's visible bbox
    (check it with safe_zone_violations).
    """
    from PIL import Image, ImageDraw, ImageFilter

    from .composite import Layer, compose, flatten

    W, H = template["size"]
    zone = safe_zone_rect(template, W, H)
    if zone is not None:
        # inset a little so soft shadows stay inside too
        m = round(float(template.get("safe_zone_margin", 0.012)) * min(W, H))
        zone_frac = ((zone[0] + m) / W, (zone[1] + m) / H, (zone[2] - m) / W, (zone[3] - m) / H)
    colors = {**DEFAULT_COLORS, **(brand.get("colors") or {})}
    scene = cover(Image.open(background).convert("RGB"), (W, H))
    layers: list[Layer] = [Layer("fondo", scene.convert("RGBA"), 0, 0, "image")]

    scrim = template.get("scrim")
    if scrim:
        lay = _mask_layer("degradado", _scrim_mask((W, H), scrim.get("side", "top"), float(scrim.get("size", 0.5)),
                                                   float(scrim.get("opacity", 0.5))), (0, 0, 0), "shadow-fixed")
        if lay:
            layers.append(lay)

    box = (template.get("background") or {}).get("product_box")
    prod_layers: list = []
    if product is not None and box:
        prod_layers = compose(scene, Image.open(product).convert("RGBA"), box, comp_cfg,
                              (template.get("background") or {}).get("anchor", "bottom"))
        layers += prod_layers[1:]                       # skip compose's own "fondo"

    texts: list[dict] = []
    anchors: dict = {}
    if product is not None and box and prod_layers[-1].meta.get("rect"):
        px_, py_, pw_, ph_ = prod_layers[-1].meta["rect"]
        # the visible top of the product (its silhouette), so a pointer lands on it, not on empty air
        alpha = prod_layers[-1].image.getchannel("A").getbbox() or (0, 0, pw_, ph_)
        anchors["product"] = (px_ + alpha[0], py_ + alpha[1], px_ + alpha[2], py_ + alpha[3])
    probe = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    for idx, el in enumerate(template.get("elements", [])):
        kind = el["kind"]
        if zone is not None and kind != "line" and not el.get("watermark"):
            el = {**el, "box": _fit_box_in(el.get("box") or [0, 0, 1, 1], zone_frac)}
        x, y, bw, bh = (round(v * d) for v, d in zip(el.get("box") or [0, 0, 1, 1], (W, H, W, H)))
        align = el.get("align", "left")

        if kind in ("specs", "offer_box", "logos", "line", "logo2"):
            if kind == "specs":
                art = _specs(W, H, el, copy.get("specs") or [], brand, colors, probe)
            elif kind == "offer_box":
                art = _offer_box(W, H, el, copy, brand, colors, probe)
            elif kind == "logos":
                art = _logo_row(W, H, el, list(brand.get("partner_logos") or []), flatten((W, H), layers))
            elif kind == "logo2":
                art = _logo_row(W, H, {**el, "box": el["box"]}, [brand.get("logo2")], flatten((W, H), layers))
                if art is not None and align != "left":       # right/center alignment for a single logo
                    bb = art.getchannel("A").getbbox()
                    shift = (x + bw - bb[2]) if align == "right" else (x + (bw - (bb[2] - bb[0])) // 2 - bb[0])
                    moved = Image.new("RGBA", art.size, (0, 0, 0, 0))
                    moved.alpha_composite(art.crop(bb), (bb[0] + shift, bb[1]))
                    art = moved
            else:
                art = _line(W, H, el, colors, anchors)
            label = {"specs": "especificaciones", "offer_box": "financiamiento", "logos": "logos aliados",
                     "line": "línea", "logo2": "logo distribuidor"}[kind]
            lay = _art_layer(label, art, "logo" if kind in ("logos", "logo2") else "art")
            if lay and el.get("veil"):               # a list over a photo: same readable contrast as any text
                shown = (lay.x, lay.y, lay.x + lay.image.width, lay.y + lay.image.height)
                mask, tone = _veil_mask(flatten((W, H), layers), shown, _color(colors, el.get("color"), "dark"))
                veil = _mask_layer(f"velo: {kind}", mask, tone, "veil") if mask is not None else None
                if veil:
                    layers.append(veil)
            if lay:
                layers.append(lay)
                if kind == "specs":
                    texts.append({"id": f"specs-{idx}", "kind": "specs", "text": "; ".join(
                        f"{r.get('label', '')}: {r.get('value', '')}" for r in copy.get("specs") or [] if isinstance(r, dict)),
                        "box": [x, y, bw, bh], "raster": True, "size": 0, "used_size": 0, "placed": [],
                        "color": "#000000", "bold": True, "align": "left", "upper": False, "strike": False})
            continue

        if kind == "logo":
            logo_path = brand.get("logo")
            if not logo_path or not Path(logo_path).exists():
                continue
            logo = Image.open(logo_path).convert("RGBA")
            bb = logo.getchannel("A").getbbox()
            logo = logo.crop(bb) if bb else logo
            logo.thumbnail((bw, bh), Image.LANCZOS)
            logo = _plated(logo, flatten((W, H), layers).crop((x, y, x + bw, y + bh)), el.get("plate", "auto"))
            logo.thumbnail((bw, bh), Image.LANCZOS)
            lx = x if align == "left" else x + bw - logo.width if align == "right" else x + (bw - logo.width) // 2
            layers.append(Layer("logo", logo, lx, y + (bh - logo.height) // 2, "logo"))
            continue

        raw = element_text(el, copy, brand)
        if not raw:
            continue
        text = raw.upper() if el.get("upper") else raw
        bold = el.get("weight") == "bold" or kind in ("cta", "title", "price", "discount", "tag", "model")
        font_path = named_font(brand, el.get("font"), bold)
        start = int(float(el.get("size", 0.04)) * H)
        tid = f"{kind}-{idx}"
        meta = {"id": tid, "kind": kind, "text": raw, "box": [x, y, bw, bh], "size": start, "bold": bold,
                "align": align, "upper": bool(el.get("upper")), "strike": kind == "price_before" or bool(el.get("strike"))}

        if any(el.get(k) for k in ART_KEYS):
            # display text as artwork (worn print, italic lean, outline, ///, watermark): pixel-exact text, typed by us
            canvas, extra = _art_text(W, H, el, text, font_path, start, colors, probe)
            if not el.get("watermark") and not el.get("outline"):
                bb = canvas.getchannel("A").getbbox()
                if bb:
                    mask, tone = _veil_mask(flatten((W, H), layers), bb, _color(colors, el.get("color")),
                                            feather=max(16, extra["used_size"] // 3))
                    if mask is not None:
                        veil = _mask_layer(f"velo: {kind}", mask, tone, "veil")
                        if veil:
                            layers.append(veil)
            lay = _art_layer(f"{'marca de agua' if el.get('watermark') else 'título'}: {raw}", canvas)
            if lay:
                layers.append(lay)
            texts.append({**meta, **extra})
            continue

        if kind in BADGE_KINDS or el.get("shape"):
            shape = el.get("shape") or ("circle" if kind == "discount" else "pill")
            role = el.get("bg") or ("accent" if kind in ("discount", "tag") else "primary")
            bg = _rgb(colors.get(role, role))
            fg = _rgb(colors.get(f"on_{role}", "#FFFFFF" if _luminance(bg) < 0.4 else "#000000"))
            if contrast(fg, bg) < 4.5:  # never ship an unreadable button / seal
                fg = (0, 0, 0) if _luminance(bg) > 0.4 else (255, 255, 255)
            if shape == "circle":
                dia = min(bw, bh)
                font, lines, lh = fit_text(probe, text, font_path, int(dia * 0.7), int(dia * 0.55), start)
                btn_w, btn_h = dia, dia
            elif el.get("wrap"):              # a sentence, not a button: up to the whole box, and the shape hugs the text
                font, lines, lh = fit_text(probe, text, font_path, int(bw * 0.86), int(bh * 0.8), start)
                if zone is not None:
                    lines = _strict_lines(probe, lines, font, int(bw * 0.86), int(bh * 0.8), lh)
                lines = _balance(probe, lines, font)
                btn_h = min(bh, lh * len(lines) + int(lh * 0.7))
                btn_w = min(bw, int(max(probe.textlength(ln, font=font) for ln in lines) + lh * 1.6))
            else:
                font, lines, lh = fit_text(probe, text, font_path, int(bw * 0.8), int(bh * 0.6), start)
                if zone is not None:
                    lines = _strict_lines(probe, lines, font, int(bw * 0.8), max(lh, int(bh * 0.6)), lh)
                tw = max(probe.textlength(ln, font=font) for ln in lines)
                btn_w, btn_h = min(bw, int(tw + bh * 1.1)), bh
            bx = x if align == "left" else x + bw - btn_w if align == "right" else x + (bw - btn_w) // 2
            by = y + (bh - btn_h) // 2
            btn = Image.new("RGBA", (btn_w, btn_h), (0, 0, 0, 0))
            d = ImageDraw.Draw(btn)
            if shape == "circle":
                d.ellipse((0, 0, btn_w - 1, btn_h - 1), fill=bg)
            else:
                d.rounded_rectangle((0, 0, btn_w - 1, btn_h - 1), radius=min(btn_h // 2, lh) if el.get("wrap") else btn_h // 2, fill=bg)
            bh_draw = btn_h
            ty, placed = (bh_draw - lh * len(lines)) // 2, []
            for ln in lines:
                lx = (btn_w - d.textlength(ln, font=font)) / 2
                d.text((lx, ty), ln, font=font, fill=fg)
                placed.append((bx + lx, by + ty, ln))
                ty += lh
            label = {"cta": "botón", "discount": "descuento", "tag": "etiqueta"}.get(kind, kind)
            layers.append(Layer(f"{label}: {raw}"[:60], btn, bx, by, "button"))
            texts.append({**meta, "color": _hex(fg), "used_size": font.size, "placed": placed,
                          "button": {"rect": [bx, by, btn_w, btn_h], "bg": _hex(bg), "fg": _hex(fg), "shape": shape}})
            continue

        fg = _color(colors, el.get("color"))
        font, lines, lh = fit_text(probe, text, font_path, bw, bh, start)
        if zone is not None:
            lines = _strict_lines(probe, lines, font, bw, bh, lh)
        text_h = lh * len(lines)
        widest = int(max(probe.textlength(ln, font=font) for ln in lines))
        tx0 = x if align == "left" else x + bw - widest if align == "right" else x + (bw - widest) // 2
        current = flatten((W, H), layers)
        mask, tone = _veil_mask(current, (max(0, tx0), max(0, y), min(W, tx0 + widest), min(H, y + text_h)), fg,
                                feather=max(16, lh // 2))
        if mask is not None:
            veil = _mask_layer(f"velo: {kind}", mask, tone, "veil")
            if veil:
                layers.append(veil)
        placed, ty = [], y
        for ln in lines:
            lw = probe.textlength(ln, font=font)
            lx = x if align == "left" else x + bw - lw if align == "right" else x + (bw - lw) / 2
            placed.append((lx, ty, ln))
            ty += lh
        # text raster layer = soft shadow + glyphs (for PSD / flat output); SVG and editor keep it as live text
        shadow_tone = (0, 0, 0) if _luminance(fg) > 0.4 else (255, 255, 255)
        smask = Image.new("L", (W, H), 0)
        sd = ImageDraw.Draw(smask)
        off = max(1, font.size // 28)
        for lx, ly, ln in placed:
            sd.text((lx + off, ly + off * 2), ln, font=font, fill=int(255 * 0.55))
        smask = smask.filter(ImageFilter.GaussianBlur(max(2, font.size // 14)))
        txt = Image.new("RGBA", (W, H), shadow_tone + (0,))
        txt.putalpha(smask)
        td = ImageDraw.Draw(txt)
        for lx, ly, ln in placed:
            td.text((lx, ly), ln, font=font, fill=fg + (255,))
            if meta["strike"]:                       # old price: a clean line through the middle of the digits
                l, t_, r, b = td.textbbox((lx, ly), ln, font=font)
                mid = (t_ + b) / 2
                td.line((l - 2, mid, r + 2, mid), fill=fg + (255,), width=max(2, font.size // 12))
        bbox = txt.getchannel("A").getbbox()
        if bbox:
            layers.append(Layer(f"texto: {raw}"[:60], txt.crop(bbox), bbox[0], bbox[1], "text"))
        texts.append({**meta, "color": _hex(fg), "used_size": font.size, "placed": placed})
        anchors[kind] = (min(p[0] for p in placed), placed[0][1],
                         max(p[0] + probe.textlength(p[2], font=font) for p in placed), placed[-1][1] + lh)

    flat = flatten((W, H), layers)
    if report is not None:
        report.update(size=[W, H], safe_zone=list(zone) if zone else None,
                      layers=[{"name": lay.name, "kind": lay.kind, "bbox": layer_bbox(lay)} for lay in layers])
        report["violations"] = safe_zone_violations(report)
    if zone is not None and template.get("safe_zone_debug"):
        flat = _draw_safe_zone(flat, zone).convert(flat.mode)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    flat.save(out_path.with_suffix(".png"))
    flat.save(out_path.with_suffix(".jpg"), quality=95)
    if editable:
        from .layers import export_editable

        fonts = {"bold": _safe_font(brand, True), "regular": _safe_font(brand, False)}
        export_editable(out_path.parent / "editable" / out_path.stem, out_path.stem, (W, H), layers, texts, fonts)
    return out_path.with_suffix(".png")


def _safe_font(brand: dict, bold: bool) -> str | None:
    try:
        return _font_path(brand, bold)
    except DesignError:
        return None


def _given_facts(project: Project, desc: str):
    """What the letters of a design may say: only what the business says about the product, its prices and its offer."""
    from .ad_copy import Facts
    from .ads import business_text

    copy = project.data.get("copy") or {}
    return Facts(price=str(copy.get("price") or ""), price_before=str(copy.get("price_before") or ""),
                 known=f"{business_text(project, copy)}\n{desc}".lower())


def _brand_voice(project: Project) -> tuple[str, list[str], str]:
    """(voice for Claude, words never used, short key of both: '' if the brand defined no voice)."""
    from .voice import avoid_words, rules_text

    voice = rules_text(project)
    return voice, avoid_words(project), "" if voice == "—" else hashlib.sha256(voice.encode()).hexdigest()[:10]


def _voice_changed(state, key: str, spoken: str, client) -> bool:
    """The saved text was written with another voice and Claude can write it again."""
    return (state is not None and str(state.data.get(f"{key}_voice") or "") != spoken
            and (client is not None or bool(os.getenv("ANTHROPIC_API_KEY"))))


def _keep_saved(new, neutral, saved, never: list[str]) -> bool:
    """Claude did not answer (only the neutral text came back) and the saved text can still be used: it stays, and it is
    written with the new voice the next time."""
    return bool(saved) and new == neutral and not avoided_in(str(saved), never)


def resolve_copy(project: Project, state=None, client=None) -> dict:
    """Project copy wins; missing title/subtitle/cta are written by Claude once and cached."""
    from .director import FALLBACK_COPY, write_copy

    given = {k: (v if isinstance(v, (list, dict)) else str(v))
             for k, v in (project.data.get("copy") or {}).items() if v not in (None, "", [])}
    if all(given.get(k) for k in ("title", "subtitle", "cta")):
        return given
    from .ad_copy import invents

    lang = given.get("language") or (project.settings.get("designs") or {}).get("copy_language", "es")
    desc = project.vehicle.get("description") or ((state.data.get("description") or {}).get("text", "") if state else "")
    voice, never, spoken = _brand_voice(project)
    cached = (state.data.get("copy_auto") if state else None) or {}
    if not cached or _voice_changed(state, "copy_auto", spoken, client):
        from . import prompts

        new = write_copy(desc, prompts.noun_of(project), lang,
                            (project.settings.get("director") or {}).get("model", "claude-sonnet-5-5"),
                            (project.data.get("brand") or {}).get("name", ""), client=client, voice=voice, avoid=never)
        if not _keep_saved(new, FALLBACK_COPY.get(lang, FALLBACK_COPY["es"]), cached, never):
            cached = new
            if state is not None:
                state.data["copy_auto"] = cached
                state.data["copy_auto_voice"] = spoken
                state.save()
    # Checked every time, also what was written before: a price or an offer the business never gave is not printed.
    facts = _given_facts(project, desc)
    safe = FALLBACK_COPY.get(lang, FALLBACK_COPY["es"])
    return {**{k: safe.get(k, "") if invents(str(v), facts) else v for k, v in cached.items()}, **given}


def resolve_slides(project: Project, state, copy: dict, slides: list[dict], client=None) -> list[dict]:
    """Copy for each carousel slide. Yours (copy.slides) wins; the cover uses the main title/subtitle, the closing
    slide the title + price + CTA, and Claude writes the benefit slides in between (cached)."""
    from . import prompts
    from .ad_copy import invents
    from .director import FALLBACK_SLIDES, write_slides

    n = len(slides)
    given = list(copy.get("slides") or [])
    middle = [i for i, sl in enumerate(slides) if sl.get("role", "beneficio") == "beneficio"]
    key = f"slides_auto_{len(middle)}"
    auto = (state.data.get(key) if state is not None else None) or []
    missing = [i for i in middle if i >= len(given) or not ((given[i] or {}).get("title") or (given[i] or {}).get("own"))]
    lang = copy.get("language") or (project.settings.get("designs") or {}).get("copy_language", "es")
    desc = project.vehicle.get("description") or ((state.data.get("description") or {}).get("text", "") if state else "")
    voice, never, spoken = _brand_voice(project)
    if missing and (len(auto) < len(middle) or _voice_changed(state, key, spoken, client)):
        new = write_slides(desc, prompts.noun_of(project), len(middle), lang,
                            (project.settings.get("director") or {}).get("model", "claude-sonnet-5-5"),
                            (project.data.get("brand") or {}).get("name", ""), client=client, voice=voice, avoid=never)
        base = FALLBACK_SLIDES.get(lang, FALLBACK_SLIDES["es"])
        if len(auto) < len(middle) or not _keep_saved(new, [base[k % len(base)] for k in range(len(middle))], auto, never):
            auto = new
            if state is not None:
                state.data[key] = auto
                state.data[f"{key}_voice"] = spoken
                state.save()
    # Checked every time, like resolve_copy: a slide with an invented price or offer becomes a neutral one.
    facts, safe = _given_facts(project, desc), FALLBACK_SLIDES.get(lang, FALLBACK_SLIDES["es"])
    auto = [dict(safe[j % len(safe)]) if any(invents(str(v), facts) for v in sl.values()) else sl for j, sl in enumerate(auto)]
    out = []
    for i, sl in enumerate(slides):
        role = sl.get("role", "beneficio")
        mine = {k: v for k, v in (given[i] if i < len(given) and isinstance(given[i], dict) else {}).items() if v}
        if role == "portada":
            base = {"title": copy.get("title", ""), "subtitle": copy.get("subtitle", "")}
        elif role == "cierre":
            base = {"title": copy.get("title", ""), "subtitle": ""}
        else:
            j = middle.index(i)
            # what a person left out of a slide stays out: it is not filled with the cover's text
            base = {"title": "", "subtitle": ""} if mine.get("own") else auto[j] if j < len(auto) else {}
        out.append({**base, **mine})
    return out


TITLE_KINDS = ("model", "title")
SCENE_FIELDS = ("style", "layout")          # changing these needs a new AI scene; moving the product does not


def apply_design_overrides(tpl: dict, ov: dict | None) -> dict:
    """Per-project tweaks without copying the template (project.yaml → design_overrides.<template>):

        style: neon-rojo            # another scene (generates a new background; the old one is kept)
        layout: "..."               # where the empty space goes in the scene (also a new background)
        product_scale: 1.15         # bigger/smaller product (free: recomposed on the same scene)
        product_shift: [0, -0.04]   # move it (fractions of width/height; free)
        title_font: wide            # display | wide | italic | bold | regular | a .ttf path
        title_color: accent         # any brand color role or #RRGGBB
        hide: [tagline, logo2]      # element kinds to leave out
        elements: {price: {color: accent}}   # any element setting, by kind
    """
    import copy as _copy

    t = _copy.deepcopy(tpl)
    ov = ov or {}
    if ov.get("style"):
        t["style_override"] = ov["style"]
    bg = dict(t.get("background") or {})
    if ov.get("layout"):
        bg["layout"] = ov["layout"]
    box = bg.get("product_box")
    if box and (ov.get("product_scale") or ov.get("product_shift")):
        x, y, w, h = box
        k = max(0.4, min(2.0, float(ov.get("product_scale") or 1)))
        dx, dy = (list(ov.get("product_shift") or [0, 0]) + [0, 0])[:2]
        cx, bottom = x + w / 2, y + h                     # scale around the floor contact (bottom center)
        w2, h2 = w * k, h * k
        bg["product_box"] = [round(cx - w2 / 2 + float(dx), 4), round(bottom - h2 + float(dy), 4), round(w2, 4), round(h2, 4)]
    t["background"] = bg
    hide = set(ov.get("hide") or [])
    patches = dict(ov.get("elements") or {})
    for kind in TITLE_KINDS:
        extra = {}
        if ov.get("title_font"):
            extra["font"] = ov["title_font"]
        if ov.get("title_color"):
            extra["color"] = ov["title_color"]
        if extra:
            patches[kind] = {**extra, **(patches.get(kind) or {})}

    def patch(elements):
        out = []
        for el in elements or []:
            if el.get("kind") in hide:
                continue
            p_ = patches.get(el.get("kind"))
            el = {**el, **p_} if p_ else el
            if el.get("effect") in ("none", None) and "effect" in el:
                el.pop("effect")
            out.append(el)
        return out

    t["elements"] = patch(t.get("elements"))
    if t.get("slides"):
        t["slides"] = [{**sl, "elements": patch(sl.get("elements"))} for sl in t["slides"]]
    return t


def design_overrides(project: Project, name: str) -> dict:
    return dict((project.data.get("design_overrides") or {}).get(name) or {})


def design_template(project: Project, name: str) -> dict:
    """The template as this project sees it (its own YAML if it has one, plus design_overrides)."""
    tpl = apply_design_overrides(load_named("designs", name, project.dir), design_overrides(project, name))
    if isinstance(tpl.get("safe_zone"), str):       # zone by name → this project's settings.ads.safe_zones
        tpl["safe_zone"] = resolve_safe_zone(tpl["safe_zone"], project.settings)
    return tpl


def background_id(project: Project, name: str) -> str:
    """Image-job id of a design background. A scene change (style/layout) gets its own id, so the new scene is
    generated while the old one stays available (switching back costs nothing)."""
    import json as _json

    ov = design_overrides(project, name)
    key = {k: ov[k] for k in SCENE_FIELDS if ov.get(k)}
    if not key:
        return f"fondo-{name}"
    return f"fondo-{name}-{hashlib.sha1(_json.dumps(key, sort_keys=True).encode()).hexdigest()[:6]}"


def design_of_background(project: Project, image_id: str) -> str | None:
    """'fondo-poster-pista' or its scene-specific id 'fondo-poster-pista-1a2b3c' → 'poster-pista'."""
    if not image_id.startswith("fondo-"):
        return None
    from .images import all_design_names

    for name in sorted(all_design_names(project), key=len, reverse=True):
        if image_id in (f"fondo-{name}", background_id(project, name)):
            return name
    return None


def render_designs(project: Project, names: list[str] | None = None, log=print, client=None,
                   out_dir: Path | None = None) -> list[Path]:
    """Every design on its background. A design's own copy edits (design_overrides.<name>.copy, from the studio's
    edit with words) win over the product copy. `out_dir` (default output/designs) e.g. for translations."""
    from .images import design_names, images_state

    names = design_names(project, names)
    if not names:
        raise DesignError("No hay plantillas de diseño (settings.designs.templates o designs: en el proyecto)")
    state = images_state(project)
    if project.data.get("_own_copy"):               # a person wrote every text of this run: Claude writes nothing
        from .design_texts import given_copy

        copy = given_copy(project)
    else:
        copy = resolve_copy(project, state, client)
    brand = dict(project.data.get("brand") or {})

    def here(pth):
        return pth if not pth or Path(pth).is_absolute() else str(project.dir / pth)

    for key in ("logo", "font", "font_regular", "logo2"):
        brand[key] = here(brand.get(key))
    brand["partner_logos"] = [here(x) for x in brand.get("partner_logos") or []]
    brand["fonts"] = {k: here(v) for k, v in (brand.get("fonts") or {}).items()}
    from .images import composite_cfg, design_image, product_over_photo, selected_take, user_background

    out = []
    dest = Path(out_dir) if out_dir else project.output_dir / "designs"
    base_copy = copy
    for name in names:
        copy = {**base_copy, **(design_overrides(project, name).get("copy") or {})}
        tpl = design_template(project, name)
        bid = background_id(project, name)
        take = selected_take(project, bid)
        if not take and bid != f"fondo-{name}":     # new scene not generated yet: keep using the previous one
            bid = f"fondo-{name}"
            take = selected_take(project, bid)
        product = None
        own = user_background(project, tpl)
        if own:
            # your real photo (e.g. the storefront) + the REAL product composited on it
            bg, product = own, product_over_photo(project)
        elif take and take.get("scene_file") and (project.dir / take["scene_file"]).exists():
            # faithful mode: empty AI scene + the REAL product on its own layer (pixel-exact, editable)
            from .cutout import product_cutout

            bg, product = project.dir / take["scene_file"], product_cutout(project)
        else:
            bg = design_image(project, name, tpl)
        if not bg:
            raise DesignError(f"No hay fondo para '{name}': corre primero 'imagenes' (o 'disenos', que lo genera)")
        if tpl.get("slides"):
            slide_copy = resolve_slides(project, state, copy, tpl["slides"], client)
            for i, sl in enumerate(tpl["slides"]):
                sub = {**tpl, **{k: v for k, v in sl.items() if k != "background"}}
                sub["background"] = {**(tpl.get("background") or {}), **(sl.get("background") or {})}
                show = product if sub["background"].get("product_box") else None
                path = render_design(sub, bg, {**copy, **slide_copy[i]}, brand,
                                     dest / f"{name}-{i + 1:02d}", show, composite_cfg(project, tpl))
                out.append(path)
            log(f"  🖼  {name} → {len(tpl['slides'])} láminas ({tpl['size'][0]}x{tpl['size'][1]}) · "
                f"editables en designs/editable/{name}-NN/")
            continue
        path = render_design(tpl, bg, copy, brand, dest / name, product,
                             composite_cfg(project, tpl))
        log(f"  🖼  diseño {name} → {path.name} ({tpl['size'][0]}x{tpl['size'][1]}) · editable en designs/editable/{name}/")
        out.append(path)
    return out
