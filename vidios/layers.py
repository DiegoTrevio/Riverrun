"""Editable exports for every image / design.

output/editable/<name>/
  editor.html   open it in any browser: drag & resize the product, edit texts, colors, hide layers, download PNG
  <name>.psd    layered file for Photoshop / Photopea / Canva / Affinity (every element on its own layer)
  <name>.svg    vector file for Figma / Illustrator / Canva with REAL editable text
  capas/*.png   each layer as a transparent PNG
  doc.json      positions and texts (what the editor and the exporters read)
"""

from __future__ import annotations

import base64
import html
import json
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

from .composite import Layer

RASTER_TEXT_KINDS = {"text", "button"}   # raster copies of texts (PSD only); SVG/editor use live text


def _b64(img, fmt="PNG") -> str:
    buf = BytesIO()
    img.save(buf, fmt)
    return base64.b64encode(buf.getvalue()).decode()


def _font_b64(path: str | None) -> str:
    if not path or not Path(path).exists():
        return ""
    return base64.b64encode(Path(path).read_bytes()).decode()


def _font_faces(fonts: dict) -> str:
    faces = []
    for key, fam in (("bold", "VidiosBold"), ("regular", "VidiosRegular")):
        data = _font_b64(fonts.get(key))
        if data:
            faces.append(f"@font-face{{font-family:{fam};src:url(data:font/ttf;base64,{data});}}")
    return "".join(faces)


def export_psd(path: Path, size: tuple[int, int], layers: list[Layer]) -> Path | None:
    try:
        import numpy as np
        from pytoshop.enums import ColorMode, Compression
        from pytoshop.user import nested_layers
    except ImportError:
        return None
    W, H = size
    records = []
    for lay in reversed(layers):                       # pytoshop: first item = top layer
        a = np.asarray(lay.image.convert("RGBA"))
        x0, y0 = max(0, lay.x), max(0, lay.y)
        a = a[y0 - lay.y: H - lay.y, x0 - lay.x: W - lay.x]
        if a.size == 0:
            continue
        records.append(nested_layers.Image(
            name=lay.name[:60], top=y0, left=x0, bottom=y0 + a.shape[0], right=x0 + a.shape[1],
            channels={0: a[..., 0], 1: a[..., 1], 2: a[..., 2], -1: a[..., 3]}))
    psd = nested_layers.nested_layers_to_psd(records, color_mode=ColorMode.rgb, size=(H, W),
                                             compression=Compression.zip)
    with open(path, "wb") as fh:
        psd.write(fh)
    return path


def export_svg(path: Path, size: tuple[int, int], layers: list[Layer], texts: list[dict], fonts: dict) -> Path:
    W, H = size
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">']
    faces = _font_faces(fonts)
    if faces:
        out.append(f"<style>{faces}</style>")
    for lay in layers:
        if lay.kind in RASTER_TEXT_KINDS:
            continue
        out.append(f'<image id="{html.escape(lay.name)}" x="{lay.x}" y="{lay.y}" width="{lay.image.width}" '
                   f'height="{lay.image.height}" href="data:image/png;base64,{_b64(lay.image)}"/>')
    for t in texts:
        if t.get("raster"):          # display art (worn/outlined/italic title, spec list): already an image layer
            continue
        fam = ("VidiosBold" if t.get("bold") else "VidiosRegular") + ", Arial, Helvetica, sans-serif"
        weight = "bold" if t.get("bold") else "normal"
        if t.get("button"):
            bx, by, bw, bh = t["button"]["rect"]
            rx = min(bw, bh) / 2
            out.append(f'<rect id="{t["id"]}-boton" x="{bx}" y="{by}" width="{bw}" height="{bh}" rx="{rx}" '
                       f'fill="{t["button"]["bg"]}"/>')
        color = t["button"]["fg"] if t.get("button") else t["color"]
        out.append(f'<g id="{t["id"]}">')
        for (lx, ly, line) in t.get("placed", []):
            out.append(f'<text x="{lx:.1f}" y="{ly + t["used_size"] * 0.82:.1f}" font-family="{fam}" '
                       f'font-weight="{weight}" font-size="{t["used_size"]}" fill="{color}"'
                       f'{" text-decoration=\"line-through\"" if t.get("strike") else ""}>{html.escape(line)}</text>')
        out.append("</g>")
    out.append("</svg>")
    path.write_text("\n".join(out), encoding="utf-8")
    return path


