"""Sample image of every design template the panel offers (chatbot-platform/public/img/disenos/<plantilla>.jpg).

Made with the real renderer on a made-up product and business, so what a person sees when choosing is what comes out.
Run it again after changing a template:  python scripts/muestras_disenos.py
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from PIL import Image, ImageDraw, ImageFilter  # noqa: E402

from vidios.config import load_named  # noqa: E402
from vidios.design_texts import _pages, copy_of, sample_background  # noqa: E402
from vidios.design import render_design  # noqa: E402
from vidios.service_models import DesignTexts  # noqa: E402

OUT = ROOT.parent / "chatbot-platform" / "public" / "img" / "disenos"
WIDTH = 360
PRODUCT = {"price": "$899", "price_before": "$1,199"}
OFFER = {"titulo": "Aroma que se queda", "vigencia": "el 31 de enero", "boton": "Pide el tuyo"}
NEW = {"titulo": "Llegó Ámbar 50 ml", "subtitulo": "Notas cálidas de vainilla y madera", "boton": "Conócelo"}
SHOW = {"titulo": "Tu aroma de todos los días", "subtitulo": "Vainilla, ámbar y madera", "boton": "Pide el tuyo"}
NOTICE = {"titulo": "Este lunes no abrimos", "subtitulo": "Regresamos el martes en horario normal. Déjanos tu mensaje.",
          "boton": "Escríbenos", "pie": "Lunes a sábado, 9 a 19 h"}
JOB = {"titulo": "Auxiliar de ventas", "subtitulo": "Turno completo, sin experiencia", "boton": "Postúlate por WhatsApp",
       "pie": "Centro, Monterrey", "datos": [{"label": "Sueldo", "value": "$10,000 al mes"},
                                                  {"label": "Horario", "value": "Lunes a viernes, 9 a 18 h"},
                                                  {"label": "Requisitos", "value": "Preparatoria terminada"}]}
SAMPLES = {
    "post-feed": SHOW, "historia": SHOW, "banner": SHOW, "oferta": OFFER, "oferta-historia": OFFER,
    "novedad": NEW, "novedad-historia": NEW,
    "carrusel": {**SHOW, "beneficios": [{"titulo": "Dura todo el día", "texto": "Concentración alta"},
                                        {"titulo": "Cabe en tu bolsa", "texto": "Frasco de 50 ml"}]},
    "financiamiento": {"titulo": "Estrénala hoy", "modelo": "Ámbar 50 ml", "credito_etiqueta": "Enganche",
                       "credito_valor": "10%", "credito_plazo": "12 meses", "legal": "Sujeto a aprobación de crédito."},
    "ficha-tecnica": {"titulo": "Ámbar", "pie": "Centro, Monterrey",
                      "datos": [{"label": "Contenido", "value": "50 ml"}, {"label": "Familia", "value": "Amaderada"},
                                {"label": "Duración", "value": "8 horas"}]},
    "aviso": NOTICE, "aviso-historia": NOTICE, "vacante": JOB, "vacante-historia": JOB,
}


def bottle(path: Path) -> Path:
    """A plain perfume bottle drawn by hand: no real brand or product."""
    img = Image.new("RGBA", (620, 860), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((215, 20, 405, 200), radius=18, fill=(36, 32, 30, 255))
    d.rectangle((255, 200, 365, 250), fill=(196, 160, 92, 255))
    d.rounded_rectangle((50, 250, 570, 840), radius=70, fill=(206, 138, 62, 255))
    shine = Image.new("RGBA", img.size, (0, 0, 0, 0))
    s = ImageDraw.Draw(shine)
    s.rounded_rectangle((80, 285, 165, 800), radius=40, fill=(255, 226, 176, 165))
    s.rounded_rectangle((470, 290, 540, 805), radius=35, fill=(112, 62, 20, 150))
    s.rounded_rectangle((235, 40, 265, 185), radius=12, fill=(255, 255, 255, 70))
    img = Image.alpha_composite(img, shine.filter(ImageFilter.GaussianBlur(16)))
    alpha = Image.new("L", img.size, 0)
    m = ImageDraw.Draw(alpha)
    m.rounded_rectangle((215, 20, 405, 200), radius=18, fill=255)
    m.rectangle((255, 200, 365, 250), fill=255)
    m.rounded_rectangle((50, 250, 570, 840), radius=70, fill=255)
    img.putalpha(alpha)
    ImageDraw.Draw(img).rounded_rectangle((170, 450, 450, 660), radius=14, fill=(250, 244, 232, 255))
    from vidios.design import named_font
    from PIL import ImageFont

    ImageDraw.Draw(img).text((310, 555), "ÁMBAR", font=ImageFont.truetype(named_font({}, "wide", True), 54), anchor="mm",
                             fill=(70, 44, 20, 255))
    img.save(path)
    return path


def sheet(slides: list) -> Image.Image:
    """The slides of a carousel two by two, so its sample does not look like a single post."""
    w, h = slides[0].size
    gap = w // 40
    page = Image.new("RGB", (w * 2 + gap, h * 2 + gap), (255, 255, 255))
    for i, slide in enumerate(slides[:4]):
        page.paste(slide, ((i % 2) * (w + gap), (i // 2) * (h + gap)))
    return page


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    brand = {"name": "Tu negocio", "colors": {"primary": "#F2C14E", "on_primary": "#1B1B1B", "accent": "#D7263D"}}
    with tempfile.TemporaryDirectory() as tmp:
        product = bottle(Path(tmp) / "producto.png")
        for name, texts in SAMPLES.items():
            tpl = load_named("designs", name)
            bg = Path(tmp) / f"fondo-{name}.png"
            light = tpl.get("style_override") == "estudio-claro"
            (Image.new("RGB", tuple(tpl["size"]), (226, 228, 231)) if light else sample_background(tuple(tpl["size"]), "#C98A4B")).save(bg)
            made = []
            for i, (page, copy) in enumerate(_pages(tpl, {**PRODUCT, **copy_of(DesignTexts(**texts))})):
                out = render_design(page, bg, copy, brand, Path(tmp) / f"{name}-{i}",
                                    product if (page.get("background") or {}).get("product_box") else None, editable=False)
                with Image.open(out) as im:
                    made.append(im.convert("RGB"))
            small = made[0] if len(made) == 1 else sheet(made)
            small.thumbnail((WIDTH, WIDTH * 2), Image.LANCZOS)
            small.save(OUT / f"{name}.jpg", quality=80, optimize=True)
            print(name, small.size)


if __name__ == "__main__":
    main()
