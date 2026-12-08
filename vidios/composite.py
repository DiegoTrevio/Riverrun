"""Pixel-faithful compositing: the REAL product (cut out of the user's photo) placed into an AI-generated scene.

The product pixels are never regenerated: labels, logos, text and colors stay exactly as photographed. To make it
sit naturally in the scene we add a contact shadow, a soft ambient shadow, an optional floor reflection and an
optional, small brightness-only light match (hue never changes; settings.composite.light_match = 0 for exact).
Everything is returned as separate layers so it can be edited later (editor.html / PSD / SVG).
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class Layer:
    name: str
    image: object                 # PIL RGBA, cropped to its content
    x: int = 0
    y: int = 0
    kind: str = "image"           # image | product | shadow | text | veil | logo | button
    meta: dict = field(default_factory=dict)


def fit_rect(obj_w: int, obj_h: int, box: tuple[int, int, int, int], anchor: str = "bottom") -> tuple[int, int, int, int]:
    """Largest size of (obj_w, obj_h) inside box keeping aspect; anchored bottom-center (sits on a surface) or center."""
    bx, by, bw, bh = box
    scale = min(bw / obj_w, bh / obj_h)
    w, h = max(1, round(obj_w * scale)), max(1, round(obj_h * scale))
    x = bx + (bw - w) // 2
    y = by + bh - h if anchor == "bottom" else by + (bh - h) // 2
    return x, y, w, h


def _luma(img, mask=None) -> float:
    from PIL import ImageStat

    stat = ImageStat.Stat(img.convert("L"), mask)
    return float(stat.mean[0]) if stat.count[0] else 128.0


def light_match(product, scene_region, strength: float):
    """Nudge product brightness toward the scene's (never its hue). strength 0 = exact pixels."""
    from PIL import ImageEnhance

    if strength <= 0:
        return product
    alpha = product.getchannel("A")
    p_l = _luma(product.convert("RGB"), alpha.point(lambda v: 255 if v > 128 else 0))
    s_l = _luma(scene_region)
    if p_l < 1:
        return product
    factor = max(0.85, min(1.15, 1 + strength * (s_l / p_l - 1)))
    rgb = ImageEnhance.Brightness(product.convert("RGB")).enhance(factor)
    rgb.putalpha(alpha)
    return rgb


def contact_shadow(size: tuple[int, int], rect: tuple[int, int, int, int], opacity: float = 0.55):
    """Soft elliptical shadow where the product touches the surface."""
    from PIL import Image, ImageDraw, ImageFilter

    W, H = size
    x, y, w, h = rect
    mask = Image.new("L", (W, H), 0)
    eh = max(6, int(w * 0.07))
    ImageDraw.Draw(mask).ellipse((x + w * 0.08, y + h - eh * 0.6, x + w * 0.92, y + h + eh * 0.4),
                                 fill=int(255 * opacity))
    mask = mask.filter(ImageFilter.GaussianBlur(max(3, eh * 0.6)))
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    layer.putalpha(mask)
    return layer


def ambient_shadow(size, product_full, opacity: float = 0.3):
    from PIL import Image, ImageChops, ImageFilter

    W, H = size
    a = product_full.getchannel("A")
    shifted = ImageChops.offset(a, 0, max(2, H // 90)).filter(ImageFilter.GaussianBlur(max(4, H // 60)))
    shifted = shifted.point(lambda v: int(v * opacity))
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    layer.putalpha(shifted)
    return layer


def reflection(size, product, rect, opacity: float = 0.22):
    """Mirror of the product on a glossy floor, fading out."""
    from PIL import Image, ImageOps

    W, H = size
    x, y, w, h = rect
    flipped = ImageOps.flip(product)
    fade = ImageOps.invert(Image.linear_gradient("L").resize((w, h))).point(lambda v: int(v * opacity))
    alpha = Image.composite(fade, Image.new("L", (w, h), 0), flipped.getchannel("A"))
    flipped.putalpha(alpha)
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    layer.paste(flipped, (x, y + h), flipped)
    return layer


def _crop_layer(name, full, kind) -> Layer | None:
    box = full.getchannel("A").getbbox()
    if not box:
        return None
    return Layer(name, full.crop(box), box[0], box[1], kind)


def compose(scene, product, box_rel: list[float], cfg: dict | None = None, anchor: str = "bottom") -> list[Layer]:
    """scene: PIL RGB (final size). product: PIL RGBA cutout. Returns layers bottom -> top."""
    from PIL import Image

    cfg = cfg or {}
    W, H = scene.size
    box = (round(box_rel[0] * W), round(box_rel[1] * H), round(box_rel[2] * W), round(box_rel[3] * H))
    rect = fit_rect(product.width, product.height, box, anchor)
    x, y, w, h = rect
    prod = product.resize((w, h), Image.LANCZOS)
    prod = light_match(prod, scene.crop((max(0, x - w // 4), max(0, y), min(W, x + w + w // 4), min(H, y + h))),
                       float(cfg.get("light_match", 0.15)))
    prod_full = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    prod_full.paste(prod, (x, y), prod)

    layers = [Layer("fondo", scene.convert("RGBA"), 0, 0, "image")]
    if cfg.get("reflection"):
        r = _crop_layer("reflejo", reflection((W, H), prod, rect, float(cfg.get("reflection_opacity", 0.22))), "shadow")
        if r:
            layers.append(r)
    if anchor == "bottom":
        s = _crop_layer("sombra", contact_shadow((W, H), rect, float(cfg.get("shadow_opacity", 0.55))), "shadow")
        if s:
            layers.append(s)
    amb = _crop_layer("sombra-suave", ambient_shadow((W, H), prod_full, float(cfg.get("ambient_shadow", 0.3))), "shadow")
    if amb:
        layers.append(amb)
    layers.append(Layer("producto", prod, x, y, "product", {"rect": [x, y, w, h], "anchor": anchor}))
    return layers


def flatten(size: tuple[int, int], layers: list[Layer]):
    from PIL import Image

    canvas = Image.new("RGBA", size, (0, 0, 0, 255))
    for lay in layers:
        img = lay.image if lay.image.mode == "RGBA" else lay.image.convert("RGBA")
        canvas.alpha_composite(img, (lay.x, lay.y))
    return canvas.convert("RGB")
