"""Persistent job queue of the motor service: one JSON file per job under <MOTOR_DATA_DIR>/trabajos/.

- Atomic writes (tmp + os.replace), so a crash never leaves a half-written job.
- One active (queued or running) job per product (or per account for `marca`): a second one is `busy`.
- Same idempotency_key (per account) returns the same job.
- Restart recovery: a job found `running` when the queue loads goes back to `queued` (the engine's state.json never
  charges twice for what already finished) until `service.max_resumes`; then it ends in `error` with a clear message.
- Retention: finished jobs older than MOTOR_JOB_RETENTION_DAYS are deleted.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

LOG = logging.getLogger("vidios.service")
ACTIVE = ("queued", "running")
FINISHED = ("done", "error", "canceled")
RESTART_LINE = "↻ El motor se reinició mientras corría este trabajo; se retoma sin volver a cobrar lo ya terminado"
RESTART_ERROR = ("El motor se reinició varias veces mientras corría este trabajo. Lo ya generado se conserva; "
                 "vuelve a intentarlo.")


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(text: str) -> float:
    try:
        return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()
    except (TypeError, ValueError):
        return 0.0


def write_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


class Busy(Exception):
    pass


class IdempotencyConflict(Exception):
    pass


class JobQueue:
    """Thread-safe store of jobs. Workers call claim() / update() / finish(); the API calls add() / get() / cancel()."""

    def __init__(self, root: Path, log_lines: int = 50, max_resumes: int = 2, retention_days: float = 30) -> None:
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.log_lines = max(1, int(log_lines))
        self.max_resumes = max(0, int(max_resumes))
        self.retention_days = float(retention_days)
        self.lock = threading.RLock()
        self.wakeup = threading.Condition(self.lock)
        self.jobs: dict[str, dict] = {}
        self._load()
        self.cleanup()

    # ------------------------------------------------------------------ persistence
    def _path(self, job_id: str) -> Path:
        return self.root / f"{job_id}.json"

    def _save(self, job: dict) -> None:
        write_json_atomic(self._path(job["job_id"]), job)

    def _load(self) -> None:
        for f in sorted(self.root.glob("*.json")):
            try:
                job = json.loads(f.read_text(encoding="utf-8"))
                if not isinstance(job, dict) or job.get("job_id") != f.stem:
                    raise ValueError("archivo de trabajo inválido")
            except (OSError, ValueError) as exc:
                LOG.warning("trabajo ilegible %s: %s", f.name, exc)
                continue
            if job.get("status") == "running":
                self._recover(job)
            self.jobs[job["job_id"]] = job
        for f in self.root.glob(".*.tmp"):            # leftovers of a write interrupted by a crash
            f.unlink(missing_ok=True)

    def _recover(self, job: dict) -> None:
        job["resumes"] = int(job.get("resumes") or 0) + 1
        if job.get("cancel_requested"):
            self._finish_locked(job, "canceled", None, "■ Cancelado (el motor se reinició antes de terminar)")
            return
        if job["resumes"] > self.max_resumes:
            self._finish_locked(job, "error", {"code": "motor_error", "message": RESTART_ERROR}, f"✗ {RESTART_ERROR}")
            return
        job["status"] = "queued"
        self._append(job, RESTART_LINE)
        self._save(job)
        LOG.info("trabajo %s se retoma tras reinicio (%s)", job["job_id"], job["resumes"])

    def cleanup(self) -> int:
        """Delete finished jobs older than retention_days. Returns how many were removed."""
        if self.retention_days <= 0:
            return 0
        limit = time.time() - self.retention_days * 86400
        removed = 0
        with self.lock:
            for jid, job in list(self.jobs.items()):
                if job.get("status") in FINISHED and _parse_iso(job.get("finished_at") or "") < limit:
                    self._path(jid).unlink(missing_ok=True)
                    del self.jobs[jid]
                    removed += 1
        if removed:
            LOG.info("retención: %s trabajo(s) borrados", removed)
        return removed

    # ------------------------------------------------------------------ api side
    @staticmethod
    def busy_key(account_id: str, product_id: str | None, kind: str) -> str:
        return f"{account_id}/{product_id}" if product_id else f"{account_id}/marca"

    def find_idempotent(self, account_id: str, key: str | None) -> dict | None:
        if not key:
            return None
        with self.lock:
            return next((j for j in self.jobs.values()
                         if j.get("account_id") == account_id and j.get("idempotency_key") == key), None)

    def add(self, account_id: str, product_id: str | None, kind: str, options: dict, budget_usd: float,
            idempotency_key: str | None, estimate_usd: float) -> tuple[dict, bool]:
        """(job, created). Raises Busy or IdempotencyConflict."""
        with self.lock:
            same = self.find_idempotent(account_id, idempotency_key)
            if same:
                if same.get("kind") != kind or same.get("product_id") != product_id:
                    raise IdempotencyConflict()
                return same, False
            bkey = self.busy_key(account_id, product_id, kind)
            if any(j.get("status") in ACTIVE and j.get("busy_key") == bkey for j in self.jobs.values()):
                raise Busy()
            job = {"job_id": str(uuid.uuid4()), "account_id": account_id, "product_id": product_id, "kind": kind,
                   "options": options, "budget_usd": round(float(budget_usd), 4), "idempotency_key": idempotency_key,
                   "busy_key": bkey, "status": "queued", "progress": 0.0, "log": [],
                   "estimate_usd": round(float(estimate_usd), 4), "spent_usd": 0.0, "spent_base": None,
                   "outputs": [], "error": None, "created_at": now_iso(), "started_at": None, "finished_at": None,
                   "resumes": 0, "cancel_requested": False}
            self.jobs[job["job_id"]] = job
            self._save(job)
            self.wakeup.notify_all()
            return job, True

    def get(self, job_id: str) -> dict | None:
        with self.lock:
            job = self.jobs.get(job_id)
            return json.loads(json.dumps(job)) if job else None

    def is_busy(self, account_id: str, product_id: str | None) -> bool:
        bkey = self.busy_key(account_id, product_id, "")
        with self.lock:
            return any(j.get("status") in ACTIVE and j.get("busy_key") == bkey for j in self.jobs.values())

    def cancel(self, job_id: str) -> dict | None:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return None
            if job["status"] == "queued":
                self._finish_locked(job, "canceled", None, "■ Cancelado antes de empezar")
            elif job["status"] == "running" and not job.get("cancel_requested"):
                job["cancel_requested"] = True
                self._append(job, "■ Cancelación pedida: no se envía nada más a Higgsfield")
                self._save(job)
            return self.get(job_id)

    def cancel_requested(self, job_id: str) -> bool:
        with self.lock:
            return bool((self.jobs.get(job_id) or {}).get("cancel_requested"))

    def counts(self) -> dict:
        with self.lock:
            statuses = [j.get("status") for j in self.jobs.values()]
        return {"queued": statuses.count("queued"), "running": statuses.count("running")}

    # ------------------------------------------------------------------ worker side
    def claim(self, timeout: float | None = None) -> dict | None:
        """Oldest queued job whose product has nothing running; marks it running. None if there is none."""
        with self.lock:
            deadline = None if timeout is None else time.monotonic() + timeout
            while True:
                running = {j["busy_key"] for j in self.jobs.values() if j.get("status") == "running"}
                ready = sorted((j for j in self.jobs.values()
                                if j.get("status") == "queued" and j.get("busy_key") not in running),
                               key=lambda j: j.get("created_at") or "")
                if ready:
                    job = ready[0]
                    job["status"] = "running"
                    job["started_at"] = job.get("started_at") or now_iso()
                    self._save(job)
                    return job
                if timeout is None:
                    return None
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                self.wakeup.wait(left)

    def _append(self, job: dict, line: str) -> None:
        job["log"] = (job.get("log") or [])[-(self.log_lines - 1):] + [str(line)[:2000]]

    def log(self, job_id: str, line: str, progress_step: float = 0.0) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return
            self._append(job, line)
            if progress_step:
                p = float(job.get("progress") or 0)
                job["progress"] = round(p + (0.9 - p) * progress_step, 3) if p < 0.9 else p
            self._save(job)

    def update(self, job_id: str, **fields) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if job:
                job.update(fields)
                self._save(job)

    def _finish_locked(self, job: dict, status: str, error: dict | None, line: str | None = None) -> None:
        if line:
            self._append(job, line)
        job.update(status=status, error=error, finished_at=now_iso())
        if status == "done":
            job["progress"] = 1.0
        self._save(job)

    def finish(self, job_id: str, status: str, error: dict | None = None, line: str | None = None, **fields) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if job:
                job.update(fields)
                self._finish_locked(job, status, error, line)
                self.wakeup.notify_all()
