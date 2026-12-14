"""Videos fieles al producto real: ancla doble, movimiento seguro y revisión gratis de fidelidad.

- Ancla doble (`end_frame`): el último cuadro de la toma es el primero (tu producto real, pixeles exactos) con la
  cámara un poco más cerca o corrida. El modelo de video tiene que llegar a ese cuadro, así el producto no puede
  deformarse a medio camino. Se recorta del primer cuadro: no cuesta.
- Movimiento seguro (`safe_motion`): tomas de máximo N segundos y sin giros alrededor del producto cuando el modelo
  solo ve un ángulo (la IA inventaría el otro lado).
- Revisión de fidelidad (`fidelity_check`): compara la zona del producto al inicio, a la mitad y al final del video
  con el producto real de los cuadros ancla. Sin Claude y sin costo.
"""

from __future__ import annotations

import math
from pathlib import Path

Rect = tuple[float, float, float, float]      # x, y, w, h relativos al cuadro (0-1)
FULL: Rect = (0.0, 0.0, 1.0, 1.0)


# ============================================================================ niveles
def anchors_on(project) -> bool:
    """Ancla doble activa: nivel con anchors y modelo que acepta el último cuadro."""
    return bool(project.tier_cfg.get("anchors")) and bool(project.model.get("last_frame_field"))


def safe_motion_on(project) -> bool:
    return bool(project.tier_cfg.get("safe_motion"))


# ============================================================================ movimiento seguro
def _text(value) -> str:
    if isinstance(value, dict):
        return " ".join(str(v) for v in value.values())
    return str(value or "")


def _has_any(text: str, words: list) -> bool:
    low = f" {text.lower()} "
    return any(str(w).lower() in low for w in words)


def can_orbit(project, cfg: dict) -> bool:
    """Girar alrededor del producto solo si el modelo recibe tus fotos y hay fotos de otros ángulos."""
    sees_photos = project.model.get("input") != "image" and int(project.model.get("max_refs", 0) or 0) > 0
    return sees_photos and len(project.references) >= int(cfg.get("min_photos_to_orbit", 2))


def safe_shot(project, shot: dict) -> dict:
    """La toma con movimiento seguro: duración tope y, si gira el producto sin fotos de otros lados, un acercamiento.

    Devuelve una copia; `safe_note` dice qué se cambió (para el registro)."""
    cfg = project.settings.get("safe_motion") or {}
    out = dict(shot)
    notes = []
    max_s = cfg.get("max_seconds")
    if max_s and int(out.get("duration", 5)) > int(max_s):
        out["duration"] = int(max_s)
        notes.append(f"duración a {int(max_s)} s")
    bad_camera = _has_any(_text(shot.get("camera")), list(cfg.get("unsafe") or []))
    bad_action = _has_any(_text(shot.get("action")), list(cfg.get("unsafe_action") or []))
    if (bad_camera or bad_action) and not can_orbit(project, cfg):
        if cfg.get("fallback_camera"):
            out["camera"] = cfg["fallback_camera"]
        if cfg.get("fallback_action") and bad_action:
            out["action"] = cfg["fallback_action"]
        notes.append("giro cambiado por acercamiento (no hay fotos de los otros lados)")
    if notes:
        out["safe_note"] = ", ".join(notes)
    return out


# ============================================================================ ancla doble
def end_move(project, shot: dict) -> dict | None:
    """Cómo se mueve la cámara hasta el último cuadro: {zoom, shift} o None (la toma se aleja: sin último cuadro)."""
    cfg = project.settings.get("end_frame") or {}
    default_zoom = float(cfg.get("zoom", 1.12))
    if "end_frame" in shot:                       # por toma en el YAML: end_frame: none | {zoom, shift}
        val = shot["end_frame"]
        return None if val in (None, False, "none") else _move(val, default_zoom)
    camera = _text(shot.get("camera"))
    for rule in cfg.get("by_camera") or []:
        if _has_any(camera, list(rule.get("match") or [])):
            mv = rule.get("move")
            return None if mv in (None, False, "none") else _move(mv, default_zoom)
    return _move({}, default_zoom)


def _move(val, default_zoom: float) -> dict:
    val = val if isinstance(val, dict) else {}
    zoom = max(1.0, min(2.0, float(val.get("zoom", default_zoom))))
    sx, sy = (list(val.get("shift") or [0, 0]) + [0, 0])[:2]
    return {"zoom": zoom, "shift": [float(sx), float(sy)]}


def crop_window(rect: Rect, move: dict) -> Rect:
    """Ventana (relativa) que ve la cámara al final: más chica según el zoom, centrada en el producto, corrida por
    `shift` y siempre dentro del cuadro."""
    zoom = float(move.get("zoom", 1.0))
    w = h = 1.0 / zoom
    px, py, pw, ph = rect
    sx, sy = (list(move.get("shift") or [0, 0]) + [0, 0])[:2]
    cx = px + pw / 2 + float(sx)
    cy = py + ph / 2 + float(sy)
    x = min(max(cx - w / 2, 0.0), 1.0 - w)
    y = min(max(cy - h / 2, 0.0), 1.0 - h)
    return (x, y, w, h)


def lerp_window(a: Rect, b: Rect, t: float) -> Rect:
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t)