EDITOR = r"""<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Editor · __TITLE__</title>
<style>
__FONTS__
:root{--bg:#111316;--panel:#1a1d22;--line:#2a2f37;--text:#e8eaed;--muted:#9aa0a6;--accent:#c9a45c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;height:100vh}
#stage{flex:1;display:flex;align-items:center;justify-content:center;padding:20px;overflow:hidden}
canvas{max-width:100%;max-height:100%;box-shadow:0 10px 40px #0008;cursor:grab;touch-action:none}
canvas.drag{cursor:grabbing}
aside{width:340px;background:var(--panel);border-left:1px solid var(--line);overflow:auto;padding:16px}
h1{font-size:15px;margin:0 0 4px}h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:18px 0 8px}
p.hint{color:var(--muted);margin:0 0 8px;font-size:12px}
.t{border:1px solid var(--line);border-radius:8px;padding:8px;margin-bottom:8px}
textarea{width:100%;background:#0e1013;color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px;font:inherit;resize:vertical}
.row{display:flex;gap:8px;align-items:center;margin-top:6px}.row label{color:var(--muted);font-size:12px;min-width:56px}
input[type=range]{flex:1}input[type=color]{width:36px;height:26px;border:0;background:none;padding:0}
button{background:var(--accent);color:#111;border:0;border-radius:8px;padding:10px 14px;font-weight:600;cursor:pointer;width:100%;margin-top:6px}
button.sec{background:#2a2f37;color:var(--text)}
.layer{display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--line)}
@media (max-width:800px){body{flex-direction:column;height:auto}aside{width:auto;border-left:0}}
</style></head><body>
<div id="stage"><canvas id="c"></canvas></div>
<aside>
  <h1>__TITLE__</h1>
  <p class="hint">Arrastra el producto para moverlo. El producto es tu foto real: no se redibuja.</p>
  <div id="prodbox"><h2>Producto</h2>
  <div class="row"><label>Tamaño</label><input id="scale" type="range" min="40" max="160" value="100"></div>
  <button class="sec" id="reset">Restablecer posición</button></div>
  <div id="textsbox"><h2>Textos</h2><div id="texts"></div></div>
  <h2>Capas</h2><div id="layers"></div>
  <h2>Exportar</h2>
  <button id="png">Descargar PNG</button>
  <button class="sec" id="jpg">Descargar JPG</button>
  <button class="sec" id="json">Guardar cambios (JSON)</button>
</aside>
<script>
const DOC = __DOC__;
const c = document.getElementById('c'), ctx = c.getContext('2d');
c.width = DOC.size[0]; c.height = DOC.size[1];
const imgs = {}; let loaded = 0;
const moving = new Set(['product', 'shadow']);
let off = {x: 0, y: 0}, scale = 1;
const prod = DOC.layers.find(l => l.kind === 'product');
if (!prod) document.getElementById('prodbox').style.display = 'none';
if (!DOC.texts.length) document.getElementById('textsbox').style.display = 'none';
const pivot = prod ? {x: prod.x + prod.w / 2, y: prod.y + prod.h} : {x: 0, y: 0};
DOC.layers.forEach(l => { l.visible = true; const im = new Image(); im.onload = () => { if (++loaded === DOC.layers.length) draw(); }; im.src = l.src; imgs[l.name] = im; });
function wrap(text, maxW) { const words = text.split(/\s+/).filter(Boolean); const lines = []; let line = '';
  for (const w of words) { const t = line ? line + ' ' + w : w; if (ctx.measureText(t).width <= maxW || !line) line = t; else { lines.push(line); line = w; } }
  if (line) lines.push(line); return lines; }
function font(t, px) { return `${t.bold ? 'bold ' : ''}${px}px ${t.bold ? 'VidiosBold' : 'VidiosRegular'}, Arial, Helvetica, sans-serif`; }
function fit(t, text, w, h, start) { let px = start, lines, lh;
  for (;;) { ctx.font = font(t, px); lines = wrap(text, w); lh = px * 1.3;
    const widest = Math.max(0, ...lines.map(l => ctx.measureText(l).width));
    if ((lh * lines.length <= h && widest <= w) || px <= 12) return {px, lines, lh}; px = Math.max(12, Math.floor(px * 0.92)); } }
function draw() {
  ctx.clearRect(0, 0, c.width, c.height);
  for (const l of DOC.layers) { if (!l.visible) continue;
    if (moving.has(l.kind)) { const x = pivot.x + (l.x - pivot.x) * scale + off.x, y = pivot.y + (l.y - pivot.y) * scale + off.y;
      ctx.drawImage(imgs[l.name], x, y, l.w * scale, l.h * scale); }
    else ctx.drawImage(imgs[l.name], l.x, l.y, l.w, l.h); }
  for (const t of DOC.texts) { if (t.hidden) continue; let text = t.text.trim(); if (!text) continue; if (t.upper) text = text.toUpperCase();
    const [x, y, w, h] = t.box;
    if (t.button && t.button.shape === 'circle') { const d = Math.min(w, h); const r = fit(t, text, d * 0.7, d * 0.55, t.size);
      ctx.font = font(t, r.px); const cx = t.align === 'left' ? x + d / 2 : t.align === 'right' ? x + w - d / 2 : x + w / 2, cy = y + h / 2;
      ctx.fillStyle = t.button.bg; ctx.beginPath(); ctx.arc(cx, cy, d / 2, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = t.button.fg; ctx.textBaseline = 'top'; let ty = cy - r.lh * r.lines.length / 2 + r.px * 0.12;
      for (const ln of r.lines) { ctx.fillText(ln, cx - ctx.measureText(ln).width / 2, ty); ty += r.lh; } continue; }
    if (t.button) { const r = fit(t, text, w * 0.8, h * 0.6, t.size); ctx.font = font(t, r.px);
      const tw = Math.max(...r.lines.map(l => ctx.measureText(l).width)); const bw = Math.min(w, tw + h * 1.1);
      const bx = t.align === 'left' ? x : t.align === 'right' ? x + w - bw : x + (w - bw) / 2;
      ctx.fillStyle = t.button.bg; ctx.beginPath(); ctx.roundRect(bx, y, bw, h, h / 2); ctx.fill();
      ctx.fillStyle = t.button.fg; ctx.textBaseline = 'top'; let ty = y + (h - r.lh * r.lines.length) / 2 + r.px * 0.12;
      for (const ln of r.lines) { ctx.fillText(ln, bx + (bw - ctx.measureText(ln).width) / 2, ty); ty += r.lh; } continue; }
    const r = fit(t, text, w, h, t.size); ctx.font = font(t, r.px); ctx.textBaseline = 'top';
    let ty = y; for (const ln of r.lines) { const lw = ctx.measureText(ln).width;
      const lx = t.align === 'left' ? x : t.align === 'right' ? x + w - lw : x + (w - lw) / 2;
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = r.px / 7; ctx.shadowOffsetY = r.px / 20;
      ctx.fillStyle = t.color; ctx.fillText(ln, lx, ty);
      if (t.strike) { ctx.shadowColor = 'transparent'; ctx.fillRect(lx - 2, ty + r.px * 0.52, lw + 4, Math.max(2, r.px / 12)); }
      ctx.restore(); ty += r.lh; } } }
function pt(e) { const r = c.getBoundingClientRect(); return {x: (e.clientX - r.left) * c.width / r.width, y: (e.clientY - r.top) * c.height / r.height}; }
let drag = null;
c.addEventListener('pointerdown', e => { if (!prod) return; const p = pt(e);
  const x = pivot.x + (prod.x - pivot.x) * scale + off.x, y = pivot.y + (prod.y - pivot.y) * scale + off.y;
  if (p.x >= x && p.x <= x + prod.w * scale && p.y >= y && p.y <= y + prod.h * scale) { drag = {p, o: {...off}}; c.classList.add('drag'); c.setPointerCapture(e.pointerId); } });
c.addEventListener('pointermove', e => { if (!drag) return; const p = pt(e); off = {x: drag.o.x + p.x - drag.p.x, y: drag.o.y + p.y - drag.p.y}; draw(); });
c.addEventListener('pointerup', () => { drag = null; c.classList.remove('drag'); });
document.getElementById('scale').oninput = e => { scale = e.target.value / 100; draw(); };
document.getElementById('reset').onclick = () => { off = {x: 0, y: 0}; scale = 1; document.getElementById('scale').value = 100; draw(); };
const tbox = document.getElementById('texts');
DOC.texts.forEach(t => { const d = document.createElement('div'); d.className = 't';
  d.innerHTML = `<div class="row"><label>${t.label}</label><input type="checkbox" ${t.hidden ? '' : 'checked'} title="mostrar"></div>
  <textarea rows="2"></textarea>
  <div class="row"><label>Tamaño</label><input type="range" min="12" max="${Math.round(t.size * 2)}" value="${t.size}"></div>
  <div class="row"><label>Color</label><input type="color" value="${t.button ? t.button.bg : t.color}">${t.button ? '<label>Texto</label><input type="color" value="' + t.button.fg + '">' : ''}</div>`;
  const cb = d.querySelector('input[type=checkbox]'); const ta = d.querySelector('textarea'); ta.value = t.text;
  const rng = d.querySelector('input[type=range]'); const cols = d.querySelectorAll('input[type=color]');
  cb.onchange = () => { t.hidden = !cb.checked; draw(); }; ta.oninput = () => { t.text = ta.value; draw(); };
  rng.oninput = () => { t.size = +rng.value; draw(); };
  cols[0].oninput = () => { if (t.button) t.button.bg = cols[0].value; else t.color = cols[0].value; draw(); };
  if (cols[1]) cols[1].oninput = () => { t.button.fg = cols[1].value; draw(); };
  tbox.appendChild(d); });
const lbox = document.getElementById('layers');
DOC.layers.forEach(l => { const d = document.createElement('label'); d.className = 'layer';
  d.innerHTML = `<span>${l.name}</span><input type="checkbox" checked>`; d.querySelector('input').onchange = e => { l.visible = e.target.checked; draw(); }; lbox.appendChild(d); });
function save(type, ext) { draw(); c.toBlob(b => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `${DOC.name}-editado.${ext}`; a.click(); }, type, 0.95); }
document.getElementById('png').onclick = () => save('image/png', 'png');
document.getElementById('jpg').onclick = () => save('image/jpeg', 'jpg');
document.getElementById('json').onclick = () => { const data = {name: DOC.name, product_offset: off, product_scale: scale,
  texts: DOC.texts.map(({id, text, size, color, hidden, button}) => ({id, text, size, color, hidden, button}))};
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
  a.download = `${DOC.name}-cambios.json`; a.click(); };
</script></body></html>"""

