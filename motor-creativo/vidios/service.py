"""Motor creativo as an internal HTTP service for Riverrun.

Contract: chatbot-platform/docs/motor-creativo.md (Riverrun repo). Only Riverrun talks to it, on Docker's internal
network, with `Authorization: Bearer <MOTOR_TOKEN>`. Higgsfield/Claude keys live only in this process's environment.

    python -m vidios servicio --host 0.0.0.0 --port 8790
    uvicorn vidios.service:app --host 0.0.0.0 --port 8790

Environment: MOTOR_TOKEN (required unless MOTOR_ALLOW_NO_TOKEN=1 for local development), MOTOR_DATA_DIR (default
/data), MOTOR_WORKERS (default 1), MOTOR_JOB_RETENTION_DAYS (default 30), HF_API_KEY_ID / HF_API_KEY_SECRET,
ANTHROPIC_API_KEY. Tunable behavior is in settings.yaml → service:.
"""


import hmac
import importlib.util
import io
import logging
import os
import shutil
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable

from pydantic import ValidationError

from . import __version__
from .service_jobs import Busy, IdempotencyConflict, JobQueue
from .service_kinds import JobCanceled, RunContext, estimate, preview_design, run
from .service_models import (
    BrandBody, CutoutDecision, EstimateBody, JobBody, PreviewBody, ProductBody, canonical_uuid, parse_options,
)
from .service_work import (
    ServiceError, Workspace, add_photo, add_style_reference, cutout_decide, cutout_status, delete_photo, delete_product, ensure_type,
    ledger_total, put_brand, put_logo, put_product, resolve_served, service_settings,
)

LOG = logging.getLogger("vidios.service")
FAILED = {"marca": "No se pudo leer el sitio de la marca. Revisa el link e intenta de nuevo.",
          "recorte": "No se pudo recortar el producto. Intenta con otra foto con fondo liso.",
          "imagenes": "No se pudieron generar las fotos del producto. Intenta de nuevo.",
          "disenos": "No se pudieron crear los diseños. Intenta de nuevo.",
          "anuncios": "No se pudieron crear los anuncios. Intenta de nuevo.",
          "video_anuncio": "No se pudo crear el video de anuncio. Intenta de nuevo.",
          "comercial": "No se pudo generar el comercial. Intenta de nuevo.",
          "ideas": "No se pudieron preparar las ideas. Intenta de nuevo.",
          "variaciones": "No se pudieron generar las variaciones. Intenta de nuevo.",
          "clonar": "No se pudo clonar el estilo de esa imagen. Intenta de nuevo o prueba con otra.",
          "traducir": "No se pudieron traducir los diseños. Intenta de nuevo.",
          "editar": "No se pudo aplicar la edición. Intenta de nuevo.",
          "video_ideas": "No se pudieron escribir las ideas de guion. Intenta de nuevo.",
          "video_guion": "No se pudo generar el video. Intenta de nuevo.",
          "video_presentador": "No se pudo generar el video con presentador. Intenta de nuevo.",
          "video_clonar": "No se pudo rehacer el video de referencia. Intenta de nuevo.",
          "video_variaciones": "No se pudieron generar las variaciones del video. Intenta de nuevo.",
          "video_traducir": "No se pudo traducir el video. Intenta de nuevo."}
PUBLIC_JOB_KEYS = ("job_id", "account_id", "product_id", "kind", "status", "progress", "log", "estimate_usd",
                   "spent_usd", "outputs", "error", "created_at", "started_at", "finished_at")
BUSY_MESSAGE = "Ya hay un trabajo corriendo para este producto; espera a que termine."


def invalid_from(exc: ValidationError, prefix: str = "") -> ServiceError:
    err = (exc.errors() or [{}])[0]
    loc = ".".join(str(x) for x in err.get("loc", ()) if x not in ("body", "__root__"))
    msg = str(err.get("msg", "valor no válido")).removeprefix("Value error, ")
    where = ".".join(x for x in (prefix, loc) if x)
    return ServiceError("invalid", f"{where}: {msg}" if where else msg)


