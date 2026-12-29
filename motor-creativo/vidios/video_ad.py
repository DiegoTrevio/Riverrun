"""Vertical 9:16 ad video (~15 s) for Reels / Stories / TikTok from takes that already exist or, without a
commercial yet, from the product's photos (each one becomes a short take with a gentle camera move).

Free: never calls Higgsfield or Claude. Body = selected takes in shot order (best tier available or the one asked),
trimmed so the body fits `duration - end_card_seconds` (the first shot keeps its start: it is the hook), converted to
1080x1920 (crop or blurred padding), optional hook text, then a closing card rendered with Pillow from the design
template `cierre-video` (logo, title, real product, price only from copy.price, CTA button per ad objective) with a
gentle push-in. Every text box of the card sits inside the union of the Meta Stories/Reels and TikTok safe zones.
"""

from __future__ import annotations

import math
import string
import tempfile
from pathlib import Path

from .assemble import _bin, _run, edit_fps, probe
from .config import ConfigError, Project, deep_merge

DEFAULTS = {  # used only if settings.yaml has no video_ad section (the YAML is the source of truth)
    "duration": 15, "end_card_seconds": 3, "fit": "crop", "hook_text": "", "hook_seconds": 2.5,
    "hook": {"box": [0.1, 0.17, 0.8, 0.12], "size": 0.055, "font": "display", "color": "text"},
    "crossfade": 0.3, "push_in": 1.04, "trim": "center", "min_clip_seconds": 1.5,
    "safe_zones": ["meta_stories", "tiktok"], "audio_fade": 1.2, "loudness_lufs": -14, "template": "cierre-video",
    "size": [1080, 1920], "fps": "auto", "crf": 18, "blur_pad": {"blur": 40, "darken": 0.15},
    "photos": {"max": 5, "min_seconds": 2.0, "max_seconds": 4.0, "zoom": 1.12, "close_up": 1.4, "cover_from": 0.7},
}


class VideoAdError(RuntimeError):
    pass


# ============================================================================ config, copy, objective
def ad_config(project: Project, **overrides) -> dict:
    """settings.video_ad <- project.yaml video_ad <- CLI flags (None = not given)."""
    cfg = deep_merge(DEFAULTS, project.settings.get("video_ad") or {})
    cfg = deep_merge(cfg, project.data.get("video_ad") or {})
    cfg.update({k: v for k, v in overrides.items() if v is not None})
    return cfg


def objective_name(project: Project, objective: str | None = None) -> str:
    ads = project.settings.get("ads") or {}
    objectives = ads.get("objectives") or {}
    name = objective or (project.data.get("ads") or {}).get("objective") or ads.get("default_objective") or "whatsapp"
    if name not in objectives:
        raise ConfigError(f"Objetivo '{name}' no existe. Opciones: {', '.join(objectives) or '(ninguno en ads.objectives)'}")
    return name


def cta_for(project: Project, objective: str | None = None) -> dict:
    """{'cta': button text, 'detail': contact line}. The detail only uses real brand.contact data: if any field it
    needs is missing, there is no detail line (never invented)."""
    name = objective_name(project, objective)
    spec = (project.settings.get("ads") or {}).get("objectives", {}).get(name) or {}
    contact = (project.data.get("brand") or {}).get("contact") or {}
    if not isinstance(contact, dict):
        contact = {}
    template = str(spec.get("detail") or "")
    fields = [f for _, f, _, _ in string.Formatter().parse(template) if f]
    values = {f: " ".join(str(contact.get(f) or "").split()) for f in fields}
    detail = template.format(**values).strip() if fields and all(values.values()) else ("" if fields else template.strip())
    return {"cta": str(spec.get("cta") or "").strip(), "detail": detail}


