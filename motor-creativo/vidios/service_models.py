"""Request bodies and per-kind job options of the motor service (pydantic, strict: unknown fields are rejected)."""

from __future__ import annotations

import re
import uuid
from typing import Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

IMAGE_STUDIO_KINDS = ("ideas", "variaciones", "clonar", "traducir", "editar")   # estudio de imagen (studio.py)
VIDEO_STUDIO_KINDS = ("video_ideas", "video_guion", "video_presentador", "video_clonar", "video_variaciones",
                      "video_traducir", "video_corregir", "video_alargar", "video_cambiar_producto", "video_mover",
                      "video_estilo")      # estudio de video: opciones en video_studio_models.py
MARKETING_KINDS = ("fotos_estudio", "marketplace", "anuncios_graficos")   # Marketing Studio (marketing_studio.py)
KINDS = ("marca", "recorte", "imagenes", "disenos", "anuncios", "video_anuncio", "conceptos", "comercial",
         *MARKETING_KINDS, "personaje",
         *IMAGE_STUDIO_KINDS,
         *VIDEO_STUDIO_KINDS)
Kind = Literal["marca", "recorte", "imagenes", "disenos", "anuncios", "video_anuncio", "conceptos", "comercial",
               "fotos_estudio", "marketplace", "anuncios_graficos", "personaje",
               "ideas", "variaciones", "clonar", "traducir", "editar",
               "video_ideas", "video_guion", "video_presentador", "video_clonar", "video_variaciones",
               "video_traducir", "video_corregir", "video_alargar", "video_cambiar_producto", "video_mover",
               "video_estilo"]
HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,59}$")          # template / shot / image ids of the engine
MODEL_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{0,59}$")      # keys of settings.yaml → models (e.g. seedance-2.5-ref)
IDEM_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")

Short = Field(default="", max_length=200)
BRIEF_MAX = 1500          # what the client asks for, in their words (brief.py turns it into art direction)


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


def canonical_uuid(value: str, field: str = "id") -> str:
    """Canonical lowercase UUID or ValueError naming the field (paths are built from it: never trust the client)."""
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, AttributeError, TypeError) as exc:
        raise ValueError(f"{field} debe ser un UUID") from exc


def _ids(values: Optional[list[str]], what: str) -> Optional[list[str]]:
    if values is None:
        return None
    for v in values:
        if not ID_RE.fullmatch(v):
            raise ValueError(f"{what} no válido: {v[:40]!r}")
    return values


# ----------------------------------------------------------------------------- brand
class Colors(Strict):
    primary: str = ""
    on_primary: str = ""
    accent: str = ""
    on_accent: str = ""
    text: str = ""
    muted: str = ""

    @field_validator("*")
    @classmethod
    def _hex(cls, v: str) -> str:
        if v and not HEX_RE.fullmatch(v):
            raise ValueError("los colores van en formato #RRGGBB")
        return v.upper() if v else v


class Voice(Strict):
    tone: list[str] = Field(default_factory=list, max_length=12)
    words_use: list[str] = Field(default_factory=list, max_length=30)
    words_avoid: list[str] = Field(default_factory=list, max_length=30)
    formality: str = Field(default="", max_length=40)
    examples: list[str] = Field(default_factory=list, max_length=10)


class Audience(Strict):
    who: str = Field(default="", max_length=500)
    pains: list[str] = Field(default_factory=list, max_length=12)
    motives: list[str] = Field(default_factory=list, max_length=12)
    objections: list[str] = Field(default_factory=list, max_length=12)


class Offer(Strict):
    value_props: list[str] = Field(default_factory=list, max_length=12)
    guarantees: list[str] = Field(default_factory=list, max_length=12)
    shipping: str = Field(default="", max_length=300)


class Contact(Strict):
    whatsapp: str = Field(default="", max_length=40)
    phone: str = Field(default="", max_length=40)
    email: str = Field(default="", max_length=200)
    address: str = Field(default="", max_length=300)
    hours: str = Field(default="", max_length=200)
    website: str = Field(default="", max_length=300)
    socials: dict[str, str] = Field(default_factory=dict, max_length=12)


