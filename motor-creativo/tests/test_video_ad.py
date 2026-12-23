"""Video de anuncio 9:16 (video-anuncio): clips existentes → 15 s vertical con cierre. Sin Higgsfield."""

import json
import shutil
import subprocess

import pytest
import yaml

from test_vidios import _cli, _fast_cutout, _png, _product_project, _set, needs_ffmpeg, project_dir  # noqa: F401
from vidios import config as cfg
from vidios import video_ad
from vidios.pipeline import load_state


# ----------------------------------------------------------------------------- helpers
def _clip(path, size=(720, 1280), seconds=4.0, audio=True, image=None):
    """Synthetic take: test pattern (or a still image) with an optional tone."""
    w, h = size
    src = ["-loop", "1", "-i", str(image)] if image else ["-f", "lavfi", "-i", f"testsrc=s={w}x{h}:r=30"]
    cmd = ["ffmpeg", "-y", "-v", "error", *src]
    if audio:
        cmd += ["-f", "lavfi", "-i", "sine=f=330:sample_rate=48000"]
    cmd += ["-t", f"{seconds}", "-r", "30", "-pix_fmt", "yuv420p", "-vf", f"scale={w}:{h}", "-c:v", "libx264",
            "-preset", "ultrafast"]
    if audio:
        cmd += ["-c:a", "aac", "-shortest"]
    subprocess.run([*cmd, str(path)], check=True)
    return path


def _add_takes(p, clips, tier="borrador"):
    """Finished take 1 for the first len(clips) shots, like generate leaves them in state.json."""
    state = load_state(p, tier)
    for shot, clip in zip(p.shots(), clips):
        dst = p.output_dir / "clips" / tier / f"{shot['id']}_t1.mp4"
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(clip, dst)
        state.set_take(shot["id"], 1, file=str(dst.relative_to(p.dir)), status="completed")


def _ffprobe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate:format=duration",
                          "-of", "json", str(path)], capture_output=True, text=True, check=True).stdout
    data = json.loads(out)
    v = next(s for s in data["streams"] if s["codec_type"] == "video")
    a = next((s for s in data["streams"] if s["codec_type"] == "audio"), None)
    return {"w": v["width"], "h": v["height"], "vcodec": v["codec_name"], "pix": v["pix_fmt"], "fps": v["r_frame_rate"],
            "audio": a["codec_name"] if a else None, "duration": float(data["format"]["duration"])}


def _frame(video, t, out):
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{t}", "-i", str(video), "-frames:v", "1", str(out)], check=True)
    from PIL import Image

    return Image.open(out).convert("RGB")


def _logo(path):
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (400, 120), (0, 0, 0, 0))
    ImageDraw.Draw(img).rounded_rectangle((0, 0, 399, 119), radius=20, fill=(230, 190, 60, 255))
    img.save(path)
    return path


def _ad_project(project_dir, **extra):
    """Perfume project with brand, copy and (optionally) contact."""
    _product_project(project_dir, "perfume")
    (project_dir / "brand").mkdir(exist_ok=True)
    _logo(project_dir / "brand" / "logo.png")
    brand = {"name": "Noir", "logo": "brand/logo.png",
             "colors": {"primary": "#E3B341", "on_primary": "#111111", "accent": "#E3B341"}}
    brand.update(extra.pop("brand", {}))
    copy = {"title": "Noir Eau de Parfum", "subtitle": "Elegancia que dura", "cta": "Compra ya", "price": "$1,299"}
    copy.update(extra.pop("copy", {}))
    _set(project_dir, brand=brand, copy=copy, **extra)
    return cfg.load_project("prueba", "borrador")


@pytest.fixture
def no_higgsfield(monkeypatch):
    import vidios.higgsfield as hf

    def boom(*a, **k):
        raise AssertionError("video-anuncio no debe llamar a Higgsfield")

    monkeypatch.setattr(hf.HiggsfieldClient, "__init__", boom)
    monkeypatch.setattr(hf.HiggsfieldClient, "_request", boom, raising=False)
    monkeypatch.delenv("HF_API_KEY_ID", raising=False)
    monkeypatch.delenv("HF_API_KEY_SECRET", raising=False)


