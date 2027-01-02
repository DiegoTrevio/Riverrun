"""Turns (vehicle + style + shot + project overrides) into a director-style prompt and a model payload.

Prompt order follows what video models obey best:
  references -> subject -> action -> camera -> environment/light -> look -> physics -> realism -> constraints
One action and one camera move per shot.
"""

from __future__ import annotations

import re
from typing import Any

from .config import Project


def _clean(text: str | None) -> str:
    return " ".join(str(text or "").split())


class _Keep(dict):
    def __missing__(self, key):  # leave unknown {placeholders} untouched
        return "{" + key + "}"


def fill(text: str, project: Project | None) -> str:
    """Replace {noun}, {interaction}, {label}… in shot/style text with the subject profile's values."""
    if not project or "{" not in text:
        return text
    values = _Keep({k: _clean(v) for k, v in project.vehicle.items() if isinstance(v, (str, int, float))})
    try:
        return text.format_map(values)
    except (ValueError, IndexError):
        return text


def pick_for_type(value: Any, subject_type: str, category: str | None = None, project: Project | None = None) -> str:
    """`action`/`camera` can be a string or a dict keyed by subject type, then category, then 'default'."""
    if isinstance(value, dict):
        value = value.get(subject_type) or (value.get(category) if category else None) or value.get("default") or ""
    return fill(_clean(value), project)


def pick(project: Project, value: Any) -> str:
    return pick_for_type(value, project.subject_type, project.category, project)


def reference_tags(project: Project, count: int, start: int = 1) -> list[str]:
    syntax = project.settings.get("reference_syntax", "@Image{n}")
    return [syntax.format(n=i) for i in range(start, start + count)]


def style_value(project: Project, key: str) -> str:
    """style[key], overridable per subject type or category via style[f'{key}_overrides'].

    The client's brief wins for setting and light (brief.direction_of), except in jobs with their own style_override."""
    if key in ("environment", "light"):
        from .brief import direction_of

        wanted = direction_of(project).get(key)
        if wanted:
            return fill(_clean(wanted), project)
    style = project.style
    overrides = style.get(f"{key}_overrides") or {}
    value = overrides.get(project.subject_type) or overrides.get(project.category) or style.get(key)
    return fill(_clean(value), project)


def environment_for(project: Project) -> str:
    return style_value(project, "environment")


def noun_of(project: Project) -> str:
    return project.vehicle.get("noun") or ("vehicle" if project.category == "vehicle" else "product")


def subject_line(project: Project, description: str) -> str:
    v = project.vehicle
    noun = noun_of(project)
    desc = _clean(description)
    subject = f"{desc} ({noun})" if desc and noun.lower() not in desc.lower() else (desc or noun)
    where = "opening frame" if project.model.get("input") == "image" else "reference images"
    line = f"The hero subject is the exact {subject} shown in the {where}."
    if v.get("rider"):
        rider = _clean(v.get("rider_description")) or "a rider in full protective gear and a helmet"
        line += f" It is ridden by {rider}."
    return line


def video_tags(project: Project, count: int) -> list[str]:
    syntax = project.settings.get("video_reference_syntax", "@Video{n}")
    return [syntax.format(n=i) for i in range(1, count + 1)]



def art_direction(project: Project) -> str:
    """Mood, props and palette from the client's brief ('' without a brief)."""
    from .brief import art_direction_text, direction_of

    return fill(_clean(art_direction_text(direction_of(project))), project)


# Words (English prompts and Spanish briefs) that mean the piece shows a person or part of one.
_PEOPLE = re.compile(
    r"\b(hands?|fingers?|wrists?|person|people|presenter|wom[ae]n|m[ae]n|girls?|boys?|child(ren)?|kids?|family|"
    r"someone|customers?|riders?|drivers?|(her|his|their|smiling) faces?|(on|bare) (a |her |his |the )?(foot|feet)|"
    r"lower legs?|worn (on|by)|wearing|manos?|personas?|mujer(es)?|hombres?|niñ[oa]s?|familias?|clientes?|gente|pareja|"
    r"mamá|papá|rostros?)\b", re.I)
