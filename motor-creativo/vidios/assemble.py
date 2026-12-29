"""Final edit with ffmpeg: normalize clips, crossfade, mix engine audio + music, optional title/outro text."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from .config import Project

SIZES = {  # (aspect, resolution) -> (w, h); falls back to 1080p for the aspect
    ("9:16", "1080p"): (1080, 1920), ("9:16", "720p"): (720, 1280), ("9:16", "480p"): (480, 854),
    ("16:9", "1080p"): (1920, 1080), ("16:9", "720p"): (1280, 720), ("16:9", "480p"): (854, 480),
    ("1:1", "1080p"): (1080, 1080), ("3:4", "1080p"): (1080, 1440), ("4:3", "1080p"): (1440, 1080),
    ("21:9", "1080p"): (2520, 1080),
}
FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
]


class AssembleError(RuntimeError):
    pass


def _bin(name: str) -> str:
    exe = shutil.which(name)
    if not exe:
        raise AssembleError(f"No encontré {name}. Instala ffmpeg (brew install ffmpeg / winget install ffmpeg).")
    return exe


def _run(cmd: list[str]):
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise AssembleError(f"ffmpeg falló:\n{proc.stderr[-2000:]}")


DEFAULT_FPS = 30


def frame_rate(text: str | None) -> int:
    """ffprobe's «24000/1001» → 24; 0 when unknown."""
    num, _, den = str(text or "").partition("/")
    try:
        return round(float(num) / float(den or 1))
    except (ValueError, ZeroDivisionError):
        return 0


def edit_fps(wanted, clips: list[Path]) -> int:
    """Frames per second of the edit: the asked number, or («auto»/empty) the one most clips already have.

    AI clips come at 24 fps; forcing them to 30 repeats one frame in four and the motion stutters. Networks take 24–60."""
    if wanted not in (None, "", "auto"):
        return int(wanted)
    rates = [r for r in (probe(c)["fps"] for c in clips) if 23 <= r <= 60]
    return max(rates, key=rates.count) if rates else DEFAULT_FPS


