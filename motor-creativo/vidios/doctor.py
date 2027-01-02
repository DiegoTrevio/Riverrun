"""Pre-flight check before spending: keys, tools, models and every request Vidios would send.

    python -m vidios revisar                     # free: nothing is generated
    python -m vidios revisar <proyecto>          # also checks that project's photos and every request
    python -m vidios revisar --probar            # + ONE real image with the cheapest scene model (~$0.003)
    python -m vidios revisar <p> --probar --video  # + ONE real 4 s 480p video take from your photo (~$0.30)
"""

from __future__ import annotations

import os
import shutil
import tempfile
import uuid
from pathlib import Path
from typing import Callable

from . import config as cfg
from . import prompts

OK, WARN, BAD = "✓", "⚠", "✗"


class Report:
    def __init__(self, log: Callable[[str], None] = print) -> None:
        self.log = log
        self.items: list[tuple[str, str]] = []

    def add(self, level: str, text: str) -> None:
        self.items.append((level, text))
        self.log(f"  {level} {text}")

    @property
    def blocking(self) -> list[str]:
        return [t for lv, t in self.items if lv == BAD]


def _module(name: str) -> bool:
    import importlib.util

    return importlib.util.find_spec(name) is not None


def check_keys(r: Report) -> bool:
    from .higgsfield import HiggsfieldError, credentials_from_env

    try:
        credentials_from_env()
        r.add(OK, "Llaves de Higgsfield en .env")
        hf = True
    except HiggsfieldError:
        r.add(BAD, "Faltan HF_API_KEY_ID y HF_API_KEY_SECRET en .env (créalas en https://console.higgsfield.ai)")
        hf = False
    if os.getenv("ANTHROPIC_API_KEY"):
        r.add(OK, "Llave de Claude (detección, descripción, control de calidad y textos)")
    else:
        r.add(WARN, "Sin ANTHROPIC_API_KEY: funciona, pero sin control de calidad ni textos/descripción automáticos")
    return hf


def check_auth(r: Report, client) -> bool:
    """Free credential check: a request id that doesn't exist answers 404 with valid keys and 401 without."""
    from .higgsfield import HiggsfieldError

    try:
        client.status(f"vidios-check-{uuid.uuid4()}")
        r.add(OK, "Conexión con Higgsfield")
        return True
    except HiggsfieldError as exc:
        code = getattr(exc, "status_code", None)
        if code == 404:
            r.add(OK, "Higgsfield acepta tus llaves")
            return True
        if code == 401:
            r.add(BAD, "Higgsfield rechazó tus llaves: revisa HF_API_KEY_ID y HF_API_KEY_SECRET (sin espacios ni comillas)")
            return False
        r.add(WARN, f"No pude confirmar las llaves: {exc}")
        return True


def check_tools(r: Report) -> None:
    for exe in ("ffmpeg", "ffprobe"):
        if shutil.which(exe):
            r.add(OK, f"{exe} instalado")
        else:
            r.add(WARN, f"Falta {exe}: los videos se generan, pero no se pueden montar ni revisar con QC "
                        "(brew install ffmpeg · winget install ffmpeg)")
    r.add(OK if _module("pillow_heif") else WARN,
          "Fotos HEIC del iPhone" if _module("pillow_heif") else "Sin pillow-heif: convierte las fotos HEIC a JPG")
    if _module("rembg") and _module("onnxruntime"):
        r.add(OK, "Recorte fiel con rembg (el modelo se descarga la primera vez, ~170 MB)")
    else:
        r.add(WARN, 'Sin rembg: el recorte fiel solo funciona con fotos de fondo liso (pip install -e ".[fiel]")')
    r.add(OK if _module("pytoshop") else WARN,
          "Exportar PSD con capas" if _module("pytoshop") else 'Sin pytoshop: no habrá PSD (pip install -e ".[fiel]")')
    if _module("fastapi") and _module("uvicorn") and _module("multipart"):
        r.add(OK, "App web lista (python -m vidios app)")
    else:
        r.add(WARN, 'App web sin instalar: pip install -e ".[app]"')
    try:
        from .design import _font_path

        _font_path({}, True)
        _font_path({}, False)
        r.add(OK, "Tipografías para los diseños")
    except Exception as exc:
        r.add(BAD, f"Diseños: {exc}")


