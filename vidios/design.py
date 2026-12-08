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
DEFAULT_COLORS = {"text": "#FFFFFF", "muted": "#D5D9DF", "primary": "#FFFFFF", "on_primary": "#0B0B0C",
                  "accent": "#E63946", "on_accent": "#FFFFFF"}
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


# ----------------------------------------------------------------------------- render
def render_design(template: dict, background: Path, copy: dict, brand: dict, out_path: Path,
                  product: Path | None = None, comp_cfg: dict | None = None, editable: bool = True) -> Path:
    """Compose a design as layers and save flat PNG/JPG + editable files (editor.html, PSD, SVG, layers).

    background: the AI scene (or a finished image). product: optional cut-out of the REAL product; when given and
    the template defines background.product_box, the product is composited pixel-exact on its own layer.
    """
    from PIL import Image, ImageDraw, ImageFilter

    from .composite import Layer, compose, flatten

    W, H = template["size"]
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
    if product is not None and box:
        prod_layers = compose(scene, Image.open(product).convert("RGBA"), box, comp_cfg,
                              (template.get("background") or {}).get("anchor", "bottom"))
        layers += prod_layers[1:]                       # skip compose's own "fondo"

    texts: list[dict] = []
    probe = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    for idx, el in enumerate(template.get("elements", [])):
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
            layers.append(Layer("logo", logo, lx, y + (bh - logo.height) // 2, "logo"))
            continue

        raw = {"brand": brand.get("name", ""), "title": copy.get("title", ""), "subtitle": copy.get("subtitle", ""),
               "cta": copy.get("cta", ""), "price": copy.get("price", ""),
               "price_before": copy.get("price_before", ""), "discount": discount_text(copy),
               "deadline": (el.get("prefix", "") + " " + str(copy["deadline"])).strip() if copy.get("deadline") else "",
               "tag": copy.get("tag") or el.get("text", "")}.get(kind, el.get("text", ""))
        raw = " ".join(str(raw or "").split())
        if not raw:
            continue
        text = raw.upper() if el.get("upper") else raw
        bold = el.get("weight") == "bold" or kind in ("cta", "title", "price", "discount", "tag")
        font_path = _font_path(brand, bold)
        start = int(float(el.get("size", 0.04)) * H)
        tid = f"{kind}-{idx}"
        meta = {"id": tid, "kind": kind, "text": raw, "box": [x, y, bw, bh], "size": start, "bold": bold,
                "align": align, "upper": bool(el.get("upper")), "strike": kind == "price_before" or bool(el.get("strike"))}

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
            else:
                font, lines, lh = fit_text(probe, text, font_path, int(bw * 0.8), int(bh * 0.6), start)
                tw = max(probe.textlength(ln, font=font) for ln in lines)
                btn_w, btn_h = min(bw, int(tw + bh * 1.1)), bh
            bx = x if align == "left" else x + bw - btn_w if align == "right" else x + (bw - btn_w) // 2
            by = y + (bh - btn_h) // 2
            btn = Image.new("RGBA", (btn_w, btn_h), (0, 0, 0, 0))
            d = ImageDraw.Draw(btn)
            if shape == "circle":
                d.ellipse((0, 0, btn_w - 1, btn_h - 1), fill=bg)
            else:
                d.rounded_rectangle((0, 0, btn_w - 1, btn_h - 1), radius=btn_h // 2, fill=bg)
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

    flat = flatten((W, H), layers)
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


def resolve_copy(project: Project, state=None, client=None) -> dict:
    """Project copy wins; missing title/subtitle/cta are written by Claude once and cached."""
    from .director import write_copy

    given = {k: (v if isinstance(v, (list, dict)) else str(v))
             for k, v in (project.data.get("copy") or {}).items() if v not in (None, "", [])}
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


def resolve_slides(project: Project, state, copy: dict, slides: list[dict], client=None) -> list[dict]:
    """Copy for each carousel slide. Yours (copy.slides) wins; the cover uses the main title/subtitle, the closing
    slide the title + price + CTA, and Claude writes the benefit slides in between (cached)."""
    from . import prompts
    from .director import write_slides

    n = len(slides)
    given = list(copy.get("slides") or [])
    middle = [i for i, sl in enumerate(slides) if sl.get("role", "beneficio") == "beneficio"]
    key = f"slides_auto_{len(middle)}"
    auto = (state.data.get(key) if state is not None else None) or []
    missing = [i for i in middle if i >= len(given) or not (given[i] or {}).get("title")]
    if missing and len(auto) < len(middle):
        lang = copy.get("language") or (project.settings.get("designs") or {}).get("copy_language", "es")
        desc = project.vehicle.get("description") or ((state.data.get("description") or {}).get("text", "") if state else "")
        auto = write_slides(desc, prompts.noun_of(project), len(middle), lang,
                            (project.settings.get("director") or {}).get("model", "claude-sonnet-5-5"),
                            (project.data.get("brand") or {}).get("name", ""), client=client)
        if state is not None:
            state.data[key] = auto
            state.save()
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
            base = auto[j] if j < len(auto) else {}
        out.append({**base, **mine})
    return out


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
    from .images import composite_cfg, selected_take

    out = []
    for name in names:
        tpl = load_named("designs", name, project.dir)
        take = selected_take(project, f"fondo-{name}")
        product = None
        if take and take.get("scene_file") and (project.dir / take["scene_file"]).exists():
            # faithful mode: empty AI scene + the REAL product on its own layer (pixel-exact, editable)
            from .cutout import product_cutout

            bg, product = project.dir / take["scene_file"], product_cutout(project)
        else:
            bg = selected_image(project, f"fondo-{name}") or selected_image(project, "01-hero")
        if not bg:
            raise DesignError(f"No hay fondo para '{name}': corre primero 'imagenes' (o 'disenos', que lo genera)")
        if tpl.get("slides"):
            slide_copy = resolve_slides(project, state, copy, tpl["slides"], client)
            for i, sl in enumerate(tpl["slides"]):
                sub = {**tpl, **{k: v for k, v in sl.items() if k != "background"}}
                sub["background"] = {**(tpl.get("background") or {}), **(sl.get("background") or {})}
                show = product if sub["background"].get("product_box") else None
                path = render_design(sub, bg, {**copy, **slide_copy[i]}, brand,
                                     project.output_dir / "designs" / f"{name}-{i + 1:02d}", show, composite_cfg(project, tpl))
                out.append(path)
            log(f"  🖼  {name} → {len(tpl['slides'])} láminas ({tpl['size'][0]}x{tpl['size'][1]}) · "
                f"editables en designs/editable/{name}-NN/")
            continue
        path = render_design(tpl, bg, copy, brand, project.output_dir / "designs" / name, product,
                             composite_cfg(project, tpl))
        log(f"  🖼  diseño {name} → {path.name} ({tpl['size'][0]}x{tpl['size'][1]}) · editable en designs/editable/{name}/")
        out.append(path)
    return out
