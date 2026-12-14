"""Minimal, dependency-light client for the Higgsfield REST API.

Docs: https://docs.higgsfield.ai
  - Base URL:   https://api.higgsfield.ai
  - Auth:       Authorization: Key <KEY_ID>:<KEY_SECRET>
  - Submit:     POST /{model-path}           -> {request_id, status_url, ...}
  - Status:     GET  /requests/{id}/status   -> {status, video: {url}, images: [{url}]}
  - Uploads:    POST /files/generate-upload-url -> PUT presigned -> public_url
"""

from __future__ import annotations

import hashlib
import mimetypes
import os
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import httpx

BASE_URL = "https://api.higgsfield.ai"
TERMINAL_OK = {"completed"}
TERMINAL_BAD = {"failed", "nsfw", "canceled", "cancelled"}
RETRY_STATUS = {408, 423, 425, 429, 500, 502, 503, 504}   # 423 = model temporarily blocked (docs: retry later)

# What each documented error means for the user (docs.higgsfield.ai/docs/concepts/errors)
ERROR_HINTS = {
    400: "Higgsfield rechazó los datos del pedido",
    401: "Tus llaves de Higgsfield no son válidas: revisa HF_API_KEY_ID y HF_API_KEY_SECRET en .env",
    403: "Saldo insuficiente en tu cuenta de la API de Higgsfield: recarga en https://console.higgsfield.ai (mínimo $5)",
    404: "Ese modelo o pedido no existe para tu cuenta",
    422: "Higgsfield no aceptó los campos del pedido",
    423: "El modelo está bloqueado temporalmente en Higgsfield; intenta más tarde",
    429: "Tu cola en Higgsfield está llena; espera a que terminen los pedidos en curso",
    503: "El modelo no está disponible en este momento en Higgsfield; intenta más tarde",
}