# What looks like a person but is not: «no faces», «sin personas», a watch's hands, hand-stitched, man-made.
_NO_PEOPLE = re.compile(
    r"\b(no|without|sin|ningun[ao]?) ((any|visible) )?(faces?|people|persons?|hands?|personas?|gente|manos?|rostros?)\b|"
    r"\b(seconds?|minutes?|hours?|clock|watch|sweep) hands?\b|\b(hand|man|family)-\w+|\bfamily (room|size|car)\b|"
    r"\b(hecho|hecha|cosid[oa]|pintad[oa]|tejid[oa])s? a mano\b|\bsegunda mano\b", re.I)


def people_text(project: Project, *texts: str) -> str:
    """How real people and hands look, only when one of `texts` shows them ('' otherwise or in a drawn style)."""
    from . import looks

    shown = _NO_PEOPLE.sub(" ", " ".join(t for t in texts if t))
    if not looks.is_real(project) or not _PEOPLE.search(shown):
        return ""
    return _clean(project.settings.get("realism_people"))


def anti_ai(project: Project, still: bool = False) -> str:
    """What keeps a piece from looking AI-made: a list of exclusions for video, positive wording for stills."""
    from . import looks

    key = "anti_ai_photo" if still else "anti_ai_look"
    return looks.text(project, "avoid", _clean(project.settings.get(key)))


def fit_sections(sections: list[tuple[str, str, float]], limit: int) -> str:
    """Joins (label, text, priority) sections; while the prompt is longer than `limit`, the lowest priority goes first.

    Priority 9 is never dropped. If only those are left and they still do not fit, the middle is cut and the last one
    reaches the model whole (photos and scenes end with their constraints: no text, no people, no extra product…)."""
    def sentence(label: str, text: str) -> str:
        line = f"{label}: {text}" if label else text
        return line if line.endswith((".", "!", "?")) else line + "."

    parts = [p for p in sections if p[1]]
    while True:
        lines = [sentence(label, text) for label, text, _ in parts]
        prompt = " ".join(lines)
        droppable = [p for p in parts if p[2] < 9]
        if len(prompt) <= limit:
            return prompt
        if not droppable:
            break
        parts.remove(min(droppable, key=lambda p: p[2]))
    room = limit - len(lines[-1]) - 1
    if room <= 0:
        return prompt[:limit]
    return f"{' '.join(lines[:-1])[:room].rstrip()} {lines[-1]}"


def truth_rule(project: Project) -> str:
    """settings.truth_rule with the product's noun: nothing the customer could believe they are buying is invented."""
    return fill(_clean(project.settings.get("truth_rule")), project)


def constraints_for(project: Project, extra: str = "", still: bool = False, with_anti_ai: bool = True) -> str:
    """Global constraints + profile constraints + what the brief says to avoid + what keeps it from looking AI-made
    (`with_anti_ai=False` when the caller sends that part on its own, with its own priority)."""
    from .brief import direction_of

    from . import looks

    settings = project.settings
    extra_c = _clean(project.vehicle.get("extra_constraints"))
    extra_c = extra_c[:1].upper() + extra_c[1:]
    avoid = _clean(direction_of(project).get("avoid"))
    # Estilo dibujado: el producto se reconoce pero va dibujado (no «mismos materiales»); lo que delata un mal render
    # de ese estilo reemplaza a la lista anti-«look de IA» de la foto real.
    base = looks.text(project, "constraints", settings.get("constraints") or "")
    parts = [base, _clean(settings.get("truth_rule")), extra_c, anti_ai(project, still) if with_anti_ai else "",
             f"Avoid: {avoid.rstrip('.')}." if avoid else "", extra]
    return fill(_clean(" ".join(p for p in parts if p)), project)


def camera_spec(project: Project, job: dict) -> str:
    """Real-camera language for a still (lens, aperture, light setup): per job `lens`, else settings.photo_camera."""
    return pick(project, job.get("lens")) or _clean(project.settings.get("photo_camera"))


def look_of(project: Project, still: bool = False) -> str:
    """camera_look + grade of the style as two clean sentences (never 'precision rich deep blacks').

    A photo has its own lens (camera_spec or the product photo's camera), so the style's cinema lens is left out. When
    the client's brief already sets the light or the mood, the style's color grade is left out too: a sunny terrace
    graded in «desaturated teal, deep blacks» is what makes an image look fake."""
    from .brief import direction_of

    style, wanted = project.style, direction_of(project)
    parts = ["" if still else _clean(style.get("camera_look")),
             "" if wanted.get("light") or wanted.get("mood") else _clean(style.get("grade"))]
    parts = [x.rstrip(" .,;") for x in parts if x]
    return ". ".join(x[:1].upper() + x[1:] for x in parts)


