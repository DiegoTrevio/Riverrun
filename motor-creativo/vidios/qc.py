"""Automatic quality control: Claude compares frames of a generated take against the reference photos.

Scores vehicle fidelity, AI artifacts (morphing, extra wheels, melted geometry, text), realism and whether
the shot does what was asked. Returns a fix hint that the pipeline appends to the prompt on retry.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from .director import _image_block

SYSTEM = (
    "You are a strict quality-control reviewer for photorealistic AI-generated commercials of real products "
    "and vehicles. You compare generated video frames against reference photos of the real item. Be critical: "
    "a client will reject any clip where the item changes shape, color, materials, labels or details, or that "
    "looks like CGI."
)

# Pieza con un estilo dibujado (vidios/looks.py): se califica que el estilo sea uno y el mismo en todo, no el realismo.
STYLED_SYSTEM = (
    "You are a strict quality-control reviewer for AI-generated commercials of real products drawn in a chosen "
    "visual style (animation, cartoon, illustration, clay). You compare the generated frames against reference "
    "photos of the real item. Be critical: a client will reject any clip where the item is no longer recognizable "
    "(shape, proportions, colors, label layout) or where the visual style changes or mixes with live action."
)
STYLED_MATCH = ("the same {noun} as the references, recognizable even though it is drawn in the chosen style (silhouette, "
                "proportions, colors, label layout and logo position; materials may be stylized)")
DEFAULT_MATCH = ("the same {noun} as the references in every image (shape, proportions, colors/finish, materials, "
                 "labels/logos, wheels or parts, details)")

MEDIA = {
    "video": {
        "intro": "The next {n} image(s) are FRAMES sampled in order from one generated video clip.",
        "realism": ("could pass for footage filmed with a real camera: plausible physics, lighting and motion blur; real skin "
                    "(pores, uneven tone, not waxy or airbrushed), natural eyes and hands; no CGI sheen or HDR glow"),
        "follows": "the action and camera match what the clip was supposed to show",
        "prompt": "video prompt",
    },
    "image": {
        "intro": "The next {n} image(s) are the GENERATED commercial photograph(s) to review.",
        "realism": ("could pass for a photograph taken with a real camera: lighting, shadows, reflections, scale and materials "
                    "agree; real skin (pores, uneven tone, not waxy or airbrushed), natural eyes and hands; no CGI sheen, "
                    "HDR glow or oversaturated colors"),
        "follows": "the composition, scene and empty space for text match what the photo was supposed to show",
        "prompt": "image prompt",
    },
    "composite": {
        "intro": ("The next {n} image(s) show the REAL product photo composited into an AI-generated scene. The product "
                  "pixels are the original photo; judge how believably it is integrated."),
        "realism": ("the product looks photographed IN the scene, not pasted: correct scale for the setting; it rests on "
                    "the surface with every contact point grounded (no floating wheel or base, not cut into objects); "
                    "the floor perspective and horizon match the product's camera angle; light direction, softness and "
                    "color temperature match; no halo or leftover bits of the original background on its edges; "
                    "similar sharpness and grain"),
        "follows": "the scene matches what was asked and leaves the requested empty space; no duplicate product in the scene",
        "prompt": "scene prompt (describe only how to change the empty scene: surface height, perspective, light)",
    },
}

INSTRUCTION = """The first {n_refs} image(s) are REFERENCE photos of the real {noun}: {description}
{intro}
It was supposed to show: {shot}

Score each from 0 to 10 (10 = perfect):
- vehicle_match: {match}
- artifacts: absence of AI artifacts (10 = none; penalize morphing, extra/missing/warped parts or wheels, melted or bent geometry, garbled, invented or changed text and logos, duplicated objects, broken human anatomy)
- realism: {realism}
- follows_shot: {follows}

Also list in "invented" anything a customer would believe is part of the {noun}, or included with it, that does NOT appear in the reference photos or the description: added accessories or parts, extra units, gifts, packaging, features, badges, seals, awards or certifications. Ordinary scenery and props around the item are not invented; neither is a side of the item the photos simply don't show. Empty list if there is nothing.

