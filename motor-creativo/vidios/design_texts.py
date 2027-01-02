"""The texts a person writes for one design (`textos` of a `disenos` job): what each template prints, what it needs so it
does not come out half empty, whether everything fits and can be read, and a free preview before paying for the background.

They are the business's own words, so they are printed exactly as written. Prices never come here: they are the product's
(`con_precio: false` leaves them out). Everything is checked before spending (service_kinds._est_disenos).
"""

from __future__ import annotations

import base64
import tempfile
from io import BytesIO
from pathlib import Path
from typing import Any

from .design import (
    BADGE_KINDS, _rgb, design_template, discount_text, element_text, fit_text, named_font, render_design,
    resolve_slides, spec_row_height,
)

# option of the job → key of the design copy
COPY_KEYS = {"titulo": "title", "subtitulo": "subtitle", "boton": "cta", "etiqueta": "tag", "descuento": "discount",
             "vigencia": "deadline", "modelo": "model", "pie": "footer", "legal": "legal",
             "credito_etiqueta": "finance_label", "credito_valor": "finance_value", "credito_plazo": "finance_term"}
LABELS = {"title": "título", "subtitle": "texto", "cta": "botón", "tag": "etiqueta", "discount": "descuento",
          "deadline": "vigencia", "model": "modelo", "footer": "texto de abajo", "legal": "letra pequeña",
          "finance_label": "etiqueta del financiamiento", "finance_value": "dato del financiamiento",
          "finance_term": "plazo", "specs": "datos", "slides": "beneficios", "price": "precio",
          "price_before": "precio antes"}
NEEDS = {"title": "Escribe el título del diseño.",
         "price": "Esta plantilla necesita el precio: escríbelo en los datos del producto.",
         "discount": "Escribe el descuento (por ejemplo 20% o 2x1), o el «Precio antes» en los datos del producto.",
         "finance_value": "Escribe el dato del financiamiento (por ejemplo 10% de enganche).",
         "specs": "Escribe al menos un dato para la lista.",
         "slides": "Escribe el título de cada beneficio del carrusel."}
OWN = "pedido"                 # design_overrides.<name>.copy_from: these texts belong to one request, not to the product
MIN_LEGIBLE = 0.0165           # of the width: 18 px on a 1080 px wide piece
MAX_SHRINK = 0.5               # a text may shrink to half its size to fit, never more
FIT_WIDTH_MIN = 0.033          # a title that fills its line: 36 px on a 1080 px wide piece
PREVIEW_WIDTH = 720
CAROUSEL_BENEFITS = 2         # slides in the middle of config/designs/carrusel.yaml


def _one_line(text: str) -> str:
    """The words as written; the line breaks are the design's."""
    return " ".join(text.split())


def copy_of(textos, con_precio: bool = True) -> dict:
    """Design copy of `textos` with every key present: what the person left empty stays empty (nobody fills it in)."""
    copy: dict[str, Any] = {key: _one_line(getattr(textos, name)) for name, key in COPY_KEYS.items()}
    copy["specs"] = [{"label": _one_line(d.label), "value": _one_line(d.value)} for d in textos.datos if d.value.strip()]
    slides = [{"title": _one_line(b.titulo), "subtitle": _one_line(b.texto), "own": True} for b in textos.beneficios]
    copy["slides"] = [{}, *slides, *({"own": True} for _ in range(CAROUSEL_BENEFITS - len(slides)))]
    if not con_precio:
        copy.update(price="", price_before="")
    return copy


def apply(project, names: list[str], opts) -> bool:
    """Put the request's texts in the run (in memory). Without `textos`, the ones of an older request are dropped and
    what that design said before (edited with words) comes back."""
    overrides = project.data.setdefault("design_overrides", {})
    for name in names:
        ov = dict(overrides.get(name) or {})
        if opts.textos is not None:
            if ov.get("copy") and ov.get("copy_from") != OWN:
                ov["copy_before"] = ov["copy"]
            ov.update(copy=copy_of(opts.textos, opts.con_precio), copy_from=OWN)
        elif ov.get("copy_from") == OWN:
            before = ov.pop("copy_before", None)
            ov = {k: v for k, v in ov.items() if k not in ("copy", "copy_from")}
            if before:
                ov["copy"] = before
        overrides[name] = ov
    project.data["_own_copy"] = opts.textos is not None
    return opts.textos is not None


