"""Command line: python -m vidios <comando> ...

  nuevo     crea un proyecto (projects/<nombre>) para una moto, carro, racer…
  opciones  lista tipos de vehículo, estilos, listas de tomas y modelos
  plan      muestra los prompts y el costo estimado SIN gastar nada
  generar   genera las tomas con la API de Higgsfield (retoma si se corta)
  estado    estado de cada toma/take
  elegir    escoge qué take usar para una toma
  montar    arma el video final con ffmpeg
  todo      generar + montar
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
        "# Proyecto Vidios. Pon 3-6 fotos del vehículo en refs/ y ajusta lo que quieras.\n"
        "# vehicle.description: vacío = Claude lo describe desde tus fotos; o escríbelo tú (en inglés).\n"
        "# shots: personaliza cualquier toma por id, por ejemplo:\n"
        "#   shots:\n"
        "#     01-dron-drift: {duration: 6, extra: \"orange glow on the horizon\"}\n"
        "#     04-detalle-faro: {skip: true}\n"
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


def cmd_plan(a):
    from .pipeline import get_description, load_state

    project = load_project(a.proyecto)
    problems = validate_project(project)
    state = load_state(project)
    description = project.vehicle.get("description") or (state.data.get("description") or {}).get("text", "")
    if a.describir:
        description = get_description(project, state, print, refresh=True)
    n = len(project.references) or 3
    print(f"Proyecto: {project.name} · {project.vehicle_type} · estilo {project.data.get('style')} · {project.model_key}")
    print(f"Fotos de referencia: {len(project.references)}")
    print(f"Descripción: {description or '(vacía: usa --describir o escribe vehicle.description)'}\n")
    for shot in project.shots():
        prompt = prompts.build_prompt(project, shot, description, n)
        print(f"── {shot['id']} · {shot.get('name', '')} · {shot.get('duration', 5)}s")
        print(prompt)
        if a.payload:
            payload = prompts.build_payload(project, shot, prompt, [f"<foto{i + 1}>" for i in range(n)])
            print(json.dumps({k: v for k, v in payload.items() if k != "prompt"}, ensure_ascii=False))
        print()
    print(f"Costo estimado: ~${prompts.estimate_cost(project):.2f} USD (precios aproximados, confirma en la consola)")
    if problems:
        print("\n⚠ Revisa antes de generar:")
        for p in problems:
            print(f"  - {p}")


def cmd_generar(a, then_assemble: bool = False):
    from .higgsfield import HiggsfieldClient
    from .pipeline import generate, match_shots

    project = load_project(a.proyecto)
    problems = validate_project(project)
    if problems:
        raise ConfigError("Corrige esto primero:\n  - " + "\n  - ".join(problems))
    takes = a.takes or int(project.data.get("takes", 1))
    shots = match_shots(project, _split(a.tomas))
    price = float(project.model.get("price_per_second_usd", 0))
    est = sum(int(s.get("duration", 5)) for s in shots) * price * takes
    if not a.si:
        ans = input(f"Se generarán {len(shots)} toma(s) × {takes} take(s), ~${est:.2f} USD. ¿Continuar? [s/N] ")
        if ans.strip().lower() not in ("s", "si", "sí", "y", "yes"):
            print("Cancelado.")
            return
    client = HiggsfieldClient()
    try:
        generate(project, client, only=_split(a.tomas), takes=takes, redo=a.rehacer)
    finally:
        client.close()
    if then_assemble:
        cmd_montar(a)


def cmd_estado(a):
    from .pipeline import load_state

    project = load_project(a.proyecto)
    state = load_state(project)
    for shot in project.shots():
        s = state.data["shots"].get(shot["id"])
        if not s:
            print(f"  {shot['id']:<22} sin generar")
            continue
        for t in s["takes"]:
            mark = "★" if t["take"] == s.get("selected", 1) else " "
            detail = t.get("file") or t.get("error") or ""
            print(f"{mark} {shot['id']:<22} take {t['take']}  {t.get('status', '?'):<10} {detail}")


def cmd_elegir(a):
    from .pipeline import select_take

    project = load_project(a.proyecto)
    sid = next((s["id"] for s in project.shots() if a.toma in (s["id"], s["id"].split("-")[0])), a.toma)
    select_take(project, sid, a.take)
    print(f"✓ {sid}: usando take {a.take}")


def cmd_montar(a):
    from .assemble import assemble
    from .pipeline import selected_clips

    project = load_project(a.proyecto)
    out = assemble(project, selected_clips(project))
    print(f"✓ Video final: {out}")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="vidios", description="Comerciales de vehículos ultra realistas con la API de Higgsfield")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("nuevo", help="crear un proyecto")
    s.add_argument("nombre")
    s.add_argument("--tipo", default="carro", help="moto | carro | racer | (uno tuyo en config/vehicles)")
    s.add_argument("--estilo", default="noche-azul")
    s.add_argument("--tomas", default="comercial-5-tomas", help="lista de tomas (config/shotlists)")
    s.add_argument("--modelo", default=None)
    s.set_defaults(fn=cmd_nuevo)

    s = sub.add_parser("opciones", help="ver vehículos, estilos, tomas y modelos disponibles")
    s.set_defaults(fn=cmd_opciones)

    s = sub.add_parser("plan", help="ver prompts y costo sin gastar")
    s.add_argument("proyecto")
    s.add_argument("--describir", action="store_true", help="que Claude describa el vehículo desde las fotos")
    s.add_argument("--payload", action="store_true", help="mostrar también el JSON que se enviará")
    s.set_defaults(fn=cmd_plan)

    for name, helptext in (("generar", "generar tomas"), ("todo", "generar y montar")):
        s = sub.add_parser(name, help=helptext)
        s.add_argument("proyecto")
        s.add_argument("--tomas", help="ids separados por coma, p. ej. 01,03 o 02-macro-rueda")
        s.add_argument("--takes", type=int, help="variaciones por toma (luego eliges la mejor)")
        s.add_argument("--rehacer", action="store_true", help="volver a generar aunque ya exista")
        s.add_argument("-s", "--si", action="store_true", help="no pedir confirmación de costo")
        if name == "todo":
            s.set_defaults(fn=lambda a: cmd_generar(a, then_assemble=True))
        else:
            s.set_defaults(fn=cmd_generar)

    s = sub.add_parser("estado", help="estado de las tomas")
    s.add_argument("proyecto")
    s.set_defaults(fn=cmd_estado)

    s = sub.add_parser("elegir", help="elegir el take de una toma")
    s.add_argument("proyecto")
    s.add_argument("toma")
    s.add_argument("take", type=int)
    s.set_defaults(fn=cmd_elegir)

    s = sub.add_parser("montar", help="armar el video final")
    s.add_argument("proyecto")
    s.set_defaults(fn=cmd_montar)
    return p


def main(argv: list[str] | None = None) -> int:
    _env()
    args = build_parser().parse_args(argv)
    try:
        args.fn(args)
    except (ConfigError, RuntimeError) as exc:
        print(f"✗ {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nInterrumpido. Vuelve a correr el mismo comando para retomar.", file=sys.stderr)
        return 130
    return 0