def physics_for(project: Project, shot: dict | None = None, still: bool = False) -> str:
    """Material physics always; motion physics (drift, splash, lean…) only for shots that move the subject.

    Mixing motion physics into a static shot contradicts its action and is a classic source of AI artifacts
    (a rider that appears, a splash from nowhere). Profiles without physics_motion keep their old behavior."""
    base = _clean(project.vehicle.get("physics"))
    motion = _clean(project.vehicle.get("physics_motion"))
    if still or not motion:
        return base
    moving = (shot or {}).get("motion", project.category == "vehicle")
    if isinstance(moving, dict):
        moving = pick_for_type(moving, project.subject_type, project.category, project)
    return f"{base} {motion}".strip() if moving else base

def _style_section(project: Project) -> tuple[str, str, int]:
    """Realismo (estilo realista) o el estilo elegido. El estilo dibujado nunca se recorta: es lo que hace que todas
    las tomas se vean iguales."""
    from . import looks

    if looks.is_real(project):
        return ("Realism", _clean(project.settings.get("realism")), 5)
    return ("Style", looks.text(project, "video"), 9)


def build_prompt(
    project: Project,
    shot: dict,
    description: str,
    n_refs: int,
    has_keyframe: bool = False,
    n_videos: int = 0,
    video_mode: str = "motion",   # "motion" = copy camera move of a reference clip; "draft" = re-render approved draft
    fix_hint: str = "",
    has_end_frame: bool = False,  # ancla doble: el último cuadro también es el producto real (vidios/anchors.py)
) -> str:
    settings = project.settings
    noun = noun_of(project)

    if project.model.get("input") == "image":
        # image-to-video: the model only sees the opening frame (the REAL product already composited in it)
        refs = (f"Animate the provided opening frame. The {noun} in it is the real product: keep its exact shape, "
                "proportions, colors, materials, labels and printed text in every frame; never redesign, replace "
                "or duplicate it.")
    elif has_keyframe:
        kf_tag = reference_tags(project, 1)[0]
        tags = reference_tags(project, n_refs, start=2)
        refs = (
            f"{kf_tag} is the opening frame and composition of this shot. "
            f"{', '.join(tags)} show the exact {noun} from several angles; match it precisely."
        )
    else:
        tags = reference_tags(project, n_refs)
        refs = f"Use {', '.join(tags)} as the exact visual reference for the {noun}; match it precisely."
    if has_end_frame:
        refs += (f" The provided last frame is exactly where this shot ends: the camera arrives at it smoothly and the "
                 f"{noun} looks identical at the start, during and at the end of the shot.")
    if n_videos:
        vt = ", ".join(video_tags(project, n_videos))
        if video_mode == "draft":
            refs += (
                f" {vt} is an approved low-resolution draft of this exact shot: keep its camera movement, timing, "
                "composition and action, and render it at full quality with finer detail."
            )
        else:
            refs += (
                f" Match the camera movement, framing and pacing of {vt}, but do not copy its subject, people, "
                "text or logos."
            )

    from . import looks

    core = _clean(settings.get("realism_core")) if looks.is_real(project) else ""
    # (label, text, priority) — lower priority is dropped first if the prompt is too long for the model
    sections: list[tuple[str, str, float]] = [
        ("", core, 8.7),
        ("", refs, 9),
        ("", subject_line(project, description), 9),
        ("Action", pick(project, shot.get("action")), 9),
        ("Camera", pick(project, shot.get("camera")), 9),
        ("Setting", environment_for(project), 8),
        ("Lighting", style_value(project, "light"), 7),
        ("Art direction", art_direction(project), 8),
        ("Look", look_of(project), 4),
        ("Physics", physics_for(project, shot), 6),
        _style_section(project),
        ("People", people_text(project, pick(project, shot.get("action")), pick(project, shot.get("camera")),
                               str(shot.get("extra") or ""), str(project.data.get("extra_prompt") or ""),
                               art_direction(project)), 7),
    ]
    if project.fmt.get("audio") and project.vehicle.get("sound"):
        sections.append(("Sound", _clean(project.vehicle.get("sound")), 2))
    extra = _clean(f"{project.data.get('extra_prompt') or ''} {shot.get('extra') or ''}")
    if extra:
        sections.append(("Notes", extra, 8))
    if fix_hint:
        sections.append(("Important fix", _clean(fix_hint), 9))
    safe = settings.get("safe_motion") or {}
    if project.tier_cfg.get("safe_motion") and safe.get("constraint"):
        from .anchors import can_orbit

        if not can_orbit(project, safe):
            sections.append(("Product", _clean(fill(str(safe["constraint"]), project)), 9))
    sections.append(("", anti_ai(project), 6))
    sections.append(("Constraints", constraints_for(project, with_anti_ai=False), 8.5))
    return fit_sections(sections, int(project.model.get("prompt_max_chars", 4000)))