# ----------------------------------------------------------------------------- pure logic
def test_plan_keeps_hook_start_trims_and_drops():
    plan, t = video_ad.plan_clips([5, 5, 5, 5, 5], 12.3, 0.3, 1.5, "center")
    assert len(plan) == 5 and plan[0]["start"] == 0
    assert abs(t - 12.3) < 0.01
    assert all(abs(p["duration"] - 2.7) < 0.01 for p in plan)
    assert plan[1]["start"] == pytest.approx((5 - 2.7) / 2, abs=0.01)          # middle of the later takes
    plan, _ = video_ad.plan_clips([5] * 5, 12.3, 0.3, 1.5, "start")
    assert all(p["start"] == 0 for p in plan)
    # too many clips for the time: the last ones are left out instead of cutting them shorter than min
    plan, t = video_ad.plan_clips([5] * 10, 5.0, 0.3, 2.0, "center")
    assert len(plan) == 2 and all(p["duration"] >= 2.0 for p in plan) and abs(t - 5.0) < 0.01
    # a short clip keeps all it has, the rest is shared
    plan, t = video_ad.plan_clips([1.6, 8, 8], 9.0, 0.3, 1.5)
    assert plan[0]["duration"] == 1.6 and abs(t - 9.0) < 0.01
    # not enough footage: everything is used
    plan, t = video_ad.plan_clips([2, 2], 12.0, 0.3)
    assert [p["duration"] for p in plan] == [2, 2] and abs(t - 3.7) < 0.01


def test_union_safe_zone_is_strictest_side(project_dir):
    p = _ad_project(project_dir)
    ins = video_ad.safe_insets(p)
    assert ins == {"top": 0.14, "bottom": 0.35, "left": 0.06, "right": 0.13}


def test_end_card_boxes_inside_safe_zone_even_after_push_in(project_dir):
    p = _ad_project(project_dir, brand={"contact": {"whatsapp": "+52 81 1234 5678"}})
    lay = video_ad.layout_boxes(p, "whatsapp")
    assert lay["size"] == (1080, 1920)
    sx0, sy0, sx1, sy1 = lay["safe"]
    kinds = [e["kind"] for e in lay["elements"]]
    assert kinds == ["logo", "title", "price", "cta", "detail"]
    z, (ax, ay) = lay["push_in"], lay["anchor"]
    for e in lay["elements"] + [{"kind": "product", "box": lay["product"]}]:
        x0, y0, x1, y1 = e["box"]
        assert sx0 <= x0 < x1 <= sx1 and sy0 <= y0 < y1 <= sy1, e
        # last frame of the push-in: still inside (1 px rounding)
        zx0, zy0 = ax + (x0 - ax) * z, ay + (y0 - ay) * z
        zx1, zy1 = ax + (x1 - ax) * z, ay + (y1 - ay) * z
        assert sx0 - 1 <= zx0 and zx1 <= sx1 + 1 and sy0 - 1 <= zy0 and zy1 <= sy1 + 1, e
    # boxes never overlap vertically (readable stack)
    ys = sorted((e["box"][1], e["box"][3]) for e in lay["elements"])
    assert all(a[1] <= b[0] for a, b in zip(ys, ys[1:]))


def test_boxes_moved_by_user_are_clamped_back(project_dir):
    p = _ad_project(project_dir, design_overrides={"cierre-video": {"elements": {"cta": {"box": [0.0, 0.9, 1.0, 0.08]}}}},
                    video_ad={"hook_text": "¿Buscas un aroma que dure?", "hook": {"box": [0, 0, 1, 0.1]}})
    lay = video_ad.layout_boxes(p)
    sx0, sy0, sx1, sy1 = lay["safe"]
    cta = next(e for e in lay["elements"] if e["kind"] == "cta")["box"]
    lx0, ly0, lx1, ly1 = lay["layout_area"]
    assert lx0 <= cta[0] and cta[2] <= lx1 and ly0 <= cta[1] and cta[3] <= ly1
    hx0, hy0, hx1, hy1 = lay["hook"]
    assert sx0 <= hx0 and hx1 <= sx1 and sy0 <= hy0 and hy1 <= sy1