def map_error(exc: BaseException, kind: str) -> dict:
    """Engine exception -> contract error. Details go to the server log only."""
    from .cutout import CutoutError
    from .higgsfield import HiggsfieldError
    from .studio import StudioError

    seen = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, ServiceError):
            return {"code": cur.code, "message": cur.message}
        if isinstance(cur, StudioError):                 # its message is already written for the business
            return {"code": "invalid", "message": str(cur)}
        if isinstance(cur, HiggsfieldError):
            code = getattr(cur, "status_code", None)
            if code == 401 or str(cur).startswith("Faltan credenciales de Higgsfield"):
                return {"code": "higgsfield_auth", "message": "Higgsfield rechazó la llave de la plataforma. "
                                                              "Avisa al administrador del motor."}
            if code == 403:
                return {"code": "higgsfield_balance", "message": "No hay saldo en Higgsfield para generar. "
                                                                 "Avisa al administrador del motor."}
        if isinstance(cur, CutoutError) and any(w in str(cur) for w in ("aprobad", "rechazad")):
            return {"code": "blocked_cutout", "message": "Revisa y aprueba el recorte del producto antes de generar."}
        cur = cur.__cause__ or cur.__context__
    return {"code": "motor_error", "message": FAILED.get(kind, "El motor no pudo completar el trabajo.")}


# ----------------------------------------------------------------------------- print() capture per job thread
class _StdoutRouter(io.TextIOBase):
    """Lines printed by engine code running in a job thread go to that job's log; other threads print as usual."""

    local = threading.local()

    def __init__(self, orig) -> None:
        self.orig = orig

    def write(self, s: str) -> int:
        fn = getattr(self.local, "fn", None)
        if fn is None:
            return self.orig.write(s)
        self.local.buf = getattr(self.local, "buf", "") + s
        *lines, self.local.buf = self.local.buf.split("\n")
        for line in lines:
            if line.strip():
                fn(line)
        return len(s)

    def flush(self) -> None:
        if getattr(self.local, "fn", None) is None:
            self.orig.flush()


@contextmanager
def capture_prints(fn: Callable[[str], None]):
    if not isinstance(sys.stdout, _StdoutRouter):
        sys.stdout = _StdoutRouter(sys.stdout)
    _StdoutRouter.local.fn, _StdoutRouter.local.buf = fn, ""
    try:
        yield
    finally:
        rest = getattr(_StdoutRouter.local, "buf", "")
        _StdoutRouter.local.fn = None
        if rest.strip():
            fn(rest)


# ----------------------------------------------------------------------------- the service
def _default_client():
    from .higgsfield import HiggsfieldClient

    return HiggsfieldClient()


