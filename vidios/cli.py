"""Command line: python -m vidios <comando> ...

  nuevo     crea un proyecto (projects/<nombre>) para una moto, carro, racer…
  opciones  lista tipos de vehículo, estilos, listas de tomas, modelos y niveles de calidad
  plan      muestra los prompts y el costo estimado SIN gastar nada
  generar   genera las tomas (control de calidad + reintentos automáticos, retoma si se corta)
  estado    estado, calificación y gasto de cada toma
  elegir    escoge a mano qué take usar para una toma
  montar    arma el video final con ffmpeg
  todo      generar + montar
  lote      todo, para varios proyectos seguidos
"""

from __future__ import annotations

import argparse
import json
import sys

import yaml

from . import prompts
from .config import (
    CONFIG_DIR, PROJECTS_DIR, ROOT, ConfigError, list_named, load_project, load_yaml, project_template,
    validate_project,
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
    return load_project(a.proyecto, getattr(a, "calidad", None))


# ---------------------------------------------------------------------- commands
def cmd_nuevo(a):
    pdir = PROJECTS_DIR / a.nombre
    if pdir.exists():
        raise ConfigError(f"Ya existe {pdir}")
    for kind, name in (("vehicles", a.tipo), ("styles", a.estilo), ("shotlists", a.tomas)):
        if name not in list_named(kind):
            raise ConfigError(f"{kind}/{name} no existe. Opciones: {', '.join(list_named(kind))}")
    settings = load_yaml(CONFIG_DIR / "settings.yaml")
    model = a.modelo or settings["default_model"]
    if model not in settings["models"]:
        raise ConfigError(f"Modelo '{model}' no existe. Opciones: {', '.join(settings['models'])}")
    (pdir / "refs").mkdir(parents=True)
    (pdir / "refs" / ".gitkeep").write_text("")
    data = project_template(a.nombre, a.tipo, a.estilo, a.tomas, model)
    header = (
        "# Proyecto Vidios. Pon 3-6 fotos del vehículo en refs/ (sirven las HEIC del iPhone).\n"
        "# vehicle.description: vacío = Claude lo describe desde tus fotos; o escríbelo tú (en inglés).\n"
        "# shots: personaliza cualquier toma por id, por ejemplo:\n"
        "#   shots:\n"
        "#     01-dron-drift: {duration: 6, extra: \"orange glow on the horizon\"}\n"
        "#     04-detalle-faro: {skip: true}\n"
        "#     03-tracking-lateral: {video_refs: [\"movimiento/lateral.mp4\"]}   # copiar movimiento de cámara\n"
    )
    body = yaml.safe_dump(data, sort_keys=False, allow_unicode=True)
    (pdir / "project.yaml").write_text(header + body, encoding="utf-8")
    rel = pdir.relative_to(ROOT)
    print(f"✓ Proyecto creado en {rel}")
    print(f"  1) Copia tus fotos a {rel}/refs/")
    print(f"  2) python -m vidios plan {a.nombre}")
    print(f"  3) python -m vidios todo {a.nombre}")


def cmd_opciones(a):
    settings = load_yaml(CONFIG_DIR / "settings.yaml")
    for kind, title in (("vehicles", "Tipos de vehículo"), ("styles", "Estilos"), ("shotlists", "Listas de tomas")):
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
    print(f"Proyecto: {project.name} · {project.vehicle_type} · estilo {project.data.get('style')} · {project.model_key}")
    print(f"Calidad: {project.tier} ({fmt.get('resolution')}, audio {'sí' if fmt.get('audio') else 'no'}) · "
          f"fotos: {len(project.references)}")
    print(f"Descripción: {description or '(vacía: usa --describir o escribe vehicle.description)'}\n")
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
    print(f"Costo estimado ({project.tier}): ~${base:.2f} USD · peor caso con reintentos de QC: ~${worst:.2f} · "
          f"tope: ${limit:.2f}")
    print("Comparación por calidad: " + " · ".join(
        f"{t} ~${prompts.estimate_cost(load_project(a.proyecto, t)):.2f}" for t in (project.settings.get("tiers") or {})))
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
    takes = a.takes or project.takes
    shots = match_shots(project, _split(getattr(a, "tomas", None)))
    est = prompts.estimate_cost(project, takes, shots)
    if not a.si:
        ans = input(f"{project.name} [{project.tier}]: {len(shots)} toma(s) × {takes} take(s), ~${est:.2f} USD "
                    f"(+ reintentos solo si fallan el QC). ¿Continuar? [s/N] ")
        if ans.strip().lower() not in ("s", "si", "sí", "y", "yes"):
            raise ConfigError("Cancelado.")
    if a.sin_qc:
        project.settings.setdefault("qc", {})["enabled"] = False
    client = HiggsfieldClient()
    try:
        generate(project, client, only=_split(getattr(a, "tomas", None)), takes=takes, redo=a.rehacer,
                 budget=a.presupuesto)
    finally:
        client.close()


def cmd_generar(a, then_assemble: bool = False):
    project = _load(a)
    _generate(a, project)
    if then_assemble:
        _assemble(project, a.calidad)


def cmd_lote(a):
    names = a.proyectos
    if a.todos:
        names = sorted(p.name for p in PROJECTS_DIR.iterdir() if (p / "project.yaml").exists())
    ok, failed = [], []
    for name in names:
        print(f"\n━━━━━━━━ {name} ━━━━━━━━")
        try:
            project = load_project(name, a.calidad)
            if not project.references:
                print("  (sin fotos en refs/, se salta)")
                continue
            _generate(a, project)
            _assemble(project, a.calidad)
            ok.append(name)
        except (ConfigError, RuntimeError) as exc:  # one bad project never stops the batch
            print(f"✗ {name}: {exc}", file=sys.stderr)
            failed.append(name)
    print(f"\nLote terminado: {len(ok)} listos, {len(failed)} con error{': ' + ', '.join(failed) if failed else ''}")


def cmd_estado(a):
    from .pipeline import load_state

    project = _load(a)
    state = load_state(project)
    td = state.tier_data()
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


def _assemble(project, tier: str | None):
    from .assemble import assemble
    from .pipeline import selected_clips

    clips = selected_clips(project, tier)
    out = project.output_dir / (f"final_{tier}.mp4" if tier else "final.mp4")
    out = assemble(project, clips, out)
    print(f"✓ Video final: {out}")


def cmd_montar(a):
    project = load_project(a.proyecto)
    _assemble(project, a.calidad)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="vidios", description="Comerciales de vehículos ultra realistas con la API de Higgsfield")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add_calidad(s, default_none=True):
        s.add_argument("--calidad", default=None, help="borrador (480p) | final (720p) | hd (1080p)")

    s = sub.add_parser("nuevo", help="crear un proyecto")
    s.add_argument("nombre")
    s.add_argument("--tipo", default="carro", help="moto | carro | racer | (uno tuyo en config/vehicles)")
    s.add_argument("--estilo", default="noche-azul")
    s.add_argument("--tomas", default="comercial-5-tomas", help="lista de tomas (config/shotlists)")
    s.add_argument("--modelo", default=None)
    s.set_defaults(fn=cmd_nuevo)

    s = sub.add_parser("opciones", help="ver vehículos, estilos, tomas, modelos y calidades")
    s.set_defaults(fn=cmd_opciones)

    s = sub.add_parser("plan", help="ver prompts y costo sin gastar")
    s.add_argument("proyecto")
    add_calidad(s)
    s.add_argument("--describir", action="store_true", help="que Claude describa el vehículo desde las fotos")
    s.add_argument("--payload", action="store_true", help="mostrar también el JSON que se enviará")
    s.set_defaults(fn=cmd_plan)

    def add_gen_flags(s):
        add_calidad(s)
        s.add_argument("--takes", type=int, help="variaciones por toma desde el inicio")
        s.add_argument("--rehacer", action="store_true", help="volver a generar aunque ya exista")
        s.add_argument("--presupuesto", type=float, help="tope de gasto en USD para esta corrida/nivel")
        s.add_argument("--sin-qc", dest="sin_qc", action="store_true", help="no revisar ni reintentar con Claude")
        s.add_argument("-s", "--si", action="store_true", help="no pedir confirmación de costo")

    for name, helptext in (("generar", "generar tomas"), ("todo", "generar y montar")):
        s = sub.add_parser(name, help=helptext)
        s.add_argument("proyecto")
        s.add_argument("--tomas", help="ids separados por coma, p. ej. 01,03 o 02-macro-rueda")
        add_gen_flags(s)
        if name == "todo":
            s.set_defaults(fn=lambda a: cmd_generar(a, then_assemble=True))
        else:
            s.set_defaults(fn=cmd_generar)

    s = sub.add_parser("lote", help="generar y montar varios proyectos seguidos")
    s.add_argument("proyectos", nargs="*")
    s.add_argument("--todos", action="store_true", help="todos los proyectos con fotos")
    add_gen_flags(s)
    s.set_defaults(fn=cmd_lote)

    s = sub.add_parser("estado", help="estado, calificación y gasto de las tomas")
    s.add_argument("proyecto")
    add_calidad(s)
    s.set_defaults(fn=cmd_estado)

    s = sub.add_parser("elegir", help="elegir a mano el take de una toma")
    s.add_argument("proyecto")
    s.add_argument("toma")
    s.add_argument("take", type=int)
    add_calidad(s)
    s.set_defaults(fn=cmd_elegir)

    s = sub.add_parser("montar", help="armar el video final (sin calidad: la mejor disponible por toma)")
    s.add_argument("proyecto")
    add_calidad(s)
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