def save(project, names: list[str]) -> None:
    """Keep them in project.yaml, so editing with words or translating that design starts from what it says."""
    from .config import load_yaml
    from .service_work import PROJECT_HEADER, _write_yaml

    pfile = project.dir / "project.yaml"
    data = load_yaml(pfile) or {}
    saved = data.setdefault("design_overrides", {})
    for name in names:
        ov = project.data["design_overrides"].get(name) or {}
        if ov:
            saved[name] = ov
        else:
            saved.pop(name, None)
    _write_yaml(pfile, data, PROJECT_HEADER)


def own_designs(project) -> list[str]:
    """Designs whose texts a person wrote."""
    return [name for name, ov in (project.data.get("design_overrides") or {}).items() if (ov or {}).get("copy_from") == OWN]


def given_copy(project) -> dict:
    """The product's own copy, without asking Claude for what is missing."""
    return {k: v for k, v in (project.data.get("copy") or {}).items() if v not in (None, "", [])}


# ----------------------------------------------------------------------------- checks
def _pages(template: dict, copy: dict, project=None) -> list[tuple[dict, dict]]:
    """(template, copy) of each image the template makes: one, or one per slide."""
    if not template.get("slides"):
        return [(template, copy)]
    n = len(template["slides"])
    texts = resolve_slides(project, None, copy, template["slides"]) if project is not None else \
        [*(copy.get("slides") or []), *[{}] * n][:n]
    return [({**template, **{k: v for k, v in sl.items() if k != "background"},
              "background": {**(template.get("background") or {}), **(sl.get("background") or {})}}, {**copy, **texts[i]})
            for i, sl in enumerate(template["slides"])]


def shown_keys(template: dict) -> set[str]:
    """Copy keys a template prints."""
    keys: set[str] = set()
    for page, _ in _pages(template, {}):
        for el in page.get("elements") or []:
            keys.add(el["kind"])
            keys.update(k for k in [el.get("field"), *(el.get("fallback") or [])] if k)
    if "offer_box" in keys:
        keys.update(("finance_label", "finance_value", "finance_term"))
    if "model" in keys:
        keys.add("title")                    # without a model name it prints the title
    if template.get("slides"):
        keys.add("slides")
    return keys


def missing(template: dict, copy: dict, own: bool) -> list[str]:
    """What the template needs and is not there. `own`: the person wrote the texts, so the title is needed too."""
    needs = [*(["title"] if own else []), *(template.get("needs") or [])]
    middle = sum(1 for sl in template.get("slides") or [] if sl.get("role") == "beneficio")
    if own and middle:
        needs.append("slides")
    have = {**copy, "discount": discount_text(copy), "title": copy.get("title") or copy.get("model"),
            "slides": [s for s in copy.get("slides") or [] if s.get("title")][:middle]}
    return [NEEDS[k] for k in needs if (len(have[k]) < middle if k == "slides" else not have.get(k))]


def _unprintable(text: str, font_path: str) -> str:
    """Characters the font has no drawing for (emoji, other alphabets): they would come out as empty boxes."""
    from PIL import ImageFont

    font = ImageFont.truetype(font_path, 40)

    def drawing(ch: str):
        mask = font.getmask(ch)
        return mask.size, bytes(mask)

    box = drawing("\U0010FFFE")              # never assigned: the font's "I don't have it" box
    return "".join(dict.fromkeys(ch for ch in text if not ch.isspace() and drawing(ch) == box))


def _fits(draw, text: str, font_path: str, w: float, h: float, start: int, width: int) -> bool:
    floor = max(12, int(max(MAX_SHRINK * start, min(start, MIN_LEGIBLE * width))))
    font, lines, lh = fit_text(draw, text, font_path, int(w), int(h), start, min_px=floor)
    return lh * len(lines) <= h and max((draw.textlength(ln, font=font) for ln in lines), default=0) <= w