def check_models(r: Report, settings: dict) -> None:
    models = settings.get("image_models") or {}
    for role, key in (("fotos con tu producto", settings.get("default_image_model")),
                      ("escenas del modo fiel", settings.get("default_scene_model"))):
        m = models.get(key)
        if not m:
            r.add(BAD, f"El modelo de {role} '{key}' no está en settings.image_models")
            continue
        price = "" if m.get("price_verified") else " · precio estimado (confírmalo tras la primera corrida)"
        status = "ruta según la documentación" if m.get("verified") else "ruta SIN verificar"
        r.add(OK if m.get("verified") else WARN, f"{role}: {key} → {m.get('path')} ({status}){price}")
    vkey = settings.get("default_model")
    vm = (settings.get("models") or {}).get(vkey)
    if vm:
        r.add(OK, f"video: {vkey} → {vm.get('path')}")
    else:
        r.add(BAD, f"El modelo de video '{vkey}' no está en settings.models")
    r.add(WARN, "La sintaxis @Image1 de Seedance no está documentada: la prueba de video lo confirma "
                "(si el producto no sale fiel, cambia reference_syntax en settings)")


def check_project(r: Report, name: str) -> None:
    """Build every request this project would send and validate it against the documented schemas (free)."""
    from .images import all_design_names, image_jobs, job_mode, uses_scene_model
    from .media import MediaError, prepare_reference

    try:
        p = cfg.load_project(name)
    except cfg.ConfigError as exc:
        r.add(BAD, f"Proyecto {name}: {exc}")
        return
    if not p.references:
        r.add(BAD, f"{name}: no hay fotos en refs/")
        return
    for ref in p.references:
        try:
            _, warns = prepare_reference(ref, p.dir / "output" / "refs_ready")
            for w in warns:
                r.add(WARN, w)
        except MediaError as exc:
            r.add(BAD, f"{ref.name}: {exc}")
    r.add(OK, f"{name}: {len(p.references)} foto(s) listas para subir")
    if (p.settings.get("fidelity") or {}).get("default_mode", "composite") == "composite":
        try:
            from .cutout import product_cutout

            cut = product_cutout(p)
            r.add(OK, f"Recorte del producto listo: revisa output/cutouts/{cut.name} antes de generar")
        except Exception as exc:
            r.add(BAD, f"Modo fiel: {exc}")
    fake_refs = [f"https://example.com/ref{i}.jpg" for i in range(len(p.references))]
    bad = 0
    for variant in cfg.variant_names(p.data) or [None]:
        pv = cfg.load_project(name, None, variant)
        for job in image_jobs(pv, None, all_design_names(pv), True):
            fiel = uses_scene_model(job_mode(pv, job))
            key, mcfg = prompts.scene_model(pv) if fiel else prompts.image_model(pv)
            try:
                prompt = (prompts.build_scene_prompt(pv, job, job.get("layout", ""), "", mcfg) if fiel else
                          prompts.build_image_prompt(pv, job, "the product", len(fake_refs), job.get("layout", ""), "", mcfg))
                payload = prompts.build_image_payload(pv, mcfg, prompt, [] if fiel else fake_refs,
                                                      job.get("aspect_ratio") or pv.fmt.get("aspect_ratio", "4:5"))
                prompts.validate_payload(key, mcfg, payload)
            except cfg.ConfigError as exc:
                bad += 1
                r.add(BAD, f"{job['id']}: {exc}")
        for tier in (pv.settings.get("tiers") or {"final": {}}):
            pt = cfg.load_project(name, tier, variant)
            kf = "https://example.com/first-frame.png" if prompts.first_frame_needed(pt) else None
            for shot in pt.shots():
                try:
                    prompt = prompts.build_prompt(pt, shot, "the product", len(fake_refs), has_keyframe=bool(kf))
                    prompts.validate_payload(pt.model_key, pt.model,
                                             prompts.build_payload(pt, shot, prompt, fake_refs, kf))
                except cfg.ConfigError as exc:
                    bad += 1
                    r.add(BAD, f"{shot['id']} ({tier}): {exc}")
    if not bad:
        r.add(OK, f"{name}: todos los pedidos de imágenes, diseños y videos pasan el esquema de Higgsfield")