def build_payload(
    project: Project,
    shot: dict,
    prompt: str,
    ref_urls: list[str],
    keyframe_url: str | None = None,
    video_urls: list[str] | None = None,
    end_keyframe_url: str | None = None,
) -> dict:
    m = project.model
    fields = m.get("fields") or {}
    fmt = project.fmt
    payload: dict[str, Any] = {"prompt": adapt_tags(prompt, m)}

    refs = ([keyframe_url] if keyframe_url else []) + list(ref_urls)
    refs = refs[: int(m.get("max_refs", len(refs) or 1))]
    if refs:
        payload[m.get("refs_field", "image_urls")] = refs
    if video_urls and m.get("video_refs_field"):
        payload[m["video_refs_field"]] = list(video_urls)[: int(m.get("max_video_refs", len(video_urls)))]
    if keyframe_url and m.get("first_frame_field"):
        payload[m["first_frame_field"]] = keyframe_url
    if end_keyframe_url and m.get("last_frame_field"):
        payload[m["last_frame_field"]] = end_keyframe_url

    duration = shot_duration(m, shot)
    if fields.get("duration"):
        payload[fields["duration"]] = duration
    if fields.get("aspect_ratio"):
        payload[fields["aspect_ratio"]] = fmt["aspect_ratio"]
    if fields.get("resolution") and fmt.get("resolution"):
        payload[fields["resolution"]] = fmt["resolution"]
    if fields.get("audio"):
        on = bool(fmt.get("audio", True))
        values = m.get("audio_values")
        payload[fields["audio"]] = (values[0] if on else values[1]) if values else on

    payload.update(m.get("defaults") or {})
    payload.update(project.data.get("model_args") or {})   # project-wide raw overrides
    payload.update(shot.get("model_args") or {})           # per-shot raw overrides
    return payload


def build_keyframe_prompt(project: Project, shot: dict, description: str, n_refs: int) -> str:
    """Still-image prompt for the optional keyframe step: the first frame of the shot."""
    from . import looks

    tags = reference_tags(project, n_refs)
    art = art_direction(project)
    real = looks.is_real(project)
    lines = [
        f"{looks.adjective(project)} film still. Use {', '.join(tags)} as the exact reference for the {noun_of(project)}; "
        "keep its shape, colors, materials and every detail identical.",
        subject_line(project, description),
        f"Moment: the first frame of this shot, {pick(project, shot.get('action'))}.",
        f"Framing: {pick(project, shot.get('camera'))}.",
        f"Setting: {environment_for(project)}.",
        f"Lighting: {style_value(project, 'light')}.",
        f"Art direction: {art}." if art else "",
        f"Look: {look_of(project, still=True)}." if look_of(project, still=True) else "",
        people_text(project, pick(project, shot.get("action"))),
        ("Real photograph, no CGI, no text, no logos added, no watermark." if real
         else f"{looks.text(project, 'photo')} No text, no logos added, no watermark."),
    ]
    return " ".join(x for x in lines if x)


def shot_duration(model: dict, shot: dict) -> int:
    """The shot's duration as the model allows it: a fixed list (Hailuo 6|10) → closest value; a range → clamped."""
    d = int(shot.get("duration", 5))
    allowed = [int(x) for x in model.get("durations") or []]
    if allowed:
        return min(allowed, key=lambda a: (abs(a - d), a))
    return max(int(model.get("min_duration", d)), min(int(model.get("max_duration", d)), d))