def _spec_problems(draw, el: dict, copy: dict, brand: dict, size: tuple[int, int]) -> list[str]:
    W, H = size
    rows = [r for r in copy.get("specs") or [] if str(r.get("value") or "").strip()]
    top = int(el.get("max", 8))
    if len(rows) > top:
        return [f"En esta plantilla caben {top} datos: quita {len(rows) - top}."]
    if not rows:
        return []
    font, rh = named_font(brand, "bold", True), spec_row_height(el, H, len(rows))
    width = el["box"][2] * W - rh * 0.62 * 1.1 - float(el.get("stagger", 0)) * W
    out = []
    for r in rows:
        odd = _unprintable(f"{r.get('label', '')}{r['value']}", font)
        if odd:
            out.append(f"Quita de los datos lo que la letra no puede escribir: {odd}")
        for text, box, start in ((str(r.get("label") or "").upper(), rh * 0.36, rh * 0.34), (str(r["value"]), rh * 0.5, rh * 0.44)):
            # one line each (design._specs)
            if text and draw.textlength(text, font=_font(font, max(MIN_LEGIBLE * W, MAX_SHRINK * start))) > width:
                out.append(f"El dato «{text[:40]}» es muy largo: acórtalo.")
    return out


def _font(path: str, size: float):
    from PIL import ImageFont

    return ImageFont.truetype(path, max(10, int(size)))


def problems(template: dict, copy: dict, brand: dict, project=None) -> list[str]:
    """Why these texts would not look right in this template, in words for the business ([] = it is fine)."""
    from PIL import Image, ImageDraw

    draw = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    W, H = template["size"]
    out: list[str] = []
    shown = shown_keys(template)
    for key in (*COPY_KEYS.values(), "specs", "slides"):
        written = any(s.get("title") or s.get("subtitle") for s in copy["slides"]) if key == "slides" else copy.get(key)
        if written and key not in shown:
            out.append(f"Esta plantilla no muestra «{LABELS[key]}»: bórralo o elige otra.")
    for page, texts in _pages(template, copy, project):
        for el in page.get("elements") or []:
            kind = el["kind"]
            if kind == "specs":
                out += _spec_problems(draw, el, texts, brand, (W, H))
                continue
            if kind == "offer_box":
                font = named_font(brand, "display", True)
                odd = _unprintable("".join(str(texts.get(k) or "") for k in ("finance_label", "finance_value", "finance_term")), font)
                if odd:
                    out.append(f"Quita del financiamiento lo que la letra no puede escribir: {odd}")
                continue
            if kind not in LABELS or el.get("watermark"):
                continue
            text = element_text(el, texts, brand)
            if not text:
                continue
            text = text.upper() if el.get("upper") else text
            label = LABELS["title" if kind == "model" and not texts.get("model") else kind]
            bold = el.get("weight") == "bold" or kind in ("cta", "title", "price", "discount", "tag", "model")
            font = named_font(brand, el.get("font"), bold)
            odd = _unprintable(text, font)
            if odd:
                out.append(f"Quita de «{label}» lo que la letra no puede escribir: {odd}")
            w, h = el["box"][2] * W, el["box"][3] * H
            if kind == "discount":
                w = h = min(w, h)
                w, h = w * 0.7, h * 0.55
            elif kind in BADGE_KINDS:
                w, h = w * 0.8, h * 0.6
            if el.get("fit") == "width":          # one line as wide as its box: the longer it is, the smaller it comes out
                fits = draw.textlength(text, font=_font(font, FIT_WIDTH_MIN * W)) <= w
            else:
                fits = _fits(draw, text, font, w, h, int(float(el.get("size", 0.04)) * H), W)
            if not fits:
                where = " en los datos del producto" if kind in ("price", "price_before") else ""
                out.append(f"«{label.capitalize()}» es muy largo para esta plantilla: acórtalo{where}.")
    return list(dict.fromkeys(out))


def check(project, names: list[str]) -> str:
    """Everything to fix before spending, for the designs of a run ('' = ready). Call after `apply`."""
    own = bool(project.data.get("_own_copy"))
    base = given_copy(project)
    found: list[str] = []
    for name in names:
        template = design_template(project, name)
        copy = {**base, **(project.data["design_overrides"].get(name) or {}).get("copy", {})}
        found += missing(template, copy, own)
        if own:
            found += problems(template, copy, project.data.get("brand") or {}, project)
    return " ".join(dict.fromkeys(found))


