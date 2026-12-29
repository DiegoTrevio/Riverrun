"""Ad pack per platform (Meta, TikTok, Google): images in every format + copy within each platform's limits.

Generates nothing on its own: the backgrounds come from the normal images/designs flow (same cost estimate,
confirmation and budget), formats that share a proportion share one background (`background_from:`), and every
headline variant is recomposed for free on the same backgrounds. Text, price, logo and CTA always stay inside the
platform's safe zone (design.render_design + template `safe_zone:`).

Output (per project/variant):
    output/anuncios/<plataforma>/<formato>-<n>.jpg   one per format and headline variant
    output/anuncios/<plataforma>/textos.csv          one row per ad: archivo, formato, objetivo, copy + characters
    output/anuncios/anuncios-<plataforma>.zip
"""

from __future__ import annotations

import csv
import hashlib
import json
import string
import zipfile
from pathlib import Path
from typing import Callable

from . import ad_copy
from .config import Project
from .design import DesignError, design_template, render_design, resolve_copy

Log = Callable[[str], None]
PLATFORMS = ("meta", "tiktok", "google")
DEFAULT_FORMATS = {"meta": ["meta-feed", "meta-cuadrado", "meta-historia"], "tiktok": ["tiktok"],
                   "google": ["google-horizontal", "google-cuadrado"]}


class AdsError(DesignError):
    pass


# ----------------------------------------------------------------------------- settings helpers
def ads_cfg(project: Project) -> dict:
    return dict(project.settings.get("ads") or {})


def platforms_of(project: Project, wanted: list[str] | None = None) -> list[str]:
    cfg = ads_cfg(project)
    known = list((cfg.get("platforms") or {}).keys()) or list(PLATFORMS)
    wanted = [w.strip().lower() for w in (wanted or known) if w.strip()]
    bad = [w for w in wanted if w not in known]
    if bad:
        raise AdsError(f"Plataforma desconocida: {', '.join(bad)}. Usa: {', '.join(known)}")
    return wanted


def platform_cfg(project: Project, platform: str) -> dict:
    cfg = dict((ads_cfg(project).get("platforms") or {}).get(platform) or {})
    cfg.setdefault("formats", DEFAULT_FORMATS.get(platform, []))
    return cfg


def objective_of(project: Project, objective: str | None) -> str:
    cfg = ads_cfg(project)
    objective = (objective or cfg.get("default_objective") or "whatsapp").strip().lower()
    known = list((cfg.get("objectives") or {}).keys())
    if known and objective not in known:
        raise AdsError(f"Objetivo desconocido: '{objective}'. Usa: {', '.join(known)}")
    return objective


def brand_of(project: Project) -> dict:
    """project.yaml brand: with file paths made absolute (logo, fonts, partner logos)."""
    brand = dict(project.data.get("brand") or {})

    def here(pth):
        return pth if not pth or Path(pth).is_absolute() else str(project.dir / pth)

    for key in ("logo", "font", "font_regular", "logo2"):
        brand[key] = here(brand.get(key))
    brand["partner_logos"] = [here(x) for x in brand.get("partner_logos") or []]
    brand["fonts"] = {k: here(v) for k, v in (brand.get("fonts") or {}).items()}
    return brand


def cta_for(project: Project, objective: str, contact: dict | None = None) -> tuple[str, str]:
    """(button text, contact detail) for the objective. The detail is filled from brand.contact only when every
    placeholder it needs is there; otherwise it is empty (never invented)."""
    obj = ((ads_cfg(project).get("objectives") or {}).get(objective)) or {}
    if contact is None:
        contact = (project.data.get("brand") or {}).get("contact") or {}
    contact = contact if isinstance(contact, dict) else {}
    cta = " ".join(str(obj.get("cta") or "").split()) or "Más información"
    tmpl = str(obj.get("detail") or "")
    fields = [f for _, f, _, _ in string.Formatter().parse(tmpl) if f]
    values = {f: " ".join(str(contact.get(f) or "").split()) for f in fields}
    if not tmpl or not all(values.values()):
        return cta, ""
    return cta, " ".join(tmpl.format(**values).split())