class HiggsfieldError(RuntimeError):
    def __init__(self, message: str, status_code: int | None = None, correlation_id: str | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.correlation_id = correlation_id


def _detail(resp: httpx.Response) -> str:
    """FastAPI envelope: {"detail": "..."} or a list of validation errors."""
    try:
        data = resp.json()
    except ValueError:
        return resp.text[:300]
    detail = data.get("detail", data) if isinstance(data, dict) else data
    if isinstance(detail, list):
        parts = []
        for item in detail[:5]:
            if isinstance(item, dict):
                loc = ".".join(str(x) for x in item.get("loc", []) if x != "body")
                parts.append(f"{loc}: {item.get('msg', '')}".strip(": "))
            else:
                parts.append(str(item))
        return "; ".join(parts)
    return str(detail)[:300]


class GenerationFailed(HiggsfieldError):
    def __init__(self, request_id: str, status: str, payload: dict):
        self.request_id = request_id
        self.status = status
        self.payload = payload
        detail = payload.get("error") or payload.get("detail") or ""
        super().__init__(f"Request {request_id} terminó como '{status}'. {detail}".strip())


@dataclass
class Submission:
    request_id: str
    status_url: str | None
    raw: dict


def credentials_from_env() -> tuple[str, str]:
    """Accepts HF_API_KEY_ID + HF_API_KEY_SECRET, or HF_KEY='id:secret' (SDK style)."""
    key_id = os.getenv("HF_API_KEY_ID")
    secret = os.getenv("HF_API_KEY_SECRET")
    if key_id and secret:
        return key_id, secret
    combined = os.getenv("HF_KEY", "")
    if ":" in combined:
        a, b = combined.split(":", 1)
        return a, b
    raise HiggsfieldError(
        "Faltan credenciales de Higgsfield. Define HF_API_KEY_ID y HF_API_KEY_SECRET "
        "(o HF_KEY='id:secret') en tu archivo .env. Se crean en https://console.higgsfield.ai"
    )


def extract_output_urls(payload: dict) -> list[str]:
    """Pull every media URL out of a completed status payload (video or images)."""
    urls: list[str] = []
    for key in ("video", "image"):
        item = payload.get(key)
        if isinstance(item, dict) and item.get("url"):
            urls.append(item["url"])
    for key in ("videos", "images"):
        for item in payload.get(key) or []:
            if isinstance(item, dict) and item.get("url"):
                urls.append(item["url"])
    return urls


class HiggsfieldClient:
    def __init__(
        self,
        key_id: str | None = None,
        key_secret: str | None = None,
        base_url: str = BASE_URL,
        transport: httpx.BaseTransport | None = None,
        timeout: float = 60.0,
        max_retries: int = 5,
        sleep: Callable[[float], None] = time.sleep,
    ):
        if key_id is None or key_secret is None:
            key_id, key_secret = credentials_from_env()
        self.base_url = base_url.rstrip("/")
        self._auth = f"Key {key_id}:{key_secret}"
        self._http = httpx.Client(timeout=timeout, transport=transport, follow_redirects=True)
        self.max_retries = max_retries
        self._sleep = sleep
        self._status_urls: dict[str, str | None] = {}

    # ------------------------------------------------------------------ http
    def _request(self, method: str, url: str, *, authed: bool = True, **kw) -> httpx.Response:
        headers = dict(kw.pop("headers", None) or {})
        if authed:
            headers["Authorization"] = self._auth
        delay = 2.0
        for attempt in range(self.max_retries + 1):
            try:
                resp = self._http.request(method, url, headers=headers, **kw)
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                if attempt >= self.max_retries:
                    raise HiggsfieldError(f"Error de red hablando con Higgsfield: {exc}") from exc
                self._sleep(delay)
                delay = min(delay * 2, 30)
                continue
            if resp.status_code in RETRY_STATUS and attempt < self.max_retries:
                retry_after = resp.headers.get("Retry-After", "")
                try:
                    wait = float(retry_after)
                except ValueError:
                    wait = delay
                self._sleep(wait)
                delay = min(delay * 2, 30)
                continue
            if resp.status_code >= 400:
                code = resp.status_code
                cid = resp.headers.get("X-Correlation-ID")
                hint = ERROR_HINTS.get(code, "Error de Higgsfield")
                where = url.replace(self.base_url, "") if authed else "almacenamiento (subida de archivo)"
                msg = f"{hint}. HTTP {code} en {method} {where}: {_detail(resp)}"
                if cid:
                    msg += f" (X-Correlation-ID {cid}: inclúyelo si escribes a soporte)"
                raise HiggsfieldError(msg, code, cid)
            return resp
        raise HiggsfieldError(f"{method} {url} agotó los reintentos (Higgsfield sigue ocupado; intenta en unos minutos)")

    # --------------------------------------------------------------- uploads
    def upload_file(self, path: str | Path) -> str:
        """Upload a local file to Higgsfield storage and return its public URL."""
        path = Path(path)
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        resp = self._request(
            "POST",
            f"{self.base_url}/files/generate-upload-url",
            json={"content_type": content_type},
        )
        info = resp.json()
        upload_headers = dict(info.get("upload_headers") or {})
        upload_headers.setdefault("Content-Type", content_type)
        # Never send our API credentials to the presigned storage URL.
        self._request("PUT", info["upload_url"], authed=False, headers=upload_headers, content=path.read_bytes())
        return info["public_url"]

    # ------------------------------------------------------------ generation
    def submit(self, model_path: str, arguments: dict[str, Any], idempotency_key: str | None = None) -> Submission:
        key = idempotency_key or str(uuid.uuid4())
        resp = self._request(
            "POST",
            f"{self.base_url}/{model_path.strip('/')}",
            json=arguments,
            headers={"Content-Type": "application/json", "Idempotency-Key": key},
        )
        try:
            data = resp.json()
        except ValueError as exc:
            raise HiggsfieldError(f"Higgsfield respondió algo que no es JSON al enviar a {model_path}: {resp.text[:200]}") from exc
        rid = data.get("request_id") or data.get("id")
        if not rid:
            raise HiggsfieldError(f"Respuesta sin request_id al enviar a {model_path}: {str(data)[:300]}")
        self._status_urls[rid] = data.get("status_url")
        return Submission(request_id=rid, status_url=data.get("status_url"), raw=data)

    def status(self, request_id: str) -> dict:
        # docs: use the status_url from the submit response rather than building it (fallback: documented pattern)
        url = self._status_urls.get(request_id) or f"{self.base_url}/requests/{request_id}/status"
        if not url.startswith(self.base_url):        # only ever send our key to the Higgsfield API host
            url = f"{self.base_url}/requests/{request_id}/status"
        return self._request("GET", url).json()

    def get_json(self, path: str, params: dict[str, Any] | None = None) -> dict:
        """Authenticated GET of a catalog endpoint of the API host (e.g. Marketing Studio presets)."""
        if not path.startswith("/") or "//" in path or ".." in path:
            raise HiggsfieldError(f"Ruta no válida para la API de Higgsfield: {path[:80]}")
        return self._request("GET", f"{self.base_url}{path}", params=params or {}).json()

    def wait(
        self,
        request_id: str,
        timeout: float = 1800,
        poll_every: float = 5.0,
        on_status: Callable[[str], None] | None = None,
    ) -> dict:
        start = time.monotonic()
        last = None
        while True:
            data = self.status(request_id)
            st = str(data.get("status", "")).lower()
            if st != last and on_status:
                on_status(st)
            last = st
            if st in TERMINAL_OK:
                return data
            if st in TERMINAL_BAD:
                raise GenerationFailed(request_id, st, data)
            if time.monotonic() - start > timeout:
                raise HiggsfieldError(f"Timeout esperando {request_id} (último estado: {st})")
            self._sleep(poll_every)

    def download(self, url: str, dest: str | Path) -> Path:
        dest = Path(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        with self._http.stream("GET", url) as r:
            if r.status_code >= 400:
                raise HiggsfieldError(f"No se pudo descargar {url}: HTTP {r.status_code}")
            with open(dest, "wb") as fh:
                for chunk in r.iter_bytes():
                    fh.write(chunk)
        return dest

    def close(self):
        self._http.close()


def file_sha256(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