def end_card_copy(project: Project, objective: str | None = None) -> dict:
    """Texts of the closing card. Title from the project copy (or the copy Claude already wrote and cached for the
    designs; never a new call). Price only from project copy.price."""
    given = {k: v for k, v in (project.data.get("copy") or {}).items() if v not in (None, "", [])}
    cached = {}
    try:
        from .images import images_state

        cached = images_state(project).data.get("copy_auto") or {}
    except Exception:  # noqa: BLE001 - a missing/odd state never blocks the ad
        cached = {}
    title = given.get("title") or given.get("model") or cached.get("title") or ""
    price = given.get("price")
    out = {"title": " ".join(str(title).split()), "price": " ".join(str(price).split()) if price not in (None, "") else ""}
    out.update(cta_for(project, objective))
    return out


# ============================================================================ safe area & layout
def safe_insets(project: Project, platforms: list[str] | None = None) -> dict:
    """Union-safe insets (fractions): the stricter value of each side among the platforms."""
    zones = (project.settings.get("ads") or {}).get("safe_zones") or {}
    names = platforms or ad_config(project)["safe_zones"]
    out = {"top": 0.0, "bottom": 0.0, "left": 0.0, "right": 0.0}
    for n in names:
        if n not in zones:
            raise ConfigError(f"Zona segura '{n}' no existe en ads.safe_zones. Opciones: {', '.join(zones)}")
        for side in out:
            out[side] = max(out[side], float(zones[n].get(side, 0)))
    return out


def _rect(ins: dict) -> tuple[float, float, float, float]:
    return ins["left"], ins["top"], 1 - ins["right"], 1 - ins["bottom"]


def layout_area(project: Project, push_in: float | None = None) -> tuple[float, float, float, float]:
    """Area (x0, y0, x1, y1 fractions) where the card may place things: the safe area shrunk toward its center by the
    push-in zoom, so the last (most zoomed) frame still has everything inside the safe area."""
    x0, y0, x1, y1 = _rect(safe_insets(project))
    z = max(1.0, float(push_in if push_in is not None else ad_config(project)["push_in"]))
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    return cx - (cx - x0) / z, cy - (cy - y0) / z, cx + (x1 - cx) / z, cy + (y1 - cy) / z


def clamp_box(box: list[float], area: tuple[float, float, float, float]) -> list[float]:
    """Move (and shrink if needed) a [x, y, w, h] fraction box so it lies inside area."""
    x, y, w, h = (float(v) for v in box)
    ax0, ay0, ax1, ay1 = area
    w, h = min(w, ax1 - ax0), min(h, ay1 - ay0)
    x = min(max(x, ax0), ax1 - w)
    y = min(max(y, ay0), ay1 - h)
    return [round(x, 5), round(y, 5), round(w, 5), round(h, 5)]


def end_card_template(project: Project, push_in: float | None = None) -> dict:
    """The cierre-video design (project YAML + design_overrides) with every box clamped into the safe area."""
    from .design import design_template

    tpl = design_template(project, ad_config(project)["template"])
    area = layout_area(project, push_in)
    tpl["elements"] = [{**el, "box": clamp_box(el.get("box") or [0, 0, 1, 1], area)} for el in tpl.get("elements", [])]
    bg = dict(tpl.get("background") or {})
    if bg.get("product_box"):
        bg["product_box"] = clamp_box(bg["product_box"], area)
    tpl["background"] = bg
    tpl["size"] = list(tpl.get("size") or ad_config(project)["size"])
    return tpl


def _brand(project: Project) -> dict:
    brand = dict(project.data.get("brand") or {})

    def here(p):
        return p if not p or Path(p).is_absolute() else str(project.dir / p)

    for key in ("logo", "font", "font_regular", "logo2"):
        brand[key] = here(brand.get(key))
    brand["fonts"] = {k: here(v) for k, v in (brand.get("fonts") or {}).items()}
    return brand


def _has_text(el: dict, copy: dict, brand: dict) -> bool:
    kind = el.get("kind")
    if kind == "logo":
        return bool(brand.get("logo") and Path(brand["logo"]).exists())
    key = el.get("field") or kind
    return bool(copy.get(key) or el.get("text"))


