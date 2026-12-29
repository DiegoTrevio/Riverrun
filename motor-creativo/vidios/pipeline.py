"""Generation pipeline.

uploads -> vehicle description -> (optional keyframes) -> video takes -> download -> automatic QC
-> guided retries for takes that fail QC -> automatic best-take selection.

State lives in <project>/output/state.json, separated by quality tier (borrador / final / hd), so a run can be
interrupted and resumed without paying twice: in-flight requests are re-polled instead of re-submitted,
finished takes are skipped, and every submission is charged to a per-tier budget ledger.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from . import prompts, looks
from .anchors import anchors_on
from .config import VIDEO_EXTS, Project
from .higgsfield import GenerationFailed, HiggsfieldClient, HiggsfieldError, extract_output_urls, file_sha256

Log = Callable[[str], None]
BAD = ("failed", "nsfw", "canceled", "cancelled", "error")


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class BudgetExceeded(HiggsfieldError):
    pass


# ============================================================================ state
SHARED_KEYS = ("uploads", "description")  # shared by every variant of a project (upload/describe once)


def _write_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


class State:
    def __init__(self, path: Path, tier: str = "final", shared_path: Path | None = None):
        self.path = path
        self.tier = tier
        self.shared_path = shared_path
        self.data: dict = {"uploads": {}, "description": {}, "tiers": {}}
        if path.exists():
            self.data.update(json.loads(path.read_text(encoding="utf-8")))
        if shared_path and shared_path.exists():
            shared = json.loads(shared_path.read_text(encoding="utf-8"))
            self.data["uploads"] = {**self.data.get("uploads", {}), **shared.get("uploads", {})}
            if shared.get("description"):
                self.data["description"] = shared["description"]
        if "shots" in self.data:  # migrate v0.1 layout (single tier at root)
            legacy = self.data.pop("shots")
            self.data.setdefault("tiers", {}).setdefault("final", {})["shots"] = legacy
        self.data.setdefault("tiers", {})

    def save(self):
        _write_json(self.path, self.data)
        if self.shared_path:
            _write_json(self.shared_path, {k: self.data.get(k, {}) for k in SHARED_KEYS})

    def tier_data(self, tier: str | None = None) -> dict:
        t = self.data["tiers"].setdefault(tier or self.tier, {})
        t.setdefault("shots", {})
        t.setdefault("spent_usd", 0.0)
        t.setdefault("ledger", [])
        return t

    def shot(self, sid: str, tier: str | None = None) -> dict:
        return self.tier_data(tier)["shots"].setdefault(sid, {"selected": 1, "takes": []})

    def take(self, sid: str, n: int, tier: str | None = None) -> dict | None:
        return next((t for t in self.shot(sid, tier)["takes"] if t["take"] == n), None)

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

    def charge(self, sid: str, n: int, usd: float, what: str = "video", mark: bool = False):
        """Add to the ledger. `mark` also sets the take's `charged` in the same save (a restart never charges twice)."""
        td = self.tier_data()
        td["spent_usd"] = round(float(td["spent_usd"]) + usd, 4)
        td["ledger"].append({"shot": sid, "take": n, "usd": round(usd, 4), "what": what, "at": _now()})
        if mark:
            t = self.take(sid, n)
            if t is None:
                t = {"take": n}
                self.shot(sid)["takes"].append(t)
            t.update(charged=True, updated=_now())
        self.save()

    @property
    def spent(self) -> float:
        return float(self.tier_data()["spent_usd"])


def load_state(project: Project, tier: str | None = None) -> State:
    return State(project.output_dir / "state.json", tier or project.tier, project.dir / "output" / "shared.json")


# ============================================================================ helpers
def _budget_limit(project: Project, override: float | None) -> float:
    if override is not None:
        return float(override)
    return float((project.settings.get("budget") or {}).get("max_usd", 1e9))