def in_window(rect: Rect, win: Rect) -> Rect:
    """El rectángulo del producto visto dentro de la ventana de la cámara (relativo a la ventana)."""
    x, y, w, h = rect
    wx, wy, ww, wh = win
    return ((x - wx) / ww, (y - wy) / wh, w / ww, h / wh)


def _crop(img, win: Rect):
    W, H = img.size
    return img.crop((round(win[0] * W), round(win[1] * H), round((win[0] + win[2]) * W), round((win[1] + win[3]) * H)))


def make_end_frame(first: Path, rect: Rect, move: dict, out: Path) -> tuple[Path, Rect]:
    """Recorta el primer cuadro con la ventana final y lo lleva al mismo tamaño. Devuelve (archivo, ventana)."""
    from PIL import Image

    img = Image.open(first).convert("RGB")
    win = crop_window(rect, move)
    out.parent.mkdir(parents=True, exist_ok=True)
    _crop(img, win).resize(img.size, Image.LANCZOS).save(out)
    return out, win


def product_rect(layers, size: tuple[int, int]) -> Rect | None:
    """Rectángulo relativo de la capa del producto (composite.compose)."""
    W, H = size
    for layer in layers:
        if getattr(layer, "kind", "") == "product":
            w, h = layer.image.size
            return (layer.x / W, layer.y / H, w / W, h / H)
    return None


# ============================================================================ revisión de fidelidad (gratis)
def _gray(img, rect: Rect, side: int = 48) -> list[float] | None:
    W, H = img.size
    x, y, w, h = rect
    x0, y0 = max(0, round(x * W)), max(0, round(y * H))
    x1, y1 = min(W, round((x + w) * W)), min(H, round((y + h) * H))
    if x1 - x0 < 8 or y1 - y0 < 8:
        return None
    return list(img.crop((x0, y0, x1, y1)).convert("L").resize((side, side)).tobytes())


def similarity(a: list[float], b: list[float]) -> float:
    """Correlación normalizada (0-1): 1 = misma imagen; tolera cambios de brillo y contraste."""
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    da = [v - ma for v in a]
    db = [v - mb for v in b]
    num = sum(x * y for x, y in zip(da, db))
    den = math.sqrt(sum(x * x for x in da) * sum(y * y for y in db))
    if den < 1e-6:                                 # zona lisa: se compara el brillo medio
        return 1.0 if abs(ma - mb) < 12 else 0.0
    return max(0.0, num / den)


def best_match(expected, frame, where: Rect, slack: float) -> float:
    """Parecido del producto esperado con el del cuadro, buscando el producto un poco corrido (la cámara del modelo
    no sigue exacto el camino recto entre los dos cuadros ancla). `slack` = fracción del tamaño del producto."""
    a = _gray(expected, where)
    if a is None:
        return -1.0
    x, y, w, h = where
    steps = (-1.0, -0.5, 0.0, 0.5, 1.0) if slack > 0 else (0.0,)
    best = -1.0
    for dy in steps:
        for dx in steps:
            b = _gray(frame, (x + dx * slack * w, y + dy * slack * h, w, h))
            if b is not None:
                best = max(best, similarity(a, b))
    return best


def check_take(project, take: dict, video: Path, work: Path) -> dict | None:
    """Compara el producto del video con el producto real de los cuadros ancla. None si no aplica.

    Resultado con la misma forma que el QC de Claude: {passed, score, problems, fix_hint, source: "fidelidad"}."""
    from PIL import Image

    from .media import frames_at
    from .prompts import fill

    cfg = project.settings.get("fidelity_check") or {}
    if not cfg.get("enabled") or not take.get("keyframe_file") or not take.get("keyframe_rect"):
        return None
    first_kf = project.dir / take["keyframe_file"]
    if not first_kf.exists():
        return None
    rect = tuple(float(v) for v in take["keyframe_rect"])
    end_win = tuple(float(v) for v in take["end_keyframe_window"]) if take.get("end_keyframe_window") else FULL
    try:
        frames = frames_at(video, work, [0.02, 0.5, 0.97], tag="fid")
    except Exception:                               # la revisión nunca detiene la corrida
        return None
    if len(frames) < 3:
        return None
    kf = Image.open(first_kf).convert("RGB")
    checks = [("inicio", 0.0, float(cfg.get("min_start", 0.75))),
              ("mitad", 0.5, float(cfg.get("min_middle", 0.5))),
              ("final", 1.0, float(cfg.get("min_end", 0.65)))]
    if not take.get("end_keyframe_window"):
        checks = checks[:1]     # toma sin último cuadro (la cámara se aleja): el tamaño del producto no se puede prever
        frames = frames[:1]
    scores: dict[str, float] = {}
    problems = []
    slack = float(cfg.get("slack", 0.15))
    for (label, t, minimum), frame in zip(checks, frames):
        win = lerp_window(FULL, end_win, t)
        score = best_match(_crop(kf, win), Image.open(frame).convert("RGB"), in_window(rect, win),
                           slack if t > 0 else 0.0)
        if score < 0:
            continue
        score = round(score, 3)
        scores[label] = score
        if score < minimum:
            problems.append(f"el producto cambió al {label} del video (parecido {score:.2f}, mínimo {minimum:.2f})")
    if not scores:
        return None
    worst = min(scores.values())
    return {"passed": not problems, "score": round(worst * 10, 1), "problems": problems,
            "fix_hint": fill(str(cfg.get("fix_hint") or ""), project).strip() if problems else "",
            "source": "fidelidad", "similarity": scores}
