"""Pixel-faithful compositing: the REAL product (cut out of the user's photo) placed into an AI-generated scene.

The product is never regenerated: shape, labels, logos and printed text stay exactly as photographed. To make it
look photographed IN the scene (not pasted) we:
- clean the cut-out (drop stray blobs, remove background-colored fringe on the edges),
- harmonize exposure and white balance globally toward the scene light (like a camera's exposure/WB; never local
  edits; composite.harmonize = 0 keeps exact pixels),
- wrap a little of the scene's light around the edges, match the scene's camera grain,
- ground it with an occlusion line where it touches, a contact shadow following its real footprint, a cast shadow
  away from the key light, an ambient shadow and an optional floor reflection.
Everything is returned as separate layers so it can be edited later (editor.html / PSD / SVG).
"""

from __future__ import annotations

import math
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


REALISTIC = {"harmonize": 0.5, "light_wrap": 0.3, "grain": "auto", "clean_cutout": True, "defringe": True,
             "occlusion": 0.75, "shadow_opacity": 0.55, "cast_shadow": 0.28, "light_from": "auto",
             "ambient_shadow": 0.25, "reflection": False, "reflection_opacity": 0.22}
EXACT = {"harmonize": 0.0, "light_wrap": 0.0, "grain": 0, "defringe": False, "light_match": 0.0}


def clean_alpha(product, min_frac: float = 0.06):
    """Keep only the product: drop disconnected blobs smaller than min_frac of the largest one."""
    from PIL import Image

    a = product.getchannel("A")
    scale = min(1.0, 320 / max(a.size))
    small = a.resize((max(1, round(a.width * scale)), max(1, round(a.height * scale))), Image.BILINEAR)
    w, h = small.size
    data = [1 if v > 96 else 0 for v in small.tobytes()]
    label = [0] * (w * h)
    sizes = {}
    cur = 0
    for start in range(w * h):
        if data[start] and not label[start]:
            cur += 1
            stack, n = [start], 0
            label[start] = cur
            while stack:
                i = stack.pop()
                n += 1
                x, y = i % w, i // w
                for j in ((i - 1) if x > 0 else -1, (i + 1) if x < w - 1 else -1, i - w, i + w):
                    if 0 <= j < w * h and data[j] and not label[j]:
                        label[j] = cur
                        stack.append(j)
            sizes[cur] = n
    if len(sizes) <= 1:
        return product
    biggest = max(sizes.values())
    keep = {k for k, n in sizes.items() if n >= biggest * min_frac}
    m = Image.new("L", (w, h))
    m.putdata([255 if lab in keep else 0 for lab in label])
    m = m.resize(a.size, Image.BILINEAR).point(lambda v: 255 if v > 40 else 0)
    from PIL import ImageChops, ImageFilter

    m = m.filter(ImageFilter.MaxFilter(5))           # keep the original soft edge of kept parts
    out = product.copy()
    out.putalpha(ImageChops.multiply(a, m))
    return out


def defringe(product, radius: int = 3):
    """Replace the colors of semi-transparent edge pixels with nearby interior colors (removes the old background's
    halo). Opaque pixels are untouched."""
    from PIL import Image, ImageChops, ImageFilter

    a = product.getchannel("A")
    interior = a.point(lambda v: 255 if v >= 250 else 0).filter(ImageFilter.MinFilter(3))
    if not interior.getbbox():
        return product
    rgb = product.convert("RGB")
    blur = ImageFilter.GaussianBlur(radius)
    premul = ImageChops.multiply(rgb, Image.merge("RGB", [interior] * 3)).filter(blur)
    weight = interior.filter(blur)
    # un-premultiply only on the thin edge band (opaque interior pixels are never touched)
    sp, wp = premul.load(), weight.load()
    edge = a.point(lambda v: 255 if 0 < v < 250 else 0).filter(ImageFilter.MaxFilter(3))
    ep, rp = edge.load(), rgb.load()
    bbox = edge.getbbox()
    if not bbox:
        return product
    for y in range(bbox[1], bbox[3]):
        for x in range(bbox[0], bbox[2]):
            if ep[x, y] and wp[x, y] > 8 and a.getpixel((x, y)) < 250:
                k = 255.0 / wp[x, y]
                r, g, b = sp[x, y]
                rp[x, y] = (min(255, int(r * k)), min(255, int(g * k)), min(255, int(b * k)))
    out = rgb.convert("RGBA")
    out.putalpha(a)
    return out


