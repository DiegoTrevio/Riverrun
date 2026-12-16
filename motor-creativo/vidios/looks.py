"""Estilo visual de una pieza: realista (como filmado o fotografiado) o no realista (animación 3D, caricatura,
ilustración, plastilina, anime).

El negocio lo elige en el pedido (`estilo_visual`) o lo dice con sus palabras en el brief («un video animado tipo
caricatura»). Una vez resuelto, el MISMO estilo manda en todo lo que se genera en esa corrida: cada toma del video, el
primer cuadro, las escenas, las fotos, la dirección de arte y la revisión de calidad. Así un video no mezcla tomas
realistas con tomas animadas.

Reglas que no cambian con el estilo:
- El producto se reconoce siempre (misma silueta, proporciones, colores y etiqueta), aunque esté dibujado.
- La IA nunca escribe textos, precios ni logos en la imagen.
- Las calidades «realista*» pegan la foto real del producto en el primer cuadro: solo existen con el estilo realista.

Los textos de cada estilo están en config/settings.yaml → looks.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

DEFAULT = "realista"
# Calidades que pegan la foto real del producto (pixeles exactos) en el primer cuadro: con un estilo dibujado quedaría
# una foto pegada en una caricatura.
REAL_ONLY_TIERS = ("realista", "realista_hd", "realista_kling")

# Lo que la gente escribe para pedir cada estilo (sin acentos, en minúsculas). Gana el primero que coincida.
# «animado» solo cuenta junto a video/estilo/tipo…: «ambiente animado» o «fiesta animada» no piden animación.
_PATTERNS: tuple[tuple[str, re.Pattern], ...] = (
    ("plastilina", re.compile(r"\b(plastilina|stop ?motion|claymation)\b")),
    ("anime", re.compile(r"\b(anime|estilo manga|tipo manga)\b")),
    ("caricatura", re.compile(r"\b(caricatura\w*|cartoon\w*|dibujos? animados?|monitos|(en|estilo|tipo|animacion) 2d)\b")),
    ("ilustracion", re.compile(r"\b(ilustracion\w*|ilustrad[oa]s?|acuarela|dibujad[oa]s? a mano|estilo dibujo|tipo dibujo"
                               r"|historieta|comic|vectorial)\b")),
    # Solo «3d» o «animación» sueltos no bastan («una animación del logo», «medidas 3d»): tiene que decir el estilo.
    ("animacion_3d", re.compile(r"\b((en|estilo|tipo|animacion|render|personajes?) 3d|3d animad[oa]s?|estilo pixar"
                                r"|(en|de|con|tipo|estilo|puro) animacion|animacion (digital|por computadora)"
                                r"|(video|comercial|anuncio|clip|estilo|tipo|version|personaje)s? animad[oa]s?)\b")),
)
# «que no sea realista», «nada realista», «sin realismo»: no dice cuál, así que va a animación 3D.
_NOT_REAL = re.compile(r"\b(no (sea |se vea |tan )?realista|nada realista|sin realismo|irreal)\b")
_REAL = re.compile(r"\b(realista|fotorrealista|hiperrealista|como (de )?pelicula|live action|que se vea real"
                   r"|que parezca real)\b")


def _plain(value: Any) -> str:
    value = unicodedata.normalize("NFKD", str(value or "")).encode("ascii", "ignore").decode("ascii")
    return " ".join(value.lower().split())


def infer(value: Any) -> str | None:
    """El estilo que pide un texto libre («quiero un video animado») o None si no dice nada de estilo."""
    t = _plain(value)
    if not t:
        return None
    if _NOT_REAL.search(t):                       # «que no sea realista, tipo caricatura» → caricatura
        for key, pattern in _PATTERNS:
            if pattern.search(t):
                return key
        return "animacion_3d"
    for key, pattern in _PATTERNS:
        if pattern.search(t):
            return key
    return DEFAULT if _REAL.search(t) else None


def catalog(settings: dict) -> dict[str, dict]:
    looks = settings.get("looks") or {}
    return looks if isinstance(looks, dict) and looks else {DEFAULT: {"nombre": "Realista", "real": True}}


def keys(settings: dict) -> list[str]:
    return list(catalog(settings))


def key_of(project) -> str:
    """El estilo resuelto de la corrida (project.data['look']); realista si no hay."""
    key = str(project.data.get("look") or DEFAULT)
    return key if key in catalog(project.settings) else DEFAULT


def of(project) -> dict:
    return catalog(project.settings).get(key_of(project)) or {}


def real_look(settings: dict, look: str) -> bool:
    return bool((catalog(settings).get(look) or {}).get("real", look == DEFAULT))


def is_real(project) -> bool:
    return real_look(project.settings, key_of(project))


def text(project, field: str, fallback: str = "") -> str:
    """Un texto del estilo (video, photo, scene, avoid…) con {noun} ya lleno; si el estilo no lo define, `fallback`
    (lo de siempre, que es el texto realista)."""
    from .prompts import _clean, fill

    value = of(project).get(field)
    return fill(_clean(value), project) if value else fallback


def adjective(project) -> str:
    """«Photorealistic» o «Stylized 3D animated»: para las frases cortas que abren un prompt."""
    return text(project, "adjective", "Photorealistic")


def qc_rule(project, media: str = "video") -> str:
    """Qué califica la revisión en lugar del realismo ('' con el estilo realista: la revisión de siempre)."""
    if is_real(project):
        return ""
    return text(project, "qc_image" if media == "image" else "qc_video",
                "one consistent visual style in every frame, no live-action or photo elements mixed in")


def label(project) -> str:
    return str(of(project).get("nombre") or key_of(project))


def check_tier(settings: dict, look: str, tier: str | None) -> None:
    """Las calidades realistas pegan tu foto real: con un estilo dibujado no tienen sentido (ValueError claro)."""
    if tier in REAL_ONLY_TIERS and not real_look(settings, look):
        name = (catalog(settings).get(look) or {}).get("nombre") or look
        raise ValueError(f"La calidad «{tier}» pega la foto real de tu producto en cada toma y no combina con el estilo "
                         f"«{name}». Usa borrador, económico, final, hd o cine.")


def apply(project, opts: Any = None) -> str:
    """Resuelve el estilo de la corrida y lo deja en project.data['look'], que leen todos los prompts y la revisión.

    Orden: el elegido en el pedido > lo que dice el brief del trabajo > el que ya trae el proyecto (una variante o un
    reintento conserva el estilo con que se hizo) > realista. El brief del producto no decide el estilo: describe el
    producto («empaque con monitos») y no cómo se quiere cada pieza."""
    looks = catalog(project.settings)
    chosen = getattr(opts, "estilo_visual", None) if opts is not None else None
    if chosen and chosen not in looks:
        raise ValueError(f"estilo_visual: usa {', '.join(looks)}")
    stored = project.data.get("look") if project.data.get("look") in looks else None
    from_job = infer(getattr(opts, "brief", None) if opts is not None else None)
    look = next((x for x in (chosen, from_job if from_job in looks else None, stored) if x), DEFAULT)
    project.data["look"] = look if look in looks else next(iter(looks))
    return project.data["look"]
