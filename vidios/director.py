"""Optional 'director' step: Claude looks at the reference photos and writes an exact vehicle description.

A precise description (make/model if visible, color, finish, wheels, lights, decals) is the single biggest
lever for keeping the generated vehicle faithful across shots.
"""

from __future__ import annotations

import base64
import mimetypes
import os
from pathlib import Path

MAX_IMAGES = 6
MAX_BYTES = 4_500_000

SYSTEM = (
    "You are a precise automotive art director preparing prompts for a photorealistic AI video model. "
    "Describe only what is visible. Never invent details."
)

INSTRUCTION = (
    "These photos all show the same {noun}. Write ONE English noun phrase (max 60 words) that identifies it "
    "precisely for a video model: make and model only if you are confident, body style, exact paint color and "
    "finish (matte, gloss, metallic, satin), wheel design and color, light signature, notable details such as "
    "calipers, wing, exhaust, livery or decals. No sentences, no preamble, no quotes. Example: "
    "matte black Porsche 911 Turbo S (992) with satin black multi-spoke wheels, yellow brake calipers, "
    "full-width red LED tail light bar and a fixed rear wing"
)


def _shrink(path: Path) -> bytes | None:
    try:
        from io import BytesIO

        from PIL import Image  # optional dependency
    except ImportError:
        return None
    img = Image.open(path).convert("RGB")
    img.thumbnail((1600, 1600))
    buf = BytesIO()
    img.save(buf, "JPEG", quality=88)
    return buf.getvalue()


def _image_block(path: Path) -> dict | None:
    data = path.read_bytes()
    media = mimetypes.guess_type(path.name)[0] or "image/jpeg"
    if len(data) > MAX_BYTES:
        data = _shrink(path)
        if not data:
            return None
        media = "image/jpeg"
    return {"type": "image", "source": {"type": "base64", "media_type": media, "data": base64.b64encode(data).decode()}}


def describe_vehicle(references: list[Path], noun: str, model: str) -> str:
    if not os.getenv("ANTHROPIC_API_KEY"):
        raise RuntimeError("ANTHROPIC_API_KEY no está definida")
    import anthropic

    blocks = [b for b in (_image_block(p) for p in references[:MAX_IMAGES]) if b]
    if not blocks:
        raise RuntimeError("No pude leer ninguna foto de referencia (¿más de 4.5 MB sin Pillow instalado?)")
    client = anthropic.Anthropic()
    msg = client.messages.create(
        model=model,
        max_tokens=200,
        system=SYSTEM,
        messages=[{"role": "user", "content": [*blocks, {"type": "text", "text": INSTRUCTION.format(noun=noun)}]}],
    )
    text = "".join(getattr(b, "text", "") for b in msg.content).strip().strip("'\"")
    return " ".join(text.split())