def _stats(img, mask=None):
    from PIL import ImageStat

    st = ImageStat.Stat(img.convert("RGB"), mask)
    if not st.count[0]:
        return (128.0, 128.0, 128.0), 128.0
    m = tuple(float(v) for v in st.mean[:3])
    return m, 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]


def harmonize(product, scene_region, strength: float):
    """Global exposure + white balance toward the scene light, in linear light. Never local: labels, logos and
    contrast relationships inside the product are preserved. strength 0 = exact pixels."""
    if strength <= 0:
        return product
    from PIL import Image

    a = product.getchannel("A")
    (pr, pg, pb), pl = _stats(product, a.point(lambda v: 255 if v > 200 else 0))
    (sr, sg, sb), sl = _stats(scene_region)
    # the hero product stays a bit brighter than the ambient (it has its own key light in a commercial)
    target = max(sl * 1.6, 40.0)
    expo = max(0.55, min(1.2, (target / max(pl, 1.0)) ** (strength * 2.2 * 0.5)))
    gains = []
    for pc, sc in ((pr, sr), (pg, sg), (pb, sb)):
        ratio = (sc / max(sl, 1.0)) / (pc / max(pl, 1.0) if pc > 0 else 1.0)
        gains.append(max(0.82, min(1.22, ratio ** (strength * 0.45))))
    def shoulder(t: float) -> float:            # roll highlights off instead of clipping them (whites keep detail)
        knee = 0.82
        return t if t <= knee else knee + (1 - knee) * (1 - math.exp(-(t - knee) / (1 - knee)))

    luts = []
    for g in gains:
        k = expo * g
        luts += [min(255, round(255 * shoulder(((v / 255) ** 2.2) * k) ** (1 / 2.2))) if k > 1 else
                 round(255 * (((v / 255) ** 2.2) * k) ** (1 / 2.2)) for v in range(256)]
    out = product.convert("RGB").point(luts)
    out.putalpha(a)
    return out