def test_cta_per_objective_never_invents_contact(project_dir):
    p = _ad_project(project_dir)                                   # no brand.contact at all
    assert video_ad.cta_for(p, "whatsapp") == {"cta": "Escríbenos por WhatsApp", "detail": ""}
    assert video_ad.cta_for(p, "visita") == {"cta": "Visítanos", "detail": ""}
    assert video_ad.cta_for(p, "formulario") == {"cta": "Pide informes", "detail": ""}
    assert "detail" not in [e["kind"] for e in video_ad.layout_boxes(p, "whatsapp")["elements"]]
    p = _ad_project(project_dir, brand={"contact": {"whatsapp": "+52 81 1234 5678", "website": "noir.mx"}})
    assert video_ad.cta_for(p, "whatsapp")["detail"] == "+52 81 1234 5678"
    assert video_ad.cta_for(p, "sitio") == {"cta": "Ver más", "detail": "noir.mx"}
    assert video_ad.cta_for(p, "visita")["detail"] == ""          # no address given
    assert video_ad.cta_for(p)["cta"] == "Escríbenos por WhatsApp"  # ads.default_objective
    with pytest.raises(cfg.ConfigError):
        video_ad.cta_for(p, "llamada")


def test_no_price_line_without_copy_price(project_dir):
    p = _ad_project(project_dir, copy={"price": ""})
    lay = video_ad.layout_boxes(p, "whatsapp")
    assert "price" not in [e["kind"] for e in lay["elements"]]
    assert video_ad.end_card_copy(p)["price"] == ""
    p = _ad_project(project_dir)
    assert next(e for e in video_ad.layout_boxes(p)["elements"] if e["kind"] == "price")["text"] == "$1,299"


def test_video_only_template_is_not_an_ai_background_job(project_dir):
    from vidios.images import image_jobs

    p = _ad_project(project_dir)
    ids = [j["id"] for j in image_jobs(p, None, ["cierre-video", "historia"])]
    assert "fondo-historia" in ids and not any("cierre-video" in i for i in ids)


# ----------------------------------------------------------------------------- real ffmpeg
@needs_ffmpeg
def test_video_ad_from_vertical_takes(project_dir, tmp_path, no_higgsfield):
    p = _ad_project(project_dir, brand={"contact": {"whatsapp": "+52 81 1234 5678"}},
                    video_ad={"hook_text": "Un aroma que no se olvida"})
    clips = [_clip(tmp_path / f"c{i}.mp4", seconds=4) for i in range(5)]
    _add_takes(p, clips)
    logs = []
    out = video_ad.make_video_ad(p, "whatsapp", log=logs.append)
    assert out == p.dir / "output" / "anuncios" / "video" / "anuncio-whatsapp-15s.mp4"
    info = _ffprobe(out)
    assert (info["w"], info["h"]) == (1080, 1920)
    assert info["vcodec"] == "h264" and info["pix"] == "yuv420p" and info["fps"] == "30/1"
    assert info["audio"] == "aac"
    assert abs(info["duration"] - 15) < 0.3, info
    assert (out.parent / "cierre-whatsapp.png").exists()
    assert any("MB" in m for m in logs)
    # moov atom first (faststart) so it plays while uploading
    head = out.read_bytes()[:4096]
    assert head.find(b"moov") != -1 and (head.find(b"mdat") == -1 or head.find(b"moov") < head.find(b"mdat"))
    _frame(out, 14.5, tmp_path / "cierre.png").save(tmp_path / "cierre_frame.png")
    _frame(out, 1.0, tmp_path / "cuerpo.png").save(tmp_path / "cuerpo_frame.png")


