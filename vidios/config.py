"""Loading and merging of YAML configuration (settings, vehicles, styles, shot lists, projects)."""

from __future__ import annotations

import copy
import glob
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent
CONFIG_DIR = ROOT / "config"
PROJECTS_DIR = ROOT / "projects"
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".avif", ".bmp", ".tif", ".tiff"}
VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".webm"}


def price_per_second(model: dict, resolution: str | None) -> float:
    """price_per_second_usd may be a number or a {resolution: price} map."""
    price = model.get("price_per_second_usd", 0)
    if isinstance(price, dict):
        if resolution in price:
            return float(price[resolution])
        return float(max(price.values())) if price else 0.0  # unknown resolution: assume the worst
    return float(price or 0)


class ConfigError(ValueError):
    pass


def load_yaml(path: Path) -> dict:
    with open(path, encoding="utf-8") as fh:
        data = yaml.safe_load(fh) or {}
    if not isinstance(data, dict):
        raise ConfigError(f"{path} debe contener un mapa YAML (clave: valor)")
    return data


def deep_merge(base: dict, override: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


KIND_ALIASES = {"subjects": ["subjects", "vehicles"]}  # "vehicles" = v0.1 name, still read


def _kind_dirs(kind: str) -> list[str]:
    return KIND_ALIASES.get(kind, [kind])


def list_named(kind: str, project_dir: Path | None = None) -> list[str]:
    names: set[str] = set()
    for k in _kind_dirs(kind):
        names |= {p.stem for p in (CONFIG_DIR / k).glob("*.yaml")}
        if project_dir:
            names |= {p.stem for p in (project_dir / k).glob("*.yaml")}
    return sorted(names)


def load_named(kind: str, name: str, project_dir: Path | None = None) -> dict:
    """Find config/<kind>/<name>.yaml, letting a project ship its own version in <project>/<kind>/."""
    candidates = []
    for k in _kind_dirs(kind):
        if project_dir:
            candidates.append(project_dir / k / f"{name}.yaml")
    for k in _kind_dirs(kind):
        candidates.append(CONFIG_DIR / k / f"{name}.yaml")
    for c in candidates:
        if c.exists():
            return load_yaml(c)
    available = ", ".join(list_named(kind, project_dir)) or "(ninguno)"
    raise ConfigError(f"No existe {kind}/{name}.yaml. Disponibles: {available}")


@dataclass
class Project:
    dir: Path
    data: dict
    settings: dict
    vehicle: dict          # subject profile (vehicle or product) merged with the project's subject section
    style: dict
    shotlist: dict
    model_key: str
    model: dict
    references: list[Path] = field(default_factory=list)
    tier: str = "final"
    subject_type: str = ""
    variant: str | None = None

    @property
    def name(self) -> str:
        base = self.data.get("name") or self.dir.name
        return f"{base}/{self.variant}" if self.variant else base

    @property
    def subject(self) -> dict:
        return self.vehicle

    @property
    def vehicle_type(self) -> str:  # kept for compatibility: it is the subject profile name
        return self.subject_type

    @property
    def category(self) -> str:
        return self.vehicle.get("category") or "vehicle"

    @property
    def output_dir(self) -> Path:
        return self.dir / "output" / "variants" / self.variant if self.variant else self.dir / "output"

    @property
    def tier_cfg(self) -> dict:
        return (self.settings.get("tiers") or {}).get(self.tier) or {}

    @property
    def fmt(self) -> dict:
        """Output format: defaults <- project format <- quality tier (resolution/audio)."""
        fmt = {"aspect_ratio": "9:16", "resolution": "720p", "audio": True, **(self.data.get("format") or {})}
        for key in ("resolution", "audio", "aspect_ratio"):
            if key in self.tier_cfg:
                fmt[key] = self.tier_cfg[key]
        return fmt

    @property
    def takes(self) -> int:
        return int(self.data.get("takes") or self.tier_cfg.get("takes") or 1)

    @property
    def price_per_second(self) -> float:
        return price_per_second(self.model, self.fmt.get("resolution"))

    def shots(self) -> list[dict]:
        """Shot list with per-project overrides applied (and skipped shots removed)."""
        base = self.shotlist.get("shots", [])
        base_ids = {s["id"] for s in base}
        overrides = self.data.get("shots") or {}
        result = []
        for shot in base:
            merged = deep_merge(shot, overrides.get(shot["id"]) or {})
            if not merged.get("skip"):
                result.append(merged)
        for sid, extra in overrides.items():  # shots that exist only in the project
            extra = extra or {}
            if sid in base_ids or extra.get("skip"):
                continue
            if "camera" not in extra or "action" not in extra:
                raise ConfigError(f"La toma nueva '{sid}' necesita 'camera' y 'action'")
            result.append({"id": sid, **extra})
        return result


def resolve_project_dir(name_or_path: str) -> Path:
    p = Path(name_or_path)
    if p.is_dir():
        return p.resolve()
    candidate = PROJECTS_DIR / name_or_path
    if candidate.is_dir():
        return candidate.resolve()
    raise ConfigError(f"No encontré el proyecto '{name_or_path}' (ni como ruta ni en projects/)")


def find_references(project_dir: Path, patterns: list[str]) -> list[Path]:
    found: list[Path] = []
    for pat in patterns:
        for f in sorted(glob.glob(str(project_dir / pat))):
            path = Path(f)
            if path.suffix.lower() in IMAGE_EXTS and path not in found:
                found.append(path)
    return found


def variant_names(data: dict) -> list[str]:
    return [str(v.get("name")) for v in (data.get("variants") or []) if v.get("name")]


def load_project(name_or_path: str, tier: str | None = None, variant: str | None = None) -> Project:
    pdir = resolve_project_dir(name_or_path)
    pfile = pdir / "project.yaml"
    if not pfile.exists():
        raise ConfigError(f"Falta {pfile}")
    data = load_yaml(pfile)

    if variant:  # a variant is the same product with its own style / shot list / notes / format
        vdef = next((v for v in (data.get("variants") or []) if str(v.get("name")) == variant), None)
        if vdef is None:
            raise ConfigError(f"Variante '{variant}' no existe. Opciones: {', '.join(variant_names(data)) or '(ninguna)'}")
        data = deep_merge(data, {k: v for k, v in vdef.items() if k != "name"})

    settings = deep_merge(load_yaml(CONFIG_DIR / "settings.yaml"), data.get("settings") or {})

    vsec = data.get("subject") or data.get("vehicle") or {}
    vtype = vsec.get("type")
    if not vtype:
        raise ConfigError(
            f"project.yaml: falta subject.type. Opciones: {', '.join(list_named('subjects', pdir))}"
        )
    vehicle = deep_merge(load_named("subjects", vtype, pdir), vsec)

    style = load_named("styles", data.get("style") or "noche-azul", pdir)
    shotlist = load_named(
        "shotlists", data.get("shotlist") or vehicle.get("default_shotlist") or "comercial-5-tomas", pdir
    )

    refs = find_references(pdir, vsec.get("references") or ["refs/*"])

    tier = tier or data.get("tier") or settings.get("default_tier") or "final"
    tiers = settings.get("tiers") or {}
    if tiers and tier not in tiers:
        raise ConfigError(f"Calidad '{tier}' no existe. Opciones: {', '.join(tiers)}")

    # a tier may force its own model (e.g. economico = cheap image-to-video); otherwise the project's choice
    model_key = (tiers.get(tier) or {}).get("model") or data.get("model") or settings.get("default_model")
    models = settings.get("models") or {}
    if model_key not in models:
        raise ConfigError(f"Modelo '{model_key}' no está en settings.models. Opciones: {', '.join(models)}")

    return Project(
        tier=tier,
        subject_type=vtype,
        variant=variant,
        dir=pdir,
        data=data,
        settings=settings,
        vehicle=vehicle,
        style=style,
        shotlist=shotlist,
        model_key=model_key,
        model=models[model_key],
        references=refs,
    )


def validate_project(project: Project) -> list[str]:
    """Return a list of human-readable problems (empty = OK)."""
    problems = []
    m = project.model
    if not project.references:
        problems.append(
            "No hay fotos de referencia. Pon 1–6 fotos del producto/vehículo en refs/ (varios ángulos, buena luz)."
        )
    elif m.get("input") != "image" and len(project.references) > m.get("max_refs", 99):
        problems.append(f"{len(project.references)} fotos > máximo {m['max_refs']} para {project.model_key}")
    fmt = project.fmt
    if m.get("aspect_ratios") and fmt["aspect_ratio"] not in m["aspect_ratios"]:
        problems.append(f"aspect_ratio {fmt['aspect_ratio']} no soportado por {project.model_key}: {m['aspect_ratios']}")
    if m.get("resolutions") and fmt["resolution"] not in m["resolutions"]:
        problems.append(f"resolución {fmt['resolution']} no soportada por {project.model_key}: {m['resolutions']}")
    for shot in project.shots():
        d = int(shot.get("duration", 5))
        if m.get("durations"):
            continue                                     # fixed values (e.g. 6 | 10 s): the closest one is used
        if not m.get("min_duration", 0) <= d <= m.get("max_duration", 999):
            problems.append(
                f"Toma {shot['id']}: {d}s fuera de rango {m.get('min_duration')}–{m.get('max_duration')}s"
            )
    return problems


def project_template(
    name: str, vtype: str, style: str, shotlist: str, model: str,
    description: str = "", variants: list[dict] | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "name": name,
        "subject": {
            "type": vtype,
            "description": description,
            "references": ["refs/*"],
            "rider": vtype == "moto",
        },
        "style": style,
        "shotlist": shotlist,
        "model": model,
        "format": {"aspect_ratio": "9:16"},   # resolución/audio/takes los pone el nivel --calidad
        "extra_prompt": "",
        "shots": {},
        "edit": {
            "music": "",
            "music_volume": 0.8,
            "engine_volume": 0.6,
            "crossfade": 0.25,
            "title": "",
            "outro_text": "",
        },
        # Diseños (post/historia/banner): el texto se compone con tipografía real, nunca lo escribe la IA.
        "brand": {
            "name": "",          # aparece en el post de feed
            "logo": "",          # p. ej. logo.png (PNG con fondo transparente, dentro de la carpeta del proyecto)
            "colors": {"primary": "#FFFFFF", "on_primary": "#0B0B0C", "text": "#FFFFFF", "muted": "#D5D9DF"},
            "font": "",          # .ttf/.otf de tu marca (opcional)
        },
        "copy": {                # vacío = Claude lo escribe a partir de tu producto
            "title": "",
            "subtitle": "",
            "cta": "",
            "price": "",         # p. ej. "$1,299 MXN" (nunca se inventa)
            "language": "es",
        },
    }
    if variants:
        data["variants"] = variants
    return data