class BrandBody(Strict):
    name: str = Short
    description: str = Field(default="", max_length=2000)
    website: str = Field(default="", max_length=300)
    logo: Optional[str] = Field(default=None, max_length=120)
    colors: Colors = Field(default_factory=Colors)
    fonts: Union[list[str], dict[str, str]] = Field(default_factory=list)
    voice: Voice = Field(default_factory=Voice)
    audience: Audience = Field(default_factory=Audience)
    offer: Offer = Field(default_factory=Offer)
    contact: Contact = Field(default_factory=Contact)
    guidelines: str = Field(default="", max_length=1000)      # what every piece must always or never have

    @field_validator("fonts")
    @classmethod
    def _fonts(cls, v):
        names = list(v.values()) if isinstance(v, dict) else list(v)
        if len(names) > 8 or any(len(str(n)) > 80 for n in names):
            raise ValueError("máximo 8 fuentes de hasta 80 caracteres")
        return v


# ----------------------------------------------------------------------------- product
class ProductCopy(Strict):
    title: str = Short
    subtitle: str = Short
    cta: str = Field(default="", max_length=80)


class Spec(Strict):
    label: str = Field(default="", max_length=40)
    value: str = Field(max_length=60)


class ProductBody(Strict):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, populate_by_name=True)

    title: str = Short
    description: str = Field(default="", max_length=5000)
    price: str = Field(default="", max_length=60)
    price_before: str = Field(default="", max_length=60)
    subject_type: str = Field(default="", max_length=40)
    copy_: ProductCopy = Field(default_factory=ProductCopy, alias="copy")
    specs: list[Union[Spec, str]] = Field(default_factory=list, max_length=8)
    variants: int = Field(default=1, ge=1, le=10)
    brief: str = Field(default="", max_length=BRIEF_MAX)


class CutoutDecision(Strict):
    aprobar: bool = True
    foto: Optional[str] = Field(default=None, max_length=120)


# ----------------------------------------------------------------------------- jobs
class MarcaOpts(Strict):
    url: str = Field(min_length=4, max_length=500)


class RecorteOpts(Strict):
    forzar: bool = False


CONTROL_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,59}$")


class CineOpts(Strict):
    """Direction controls of Cinema Studio 4.0 (the values allowed are in settings.yaml → models.cinema-studio-4)."""
    camara: Optional[str] = Field(default=None, max_length=60)
    lente: Optional[str] = Field(default=None, max_length=60)
    camara_tipo: Optional[str] = Field(default=None, max_length=60)
    apertura: Optional[str] = Field(default=None, max_length=60)
    luz: Optional[str] = Field(default=None, max_length=60)
    ritmo: Optional[str] = Field(default=None, max_length=60)
    epoca: Optional[str] = Field(default=None, max_length=60)
    genero: Optional[str] = Field(default=None, max_length=60)
    paleta: Optional[str] = Field(default=None, max_length=60)

    @field_validator("*")
    @classmethod
    def _slug(cls, v):
        if v is not None and not CONTROL_RE.fullmatch(v):
            raise ValueError("control de cine no válido")
        return v


class WithBrief(Strict):
    """A job may bring its own brief: it replaces the product's brief for that run only (empty = the product's).

    `estilo_visual` (settings.yaml → looks: realista, animacion_3d, caricatura…): one style for every shot, scene and
    photo of the run. Empty = what the brief says («video animado») or realista (vidios/looks.py)."""
    brief: Optional[str] = Field(default=None, max_length=BRIEF_MAX)
    estilo_visual: Optional[str] = Field(default=None, max_length=40)

    @field_validator("estilo_visual")
    @classmethod
    def _check_look(cls, v):
        if v and not STYLE_RE.fullmatch(v):
            raise ValueError("estilo_visual no válido")
        return v or None


class WithModels(WithBrief):
    """Higgsfield image models for this run (keys of settings.yaml → image_models; empty = the default ones).
    `modelo_foto` makes the photos that redraw the product, `modelo_escena` the empty scenes of the faithful mode."""
    modelo_foto: Optional[str] = Field(default=None, max_length=60)
    modelo_escena: Optional[str] = Field(default=None, max_length=60)

    @field_validator("modelo_foto", "modelo_escena")
    @classmethod
    def _check_model(cls, v):
        return _ids([v], "modelo")[0] if v else None


class ImagenesOpts(WithModels):
    solo: Optional[list[str]] = Field(default=None, max_length=20)

    @field_validator("solo")
    @classmethod
    def _check_solo(cls, v):
        return _ids(v, "imagen")