@needs_ffmpeg
def test_horizontal_take_is_cropped_or_padded_to_vertical(project_dir, tmp_path, no_higgsfield):
    from PIL import Image

    # red | green | blue thirds: a center crop is all green, blurred padding keeps red/blue at the sides
    img = Image.new("RGB", (1280, 720), (220, 0, 0))
    img.paste((0, 200, 0), (427, 0, 853, 720))
    img.paste((0, 0, 220), (853, 0, 1280, 720))
    img.save(tmp_path / "h.png")
    clip = _clip(tmp_path / "h.mp4", size=(1280, 720), seconds=6, audio=False, image=tmp_path / "h.png")
    p = _ad_project(project_dir)
    _add_takes(p, [clip])
    out = video_ad.make_video_ad(p, "formulario", duration=6, log=lambda s: None)
    info = _ffprobe(out)
    assert (info["w"], info["h"]) == (1080, 1920) and out.name == "anuncio-formulario-6s.mp4"
    assert abs(info["duration"] - 6) < 0.3
    f = _frame(out, 1.0, tmp_path / "crop.png")
    left, mid = f.getpixel((60, 960)), f.getpixel((540, 960))
    assert left[1] > 150 and left[0] < 80 and mid[1] > 150            # only the green center survives

    _set(project_dir, video_ad={"fit": "blur_pad"})
    p = cfg.load_project("prueba", "borrador")
    out = video_ad.make_video_ad(p, "formulario", duration=6, log=lambda s: None)
    f = _frame(out, 1.0, tmp_path / "pad.png")
    left, right = f.getpixel((40, 960)), f.getpixel((1040, 960))
    assert left[0] > 150 and left[1] < 80 and right[2] > 150          # the full frame is visible
    top = f.getpixel((540, 150))
    assert sum(top) < sum(f.getpixel((540, 960)))                      # blurred, darker padding above


@needs_ffmpeg
def test_short_footage_is_used_and_reported(project_dir, tmp_path, no_higgsfield):
    p = _ad_project(project_dir, copy={"price": ""})
    _add_takes(p, [_clip(tmp_path / "a.mp4", seconds=2), _clip(tmp_path / "b.mp4", seconds=2)])
    logs = []
    out = video_ad.make_video_ad(p, log=logs.append)
    info = _ffprobe(out)
    assert any("solo hay" in m for m in logs)
    assert abs(info["duration"] - (2 + 2 - 0.3 + 3 - 0.3)) < 0.3


@needs_ffmpeg
def test_without_a_commercial_the_ad_is_made_from_the_photos(project_dir, tmp_path, no_higgsfield):
    from PIL import Image

    p = _ad_project(project_dir)
    for f in p.references:
        f.unlink()
    wide = Image.new("RGB", (1200, 600), (220, 0, 0))
    wide.paste((0, 200, 0), (300, 0, 900, 600))
    wide.save(p.dir / "refs" / "a.png")                                # wide photo: must be seen whole
    Image.new("RGB", (720, 1280), (0, 0, 220)).save(p.dir / "refs" / "b.png")
    p = cfg.load_project("prueba", "borrador")
    logs = []
    out = video_ad.make_video_ad(p, "whatsapp", duration=9, log=logs.append, hook="  Tu noche  empieza aquí ")
    info = _ffprobe(out)
    assert (info["w"], info["h"]) == (1080, 1920) and info["audio"] == "aac"
    assert abs(info["duration"] - 9) < 0.3, info
    assert any("2 foto(s)" in m for m in logs)
    f = _frame(out, 0.05, tmp_path / "inicio.png")
    left, mid = f.getpixel((40, 960)), f.getpixel((540, 960))
    assert left[0] > 150 and left[1] < 80 and mid[1] > 150             # both ends of the wide photo are visible
    hook_zone = f.crop((108, 326, 972, 557))
    later = _frame(out, 1.2, tmp_path / "gancho.png").crop((108, 326, 972, 557))
    assert max(later.convert("L").getextrema()) > max(hook_zone.convert("L").getextrema()) + 40   # the words appear