class Service:
    def __init__(self, data_dir: str | Path | None = None, workers: int | None = None,
                 retention_days: float | None = None, client_factory: Callable[[], Any] | None = None,
                 start: bool = True) -> None:
        st = service_settings()
        root = Path(data_dir or os.getenv("MOTOR_DATA_DIR") or "/data")
        self.settings = st
        self.ws = Workspace(root)
        retention = retention_days if retention_days is not None else float(os.getenv("MOTOR_JOB_RETENTION_DAYS") or 30)
        self.queue = JobQueue(root / "trabajos", int(st["log_lines"]), int(st["max_resumes"]), retention)
        self.workers = max(1, int(workers or os.getenv("MOTOR_WORKERS") or 1))
        self.client_factory = client_factory or _default_client
        self._stop = threading.Event()
        self.threads: list[threading.Thread] = []
        if start:
            self.start()

    # ---------------------------------------------------------------- workers
    def start(self) -> None:
        for i in range(self.workers):
            t = threading.Thread(target=self._loop, name=f"motor-worker-{i + 1}", daemon=True)
            t.start()
            self.threads.append(t)

    def stop(self) -> None:
        self._stop.set()
        with self.queue.lock:
            self.queue.wakeup.notify_all()

    def _loop(self) -> None:
        last_cleanup = time.monotonic()
        while not self._stop.is_set():
            job = self.queue.claim(timeout=1.0)
            if job:
                self.execute(job["job_id"])
            if time.monotonic() - last_cleanup > 3600:
                self.queue.cleanup()
                last_cleanup = time.monotonic()

    def run_next(self) -> bool:
        """Run one queued job in this thread (tests and tools). False if nothing was ready."""
        job = self.queue.claim()
        if not job:
            return False
        self.execute(job["job_id"])
        return True

    # ---------------------------------------------------------------- api helpers
    def require_idle(self, account_id: str, product_id: str) -> None:
        if self.queue.is_busy(account_id, product_id):
            raise ServiceError("busy", BUSY_MESSAGE)

    def _parse(self, kind: str, options: dict):
        try:
            return parse_options(kind, options)
        except ValidationError as exc:
            raise invalid_from(exc, "options") from exc

    def estimate(self, body: EstimateBody) -> dict:
        opts = self._parse(body.kind, body.options)
        if body.product_id:
            ensure_type(self.ws.product(body.account_id, body.product_id))
        return estimate(self.ws, body.account_id, body.product_id, body.kind, opts)

    def submit(self, body: JobBody) -> dict:
        same = self.queue.find_idempotent(body.account_id, body.idempotency_key)
        if same:
            if same["kind"] != body.kind or same["product_id"] != body.product_id:
                raise ServiceError("invalid", "idempotency_key ya se usó para otro trabajo")
            return same
        if body.budget_usd > float(self.settings["max_budget_usd"]):
            raise ServiceError("invalid", f"budget_usd: máximo {float(self.settings['max_budget_usd']):g}")
        if body.kind != "marca" and self.queue.is_busy(body.account_id, body.product_id):
            raise ServiceError("busy", BUSY_MESSAGE)
        est = self.estimate(body)
        if est["blocked"]:
            raise ServiceError(est["blocked"]["code"], est["blocked"]["message"])
        if est["usd"] > body.budget_usd + 1e-9:
            raise ServiceError("budget_exceeded", f"El trabajo costaría ~${est['usd']:.2f} USD y el presupuesto "
                                                  f"es ${body.budget_usd:.2f} USD.")
        try:
            job, _ = self.queue.add(body.account_id, body.product_id if body.kind != "marca" else None, body.kind,
                                    body.options, body.budget_usd, body.idempotency_key, est["usd"])
        except Busy as exc:
            raise ServiceError("busy", "Ya hay un trabajo de este tipo corriendo; espera a que termine.") from exc
        except IdempotencyConflict as exc:
            raise ServiceError("invalid", "idempotency_key ya se usó para otro trabajo") from exc
        return job

    def job_view(self, job_id: str) -> dict:
        job = self.queue.get(job_id)
        if not job:
            raise ServiceError("not_found", "No existe ese trabajo")
        if job["status"] == "running" and job.get("product_id") and job.get("spent_base") is not None:
            pdir = self.ws.product_path(job["account_id"], job["product_id"])
            job["spent_usd"] = round(max(0.0, ledger_total(pdir) - float(job["spent_base"])), 4)
        return {k: job.get(k) for k in PUBLIC_JOB_KEYS}

    # ---------------------------------------------------------------- execution
    def execute(self, job_id: str) -> None:
        job = self.queue.get(job_id)
        if not job:
            return
        step = float(self.settings.get("progress_step", 0.04))

        def log(line: str) -> None:
            LOG.info("[%s] %s", job_id[:8], line)
            self.queue.log(job_id, line, step)

        pdir = self.ws.product_path(job["account_id"], job["product_id"]) if job.get("product_id") else None
        base = job.get("spent_base")
        if base is None:
            base = ledger_total(pdir) if pdir else 0.0
            self.queue.update(job_id, spent_base=base, progress=0.05)

        def spent() -> float:
            return round(max(0.0, ledger_total(pdir) - float(base)), 4) if pdir else 0.0

        ctx = RunContext(ws=self.ws, job=job, opts=None, log=log, client_factory=self.client_factory,
                         canceled=lambda: self.queue.cancel_requested(job_id),
                         budget_left=lambda: max(0.0, float(job["budget_usd"]) - spent()))
        with capture_prints(log):
            try:
                ctx.opts = parse_options(job["kind"], job.get("options") or {})
                ctx.check_cancel()
                if pdir is not None:
                    ensure_type(self.ws.product(job["account_id"], job["product_id"]), log)
                outputs = run(job["kind"], ctx)
                if self.queue.cancel_requested(job_id):
                    self.queue.finish(job_id, "canceled", None, "■ Cancelado", outputs=outputs, spent_usd=spent())
                else:
                    self.queue.finish(job_id, "done", None, "✓ Listo", outputs=outputs, spent_usd=spent())
            except JobCanceled:
                self.queue.finish(job_id, "canceled", None, "■ Cancelado: no se envió nada más a Higgsfield",
                                  spent_usd=spent())
            except Exception as exc:                    # the job ends in error; the service keeps running
                error = map_error(exc, job["kind"])
                LOG.exception("trabajo %s (%s) falló: %s", job_id, job["kind"], error["code"])
                self.queue.finish(job_id, "error", error, f"✗ {error['message']}", spent_usd=spent())
            finally:
                ctx.close()

    # ---------------------------------------------------------------- health
    def health(self) -> dict:
        from .higgsfield import HiggsfieldError, credentials_from_env

        try:
            credentials_from_env()
            hf = True
        except HiggsfieldError:
            hf = False
        return {"ok": True, "version": __version__, "higgsfield": hf, "claude": bool(os.getenv("ANTHROPIC_API_KEY")),
                "ffmpeg": bool(shutil.which("ffmpeg") and shutil.which("ffprobe")),
                "rembg": importlib.util.find_spec("rembg") is not None, "workers": self.workers,
                **self.queue.counts()}