LABELS = {"title": "Título", "subtitle": "Subtítulo", "cta": "Botón", "price": "Precio", "brand": "Marca",
          "model": "Modelo", "tagline": "Frase", "legal": "Legal", "footer": "Pie", "price_label": "Etiqueta de precio",
          "price_before": "Precio antes", "discount": "Descuento", "deadline": "Vigencia", "tag": "Etiqueta"}


def export_editor(path: Path, name: str, size: tuple[int, int], layers: list[Layer], texts: list[dict], fonts: dict) -> Path:
    doc_layers = [
        {"name": lay.name, "kind": lay.kind, "x": lay.x, "y": lay.y, "w": lay.image.width, "h": lay.image.height,
         "src": f"data:image/png;base64,{_b64(lay.image)}"}
        for lay in layers if lay.kind not in RASTER_TEXT_KINDS
    ]
    doc_texts = [{"id": t["id"], "label": LABELS.get(t["kind"], t["kind"]), "text": t["text"], "box": t["box"],
                  "size": t["size"], "color": t["color"], "bold": t.get("bold", False), "align": t.get("align", "left"),
                  "upper": t.get("upper", False), "strike": t.get("strike", False), "button": t.get("button")}
                 for t in texts if not t.get("raster")]   # art text stays a movable image layer
    doc = json.dumps({"name": name, "size": list(size), "layers": doc_layers, "texts": doc_texts}).replace("</", "<\\/")
    page = (EDITOR.replace("__TITLE__", html.escape(name)).replace("__FONTS__", _font_faces(fonts))
            .replace("__DOC__", doc))
    path.write_text(page, encoding="utf-8")
    return path


