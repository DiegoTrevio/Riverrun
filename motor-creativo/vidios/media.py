"""Media helpers: make reference photos API-safe and pull review frames out of generated clips."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

UPLOAD_OK = {".jpg", ".jpeg", ".png", ".webp"}   # what Higgsfield uploads accept for images
MAX_UPLOAD_BYTES = 10_000_000


class MediaError(RuntimeError):
    pass


def _open_image(path: Path):
    try:
        from PIL import Image, ImageOps
    except ImportError as exc:
        raise MediaError(f"{path.name} necesita convertirse y falta Pillow: pip install pillow pillow-heif") from exc
    if path.suffix.lower() in {".heic", ".heif", ".avif"}:
        try:
            import pillow_heif  # type: ignore

            pillow_heif.register_heif_opener()
        except ImportError as exc:
            raise MediaError(f"{path.name} es HEIC/AVIF: instala pillow-heif (pip install pillow-heif)") from exc
    img = Image.open(path)
    return ImageOps.exif_transpose(img)  # respect phone rotation


def prepare_reference(path: Path, out_dir: Path, max_side: int = 2048, min_side: int = 512) -> tuple[Path, list[str]]:
    """Return (path ready to upload, warnings). Converts HEIC/huge/odd formats to a clean JPEG."""
    warnings: list[str] = []
    needs = path.suffix.lower() not in UPLOAD_OK or path.stat().st_size > MAX_UPLOAD_BYTES
    img = None
    try:
        img = _open_image(path)
    except MediaError:
        if needs:
            raise
    except Exception as exc:
        raise MediaError(f"No pude abrir {path.name}: {exc}") from exc

    if img is not None:
        w, h = img.size
        if min(w, h) < min_side:
            warnings.append(f"{path.name} es chica ({w}x{h}); usa fotos de al menos {min_side}px")
        if max(w, h) > max_side:
            needs = True
    if not needs:
        return path, warnings

    out_dir.mkdir(parents=True, exist_ok=True)
    dest = out_dir / f"{path.stem}-{path.suffix.lstrip('.').lower() or 'img'}.jpg"   # foto.heic ≠ foto.png
    if dest.exists() and dest.stat().st_mtime >= path.stat().st_mtime:
        return dest, warnings
    if img.mode in ("RGBA", "LA", "P") and ("A" in img.getbands() or "transparency" in img.info):
        from PIL import Image

        rgba = img.convert("RGBA")
        white = Image.new("RGB", rgba.size, (255, 255, 255))   # transparent → white, never black
        white.paste(rgba, mask=rgba.getchannel("A"))
        img = white
    img = img.convert("RGB")
    img.thumbnail((max_side, max_side))
    img.save(dest, "JPEG", quality=92)
    return dest, warnings


def _ffbin(name: str) -> str:
    exe = shutil.which(name)
    if not exe:
        raise MediaError(f"No encontré {name}. Instala ffmpeg.")
    return exe


FF_TIMEOUT = 60          # seconds: a crafted or broken file must never hang a worker


def video_duration(path: Path) -> float:
    try:
        out = subprocess.run(
            [_ffbin("ffprobe"), "-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration",
             "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=FF_TIMEOUT, stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired as exc:
        raise MediaError(f"Video ilegible o corrupto: {path.name}") from exc
    try:
        return float(out.stdout.strip())
    except ValueError as exc:
        raise MediaError(f"Video ilegible o corrupto: {path.name}") from exc


def extract_frames(video: Path, out_dir: Path, count: int = 4, max_side: int = 768) -> list[Path]:
    """Evenly spaced frames (skipping the very first/last instants) for visual review."""
    return frames_at(video, out_dir, [(i + 0.5) / count for i in range(count)], max_side)


def frames_at(video: Path, out_dir: Path, fractions: list[float], max_side: int = 768, tag: str = "f") -> list[Path]:
    """One frame at each fraction (0-1) of the video's duration."""
    dur = video_duration(video)
    if dur <= 0.2:
        raise MediaError(f"Video vacío: {video.name}")
    out_dir.mkdir(parents=True, exist_ok=True)
    frames = []
    for i, frac in enumerate(fractions):
        t = min(max(dur * float(frac), 0.0), max(dur - 0.05, 0.0))
        dest = out_dir / f"{video.stem}_{tag}{i}.jpg"
        try:
            subprocess.run(
                [_ffbin("ffmpeg"), "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file", "-ss", f"{t:.3f}",
                 "-i", str(video), "-frames:v", "1", "-vf", f"scale='min({max_side},iw)':-2", "-q:v", "3", str(dest)],
                check=True, timeout=FF_TIMEOUT,
            )
        except subprocess.TimeoutExpired as exc:
            raise MediaError(f"No pude extraer cuadros de {video.name}") from exc
        if dest.exists():
            frames.append(dest)
    if not frames:
        raise MediaError(f"No pude extraer cuadros de {video.name}")
    return frames