def _check_budget(state: State, cost: float, limit: float):
    if state.spent + cost > limit + 1e-9:
        raise BudgetExceeded(
            f"Tope de presupuesto: llevas ${state.spent:.2f} de ${limit:.2f} en '{state.tier}' y esta generación "
            f"costaría ~${cost:.2f}. Sube budget.max_usd o usa --presupuesto."
        )


def _upload_cached(client: HiggsfieldClient, state: State, path: Path) -> str:
    sha = file_sha256(path)
    url = state.data["uploads"].get(sha)
    if not url:
        url = client.upload_file(path)
        state.data["uploads"][sha] = url
        state.save()
    return url


def upload_references(project: Project, client: HiggsfieldClient, state: State, log: Log) -> tuple[list[str], list[Path]]:
    """Prepare (HEIC->JPEG, resize) and upload reference photos. Returns (urls, prepared local paths)."""
    from .media import prepare_reference

    rcfg = project.settings.get("references") or {}
    urls, ready = [], []
    for path in project.references:
        prepared, warnings = prepare_reference(
            path, project.output_dir / "refs_ready", int(rcfg.get("max_side_px", 2048)), int(rcfg.get("min_side_px", 512))
        )
        for w in warnings:
            log(f"  ⚠ {w}")
        if file_sha256(prepared) not in state.data["uploads"]:
            log(f"  ↑ subiendo {path.name}")
        urls.append(_upload_cached(client, state, prepared))
        ready.append(prepared)
    return urls, ready


def shot_video_refs(project: Project, client: HiggsfieldClient, state: State, shot: dict) -> list[str]:
    """Per-shot motion references (shots.<id>.video_refs): local clips or public URLs."""
    refs = shot.get("video_refs") or []
    if isinstance(refs, str):
        refs = [refs]
    urls = []
    for ref in refs:
        if str(ref).startswith(("http://", "https://")):
            urls.append(str(ref))
            continue
        p = Path(ref) if Path(ref).is_absolute() else project.dir / ref
        if not p.exists() or p.suffix.lower() not in VIDEO_EXTS:
            raise HiggsfieldError(f"Toma {shot['id']}: referencia de video inválida {p}")
        urls.append(_upload_cached(client, state, p))
    return urls


def approved_draft_url(project: Project, state: State, sid: str, client: HiggsfieldClient | None = None) -> str | None:
    if project.tier == "borrador" or not project.settings.get("use_draft_as_reference", True):
        return None
    if not project.model.get("video_refs_field"):
        return None
    if "borrador" not in (project.settings.get("tiers") or {}):
        return None
    shot = state.shot(sid, tier="borrador")
    t = next((x for x in shot["takes"] if x["take"] == shot.get("selected") and x.get("url")), None)
    if not t:
        return None
    from .brief import is_current

    if not is_current(project, t):
        return None  # the draft was made for another brief: its scene no longer matches what the client asks
    qc = t.get("qc") or {}
    if qc and not qc.get("passed") and not shot.get("manual"):
        return None  # don't propagate a draft that failed QC unless you chose it yourself
    local = project.dir / t["file"] if t.get("file") else None
    if client is not None and local and local.exists():
        return _upload_cached(client, state, local)  # output URLs can expire; our upload is fresh
    return t["url"]


def refs_fingerprint(project: Project) -> str:
    h = hashlib.sha256()
    for p in project.references:
        h.update(file_sha256(p).encode())
    return h.hexdigest()[:16]