def layout_boxes(project: Project, objective: str | None = None) -> dict:
    """Pixel boxes of what the closing card and hook draw, plus the safe area, for checks and tools:
    {'size', 'safe': (x0,y0,x1,y1), 'layout_area', 'elements': [{'kind','box':(x0,y0,x1,y1),'text'}],
     'product': box|None, 'hook': box|None, 'push_in', 'anchor': (x, y)}"""
    cfg = ad_config(project)
    tpl = end_card_template(project)
    W, H = tpl["size"]
    copy = end_card_copy(project, objective)
    brand = _brand(project)

    def px(b):
        x, y, w, h = b
        return (round(x * W), round(y * H), round((x + w) * W), round((y + h) * H))

    sx0, sy0, sx1, sy1 = _rect(safe_insets(project))
    elements = [{"kind": el["kind"], "box": px(el["box"]), "text": copy.get(el.get("field") or el["kind"], "")}
                for el in tpl["elements"] if _has_text(el, copy, brand)]
    prod = (tpl.get("background") or {}).get("product_box")
    hook = None
    if str(cfg.get("hook_text") or "").strip():
        hook = px(clamp_box((cfg.get("hook") or {}).get("box") or DEFAULTS["hook"]["box"], (sx0, sy0, sx1, sy1)))
    return {"size": (W, H), "safe": (round(sx0 * W), round(sy0 * H), round(sx1 * W), round(sy1 * H)),
            "layout_area": px(_xywh(layout_area(project))), "elements": elements,
            "product": px(prod) if prod else None, "hook": hook, "push_in": float(cfg["push_in"]),
            "anchor": (round((sx0 + sx1) / 2 * W), round((sy0 + sy1) / 2 * H))}


def _xywh(area):
    x0, y0, x1, y1 = area
    return [x0, y0, x1 - x0, y1 - y0]


# ============================================================================ clip plan
def _allocate(durs: list[float], total: float) -> list[float]:
    """Share `total` seconds among clips as evenly as possible; a clip never gets more than it has."""
    alloc = [0.0] * len(durs)
    left, idx = total, list(range(len(durs)))
    while idx:
        share = left / len(idx)
        short = [i for i in idx if durs[i] <= share]
        if not short:
            for i in idx:
                alloc[i] = share
            break
        for i in short:
            alloc[i] = durs[i]
            left -= durs[i]
            idx.remove(i)
    return alloc


def plan_clips(durations: list[float], body_seconds: float, crossfade: float, min_clip: float = 1.5,
               trim: str = "center") -> tuple[list[dict], float]:
    """Which part of each clip goes in the body. body_seconds is the timeline length (crossfades overlap).

    Returns ([{'index', 'start', 'duration'}], timeline_seconds). The first clip always starts at 0 (hook). With too
    many clips for the time, the later ones are left out so none is shorter than min_clip."""
    if not durations:
        return [], 0.0
    xf = max(0.0, crossfade)
    min_clip = max(min_clip, 2 * xf + 0.1)
    k = len(durations)
    while k > 1 and (body_seconds + xf * (k - 1)) / k < min_clip:
        k -= 1
    durs = durations[:k]
    need = body_seconds + xf * (k - 1)
    alloc = durs if sum(durs) <= need else _allocate(durs, need)
    plan = []
    for i, (d, a) in enumerate(zip(durs, alloc)):
        a = min(d, a)
        start = 0.0 if i == 0 or trim == "start" else max(0.0, (d - a) / 2)
        plan.append({"index": i, "start": round(start, 3), "duration": round(a, 3)})
    timeline = sum(p["duration"] for p in plan) - xf * (len(plan) - 1)
    return plan, round(timeline, 3)


# ============================================================================ photos as takes
def still_images(project: Project, base: Project | None = None) -> list[Path]:
    """Photos for an ad without takes: the photos made for this product that passed the review first, then the ones the business uploaded.
    base = the product without variant (its photos live there)."""
    from .truth import good_images, real_only

    found: list[Path] = []
    # a property only shows its own photos, never one the AI drew before it had this profile
    for p in [] if real_only(project) else [project] if base is None or base.output_dir == project.output_dir else [project, base]:
        found += [f for f, _ in good_images(p) if f not in found]
    found += [f for f in project.references if f not in found]
    return found[: max(1, int(ad_config(project)["photos"]["max"]))]


