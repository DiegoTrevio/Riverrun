# Vidios 🎬

Convierte **1 o varias fotos de cualquier producto** (tenis, reloj, perfume, botella, celular, termo… o una moto,
carro o auto de carreras) en **comerciales cinematográficos ultra realistas** con la **API de Higgsfield**.
No sale un solo video: sale una **campaña de varios comerciales del mismo estilo** (oscuro, dramático, premium),
cada uno con su propio look.

```bash
python -m vidios crear ~/Desktop/fotos-termo/ --generar
```

Con eso, Claude identifica qué es el producto y lo describe. Luego se arman 3 comerciales (estudio negro, volcán
hora azul, ciudad con lluvia…), se generan todas las tomas en paralelo, Claude revisa cada una contra tus fotos,
se repite solo lo que salió mal y se montan los videos finales.

- **Para cualquier producto**: hay perfiles de producto genérico, calzado, reloj/joyería, bebida, perfume/cosmético y tecnología,
  además de moto, carro y racer. Cada perfil sabe cómo se comporta su material con la luz y qué "interacción" luce más
  (salpicadura de agua helada, bruma de perfume, polvo al aterrizar un tenis, luces que recorren un gadget).
- **Barato y confiable**: tres calidades (borrador 480p ≈ 1/5 del costo de 1080p, final 720p, hd 1080p), tope de
  presupuesto y control de calidad con reintentos guiados. Si algo se corta, retoma sin volver a cobrar.
- **100 % personalizable** con YAML, sin tocar código.

## 1. Instalación (una vez)

```bash
git clone https://github.com/DiegoTrevio/Vidios.git && cd Vidios
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -e ".[director]"
cp .env.example .env                                    # y pega tus llaves
```

Necesitas **ffmpeg** (`brew install ffmpeg` · `winget install ffmpeg`) y dos llaves:
- **Higgsfield API** (<https://console.higgsfield.ai>): saldo en dólares, **separado** de tu plan (mínimo $5).
- **Anthropic** (<https://console.anthropic.com>): detecta el tipo de producto, lo describe y hace el control de
  calidad. Sin esta llave funciona igual, pero sin detección automática ni revisión.

## 2. Uso

### Lo más fácil: de fotos a campaña

```bash
python -m vidios crear fotos/                         # crea el proyecto (Claude detecta tipo y descripción)
python -m vidios plan <proyecto>                      # prompts y costo, SIN gastar
python -m vidios campana <proyecto>                   # genera y monta los 3 comerciales
# o todo de una vez:
python -m vidios crear fotos/ --generar
```

Opciones de `crear`: `--variantes 5` (cuántos comerciales), `--tipo reloj` (forzar perfil), `--descripcion "…"`,
`--estilo`, `--calidad borrador|final|hd`, `--nombre`.

**Fotos**: 1–6, del mismo producto, desde varios ángulos, nítidas y con luz pareja. Sirven JPG, PNG, WebP y HEIC del iPhone.
Mientras más ángulos le des, más fiel sale.

### Costos aproximados (5 tomas × 5 s por comercial)

| Calidad | Por comercial | Campaña de 3 |
|---|---|---|
| borrador (480p, sin audio) | ~$1.85 | ~$5.50 |
| final (720p) — default | ~$4.30 | ~$12.90 |
| hd (1080p) | ~$9.85 | ~$29.55 |

Los reintentos del control de calidad se suman solo si una toma falla. `plan` te dice el costo exacto antes de gastar.
Una receta barata es explorar en `--calidad borrador`, quedarte con lo que te guste y luego generar en final: la versión
final usa el borrador aprobado como referencia de movimiento.

### Todos los comandos

| Comando | Qué hace |
|---|---|
| `crear <fotos…>` | fotos → proyecto listo (+ `--generar`) |
| `nuevo <nombre> --tipo calzado --variantes 3` | proyecto vacío eligiendo tú el tipo |
| `opciones` | tipos de producto/vehículo, estilos, tomas, modelos, calidades |
| `plan <p> [--variante X]` | prompts y costo sin gastar |
| `campana <p>` | genera y monta todas las variantes |
| `todo <p> [--variante X]` | genera y monta un comercial |
| `generar <p> --tomas 01,03 [--rehacer]` | solo esas tomas |
| `estado <p>` | cada toma con su calificación de QC y el gasto (★ = el que se usa) |
| `elegir <p> 02 3 [--variante X]` | usar a mano el take 3 de la toma 02 |
| `montar <p> [--variante X]` | rearma un video (gratis) |
| `lote --todos` | campaña de todos los proyectos con fotos |
| flags | `--calidad`, `--presupuesto 5`, `--sin-qc`, `-s` (sin confirmar) |

## 3. Personalizar (todo es YAML)

| Quiero… | Edita |
|---|---|
| Un tipo de producto nuevo (lentes, termo, bolsa…) | copia `config/subjects/producto.yaml` → `lentes.yaml` y ajusta `noun`, `physics`, `interaction` |
| Cambiar la "interacción" de un producto solo en un proyecto | `subject.interaction:` en el proyecto |
| Más o distintos comerciales | `variants:` en el proyecto (cada uno con `style`, `shotlist`, `extra_prompt`, `format`, `shots`) |
| Un look nuevo (lugar, luz, cámara, color) | copia un archivo de `config/styles/`; `environment_overrides` / `light_overrides` por tipo o categoría |
| Otra estructura de comercial | `config/shotlists/` (usa `{noun}` e `{interaction}` en los textos) |
| Cambiar/quitar/agregar tomas | `shots:` en el proyecto |
| Copiar el movimiento de cámara de un clip | `shots.<id>.video_refs: ["clips/ref.mp4"]` |
| Formato 16:9 / 1:1 | `format.aspect_ratio` (también por variante) |
| Rigor del QC, reintentos, presupuesto, calidades | `config/settings.yaml` (`qc`, `budget`, `tiers`) |
| Otro modelo de Higgsfield | `models:` en settings (copia el path desde la consola) |
| Música, título, texto final | `edit:` en el proyecto |

Ejemplos completos: `projects/ejemplo-perfume/` (producto con 3 variantes) y `projects/ejemplo-moto/` (vehículo).

## 4. Reglas para que se vea 100 % real

1. **Fotos buenas = producto fiel.** Varios ángulos, fondo limpio, sin dedos ni reflejos raros.
2. **Una acción + un movimiento de cámara por toma**, de 4–6 s.
3. **Física, no adjetivos**: "gotas de condensación que escurren" funciona; "increíble" no hace nada.
4. Los logos y el texto se agregan en el montaje (`edit.title`), no se le piden al modelo.
5. Si una toma falla el QC varias veces: revisa `estado`, escribe un `extra:` en esa toma, simplifica la acción o
   prueba esa toma con `model: kling-o3-ref`.

## Desarrollo

```bash
pip install -e ".[dev,director]" && pytest      # 31 pruebas (API y Claude simulados, ffmpeg real, de fotos a campaña)
```

`vidios/higgsfield.py` cliente API · `prompts.py` prompts/payloads · `pipeline.py` orquestación, QC, reintentos,
presupuesto, estado · `qc.py` revisión · `director.py` detección y descripción · `media.py` fotos/cuadros ·
`assemble.py` ffmpeg · `cli.py`.
