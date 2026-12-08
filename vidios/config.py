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


def list_named(kind: str, project_dir: Path | None = None) -> list[str]:
    names = {p.stem for p in (CONFIG_DIR / kind).glob("*.yaml")}
    if project_dir:
        names |= {p.stem for p in (project_dir / kind).glob("*.yaml")}
    return sorted(names)


def load_named(kind: str, name: str, project_dir: Path | None = None) -> dict:
    """Find config/<kind>/<name>.yaml, letting a project ship its own version in <project>/<kind>/."""
    candidates = []
    if project_dir:
        candidates.append(project_dir / kind / f"{name}.yaml")
    candidates.append(CONFIG_DIR / kind / f"{name}.yaml")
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
    vehicle: dict          # vehicle profile merged with the project's vehicle section
    style: dict
    shotlist: dict
    model_key: str
    model: dict
    references: list[Path] = field(default_factory=list)
    tier: str = "final"

    @property
    def name(self) -> str:
        return self.data.get("name") or self.dir.name

    @property
    def vehicle_type(self) -> str:
        return self.data["vehicle"]["type"]

    @property
    def output_dir(self) -> Path:
        return self.dir / "output"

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


def load_project(name_or_path: str, tier: str | None = None) -> Project:
    pdir = resolve_project_dir(name_or_path)
    pfile = pdir / "project.yaml"
    if not pfile.exists():
        raise ConfigError(f"Falta {pfile}")
    data = load_yaml(pfile)

    settings = deep_merge(load_yaml(CONFIG_DIR / "settings.yaml"), data.get("settings") or {})

    vsec = data.get("vehicle") or {}
    vtype = vsec.get("type")
    if not vtype:
        raise ConfigError("project.yaml: falta vehicle.type (moto, carro, racer o uno tuyo)")
    vehicle = deep_merge(load_named("vehicles", vtype, pdir), vsec)

    style = load_named("styles", data.get("style") or "noche-azul", pdir)
    shotlist = load_named("shotlists", data.get("shotlist") or "comercial-5-tomas", pdir)

    model_key = data.get("model") or settings.get("default_model")
    models = settings.get("models") or {}
    if model_key not in models:
        raise ConfigError(f"Modelo '{model_key}' no está en settings.models. Opciones: {', '.join(models)}")

    refs = find_references(pdir, vsec.get("references") or ["refs/*"])

    tier = tier or data.get("tier") or settings.get("default_tier") or "final"
    tiers = settings.get("tiers") or {}
    if tiers and tier not in tiers:
        raise ConfigError(f"Calidad '{tier}' no existe. Opciones: {', '.join(tiers)}")

    return Project(
        tier=tier,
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
            "No hay fotos de referencia. Pon 3–6 fotos del vehículo en refs/ (frente 3/4, lateral, trasera, rueda)."
        )
    elif len(project.references) > m.get("max_refs", 99):
        problems.append(f"{len(project.references)} fotos > máximo {m['max_refs']} para {project.model_key}")
    fmt = project.fmt
    if m.get("aspect_ratios") and fmt["aspect_ratio"] not in m["aspect_ratios"]:
        problems.append(f"aspect_ratio {fmt['aspect_ratio']} no soportado por {project.model_key}: {m['aspect_ratios']}")
    if m.get("resolutions") and fmt["resolution"] not in m["resolutions"]:
        problems.append(f"resolución {fmt['resolution']} no soportada por {project.model_key}: {m['resolutions']}")
    for shot in project.shots():
        d = int(shot.get("duration", 5))
        if not m.get("min_duration", 0) <= d <= m.get("max_duration", 999):
            problems.append(
                f"Toma {shot['id']}: {d}s fuera de rango {m.get('min_duration')}–{m.get('max_duration')}s"
            )
    return problems


def project_template(name: str, vtype: str, style: str, shotlist: str, model: str) -> dict[str, Any]:
    return {
        "name": name,
        "vehicle": {
            "type": vtype,
            "description": "",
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
    }