def light_wrap(product, scene_crop, amount: float, radius: int):
    """Let a little scene light spill over the product's edges (what a real lens/atmosphere does)."""
    if amount <= 0:
        return product
    from PIL import Image, ImageChops, ImageFilter

    a = product.getchannel("A")
    band = ImageChops.subtract(a, a.filter(ImageFilter.MinFilter(max(3, radius | 1))))
    band = band.filter(ImageFilter.GaussianBlur(max(1, radius // 2))).point(lambda v: int(v * amount))
    glow = scene_crop.convert("RGB").filter(ImageFilter.GaussianBlur(radius * 2)).resize(product.size)
    rgb = product.convert("RGB")
    lit = ImageChops.screen(rgb, glow)
    out = Image.composite(lit, rgb, band)
    out.putalpha(a)
    return out


def noise_sigma(img) -> float:
    """Camera grain estimate: robust std of the high-pass luminance."""
    from PIL import ImageChops, ImageFilter, ImageStat

    l = img.convert("L")
    if max(l.size) > 800:
        l = l.resize((l.width * 800 // max(l.size), l.height * 800 // max(l.size)))
    hp = ImageChops.difference(l, l.filter(ImageFilter.MedianFilter(3)))
    vals = sorted(hp.tobytes())
    return float(vals[len(vals) // 2]) * 1.4826 + 0.0


def add_grain(product, sigma: float):
    if sigma <= 0.3:
        return product
    from PIL import Image, ImageChops

    noise = Image.effect_noise(product.size, sigma).convert("RGB")     # gaussian, centered on 128
    out = ImageChops.add(product.convert("RGB"), noise, 1.0, -128)      # rgb + (noise - 128), clipped
    out.putalpha(product.getchannel("A"))
    return out


def scene_light_side(scene) -> str:
    """Rough key-light side from the scene's brightness balance (left/right/front)."""
    from PIL import ImageStat

    l = scene.convert("L").resize((64, 64))
    left = ImageStat.Stat(l.crop((0, 0, 24, 64))).mean[0]
    right = ImageStat.Stat(l.crop((40, 0, 64, 64))).mean[0]
    if abs(left - right) < 6:
        return "front"
    return "left" if left > right else "right"


def ground_line(product_alpha, rect) -> dict:
    """Where the product really touches the floor, in scene coordinates.

    A product shot from above at 3/4 (a bike, a shoe) touches the floor at points of different height in the image.
    Those points are the vertices of the lower convex hull of its silhouette; the floor line is the longest hull
    edge whose both ends are in the bottom part of the silhouette. Returns {profile, p0, p1, contacts}.
    """
    x0, y0, w, h = rect
    a = product_alpha.load()
    pw, ph = product_alpha.size
    prof = []
    for x in range(pw):
        yb = -1
        for y in range(ph - 1, -1, -1):
            if a[x, y] > 128:
                yb = y
                break
        if yb >= 0:
            prof.append((x, yb))
    if not prof:
        return {"profile": [], "p0": (x0, y0 + h), "p1": (x0 + w, y0 + h), "contacts": []}
    pts = prof[:: max(1, len(prof) // 400)] + [prof[-1]]
    hull: list = []
    for p in pts:                                    # lower hull (image y grows downward → keep the "max y" side)
        while len(hull) >= 2:
            (ax, ay), (bx, by) = hull[-2], hull[-1]
            if (bx - ax) * (p[1] - ay) - (by - ay) * (p[0] - ax) >= 0:   # b lies above segment a→p: drop it
                hull.pop()
            else:
                break
        hull.append(p)
    ymax = max(y for _, y in prof)
    low = ymax - 0.25 * ph
    # The floor = the longest run of nearly horizontal lower-hull edges in the bottom part (a floor seen in
    # perspective tilts little; the arcs of a wheel or a rounded base are steep and are skipped).
    flat = [(p, q) for p, q in zip(hull, hull[1:])
            if p[1] >= low and q[1] >= low and q[0] > p[0] and abs(q[1] - p[1]) <= 0.36 * (q[0] - p[0])]
    runs: list = []
    for p, q in flat:
        if runs and runs[-1][-1] == p:
            runs[-1].append(q)
        else:
            runs.append([p, q])
    chain = max(runs, key=lambda r: r[-1][0] - r[0][0]) if runs else [max(prof, key=lambda t: t[1])]
    contacts: list = []
    for v in chain:                                  # merge vertices of the same contact (e.g. a tire's flat spot)
        if contacts and v[0] - contacts[-1][-1][0] < max(4, pw * 0.12):
            contacts[-1].append(v)
        else:
            contacts.append([v])
    contacts = [max(group, key=lambda t: t[1]) for group in contacts]
    sx, sy = x0 * 1.0, y0 * 1.0
    chain = [(cx + sx, cy + sy) for cx, cy in chain]
    return {"profile": [(x + sx, y + sy) for x, y in prof], "p0": chain[0], "p1": chain[-1], "chain": chain,
            "contacts": [(cx + sx, cy + sy) for cx, cy in contacts]}


def _floor_y(g: dict, x: float) -> float:
    chain = g.get("chain") or [g["p0"], g["p1"]]
    if x <= chain[0][0]:
        (ax, ay), (bx, by) = chain[0], chain[min(1, len(chain) - 1)]
    elif x >= chain[-1][0]:
        (ax, ay), (bx, by) = chain[max(0, len(chain) - 2)], chain[-1]
    else:
        (ax, ay), (bx, by) = next((p, q) for p, q in zip(chain, chain[1:]) if p[0] <= x <= q[0])
    if bx == ax:
        return ay
    return ay + (by - ay) * (x - ax) / (bx - ax)


def occlusion_shadow(size, product_full, rect, opacity: float, ground: dict | None = None):
    """Dark, tight shadow exactly at each contact point (ambient occlusion)."""
    from PIL import Image, ImageDraw, ImageFilter

    W, H = size
    x, y, w, h = rect
    g = ground or ground_line(product_full.getchannel("A").crop((x, y, x + w, y + h)), rect)
    mask = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(mask)
    # contact width: profile columns lying on the floor line (within a few pixels)
    tol = max(2.0, h * 0.012)
    near = [px for px, py in g["profile"] if abs(py - _floor_y(g, px)) <= tol]
    for cx, cy in g["contacts"]:
        xs = [px for px in near if abs(px - cx) < w * 0.2] or [cx]
        half = max(w * 0.015, (max(xs) - min(xs)) / 2 + w * 0.01)
        mid = (max(xs) + min(xs)) / 2
        eh = max(2.0, h * 0.012)
        d.ellipse((mid - half, cy - eh, mid + half, cy + eh), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(max(1.5, h * 0.007))).point(lambda v: int(v * opacity))
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    layer.putalpha(mask)
    return layer


def footprint_shadow(size, product_full, rect, opacity: float, ground: dict | None = None):
    """Soft shadow on the floor under the product: the area between its silhouette's underside and the floor line,
    plus a thin band along that line (what an overhead/soft key light leaves under any object)."""
    from PIL import Image, ImageDraw, ImageFilter

    W, H = size
    x, y, w, h = rect
    g = ground or ground_line(product_full.getchannel("A").crop((x, y, x + w, y + h)), rect)
    if not g["profile"]:
        return Image.new("RGBA", (W, H), (0, 0, 0, 0))
    (ax, _), (bx, _) = g["p0"], g["p1"]
    pad = max(w * 0.06, (bx - ax) * 0.06)
    depth = max(3.0, h * 0.035)
    mask = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(mask)
    top, bottom = [], []
    for px, py in g["profile"]:
        if ax - pad <= px <= bx + pad:
            fy = _floor_y(g, px)
            top.append((px, min(py, fy) + (fy - min(py, fy)) * 0.55))   # shade the floor, not the object's belly
            bottom.append((px, fy + depth))
    if len(top) >= 2 and len(g["contacts"]) >= 2:
        d.polygon(top + bottom[::-1], fill=255)
    # the silhouette squashed onto the floor, following the floor's tilt: a soft pool mostly hidden under the base
    a = product_full.getchannel("A").crop((x, y, x + w, y + h))
    sh = max(4, int(h * 0.07))
    flat = a.resize((int(w * 0.96), sh), Image.BILINEAR)
    left = x + int(w * 0.02)
    step = 2
    for cx in range(0, flat.width, step):          # each column sits on the floor line at its own x (any tilt)
        col = flat.crop((cx, 0, min(flat.width, cx + step), sh))
        fy = _floor_y(g, left + cx)
        mask.paste(col, (left + cx, int(fy + depth * 0.5 - sh)), col)
    mask = mask.filter(ImageFilter.GaussianBlur(max(3.0, h * 0.02))).point(lambda v: int(v * opacity))
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    layer.putalpha(mask)
    return layer


def cast_shadow(size, product_full, rect, opacity: float, side: str):
    """Long soft shadow thrown away from the key light, lying on the floor behind the product."""
    from PIL import Image, ImageFilter

    W, H = size
    x, y, w, h = rect
    if opacity <= 0:
        return None
    a = product_full.getchannel("A").crop((x, y, x + w, y + h))
    sh = max(6, int(h * 0.32))
    flat = a.resize((w, sh), Image.BILINEAR)
    skew = {"left": 0.9, "right": -0.9, "front": 0.0}.get(side, 0.0)
    out_w = w + int(abs(skew) * sh) + 2
    # shear so the top of the silhouette (far end of the shadow) leans away from the light
    # output (u, v) samples input (u + skew*(v - sh), v): the bottom row stays at the product's feet, the top row
    # (far end of the shadow) shifts sideways, away from the light
    shift = int(abs(skew) * sh)
    off = shift if skew < 0 else 0      # room on the left when the shadow leans left
    coeffs = (1, skew, -skew * sh - off, 0, 1, 0)
    sheared = flat.transform((out_w, sh), Image.AFFINE, coeffs, Image.BILINEAR)
    mask = Image.new("L", (W, H), 0)
    mask.paste(sheared, (x - off, y + h - sh))
    fade = Image.linear_gradient("L").resize((W, sh))       # darker near the contact, fading with distance
    full_fade = Image.new("L", (W, H), 0)
    full_fade.paste(fade, (0, y + h - sh))
    from PIL import ImageChops

    mask = ImageChops.multiply(mask, full_fade)
    mask = mask.filter(ImageFilter.GaussianBlur(max(4, sh * 0.12))).point(lambda v: int(v * opacity))
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    layer.putalpha(mask)
    return layer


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

    cfg = {**REALISTIC, **(cfg or {})}
    W, H = scene.size
    box = (round(box_rel[0] * W), round(box_rel[1] * H), round(box_rel[2] * W), round(box_rel[3] * H))
    if cfg.get("clean_cutout"):
        product = clean_alpha(product)
        bb = product.getchannel("A").getbbox()
        if bb:
            product = product.crop(bb)
    rect = fit_rect(product.width, product.height, box, anchor)
    x, y, w, h = rect
    upscale = w / product.width
    prod = product.resize((w, h), Image.LANCZOS)
    if cfg.get("defringe"):
        prod = defringe(prod, max(2, round(min(w, h) * 0.006)))
    around = scene.crop((max(0, x - w // 3), max(0, y - h // 4), min(W, x + w + w // 3), min(H, y + h + h // 8)))
    strength = float(cfg.get("harmonize", 0) or 0) or float(cfg.get("light_match", 0) or 0)
    prod = harmonize(prod, around, strength)
    prod = light_wrap(prod, scene.crop((x, y, x + w, y + h)), float(cfg.get("light_wrap", 0) or 0),
                      max(2, round(min(w, h) * 0.012)))
    grain = cfg.get("grain", "auto")
    if grain == "auto":
        g = max(0.0, (noise_sigma(around) ** 2 - noise_sigma(prod.convert("RGB")) ** 2)) ** 0.5
    else:
        g = float(grain or 0)
    prod = add_grain(prod, min(g, 12.0))
    prod_full = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    prod_full.paste(prod, (x, y), prod)

    side = cfg.get("light_from", "auto")
    side = scene_light_side(scene) if side in (None, "auto") else side
    layers = [Layer("fondo", scene.convert("RGBA"), 0, 0, "image")]
    if cfg.get("reflection"):
        r = _crop_layer("reflejo", reflection((W, H), prod, rect, float(cfg.get("reflection_opacity", 0.22))), "shadow")
        if r:
            layers.append(r)
    ground = ground_line(prod.getchannel("A"), rect) if anchor == "bottom" else None
    if anchor == "bottom":
        for name, full in (("sombra-proyectada", cast_shadow((W, H), prod_full, rect, float(cfg.get("cast_shadow", 0) or 0), side)),
                           ("sombra", footprint_shadow((W, H), prod_full, rect, float(cfg.get("shadow_opacity", 0.55)), ground)),
                           ("oclusion", occlusion_shadow((W, H), prod_full, rect, float(cfg.get("occlusion", 0) or 0), ground))):
            lay = _crop_layer(name, full, "shadow") if full is not None else None
            if lay:
                layers.append(lay)
    amb = _crop_layer("sombra-suave", ambient_shadow((W, H), prod_full, float(cfg.get("ambient_shadow", 0.25))), "shadow")
    if amb:
        layers.append(amb)
    layers.append(Layer("producto", prod, x, y, "product",
                        {"rect": [x, y, w, h], "anchor": anchor, "light_from": side, "grain": round(g, 2),
                         "harmonize": strength, "upscale": round(upscale, 2),
                         "contacts": [[round(cx), round(cy)] for cx, cy in (ground or {}).get("contacts", [])]}))
    return layers


def flatten(size: tuple[int, int], layers: list[Layer]):
    from PIL import Image

    canvas = Image.new("RGBA", size, (0, 0, 0, 255))
    for lay in layers:
        img = lay.image if lay.image.mode == "RGBA" else lay.image.convert("RGBA")
        canvas.alpha_composite(img, (lay.x, lay.y))
    return canvas.convert("RGB")
