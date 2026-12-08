# Vidios 🏍️🏎️

Comerciales cinematográficos **ultra realistas** de cualquier vehículo (moto, carro, racer…) usando la
**API de Higgsfield**. Le das 3–6 fotos de tu vehículo y te devuelve un comercial vertical tipo
"Videos Cinematográficos IA": dron siguiendo un derrape, macro de la rueda, tracking lateral, detalle y toma heroica.

Pensado para producir **barato, constante y casi sin errores**:

- **Control de calidad automático**: Claude revisa cada toma contra tus fotos (¿es el mismo vehículo? ¿se deforma?
  ¿ruedas de más? ¿parece CGI?) y le pone calificación. Solo las tomas que fallan se vuelven a generar, con una
  corrección específica en el prompt. Al final se queda solo con el mejor take de cada toma.
- **Paga solo lo necesario**: tienes tres niveles de calidad (borrador 480p, final 720p, hd 1080p), un tope de presupuesto
  por proyecto y un registro de cada centavo. Si algo se corta, retoma sin volver a cobrar.
- **Robusto**: convierte solo las fotos HEIC del iPhone o muy pesadas, reintenta cuando la API responde con error 429/5xx,
  y si una toma falla las demás siguen. En modo lote, un proyecto con error no detiene a los otros.

```
fotos ─► preparar (HEIC→JPG) ─► Claude describe el vehículo ─► Seedance 2.5 por referencias (todas las tomas en paralelo)
      ─► QC con Claude ─► reintento guiado de lo que falló ─► mejor take por toma ─► ffmpeg ─► final.mp4
```

## 1. Instalación (una vez)

```bash
git clone https://github.com/DiegoTrevio/Vidios.git && cd Vidios
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -e ".[director]"
cp .env.example .env                                    # y pega tus llaves
```

También necesitas **ffmpeg** (`brew install ffmpeg` · `winget install ffmpeg`).

- **Higgsfield API** (<https://console.higgsfield.ai>): saldo en dólares **separado** de tu plan (mínimo $5).
- **Anthropic** (<https://console.anthropic.com>): activa la descripción del vehículo y el control de calidad.
  Sin esta llave todo funciona, pero sin revisión ni reintentos automáticos.

## 2. Hacer un video

```bash
python -m vidios nuevo ducati --tipo moto --estilo noche-azul
# copia 3-6 fotos a projects/ducati/refs/  (frente 3/4, lateral, trasera, rueda; buena luz, sin filtros)
python -m vidios plan ducati --describir     # prompts, costo por toma y comparación por calidad, SIN gastar
python -m vidios todo ducati                 # genera (720p) + QC + reintentos + monta -> output/final_….mp4
```

### Receta recomendada (calidad máxima al menor costo)

| Situación | Comando | Costo aprox. (5 tomas × 5 s) |
|---|---|---|
| Vehículo o estilo **ya probado** | `todo <p>` (final 720p + QC) | ~$4.30 + reintentos solo si algo falla |
| Vehículo o estilo **nuevo** | `generar <p> --calidad borrador` → revisar → `todo <p>` | ~$1.85 borrador + ~$4.30 final |
| Cliente / toma héroe | `todo <p> --calidad hd` | ~$9.85 |

Cuando ya existe un borrador aprobado, la versión final lo usa como **referencia de movimiento**, así que sale
parecida a lo que aprobaste en vez de ser una tirada nueva al azar.
Los precios son estimados (ver `config/settings.yaml`); `plan` siempre te dice cuánto costaría antes de gastar.

### Comandos

| Comando | Qué hace |
|---|---|
| `opciones` | lista tipos de vehículo, estilos, tomas, modelos y calidades |
| `plan <p> [--calidad X]` | prompts y costo sin gastar |
| `generar <p> --tomas 01,03` | genera solo esas tomas |
| `generar <p> --tomas 02 --rehacer` | vuelve a generar una toma desde cero |
| `generar <p> --presupuesto 5` | tope de gasto para esta corrida |
| `generar <p> --sin-qc` | sin revisión automática (más barato, más riesgo) |
| `estado <p>` | cada toma/take con su calificación de QC y el gasto (★ = el que se usa) |
| `elegir <p> 02 3` | usar a mano el take 3 de la toma 02 |
| `montar <p>` | rearma el video con la mejor calidad disponible por toma (gratis, no usa la API) |
| `lote --todos` | genera y monta todos los proyectos que tengan fotos |

Si se corta la conexión, **vuelve a correr el mismo comando**: retoma lo que estaba en proceso y no recobra.

## 3. Personalizar (todo es YAML, sin tocar código)

| Quiero… | Edita |
|---|---|
| Cambiar tomas, duración, quitar/agregar tomas, notas por toma | `shots:` en `projects/<p>/project.yaml` |
| Copiar el movimiento de cámara de un clip que me gusta | `shots.<id>.video_refs: ["clips/referencia.mp4"]` |
| Otro look (luz, lugar, cámara, color) | `config/styles/*.yaml` (copia uno y cámbialo) |
| Un tipo de vehículo nuevo (cuatrimoto, camión, jet ski…) | `config/vehicles/*.yaml` |
| Otra estructura de comercial | `config/shotlists/*.yaml` |
| Qué tan estricto es el QC, cuántos reintentos | `qc:` en `config/settings.yaml` |
| Tope de gasto | `budget.max_usd` |
| Resoluciones / audio de cada calidad | `tiers:` |
| Otro modelo de Higgsfield | `models:` (copia el path desde la consola) |
| Música, título, texto final, transición | `edit:` en el proyecto |

Mira `projects/ejemplo-moto/project.yaml`, que usa todas las opciones.

## 4. Reglas para que se vea 100 % real

1. **Fotos buenas = vehículo fiel.** Varios ángulos, nítidas, luz pareja, sin gente ni texto encima.
2. **Una acción + un movimiento de cámara por toma**, de 4–6 s. Para un comercial más largo, agrega tomas.
3. **Física, no adjetivos.** "Polvo que sale de la llanta trasera" funciona; "épico" no hace nada.
4. Los logos y el texto se ponen en el montaje, no se le piden al modelo.
5. Si una toma falla el QC varias veces: revisa `estado`, escribe un `extra:` en esa toma, simplifica la acción
   o cambia esa toma a `model: kling-o3-ref`.

## 5. Fotograma clave (opcional)

`keyframes.enabled: true` y `model_path` con un modelo de edición de imagen con referencias de tu consola.
Cada toma genera primero una imagen fija y luego la anima. Cuesta una imagen extra por toma.

## Desarrollo

```bash
pip install -e ".[dev,director]" && pytest      # 23 pruebas: API simulada, QC simulado y ffmpeg real
```

`vidios/higgsfield.py` cliente API · `prompts.py` prompts/payloads · `pipeline.py` orquestación, QC, reintentos,
presupuesto y estado · `qc.py` revisión con Claude · `media.py` fotos y cuadros · `director.py` descripción ·
`assemble.py` ffmpeg · `cli.py`.