# ----------------------------------------------------------------------------- backgrounds
def background_source(project: Project, fmt: str) -> str:
    """The template whose background a format uses (tiktok → meta-historia, google-cuadrado → meta-cuadrado)."""
    return design_template(project, fmt).get("background_from") or fmt


def backgrounds_needed(project: Project, platforms: list[str]) -> list[str]:
    """Design names whose backgrounds must exist (one per proportion), in order, without repeats."""
    out: list[str] = []
    for platform in platforms:
        for fmt in platform_cfg(project, platform)["formats"]:
            src = background_source(project, fmt)
            if src not in out:
                out.append(src)
    return out


def _background(project: Project, fmt: str, tpl: dict) -> tuple[Path | None, Path | None]:
    """(background image, real product cut-out or None) for a format, like design.render_designs."""
    from .design import background_id
    from .images import selected_image, selected_take, user_background

    src = tpl.get("background_from") or fmt
    bid = background_id(project, src)
    take = selected_take(project, bid)
    if not take and bid != f"fondo-{src}":
        bid = f"fondo-{src}"
        take = selected_take(project, bid)
    own = user_background(project, tpl)
    if own:
        from .cutout import product_cutout

        return own, product_cutout(project)
    if take and take.get("scene_file") and (project.dir / take["scene_file"]).exists():
        from .cutout import product_cutout

        return project.dir / take["scene_file"], product_cutout(project)
    return selected_image(project, bid) or selected_image(project, "01-hero"), None


def missing_backgrounds(project: Project, platforms: list[str]) -> list[str]:
    out = []
    for platform in platforms:
        for fmt in platform_cfg(project, platform)["formats"]:
            bg, _ = _background(project, fmt, design_template(project, fmt))
            if not bg:
                out.append(fmt)
    return out


# ----------------------------------------------------------------------------- copy
MAX_CACHED_COPIES = 12       # copy packs kept in state (each brief, promotion or price has its own)
MAX_AVOID = 20               # headlines already used that Claude is asked not to repeat


def _flat(value) -> str:
    return " ".join(str(value or "").split())


def business_text(project: Project, copy: dict) -> str:
    """Everything the business itself says about the product and its offer: what an ad may claim. The brief is not here
    (it says how the ad should look and for whom, it is not a source of prices or offers)."""
    product = project.data.get("product") or {}
    brand = project.data.get("brand") or {}
    given = {k: v for k, v in (project.data.get("copy") or {}).items() if v}
    bits = [product.get("title"), product.get("description"), project.vehicle.get("description"), brand.get("name"),
            json.dumps(brand.get("offer") or {}, ensure_ascii=False), json.dumps(given, ensure_ascii=False)]
    return " ".join(_flat(b) for b in bits).lower()


def _specs_text(copy: dict) -> str:
    rows = [r for r in copy.get("specs") or [] if isinstance(r, dict)]
    return "; ".join(f"{_flat(r.get('label'))}: {_flat(r.get('value'))}" for r in rows if r.get("value"))