def ad_clips(project: Project, tier: str | None = None) -> list[Path]:
    """Commercial takes for the ad. A property never uses takes: the AI drew them before it had this profile."""
    from .pipeline import selected_clips
    from .truth import real_only

    return [] if real_only(project) else selected_clips(project, tier)


def ad_revision(project: Project, base: Project | None = None) -> dict:
    """`copy.revision` of the ad: the one of the takes or photos it is made of."""
    from . import truth

    clips = ad_clips(project)
    if clips:
        return truth.of_clips(project, clips)
    made = {f: r for p in [project, base or project] for f, r in truth.good_images(p)}
    return truth.merge([made.get(f, truth.OWN_PHOTO) for f in still_images(project, base)])


def _still_frame(photo: Path, out: Path, cfg: dict) -> Path:
    """Photo → W x H. An almost vertical photo fills the frame; any other goes whole over its own blurred background,
    so the product is never cut."""
    from PIL import Image, ImageFilter, ImageOps

    from .design import cover
    from .media import prepare_reference

    ready, _ = prepare_reference(photo, out.parent / "fotos")
    W, H = cfg["size"]
    img = ImageOps.exif_transpose(Image.open(ready))                 # phone photos carry their rotation apart
    if img.mode in ("RGBA", "LA", "P"):                              # a cut-out goes over white, never over black
        img = img.convert("RGBA")
        img = Image.alpha_composite(Image.new("RGBA", img.size, (255, 255, 255, 255)), img)
    img = img.convert("RGB")
    ratio = (img.width / img.height) / (W / H)                       # 1 = same proportion as the video
    if min(ratio, 1 / ratio) >= float(cfg["photos"]["cover_from"]):
        frame = cover(img, (W, H))
    else:
        small = cover(img, (W // 4, H // 4)).filter(ImageFilter.GaussianBlur(float(cfg["blur_pad"].get("blur", 40)) / 4))
        frame = small.resize((W, H), Image.LANCZOS)
        frame = Image.blend(frame, Image.new("RGB", (W, H)), max(0.0, min(1.0, float(cfg["blur_pad"].get("darken", 0.15)))))
        scale = min(W / img.width, H / img.height)
        whole = img.resize((max(1, round(img.width * scale)), max(1, round(img.height * scale))), Image.LANCZOS)
        frame.paste(whole, ((W - whole.width) // 2, (H - whole.height) // 2))
    frame.save(out)
    return out


def photo_takes(photos: list[Path], body_seconds: float, cfg: dict, folder: Path) -> list[Path]:
    """Silent takes that together fill the body. With few photos for the time, each one comes back as a close-up
    instead of staying still too long."""
    xf = max(0.0, float(cfg["crossfade"]))
    ph = cfg["photos"]
    least = max(float(ph["min_seconds"]), float(cfg["min_clip_seconds"]), 2 * xf + 0.1)
    most = max(float(ph["max_seconds"]), least)
    fit = max(1, int((body_seconds - xf) / (least - xf) + 1e-6))              # more takes than this would be too short
    needed = math.ceil((body_seconds - xf) / (most - xf) - 1e-6)              # fewer than this would be too long
    n = min(fit, max(needed, len(photos)))
    seconds = (body_seconds + xf * (n - 1)) / n
    zoom, close = max(1.0, float(ph["zoom"])), max(1.0, float(ph["close_up"]))
    takes = []
    for i in range(n):
        k = i % len(photos)
        png = folder / f"foto-{k:02d}.png"
        if not png.exists():
            _still_frame(photos[k], png, cfg)
        if (i // len(photos)) % 2:
            z = (close, close * zoom)
        else:
            z = (1.0, zoom) if i % 2 == 0 else (zoom, 1.0)
        takes.append(_zoom_clip(png, folder / f"toma-{i:02d}.mp4", cfg, seconds, z, (0.5, 0.5)))
    return takes


# ============================================================================ rendering
def _vertical_filter(fit: str, W: int, H: int, fps: int, cfg: dict) -> str:
    tail = f"setsar=1,fps={fps},format=yuv420p"
    if fit == "blur_pad":
        bp = cfg.get("blur_pad") or {}
        blur = max(1, int(bp.get("blur", 40)))
        dark = max(0.0, min(1.0, float(bp.get("darken", 0.15))))
        return (f"[0:v]split=2[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},"
                f"boxblur=luma_radius={blur}:luma_power=2:chroma_radius={min(blur, W // 4)}:chroma_power=2,"
                f"eq=brightness={-dark:.3f}[bg];[b]scale={W}:{H}:force_original_aspect_ratio=decrease,setsar=1[fg];"
                f"[bg][fg]overlay=(W-w)/2:(H-h)/2,{tail}[v]")
    if fit != "crop":
        raise ConfigError(f"video_ad.fit '{fit}' no existe. Opciones: crop, blur_pad")
    return f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},{tail}[v]"


def _piece(src: Path, dst: Path, start: float, dur: float, cfg: dict, volume: float):
    """Trimmed clip → W x H, fps, yuv420p, stereo 48k (silent track if the take had none)."""
    W, H = cfg["size"]
    fps = int(cfg["fps"])
    info = probe(src)
    cmd = [_bin("ffmpeg"), "-y", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src)]
    fc = _vertical_filter(cfg["fit"], W, H, fps, cfg)
    if info["has_audio"]:
        fc += f";[0:a]volume={volume},aformat=sample_rates=48000:channel_layouts=stereo[a]"
    else:
        cmd += ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
        fc += ";[1:a]anull[a]"
    cmd += ["-filter_complex", fc, "-map", "[v]", "-map", "[a]", "-t", f"{dur:.3f}",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-c:a", "aac", "-b:a", "192k", str(dst)]
    _run(cmd)


def _last_frame(clip: Path, out: Path) -> Path | None:
    try:
        _run([_bin("ffmpeg"), "-y", "-v", "error", "-sseof", "-0.2", "-i", str(clip), "-frames:v", "1", str(out)])
    except RuntimeError:
        return None
    return out if out.exists() else None


def _card_background(tpl: dict, frame: Path | None, brand: dict, out: Path) -> Path:
    from PIL import Image, ImageFilter

    from .design import _rgb, cover

    W, H = tpl["size"]
    bg = tpl.get("background") or {}
    color = _rgb((brand.get("colors") or {}).get("background") or "#0B0B0C")
    if bg.get("source", "last_frame") == "last_frame" and frame and frame.exists():
        img = cover(Image.open(frame).convert("RGB"), (W, H)).filter(ImageFilter.GaussianBlur(float(bg.get("blur", 28))))
        img = Image.blend(img, Image.new("RGB", (W, H), color), max(0.0, min(1.0, float(bg.get("darken", 0.55)))))
    else:
        img = Image.new("RGB", (W, H), color)
    img.save(out)
    return out


def _product_image(project: Project, log) -> Path | None:
    from .cutout import hero_reference, product_cutout
    from .truth import own_photo, real_only

    if real_only(project):
        return own_photo(project)
    try:
        return product_cutout(project)
    except Exception as exc:  # noqa: BLE001 - fall back to the plain photo
        try:
            ref = hero_reference(project)
        except Exception:  # noqa: BLE001
            log("  ⚠ sin fotos del producto: el cierre va sin producto")
            return None
        log(f"  ⚠ no pude recortar el producto ({exc}); uso la foto completa")
        return ref


def render_end_card(project: Project, objective: str | None, out_path: Path, frame: Path | None = None,
                    log=print) -> Path:
    """Closing card PNG (W x H) with Pillow via design.render_design: product, title, price, CTA, contact."""
    from .design import render_design
    from .images import composite_cfg

    tpl = end_card_template(project)
    brand = _brand(project)
    copy = end_card_copy(project, objective)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    bg = _card_background(tpl, frame, brand, out_path.with_name(out_path.stem + "-fondo.png"))
    product = _product_image(project, log) if (tpl.get("background") or {}).get("product_box") else None
    return render_design(tpl, bg, copy, brand, out_path, product, composite_cfg(project, tpl), editable=False)


def _card_clip(png: Path, dst: Path, cfg: dict, anchor: tuple[float, float]):
    """Closing card with its push-in toward the center of the safe area."""
    return _zoom_clip(png, dst, cfg, float(cfg["end_card_seconds"]), (1.0, max(1.0, float(cfg["push_in"]))), anchor)


def _zoom_clip(png: Path, dst: Path, cfg: dict, seconds: float, zoom: tuple[float, float],
               anchor: tuple[float, float]) -> Path:
    """Still image → silent clip whose zoom goes from zoom[0] to zoom[1] around the anchor."""
    W, H = cfg["size"]
    fps = int(cfg["fps"])
    frames = max(1, round(seconds * fps))
    z0, z1 = zoom
    ax, ay = anchor
    # 2x upscale first so the slow zoom does not wobble
    vf = (f"scale={W * 2}:{H * 2}:flags=lanczos,"
          f"zoompan=z='{z0:.5f}+({z1 - z0:.5f})*on/{max(1, frames - 1)}':x='{ax:.4f}*(iw-iw/zoom)':y='{ay:.4f}*(ih-ih/zoom)':"
          f"d={frames}:s={W}x{H}:fps={fps},setsar=1,format=yuv420p")
    _run([_bin("ffmpeg"), "-y", "-v", "error", "-i", str(png), "-vf", vf, "-frames:v", str(frames),
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-r", str(fps), str(dst)])
    return dst


def _hook_png(project: Project, cfg: dict, out: Path) -> Path | None:
    text = " ".join(str(cfg.get("hook_text") or "").split())
    if not text:
        return None
    from PIL import Image, ImageDraw, ImageFilter

    from .design import DEFAULT_COLORS, _color, fit_text, named_font

    W, H = cfg["size"]
    brand = _brand(project)
    hk = {**DEFAULTS["hook"], **(cfg.get("hook") or {})}
    x0, y0, x1, y1 = _rect(safe_insets(project))
    x, y, w, h = clamp_box(hk["box"], (x0, y0, x1, y1))
    bx, by, bw, bh = round(x * W), round(y * H), round(w * W), round(h * H)
    font_path = named_font(brand, hk.get("font"), True)
    probe_draw = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    font, lines, lh = fit_text(probe_draw, text, font_path, bw, bh, int(float(hk.get("size", 0.055)) * H))
    fg = _color({**DEFAULT_COLORS, **(brand.get("colors") or {})}, hk.get("color"))
    shadow = Image.new("L", (W, H), 0)
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd, td = ImageDraw.Draw(shadow), ImageDraw.Draw(canvas)
    ty = by + (bh - lh * len(lines)) // 2
    stroke = max(2, font.size // 16)
    for ln in lines:
        lx = bx + (bw - probe_draw.textlength(ln, font=font)) / 2
        sd.text((lx, ty + stroke), ln, font=font, fill=200, stroke_width=stroke * 2)
        td.text((lx, ty), ln, font=font, fill=fg + (255,), stroke_width=stroke, stroke_fill=(0, 0, 0, 160))
        ty += lh
    shade = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    shade.putalpha(shadow.filter(ImageFilter.GaussianBlur(max(4, font.size // 6))).point(lambda v: int(v * 0.6)))
    shade.alpha_composite(canvas)
    shade.save(out)
    return out


def output_path(project: Project, objective: str, duration: float) -> Path:
    return project.output_dir / "anuncios" / "video" / f"anuncio-{objective}-{round(duration)}s.mp4"


def make_video_ad(project: Project, objective: str | None = None, duration: float | None = None,
                  tier: str | None = None, log=print, out: Path | None = None, hook: str | None = None,
                  photos_from: Project | None = None) -> Path:
    """Build the 9:16 ad from finished takes, or from the product's photos when there are none (and no tier was asked).
    hook = words on screen in the first seconds, exactly as given. Never calls Higgsfield."""
    cfg = ad_config(project, duration=duration, hook_text=" ".join(hook.split()) if hook and hook.strip() else None)
    objective = objective_name(project, objective)
    total_target = float(cfg["duration"])
    card_s = float(cfg["end_card_seconds"])
    if total_target <= card_s + 1:
        raise ConfigError(f"La duración ({total_target:g} s) debe ser mayor que el cierre ({card_s:g} s) + 1 s")
    clips = ad_clips(project, tier)
    cfg["fps"] = edit_fps(cfg.get("fps"), clips)
    photos = [] if clips or tier else still_images(project, photos_from)
    if photos:
        with tempfile.TemporaryDirectory() as tmp:
            log(f"  🖼  sin tomas de comercial: el anuncio se arma con {len(photos)} foto(s) del producto")
            body = total_target - card_s + max(0.0, float(cfg["crossfade"]))
            takes = photo_takes(photos, body, cfg, Path(tmp))
            return _render_ad(project, cfg, objective, takes, out, log)
    if not clips:
        where = f" en calidad '{tier}'" if tier else ""
        raise VideoAdError(f"No hay tomas terminadas{where} para el anuncio. Corre primero 'generar' "
                           f"(python -m vidios generar {project.dir.name}).")
    return _render_ad(project, cfg, objective, clips, out, log)


def _render_ad(project: Project, cfg: dict, objective: str, clips: list[Path], out: Path | None, log) -> Path:
    """Takes → body + hook + closing card + audio."""
    total_target, card_s = float(cfg["duration"]), float(cfg["end_card_seconds"])
    W, H = cfg["size"]
    fps = int(cfg["fps"])
    xf = max(0.0, float(cfg["crossfade"]))
    music = (project.data.get("edit") or {}).get("music")
    volume = float((project.data.get("edit") or {}).get("engine_volume", 0.6)) if music else 1.0

    infos = [probe(c) for c in clips]
    body_target = total_target - card_s + xf
    plan, body_t = plan_clips([i["duration"] for i in infos], body_target, xf, float(cfg["min_clip_seconds"]),
                              str(cfg.get("trim", "center")))
    if len(plan) < len(clips):
        log(f"  ✂ caben {len(plan)} de {len(clips)} tomas en {total_target:g} s (mínimo {cfg['min_clip_seconds']} s c/u)")
    if body_t < body_target - 0.05:
        log(f"  ⚠ solo hay {body_t:.1f} s de tomas: el anuncio durará {body_t + card_s - xf:.1f} s en vez de "
            f"{total_target:g} s")
    total = body_t + card_s - xf
    out = out or output_path(project, objective, total_target)
    out.parent.mkdir(parents=True, exist_ok=True)

    sx0, sy0, sx1, sy1 = _rect(safe_insets(project))
    with tempfile.TemporaryDirectory() as tmp:
        tmpd = Path(tmp)
        pieces = []
        for p in plan:
            src = clips[p["index"]]
            log(f"  ⚙ {src.name}: {p['start']:.1f}–{p['start'] + p['duration']:.1f} s → {W}x{H} ({cfg['fit']})")
            dst = tmpd / f"p{p['index']:02d}.mp4"
            _piece(src, dst, p["start"], p["duration"], cfg, volume)
            pieces.append(dst)
        durs = [probe(p)["duration"] for p in pieces]
        body_t = sum(durs) - xf * (len(durs) - 1)
        total = body_t + card_s - xf

        card_png = render_end_card(project, objective, out.parent / f"cierre-{objective}.png",
                                   _last_frame(pieces[-1], tmpd / "last.png"), log)
        card = tmpd / "card.mp4"
        _card_clip(card_png, card, cfg, ((sx0 + sx1) / 2, (sy0 + sy1) / 2))

        inputs: list[str] = []
        for p in pieces:
            inputs += ["-i", str(p)]
        ci = len(pieces)
        inputs += ["-i", str(card)]
        filters: list[str] = []
        n = len(pieces)
        if n == 1:
            filters += ["[0:v]null[vb]", "[0:a]anull[ab]"]
        elif xf > 0:
            vl, al, off = "0:v", "0:a", 0.0
            for i in range(1, n):
                off += durs[i - 1] - xf
                filters.append(f"[{vl}][{i}:v]xfade=transition=fade:duration={xf:.3f}:offset={off:.3f}[v{i}]")
                filters.append(f"[{al}][{i}:a]acrossfade=d={xf:.3f}[a{i}]")
                vl, al = f"v{i}", f"a{i}"
            filters += [f"[{vl}]null[vb]", f"[{al}]anull[ab]"]
        else:
            pairs = "".join(f"[{i}:v][{i}:a]" for i in range(n))
            filters.append(f"{pairs}concat=n={n}:v=1:a=1[vb][ab]")

        vbody = "vb"
        hook = _hook_png(project, cfg, tmpd / "hook.png")
        nxt = ci + 1
        if hook:
            hs = max(0.8, min(float(cfg.get("hook_seconds", 2.5)), body_t))
            inputs += ["-loop", "1", "-framerate", str(fps), "-t", f"{hs:.3f}", "-i", str(hook)]
            filters.append(f"[{nxt}:v]format=rgba,fade=t=in:st=0:d=0.3:alpha=1,"
                           f"fade=t=out:st={max(0.0, hs - 0.4):.3f}:d=0.4:alpha=1[hk]")
            filters.append(f"[vb][hk]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[vh]")
            vbody = "vh"
            nxt += 1
        if xf > 0:
            filters.append(f"[{vbody}][{ci}:v]xfade=transition=fade:duration={xf:.3f}:offset={body_t - xf:.3f}[vout]")
        else:
            filters.append(f"[{vbody}][{ci}:v]concat=n=2:v=1:a=0[vout]")

        fade = max(0.1, min(float(cfg.get("audio_fade", 1.2)), body_t / 2))
        filters.append(f"[ab]afade=t=out:st={max(0.0, body_t - fade):.3f}:d={fade:.3f},apad=whole_dur={total:.3f}[abody]")
        alast = "abody"
        if music:
            mpath = Path(music) if Path(music).is_absolute() else project.dir / music
            if not mpath.exists():
                raise VideoAdError(f"No encontré la música: {mpath}")
            inputs += ["-stream_loop", "-1", "-i", str(mpath)]
            mfade = max(0.1, min(float(cfg.get("audio_fade", 1.2)), total / 2))
            filters.append(f"[{nxt}:a]atrim=0:{total:.3f},asetpts=PTS-STARTPTS,"
                           f"volume={float((project.data.get('edit') or {}).get('music_volume', 0.8))},"
                           f"afade=t=out:st={total - mfade:.3f}:d={mfade:.3f},"
                           f"aformat=sample_rates=48000:channel_layouts=stereo[mus]")
            filters.append("[abody][mus]amix=inputs=2:duration=first:normalize=0[amix]")
            alast = "amix"
        lufs = cfg.get("loudness_lufs")
        norm = f"loudnorm=I={float(lufs)}:TP=-1.5:LRA=11," if lufs not in (None, "", False) else ""
        filters.append(f"[{alast}]{norm}aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo[aout]")

        cmd = [_bin("ffmpeg"), "-y", "-v", "error", *inputs, "-filter_complex", ";".join(filters),
               "-map", "[vout]", "-map", "[aout]", "-r", str(fps),
               "-c:v", "libx264", "-preset", "veryfast", "-crf", str(int(cfg.get("crf", 18))), "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", "-t", f"{total:.3f}", str(out)]
        log(f"  🎬 anuncio {objective}: {n} toma(s) + cierre → {out.name} ({total:.1f} s, {W}x{H})")
        _run(cmd)
    mb = out.stat().st_size / 1e6
    log(f"  ✓ {mb:.1f} MB (muy por debajo de los límites de TikTok y Meta)")
    return out