class Benefit(Strict):
    titulo: str = Field(default="", max_length=60)
    texto: str = Field(default="", max_length=120)


class DesignTexts(Strict):
    """What a person wrote for one design, printed word for word (design_texts.py). Prices are the product's."""
    titulo: str = Field(default="", max_length=90)
    subtitulo: str = Field(default="", max_length=200)
    boton: str = Field(default="", max_length=40)
    etiqueta: str = Field(default="", max_length=30)
    descuento: str = Field(default="", max_length=12)
    vigencia: str = Field(default="", max_length=40)
    modelo: str = Field(default="", max_length=40)
    pie: str = Field(default="", max_length=90)
    legal: str = Field(default="", max_length=180)
    credito_etiqueta: str = Field(default="", max_length=20)
    credito_valor: str = Field(default="", max_length=12)
    credito_plazo: str = Field(default="", max_length=20)
    datos: list[Spec] = Field(default_factory=list, max_length=8)
    beneficios: list[Benefit] = Field(default_factory=list, max_length=2)


class DisenosOpts(WithBrief):
    plantillas: Optional[list[str]] = Field(default=None, max_length=30)
    sin_generar: bool = False
    textos: Optional[DesignTexts] = None         # empty = the product's own texts
    con_precio: bool = True                      # False = without the product's price (only with `textos`)

    @model_validator(mode="after")
    def _check_price(self):
        if not self.con_precio and self.textos is None:
            raise ValueError("con_precio: solo se puede quitar el precio en un diseño con tus propios textos")
        return self

    @field_validator("plantillas")
    @classmethod
    def _check_plantillas(cls, v):
        return _ids(v, "plantilla")


class PreviewBody(Strict):
    """Free preview of a design before asking for it."""
    plantilla: str
    textos: DesignTexts
    con_precio: bool = True

    @field_validator("plantilla")
    @classmethod
    def _check_plantilla(cls, v):
        return _ids([v], "plantilla")[0]


PROMO_MAX = 60
HOOK_MAX = 60


class AnunciosOpts(WithBrief):
    plataformas: Optional[list[str]] = Field(default=None, max_length=5)
    objetivo: Optional[str] = Field(default=None, max_length=30)
    variantes: Optional[int] = Field(default=None, ge=1, le=20)
    sin_generar: bool = False
    promocion: Optional[str] = Field(default=None, max_length=PROMO_MAX)    # the business's offer, shown word for word
    textos_nuevos: bool = False      # write other texts than the ones already made (same backgrounds, no cost)

    @field_validator("plataformas")
    @classmethod
    def _check_plataformas(cls, v):
        return _ids(v, "plataforma")


class ConceptosOpts(WithBrief):
    """Ad concepts drawn by Higgsfield Ads Studio (ads_studio.py)."""
    cantidad: int = Field(default=4, ge=1, le=8)
    formato: Literal["1:1", "4:5", "9:16", "16:9"] = "1:1"
    con_texto: bool = False          # True: only the product's own title and button, never prices
    idioma: Literal["es", "en", "pt", "fr"] = "es"


MarketingFormat = Literal["auto", "1:1", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "21:9"]
STYLE_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,39}$")


class MarketingOpts(WithBrief):
    """Product shots / Marketplace design with Marketing Studio (the styles are in settings.yaml → marketing_studio)."""
    cantidad: int = Field(default=2, ge=1, le=4)
    formato: MarketingFormat = "1:1"
    estilo: Optional[str] = Field(default=None, max_length=40)
    resolucion: Optional[Literal["1k", "2k", "4k"]] = None

    @field_validator("estilo")
    @classmethod
    def _check_style(cls, v):
        if v and not STYLE_RE.fullmatch(v):
            raise ValueError("estilo no válido")
        return v or None


class AnunciosGraficosOpts(MarketingOpts):
    con_texto: bool = True           # only the product's own title, subtitle and button, never prices


class PersonajeOpts(Strict):
    """Brand character with AI Influencer (ai_influencer.py); types and voices in settings.yaml → ai_influencer."""
    nombre: str = Field(min_length=1, max_length=40)
    descripcion: str = Field(min_length=3, max_length=600)
    tipo: str = Field(default="persona", max_length=20)
    voz: str = Field(default="femenina", max_length=20)
    con_producto: bool = False