def probe_image(r: Report, client, settings: dict, log: Callable[[str], None]) -> bool:
    """ONE real image with the cheapest scene model: proves submit → poll → download end to end."""
    from .higgsfield import extract_output_urls

    models = settings.get("image_models") or {}
    scene = [k for k, m in models.items() if "escena" in (m.get("uses") or [])]
    key = min(scene, key=lambda k: float(models[k].get("price_per_image_usd", 1)))
    mcfg = models[key]
    holder = type("P", (), {"settings": settings, "data": {}})()
    payload = prompts.build_image_payload(holder, mcfg, "Photorealistic empty dark studio with a glossy black floor, "
                                          "soft overhead light, no objects, no text.", [], "1:1")
    prompts.validate_payload(key, mcfg, payload)
    log(f"  … generando 1 imagen de prueba con {key} (~${float(mcfg.get('price_per_image_usd', 0)):.4f})")
    try:
        sub = client.submit(mcfg["path"], payload)
        data = client.wait(sub.request_id, timeout=600, poll_every=4)
        urls = extract_output_urls(data)
        if not urls:
            r.add(BAD, f"La imagen terminó sin URL. Respuesta: {str(data)[:300]}")
            return False
        dest = Path(tempfile.gettempdir()) / f"vidios-prueba-{sub.request_id}.png"
        client.download(urls[0], dest)
        r.add(OK, f"Imagen real generada y descargada con {key}: {dest}")
        return True
    except Exception as exc:
        r.add(BAD, f"Prueba de imagen con {key}: {exc}")
        return False


def probe_video(r: Report, client, project_name: str | None, log: Callable[[str], None]) -> bool:
    """ONE real short 480p take from the project's first photo: proves uploads, references and video download."""
    from .higgsfield import extract_output_urls
    from .media import prepare_reference

    if not project_name:
        r.add(WARN, "La prueba de video necesita un proyecto: python -m vidios revisar <proyecto> --probar --video")
        return False
    p = cfg.load_project(project_name, "borrador")
    ref, _ = prepare_reference(p.references[0], p.dir / "output" / "refs_ready")
    shot = dict(p.shots()[0], duration=max(4, int(p.model.get("min_duration", 4))))
    cost = prompts.shot_cost(p, shot)
    log(f"  … subiendo {ref.name} y generando 1 toma de {shot['duration']} s en {p.fmt.get('resolution')} (~${cost:.2f})")
    try:
        url = client.upload_file(ref)
        prompt = prompts.build_prompt(p, shot, p.vehicle.get("description") or "", 1)
        payload = prompts.build_payload(p, shot, prompt, [url], [])
        prompts.validate_payload(p.model_key, p.model, payload)
        sub = client.submit(p.model["path"], payload)
        data = client.wait(sub.request_id, timeout=1800, poll_every=6)
        urls = extract_output_urls(data)
        if not urls:
            r.add(BAD, f"El video terminó sin URL. Respuesta: {str(data)[:300]}")
            return False
        dest = Path(tempfile.gettempdir()) / f"vidios-prueba-{sub.request_id}.mp4"
        client.download(urls[0], dest)
        r.add(OK, f"Video real generado y descargado: {dest} · revisa que el producto se vea igual a tu foto")
        return True
    except Exception as exc:
        r.add(BAD, f"Prueba de video: {exc}")
        return False


def run(project: str | None = None, probe: bool = False, video: bool = False, log: Callable[[str], None] = print,
        client=None) -> Report:
    r = Report(log)
    settings = cfg.load_yaml(cfg.CONFIG_DIR / "settings.yaml")
    log("Llaves")
    has_keys = check_keys(r)
    log("Herramientas")
    check_tools(r)
    log("Modelos de Higgsfield")
    check_models(r, settings)
    if project:
        log(f"Proyecto {project}")
        check_project(r, project)
    if has_keys:
        from .higgsfield import HiggsfieldClient

        own = client is None
        client = client or HiggsfieldClient()
        try:
            log("Conexión")
            if check_auth(r, client) and probe and not r.blocking:
                log("Prueba real")
                if probe_image(r, client, settings, log) and video:
                    probe_video(r, client, project, log)
        finally:
            if own:
                client.close()
    elif probe:
        r.add(BAD, "No se puede hacer la prueba real sin las llaves de Higgsfield")
    log("")
    if r.blocking:
        log(f"✗ Hay {len(r.blocking)} problema(s) que corregir antes de generar.")
    else:
        warns = sum(1 for lv, _ in r.items if lv == WARN)
        log("✓ Todo listo para generar" + (f" ({warns} aviso(s), ninguno bloquea)" if warns else "") +
            ("" if probe else ". Siguiente paso: python -m vidios revisar --probar (una imagen real, ~$0.003)"))
    return r