# ----------------------------------------------------------------------------- free preview
def sample_background(size: tuple[int, int], accent: str = ""):
    """A plain backdrop (wall, floor and a soft light) in place of the scene Higgsfield will make."""
    from PIL import Image, ImageDraw, ImageFilter

    W, H = size
    small = (W // 8, H // 8)
    img = Image.new("RGB", small, (44, 48, 56))
    d = ImageDraw.Draw(img)
    horizon = int(small[1] * 0.72)
    d.rectangle((0, horizon, *small), fill=(30, 33, 39))
    glow = Image.new("L", small, 0)
    ImageDraw.Draw(glow).ellipse((small[0] * 0.1, small[1] * 0.3, small[0] * 0.9, small[1] * 0.85), fill=120)
    try:
        tone = tuple((c + 190) // 2 for c in _rgb(accent)) if accent else (150, 158, 172)
    except Exception:
        tone = (150, 158, 172)
    img = Image.composite(Image.new("RGB", small, tone), img, glow.filter(ImageFilter.GaussianBlur(small[0] / 7)))
    return img.filter(ImageFilter.GaussianBlur(2)).resize((W, H), Image.LANCZOS)


def product_placeholder(path: Path) -> Path:
    """Where the product goes while it has no cut-out yet: a soft rounded block, clearly not a product."""
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (600, 600), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((20, 20, 580, 580), radius=70, fill=(205, 211, 221, 255))
    font = _font(named_font({}, "bold", True), 62)
    for i, line in enumerate(("Aquí va", "tu producto")):
        d.text((300, 255 + i * 78), line, font=font, fill=(58, 64, 74, 255), anchor="mm")
    img.save(path)
    return path


def _ready_cutout(project) -> Path | None:
    """The product already cut out (never cuts here: that takes long and is its own job)."""
    from .service_work import cutout_status

    status = cutout_status(project)
    file = project.dir / status["file"] if status["status"] in ("approved", "review") and status.get("file") else None
    return file if file and file.exists() else None


def preview(project, name: str) -> dict:
    """{images: [base64 JPEG], problem, sample_background}: the design with its real texts, logo and colors. Free."""
    from PIL import Image

    from .images import composite_cfg, product_over_photo, user_background
    from .truth import real_only

    template = design_template(project, name)
    brand = dict(project.data.get("brand") or {})
    for key in ("logo", "logo2", "font", "font_regular"):
        if brand.get(key) and not Path(brand[key]).is_absolute():
            brand[key] = str(project.dir / brand[key])
    brand["partner_logos"] = [x if Path(x).is_absolute() else str(project.dir / x) for x in brand.get("partner_logos") or []]
    copy = {**given_copy(project), **(project.data["design_overrides"].get(name) or {}).get("copy", {})}
    images = []
    with tempfile.TemporaryDirectory(prefix="motor_vista_") as tmp:
        folder = Path(tmp)
        own = user_background(project, template)
        if own:
            background = own
        else:
            background = folder / "fondo.png"
            sample_background(tuple(template["size"]), (brand.get("colors") or {}).get("primary", "")).save(background)
        cut = None
        if not real_only(project) and (template.get("background") or {}).get("product_box"):
            cut = product_over_photo(project) if own else _ready_cutout(project) or product_placeholder(folder / "producto.png")
        for i, (page, texts) in enumerate(_pages(template, copy, project)):
            made = render_design(page, background, texts, brand, folder / f"vista-{i}",
                                 cut if (page.get("background") or {}).get("product_box") else None,
                                 composite_cfg(project, template), editable=False)
            with Image.open(made) as im:
                small = im.convert("RGB")
                small.thumbnail((PREVIEW_WIDTH, PREVIEW_WIDTH * 2))
                buf = BytesIO()
                small.save(buf, "JPEG", quality=82)
                images.append(base64.b64encode(buf.getvalue()).decode())
    return {"images": images, "problem": check(project, [name]), "sample_background": own is None}
