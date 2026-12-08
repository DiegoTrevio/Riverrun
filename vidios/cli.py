"""Command line: python -m vidios <comando> ...

  crear     ¡lo más fácil! fotos de un producto/vehículo -> proyecto listo (Claude detecta el tipo) [+ generar]
  nuevo     crea un proyecto vacío eligiendo tú el tipo
  opciones  lista tipos (productos y vehículos), estilos, listas de tomas, modelos y calidades
  plan      muestra los prompts y el costo estimado SIN gastar nada
  generar   genera las tomas (control de calidad + reintentos automáticos, retoma si se corta)
  estado    estado, calificación y gasto de cada toma
  elegir    escoge a mano qué take usar para una toma
  montar    arma el video final con ffmpeg
  todo      generar + montar
  campana   todo, para cada variante del proyecto (varios comerciales distintos del mismo producto)
  lote      campaña de varios proyectos seguidos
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


def cmd_crear(a):
    """Images in -> ready project out (and optionally the whole campaign generated)."""
    files = _collect_images(a.imagenes)
    subjects = _subjects()
    settings = load_yaml(CONFIG_DIR / "settings.yaml")
    director = settings.get("director") or {}
    kind, description, noun = a.tipo, a.descripcion or "", ""
    if not kind or not description:
        if os.getenv("ANTHROPIC_API_KEY") and director.get("enabled", True):
            from .director import classify_subject
            from .media import prepare_reference

            tmp = PROJECTS_DIR / ".tmp_classify"
            try:
                ready = [prepare_reference(f, tmp)[0] for f in files[:6]]
                print("🎬 Claude está identificando tu producto…")
                found = classify_subject(ready, {k: v.get("label", k) for k, v in subjects.items()},
                                         director.get("model", "claude-sonnet-5-5"))
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
            kind = kind or found["type"]
            description = description or found["description"]
            noun = found.get("noun", "")
            print(f"  → tipo: {kind} · {description}")
        else:
            kind = kind or "producto"
            print("  (sin ANTHROPIC_API_KEY uso el perfil genérico 'producto'; puedes forzar otro con --tipo)")
    if kind not in subjects:
        raise ConfigError(f"Tipo '{kind}' no existe. Opciones: {', '.join(subjects)}")
    profile = subjects[kind]

    name = a.nombre or _slug(f"{noun or kind}-{datetime.now():%Y%m%d-%H%M%S}")
    pdir = PROJECTS_DIR / name
    if pdir.exists():
        raise ConfigError(f"Ya existe {pdir}; usa --nombre")
    (pdir / "refs").mkdir(parents=True)
    for i, f in enumerate(files, 1):
        shutil.copy2(f, pdir / "refs" / f"{i:02d}-{_slug(f.stem)}{f.suffix.lower()}")

    shotlist = a.tomas or profile.get("default_shotlist") or "producto-5-tomas"
    style = a.estilo or (profile.get("campaign_styles") or ["noche-azul"])[0]
    variants = _auto_variants(profile, a.variantes, shotlist) if a.variantes > 1 else None
    data = project_template(name, kind, style, shotlist, a.modelo or settings["default_model"], description, variants)
    if noun and noun.lower() != str(profile.get("noun", "")).lower() and profile.get("category") == "product":
        data["subject"]["noun"] = noun  # e.g. "thermos" instead of the generic "product"
    _write_project(pdir, data, HEADER)
    print(f"✓ Proyecto listo: {_rel(pdir)} ({len(files)} foto(s), tipo {kind}, "
          f"{len(variants) if variants else 1} comercial(es))")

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
        print(f"── {shot['id']} · {shot.get('name', '')} · {shot.get('duration', 5)}s · ~${prompts.shot_cost(project, shot):.2f}")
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
    est = prompts.estimate_cost(project, takes, shots)
    if not getattr(a, "si", False):
        ans = input(f"{project.name} [{project.tier}]: {len(shots)} toma(s) × {takes} take(s), ~${est:.2f} USD "
                    f"(+ reintentos solo si fallan el QC). ¿Continuar? [s/N] ")
        if ans.strip().lower() not in ("s", "si", "sí", "y", "yes"):
            raise ConfigError("Cancelado.")
    if getattr(a, "sin_qc", False):
        project.settings.setdefault("qc", {})["enabled"] = False
    client = HiggsfieldClient()
    try:
        generate(project, client, only=only, takes=takes, redo=getattr(a, "rehacer", False),
                 budget=getattr(a, "presupuesto", None))
    finally:
        client.close()


def cmd_generar(a, then_assemble: bool = False):
    project = _load(a)
    _generate(a, project)
    if then_assemble:
        _assemble(project, a.calidad)


def cmd_campana(a):
    """Generate + assemble every variant (or the base project if it has none)."""
    base = load_project(a.proyecto, getattr(a, "calidad", None))
    names = variant_names(base.data) or [None]
    done, failed = [], []
    for v in names:
        project = load_project(a.proyecto, getattr(a, "calidad", None), v)
        print(f"\n━━ {project.name} · estilo {project.data.get('style')} ━━")
        try:
            _generate(a, project)
            done.append(_assemble(project, getattr(a, "calidad", None)))
        except (ConfigError, RuntimeError) as exc:  # one variant failing never sinks the others
            if str(exc) == "Cancelado.":
                raise
            print(f"✗ {project.name}: {exc}", file=sys.stderr)
            failed.append(project.name)
    print(f"\n✓ Campaña: {len(done)} comercial(es) listo(s){', con error: ' + ', '.join(failed) if failed else ''}")
    for d in done:
        print(f"  {d}")
    if not done:
        raise ConfigError("Ningún comercial de la campaña se pudo terminar")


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

    base = load_project(a.proyecto, a.calidad)
    names = [a.variante] if a.variante else (variant_names(base.data) or [None])
    for v in names:
        project = load_project(a.proyecto, a.calidad, v)
        td = load_state(project).tier_data()
        print(f"{project.name} [{project.tier}] · gastado ${td['spent_usd']:.2f}")
        for shot in project.shots():
            s = td["shots"].get(shot["id"])
            if not s:
                print(f"  {shot['id']:<22} sin generar")
                continue
            for t in s["takes"]:
                mark = "★" if t["take"] == s.get("selected", 1) else " "
                qc = t.get("qc") or {}
                q = f"QC {qc['score']}/10 {'✓' if qc.get('passed') else '✗'}" if qc else ""
                detail = (t.get("error") or "; ".join(qc.get("problems", [])[:1]) or t.get("file") or "")
                print(f"{mark} {shot['id']:<22} take {t['take']}  {t.get('status', '?'):<10} {q:<12} {detail}")


def cmd_elegir(a):
    from .pipeline import select_take

    project = _load(a)
    sid = next((s["id"] for s in project.shots() if a.toma in (s["id"], s["id"].split("-")[0])), a.toma)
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
    project = load_project(a.proyecto, None, a.variante)
    _assemble(project, a.calidad)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="vidios", description="Comerciales cinematográficos ultra realistas de productos y vehículos (Higgsfield)")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add_calidad(s):
        s.add_argument("--calidad", default=None, help="borrador (480p) | final (720p) | hd (1080p)")

    def add_variante(s):
        s.add_argument("--variante", default=None, help="nombre de una variante del proyecto")

    def add_gen_flags(s):
        add_calidad(s)
        s.add_argument("--takes", type=int, help="variaciones por toma desde el inicio")
        s.add_argument("--rehacer", action="store_true", help="volver a generar aunque ya exista")
        s.add_argument("--presupuesto", type=float, help="tope de gasto en USD por comercial y calidad")
        s.add_argument("--sin-qc", dest="sin_qc", action="store_true", help="no revisar ni reintentar con Claude")
        s.add_argument("-s", "--si", action="store_true", help="no pedir confirmación de costo")

    s = sub.add_parser("crear", help="fotos -> proyecto listo (Claude detecta qué es); --generar para producir ya")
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
        add_variante(s)
        add_gen_flags(s)
        if name == "todo":
            s.set_defaults(fn=lambda a: cmd_generar(a, then_assemble=True))
        else:
            s.set_defaults(fn=cmd_generar)

    s = sub.add_parser("campana", help="generar y montar TODAS las variantes (varios comerciales)")
    s.add_argument("proyecto")
    add_gen_flags(s)
    s.set_defaults(fn=cmd_campana, tomas_ids=None)

    s = sub.add_parser("lote", help="campaña de varios proyectos seguidos")
    s.add_argument("proyectos", nargs="*")
    s.add_argument("--todos", action="store_true", help="todos los proyectos con fotos")
    add_gen_flags(s)
    s.set_defaults(fn=cmd_lote, tomas_ids=None)

    s = sub.add_parser("estado", help="estado, calificación y gasto de las tomas")
    s.add_argument("proyecto")
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_estado)

    s = sub.add_parser("elegir", help="elegir a mano el take de una toma")
    s.add_argument("proyecto")
    s.add_argument("toma")
    s.add_argument("take", type=int)
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_elegir)

    s = sub.add_parser("montar", help="armar el video final (sin calidad: la mejor disponible por toma)")
    s.add_argument("proyecto")
    add_calidad(s)
    add_variante(s)
    s.set_defaults(fn=cmd_montar)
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