def first_frame_needed(project: Project) -> bool:
    """Image-to-video models always start from a keyframe; reference models only if keyframes are enabled."""
    return (project.model.get("input") == "image" or bool(project.tier_cfg.get("first_frame"))
            or bool((project.settings.get("keyframes") or {}).get("enabled")))


def composite_first_frame(project: Project) -> bool:
    """El primer cuadro es tu producto real pegado en una escena (no lo dibuja la IA).

    Con un estilo dibujado (animación, caricatura…) nunca: una foto pegada en una caricatura rompe el estilo, así que el
    primer cuadro lo dibuja la IA en ese estilo con tus fotos como referencia (keyframes.model_path)."""
    from . import looks

    if not first_frame_needed(project) or not looks.is_real(project):
        return False
    return ((project.settings.get("keyframes") or {}).get("mode", "composite") == "composite"
            or project.model.get("input") == "image" or bool(project.tier_cfg.get("first_frame")))


def keyframe_cost(project: Project) -> float:
    kf = project.settings.get("keyframes") or {}
    from . import looks

    if composite_first_frame(project) or (kf.get("mode", "composite") == "composite" and looks.is_real(project)):
        return float(scene_model(project)[1].get("price_per_image_usd", 0))
    return float(kf.get("price_per_image_usd", 0))


def shot_cost(project: Project, shot: dict) -> float:
    return shot_duration(project.model, shot) * project.price_per_second


def estimate_cost(project: Project, takes: int | None = None, shots: list[dict] | None = None) -> float:
    """Cost of one pass (no QC retries), including the first frames of image-to-video shots."""
    takes = takes or project.takes
    shots = shots if shots is not None else project.shots()
    total = sum(shot_cost(project, s) for s in shots) * takes
    if first_frame_needed(project):
        total += len(shots) * keyframe_cost(project) * takes
    return round(total, 2)


# ============================================================================ still images
def image_model(project: Project, key: str | None = None) -> tuple[str, dict]:
    """Resolve the image model (project 'image_model' > settings default)."""
    from .config import ConfigError

    models = project.settings.get("image_models") or {}
    key = key or project.data.get("image_model") or project.settings.get("default_image_model")
    if key not in models:
        raise ConfigError(f"Modelo de imagen '{key}' no está en settings.image_models. Opciones: {', '.join(models)}")
    return key, models[key]


def _with_style(project: Project, style_name: str | None) -> Project:
    if not style_name:
        return project
    from dataclasses import replace

    from .config import load_named

    # a job with its own look (catalog on a clean background, a poster style) ignores the client's brief
    return replace(project, style=load_named("styles", style_name, project.dir),
                   data={**project.data, "_no_direction": True})


def build_image_prompt(
    project: Project,
    shot: dict,
    description: str,
    n_refs: int,
    layout: str = "",
    fix_hint: str = "",
    model_cfg: dict | None = None,
) -> str:
    """Prompt for a photorealistic still: same subject/style system as the videos, photographed instead of filmed."""
    p = _with_style(project, shot.get("style_override"))
    noun = noun_of(p)
    syntax = (model_cfg or {}).get("reference_syntax") or p.settings.get("reference_syntax", "@Image{n}")
    tags = ", ".join(syntax.format(n=i) for i in range(1, n_refs + 1))
    scene = pick(p, shot.get("scene"))
    from . import looks

    realism = looks.text(p, "photo", _clean(p.settings.get("realism_photo")) or (
        "Photorealistic high-end commercial product photograph, shot on a real camera, not CGI, not a render."))
    parts: list[tuple[str, str, float]] = [
        ("", realism, 9),
        ("", f"Use {tags} as the exact visual reference for the {noun}; reproduce it faithfully." if n_refs else "", 9),
        ("", subject_line(p, description), 9),
        ("Composition", pick(p, shot.get("framing")), 9),
        ("Scene", scene, 9),
        ("Layout", fill(_clean(layout), p), 9),
        ("Camera", camera_spec(p, shot), 6),
        ("Setting", environment_for(p), 7),
        ("Lighting", style_value(p, "light"), 7),
        ("Art direction", art_direction(p), 8),
        ("Look", look_of(p, still=True), 4),
        ("Materials", physics_for(p, shot, still=True), 5),
        ("Notes", _clean(f"{p.data.get('extra_prompt') or ''} {shot.get('extra') or ''}"), 8),
        ("People", people_text(p, scene, pick(p, shot.get("framing")), str(shot.get("extra") or ""),
                               str(p.data.get("extra_prompt") or ""), art_direction(p), fix_hint), 8),
        ("Important fix", _clean(fix_hint), 9),
    ]
    constraints = constraints_for(p, "The image contains no added text, letters, captions or watermarks beyond what "
                                     "is printed on the real product.", still=True)
    parts.append(("Constraints", constraints, 9))

    return fit_sections(parts, int((model_cfg or {}).get("prompt_max_chars", 3000)))


