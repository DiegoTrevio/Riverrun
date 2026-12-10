"""Options of the video studio jobs (pydantic, strict like service_models.py). Limits here are hard caps; the
configurable ones (durations, how many videos, resolutions) are checked again against config/video_studio.yaml."""

from __future__ import annotations

import re
from typing import Literal, Optional

from pydantic import Field, field_validator

from .service_models import ID_RE, Strict, WithBrief

VIDEO_ID_RE = re.compile(r"^v-[0-9a-f]{8}-[1-9]$")
REF_NAME_RE = re.compile(r"^[0-9a-f]{16}\.(mp4|mov|webm)$")
PHOTO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")

Formato = Literal["vertical", "cuadrado", "horizontal", "retrato"]
Voz = Literal["narrador", "presentador", "sin_voz"]
Idioma = Literal["es", "en", "pt", "fr"]
Resolucion = Literal["480p", "720p", "1080p"]


def _match(value: Optional[str], regex: re.Pattern, what: str) -> Optional[str]:
    if value is not None and not regex.fullmatch(value):
        raise ValueError(f"{what} no válido")
    return value


class Escena(Strict):
    visual: str = Field(default="", max_length=300)
    voz: str = Field(default="", max_length=220)


class Guion(Strict):
    titulo: str = Field(default="", max_length=80)
    angulo: str = Field(default="", max_length=160)
    escenas: list[Escena] = Field(min_length=1, max_length=6)
    cierre: str = Field(default="", max_length=160)

    @field_validator("escenas")
    @classmethod
    def _not_empty(cls, v):
        if not any(sc.visual or sc.voz for sc in v):
            raise ValueError("el guion necesita al menos una escena con texto")
        return v


class VideoIdeasOpts(WithBrief):
    cantidad: int = Field(default=3, ge=1, le=5)
    duracion: int = Field(default=15, ge=4, le=30)
    voz: Voz = "narrador"
    idioma: Idioma = "es"
    presentador: Optional[str] = Field(default=None, max_length=40)
    referencia: Optional[str] = Field(default=None, max_length=24)   # ideas that follow an uploaded video
    video: Optional[str] = Field(default=None, max_length=20)        # new hooks/angles for a studio video

    @field_validator("presentador")
    @classmethod
    def _actor(cls, v):
        return _match(v, ID_RE, "presentador")

    @field_validator("referencia")
    @classmethod
    def _ref(cls, v):
        return _match(v, REF_NAME_RE, "referencia")

    @field_validator("video")
    @classmethod
    def _video(cls, v):
        return _match(v, VIDEO_ID_RE, "video")


class _FromScript(WithBrief):
    guion: Guion
    formato: Formato = "vertical"
    duracion: int = Field(default=15, ge=4, le=30)
    cantidad: int = Field(default=1, ge=1, le=4)
    resolucion: Optional[Resolucion] = None
    idioma: Idioma = "es"


class VideoGuionOpts(_FromScript):
    voz: Literal["narrador", "sin_voz"] = "narrador"
    foto: Optional[str] = Field(default=None, max_length=120)        # real photo as the first frame

    @field_validator("foto")
    @classmethod
    def _photo(cls, v):
        return _match(v, PHOTO_RE, "foto")


class VideoPresentadorOpts(_FromScript):
    presentador: str = Field(max_length=40)

    @field_validator("presentador")
    @classmethod
    def _actor(cls, v):
        return _match(v, ID_RE, "presentador")


class VideoClonarOpts(_FromScript):
    referencia: str = Field(max_length=24)
    voz: Voz = "narrador"
    presentador: Optional[str] = Field(default=None, max_length=40)

    @field_validator("referencia")
    @classmethod
    def _ref(cls, v):
        return _match(v, REF_NAME_RE, "referencia")

    @field_validator("presentador")
    @classmethod
    def _actor(cls, v):
        return _match(v, ID_RE, "presentador")


class VideoVariacionesOpts(WithBrief):
    video: str = Field(max_length=20)
    guion: Guion
    formato: Optional[Formato] = None
    duracion: Optional[int] = Field(default=None, ge=4, le=30)
    cantidad: int = Field(default=1, ge=1, le=4)
    resolucion: Optional[Resolucion] = None

    @field_validator("video")
    @classmethod
    def _video(cls, v):
        return _match(v, VIDEO_ID_RE, "video")


class VideoTraducirOpts(Strict):
    video: str = Field(max_length=20)
    idioma: Idioma
    resolucion: Optional[Resolucion] = None

    @field_validator("video")
    @classmethod
    def _video(cls, v):
        return _match(v, VIDEO_ID_RE, "video")


VIDEO_OPTIONS = {"video_ideas": VideoIdeasOpts, "video_guion": VideoGuionOpts, "video_presentador": VideoPresentadorOpts,
                 "video_clonar": VideoClonarOpts, "video_variaciones": VideoVariacionesOpts,
                 "video_traducir": VideoTraducirOpts}