def get_description(project: Project, state: State, log: Log, refresh: bool = False, ref_paths: list[Path] | None = None) -> str:
    manual = (project.vehicle.get("description") or "").strip()
    if manual:
        return manual
    cached = state.data.get("description") or {}
    fp = refs_fingerprint(project)
    if cached.get("refs_hash") == fp and cached.get("text") and not refresh:
        return cached["text"]
    director = project.settings.get("director") or {}
    if not director.get("enabled") or not os.getenv("ANTHROPIC_API_KEY") or not project.references:
        log("  ⚠ sin descripción: agrega subject.description o ANTHROPIC_API_KEY para más fidelidad")
        return ""
    from .director import describe_vehicle

    log("  🎬 Claude está describiendo el producto a partir de tus fotos…")
    text = describe_vehicle(ref_paths or project.references, prompts.noun_of(project), director.get("model"))
    state.data["description"] = {"refs_hash": fp, "text": text, "updated": _now()}
    state.save()
    log(f"  → {text}")
    return text


def _idem_key(project: Project, tier: str, sid: str, n: int, payload: dict, nonce: str = "") -> str:
    """Same inputs -> same key, so a crashed/retried submit is not charged twice."""
    blob = json.dumps({"p": project.name, "q": tier, "s": sid, "t": n, "x": payload, "n": nonce}, sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()[:40]


def make_keyframe(project, client, state, shot, n, description, ref_urls, log, redo, limit) -> str | None:
    kf = project.settings.get("keyframes") or {}
    if not prompts.first_frame_needed(project):
        return None
    from .brief import take_key

    wanted = take_key(project)                   # a first frame made for another brief is never reused
    existing = state.take(shot["id"], n) or {}
    if existing.get("keyframe_url") and not redo and str(existing.get("keyframe_direction") or "") == wanted:
        _ensure_end_frame(project, client, state, shot, n, log)
        return existing["keyframe_url"]
    if not redo and kf.get("reuse_on_retry", True):
        # QC retries are almost always about motion, not the frame: reuse the shot's first frame (no new spend)
        prev = next((t for t in reversed(state.shot(shot["id"])["takes"])
                     if t.get("keyframe_url") and str(t.get("keyframe_direction") or "") == wanted), None)
        if prev:
            state.set_take(shot["id"], n, keyframe_url=prev["keyframe_url"], keyframe_file=prev.get("keyframe_file"),
                           keyframe_direction=wanted, keyframe_rect=prev.get("keyframe_rect"),
                           end_keyframe_url=prev.get("end_keyframe_url"), end_keyframe_file=prev.get("end_keyframe_file"),
                           end_keyframe_window=prev.get("end_keyframe_window"))
            _ensure_end_frame(project, client, state, shot, n, log)
            return prev["keyframe_url"]
    if prompts.composite_first_frame(project):
        from .images import shot_keyframe

        return shot_keyframe(project, client, state, shot, n, log, limit)   # real product, pixel-exact
    if not kf.get("model_path"):
        raise HiggsfieldError("keyframes.mode: generate necesita keyframes.model_path en settings")
    payload = {"prompt": prompts.build_keyframe_prompt(project, shot, description, len(ref_urls))}
    payload[kf.get("refs_field", "image_urls")] = ref_urls
    fields = kf.get("fields") or {}
    if fields.get("aspect_ratio"):
        payload[fields["aspect_ratio"]] = project.fmt["aspect_ratio"]
    payload.update(kf.get("defaults") or {})
    cost = float(kf.get("price_per_image_usd", 0))
    _check_budget(state, cost, limit)
    log(f"  🖼  fotograma clave {shot['id']} (take {n})")
    poll = project.settings.get("polling") or {}
    sub = client.submit(kf["model_path"], payload, _idem_key(project, project.tier, shot["id"] + ":kf", n, payload))
    state.charge(shot["id"], n, cost, "keyframe")
    result = client.wait(sub.request_id, timeout=poll.get("timeout_seconds", 2400), poll_every=poll.get("every_seconds", 6))
    urls = extract_output_urls(result)
    if not urls:
        raise HiggsfieldError(f"El fotograma clave no devolvió imagen: {result}")
    dest = project.output_dir / project.tier / "keyframes" / f"{shot['id']}_t{n}.png"
    client.download(urls[0], dest)
    state.set_take(shot["id"], n, keyframe_url=urls[0], keyframe_file=str(dest.relative_to(project.dir)),
                   keyframe_direction=take_key(project))
    return urls[0]


def _ensure_end_frame(project, client, state, shot, n, log) -> None:
    """Un primer cuadro reutilizado sin su último cuadro (falló al subirlo) lo recupera: es un recorte gratis."""
    if not anchors_on(project):
        return
    t = state.take(shot["id"], n) or {}
    if t.get("end_keyframe_url") or not t.get("keyframe_rect") or not t.get("keyframe_file"):
        return
    first = project.dir / t["keyframe_file"]
    if first.exists():
        from .images import end_keyframe

        end_keyframe(project, client, state, shot, n, first, t["keyframe_rect"], log)


def match_shots(project: Project, only: list[str] | None) -> list[dict]:
    shots = project.shots()
    if not only:
        return shots
    return [s for s in shots if s["id"] in only or s["id"].split("-")[0] in only]


def _qc_available(project: Project, qc_client: Any) -> bool:
    qc = project.settings.get("qc") or {}
    return bool(qc.get("enabled")) and (qc_client is not None or bool(os.getenv("ANTHROPIC_API_KEY")))


def run_qc(project: Project, state: State, sid: str, n: int, shot: dict, description: str,
           ref_paths: list[Path], qc_client: Any, log: Log) -> dict | None:
    from .media import extract_frames
    from .qc import review_take

    qc = project.settings.get("qc") or {}
    t = state.take(sid, n) or {}
    video = project.dir / t["file"]
    try:
        frames = extract_frames(video, project.output_dir / project.tier / "qc_frames", int(qc.get("frames", 4)))
        from .brief import direction_of, qc_text

        shot_text = (f"{prompts.pick(project, shot.get('action'))}. Camera: {prompts.pick(project, shot.get('camera'))}"
                     + qc_text(direction_of(project)))
        result = review_take(frames, ref_paths, description, shot_text, qc.get("model", "claude-sonnet-5-5"),
                             float(qc.get("min_score", 7)), client=qc_client, noun=prompts.noun_of(project),
                             # a cheap 480p draft only has to get the shot right; it is not repeated for its finish
                             floors={"realism": 0} if project.tier == "borrador" else None,
                             style_rule=looks.qc_rule(project))
    except Exception as exc:  # QC must never kill a run
        log(f"  ⚠ QC no pudo revisar {sid} take {n}: {exc}")
        return None
    result["at"] = _now()
    state.set_take(sid, n, qc=result)
    mark = "✓" if result["passed"] else "✗"
    probs = f" · {'; '.join(result['problems'][:2])}" if result["problems"] else ""
    log(f"  {mark} QC {sid} take {n}: {result['score']}/10{probs}")
    return result


def fidelity_on(project: Project) -> bool:
    """Revisión gratis del producto (vidios/anchors.py) en tomas que arrancan de tu producto real."""
    return (bool(project.tier_cfg.get("fidelity")) and bool((project.settings.get("fidelity_check") or {}).get("enabled"))
            and prompts.composite_first_frame(project))


def review(project: Project, state: State, sid: str, n: int, shot: dict, description: str,
           ref_paths: list[Path], qc_client: Any, qc_on: bool, log: Log) -> dict | None:
    """Primero la revisión gratis del producto; si el producto cambió, la toma se reprueba sin gastar en Claude.
    Si pasa, el QC de Claude (si está) revisa lo demás."""
    from .anchors import check_take

    fid = None
    if fidelity_on(project):
        t = state.take(sid, n) or {}
        fid = check_take(project, t, project.dir / t["file"], project.output_dir / project.tier / "qc_frames")
        if fid and not fid["passed"]:
            fid["at"] = _now()
            state.set_take(sid, n, qc=fid)
            log(f"  ✗ fidelidad {sid} take {n}: {'; '.join(fid['problems'][:2])}")
            return fid
    result = run_qc(project, state, sid, n, shot, description, ref_paths, qc_client, log) if qc_on else None
    if result is not None:
        if fid:
            state.set_take(sid, n, qc={**result, "similarity": fid.get("similarity")})
        return result
    if fid:
        fid["at"] = _now()
        state.set_take(sid, n, qc=fid)
        log(f"  ✓ fidelidad {sid} take {n}: el producto se mantiene igual ({fid['score']}/10)")
    return fid


def best_take(shot_state: dict) -> dict | None:
    done = [t for t in shot_state["takes"] if t.get("file")]
    if not done:
        return None
    scored = [t for t in done if t.get("qc")]
    if scored:
        return max(scored, key=lambda t: (t["qc"].get("passed", False), t["qc"].get("score", 0)))
    return done[0]


def _shot_ok(shot_state: dict, qc_on: bool) -> bool:
    done = [t for t in shot_state["takes"] if t.get("file")]
    if not done:
        return False
    if not qc_on:
        return True
    return any((t.get("qc") or {}).get("passed") for t in done) or all(not t.get("qc") for t in done)


def _preview_frames(project, client, state, shots, takes, description, ref_urls, log, redo, limit) -> State:
    """Solo los cuadros ancla (inicio y, si aplica, fin) de cada toma; nada de video. Si el tope no alcanza, falla
    (BudgetExceeded): una vista previa incompleta no se entrega como si estuviera completa."""
    for shot in shots:
        for n in range(1, takes + 1):
            make_keyframe(project, client, state, shot, n, description, ref_urls, log, redo, limit)
    log(f"■ vista previa lista · gastado en '{project.tier}': ${state.spent:.2f}")
    return state


def preview_files(project: Project, shots: list[dict] | None = None) -> list[tuple[str, Path]]:
    """(nombre, archivo) de los cuadros de inicio y fin de cada toma, en orden."""
    state = load_state(project)
    out = []
    for shot in shots if shots is not None else project.shots():
        takes = [t for t in state.shot(shot["id"])["takes"] if t.get("keyframe_file")]
        for t in takes:
            suffix = f"-t{t['take']}" if len(takes) > 1 else ""
            for label, key in (("inicio", "keyframe_file"), ("fin", "end_keyframe_file")):
                if t.get(key) and (project.dir / t[key]).exists():
                    out.append((f"{label}-{shot['id']}{suffix}", project.dir / t[key]))
    return out


# ============================================================================ main loop
def generate(
    project: Project,
    client: HiggsfieldClient,
    only: list[str] | None = None,
    takes: int | None = None,
    redo: bool = False,
    log: Log = print,
    sleep: Callable[[float], None] = time.sleep,
    qc_client: Any = None,
    budget: float | None = None,
    max_retries: int | None = None,
    preview: bool = False,
) -> State:
    """Genera las tomas. Con `preview`, solo los cuadros de inicio y fin de cada toma (para aprobarlos antes de pagar el
    video); la corrida normal después los reutiliza."""
    state = load_state(project)
    if preview and not prompts.composite_first_frame(project):
        raise HiggsfieldError("La vista previa de cuadros es para las calidades que arrancan de tu producto real")
    takes = int(takes or project.takes)
    poll = project.settings.get("polling") or {}
    qc_cfg = project.settings.get("qc") or {}
    qc_on = _qc_available(project, qc_client)
    check_on = qc_on or fidelity_on(project)            # Claude y/o la revisión gratis del producto
    retries_allowed = int(qc_cfg.get("max_retries", 0) if max_retries is None else max_retries) if check_on else 0
    limit = _budget_limit(project, budget)
    shots = match_shots(project, only)
    if not shots:
        raise HiggsfieldError(f"Ninguna toma coincide con {only}")

    fmt = project.fmt
    log(f"▶ {project.name} [{project.tier}: {fmt.get('resolution') or '-'}, audio {'sí' if fmt.get('audio') else 'no'}] "
        f"{len(shots)} tomas × {takes} take(s) con {project.model_key} · tope ${limit:.2f} (gastado ${state.spent:.2f})")
    if (qc_cfg.get("enabled")) and not qc_on:
        log("  ⚠ control de calidad apagado: define ANTHROPIC_API_KEY para revisar y reintentar automáticamente")
    for shot in shots:
        if shot.get("safe_note"):
            log(f"  ↪ {shot['id']}: {shot['safe_note']}")

    if prompts.composite_first_frame(project):
        from .cutout import CutoutError, product_cutout

        try:   # fail before spending: every first frame needs the real product cut out of your photo
            log(f"  ✂ producto recortado de tu foto para los primeros cuadros: {product_cutout(project).name}")
            from .cutout_batch import require_approved

            require_approved(project)            # catalog review: rejected/pending cut-outs never spend
        except CutoutError as exc:
            raise HiggsfieldError(f"Modo económico/fiel: {exc}") from exc
    from .brief import ensure_direction, is_current, take_key as direction_key

    ensure_direction(project, log)                      # what the client asked for → art direction (cached)
    ref_urls, ref_paths = upload_references(project, client, state, log)
    description = get_description(project, state, log, ref_paths=ref_paths)
    nonce = _now() if redo else ""
    by_id = {s["id"]: s for s in shots}
    if preview:
        return _preview_frames(project, client, state, shots, takes, description, ref_urls, log, redo, limit)

    def submit(shot: dict, n: int, fix_hint: str = "") -> tuple[str, int, str] | None:
        sid = shot["id"]
        cost = prompts.shot_cost(project, shot)
        _check_budget(state, cost, limit)
        try:
            keyframe_url = make_keyframe(project, client, state, shot, n, description, ref_urls, log, redo, limit)
            takes_video = bool(project.model.get("video_refs_field"))
            draft = approved_draft_url(project, state, sid, client) if takes_video else None
            vids = ([draft] if draft else shot_video_refs(project, client, state, shot)) if takes_video else []
        except BudgetExceeded:
            raise
        except HiggsfieldError as exc:  # a broken input only sinks this shot, never the whole run
            state.set_take(sid, n, status="error", error=str(exc), fix_hint=fix_hint)
            log(f"  ✗ {sid} take {n}: {exc}")
            return None
        if vids and not project.model.get("video_refs_field"):
            log(f"  ⚠ {project.model_key} no acepta referencias de video; se ignoran en {sid}")
            vids = []
        end_url = (state.take(sid, n) or {}).get("end_keyframe_url") if keyframe_url and anchors_on(project) else None
        prompt = prompts.build_prompt(project, shot, description, len(ref_urls), has_keyframe=bool(keyframe_url),
                                      n_videos=len(vids), video_mode="draft" if draft else "motion", fix_hint=fix_hint,
                                      has_end_frame=bool(end_url))
        payload = prompts.build_payload(project, shot, prompt, ref_urls, keyframe_url, vids, end_keyframe_url=end_url)
        try:
            prompts.validate_payload(project.model_key, project.model, payload)
            sub = client.submit(project.model["path"], payload, _idem_key(project, project.tier, sid, n, payload, nonce))
        except HiggsfieldError as exc:
            if getattr(exc, "status_code", None) in (401, 403):
                raise                                   # bad keys / no balance: stop now, same for every shot
            state.set_take(sid, n, status="error", error=str(exc), prompt=prompt, fix_hint=fix_hint)
            log(f"  ✗ no se pudo enviar {sid} take {n}: {exc}")
            return None
        state.charge(sid, n, cost)
        state.set_take(sid, n, request_id=sub.request_id, status="queued", prompt=prompt, model=project.model_key,
                       resolution=fmt.get("resolution"), file=None, url=None, error=None, qc=None, fix_hint=fix_hint,
                       draft_ref=bool(draft), direction=direction_key(project))
        log(f"  → enviado {sid} take {n}{' (con borrador aprobado)' if draft else ''}{' (corrigiendo)' if fix_hint else ''}")
        return sid, n, sub.request_id

    if redo:  # start these shots from scratch so old takes don't compete in auto-selection
        for shot in shots:
            state.tier_data()["shots"][shot["id"]] = {"selected": 1, "takes": []}
        state.save()
    else:     # takes made for another brief never compete with the new ones (files stay on disk; spend stays in ledger)
        from .brief import is_current as _current

        stale = [s for s in shots if any(not _current(project, t) for t in state.shot(s["id"])["takes"])]
        for shot in stale:
            state.tier_data()["shots"][shot["id"]] = {"selected": 1, "takes": []}
        if stale:
            state.save()
            log(f"  ↻ el pedido del cliente cambió: se rehacen {len(stale)} toma(s)")

    # ---- round 0: base takes
    pending: list[tuple[str, int, str]] = []
    try:
        for shot in shots:
            for n in range(1, takes + 1):
                t = state.take(shot["id"], n) or {}
                fresh = is_current(project, t)          # made for the brief in effect (else: redo it)
                if not redo and fresh and t.get("status") == "completed" and t.get("file"):
                    if check_on and not t.get("qc") and (project.dir / t["file"]).exists():  # interrupted before QC
                        review(project, state, shot["id"], n, shot, description, ref_paths, qc_client, qc_on, log)
                    continue
                if not redo and fresh and t.get("request_id") and t.get("status") not in ("completed", *BAD):
                    log(f"  ↻ retomando {shot['id']} take {n}")
                    pending.append((shot["id"], n, t["request_id"]))
                    continue
                job = submit(shot, n)
                if job:
                    pending.append(job)
    except BudgetExceeded as exc:
        log(f"  ⛔ {exc}")

    retries_used: dict[str, int] = {}
    deadline = time.monotonic() + float(poll.get("timeout_seconds", 2400))
    every = float(poll.get("every_seconds", 6))

    while True:
        # ---- poll everything in flight
        while pending:
            still = []
            for sid, n, rid in pending:
                try:
                    data = client.status(rid)
                except HiggsfieldError as exc:
                    log(f"  ⚠ estado de {sid} take {n} no disponible ({exc}); reintento")
                    still.append((sid, n, rid))
                    continue
                st = str(data.get("status", "")).lower()
                if st != (state.take(sid, n) or {}).get("status"):
                    state.set_take(sid, n, status=st)
                if st == "completed":
                    urls = extract_output_urls(data)
                    if not urls:
                        state.set_take(sid, n, status="failed", error="completado sin URL de video")
                        continue
                    dest = project.output_dir / project.tier / "shots" / f"{sid}_t{n}.mp4"
                    try:
                        client.download(urls[0], dest)
                    except HiggsfieldError as exc:
                        state.set_take(sid, n, url=urls[0], error=f"descarga: {exc}")
                        log(f"  ✗ {sid} take {n}: no se pudo descargar ({exc})")
                        continue
                    state.set_take(sid, n, url=urls[0], file=str(dest.relative_to(project.dir)))
                    log(f"  ✓ {sid} take {n} listo")
                    if check_on:
                        review(project, state, sid, n, by_id[sid], description, ref_paths, qc_client, qc_on, log)
                elif st in BAD:
                    err = str(GenerationFailed(rid, st, data))
                    state.set_take(sid, n, error=err)
                    log(f"  ✗ {err}")
                else:
                    still.append((sid, n, rid))
            pending = still
            if pending:
                if time.monotonic() > deadline:
                    raise HiggsfieldError(
                        f"Timeout: {len(pending)} tomas siguen en proceso. Vuelve a correr el comando para retomarlas.")
                sleep(every)

        # ---- schedule guided retries for shots that still have no good take
        retry_jobs = []
        try:
            for shot in shots:
                sid = shot["id"]
                ss = state.shot(sid)
                if _shot_ok(ss, check_on) or retries_used.get(sid, 0) >= retries_allowed:
                    continue
                failing = [t for t in ss["takes"] if t.get("qc")]
                worst_fix = ""
                if failing:
                    last = max(failing, key=lambda t: t["take"])
                    worst_fix = last["qc"].get("fix_hint", "")
                prev_hint = next((t.get("fix_hint") for t in reversed(ss["takes"]) if t.get("fix_hint")), "")
                # keep earlier fixes and add the newest one (deduplicated, bounded length)
                hint = " ".join(dict.fromkeys(h for h in (prev_hint, worst_fix) if h))[-500:]
                n_new = max((t["take"] for t in ss["takes"]), default=0) + 1
                retries_used[sid] = retries_used.get(sid, 0) + 1
                log(f"  ↺ reintento {retries_used[sid]}/{retries_allowed} de {sid}: {worst_fix or 'sin pista, nueva variación'}")
                job = submit(shot, n_new, fix_hint=hint)
                if job:
                    retry_jobs.append(job)
        except BudgetExceeded as exc:
            log(f"  ⛔ {exc}")
        if not retry_jobs:
            break
        pending = retry_jobs
        deadline = time.monotonic() + float(poll.get("timeout_seconds", 2400))

    # ---- choose best take per shot (unless you picked one by hand)
    problems = []
    for shot in shots:
        ss = state.shot(shot["id"])
        if ss.get("manual"):
            continue
        bt = best_take(ss)
        if bt:
            ss["selected"] = bt["take"]
        if not _shot_ok(ss, check_on):
            problems.append(shot["id"])
    state.save()

    log(f"■ gastado en '{project.tier}': ${state.spent:.2f}")
    if problems:
        log(f"⚠ Sin take aprobado: {', '.join(problems)}. Revisa con 'estado', ajusta shots.<id>.extra o elige uno a mano.")
    return state


# ============================================================================ selection / assembly input
def select_take(project: Project, sid: str, n: int) -> None:
    state = load_state(project)
    t = state.take(sid, n)
    if not t or not t.get("file"):
        raise HiggsfieldError(f"No existe un take {n} terminado para {sid} en '{project.tier}'")
    ss = state.shot(sid)
    ss["selected"] = n
    ss["manual"] = True
    state.save()


def tier_order(project: Project) -> list[str]:
    """Tiers best quality first (settings.tier_priority), then any tier it does not list."""
    known = list((project.settings.get("tiers") or {"final": {}}).keys())
    ranked = [t for t in (project.settings.get("tier_priority") or []) if t in known]
    return ranked + [t for t in reversed(known) if t not in ranked]


def tier_with_take(project: Project, sid: str, n: int) -> str | None:
    """Best tier where take n of shot sid finished (used when the user gives no --calidad)."""
    state = load_state(project)
    for tname in tier_order(project):
        ss = state.data["tiers"].get(tname, {}).get("shots", {}).get(sid) or {}
        if any(t["take"] == n and t.get("file") for t in ss.get("takes", [])):
            return tname
    return None


def selected_clips(project: Project, tier: str | None = None) -> list[Path]:
    """Selected take per shot. Without a tier, uses the best quality available for each shot."""
    state = load_state(project)
    tiers = [tier] if tier else tier_order(project)
    clips = []
    for shot in project.shots():
        for tname in tiers:
            ss = state.data["tiers"].get(tname, {}).get("shots", {}).get(shot["id"])
            if not ss:
                continue
            done = [x for x in ss["takes"] if x.get("file") and (project.dir / x["file"]).exists()]
            t = next((x for x in done if x["take"] == ss.get("selected", 1)), None) or (done[0] if done else None)
            if t:
                clips.append(project.dir / t["file"])
                break
    return clips
