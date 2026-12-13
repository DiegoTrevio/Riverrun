# Motor creativo de Riverrun (servicio `motor`, contrato en chatbot-platform/docs/motor-creativo.md).
# Solo lo alcanza el backend por la red interna; sale a internet para hablar con Higgsfield y Anthropic.
#
# PENDIENTE: fijar la imagen base por digest como las demás del repo (python:3.12-slim@sha256:…). Desde este entorno no
# se pudo consultar Docker Hub; obténlo con `docker buildx imagetools inspect python:3.12-slim` y ponlo en las dos FROM
# (Dependabot lo mantiene al día después, ver .github/dependabot.yml).

# ---------------------------------------------------------------- dependencias (con compilador)
FROM python:3.12-slim AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
# pytoshop (PSD con capas) se compila con Cython: el compilador se queda en esta etapa.
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential \
  && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH
WORKDIR /src
COPY pyproject.toml README.md ./
COPY vidios ./vidios
# Sin las dependencias de desarrollo (pytest): solo director (Claude), fiel (rembg, PSD) y app (FastAPI + uvicorn).
RUN pip install ".[director,fiel,app]"

# Modelo de recorte (rembg, ~170 MB) descargado aquí y no en el primer uso: el contenedor corre con la raíz de solo
# lectura y no necesita bajar nada al arrancar. rembg comprueba la suma (md5) del archivo al bajarlo y al cargarlo.
# REMBG_MODELS vacío lo omite (entonces se baja en el primer recorte a /data/cache/rembg: ver la guía de operación).
ARG REMBG_MODELS="isnet-general-use"
ENV U2NET_HOME=/opt/rembg NUMBA_CACHE_DIR=/tmp/numba HOME=/tmp
# rembg guarda el modelo legible solo por quien lo bajó (root); el chmod deja que el usuario «motor» lo lea.
RUN mkdir -p /opt/rembg && for m in $REMBG_MODELS; do \
      python -c "import sys; from rembg import new_session; new_session(sys.argv[1])" "$m" || exit 1; \
    done \
  && chmod -R a+rX /opt/rembg

# ---------------------------------------------------------------- imagen final
FROM python:3.12-slim
# ffmpeg (con ffprobe) monta y mide los videos; librsvg2-bin (rsvg-convert) convierte logos SVG; fontconfig para que
# Pillow encuentre las fuentes del sistema (las de los diseños vienen en vidios/fonts/). Sin compilador.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg librsvg2-bin fontconfig \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system --gid 10001 motor \
  && useradd --system --uid 10001 --gid motor --home-dir /nonexistent --shell /usr/sbin/nologin motor \
  && mkdir -p /data && chown motor:motor /data
COPY --from=build /opt/venv /opt/venv
COPY --from=build /opt/rembg /opt/rembg
WORKDIR /app
# El código se lee desde /app (no desde site-packages): vidios/config.py busca config/ junto al paquete.
COPY --chown=root:root vidios ./vidios
COPY --chown=root:root config ./config
COPY --chown=root:root pyproject.toml ./
ARG APP_VERSION=dev
# La raíz es de solo lectura (compose: read_only): solo se escribe en /data (volumen motordata) y en /tmp (tmpfs).
# HOME, cachés de numba/pip y temporales van a /tmp; los recortes de rembg usan el modelo de /opt/rembg.
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONPATH=/app \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp/cache \
    NUMBA_CACHE_DIR=/tmp/numba \
    MPLCONFIGDIR=/tmp/matplotlib \
    U2NET_HOME=/opt/rembg \
    MOTOR_DATA_DIR=/data \
    MOTOR_PORT=8790 \
    APP_VERSION=$APP_VERSION
USER motor
EXPOSE 8790
VOLUME ["/data"]
# Sano = el servicio responde /salud con el token (el motor lo exige en toda petición). Sin wget/curl: Python.
# Límite de subidas: el motor solo recibe del backend, que ya limita el tamaño (fotos ≤ 15 MB, logos ≤ 5 MB); los cuerpos
# grandes que FastAPI pasa a disco van a /tmp, acotado por MOTOR_TMP_SIZE en el compose.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 CMD ["python", "-c", "import os,sys,urllib.request as u; t=os.environ.get('MOTOR_TOKEN',''); r=u.Request('http://127.0.0.1:'+os.environ.get('MOTOR_PORT','8790')+'/salud', headers={'Authorization':'Bearer '+t} if t else {}); sys.exit(0 if u.urlopen(r, timeout=4).status==200 else 1)"]
ENTRYPOINT ["python", "-m", "vidios", "servicio"]
CMD ["--host", "0.0.0.0", "--port", "8790"]