# ----------------------------------------------------------------------------- HTTP
_UNSET = object()


def _token_from_env() -> str | None:
    token = os.getenv("MOTOR_TOKEN") or ""
    if token:
        return token
    if os.getenv("MOTOR_ALLOW_NO_TOKEN") == "1":
        LOG.warning("MOTOR_TOKEN vacío y MOTOR_ALLOW_NO_TOKEN=1: el motor acepta peticiones sin token (solo desarrollo)")
        return None
    raise RuntimeError("Falta MOTOR_TOKEN: el motor no arranca sin token (usa MOTOR_ALLOW_NO_TOKEN=1 solo en desarrollo)")


PREVIEWS_WAITING = 4         # previews drawn or in line at once


def create_app(service: Service | None = None, token: Any = _UNSET):
    from fastapi import Body, FastAPI, File, Request, UploadFile
    from fastapi.exceptions import RequestValidationError
    from fastapi.responses import FileResponse, JSONResponse
    from starlette.exceptions import HTTPException as StarletteHTTPException

    token = _token_from_env() if token is _UNSET else token
    service = service or Service()
    app = FastAPI(title="Motor creativo", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.service = service
    preview_lock = threading.Lock()
    preview_slots = threading.BoundedSemaphore(PREVIEWS_WAITING)

    def error(code: str, message: str, status: int | None = None) -> JSONResponse:
        from .service_work import ERROR_STATUS

        return JSONResponse({"error": {"code": code, "message": message}}, status_code=status or ERROR_STATUS[code])

    @app.middleware("http")
    async def _auth(request: Request, call_next):
        if token:
            header = request.headers.get("authorization", "")
            given = header[7:].strip() if header[:7].lower() == "bearer " else ""
            if not hmac.compare_digest(given.encode("utf-8"), str(token).encode("utf-8")):
                return error("auth", "Falta el token del motor o no coincide")
        return await call_next(request)

    @app.exception_handler(ServiceError)
    async def _service_error(_: Request, exc: ServiceError):
        return error(exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):
        err = (exc.errors() or [{}])[0]
        loc = ".".join(str(x) for x in err.get("loc", ()) if x not in ("body", "path", "query"))
        return error("invalid", f"{loc or 'petición'}: dato faltante o no válido")

    @app.exception_handler(StarletteHTTPException)
    async def _http(_: Request, exc: StarletteHTTPException):
        if exc.status_code == 404:
            return error("not_found", "No existe esa ruta")
        return error("invalid", "Petición no válida", exc.status_code if 400 <= exc.status_code < 500 else 400)

    @app.exception_handler(Exception)
    async def _unexpected(_: Request, exc: Exception):
        LOG.exception("error inesperado en una petición: %s", exc.__class__.__name__)
        return error("motor_error", "El motor tuvo un error inesperado; el detalle quedó en su registro.")

    def ids(account_id: str, product_id: str | None = None) -> tuple[str, str | None]:
        try:
            return canonical_uuid(account_id, "account_id"), canonical_uuid(product_id, "product_id") if product_id else None
        except ValueError as exc:
            raise ServiceError("invalid", str(exc)) from exc

    def model(cls, payload: Any):
        if not isinstance(payload, dict):
            raise ServiceError("invalid", "El cuerpo debe ser un objeto JSON")
        try:
            return cls.model_validate(payload)
        except ValidationError as exc:
            raise invalid_from(exc) from exc

    def read_upload(request: Request, file: UploadFile, cap: int) -> tuple[str, bytes]:
        length = request.headers.get("content-length")
        if length and length.isdigit() and int(length) > cap + 65536:
            raise ServiceError("invalid", f"file: el archivo pesa más de {cap // 1_000_000} MB")
        return file.filename or "", file.file.read(cap + 1)

    # -------------------------------------------------------------- health
    @app.get("/salud")
    def salud():
        return service.health()

    # -------------------------------------------------------------- brand
    @app.put("/cuentas/{account_id}/marca")
    def brand_put(account_id: str, payload: Any = Body(None)):
        acc, _ = ids(account_id)
        return put_brand(service.ws, acc, model(BrandBody, payload))

    @app.post("/cuentas/{account_id}/marca/logo")
    def brand_logo(account_id: str, request: Request, file: UploadFile = File(...)):
        acc, _ = ids(account_id)
        name, content = read_upload(request, file, int(service.settings["max_logo_bytes"]))
        return put_logo(service.ws, acc, name, content)

    # -------------------------------------------------------------- products
    @app.put("/cuentas/{account_id}/productos/{product_id}")
    def product_put(account_id: str, product_id: str, payload: Any = Body(None)):
        acc, pid = ids(account_id, product_id)
        return put_product(service.ws, acc, pid, model(ProductBody, payload))

    @app.delete("/cuentas/{account_id}/productos/{product_id}")
    def product_delete(account_id: str, product_id: str):
        acc, pid = ids(account_id, product_id)
        service.ws.product(acc, pid)
        service.require_idle(acc, pid)
        return delete_product(service.ws, acc, pid)

    @app.post("/cuentas/{account_id}/productos/{product_id}/fotos")
    def photo_add(account_id: str, product_id: str, request: Request, file: UploadFile = File(...)):
        acc, pid = ids(account_id, product_id)
        service.ws.product(acc, pid)
        service.require_idle(acc, pid)
        name, content = read_upload(request, file, int(service.settings["max_photo_bytes"]))
        return add_photo(service.ws, acc, pid, name, content)

    @app.delete("/cuentas/{account_id}/productos/{product_id}/fotos/{name}")
    def photo_delete(account_id: str, product_id: str, name: str):
        acc, pid = ids(account_id, product_id)
        service.ws.product(acc, pid)
        service.require_idle(acc, pid)
        return delete_photo(service.ws, acc, pid, name)

    @app.post("/cuentas/{account_id}/productos/{product_id}/videos-referencia")
    def reference_video_add(account_id: str, product_id: str, request: Request, file: UploadFile = File(...)):
        """A video the business uploads so the studio can copy its structure (video_clonar / video_ideas)."""
        from .video_studio import save_reference_video, studio_settings

        acc, pid = ids(account_id, product_id)
        pdir = service.ws.product(acc, pid)
        cap = int((studio_settings().get("referencia_video") or {}).get("max_bytes", 50_000_000))
        _, content = read_upload(request, file, cap)
        return save_reference_video(pdir, content)

    @app.post("/cuentas/{account_id}/productos/{product_id}/disenos/vista")
    def design_preview(account_id: str, product_id: str, payload: Any = Body(None)):
        """How a design will look with these texts, on a sample background. Free, and one at a time (it is CPU work)."""
        acc, pid = ids(account_id, product_id)
        body = model(PreviewBody, payload)
        if not preview_slots.acquire(blocking=False):     # more would take every thread of the service while they wait
            raise ServiceError("busy", "Hay muchas vistas previas a la vez; inténtalo de nuevo en unos segundos")
        try:
            with preview_lock:
                return preview_design(service.ws, acc, pid, body)
        finally:
            preview_slots.release()

    @app.get("/cuentas/{account_id}/productos/{product_id}/recorte")
    def cutout_get(account_id: str, product_id: str):
        acc, pid = ids(account_id, product_id)
        return cutout_status(service.ws.load(acc, pid))

    @app.post("/cuentas/{account_id}/productos/{product_id}/recorte/aprobar")
    def cutout_post(account_id: str, product_id: str, payload: Any = Body(None)):
        acc, pid = ids(account_id, product_id)
        body = model(CutoutDecision, payload)
        service.ws.product(acc, pid)
        service.require_idle(acc, pid)
        return cutout_decide(service.ws, acc, pid, body.aprobar, body.foto)

    @app.post("/cuentas/{account_id}/productos/{product_id}/referencias")
    def style_reference_add(account_id: str, product_id: str, request: Request, file: UploadFile = File(...)):
        """An image whose look the business likes (job `clonar`). Never a product photo: it is not in refs/."""
        acc, pid = ids(account_id, product_id)
        service.ws.product(acc, pid)
        name, content = read_upload(request, file, int(service.settings["max_reference_bytes"]))
        return add_style_reference(service.ws, acc, pid, name, content)

    # -------------------------------------------------------------- jobs
    @app.post("/estimar")
    def estimar(payload: Any = Body(None)):
        return service.estimate(model(EstimateBody, payload))

    @app.post("/trabajos", status_code=202)
    def trabajos(payload: Any = Body(None)):
        return {"job_id": service.submit(model(JobBody, payload))["job_id"]}

    @app.get("/trabajos/{job_id}")
    def trabajo(job_id: str):
        try:
            jid = canonical_uuid(job_id, "job_id")
        except ValueError as exc:
            raise ServiceError("invalid", str(exc)) from exc
        return service.job_view(jid)

    @app.post("/trabajos/{job_id}/cancelar")
    def cancelar(job_id: str):
        try:
            jid = canonical_uuid(job_id, "job_id")
        except ValueError as exc:
            raise ServiceError("invalid", str(exc)) from exc
        if not service.queue.cancel(jid):
            raise ServiceError("not_found", "No existe ese trabajo")
        return service.job_view(jid)

    # -------------------------------------------------------------- files
    headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
               "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox"}

    @app.get("/archivos/{account_id}/marca/{path:path}")
    def brand_file(account_id: str, path: str):
        """Brand files of an account: marca/brand/* (confirmed logo) and marca_extraida/{brand/*, perfil.json}."""
        acc, _ = ids(account_id)
        allowed = (("marca", "brand"), ("marca_extraida", "brand"), ("marca_extraida", "perfil.json"))
        return FileResponse(resolve_served(service.ws.account(acc), path, allowed), headers=headers)

    @app.get("/archivos/{account_id}/{product_id}/{path:path}")
    def product_file(account_id: str, product_id: str, path: str):
        acc, pid = ids(account_id, product_id)
        target = resolve_served(service.ws.product(acc, pid), path, (("refs",), ("output",)))
        return FileResponse(target, headers=headers)

    return app


def __getattr__(name: str):
    """`uvicorn vidios.service:app`: the app is built on first access (so importing this module never needs a token)."""
    if name == "app":
        globals()["app"] = create_app()
        return globals()["app"]
    raise AttributeError(name)


def serve(host: str = "0.0.0.0", port: int = 8790) -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    application = create_app()
    LOG.info("Motor creativo %s escuchando en %s:%s (datos en %s)", __version__, host, port,
             application.state.service.ws.root)
    uvicorn.run(application, host=host, port=port, log_level="info", access_log=False)