def build_image_payload(project: Project, model_cfg: dict, prompt: str, ref_urls: list[str],
                        aspect_ratio: str, resolution: str | None = None) -> dict:
    fields = model_cfg.get("fields") or {}
    payload: dict[str, Any] = {"prompt": prompt}
    max_refs = int(model_cfg.get("max_refs", len(ref_urls) or 1))
    refs = list(ref_urls)[:max_refs] if max_refs > 0 else []
    if refs:
        payload[model_cfg.get("refs_field", "image_urls")] = refs
    supported = model_cfg.get("aspect_ratios") or []
    if fields.get("aspect_ratio"):
        if supported and aspect_ratio not in supported:
            aspect_ratio = _closest_ratio(aspect_ratio, supported)
        payload[fields["aspect_ratio"]] = aspect_ratio
    if fields.get("resolution"):
        payload[fields["resolution"]] = pick_resolution(model_cfg, resolution or (project.settings.get("images") or {}).get("resolution"))
    if fields.get("num_images"):
        payload[fields["num_images"]] = 1
    if model_cfg.get("brand_colors_field"):
        palette = brand_palette(project, int(model_cfg.get("max_brand_colors", 5)))
        if palette:
            payload[model_cfg["brand_colors_field"]] = [{"rgb": list(c)} for c in palette]
    payload.update(model_cfg.get("defaults") or {})
    payload.update(project.data.get("image_model_args") or {})
    return payload


_HEX = re.compile(r"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")


def brand_palette(project: Project, limit: int = 5) -> list[tuple[int, int, int]]:
    """The brand's own colors (brand.colors, #RRGGBB) as RGB, without repeats; empty if the brand has none."""
    colors = ((project.data.get("brand") or {}).get("colors") or {})
    out: list[tuple[int, int, int]] = []
    for value in colors.values() if isinstance(colors, dict) else colors:
        m = _HEX.match(str(value or "").strip())
        if not m:
            continue
        c = m.group(1) if len(m.group(1)) == 6 else "".join(ch * 2 for ch in m.group(1))
        rgb = (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))
        if rgb not in out:
            out.append(rgb)
        if len(out) >= limit:
            break
    return out


def pick_resolution(model_cfg: dict, wanted: str | None) -> str | None:
    """The model's own spelling of the wanted tier ("2K" → "2k"), else its default, else its best."""
    allowed = [str(r) for r in model_cfg.get("resolutions") or []]
    if not allowed:
        return wanted
    if wanted:
        for r in allowed:
            if r.lower() == str(wanted).lower():
                return r
    default = model_cfg.get("default_resolution")
    return str(default) if default in allowed else allowed[-1]


_IMAGE_TAG = re.compile(r"@Image(\d+)")
_VIDEO_TAG = re.compile(r"@Video(\d+)")


def adapt_tags(prompt: str, model_cfg: dict) -> str:
    """@Image1 / @Video1 → the model's own citation syntax (Cinema Studio uses <<<image_1>>>); unchanged otherwise."""
    img, vid = model_cfg.get("reference_syntax"), model_cfg.get("video_reference_syntax")
    if img:
        prompt = _IMAGE_TAG.sub(lambda m: img.format(n=int(m.group(1))), prompt)
    if vid:
        prompt = _VIDEO_TAG.sub(lambda m: vid.format(n=int(m.group(1))), prompt)
    return prompt