Reply with ONLY a JSON object:
{{"vehicle_match": n, "artifacts": n, "realism": n, "follows_shot": n,
  "invented": ["short description, in Spanish, of each invented thing"],
  "problems": ["short description, in Spanish, of each visible problem"],
  "fix_hint": "one short English instruction to add to the {prompt_kind} that would fix the worst problem, or empty string"}}"""

WEIGHTS = {"vehicle_match": 0.4, "artifacts": 0.3, "realism": 0.2, "follows_shot": 0.1}
# realism: without its own floor, a faithful product in a scene that looks like CGI passed (10·0.4 + 9·0.3 + 3·0.2 + 9·0.1 = 8.2).
HARD_FLOORS = {"vehicle_match": 6, "artifacts": 5, "realism": 6}


def parse_json(text: str) -> dict:
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        raise ValueError(f"QC sin JSON: {text[:200]}")
    return json.loads(match.group(0))


def _texts(value: Any) -> list[str]:
    """The reviewer's list of texts; a lone string counts as one item, anything else as none."""
    items = [value] if isinstance(value, str) else value if isinstance(value, list) else []
    return [str(x).strip() for x in items if str(x or "").strip()][:6]


def score(review: dict, min_score: float, floors: dict | None = None) -> dict:
    """Combine sub-scores into one score and a pass/fail with hard floors on fidelity, artifacts and realism (or style).
    Anything invented (an accessory, a seal, a part the real item does not have) fails the piece whatever its score."""
    vals = {}
    for k in WEIGHTS:
        try:
            vals[k] = max(0.0, min(10.0, float(review.get(k, 0))))
        except (TypeError, ValueError):
            vals[k] = 0.0
    total = round(sum(vals[k] * w for k, w in WEIGHTS.items()), 1)
    floors_ok = all(vals[k] >= float(v) for k, v in {**HARD_FLOORS, **(floors or {})}.items() if k in vals)
    invented = _texts(review.get("invented"))
    return {
        **vals,
        "score": total,
        "passed": bool(total >= min_score and floors_ok and not invented),
        "invented": invented,
        "problems": [*(f"inventado: {x}" for x in invented), *_texts(review.get("problems"))][:6],
        "fix_hint": str(review.get("fix_hint") or "").strip(),
    }


def review_take(
    frames: list[Path],
    references: list[Path],
    description: str,
    shot_text: str,
    model: str,
    min_score: float = 7,
    client: Any = None,
    max_refs: int = 3,
    noun: str = "product",
    media: str = "video",
    floors: dict | None = None,
    style_rule: str = "",
) -> dict:
    """`style_rule` (pieza con un estilo dibujado, looks.qc_rule): reemplaza el criterio de realismo por el del estilo."""
    if client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            raise RuntimeError("ANTHROPIC_API_KEY no está definida")
        import anthropic

        client = anthropic.Anthropic()
    refs = [b for b in (_image_block(p) for p in references[:max_refs]) if b]
    frame_blocks = [b for b in (_image_block(p) for p in frames) if b]
    if not refs or not frame_blocks:
        raise RuntimeError("QC: no pude leer fotos de referencia o cuadros del video")
    m = MEDIA.get(media, MEDIA["video"])
    text = INSTRUCTION.format(
        n_refs=len(refs), description=description or "(see photos)", shot=shot_text, noun=noun,
        intro=m["intro"].format(n=len(frame_blocks)), realism=style_rule or m["realism"], follows=m["follows"],
        prompt_kind=m["prompt"], match=(STYLED_MATCH if style_rule else DEFAULT_MATCH).format(noun=noun),
    )
    msg = client.messages.create(
        model=model,
        max_tokens=500,
        system=STYLED_SYSTEM if style_rule else SYSTEM,
        messages=[{"role": "user", "content": [*refs, *frame_blocks, {"type": "text", "text": text}]}],
    )
    raw = "".join(getattr(b, "text", "") for b in msg.content)
    return score(parse_json(raw), min_score, floors)
