"""Ad concepts with Higgsfield Ads Studio (settings.yaml → ads_studio), job kind "conceptos" (Publicidad).

From the product photos and what the business asks for (brief), Ads Studio draws 1–8 different ad ideas as images.
By default they come WITHOUT text: the headline, button and price are added by Riverrun from the product's own data
(designs and ad templates), so nothing is ever invented. With `con_texto` the model may only write the product's own
title and button, never prices or numbers; the business still reviews every image before using it.

Files: output/conceptos/state.json (ledger), output/conceptos/<run>/<n>.png.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from . import looks, prompts
from . import video_scripts as vs
from .service_work import ServiceError, describe_file


def settings(project) -> dict:
    st = project.settings.get("ads_studio") or {}
    if not st.get("path"):
        raise ServiceError("motor_error", "Ads Studio no está configurado en el motor")
    return st


def cost(project, n: int) -> float:
    return round(float(settings(project).get("price_per_image_usd", 0.12)) * n, 4)


def _dir(project) -> Path:
    return project.output_dir / "conceptos"


def _state(project):
    from .pipeline import State

    return State(_dir(project) / "state.json", "conceptos")


def _run_id(job: dict) -> str:
    return "c-" + hashlib.sha256(str(job["job_id"]).encode()).hexdigest()[:8]


def allowed_words(project, opts) -> list[str]:
    copy = project.data.get("copy") or {}
    return [str(copy.get(k)).strip() for k in ("title", "cta") if copy.get(k)] if opts.con_texto else []


def _sentence(text: str) -> str:
    return f"{text.rstrip('. ')}." if text else ""


def build_prompt(project, opts) -> str:
    from .brief import _scrub, brief_of, guidelines_note

    facts = vs.product_facts(project)
    noun = prompts.noun_of(project)
    ask = _scrub(opts.brief or brief_of(project) or "")
    parts = [f"Create {int(opts.cantidad)} distinct, scroll-stopping social media ad concepts for {facts['title']} "
             f"({noun}; {facts['description'][:300]}).",
             "Use the reference photos as the exact product: same shape, colors, label and proportions.",
             prompts.truth_rule(project),
             f"What the business wants: {ask}." if ask else "",
             _sentence(guidelines_note(project)),
             f"Brand voice: {facts['voice']}." if facts["voice"] != "—" else "",
             f"{looks.adjective(project)}, premium, each concept with a different idea, setting and composition."
             + (f" {prompts.anti_ai(project, still=True)}" if looks.is_real(project)
                else f" {looks.text(project, 'photo')}"), prompts.people_text(project, ask)]
    words = allowed_words(project, opts)
    if words:
        parts.append("The only words allowed in the image are, written exactly: " +
                     " / ".join(f'"{w}"' for w in words) + ". No prices, numbers, discounts or other text.")
    else:
        parts.append("No text, no letters, no prices, no logos in the image: leave clean space for a headline.")
    return " ".join(p for p in parts if p)


def _format_problem(st: dict, formato: str) -> str | None:
    allowed = st.get("aspect_ratios") or []
    return None if formato in allowed else f"formato: usa {', '.join(allowed)}"


def build_payload(project, opts, ref_urls: list[str]) -> dict:
    st = settings(project)
    problem = _format_problem(st, opts.formato)
    if problem:
        raise ServiceError("invalid", problem)
    facts = vs.product_facts(project)
    payload = {"prompt": build_prompt(project, opts)[:8000], "aspect_ratio": opts.formato,
               "batch_size": int(opts.cantidad), "image_urls": ref_urls[: int(st.get("max_refs", 10))],
               "language": (st.get("languages") or {}).get(opts.idioma, opts.idioma)}
    if facts["audience"] != "—":
        payload["target_audience"] = facts["audience"][:2000]
    if project.subject_type:
        payload["niche"] = str(project.subject_type)[:1000]
    try:
        prompts.validate_payload("ads-studio", st, payload)
    except Exception as exc:  # noqa: BLE001 - a config mistake must never reach Higgsfield
        raise ServiceError("motor_error", "El pedido a Ads Studio no es válido; revisa la configuración") from exc
    return payload


def estimate(project, opts, est) -> None:
    problem = _format_problem(settings(project), opts.formato)
    if problem:
        est.blocked = {"code": "invalid", "message": problem}
        return
    est.add(f"{opts.cantidad} concepto(s) de anuncio con Ads Studio ({opts.formato})", cost(project, opts.cantidad))


def run(ctx) -> list[dict]:
    from .higgsfield import GenerationFailed, HiggsfieldError
    from .pipeline import upload_references
    from .service_jobs import write_json_atomic
    from .service_kinds import with_brief
    from .truth import review_new
    from .video_studio import _download

    project = with_brief(ctx.ws.load(ctx.account_id, ctx.product_id), ctx.opts)
    opts, st = ctx.opts, settings(project)
    state, client = _state(project), ctx.client()
    rid = _run_id(ctx.job)
    run_dir = _dir(project) / rid
    refs, _ = upload_references(project, client, state, ctx.log)
    payload = build_payload(project, opts, refs)
    price = cost(project, opts.cantidad)
    t = state.take(rid, 1) or {}
    if not t.get("request_id"):
        if price > ctx.budget_left() + 1e-9:
            raise ServiceError("budget_exceeded", "Los conceptos pasan el tope de gasto de este trabajo")
        ctx.log(f"▶ Higgsfield Ads Studio: {opts.cantidad} concepto(s) …")
        idem = hashlib.sha256(json.dumps([rid, payload], sort_keys=True).encode()).hexdigest()[:40]
        sub = client.submit(st["path"], payload, idempotency_key=idem)
        t = state.set_take(rid, 1, request_id=sub.request_id, status="submitted", charged=False)
    if not t.get("charged"):
        state.charge(rid, 1, price, "conceptos de anuncio")
        t = state.set_take(rid, 1, charged=True)
    try:
        data = client.wait(t["request_id"], on_status=lambda _: ctx.check_cancel())
    except (GenerationFailed, HiggsfieldError) as exc:
        raise ServiceError("motor_error", "Ads Studio no pudo hacer los conceptos; intenta de nuevo") from exc
    images = sorted((i for i in data.get("images") or [] if isinstance(i, dict) and i.get("url")),
                    key=lambda i: int(i.get("index") or 0))
    if not images:
        raise ServiceError("motor_error", "Ads Studio no devolvió imágenes; intenta de nuevo")
    outs = []
    for n, item in enumerate(images, 1):
        dest = run_dir / f"{n}.png"
        if not dest.is_file():
            _download(client, item["url"], dest)
        revision = review_new(project, dest, "a social media ad concept with the product as the hero", ctx.log,
                              allowed_text=allowed_words(project, opts))
        outs.append(describe_file(project.dir, dest, "image", fmt=f"{rid}-{n}",
                                  copy={"concepto": n, "con_texto": bool(opts.con_texto), "revision": revision}))
    if data.get("errors"):
        ctx.log(f"  ⓘ {len(data['errors'])} concepto(s) no salieron")
    write_json_atomic(run_dir / "meta.json", {"opts": opts.model_dump(), "files": [o["path"] for o in outs]})
    state.set_take(rid, 1, status="completed")
    ctx.log(f"✓ {len(outs)} concepto(s) listos")
    return outs