def cine_controls(model_cfg: dict, chosen: dict | None) -> dict:
    """Riverrun's names (camara, lente, luz…) → the model's fields, checked against the values the model accepts.

    Raises ConfigError with a message for the business when a value is not allowed or the model has no controls."""
    from .config import ConfigError

    chosen = {k: v for k, v in (chosen or {}).items() if v}
    if not chosen:
        return {}
    controls = model_cfg.get("controls") or {}
    out = {}
    for name, value in chosen.items():
        spec = controls.get(name)
        if not spec:
            raise ConfigError(f"{name}: este modelo no tiene ese control de cine")
        if value not in (spec.get("values") or []):
            raise ConfigError(f"{name}: usa uno de {', '.join(spec.get('values') or [])}")
        out[spec["field"]] = value
    return out


def validate_payload(model_key: str, model_cfg: dict, payload: dict) -> None:
    """Check a payload against the model's documented schema BEFORE sending it (no spend, clear message).

    Many Higgsfield endpoints set additionalProperties: false, so one unknown field fails the whole request."""
    from .config import ConfigError

    problems = []
    allowed = model_cfg.get("allowed_fields")
    if allowed:
        extra = sorted(set(payload) - set(allowed))
        if extra:
            problems.append(f"campos que el modelo no acepta: {', '.join(extra)}")
    if not str(payload.get("prompt") or "").strip():
        problems.append("prompt vacío")
    limit = model_cfg.get("prompt_max_chars")
    if limit and len(str(payload.get("prompt", ""))) > int(limit):
        problems.append(f"prompt de {len(payload['prompt'])} caracteres (máximo {limit})")
    if model_cfg.get("input") == "image" and not payload.get(model_cfg.get("first_frame_field", "image_url")):
        problems.append("falta el primer cuadro (modelo de imagen a video)")
    refs = payload.get(model_cfg.get("refs_field", "image_urls")) or []
    if len(refs) < int(model_cfg.get("min_refs", 0)):
        problems.append(f"necesita al menos {model_cfg['min_refs']} foto(s) de referencia")
    if model_cfg.get("max_refs") is not None and len(refs) > int(model_cfg["max_refs"]):
        problems.append(f"{len(refs)} referencias (máximo {model_cfg['max_refs']})")
    fields = model_cfg.get("fields") or {}
    checks = (("aspect_ratio", "aspect_ratios"), ("resolution", "resolutions"))
    for concept, key in checks:
        f, opts = fields.get(concept), [str(o) for o in model_cfg.get(key) or []]
        if f and f in payload and opts and str(payload[f]) not in opts:
            problems.append(f"{f}={payload[f]} no es válido (opciones: {', '.join(opts)})")
    dur_field = fields.get("duration")
    if dur_field and dur_field in payload and model_cfg.get("durations"):
        if int(payload[dur_field]) not in [int(x) for x in model_cfg["durations"]]:
            problems.append(f"duración {payload[dur_field]} s no permitida (solo {model_cfg['durations']})")
    elif dur_field and dur_field in payload:
        lo, hi = model_cfg.get("min_duration"), model_cfg.get("max_duration")
        if (lo is not None and payload[dur_field] < lo) or (hi is not None and payload[dur_field] > hi):
            problems.append(f"duración {payload[dur_field]} s fuera de rango ({lo}–{hi} s)")
    if problems:
        raise ConfigError(f"El pedido para {model_key} ({model_cfg.get('path')}) no pasaría en Higgsfield: "
                          + "; ".join(problems) + ". Corrígelo en config/settings.yaml (no se gastó nada).")


def _ratio(r: str) -> float:
    w, h = (float(x) for x in r.split(":"))
    return w / h


def _closest_ratio(wanted: str, options: list[str]) -> str:
    target = _ratio(wanted)
    return min(options, key=lambda o: abs(_ratio(o) - target))


def scene_model(project: Project) -> tuple[str, dict]:
    """Model for EMPTY scenes in faithful mode (text-to-image; the real product is composited afterwards)."""
    key = project.data.get("scene_model") or project.settings.get("default_scene_model")
    return image_model(project, key)


