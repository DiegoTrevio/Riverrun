"""Turns (vehicle + style + shot + project overrides) into a director-style prompt and a model payload.

Prompt order follows what video models obey best:
  references -> subject -> action -> camera -> environment/light -> look -> physics -> realism -> constraints
One action and one camera move per shot.
"""

from __future__ import annotations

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
    """style[key], overridable per subject type or category via style[f'{key}_overrides']."""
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
    line = f"The hero subject is the exact {subject} shown in the reference images."
    if v.get("rider"):
        rider = _clean(v.get("rider_description")) or "a rider in full protective gear and a helmet"
        line += f" It is ridden by {rider}."
    return line


def video_tags(project: Project, count: int) -> list[str]:
    syntax = project.settings.get("video_reference_syntax", "@Video{n}")
    return [syntax.format(n=i) for i in range(1, count + 1)]


def build_prompt(
    project: Project,
    shot: dict,
    description: str,
    n_refs: int,
    has_keyframe: bool = False,
    n_videos: int = 0,
    video_mode: str = "motion",   # "motion" = copy camera move of a reference clip; "draft" = re-render approved draft
    fix_hint: str = "",
) -> str:
    style = project.style
    settings = project.settings
    noun = noun_of(project)

    if has_keyframe:
        kf_tag = reference_tags(project, 1)[0]
        tags = reference_tags(project, n_refs, start=2)
        refs = (
            f"{kf_tag} is the opening frame and composition of this shot. "
            f"{', '.join(tags)} show the exact {noun} from several angles; match it precisely."
        )
    else:
        tags = reference_tags(project, n_refs)
        refs = f"Use {', '.join(tags)} as the exact visual reference for the {noun}; match it precisely."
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

    # (label, text, priority) — lower priority is dropped first if the prompt is too long for the model
    sections: list[tuple[str, str, int]] = [
        ("", refs, 9),
        ("", subject_line(project, description), 9),
        ("Action", pick(project, shot.get("action")), 9),
        ("Camera", pick(project, shot.get("camera")), 9),
        ("Setting", environment_for(project), 8),
        ("Lighting", style_value(project, "light"), 7),
        ("Look", _clean(f"{style.get('camera_look', '')} {style.get('grade', '')}"), 4),
        ("Physics", _clean(project.vehicle.get("physics")), 6),
        ("Realism", _clean(settings.get("realism")), 5),
    ]
    if project.fmt.get("audio") and project.vehicle.get("sound"):
        sections.append(("Sound", _clean(project.vehicle.get("sound")), 2))
    extra = _clean(f"{project.data.get('extra_prompt') or ''} {shot.get('extra') or ''}")
    if extra:
        sections.append(("Notes", extra, 8))
    if fix_hint:
        sections.append(("Important fix", _clean(fix_hint), 9))
    extra_c = _clean(project.vehicle.get("extra_constraints"))
    extra_c = extra_c[:1].upper() + extra_c[1:]
    constraints = fill(_clean(f"{settings.get('constraints') or ''} {extra_c}"), project)
    sections.append(("Constraints", constraints, 8))

    limit = int(project.model.get("prompt_max_chars", 4000))

    def sentence(text: str) -> str:
        return text if text.endswith((".", "!", "?")) else text + "."

    def render(parts):
        return " ".join(sentence(f"{label}: {text}" if label else text) for label, text, _ in parts if text)

    parts = list(sections)
    prompt = render(parts)
    while len(prompt) > limit:
        droppable = [p for p in parts if p[2] < 9]
        if not droppable:
            return prompt[:limit]
        parts.remove(min(droppable, key=lambda p: p[2]))
        prompt = render(parts)
    return prompt


def build_payload(
    project: Project,
    shot: dict,
    prompt: str,
    ref_urls: list[str],
    keyframe_url: str | None = None,
    video_urls: list[str] | None = None,
) -> dict:
    m = project.model
    fields = m.get("fields") or {}
    fmt = project.fmt
    payload: dict[str, Any] = {"prompt": prompt}

    refs = ([keyframe_url] if keyframe_url else []) + list(ref_urls)
    refs = refs[: int(m.get("max_refs", len(refs) or 1))]
    if refs:
        payload[m.get("refs_field", "image_urls")] = refs
    if video_urls and m.get("video_refs_field"):
        payload[m["video_refs_field"]] = list(video_urls)[: int(m.get("max_video_refs", len(video_urls)))]
    if keyframe_url and m.get("first_frame_field"):
        payload[m["first_frame_field"]] = keyframe_url

    duration = int(shot.get("duration", 5))
    duration = max(int(m.get("min_duration", duration)), min(int(m.get("max_duration", duration)), duration))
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
    style = project.style
    tags = reference_tags(project, n_refs)
    return " ".join(
        [
            f"Photorealistic film still. Use {', '.join(tags)} as the exact reference for the {noun_of(project)}; "
            "keep its shape, colors, materials and every detail identical.",
            subject_line(project, description),
            f"Moment: the first frame of this shot, {pick(project, shot.get('action'))}.",
            f"Framing: {pick(project, shot.get('camera'))}.",
            f"Setting: {environment_for(project)}.",
            f"Lighting: {style_value(project, 'light')}.",
            f"Look: {_clean(style.get('camera_look'))} {_clean(style.get('grade'))}.",
            "Real photograph, no CGI, no text, no logos added, no watermark.",
        ]
    )


def shot_cost(project: Project, shot: dict) -> float:
    m = project.model
    d = int(shot.get("duration", 5))
    d = max(int(m.get("min_duration", d)), min(int(m.get("max_duration", d)), d))
    return d * project.price_per_second


def estimate_cost(project: Project, takes: int | None = None, shots: list[dict] | None = None) -> float:
    """Cost of one pass (no QC retries)."""
    takes = takes or project.takes
    shots = shots if shots is not None else project.shots()
    total = sum(shot_cost(project, s) for s in shots) * takes
    kf = project.settings.get("keyframes") or {}
    if kf.get("enabled"):
        total += len(shots) * float(kf.get("price_per_image_usd", 0)) * takes
    return round(total, 2)