def probe(path: Path) -> dict:
    out = subprocess.run(
        [_bin("ffprobe"), "-v", "error", "-show_entries", "format=duration:stream=codec_type,avg_frame_rate", "-of", "json", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout
    data = json.loads(out)
    rate = next((s.get("avg_frame_rate") for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    return {
        "fps": frame_rate(rate),
        "duration": float(data["format"]["duration"]),
        "has_audio": any(s.get("codec_type") == "audio" for s in data.get("streams", [])),
    }


def target_size(project: Project) -> tuple[int, int]:
    fmt = project.fmt
    res = fmt.get("resolution") or "1080p"
    size = SIZES.get((fmt["aspect_ratio"], res)) or SIZES.get((fmt["aspect_ratio"], "1080p"))
    if not size:
        raise AssembleError(f"No sé qué tamaño usar para {fmt['aspect_ratio']}; agrega edit.size: [ancho, alto]")
    return size


def _font(edit: dict) -> str | None:
    if edit.get("font") and Path(edit["font"]).exists():
        return edit["font"]
    return next((f for f in FONT_CANDIDATES if Path(f).exists()), None)


def normalize(src: Path, dst: Path, w: int, h: int, fps: int, engine_volume: float):
    """Same size, fps, pixel format and a stereo 48k audio track (silent if the clip had none)."""
    info = probe(src)
    vf = f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},setsar=1,fps={fps},format=yuv420p"
    cmd = [_bin("ffmpeg"), "-y", "-i", str(src)]
    if info["has_audio"]:
        cmd += ["-vf", vf, "-af", f"volume={engine_volume},aformat=sample_rates=48000:channel_layouts=stereo"]
    else:
        cmd += ["-f", "lavfi", "-t", f"{info['duration']:.3f}", "-i", "anullsrc=r=48000:cl=stereo",
                "-vf", vf, "-map", "0:v", "-map", "1:a"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-c:a", "aac", "-b:a", "192k",
            "-shortest", str(dst)]
    _run(cmd)


def _fade_alpha(start: float, end: float) -> str:
    return (f"if(lt(t,{start:.2f}),0,if(lt(t,{start + 0.4:.2f}),(t-{start:.2f})/0.4,"
            f"if(lt(t,{end - 0.4:.2f}),1,if(lt(t,{end:.2f}),({end:.2f}-t)/0.4,0))))")


def assemble(project: Project, clips: list[Path], out: Path | None = None, log=print) -> Path:
    if not clips:
        raise AssembleError("No hay tomas terminadas para montar. Corre primero 'generar'.")
    edit = project.data.get("edit") or {}
    w, h = tuple(edit.get("size") or target_size(project))
    fps = edit_fps(edit.get("fps"), clips)
    xf = max(0.0, float(edit.get("crossfade", 0.25)))
    out = out or project.output_dir / "final.mp4"
    out.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        tmpd = Path(tmp)
        norm = []
        for i, c in enumerate(clips):
            log(f"  ⚙ normalizando {c.name}")
            dst = tmpd / f"n{i:02d}.mp4"
            normalize(c, dst, w, h, fps, float(edit.get("engine_volume", 0.6)))
            norm.append(dst)
        durations = [probe(p)["duration"] for p in norm]
        if xf > 0 and len(norm) > 1:
            xf = min(xf, min(durations) / 2)

        inputs: list[str] = []
        for p in norm:
            inputs += ["-i", str(p)]
        filters: list[str] = []

        # video + audio chain
        if len(norm) == 1:
            filters += ["[0:v]null[vc]", "[0:a]anull[ac]"]
            total = durations[0]
        elif xf > 0:
            vlast, alast, offset = "0:v", "0:a", 0.0
            for i in range(1, len(norm)):
                offset += durations[i - 1] - xf
                filters.append(f"[{vlast}][{i}:v]xfade=transition=fade:duration={xf:.3f}:offset={offset:.3f}[v{i}]")
                filters.append(f"[{alast}][{i}:a]acrossfade=d={xf:.3f}[a{i}]")
                vlast, alast = f"v{i}", f"a{i}"
            filters += [f"[{vlast}]null[vc]", f"[{alast}]anull[ac]"]
            total = sum(durations) - xf * (len(norm) - 1)
        else:
            pairs = "".join(f"[{i}:v][{i}:a]" for i in range(len(norm)))
            filters.append(f"{pairs}concat=n={len(norm)}:v=1:a=1[vc][ac]")
            total = sum(durations)
        vlast, alast = "vc", "ac"

        # text overlays (textfile avoids all escaping problems)
        texts = []
        if edit.get("title"):
            texts.append((edit["title"], 0.3, 0.3 + float(edit.get("title_seconds", 2.5))))
        if edit.get("outro_text"):
            texts.append((edit["outro_text"], max(0.0, total - 2.8), total))
        font = _font(edit)
        if texts and not font:
            log("  ⚠ sin fuente para el texto; define edit.font con la ruta de un .ttf")
            texts = []
        for j, (text, start, end) in enumerate(texts):
            tf = tmpd / f"text{j}.txt"
            tf.write_text(str(text), encoding="utf-8")
            size = int(h * float(edit.get("text_scale", 0.045)))
            filters.append(
                f"[{vlast}]drawtext=fontfile='{font}':textfile='{tf}':fontcolor=white:fontsize={size}:"
                f"x=(w-text_w)/2:y=h*0.30:shadowcolor=black@0.6:shadowx=2:shadowy=2:"
                f"alpha='{_fade_alpha(start, end)}'[t{j}]"
            )
            vlast = f"t{j}"

        # music bed under the engine sound
        music = edit.get("music")
        if music:
            mpath = Path(music) if Path(music).is_absolute() else project.dir / music
            if not mpath.exists():
                raise AssembleError(f"No encontré la música: {mpath}")
            inputs += ["-stream_loop", "-1", "-i", str(mpath)]
            mi = len(norm)
            fade_start = max(0.0, total - 1.5)
            filters.append(
                f"[{mi}:a]atrim=0:{total:.3f},asetpts=PTS-STARTPTS,volume={float(edit.get('music_volume', 0.8))},"
                f"afade=t=out:st={fade_start:.3f}:d=1.5,aformat=sample_rates=48000:channel_layouts=stereo[mus]"
            )
            filters.append(f"[{alast}][mus]amix=inputs=2:duration=first:normalize=0[amix]")
            alast = "amix"

        cmd = [_bin("ffmpeg"), "-y", *inputs, "-filter_complex", ";".join(filters),
               "-map", f"[{vlast}]", "-map", f"[{alast}]",
               "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", f"{total:.3f}", str(out)]
        log(f"  🎞  montando {len(norm)} tomas → {out.name} ({total:.1f}s, {w}x{h})")
        _run(cmd)
    return out