def resolve_ad_copy(project: Project, objective: str, n: int, state=None, client=None, log: Log = print,
                    promo: str = "", fresh: bool = False) -> dict:
    """Copy pack for every platform. Deterministic without Claude.

    Cached in state (ads_copy_auto) by everything it is written from (brief, promotion, price, description, voice…):
    the same request is not written twice, and a new brief or price never reuses the old texts. fresh = write other
    texts than the ones already made."""
    from . import prompts
    from .brief import brief_of
    from .images import images_state
    from .voice import avoid_words, rules_text

    state = state if state is not None else images_state(project)
    cfg = ads_cfg(project)
    lim = ad_copy.limits_of(project.settings)
    n_google, n_desc = int(cfg.get("google_headlines", 5)), int(cfg.get("google_descriptions", 2))
    base = resolve_copy(project, state, client)
    brand = project.data.get("brand") or {}
    cta, detail = cta_for(project, objective)
    lang = base.get("language") or cfg.get("copy_language") or "es"
    facts = ad_copy.Facts(price=_flat(base.get("price")), price_before=_flat(base.get("price_before")),
                          promo=_flat(promo), avoid=tuple(avoid_words(project)),
                          known=f"{business_text(project, base)} {cta} {detail}".lower())
    product = project.data.get("product") or {}
    details = ". ".join(x for x in (_flat(product.get("description"))[:900], _specs_text(base)[:300]) if x)
    fallback = ad_copy.fallback_pack(base, brand.get("name", ""), cta, detail, n, lim, lang, n_google, n_desc, facts,
                                     _flat(product.get("description")))
    desc = project.vehicle.get("description") or ((state.data.get("description") or {}).get("text", ""))
    voice = rules_text(project)
    if voice == "—":
        voice = brand.get("tone")
    audience = brand.get("audience") or {}
    audience = _flat(audience.get("who") if isinstance(audience, dict) else audience)[:300]
    theme = brief_of(project)
    written_from = [desc, details, voice, audience, theme, cta, detail, brand.get("name", ""), facts.price,
                    facts.price_before, facts.promo, base.get("title"), base.get("subtitle")]
    digest = hashlib.sha256(json.dumps(written_from, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest()
    key = f"{objective}-{n}-{lang}-{digest[:10]}"
    cache = dict(state.data.get("ads_copy_auto") or {})
    if key in cache and not fresh:
        pack = cache[key]
    else:
        used = [h for old in cache.values() for h in (old.get("meta") or {}).get("headlines") or []]
        pack, source = ad_copy.write_ad_copy(
            desc, prompts.noun_of(project), objective, cta, detail, base, brand.get("name", ""), voice, n, lang,
            (project.settings.get("director") or {}).get("model", "claude-sonnet-5-5"), lim, n_google, n_desc, client,
            facts, theme, audience, details, list(dict.fromkeys(used))[-MAX_AVOID:] if fresh else None)
        if source == "claude":
            cache.pop(key, None)                       # the newest goes last, so trimming drops the oldest
            cache[key] = pack
            state.data["ads_copy_auto"] = dict(list(cache.items())[-MAX_CACHED_COPIES:])
            state.save()
        else:
            log("  ⓘ textos de anuncios armados con tu copy (sin ANTHROPIC_API_KEY no escribe Claude)")
    # always re-check against the CURRENT limits and price (the cache may be older than a price change)
    return ad_copy.enforce(pack, fallback, lim, n, facts, n_google, n_desc)


# ----------------------------------------------------------------------------- files
def fit_file_size(png: Path, out: Path, max_kb: float, quality: int = 92, min_quality: int = 40) -> tuple[Path, int]:
    """Save `png` as a JPEG <= max_kb, lowering quality 5 points at a time. Returns (path, quality used)."""
    from PIL import Image

    img = Image.open(png).convert("RGB")
    q = int(quality)
    while True:
        img.save(out, "JPEG", quality=q, optimize=True)
        if out.stat().st_size <= max_kb * 1024 or q <= min_quality:
            break
        q = max(int(min_quality), q - 5)
    if out.stat().st_size > max_kb * 1024:          # still too big at the lowest quality: scale down a little
        scale = 0.9
        while out.stat().st_size > max_kb * 1024 and scale > 0.3:
            img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS).save(
                out, "JPEG", quality=q, optimize=True)
            scale -= 0.1
    return out, q


def export_logos(project: Project, brand: dict, out_dir: Path, log: Log = print) -> list[Path]:
    """Google logo assets (1200x1200 and 1200x300 by default) from brand.logo, centered with padding."""
    from PIL import Image

    from .design import DEFAULT_COLORS, _rgb

    cfg = dict(ads_cfg(project).get("google_logos") or {})
    logo_path = brand.get("logo")
    if not logo_path or not Path(logo_path).exists():
        log("  ⓘ sin brand.logo: no se exportan los logos de Google (1200x1200 y 1200x300)")
        return []
    logo = Image.open(logo_path).convert("RGBA")
    bb = logo.getchannel("A").getbbox()
    logo = logo.crop(bb) if bb else logo
    pad = float(cfg.get("padding", 0.12))
    bg_name = str(cfg.get("background") or "transparent")
    colors = {**DEFAULT_COLORS, **(brand.get("colors") or {})}
    fill = (0, 0, 0, 0) if bg_name == "transparent" else _rgb(colors.get(bg_name, bg_name)) + (255,)
    out = []
    for w, h in cfg.get("sizes") or [[1200, 1200], [1200, 300]]:
        canvas = Image.new("RGBA", (int(w), int(h)), fill)
        inner = logo.copy()
        inner.thumbnail((max(1, int(w * (1 - 2 * pad))), max(1, int(h * (1 - 2 * pad)))), Image.LANCZOS)
        canvas.alpha_composite(inner, ((int(w) - inner.width) // 2, (int(h) - inner.height) // 2))
        path = out_dir / f"logo-{int(w)}x{int(h)}.png"
        canvas.save(path)
        out.append(path)
    return out


def _row_fields(platform: str, pack: dict, i: int) -> dict:
    """CSV columns of one ad: each copy field followed by its character count."""
    def pair(name, value):
        value = value or ""
        return {name: value, f"{name}_caracteres": len(value)}

    row: dict = {}
    if platform == "meta":
        m = pack["meta"]
        heads = m["headlines"]
        for name, value in (("texto_principal", m["primary_texts"][i % len(m["primary_texts"])]), ("encabezado", heads[i % len(heads)]),
                            ("descripcion", m["description"])):
            row.update(pair(name, value))
    elif platform == "tiktok":
        t = pack["tiktok"]
        heads = t["headlines"]
        for name, value in (("texto", t["texts"][i % len(t["texts"])]), ("texto_en_imagen", heads[i % len(heads)])):
            row.update(pair(name, value))
    else:
        g = pack["google"]
        heads = g["headlines"]
        row.update(pair("texto_en_imagen", heads[i % len(heads)]))
        for k, h in enumerate(heads, 1):
            row.update(pair(f"titulo_{k}", h))
        row.update(pair("titulo_largo", g["long_headline"]))
        for k, d in enumerate(g["descriptions"], 1):
            row.update(pair(f"descripcion_{k}", d))
        row.update(pair("nombre_negocio", g["business_name"]))
    angle = (pack.get("angles") or [""])[i % max(1, len(pack.get("angles") or [""]))]
    if angle and platform != "google":                 # Google mixes its titles itself: a version has no single angle
        row["angulo"] = angle
    return row


def headline_for(platform: str, pack: dict, i: int) -> str:
    heads = pack["tiktok" if platform == "tiktok" else platform]["headlines"]
    return heads[i % len(heads)]


# ----------------------------------------------------------------------------- the pack
def build_ads(project: Project, platforms: list[str] | None = None, objective: str | None = None,
              variants: int | None = None, log: Log = print, client=None, promo: str = "", fresh: bool = False) -> dict:
    """Render the ad pack from backgrounds that already exist (free). Returns {platform: {"files", "csv", "zip"}}.

    promo = the business's current promotion, written on the Meta and TikTok images and in the texts exactly as given."""
    cfg = ads_cfg(project)
    platforms = platforms_of(project, platforms)
    objective = objective_of(project, objective)
    n = max(1, int(variants if variants is not None else cfg.get("variants", 1)))
    missing = missing_backgrounds(project, platforms)
    if missing:
        raise AdsError(f"No hay fondo para: {', '.join(missing)}. Corre 'anuncios' sin --sin-generar (o 'imagenes') "
                       "para generarlos primero")
    from .images import composite_cfg, images_state

    state = images_state(project)
    pack = resolve_ad_copy(project, objective, n, state, client, log, promo, fresh)
    base = resolve_copy(project, state, client)
    brand = brand_of(project)
    cta, detail = cta_for(project, objective)
    root = project.output_dir / "anuncios"
    q0, qmin = int(cfg.get("jpg_quality", 92)), int(cfg.get("min_jpg_quality", 40))
    result: dict = {}
    log(f"▶ {project.name} [anuncios] objetivo {objective} · {n} variante(s) · {', '.join(platforms)}")
    for platform in platforms:
        pcfg = platform_cfg(project, platform)
        out_dir = root / platform
        out_dir.mkdir(parents=True, exist_ok=True)
        for old in list(out_dir.glob("*.jpg")) + list(out_dir.glob("*.png")) + list(out_dir.glob("*.csv")):
            old.unlink()                               # generated files only: a rerun never mixes old variants
        max_kb = float(pcfg.get("max_kb") or 30720)
        files, rows, warnings = [], [], []

        def save(tpl, bg, copy, product, stem):
            report: dict = {}
            png = render_design(tpl, bg, copy, brand, out_dir / stem, product, composite_cfg(project, tpl),
                                editable=bool(cfg.get("editable", False)), report=report)
            jpg, q = fit_file_size(png, out_dir / f"{stem}.jpg", max_kb, q0, qmin)
            png.unlink(missing_ok=True)
            warnings.extend(report.get("violations") or [])
            if q < q0:
                log(f"  ⓘ {platform}/{jpg.name}: calidad JPG {q} para quedar en {max_kb:.0f} KB")
            return jpg

        for fmt in pcfg["formats"]:
            tpl = design_template(project, fmt)
            tpl["safe_zone_debug"] = bool(cfg.get("debug_overlay", False)) or bool(tpl.get("safe_zone_debug"))
            bg, product = _background(project, fmt, tpl)
            mode = tpl.get("cta_detail", "separate")
            for i in range(n):
                copy = {**base, "title": headline_for(platform, pack, i),
                        "cta": f"{cta} · {detail}" if (detail and mode == "inline") else cta,
                        "cta_detail": detail if mode == "separate" else ""}
                if promo:
                    copy["promo"] = _flat(promo)           # templates with a `field: promo` seal draw it
                if platform == "google":
                    copy["subtitle"] = ""
                jpg = save(tpl, bg, copy, product, f"{fmt}-{i + 1}")
                files.append(jpg)
                rows.append({"archivo": jpg.name, "formato": fmt, "objetivo": objective, **_row_fields(platform, pack, i)})
            if pcfg.get("clean_images"):               # no text, no logo: what Display/Demand Gen accept
                clean = {**tpl, "elements": [], "safe_zone_debug": False}
                jpg = save(clean, bg, {}, product, f"{fmt}-limpia")
                files.append(jpg)
                rows.append({"archivo": jpg.name, "formato": f"{fmt} (sin texto)", "objetivo": objective,
                             **_row_fields(platform, pack, 0)})
            log(f"  🖼  {platform}/{fmt} ({tpl['size'][0]}x{tpl['size'][1]}) → {n} anuncio(s)"
                f"{' + versión limpia' if pcfg.get('clean_images') else ''}")
        if platform == "google" and pcfg.get("logos", True):
            files += export_logos(project, brand, out_dir, log)
        for w in warnings:
            log(f"  ⚠ {platform}: {w}")
        csv_path = out_dir / "textos.csv"
        columns: list[str] = []
        for r in rows:
            columns += [c for c in r if c not in columns]
        with csv_path.open("w", newline="", encoding="utf-8-sig") as fh:   # utf-8-sig: Excel shows accents right
            writer = csv.DictWriter(fh, fieldnames=columns)
            writer.writeheader()
            writer.writerows(rows)
        zip_path = root / f"anuncios-{platform}.zip"
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for f in [*files, csv_path]:
                zf.write(f, f"{platform}/{f.name}")
        result[platform] = {"files": files, "csv": csv_path, "zip": zip_path, "warnings": warnings}
        log(f"  ✓ {platform}: {len(files)} archivo(s) + textos.csv → {zip_path.relative_to(project.dir)}")
    return result
