"""Brand character with Higgsfield AI Influencer (settings.yaml → ai_influencer), job kind "personaje" (Contenido).

One character sheet (several views of the same fictional person or pet, 2K 16:9) from what the business describes,
optionally wearing or holding the product (`con_producto`: up to 3 product photos as item references). The sheet is
kept in the account as an own presenter (cuentas/<c>/presentadores/<id>.png + personajes/<id>.json with name,
description and voice): the video studio uses it like any catalog presenter, so the same face appears in every video.

Fictional characters only: never a real or famous person (the brief is cleaned of figures like any other brief).
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from . import truth
from .service_work import ServiceError, describe_file

ID_PREFIX = "pj-"
CHARACTER_ID_RE = re.compile(r"^pj-[0-9a-f]{8}$")


def settings(project) -> dict:
    st = project.settings.get("ai_influencer") or {}
    if not st.get("path"):
        raise ServiceError("motor_error", "AI Influencer no está configurado en el motor")
    return st


def account_dir(project) -> Path:
    return project.dir.parents[1]


def character_file(project, cid: str) -> Path:
    return account_dir(project) / "personajes" / f"{cid}.json"


def load_character(project, cid: str | None) -> dict | None:
    """The account's own character as a presenter dict ({id, nombre, descripcion, voz}), or None."""
    if not cid or not CHARACTER_ID_RE.fullmatch(cid):
        return None
    try:
        data = json.loads(character_file(project, cid).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("id") != cid:
        return None
    return {"id": cid, "nombre": str(data.get("nombre") or "Personaje"),
            "descripcion": str(data.get("descripcion") or ""), "voz": str(data.get("voz") or ""),
            "tipo": str(data.get("tipo") or "persona")}


def character_id(job: dict) -> str:
    return ID_PREFIX + hashlib.sha256(str(job["job_id"]).encode()).hexdigest()[:8]


def cost(project) -> float:
    return round(float(settings(project).get("price_per_sheet_usd", 0.05)), 4)


def check(project, opts) -> str | None:
    st = settings(project)
    if opts.tipo not in (st.get("tipos") or {}):
        return f"tipo: usa {', '.join(st.get('tipos') or {})}"
    if opts.voz not in (st.get("voces") or {}):
        return f"voz: usa {', '.join(st.get('voces') or {})}"
    if opts.con_producto and not project.references:
        return "Sube al menos una foto del producto para que el personaje lo lleve"
    return None


def estimate(project, opts, est) -> None:
    problem = check(project, opts)
    if problem:
        est.blocked = {"code": "invalid", "message": problem}
        return
    est.add(f"personaje de marca «{opts.nombre}» (hoja con varias vistas)", cost(project))


def build_brief(project, opts) -> str:
    from .brief import _scrub

    desc = _scrub(opts.descripcion)
    parts = [f"A fictional, original brand character named {opts.nombre} (not a real or famous person or animal).",
             f"Look and personality: {desc}." if desc else "",
             "Friendly and approachable, photorealistic, consistent face and features in every view.",
             " ".join(str(project.settings.get("realism_people") or "").split()) if opts.tipo == "persona" else "",
             "Wearing or holding the product shown in the item photos, exactly as it looks." if opts.con_producto else "",
             "No text, no logos, no watermarks."]
    return " ".join(p for p in parts if p)[: int(settings(project).get("brief_max", 4000))]


def build_payload(project, opts, item_urls: list[str]) -> dict:
    from . import prompts

    st = settings(project)
    payload = {"tier": st["tipos"][opts.tipo], "brief": build_brief(project, opts)}
    if item_urls:
        payload["item_image_urls"] = item_urls[: int(st.get("max_item_refs", 3))]
    try:
        # validate_payload also asks for a non-empty "prompt": here the brief plays that role
        prompts.validate_payload("ai-influencer", {"allowed_fields": [*st.get("allowed_fields", []), "prompt"]},
                                 {**payload, "prompt": payload["brief"]})
    except Exception as exc:  # noqa: BLE001
        raise ServiceError("motor_error", "El pedido a AI Influencer no es válido; revisa la configuración") from exc
    return payload


def run(ctx) -> list[dict]:
    from .higgsfield import GenerationFailed, HiggsfieldError, extract_output_urls
    from .pipeline import State, upload_references
    from .service_jobs import write_json_atomic
    from .video_studio import _download, portrait_file

    project = ctx.ws.load(ctx.account_id, ctx.product_id)
    opts = ctx.opts
    problem = check(project, opts)
    if problem:
        raise ServiceError("invalid", problem)
    st = settings(project)
    cid = character_id(ctx.job)
    state = State(project.output_dir / "personajes" / "state.json", "personaje")
    client = ctx.client()
    items: list[str] = []
    if opts.con_producto:
        items, _ = upload_references(project, client, state, ctx.log)
    payload = build_payload(project, opts, items)
    price = cost(project)
    t = state.take(cid, 1) or {}
    if not t.get("request_id"):
        if price > ctx.budget_left() + 1e-9:
            raise ServiceError("budget_exceeded", "El personaje pasa el tope de gasto de este trabajo")
        ctx.log(f"▶ Higgsfield AI Influencer: creando a {opts.nombre} …")
        idem = hashlib.sha256(json.dumps([cid, payload], sort_keys=True).encode()).hexdigest()[:40]
        sub = client.submit(st["path"], payload, idempotency_key=idem)
        t = state.set_take(cid, 1, request_id=sub.request_id, status="submitted", charged=False)
    if not t.get("charged"):
        state.charge(cid, 1, price, "personaje de marca", mark=True)
    dest = project.output_dir / "personajes" / f"{cid}.png"
    if not dest.is_file():
        try:
            urls = extract_output_urls(client.wait(t["request_id"], on_status=lambda _: ctx.check_cancel()))
        except (GenerationFailed, HiggsfieldError) as exc:
            raise ServiceError("motor_error", "AI Influencer no pudo crear el personaje; intenta de nuevo") from exc
        if not urls:
            raise ServiceError("motor_error", "AI Influencer no devolvió la hoja del personaje; intenta de nuevo")
        _download(client, urls[0], dest)
    portrait = portrait_file(project, cid)                 # the account's presenter: same face in every video
    portrait.parent.mkdir(parents=True, exist_ok=True)
    portrait.write_bytes(dest.read_bytes())
    description = (f"the brand character {opts.nombre} exactly as in the character sheet "
                   f"({build_brief(project, opts)[:600]})")
    write_json_atomic(character_file(project, cid), {
        "id": cid, "nombre": opts.nombre, "descripcion": description, "voz": st["voces"][opts.voz],
        "tipo": opts.tipo, "producto": ctx.product_id})
    state.set_take(cid, 1, status="completed")
    ctx.log(f"✓ {opts.nombre} quedó guardado: elígelo como presentador en «Video con presentador»")
    return [describe_file(project.dir, dest, "image", fmt=f"personaje-{cid}",
                          copy={"personaje": cid, "nombre": opts.nombre,
                                # the sheet shows the product drawn by the AI: a person compares it before using it
                                **({"revision": truth.revision(truth.REDRAWN, None)} if opts.con_producto else {})})]