class VideoAnuncioOpts(Strict):
    objetivo: Optional[str] = Field(default=None, max_length=30)
    duracion: Optional[float] = None
    gancho: Optional[str] = Field(default=None, max_length=HOOK_MAX)   # words on screen in the first seconds, as written


class ComercialOpts(WithBrief):
    calidad: str = Field(default="borrador", max_length=20)
    cine: Optional[CineOpts] = None      # solo con calidad cine: cámara, lente, luz, paleta… de Cinema Studio 4.0
    tomas: Optional[list[str]] = Field(default=None, max_length=20)
    vista_previa: bool = False           # solo los cuadros de inicio y fin de cada toma, para aprobarlos antes del video

    @field_validator("tomas")
    @classmethod
    def _check_tomas(cls, v):
        return _ids(v, "toma")


# ----------------------------------------------------------------------------- image studio (studio.py)
StudioFormat = Literal["1:1", "4:5", "9:16", "16:9"]
REF_NAME_RE = re.compile(r"^[0-9a-f]{8}\.(jpg|png|webp)$")


class IdeasOpts(WithBrief):
    cantidad: int = Field(default=6, ge=1, le=8)
    tema: Optional[str] = Field(default=None, max_length=300)


class VariacionesOpts(WithModels):
    cantidad: int = Field(default=4, ge=1, le=4)
    formato: StudioFormat = "4:5"
    nuevas: bool = False


class ClonarOpts(VariacionesOpts):
    referencia: str = Field(max_length=20)

    @field_validator("referencia")
    @classmethod
    def _check_ref(cls, v: str) -> str:
        if not REF_NAME_RE.fullmatch(v):
            raise ValueError("referencia no válida: usa el nombre que devolvió la subida")
        return v


class TraducirOpts(Strict):
    idioma: str = Field(min_length=2, max_length=10)
    plantillas: Optional[list[str]] = Field(default=None, max_length=30)

    @field_validator("plantillas")
    @classmethod
    def _check_plantillas(cls, v):
        return _ids(v, "plantilla")


class EditarOpts(Strict):
    pieza: str = Field(min_length=1, max_length=80)
    instruccion: str = Field(min_length=3, max_length=300)

    @field_validator("pieza")
    @classmethod
    def _check_pieza(cls, v: str) -> str:
        return _ids([v], "pieza")[0]


OPTIONS = {"marca": MarcaOpts, "recorte": RecorteOpts, "imagenes": ImagenesOpts, "disenos": DisenosOpts,
           "anuncios": AnunciosOpts, "video_anuncio": VideoAnuncioOpts, "conceptos": ConceptosOpts,
           "comercial": ComercialOpts, "fotos_estudio": MarketingOpts, "marketplace": MarketingOpts,
           "anuncios_graficos": AnunciosGraficosOpts, "personaje": PersonajeOpts,
           "ideas": IdeasOpts, "variaciones": VariacionesOpts, "clonar": ClonarOpts, "traducir": TraducirOpts,
           "editar": EditarOpts}


class EstimateBody(Strict):
    account_id: str
    product_id: Optional[str] = None
    kind: Kind
    options: dict = Field(default_factory=dict)

    @field_validator("account_id")
    @classmethod
    def _acc(cls, v: str) -> str:
        return canonical_uuid(v, "account_id")

    @field_validator("product_id")
    @classmethod
    def _prod(cls, v: Optional[str]) -> Optional[str]:
        return canonical_uuid(v, "product_id") if v else None


class JobBody(EstimateBody):
    budget_usd: float = Field(default=0.0, ge=0)
    idempotency_key: Optional[str] = Field(default=None, max_length=128)

    @field_validator("idempotency_key")
    @classmethod
    def _idem(cls, v: Optional[str]) -> Optional[str]:
        if v and not IDEM_RE.fullmatch(v):
            raise ValueError("idempotency_key solo admite letras, números y . _ : -")
        return v or None


def parse_options(kind: str, options: dict):
    if kind in VIDEO_STUDIO_KINDS:
        from .video_studio_models import VIDEO_OPTIONS

        return VIDEO_OPTIONS[kind].model_validate(options or {})
    return OPTIONS[kind].model_validate(options or {})
