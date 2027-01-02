"""Command line: python -m vidios <comando> ...

  crear     ¡lo más fácil! fotos de un producto/vehículo -> proyecto listo (Claude detecta el tipo) [+ generar]
  nuevo     crea un proyecto vacío eligiendo tú el tipo
  opciones  lista tipos (productos y vehículos), estilos, listas de tomas, modelos y calidades
  plan      muestra los prompts y el costo estimado SIN gastar nada
  generar   genera las tomas (control de calidad + reintentos automáticos, retoma si se corta)
  estado    estado, calificación y gasto de cada toma
  elegir    escoge a mano qué take usar para una toma
  montar    arma el video final con ffmpeg
  video-anuncio  gratis: anuncio 9:16 de ~15 s con cierre (producto, precio, botón según objetivo) de las tomas hechas
  todo      generar + montar
  campana   cada variante: comercial + fotos de producto + diseños (elige con --que videos,imagenes,disenos)
  imagenes  fotos de producto con IA adaptadas al producto (héroe, detalle, lifestyle, interacción, cenital, catálogo)
  disenos   post / historia / banner con texto exacto sobre fondos generados con espacio libre
  anuncios  paquete por plataforma (Meta, TikTok, Google): formatos, zonas seguras, textos con límites, CSV y ZIP
  lote      campaña de varios proyectos seguidos
  marca     link de un sitio o tienda Shopify -> perfil de marca (logo, colores, voz, contacto, catálogo)
  marca-confirmar  confirma campos revisados del perfil de marca (--todo o campo1,campo2)
  catalogo  importar <marca> (productos de la tienda -> proyectos) · vincular <marca> <proyecto>… · lista <marca>
            · recortar <marca> · aprobar <marca> <proyecto>… [--rechazar] [--foto N]
  servicio  el motor como servicio interno de Riverrun (HTTP con token; ver chatbot-platform/docs/motor-creativo.md)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

import yaml

from . import prompts
from .config import (
    CONFIG_DIR, IMAGE_EXTS, PROJECTS_DIR, ROOT, ConfigError, list_named, load_named, load_project, load_yaml,
    project_template, validate_project, variant_names,
)


def _env():
    try:
        from dotenv import load_dotenv

        load_dotenv(ROOT / ".env")
    except ImportError:
        pass


def _split(value: str | None) -> list[str] | None:
    return [x.strip() for x in value.split(",") if x.strip()] if value else None


def _load(a):
    return load_project(a.proyecto, getattr(a, "calidad", None), getattr(a, "variante", None))


def _targets(a) -> list:
    """Projects a command acts on: the chosen variant, or every variant when the project has them."""
    calidad, variante = getattr(a, "calidad", None), getattr(a, "variante", None)
    base = load_project(a.proyecto, calidad)
    names = variant_names(base.data)
    if variante or not names:
        return [load_project(a.proyecto, calidad, variante)]
    return [load_project(a.proyecto, calidad, n) for n in names]


def _single(a):
    """One project for commands that change a specific item (elegir, editar)."""
    targets = _targets(a)
    if len(targets) > 1:
        names = ", ".join(t.variant for t in targets)
        raise ConfigError(f"{a.proyecto} tiene {len(targets)} variantes ({names}): indica cuál con --variante <nombre>")
    return targets[0]


def _each(a, fn) -> None:
    """Run fn on every target; one variant failing never stops the others."""
    targets = _targets(a)
    failed = []
    for project in targets:
        if len(targets) > 1:
            print(f"\n━━ {project.name} ━━")
        try:
            fn(project)
        except (ConfigError, RuntimeError) as exc:
            if str(exc) == "Cancelado." or len(targets) == 1:
                raise
            print(f"✗ {project.name}: {exc}", file=sys.stderr)
            failed.append(project.name)
    if failed:
        raise ConfigError(f"Con error: {', '.join(failed)}")


def _subjects() -> dict[str, dict]:
    return {n: load_named("subjects", n) for n in list_named("subjects")}


def _rel(p: Path) -> str:
    try:
        return str(p.relative_to(ROOT))
    except ValueError:
        return str(p)


def _slug(text: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9]+", "-", text.lower()).strip("-")
    return s[:40] or "proyecto"


def _auto_variants(profile: dict, n: int, shotlist: str) -> list[dict]:
    available = list_named("styles")
    styles = [s for s in (profile.get("campaign_styles") or []) if s in available] or available
    return [{"name": f"v{i + 1}-{style}", "style": style, "shotlist": shotlist}
            for i, style in enumerate(styles[:max(1, n)])]


def _write_project(pdir: Path, data: dict, header: str):
    body = yaml.safe_dump(data, sort_keys=False, allow_unicode=True)
    (pdir / "project.yaml").write_text(header + body, encoding="utf-8")


HEADER = (
    "# Proyecto Vidios. Las fotos van en refs/ (sirven HEIC del iPhone). Todo lo de aquí se puede cambiar.\n"
    "# subject.type: el perfil (python -m vidios opciones). subject.description: vacío = Claude lo describe.\n"
    "# variants: cada una es un comercial distinto del mismo producto (estilo / tomas / notas propias).\n"
    "# shots: personaliza cualquier toma por id, por ejemplo:\n"
    "#   shots:\n"
    "#     01-revelacion: {duration: 6, extra: \"golden particles in the air\"}\n"
    "#     03-orbita: {skip: true}\n"
    "#     02-macro-textura: {video_refs: [\"clips/referencia.mp4\"]}   # copiar un movimiento de cámara\n"
)


# ---------------------------------------------------------------------- commands
def _collect_images(items: list[str]) -> list[Path]:
    files: list[Path] = []
    for item in items:
        p = Path(item).expanduser()
        if p.is_dir():
            files += sorted(f for f in p.iterdir() if f.suffix.lower() in IMAGE_EXTS)
        elif p.is_file() and p.suffix.lower() in IMAGE_EXTS:
            files.append(p)
        else:
            raise ConfigError(f"No es una imagen o carpeta válida: {item}")
    if not files:
        raise ConfigError("No encontré imágenes (jpg, png, webp, heic…)")
    return files


def create_project(files: list[Path], name: str | None = None, kind: str | None = None, description: str = "",
                   n_variants: int = 3, style: str | None = None, shotlist: str | None = None,
                   model: str | None = None, log=print, marca: str | None = None) -> str:
    """Photos in → ready project out (Claude detects the type if possible). Used by `crear` and the web app.
    marca = slug of marcas/<slug>/: the project inherits that brand (logo, colors, contact…) instead of its own."""
    if marca:
        from . import config as _cfg

        if not (_cfg.BRANDS_DIR / marca / "brand.yaml").exists():
            raise ConfigError(f"No existe la marca '{marca}' (marcas/{marca}/brand.yaml)")
    subjects = _subjects()
    settings = load_yaml(CONFIG_DIR / "settings.yaml")
    director = settings.get("director") or {}
    description, noun = description or "", ""
    if not kind or not description:
        if os.getenv("ANTHROPIC_API_KEY") and director.get("enabled", True):
            from .director import classify_subject
            from .media import prepare_reference

            tmp = PROJECTS_DIR / f".tmp_classify_{os.getpid()}"
            try:
                ready = [prepare_reference(f, tmp)[0] for f in files[:6]]
                log("🎬 Claude está identificando tu producto…")
                found = classify_subject(ready, {k: v.get("label", k) for k, v in subjects.items() if not v.get("no_product")},
                                         director.get("model", "claude-sonnet-5-5"))
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
            kind = kind or found["type"]
            description = description or found["description"]
            noun = found.get("noun", "")
            log(f"  → tipo: {kind} · {description}")
        else:
            kind = kind or "producto"
            log("  (sin ANTHROPIC_API_KEY uso el perfil genérico 'producto'; puedes forzar otro tipo)")
    if kind not in subjects:
        raise ConfigError(f"Tipo '{kind}' no existe. Opciones: {', '.join(subjects)}")
    profile = subjects[kind]

    name = name or _slug(f"{noun or kind}-{datetime.now():%Y%m%d-%H%M%S}")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,80}", name):
        raise ConfigError("El nombre solo puede tener minúsculas, números, - y _")
    pdir = PROJECTS_DIR / name
    if pdir.exists():
        raise ConfigError(f"Ya existe el proyecto '{name}'; usa otro nombre")
    (pdir / "refs").mkdir(parents=True)
    for i, f in enumerate(files, 1):
        shutil.copy2(f, pdir / "refs" / f"{i:02d}-{_slug(f.stem) or 'foto'}{f.suffix.lower()}")

    shotlist = shotlist or profile.get("default_shotlist") or "producto-5-tomas"
    style = style or (profile.get("campaign_styles") or ["noche-azul"])[0]
    variants = _auto_variants(profile, n_variants, shotlist) if n_variants > 1 else None
    data = project_template(name, kind, style, shotlist, model or settings["default_model"], description, variants)
    if noun and noun.lower() != str(profile.get("noun", "")).lower() and profile.get("category") == "product":
        data["subject"]["noun"] = noun  # e.g. "thermos" instead of the generic "product"
    if marca:  # brand values come from marcas/<marca>/brand.yaml; anything written in brand: here wins
        data = {"name": data.pop("name"), "marca": marca, **data, "brand": {}}
    _write_project(pdir, data, HEADER)
    log(f"✓ Proyecto listo: {_rel(pdir)} ({len(files)} foto(s), tipo {kind}, "
        f"{len(variants) if variants else 1} comercial(es))")
    return name


def cmd_crear(a):
    """Images in -> ready project out (and optionally the whole campaign generated)."""
    files = _collect_images(a.imagenes)
    name = create_project(files, a.nombre, a.tipo, a.descripcion or "", a.variantes, a.estilo, a.tomas, a.modelo)
    if a.generar:
        a.proyecto = name
        cmd_campana(a)
    else:
        print(f"  Ver prompts y costo:  python -m vidios plan {name}")
        print(f"  Generar todo:         python -m vidios campana {name}")


def cmd_nuevo(a):
    pdir = PROJECTS_DIR / a.nombre
    if pdir.exists():
        raise ConfigError(f"Ya existe {pdir}")
    subjects = _subjects()
    if a.tipo not in subjects:
        raise ConfigError(f"Tipo '{a.tipo}' no existe. Opciones: {', '.join(subjects)}")
    profile = subjects[a.tipo]
    shotlist = a.tomas or profile.get("default_shotlist") or "producto-5-tomas"
    style = a.estilo or (profile.get("campaign_styles") or ["noche-azul"])[0]
    for kind, name in (("styles", style), ("shotlists", shotlist)):
        if name not in list_named(kind):
            raise ConfigError(f"{kind}/{name} no existe. Opciones: {', '.join(list_named(kind))}")
    settings = load_yaml(CONFIG_DIR / "settings.yaml")
    model = a.modelo or settings["default_model"]
    if model not in settings["models"]:
        raise ConfigError(f"Modelo '{model}' no existe. Opciones: {', '.join(settings['models'])}")
    (pdir / "refs").mkdir(parents=True)
    (pdir / "refs" / ".gitkeep").write_text("")
    variants = _auto_variants(profile, a.variantes, shotlist) if a.variantes > 1 else None
    _write_project(pdir, project_template(a.nombre, a.tipo, style, shotlist, model, variants=variants), HEADER)
    rel = _rel(pdir)
    print(f"✓ Proyecto creado en {rel}")
    print(f"  1) Copia tus fotos a {rel}/refs/")
    print(f"  2) python -m vidios plan {a.nombre}")
    print(f"  3) python -m vidios campana {a.nombre}")


def cmd_opciones(a):
    settings = load_yaml(CONFIG_DIR / "settings.yaml")
    subjects = _subjects()
    for cat, title in (("product", "Productos"), ("vehicle", "Vehículos")):
        items = [f"{k} ({v.get('label', k)})" for k, v in subjects.items() if v.get("category", "vehicle") == cat]
        print(f"{title}: {', '.join(items)}")
    for kind, title in (("styles", "Estilos"), ("shotlists", "Listas de tomas")):
        print(f"{title}: {', '.join(list_named(kind))}")
    print("Modelos:")
    for key, m in settings["models"].items():
        star = " (default)" if key == settings["default_model"] else ""
        print(f"  {key}{star}: {m.get('label', m['path'])}")
    print("Calidad (--calidad):")
    for key, t in (settings.get("tiers") or {}).items():
        star = " (default)" if key == settings.get("default_tier") else ""
        print(f"  {key}{star}: {t.get('resolution')}, audio {'sí' if t.get('audio') else 'no'}")


def cmd_plan(a):
    from .pipeline import load_state

    project = _load(a)
    problems = validate_project(project)
    state = load_state(project)
    description = project.vehicle.get("description") or (state.data.get("description") or {}).get("text", "")
    if a.describir:
        from .pipeline import get_description

        description = get_description(project, state, print, refresh=True)
    n = len(project.references) or 3
    fmt = project.fmt
    variants = variant_names(project.data)
    print(f"Proyecto: {project.name} · {project.subject_type} ({project.category}) · estilo "
          f"{project.data.get('style')} · tomas {project.shotlist.get('label', '')} · {project.model_key}")
    if variants and not project.variant:
        print(f"Variantes: {', '.join(variants)}  (ver una: --variante <nombre>; generar todas: campana)")
    print(f"Calidad: {project.tier} ({fmt.get('resolution')}, audio {'sí' if fmt.get('audio') else 'no'}) · "
          f"fotos: {len(project.references)}")
    print(f"Descripción: {description or '(vacía: usa --describir o escribe subject.description)'}\n")
    for shot in project.shots():
        prompt = prompts.build_prompt(project, shot, description, n, n_videos=len(shot.get("video_refs") or []))
        print(f"── {shot['id']} · {shot.get('name', '')} · {prompts.shot_duration(project.model, shot)}s · "
              f"~${prompts.shot_cost(project, shot):.2f}"
              + (f" + primer cuadro fiel ~${prompts.keyframe_cost(project):.2f}" if prompts.first_frame_needed(project) else ""))
        print(prompt)
        if a.payload:
            payload = prompts.build_payload(project, shot, prompt, [f"<foto{i + 1}>" for i in range(n)])
            print(json.dumps({k: v for k, v in payload.items() if k != "prompt"}, ensure_ascii=False))
        print()
    base = prompts.estimate_cost(project)
    qc = project.settings.get("qc") or {}
    worst = base + sum(prompts.shot_cost(project, s) for s in project.shots()) * int(qc.get("max_retries", 0))
    limit = float((project.settings.get("budget") or {}).get("max_usd", 0))
    print(f"Costo estimado ({project.tier}): ~${base:.2f} USD por comercial · peor caso con reintentos: ~${worst:.2f} · "
          f"tope: ${limit:.2f}")
    if variants and not project.variant:
        print(f"Campaña completa ({len(variants)} comerciales): ~${base * len(variants):.2f} USD")
    print("Comparación por calidad: " + " · ".join(
        f"{t} ~${prompts.estimate_cost(load_project(a.proyecto, t, project.variant)):.2f}"
        for t in (project.settings.get("tiers") or {})))
    try:
        from .images import design_names, image_jobs

        model_key, model_cfg = prompts.image_model(project)
        n_set, n_bg = len(image_jobs(project, designs=[])), len(design_names(project))
        verified = "" if model_cfg.get("verified") else " (path sin verificar en consola)"
        print(f"Imágenes: {n_set} fotos + {n_bg} fondos de diseño con {model_key}{verified} · "
              f"~${prompts.image_cost(model_cfg, n_set + n_bg):.2f} USD")
        if a.payload and n_set:
            first = image_jobs(project, designs=[])[0]
            print(f"  ej. {first['id']}: {prompts.build_image_prompt(project, first, description, n, model_cfg=model_cfg)}")
    except ConfigError as exc:
        print(f"Imágenes: {exc}")
    if problems:
        print("\n⚠ Revisa antes de generar:")
        for p in problems:
            print(f"  - {p}")


def _generate(a, project) -> None:
    from .higgsfield import HiggsfieldClient
    from .pipeline import generate, match_shots

    problems = validate_project(project)
    if problems:
        raise ConfigError(f"{project.name}: corrige esto primero:\n  - " + "\n  - ".join(problems))
    takes = getattr(a, "takes", None) or project.takes
    only = _split(getattr(a, "tomas_ids", None))
    shots = match_shots(project, only)
    preview = bool(getattr(a, "vista_previa", False))
    if preview:                                       # solo los cuadros que faltan
        from .pipeline import load_state

        st = load_state(project)
        todo = sum(1 for s in shots for n in range(1, takes + 1)
                   if not (st.take(s["id"], n) or {}).get("keyframe_url"))
        est = round(todo * prompts.keyframe_cost(project), 2)
    else:
        est = prompts.estimate_cost(project, takes, shots)
    if not getattr(a, "si", False):
        what = "cuadros de inicio y fin de" if preview else ""
        ans = input(f"{project.name} [{project.tier}]: {what} {len(shots)} toma(s) × {takes} take(s), ~${est:.2f} USD "
                    f"(+ reintentos solo si fallan el QC). ¿Continuar? [s/N] ")
        if ans.strip().lower() not in ("s", "si", "sí", "y", "yes"):
            raise ConfigError("Cancelado.")
    if getattr(a, "sin_qc", False):
        project.settings.setdefault("qc", {})["enabled"] = False
    client = HiggsfieldClient()
    try:
        generate(project, client, only=only, takes=takes, redo=getattr(a, "rehacer", False),
                 budget=getattr(a, "presupuesto", None), preview=preview)
    finally:
        client.close()


def cmd_generar(a, then_assemble: bool = False):
    def run(project):
        _generate(a, project)
        if then_assemble and not getattr(a, "vista_previa", False):
            _assemble(project, a.calidad)

    _each(a, run)


ALL_OUTPUTS = ("videos", "imagenes", "disenos")


def _outputs(a, project=None) -> list[str]:
    raw = getattr(a, "que", None)
    if raw:
        outs = [o.strip().lower().replace("ñ", "n") for o in raw.split(",") if o.strip()]
    else:
        outs = list(((project.settings if project else load_yaml(CONFIG_DIR / "settings.yaml")).get("outputs"))
                    or ALL_OUTPUTS)
    bad = [o for o in outs if o not in ALL_OUTPUTS]
    if bad:
        raise ConfigError(f"--que no reconoce {', '.join(bad)}. Usa: {', '.join(ALL_OUTPUTS)}")
    return outs


def _images(a, project, include_set: bool, designs: list[str] | None) -> None:
    """Generate still images (product set and/or design backgrounds) with confirmation and budget."""
    from .higgsfield import HiggsfieldClient
    from .images import generate_images, image_jobs

    if not project.references:
        raise ConfigError(f"{project.name}: no hay fotos de referencia en refs/")
    jobs = image_jobs(project, _split(getattr(a, "solo", None)), designs, include_set)
    if not jobs:
        return
    model_key, model_cfg = prompts.image_model(project)
    est = prompts.image_cost(model_cfg, len(jobs))
    if not getattr(a, "si", False):
        ans = input(f"{project.name} [imágenes]: {len(jobs)} imagen(es) con {model_key}, ~${est:.2f} USD "
                    f"(+ reintentos solo si fallan el QC). ¿Continuar? [s/N] ")
        if ans.strip().lower() not in ("s", "si", "sí", "y", "yes"):
            raise ConfigError("Cancelado.")
    if getattr(a, "sin_qc", False):
        project.settings.setdefault("qc", {})["enabled"] = False
    client = HiggsfieldClient()
    try:
        generate_images(project, client, only=_split(getattr(a, "solo", None)), designs=designs,
                        include_set=include_set, redo=getattr(a, "rehacer", False),
                        budget=getattr(a, "presupuesto_imagenes", None))
    finally:
        client.close()


def cmd_imagenes(a):
    def run(project):
        if getattr(a, "recomponer", False):
            from .design import render_designs
            from .images import recompose

            recompose(project, _split(getattr(a, "solo", None)))
            paths = render_designs(project)
            print(f"✓ Recompuesto sin costo; {len(paths)} diseño(s) actualizados")
            return
        _images(a, project, include_set=True, designs=[])
        from .images import selected_images

        picks = selected_images(project)
        print(f"✓ {len(picks)} imagen(es) en {_rel(project.output_dir / 'images')}")

    _each(a, run)


def cmd_editar(a):
    """Edit an image with words; the real product never changes in faithful images."""
    from .design import render_designs
    from .higgsfield import HiggsfieldClient
    from .images import edit_image

    project = _single(a)
    if getattr(a, "sin_qc", False):
        project.settings.setdefault("qc", {})["enabled"] = False
    client = HiggsfieldClient()
    try:
        take = edit_image(project, client, a.imagen, a.instruccion,
                          budget=getattr(a, "presupuesto_imagenes", None))
    finally:
        client.close()
    from .design import design_of_background

    name = design_of_background(project, a.imagen)
    if name:
        render_designs(project, [name])
    print(f"✓ Listo: {take.get('file')}")
    if take.get("editable"):
        print(f"  Editable (PSD, SVG, editor.html): {take['editable']}")


def cmd_revisar(a):
    from . import doctor

    if a.probar and not a.si:
        cost = "~$0.003 (1 imagen)" + (" + ~$0.30 (1 toma de video de 4 s en 480p)" if a.video else "")
        ans = input(f"La prueba real gasta {cost} de tu saldo de Higgsfield. ¿Continuar? [s/N] ")
        if ans.strip().lower() not in ("s", "si", "sí", "y", "yes"):
            raise ConfigError("Cancelado.")
    report = doctor.run(a.proyecto, a.probar, a.video)
    if report.blocking:
        raise SystemExit(1)


def cmd_marca(a):
    from . import brand_dna

    print(f"Leyendo {a.url} …")
    bdir = brand_dna.build_brand(a.url, name=a.nombre)
    for line in brand_dna.summary(bdir):
        print(line)


def cmd_marca_confirmar(a):
    from . import brand_dna, brand_edit

    fields = "all" if a.todo else [f.strip() for f in (a.campos or "").split(",") if f.strip()]
    if not fields:
        raise RuntimeError("Indica campos separados por coma o usa --todo. Campos: " + ", ".join(brand_dna.FIELDS))
    try:
        data = brand_edit.confirm_fields(a.slug, fields)
    except brand_edit.BrandEditError as exc:
        raise RuntimeError(str(exc)) from exc
    done, total = brand_edit.counts(data)
    print(f"✓ {done} de {total} datos confirmados en {brand_edit.brand_path(a.slug)}")
    pending = [f for f in brand_dna.FIELDS if not (data.get("confirmed") or {}).get(f)]
    if pending:
        print(f"  Sin confirmar: {', '.join(pending)}")


def cmd_catalogo(a):
    from . import catalog

    if a.accion == "importar":
        names = catalog.import_products(a.marca, _split(a.solo), a.max, a.tipo)
        print(f"✓ {len(names)} producto(s) de {a.marca} listos en projects/"
              + (f"  ·  siguiente: python -m vidios plan {names[0]}" if names else ""))
        from . import cutout_batch

        if names and cutout_batch.settings().get("auto_cutout", True) and not getattr(a, "sin_recorte", False):
            cutout_batch.cut_all(a.marca, names)
            print(f"  Revisa los recortes y apruébalos: python -m vidios catalogo aprobar {a.marca} <proyecto>…")
    elif a.accion == "recortar":
        from . import cutout_batch

        cutout_batch.cut_all(a.marca, _split(a.solo), a.forzar)
    elif a.accion == "aprobar":
        from . import cutout_batch

        for name in a.proyectos:
            if a.foto is not None:
                rec = cutout_batch.set_hero(a.marca, name, a.foto)
                if rec.get("status") != "ok":
                    print(f"✗ {name}: {rec.get('error')}")
                    continue
            rev = cutout_batch.approve(a.marca, name, False if a.rechazar else True)
            label = {"approved": "aprobado", "rejected": "rechazado"}.get(rev["state"], rev["state"])
            print(f"✓ {name}: recorte {label}" + (f" ({rev['file']})" if rev.get("file") else ""))
    elif a.accion == "vincular":
        names = catalog.link_projects(a.marca, a.proyectos)
        print(f"✓ {len(names)} proyecto(s) vinculados a la marca {a.marca}")
    else:
        items = catalog.list_products(a.marca)
        if not items:
            print(f"La marca {a.marca} no tiene productos. Importa: python -m vidios catalogo importar {a.marca}")
        for it in items:
            out = it["outputs"]
            print(f"{it['project']:<40} {it['title'][:40]:<40} {it['price'] or 'sin precio':>14} · "
                  f"{it['refs']} foto(s) · recorte {'sí' if it['cutout'] else 'no'} · "
                  f"{len(out['videos'])} video(s), {len(out['designs'])} diseño(s), {len(out['images'])} imagen(es)")


def cmd_app(a):
    try:
        from .webapp import serve
    except ImportError as exc:
        raise ConfigError(f"Falta instalar la app: pip install -e \".[app]\" ({exc})") from exc
    try:
        import fastapi  # noqa: F401
        import multipart  # noqa: F401
        import uvicorn  # noqa: F401
    except ImportError as exc:
        raise ConfigError('Falta instalar la app: pip install -e ".[app]"') from exc
    serve(a.puerto, not a.sin_abrir)


def cmd_servicio(a):
    try:
        import fastapi  # noqa: F401
        import multipart  # noqa: F401
        import uvicorn  # noqa: F401
    except ImportError as exc:
        raise ConfigError('Falta instalar el servicio: pip install -e ".[app]"') from exc
    from .service import serve

    serve(a.host, a.port)


def cmd_disenos(a):
    from .design import render_designs

    names = _split(getattr(a, "plantillas", None))

    def run(project):
        if not getattr(a, "sin_generar", False):
            _images(a, project, include_set=False, designs=names)
        paths = render_designs(project, names)
        print(f"✓ {len(paths)} diseño(s) en {_rel(project.output_dir / 'designs')} (PNG + JPG)")

    _each(a, run)


def cmd_anuncios(a):
    """Ad pack per platform (Meta, TikTok, Google): every format + textos.csv + ZIP. Only generates, never publishes."""
    from .ads import backgrounds_needed, build_ads, platforms_of

    def run(project):
        plats = platforms_of(project, _split(getattr(a, "plataformas", None)))
        if not getattr(a, "sin_generar", False):
            _images(a, project, include_set=False, designs=backgrounds_needed(project, plats))
        res = build_ads(project, plats, getattr(a, "objetivo", None), getattr(a, "variantes", None))
        n = sum(len(r["files"]) for r in res.values())
        print(f"✓ {n} archivo(s) de anuncios en {_rel(project.output_dir / 'anuncios')} (un ZIP por plataforma)")

    _each(a, run)


def cmd_campana(a):
    """Every variant: commercial video + product images + designs (choose with --que)."""
    from .design import render_designs

    base = load_project(a.proyecto, getattr(a, "calidad", None))
    names = variant_names(base.data) or [None]
    outs = _outputs(a, base)
    done, failed = [], []
    for v in names:
        project = load_project(a.proyecto, getattr(a, "calidad", None), v)
        print(f"\n━━ {project.name} · estilo {project.data.get('style')} · {', '.join(outs)} ━━")
        try:
            if "videos" in outs:
                _generate(a, project)
                done.append(_assemble(project, getattr(a, "calidad", None)))
            if "imagenes" in outs:
                _images(a, project, include_set=True, designs=[])
                done.append(project.output_dir / "images")
            if "disenos" in outs:
                _images(a, project, include_set=False, designs=None)
                done += render_designs(project)
        except (ConfigError, RuntimeError) as exc:  # one variant failing never sinks the others
            if str(exc) == "Cancelado.":
                raise
            print(f"✗ {project.name}: {exc}", file=sys.stderr)
            failed.append(project.name)
    print(f"\n✓ Campaña: {len(done)} entregable(s){', con error: ' + ', '.join(failed) if failed else ''}")
    for d in done:
        print(f"  {_rel(Path(d))}")
    if not done:
        raise ConfigError("Ningún entregable de la campaña se pudo terminar")


def cmd_lote(a):
    names = a.proyectos
    if a.todos:
        names = sorted(p.name for p in PROJECTS_DIR.iterdir() if (p / "project.yaml").exists())
    ok, failed = [], []
    for name in names:
        print(f"\n━━━━━━━━ {name} ━━━━━━━━")
        try:
            if not load_project(name).references:
                print("  (sin fotos en refs/, se salta)")
                continue
            a.proyecto = name
            cmd_campana(a)
            ok.append(name)
        except (ConfigError, RuntimeError) as exc:  # one bad project never stops the batch
            print(f"✗ {name}: {exc}", file=sys.stderr)
            failed.append(name)
    print(f"\nLote terminado: {len(ok)} listos, {len(failed)} con error{': ' + ', '.join(failed) if failed else ''}")


def cmd_estado(a):
    from .pipeline import load_state

    from .images import image_jobs, images_state
    from .pipeline import tier_order

    only_images = getattr(a, "imagenes", False)
    base = load_project(a.proyecto, a.calidad)
    names = [a.variante] if a.variante else (variant_names(base.data) or [None])
    total = 0.0
    for v in names:
        project = load_project(a.proyecto, a.calidad, v)
        img_td = images_state(project).tier_data()
        if only_images:
            views = [("imágenes", img_td, [j["id"] for j in image_jobs(project)])]
        else:
            # no --calidad: every quality that has takes (best first), so the spend of each one is visible
            data = load_state(project).data["tiers"]
            tiers = [project.tier] if a.calidad else (
                [t for t in tier_order(project) if (data.get(t) or {}).get("shots")] or [project.tier])
            empty = {"spent_usd": 0, "shots": {}}
            views = [(t, data.get(t) or empty, [s["id"] for s in project.shots()]) for t in tiers]
            if not a.calidad and img_td.get("spent_usd"):
                print(f"{project.name} [imágenes] · gastado ${img_td['spent_usd']:.2f} (detalle: estado --imagenes)")
                total += img_td["spent_usd"]
        for label, td, items in views:
            spent = float(td.get("spent_usd", 0))
            total += spent
            print(f"{project.name} [{label}] · gastado ${spent:.2f}")
            _print_items(td, items)
    if not a.calidad and not only_images:
        print(f"Total estimado gastado: ${total:.2f} (compáralo con el saldo descontado en console.higgsfield.ai)")


def _print_items(td: dict, items: list[str]) -> None:
    for sid in items:
        s = td.get("shots", {}).get(sid)
        if not s:
            print(f"  {sid:<22} sin generar")
            continue
        for t in s["takes"]:
            mark = "★" if t["take"] == s.get("selected", 1) else " "
            qc = t.get("qc") or {}
            q = f"QC {qc['score']}/10 {'✓' if qc.get('passed') else '✗'}" if qc else ""
            detail = (t.get("error") or "; ".join(qc.get("problems", [])[:1]) or t.get("file") or "")
            print(f"{mark} {sid:<22} take {t['take']}  {t.get('status', '?'):<10} {q:<12} {detail}")


def cmd_elegir(a):
    from .pipeline import select_take, tier_with_take

    project = _single(a)
    if getattr(a, "imagenes", False):
        from .images import image_jobs, images_state

        ids = [j["id"] for j in image_jobs(project)]
        sid = next((i for i in ids if a.toma in (i, i.split("-")[0])), a.toma)
        state = images_state(project)
        t = state.take(sid, a.take)
        if not t or not t.get("file"):
            raise ConfigError(f"No existe un take {a.take} terminado para la imagen {sid}")
        ss = state.shot(sid)
        ss["selected"], ss["manual"] = a.take, True
        state.save()
        print(f"✓ imagen {sid}: usando take {a.take}")
        return
    sid = next((s["id"] for s in project.shots() if a.toma in (s["id"], s["id"].split("-")[0])), a.toma)
    if not a.calidad:  # no quality given: the best tier where that take exists
        tier = tier_with_take(project, sid, a.take)
        if tier and tier != project.tier:
            project = load_project(a.proyecto, tier, project.variant)
    select_take(project, sid, a.take)
    print(f"✓ {sid}: usando take {a.take} en '{project.tier}'")


def _assemble(project, tier: str | None) -> Path:
    from .assemble import assemble
    from .pipeline import selected_clips

    clips = selected_clips(project, tier)
    out = project.output_dir / (f"final_{tier}.mp4" if tier else "final.mp4")
    out = assemble(project, clips, out)
    print(f"✓ Video final: {out}")
    return out


def cmd_montar(a):
    calidad = a.calidad
    a.calidad = None  # load every variant with its default tier; the clips use `calidad` (or the best one)
    _each(a, lambda project: _assemble(project, calidad))


def cmd_video_anuncio(a):
    """Free: 9:16 ad from the takes that already exist (never calls Higgsfield)."""
    from .video_ad import make_video_ad

    calidad = a.calidad
    a.calidad = None  # like montar: every variant with its default tier; the clips use `calidad` (or the best one)

    def run(project):
        out = make_video_ad(project, a.objetivo, a.duracion, calidad)
        print(f"✓ Video de anuncio: {_rel(out)}")

    _each(a, run)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="vidios", description="Comerciales cinematográficos ultra realistas de productos y vehículos (Higgsfield)")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add_calidad(s):
        s.add_argument("--calidad", default=None, help="borrador (480p) | economico | final (720p) | realista (tu producto real + Seedance) | "
                       "realista_hd (lo mismo en 1080p) | realista_kling (manos o personas) | hd (1080p) | cine")

    def add_variante(s):
        s.add_argument("--variante", default=None, help="nombre de una variante del proyecto")

    def add_gen_flags(s):
        add_calidad(s)
        s.add_argument("--takes", type=int, help="variaciones por toma desde el inicio")
        s.add_argument("--rehacer", action="store_true", help="volver a generar aunque ya exista")
        s.add_argument("--presupuesto", type=float, help="tope de gasto en USD por comercial y calidad")
        s.add_argument("--sin-qc", dest="sin_qc", action="store_true", help="no revisar ni reintentar con Claude")
        s.add_argument("-s", "--si", action="store_true", help="no pedir confirmación de costo")
        s.add_argument("--que", help="qué producir: videos,imagenes,disenos (default: los tres)")
        s.add_argument("--presupuesto-imagenes", dest="presupuesto_imagenes", type=float,
                       help="tope de gasto en USD para imágenes")

    s = sub.add_parser("crear", help="fotos -> proyecto listo (Claude detecta qué es); --generar produce videos, "
                                     "imágenes y diseños")
    s.add_argument("imagenes", nargs="+", help="imágenes o carpetas con imágenes del producto/vehículo")
    s.add_argument("--nombre", help="nombre del proyecto (si no, se genera)")
    s.add_argument("--tipo", help="forzar perfil (ver 'opciones'); si no, Claude lo detecta")
    s.add_argument("--descripcion", help="descripción en inglés; si no, Claude la escribe")
    s.add_argument("--variantes", type=int, default=3, help="cuántos comerciales distintos (estilos); default 3")
    s.add_argument("--estilo", help="estilo base")
    s.add_argument("--tomas", help="lista de tomas")
    s.add_argument("--modelo", default=None)
    s.add_argument("--generar", action="store_true", help="generar y montar la campaña de inmediato")
    add_gen_flags(s)
    s.set_defaults(fn=cmd_crear, tomas_ids=None)

    s = sub.add_parser("nuevo", help="crear un proyecto vacío eligiendo el tipo")
    s.add_argument("nombre")
    s.add_argument("--tipo", default="producto", help="ver 'opciones' (producto, calzado, reloj, moto, carro…)")
    s.add_argument("--estilo", default=None)
    s.add_argument("--tomas", default=None, help="lista de tomas (config/shotlists)")
    s.add_argument("--variantes", type=int, default=1, help="cuántos comerciales distintos (estilos)")
    s.add_argument("--modelo", default=None)
    s.set_defaults(fn=cmd_nuevo)

    s = sub.add_parser("opciones", help="ver tipos, estilos, tomas, modelos y calidades")
    s.set_defaults(fn=cmd_opciones)

    s = sub.add_parser("plan", help="ver prompts y costo sin gastar")
    s.add_argument("proyecto")
    add_calidad(s)
    add_variante(s)
    s.add_argument("--describir", action="store_true", help="que Claude describa el producto desde las fotos")
    s.add_argument("--payload", action="store_true", help="mostrar también el JSON que se enviará")
    s.set_defaults(fn=cmd_plan)

    for name, helptext in (("generar", "generar tomas"), ("todo", "generar y montar un comercial")):
        s = sub.add_parser(name, help=helptext)
        s.add_argument("proyecto")
        s.add_argument("--tomas", dest="tomas_ids", help="ids separados por coma, p. ej. 01,03")
        s.add_argument("--vista-previa", dest="vista_previa", action="store_true",
                       help="solo los cuadros de inicio y fin de cada toma (realista/economico), para aprobarlos")
        add_variante(s)
        add_gen_flags(s)
        if name == "todo":
            s.set_defaults(fn=lambda a: cmd_generar(a, then_assemble=True))
        else:
            s.set_defaults(fn=cmd_generar)

    s = sub.add_parser("campana", help="todas las variantes: videos + imágenes + diseños (elige con --que)")
    s.add_argument("proyecto")
    add_gen_flags(s)
    s.set_defaults(fn=cmd_campana, tomas_ids=None)

    s = sub.add_parser("imagenes", help="fotos de producto con IA (héroe, detalle, lifestyle, interacción, cenital, catálogo)")
    s.add_argument("proyecto")
    s.add_argument("--solo", help="ids de imágenes separados por coma, p. ej. 01,03")
    s.add_argument("--recomponer", action="store_true",
                   help="gratis: volver a pegar el producto real en las escenas ya generadas y rehacer diseños")
    add_variante(s)
    add_gen_flags(s)
    s.set_defaults(fn=cmd_imagenes, tomas_ids=None)

    s = sub.add_parser("disenos", help="diseños con texto correcto (post, historia, banner) sobre fondos generados")
    s.add_argument("proyecto")
    s.add_argument("--plantillas", help="plantillas separadas por coma (config/designs), p. ej. post-feed,banner")
    s.add_argument("--sin-generar", dest="sin_generar", action="store_true",
                   help="solo recomponer el texto sobre los fondos ya generados (gratis)")
    add_variante(s)
    add_gen_flags(s)
    s.set_defaults(fn=cmd_disenos, tomas_ids=None, solo=None)

    s = sub.add_parser("anuncios", help="paquete de anuncios por plataforma (Meta, TikTok, Google): formatos, textos "
                                        "con límites de caracteres, CSV y ZIP (solo genera, no publica)")
    s.add_argument("proyecto")
    s.add_argument("--plataformas", help="meta,tiktok,google (default: todas las de settings ads.platforms)")
    s.add_argument("--objetivo", help="whatsapp | formulario | visita | sitio (default: ads.default_objective)")
    s.add_argument("--variantes", type=int, default=None,
                   help="variantes de encabezado/texto por formato (gratis, mismos fondos); default ads.variants")
    s.add_argument("--sin-generar", dest="sin_generar", action="store_true",
                   help="solo recomponer sobre los fondos ya generados (gratis)")
    add_variante(s)
    add_gen_flags(s)
    s.set_defaults(fn=cmd_anuncios, tomas_ids=None, solo=None)

    s = sub.add_parser("editar", help='editar una imagen con palabras: editar <p> 01 "fondo de mármol blanco"')
    s.add_argument("proyecto")
    s.add_argument("imagen", help="id de la imagen (01, 03-lifestyle, fondo-post-feed…)")
    s.add_argument("instruccion", help="qué cambiar, en español o inglés")
    s.add_argument("--variante", default=None)
    s.add_argument("--calidad", default=None)
    s.add_argument("--sin-qc", dest="sin_qc", action="store_true")
    s.add_argument("--presupuesto-imagenes", dest="presupuesto_imagenes", type=float)
    s.set_defaults(fn=cmd_editar)

    s = sub.add_parser("revisar", help="revisión antes de gastar: llaves, herramientas, modelos y cada pedido "
                                       "(--probar: 1 imagen real ~$0.003)")
    s.add_argument("proyecto", nargs="?", help="también revisar las fotos y pedidos de este proyecto")
    s.add_argument("--probar", action="store_true", help="generar 1 imagen real con el modelo más barato")
    s.add_argument("--video", action="store_true", help="con --probar: también 1 toma de video corta en 480p")
    s.add_argument("-s", "--si", action="store_true", help="no pedir confirmación de costo")
    s.set_defaults(fn=cmd_revisar)

    s = sub.add_parser("app", help="abrir la app web: imágenes promocionales con botones (http://127.0.0.1:8765)")
    s.add_argument("--puerto", type=int, default=8765)
    s.add_argument("--sin-abrir", dest="sin_abrir", action="store_true", help="no abrir el navegador")
    s.set_defaults(fn=cmd_app)

    s = sub.add_parser("marca", help="link de un sitio o tienda Shopify -> perfil de marca en marcas/<slug>/brand.yaml")
    s.add_argument("url", help="p. ej. https://mitienda.com")
    s.add_argument("--nombre", help="carpeta de la marca (default: el dominio)")
    s.set_defaults(fn=cmd_marca)

    s = sub.add_parser("marca-confirmar", help="confirmar campos revisados de una marca: --todo o campo1,campo2")
    s.add_argument("slug", help="carpeta de la marca en marcas/")
    s.add_argument("campos", nargs="?", default="", help="p. ej. name,colors.primary,contact.whatsapp")
    s.add_argument("--todo", action="store_true", help="confirmar todos los campos")
    s.set_defaults(fn=cmd_marca_confirmar)

    s = sub.add_parser("catalogo", help="catálogo de una marca: importar productos de la tienda, vincular proyectos, lista")
    csub = s.add_subparsers(dest="accion", required=True)
    c = csub.add_parser("importar", help="cada producto de la tienda -> proyecto projects/<marca>-<handle>/ (fotos y precio)")
    c.add_argument("marca", help="carpeta de la marca en marcas/")
    c.add_argument("--solo", help="solo estos handles, separados por coma")
    c.add_argument("--max", type=int, help="máximo de productos")
    c.add_argument("--tipo", help="forzar el tipo de perfil (ver: opciones)")
    c.add_argument("--sin-recorte", dest="sin_recorte", action="store_true",
                   help="no recortar los productos al terminar (catalog.auto_cutout)")
    c.set_defaults(fn=cmd_catalogo)
    c = csub.add_parser("recortar", help="gratis: recorta la foto principal de cada producto para revisarla")
    c.add_argument("marca")
    c.add_argument("--solo", help="solo estos proyectos, separados por coma")
    c.add_argument("--forzar", action="store_true", help="recortar de nuevo aunque ya exista (pide revisar otra vez)")
    c.set_defaults(fn=cmd_catalogo)
    c = csub.add_parser("aprobar", help="aprobar (o --rechazar) el recorte; --foto N elige otra foto principal")
    c.add_argument("marca")
    c.add_argument("proyectos", nargs="+")
    c.add_argument("--rechazar", action="store_true", help="rechazar el recorte (bloquea el modo fiel)")
    c.add_argument("--foto", type=int, default=None, help="número de foto de refs/ (1..N) como foto principal")
    c.set_defaults(fn=cmd_catalogo)
    c = csub.add_parser("vincular", help="agregar marca: a proyectos que ya existen (no mueve nada)")
    c.add_argument("marca")
    c.add_argument("proyectos", nargs="+")
    c.set_defaults(fn=cmd_catalogo)
    c = csub.add_parser("lista", help="productos de la marca: precio, fotos, recorte y lo último generado")
    c.add_argument("marca")
    c.set_defaults(fn=cmd_catalogo)

    s = sub.add_parser("lote", help="campaña de varios proyectos seguidos")
    s.add_argument("proyectos", nargs="*")
    s.add_argument("--todos", action="store_true", help="todos los proyectos con fotos")
    add_gen_flags(s)
    s.set_defaults(fn=cmd_lote, tomas_ids=None)

    s = sub.add_parser("estado", help="estado, calificación y gasto de las tomas (o --imagenes)")
    s.add_argument("proyecto")
    s.add_argument("--imagenes", action="store_true", help="ver imágenes y fondos de diseño en vez de videos")
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_estado)

    s = sub.add_parser("elegir", help="elegir a mano el take de una toma (o de una imagen con --imagenes)")
    s.add_argument("proyecto")
    s.add_argument("toma")
    s.add_argument("take", type=int)
    s.add_argument("--imagenes", action="store_true", help="la toma es una imagen (p. ej. 03 o fondo-post-feed)")
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_elegir)

    s = sub.add_parser("montar", help="armar el video final (sin calidad: la mejor disponible por toma)")
    s.add_argument("proyecto")
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_montar)

    s = sub.add_parser("video-anuncio", help="gratis: anuncio vertical 9:16 de ~15 s con cierre (producto, precio, "
                                             "botón) a partir de las tomas ya generadas")
    s.add_argument("proyecto")
    s.add_argument("--objetivo", default=None, help="whatsapp | formulario | visita | sitio (ads.objectives)")
    s.add_argument("--duracion", type=float, default=None, help="segundos totales (default video_ad.duration = 15)")
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_video_anuncio)

    s = sub.add_parser("servicio", help="motor como servicio interno de Riverrun (requiere MOTOR_TOKEN)")
    s.add_argument("--host", default="0.0.0.0", help="dirección (default 0.0.0.0: solo la red interna de Docker)")
    s.add_argument("--port", type=int, default=8790)
    s.set_defaults(fn=cmd_servicio)
    return p


def main(argv: list[str] | None = None) -> int:
    _env()
    args = build_parser().parse_args(argv)
    if args.cmd == "lote" and not args.proyectos and not args.todos:
        print("✗ Indica proyectos o usa --todos", file=sys.stderr)
        return 2
    try:
        args.fn(args)
    except (ConfigError, RuntimeError) as exc:
        print(f"✗ {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nInterrumpido. Vuelve a correr el mismo comando para retomar.", file=sys.stderr)
        return 130
    return 0
