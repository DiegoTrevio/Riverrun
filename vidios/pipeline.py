"""Generation pipeline: uploads -> vehicle description -> (optional keyframes) -> video shots -> downloads.

State lives in <project>/output/state.json so a run can be interrupted and resumed without paying twice:
in-flight requests are re-polled instead of re-submitted, and finished takes are skipped.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from . import prompts
from .config import Project
from .higgsfield import GenerationFailed, HiggsfieldClient, HiggsfieldError, extract_output_urls, file_sha256

Log = Callable[[str], None]
BAD = ("failed", "nsfw", "canceled", "cancelled")


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class State:
    def __init__(self, path: Path):
        self.path = path
        self.data: dict = {"uploads": {}, "description": {}, "shots": {}}
        if path.exists():
            self.data.update(json.loads(path.read_text(encoding="utf-8")))

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.path)

    def shot(self, sid: str) -> dict:
        return self.data["shots"].setdefault(sid, {"selected": 1, "takes": []})

    def take(self, sid: str, n: int) -> dict | None:
        return next((t for t in self.shot(sid)["takes"] if t["take"] == n), None)

    def set_take(self, sid: str, n: int, **fields) -> dict:
        shot = self.shot(sid)
        t = self.take(sid, n)
        if t is None:
            t = {"take": n}
            shot["takes"].append(t)
            shot["takes"].sort(key=lambda x: x["take"])
        t.update(fields, updated=_now())
        self.save()
        return t


def load_state(project: Project) -> State:
    return State(project.output_dir / "state.json")


# --------------------------------------------------------------------------- steps
def upload_references(project: Project, client: HiggsfieldClient, state: State, log: Log) -> list[str]:
    urls = []
    for path in project.references:
        sha = file_sha256(path)
        url = state.data["uploads"].get(sha)
        if not url:
            log(f"  ↑ subiendo {path.name}")
            url = client.upload_file(path)
            state.data["uploads"][sha] = url
            state.save()
        urls.append(url)
    return urls


def refs_fingerprint(project: Project) -> str:
    h = hashlib.sha256()
    for p in project.references:
        h.update(file_sha256(p).encode())
    return h.hexdigest()[:16]


def get_description(project: Project, state: State, log: Log, refresh: bool = False) -> str:
    manual = (project.vehicle.get("description") or "").strip()
    if manual:
        return manual
    cached = state.data.get("description") or {}
    fp = refs_fingerprint(project)
    if cached.get("refs_hash") == fp and cached.get("text") and not refresh:
        return cached["text"]
    director = project.settings.get("director") or {}
    if not director.get("enabled") or not os.getenv("ANTHROPIC_API_KEY") or not project.references:
        log("  ⚠ sin descripción del vehículo: agrega vehicle.description o ANTHROPIC_API_KEY para más fidelidad")
        return ""
    from .director import describe_vehicle

    log("  🎬 Claude está describiendo el vehículo a partir de tus fotos…")
    text = describe_vehicle(project.references, project.vehicle.get("noun", "vehicle"), director.get("model"))
    state.data["description"] = {"refs_hash": fp, "text": text, "updated": _now()}
    state.save()
    log(f"  → {text}")
    return text


def _idem_key(project: Project, sid: str, n: int, payload: dict, nonce: str = "") -> str:
    """Same inputs -> same key, so a crashed/retried submit is not charged twice."""
    blob = json.dumps({"p": project.name, "s": sid, "t": n, "x": payload, "n": nonce}, sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()[:40]


def make_keyframe(
    project: Project, client: HiggsfieldClient, state: State, shot: dict, n: int,
    description: str, ref_urls: list[str], log: Log, redo: bool,
) -> str | None:
    kf = project.settings.get("keyframes") or {}
    if not kf.get("enabled"):
        return None
    if not kf.get("model_path"):
        raise HiggsfieldError("keyframes.enabled es true pero falta keyframes.model_path en settings")
    existing = state.take(shot["id"], n) or {}
    if existing.get("keyframe_url") and not redo:
        return existing["keyframe_url"]
    payload = {"prompt": prompts.build_keyframe_prompt(project, shot, description, len(ref_urls))}
    payload[kf.get("refs_field", "image_urls")] = ref_urls
    fields = kf.get("fields") or {}
    if fields.get("aspect_ratio"):
        payload[fields["aspect_ratio"]] = project.fmt["aspect_ratio"]
    payload.update(kf.get("defaults") or {})
    log(f"  🖼  fotograma clave {shot['id']} (take {n})")
    poll = project.settings.get("polling") or {}
    sub = client.submit(kf["model_path"], payload, _idem_key(project, shot["id"] + ":kf", n, payload))
    result = client.wait(
        sub.request_id, timeout=poll.get("timeout_seconds", 2400), poll_every=poll.get("every_seconds", 6)
    )
    urls = extract_output_urls(result)
    if not urls:
        raise HiggsfieldError(f"El fotograma clave no devolvió imagen: {result}")
    dest = project.output_dir / "keyframes" / f"{shot['id']}_t{n}.png"
    client.download(urls[0], dest)
    state.set_take(shot["id"], n, keyframe_url=urls[0], keyframe_file=str(dest.relative_to(project.dir)))
    return urls[0]


def match_shots(project: Project, only: list[str] | None) -> list[dict]:
    shots = project.shots()
    if not only:
        return shots
    return [s for s in shots if s["id"] in only or s["id"].split("-")[0] in only]


def generate(
    project: Project,
    client: HiggsfieldClient,
    only: list[str] | None = None,
    takes: int | None = None,
    redo: bool = False,
    log: Log = print,
    sleep: Callable[[float], None] = time.sleep,
) -> State:
    state = load_state(project)
    takes = int(takes or project.data.get("takes", 1))
    poll = project.settings.get("polling") or {}
    shots = match_shots(project, only)
    if not shots:
        raise HiggsfieldError(f"Ninguna toma coincide con {only}")

    log(f"▶ {project.name}: {len(shots)} tomas × {takes} take(s) con {project.model_key}")
    ref_urls = upload_references(project, client, state, log)
    description = get_description(project, state, log)
    nonce = _now() if redo else ""

    # 1) submit everything that isn't done yet (Higgsfield renders them in parallel)
    pending: list[tuple[str, int, str]] = []
    for shot in shots:
        for n in range(1, takes + 1):
            t = state.take(shot["id"], n) or {}
            if not redo and t.get("status") == "completed" and t.get("file"):
                log(f"  ✓ {shot['id']} take {n} ya existe")
                continue
            if not redo and t.get("request_id") and t.get("status") not in ("completed", *BAD):
                log(f"  ↻ retomando {shot['id']} take {n} ({t['request_id']})")
                pending.append((shot["id"], n, t["request_id"]))
                continue
            keyframe_url = make_keyframe(project, client, state, shot, n, description, ref_urls, log, redo)
            prompt = prompts.build_prompt(project, shot, description, len(ref_urls), has_keyframe=bool(keyframe_url))
            payload = prompts.build_payload(project, shot, prompt, ref_urls, keyframe_url)
            sub = client.submit(project.model["path"], payload, _idem_key(project, shot["id"], n, payload, nonce))
            state.set_take(shot["id"], n, request_id=sub.request_id, status="queued", prompt=prompt,
                           model=project.model_key, file=None, url=None, error=None)
            log(f"  → enviado {shot['id']} take {n} ({sub.request_id})")
            pending.append((shot["id"], n, sub.request_id))

    # 2) poll all in-flight requests together
    deadline = time.monotonic() + float(poll.get("timeout_seconds", 2400))
    every = float(poll.get("every_seconds", 6))
    failures = 0
    while pending:
        still = []
        for sid, n, rid in pending:
            data = client.status(rid)
            st = str(data.get("status", "")).lower()
            if st != (state.take(sid, n) or {}).get("status"):
                state.set_take(sid, n, status=st)
                log(f"  · {sid} take {n}: {st}")
            if st == "completed":
                urls = extract_output_urls(data)
                if not urls:
                    state.set_take(sid, n, status="failed", error="completado sin URL de video")
                    failures += 1
                    continue
                dest = project.output_dir / "shots" / f"{sid}_t{n}.mp4"
                client.download(urls[0], dest)
                state.set_take(sid, n, url=urls[0], file=str(dest.relative_to(project.dir)))
                log(f"  ✓ {sid} take {n} → {dest.relative_to(project.dir)}")
            elif st in BAD:
                err = str(GenerationFailed(rid, st, data))
                state.set_take(sid, n, error=err)
                log(f"  ✗ {err}")
                failures += 1
            else:
                still.append((sid, n, rid))
        pending = still
        if pending:
            if time.monotonic() > deadline:
                raise HiggsfieldError(
                    f"Timeout: {len(pending)} tomas siguen en proceso. Vuelve a correr 'generar' para retomarlas."
                )
            sleep(every)

    if failures:
        log(f"⚠ {failures} take(s) fallaron. Ajusta shots.<id>.extra y corre 'generar <proyecto> --tomas <id> --rehacer'.")
    return state


def select_take(project: Project, sid: str, n: int) -> None:
    state = load_state(project)
    t = state.take(sid, n)
    if not t or not t.get("file"):
        raise HiggsfieldError(f"No existe un take {n} terminado para {sid}")
    state.shot(sid)["selected"] = n
    state.save()


def selected_clips(project: Project) -> list[Path]:
    state = load_state(project)
    clips = []
    for shot in project.shots():
        s = state.data["shots"].get(shot["id"])
        if not s:
            continue
        done = [x for x in s["takes"] if x.get("file")]
        t = next((x for x in done if x["take"] == s.get("selected", 1)), None) or (done[0] if done else None)
        if t:
            clips.append(project.dir / t["file"])
    return clips