def test_phone_photos_are_straightened_and_cutouts_go_over_white(project_dir, tmp_path):
    from PIL import Image

    c = video_ad.ad_config(_ad_project(project_dir))
    turned = Image.new("RGB", (1280, 720), (200, 0, 0))
    turned.paste((0, 0, 200), (640, 0, 1280, 720))
    exif = Image.Exif()
    exif[274] = 6                                                      # taken upright: shown turned 90 degrees
    turned.save(tmp_path / "cel.jpg", exif=exif)
    f = Image.open(video_ad._still_frame(tmp_path / "cel.jpg", tmp_path / "cel.png", c))
    top, bottom = f.getpixel((540, 200)), f.getpixel((540, 1700))
    assert top[0] > 150 and bottom[2] > 150
    cut = Image.new("RGBA", (720, 1280), (0, 0, 0, 0))
    cut.paste((10, 10, 10, 255), (260, 500, 460, 780))
    cut.save(tmp_path / "recorte.png")
    f = Image.open(video_ad._still_frame(tmp_path / "recorte.png", tmp_path / "r.png", c))
    assert min(f.getpixel((60, 200))) > 240 and max(f.getpixel((540, 960))) < 40


def test_photo_takes_fill_the_time_without_long_still_shots(project_dir, tmp_path, monkeypatch):
    p = _ad_project(project_dir)
    c = video_ad.ad_config(p)
    made = []
    monkeypatch.setattr(video_ad, "_still_frame", lambda photo, out, cfg: out)
    monkeypatch.setattr(video_ad, "_zoom_clip", lambda png, dst, cfg, s, z, a: made.append((png.name, s, z)) or dst)
    for photos, body in ((1, 12.3), (3, 12.3), (5, 3.3), (5, 57.3)):
        made.clear()
        video_ad.photo_takes([tmp_path / f"{i}.jpg" for i in range(photos)], body, c, tmp_path)
        assert all(2.0 <= s <= 4.0 + 1e-6 for _, s, _ in made) or len(made) == 1
        assert abs(sum(s for _, s, _ in made) - c["crossfade"] * (len(made) - 1) - body) < 0.01
        assert len({m[0] for m in made}) == min(photos, len(made))
        same = [z for name, _, z in made if name == made[0][0]]
        assert len(same) == 1 or same[0] != same[1]                    # a repeated photo comes back closer


def test_error_without_takes(project_dir, no_higgsfield, monkeypatch, capsys):
    p = _ad_project(project_dir)
    for f in p.references:
        f.unlink()
    p = cfg.load_project("prueba", "borrador")
    with pytest.raises(video_ad.VideoAdError, match="Corre primero 'generar'"):
        video_ad.make_video_ad(p)
    from vidios import cli

    monkeypatch.setattr(cli, "PROJECTS_DIR", project_dir.parent)
    assert cli.main(["video-anuncio", "prueba"]) == 1
    assert "Corre primero 'generar'" in capsys.readouterr().err


@needs_ffmpeg
def test_cli_acts_on_every_variant(monkeypatch, tmp_path, no_higgsfield, capsys):
    cli, photos = _cli(monkeypatch, tmp_path)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    assert cli.main(["crear", str(photos), "--nombre", "camp", "--tipo", "perfume", "--variantes", "2"]) == 0
    pdir = tmp_path / "projects" / "camp"
    data = yaml.safe_load((pdir / "project.yaml").read_text())
    data["copy"] = {"title": "Termo Andes", "price": "$499"}
    data["brand"] = {"name": "Andes", "contact": {"website": "andes.mx"}}
    (pdir / "project.yaml").write_text(yaml.safe_dump(data))
    names = cfg.variant_names(data)
    clip = _clip(tmp_path / "v.mp4", seconds=3)
    for n in names:
        _add_takes(cfg.load_project("camp", "final", n), [clip, clip], tier="final")
    capsys.readouterr()
    assert cli.main(["video-anuncio", "camp", "--objetivo", "sitio", "--duracion", "7"]) == 0
    for n in names:
        out = pdir / "output" / "variants" / n / "anuncios" / "video" / "anuncio-sitio-7s.mp4"
        assert out.exists(), n
        assert abs(_ffprobe(out)["duration"] - 7) < 0.3
    assert not (pdir / "output" / "anuncios").exists()
    # one variant, explicit quality that has no takes → clear error
    assert cli.main(["video-anuncio", "camp", "--variante", names[0], "--calidad", "hd"]) == 1
    assert "Corre primero 'generar'" in capsys.readouterr().err