def _file_safe(name: str) -> str:
    """Layer name → safe file name (texts like 'Matriz / Cumbres' or 'PLAY: WIN?' must not break the path)."""
    import re
    import unicodedata

    clean = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    clean = re.sub(r"[^A-Za-z0-9 _.-]+", "-", clean).strip(" .-")
    return re.sub(r"[ -]{2,}", "-", clean)[:50] or "capa"


def export_editable(out_dir: Path, name: str, size: tuple[int, int], layers: list[Layer],
                    texts: list[dict] | None = None, fonts: dict | None = None, formats: list[str] | None = None) -> dict:
    """Write every editable format. Returns {format: path}."""
    texts = texts or []
    fonts = fonts or {}
    formats = formats or ["capas", "psd", "svg", "editor"]
    out_dir.mkdir(parents=True, exist_ok=True)
    written: dict = {}
    files = [f"capas/{i:02d}-{_file_safe(lay.name)}.png" for i, lay in enumerate(layers)]
    if "capas" in formats:
        (out_dir / "capas").mkdir(exist_ok=True)
        for lay, rel in zip(layers, files):
            lay.image.save(out_dir / rel)
        written["capas"] = out_dir / "capas"
    doc = {"size": list(size), "created": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "layers": [{"name": lay.name, "file": rel, "x": lay.x, "y": lay.y, "kind": lay.kind, **lay.meta}
                      for lay, rel in zip(layers, files)],
           "texts": [{k: v for k, v in t.items() if k != "placed"} for t in texts]}
    (out_dir / "doc.json").write_text(json.dumps(doc, indent=2, ensure_ascii=False), encoding="utf-8")
    written["json"] = out_dir / "doc.json"
    if "psd" in formats:
        p = export_psd(out_dir / f"{name}.psd", size, layers)
        if p:
            written["psd"] = p
    if "svg" in formats:
        written["svg"] = export_svg(out_dir / f"{name}.svg", size, layers, texts, fonts)
    if "editor" in formats:
        written["editor"] = export_editor(out_dir / "editor.html", name, size, layers, texts, fonts)
    return written
