"""Catálogo por marca: una marca (marcas/<slug>/) tiene muchos productos; cada producto es un proyecto normal.

- ``import_products``: marcas/<slug>/fuente/productos.json -> projects/<slug>-<handle>/ con ``marca: <slug>``,
  precio (nunca inventado: vacío si la tienda no lo da), bloque ``product:`` y fotos descargadas a refs/.
  Re-importar actualiza precio/fotos pero nunca pisa lo que Diego editó a mano (hash por campo en
  ``catalog_import.hashes``; una foto importada que Diego borró no se vuelve a bajar).
- ``link_projects``: agrega ``marca:`` a proyectos que ya existen (no mueve ni borra nada).
- ``list_products``: resumen por producto para la cuadrícula del catálogo.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import unicodedata
from datetime import date, datetime
from io import BytesIO
from pathlib import Path
from typing import Any, Callable

import httpx
import yaml

from . import brand_dna
from . import config as cfg
from .public_net import PublicTransport

BOOK = "catalog_import"     # bookkeeping block in project.yaml (Diego should not edit it)
TRACKED = ("subject.type", "copy.price", "copy.price_before", "product.title", "product.description",
           "product.url", "product.tags", "product.product_type")
DEFAULTS: dict[str, Any] = {
    "max_photos_per_product": 6,
    "project_name_max": 60,
    "download_timeout_seconds": 30,
    "max_image_bytes": 25_000_000,
    "variants": 1,
    "classify_with_claude": True,
    "default_type": "producto",
    "keep_stale_photos": True,
    "drop_template_brand_on_link": True,
    "price_format": "{symbol}{amount} {currency}",
    "currency_symbols": {"MXN": "$", "USD": "$"},
    "type_map": {},
}
EXT = {"jpeg": ".jpg", "png": ".png", "webp": ".webp"}
_EMPTY = ("", None, [], {})

CATALOG_HEADER = (
    "# marca: este producto hereda la marca de marcas/<marca>/brand.yaml (logo, colores, contacto…);\n"
    "#   lo que escribas en brand: aquí gana. product: datos de la tienda (re-importar los actualiza si no los\n"
    "#   editaste). catalog_import: control de la importación, no lo edites.\n"
)


def settings() -> tuple[dict, dict]:
    full = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")
    return cfg.deep_merge(DEFAULTS, full.get("catalog") or {}), full


def _brand_dir(slug: str) -> Path:
    bdir = cfg.BRANDS_DIR / slug
    if not (bdir / "brand.yaml").exists():
        raise cfg.ConfigError(f"No existe la marca '{slug}' ({bdir / 'brand.yaml'}). Créala con: python -m vidios marca <link>")
    return bdir


def _ascii(text: str) -> str:
    return unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode().lower()


def _hash(value: Any) -> str:
    return hashlib.sha1(json.dumps(value, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()[:12]


def project_name(slug: str, handle: str, max_len: int = 60) -> str:
    """<slug>-<handle>, slug-safe; too long -> cut + a short unique suffix (two handles never collide)."""
    base = brand_dna.slugify(f"{slug}-{handle}")
    max_len = max(16, int(max_len))
    if len(base) > max_len:
        base = base[: max_len - 7].rstrip("-") + "-" + hashlib.sha1(handle.encode()).hexdigest()[:6]
    return base


def format_price(raw: Any, currency: str = "", st: dict | None = None) -> str:
    """Shopify price string -> "$899 MXN". Empty stays empty (never invented); unparseable is kept verbatim."""
    st = st or DEFAULTS
    raw = str(raw or "").strip()
    if not raw:
        return ""
    try:
        value = float(raw.replace(",", ""))
    except ValueError:
        return raw
    amount = f"{value:,.0f}" if value == int(value) else f"{value:,.2f}"
    currency = (currency or "").upper()
    symbols = st.get("currency_symbols") or {}
    symbol = symbols.get(currency, "" if currency else "$")
    text = str(st.get("price_format") or "{symbol}{amount} {currency}").format(symbol=symbol, amount=amount,
                                                                                currency=currency)
    return " ".join(text.split())


def _num(raw: Any) -> float | None:
    try:
        return float(str(raw).replace(",", ""))
    except (TypeError, ValueError):
        return None


def map_type(product: dict, type_map: dict, available: list[str]) -> str | None:
    """Subject profile from product_type, then tags, then title (whole words, accents ignored)."""
    tags = product.get("tags") or []
    for text in (product.get("product_type"), " ".join(tags) if isinstance(tags, list) else tags, product.get("title")):
        words = _ascii(text)
        if not words:
            continue
        for kind, keywords in (type_map or {}).items():
            if kind not in available:
                continue
            for kw in keywords or []:
                if re.search(rf"(?<![a-z0-9]){re.escape(_ascii(kw))}(?![a-z0-9])", words):
                    return kind
    return None


def _url_key(url: str) -> str:
    url = str(url or "").strip()
    if url.startswith("//"):
        url = "https:" + url
    return url.split("#")[0].split("?")[0].lower()


def _client(transport, st: dict) -> httpx.Client:
    ua = brand_dna.settings().get("user_agent", "Mozilla/5.0 (compatible; Vidios/1.0)")
    return httpx.Client(transport=transport or brand_dna.TRANSPORT or PublicTransport(), follow_redirects=True,
                        timeout=float(st["download_timeout_seconds"]), headers={"User-Agent": ua})


def _image_info(data: bytes) -> tuple[str, int, int] | None:
    try:
        from PIL import Image

        with Image.open(BytesIO(data)) as im:
            return (im.format or "").lower(), im.width, im.height
    except Exception:
        return None


def _download_photos(client: httpx.Client, urls: list[str], refs: Path, book: dict, st: dict, min_side: int,
                     log: Callable[[str], None]) -> int:
    """New store photos -> refs/NN-<sha>.ext (NN = position in the store). Returns how many were added."""
    photos: dict = book.setdefault("photos", {})       # url key -> {file, sha}
    skipped: dict = book.setdefault("skipped", {})     # url key -> reason (small, not_image, duplicate)
    shas = {v.get("sha") for v in photos.values()}
    for f in refs.glob("*"):
        if f.is_file():
            shas.add(hashlib.sha1(f.read_bytes()).hexdigest())
    added, seen = 0, set()
    for pos, url in enumerate(urls, 1):
        key = _url_key(url)
        if not key or key in seen:
            continue
        seen.add(key)
        if key in photos or key in skipped:            # imported before (or deleted by Diego): leave it alone
            continue
        if len(photos) >= int(st["max_photos_per_product"]):
            break
        full = "https:" + url if url.startswith("//") else url
        try:
            r = client.get(full)
        except httpx.HTTPError as exc:
            log(f"    ! no pude bajar {full}: {exc}")
            continue
        if r.status_code != 200:
            log(f"    ! {full} respondió {r.status_code}; la salto")
            continue
        data = r.content
        if len(data) > int(st["max_image_bytes"]):
            log(f"    ! {full} pesa demasiado; la salto")
            continue
        info = _image_info(data)
        if not info:
            skipped[key] = "not_image"
            log(f"    ! {full} no es una imagen; la salto")
            continue
        fmt, w, h = info
        if min(w, h) < min_side:
            skipped[key] = "small"
            log(f"    · foto chica ({w}x{h} < {min_side}px), la salto: {full}")
            continue
        sha = hashlib.sha1(data).hexdigest()
        if sha in shas:
            skipped[key] = "duplicate"
            continue
        ext = EXT.get(fmt)
        if ext is None:                                  # gif/bmp/…: stored as PNG
            from PIL import Image

            buf = BytesIO()
            with Image.open(BytesIO(data)) as im:
                im.convert("RGBA").save(buf, "PNG")
            data, ext = buf.getvalue(), ".png"
        fname = f"{pos:02d}-{sha[:8]}{ext}"
        (refs / fname).write_bytes(data)
        photos[key] = {"file": fname, "sha": sha}
        shas.add(sha)
        added += 1
    if not st.get("keep_stale_photos", True):
        live = {_url_key(u) for u in urls}
        for key in [k for k in photos if k not in live]:
            (refs / photos.pop(key)["file"]).unlink(missing_ok=True)
    return added


def _classify(refs: list[Path], full_settings: dict, log) -> dict | None:
    director = full_settings.get("director") or {}
    if not (os.getenv("ANTHROPIC_API_KEY") and director.get("enabled", True)) or not refs:
        return None
    from .director import classify_subject
    from .media import prepare_reference

    subjects = {n: cfg.load_named("subjects", n).get("label", n) for n in cfg.list_named("subjects")}
    tmp = cfg.PROJECTS_DIR / f".tmp_classify_{os.getpid()}"
    try:
        ready = [prepare_reference(f, tmp)[0] for f in refs[:6]]
        return classify_subject(ready, subjects, director.get("model", "claude-sonnet-5-5"))
    except Exception as exc:                             # Claude failing never stops the import
        log(f"    ! Claude no pudo clasificar ({exc})")
        return None
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _write(pdir: Path, data: dict, header: str) -> None:
    body = yaml.safe_dump(data, sort_keys=False, allow_unicode=True, width=110)
    (pdir / "project.yaml").write_text(header + body, encoding="utf-8")


def _leading_comments(path: Path) -> str:
    out = []
    for line in path.read_text(encoding="utf-8").splitlines(keepends=True):
        if not line.startswith("#"):
            break
        out.append(line)
    return "".join(out)


def _new_project(name: str, slug: str, kind: str, full_settings: dict, st: dict, found: dict | None) -> dict:
    from .cli import _auto_variants

    profile = cfg.load_named("subjects", kind)
    shotlist = profile.get("default_shotlist") or "producto-5-tomas"
    style = (profile.get("campaign_styles") or ["noche-azul"])[0]
    n = int(st.get("variants") or 1)
    variants = _auto_variants(profile, n, shotlist) if n > 1 else None
    tpl = cfg.project_template(name, kind, style, shotlist, full_settings["default_model"],
                               (found or {}).get("description", ""), variants)
    noun = (found or {}).get("noun", "")
    if noun and noun.lower() != str(profile.get("noun", "")).lower() and profile.get("category") == "product":
        tpl["subject"]["noun"] = noun
    tpl.pop("name")
    tpl["brand"] = {}                                    # everything comes from the brand; write here to override
    return {"name": name, "marca": slug, "product": {}, **tpl}


def _import_one(p: dict, slug: str, st: dict, full_settings: dict, client: httpx.Client, subject_type: str | None,
                available: list[str], log: Callable[[str], None]) -> str | None:
    handle = str(p.get("handle") or p.get("id") or "").strip()
    if not handle:
        log("  ! producto sin handle ni id; lo salto")
        return None
    name = project_name(slug, handle, st["project_name_max"])
    pdir = cfg.PROJECTS_DIR / name
    pfile = pdir / "project.yaml"
    new = not pfile.exists()
    if new:
        data: dict = {}
        book: dict = {}
        snapshot = ""
    else:
        data = cfg.load_yaml(pfile)
        snapshot = _hash(data)
        book = data.get(BOOK) or {}
        if book.get("handle") != handle or data.get("marca") != slug:
            raise cfg.ConfigError(f"projects/{name} ya existe y no es la importación de '{handle}' ({slug}); no lo toco")
    refs = pdir / "refs"
    refs.mkdir(parents=True, exist_ok=True)
    min_side = int((full_settings.get("references") or {}).get("min_side_px", 512))
    added = _download_photos(client, list(p.get("images") or []), refs, book, st, min_side, log)

    currency = p.get("currency") or ""
    price, before = p.get("price", ""), p.get("compare_at_price", "")
    pn, bn = _num(price), _num(before)
    values: dict[str, Any] = {
        "copy.price": format_price(price, currency, st),
        "copy.price_before": format_price(before, currency, st) if pn is not None and bn is not None and bn > pn else "",
        "product.title": p.get("title") or "",
        "product.description": p.get("description_text") or "",
        "product.url": p.get("url") or "",
        "product.tags": list(p.get("tags") or []),
        "product.product_type": p.get("product_type") or "",
    }
    hashes: dict = book.setdefault("hashes", {})
    kept: list[str] = []
    if new:
        found = None
        kind = subject_type or map_type(p, st.get("type_map") or {}, available)
        if not kind and st.get("classify_with_claude", True):
            found = _classify(cfg.find_references(pdir, ["refs/*"]), full_settings, log)
            kind = (found or {}).get("type")
        kind = kind if kind in available else (st.get("default_type") if st.get("default_type") in available
                                               else "producto")
        data = _new_project(name, slug, kind, full_settings, st, found)
        values["subject.type"] = kind
        for f, v in values.items():
            brand_dna.set_field(data, f, v)
            hashes[f] = _hash(v)
        data["product"]["source"] = "shopify"
    else:
        if subject_type:
            values["subject.type"] = subject_type
        for f, v in values.items():
            cur = brand_dna.get_field(data, f)
            old = hashes.get(f)
            untouched = (cur in _EMPTY) if old is None else _hash(cur) == old
            if untouched:
                brand_dna.set_field(data, f, v)
                hashes[f] = _hash(v)
            elif cur != v:
                kept.append(f)
    book.update({"marca": slug, "handle": handle, "product_id": p.get("id"), "source": "shopify"})
    data[BOOK] = book
    if new or _hash(data) != snapshot:                   # unchanged product: project.yaml is not rewritten
        book["imported_at"] = date.today().isoformat()
        from .cli import HEADER

        _write(pdir, data, HEADER + CATALOG_HEADER)
    n_refs = len(cfg.find_references(pdir, ["refs/*"]))
    msg = (f"  {'✓ nuevo' if new else '↻ actualizado'}: projects/{name} · {values['product.title'] or handle} · "
           f"{brand_dna.get_field(data, 'copy.price') or 'sin precio'} · {n_refs} foto(s)"
           + (f" (+{added})" if added and not new else "") + f" · tipo {brand_dna.get_field(data, 'subject.type')}")
    log(msg)
    if kept:
        log(f"    conservo tus cambios en: {', '.join(kept)}")
    if not n_refs:
        log("    ! sin fotos utilizables: agrega fotos a refs/ antes de generar")
    return name


def import_products(slug: str, handles: list[str] | None = None, limit: int | None = None,
                    subject_type: str | None = None, transport: httpx.BaseTransport | None = None,
                    log: Callable[[str], None] = print) -> list[str]:
    """productos.json of a brand -> one project per product (created or updated). Returns the project names."""
    bdir = _brand_dir(slug)
    st, full_settings = settings()
    available = cfg.list_named("subjects")
    if subject_type and subject_type not in available:
        raise cfg.ConfigError(f"Tipo '{subject_type}' no existe. Opciones: {', '.join(available)}")
    products = [p for p in brand_dna.load_products(bdir) if isinstance(p, dict)]
    if not products:
        raise cfg.ConfigError(f"La marca '{slug}' no tiene productos en {bdir / 'fuente' / 'productos.json'}")
    if handles:
        wanted = set(handles)
        missing = wanted - {str(p.get("handle")) for p in products}
        if missing:
            log(f"  ! no encontré en el catálogo: {', '.join(sorted(missing))}")
        products = [p for p in products if str(p.get("handle")) in wanted]
    if limit:
        products = products[: int(limit)]
    log(f"Importando {len(products)} producto(s) de la marca {slug}…")
    names: list[str] = []
    with _client(transport, st) as client:
        for p in products:
            try:
                name = _import_one(p, slug, st, full_settings, client, subject_type, available, log)
            except (cfg.ConfigError, OSError, httpx.HTTPError) as exc:
                log(f"  ✗ {p.get('handle') or p.get('id')}: {exc}")
                continue
            if name:
                names.append(name)
    return names


def link_projects(slug: str, project_names: list[str], log: Callable[[str], None] = print) -> list[str]:
    """Add `marca: <slug>` to existing projects (nothing is moved or deleted). Returns the linked names."""
    _brand_dir(slug)
    st, _ = settings()
    tpl_brand = cfg.project_template("x", "producto", "", "", "")["brand"]
    linked = []
    for name in project_names:
        pdir = cfg.resolve_project_dir(name)
        pfile = pdir / "project.yaml"
        if not pfile.exists():
            raise cfg.ConfigError(f"Falta {pfile}")
        data = cfg.load_yaml(pfile)
        if data.get("marca") == slug:
            log(f"  = {pdir.name} ya es de la marca {slug}")
            linked.append(pdir.name)
            continue
        if data.get("marca"):
            log(f"  ! {pdir.name} era de la marca {data['marca']}; ahora es de {slug}")
        dropped = []
        own = dict(data.get("brand") or {})
        if st.get("drop_template_brand_on_link", True) and own:
            for k in list(own):
                if k == "colors" and isinstance(own[k], dict):
                    colors = {c: v for c, v in own[k].items() if (tpl_brand.get("colors") or {}).get(c) != v and v}
                    dropped += [f"colors.{c}" for c in own[k] if c not in colors]
                    if colors:
                        own[k] = colors
                    else:
                        own.pop(k)
                elif own[k] in _EMPTY or own[k] == tpl_brand.get(k):
                    own.pop(k)
        out = {"name": data.pop("name")} if "name" in data else {}
        data.pop("marca", None)
        out.update({"marca": slug, **data})
        out["brand"] = own
        _write(pdir, out, _leading_comments(pfile) + CATALOG_HEADER)
        log(f"  ✓ {pdir.name} → marca {slug}"
            + (f" (quité valores de plantilla para heredar los de la marca: {', '.join(dropped)})" if dropped else ""))
        linked.append(pdir.name)
    return linked


def _rel_list(pdir: Path, paths) -> list[str]:
    files = sorted((p for p in paths if p.is_file()), key=lambda p: p.stat().st_mtime, reverse=True)
    return [str(p.relative_to(pdir)) for p in files]


def list_products(slug: str) -> list[dict]:
    """Every project of the brand (imported or linked), for the catalog grid."""
    _brand_dir(slug)
    out = []
    root = cfg.PROJECTS_DIR
    for pfile in sorted(root.glob("*/project.yaml")) if root.exists() else []:
        try:
            data = cfg.load_yaml(pfile)
        except Exception:
            continue
        if data.get("marca") != slug:
            continue
        pdir = pfile.parent
        subject = data.get("subject") or data.get("vehicle") or {}
        refs = cfg.find_references(pdir, subject.get("references") or ["refs/*"])
        hero = None
        if subject.get("hero_ref"):
            hero = Path(subject["hero_ref"]) if Path(subject["hero_ref"]).is_absolute() else pdir / subject["hero_ref"]
        elif refs:
            hero = refs[0]
        cut_dir = pdir / "output" / "cutouts"
        cutouts = sorted(cut_dir.glob(f"{hero.stem}-*.png")) if hero and cut_dir.exists() else []
        outdir = pdir / "output"
        videos = _rel_list(pdir, outdir.glob("**/final*.mp4"))
        designs = _rel_list(pdir, outdir.glob("**/designs/*.png"))
        images = _rel_list(pdir, (p for p in outdir.glob("**/images/*") if p.suffix.lower() in cfg.IMAGE_EXTS))
        all_out = [pdir / x for x in videos + designs + images]
        last = max((p.stat().st_mtime for p in all_out), default=None)
        product = data.get("product") or {}
        copy_ = data.get("copy") or {}
        book = data.get(BOOK) or {}
        out.append({
            "project": pdir.name,
            "title": product.get("title") or data.get("name") or pdir.name,
            "handle": book.get("handle", ""),
            "price": copy_.get("price", ""),
            "price_before": copy_.get("price_before", ""),
            "subject_type": subject.get("type", ""),
            "refs": len(refs),
            "hero_ref": str(hero.relative_to(pdir)) if hero and hero.is_relative_to(pdir) else (str(hero) if hero else ""),
            "cutout": bool(cutouts),
            "cutout_file": str(cutouts[-1].relative_to(pdir)) if cutouts else "",
            "imported": bool(book),
            "url": product.get("url", ""),
            "outputs": {
                "videos": videos[:5],
                "designs": designs[:8],
                "images": images[:8],
                "last_modified": datetime.fromtimestamp(last).isoformat(timespec="seconds") if last else "",
            },
        })
    return out