def _placement_text(box: list[float] | None, anchor: str = "bottom") -> str:
    if not box:
        return "the center of the frame"
    x, y, w, h = box
    cx, bottom = round((x + w / 2) * 100), round((y + h) * 100)
    if anchor == "center":
        return f"an area centered at {cx}% from the left and {round((y + h / 2) * 100)}% from the top"
    return (f"a flat surface whose front edge is at about {bottom}% of the frame height, centered at {cx}% from "
            f"the left, with empty space above it up to {round(y * 100)}% of the height")


def build_scene_prompt(project: Project, job: dict, layout: str = "", fix_hint: str = "",
                       model_cfg: dict | None = None) -> str:
    """Prompt for an EMPTY scene: same style/lighting as everything else, with clear room where the real product goes."""
    from .brief import direction_of

    p = _with_style(project, job.get("style_override"))
    noun = noun_of(p)
    default_empty = ("an empty pedestal or surface prepared for a product shot, nothing standing on it"
                     if p.category == "product" else "an empty stretch of ground where a vehicle will be placed")
    bare = job.get("mode") == "scene"            # a notice or a vacancy: no product will be placed on it
    empty = pick(p, job.get("scene") if bare else job.get("empty_scene")) or default_empty
    from . import looks

    real = looks.is_real(p)
    view = job.get("view") or {}
    art = art_direction(p)
    avoid = _clean(direction_of(p).get("avoid")).rstrip(".")
    # (label, text, priority): with a short prompt limit (Z-Image 800, Ideogram 2048) the look goes first; the clear
    # product area and the "no product, no people, no text" rules always arrive (fit_sections).
    sections: list[tuple[str, str, float]] = [
        ("", ((f"{'Photorealistic photograph' if real else looks.adjective(p) + ' image'} of an EMPTY place, used as a "
               f"clean background{', shot on a real camera, not CGI' if real else ''}") if bare else
              "Photorealistic photograph of an EMPTY scene prepared for product photography, shot on a real camera, not "
              "CGI" if real else f"{looks.adjective(p)} image of an EMPTY scene prepared for a product shot"), 9),
        ("", looks.text(p, "scene", _clean(p.settings.get("realism_scene"))), 6 if real else 9),
        ("Scene", empty, 9),
        ("", "" if bare else
             (f"Leave {_placement_text(job.get('product_box'), job.get('anchor', 'bottom'))} completely clear: no product "
              f"there, the real {noun} will be placed in that spot later, so the surface, perspective and light must suit "
              f"a {noun}"), 9),
        ("Composition", pick(p, job.get("framing")), 7),
        ("Layout", fill(_clean(layout), p), 8),
        # a notice's own place wins over the style's studio, unless the client's brief asks for another one
        ("Setting", "" if job.get("own_scene") and not direction_of(p).get("environment") else environment_for(p), 8),
        ("Camera", (f"match the product photo exactly ({_clean(view.get('camera'))}); the floor and horizon must be seen "
                    "from that same height, angle and lens so the product sits on it naturally"
                    if view.get("camera") else ""), 8),
        ("Camera and lens", "" if view.get("camera") else camera_spec(p, job), 5),
        ("Lighting", style_value(p, "light"), 8),
        ("Art direction", f"{art}; keep every prop out of the clear product area" if art else "", 8.5),
        ("", (f"The key light must come from the same direction as on the product photo ({_clean(view.get('light'))}), so "
              "shadows on the floor fall the same way" if view.get("light") else ""), 8),
        ("Look", look_of(p, still=True), 3),
        ("Notes", _clean(job.get("extra")), 7),
        ("Edit request", _clean(job.get("edit")), 9),
        ("Important fix", _clean(fix_hint), 9),
        ("", anti_ai(p, still=True), 4),
        # one section, the last: what must not appear, in general and for this client, always arrives whole
        ("Constraints", (f"no {noun}, no products, no packaging, no vehicles, no people, no hands, no text, no letters, no "
                         "logos, no watermarks; "
                         + ("a believable real location with natural perspective" if real
                            else "a believable place drawn in that same style, with clear perspective")
                         + (f". Avoid: {avoid}" if avoid else "")), 9),
    ]
    return fit_sections(sections, int((model_cfg or {}).get("prompt_max_chars", 3000)))


def image_cost(model_cfg: dict, count: int) -> float:
    return round(float(model_cfg.get("price_per_image_usd", 0)) * count, 4)
