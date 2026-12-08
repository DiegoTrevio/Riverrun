# Vidios 🏍️🏎️

Comerciales cinematográficos **ultra realistas** de cualquier vehículo (moto, carro, racer…) usando la
**API de Higgsfield**. Le das 3–6 fotos de tu vehículo y te devuelve un comercial vertical tipo
"Videos Cinematográficos IA": dron siguiendo un derrape, macro de la rueda, tracking lateral, detalle y toma heroica.

```
fotos del vehículo ─► Claude describe el vehículo exacto (opcional)
                   ─► (opcional) fotograma clave por toma
                   ─► Seedance 2.5 / Kling O3 por referencias (Higgsfield API, todas las tomas en paralelo)
                   ─► ffmpeg: 9:16, transiciones, motor + música, texto ─► final.mp4
```

## 1. Instalación (una vez)

```bash
git clone https://github.com/DiegoTrevio/Vidios.git && cd Vidios
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -e ".[director]"
cp .env.example .env                                    # y pega tus llaves
```

También necesitas **ffmpeg** (`brew install ffmpeg` · `winget install ffmpeg`).

Llaves:
- **Higgsfield API**: en <https://console.higgsfield.ai>. Es un saldo en dólares **separado** de tu plan de higgsfield.ai (mínimo $5).
- **Anthropic** (opcional): Claude mira tus fotos y escribe la descripción exacta del vehículo, que es lo que más fidelidad da.

## 2. Hacer un video

```bash
python -m vidios nuevo ducati --tipo moto --estilo noche-azul
# copia 3-6 fotos a projects/ducati/refs/  (frente 3/4, lateral, trasera, rueda; buena luz, sin filtros)
python -m vidios plan ducati --describir     # ve los prompts y el costo SIN gastar
python -m vidios todo ducati                 # genera + monta -> projects/ducati/output/final.mp4
```

Otros comandos:

| Comando | Qué hace |
|---|---|
| `opciones` | lista tipos de vehículo, estilos, tomas y modelos |
| `generar <p> --tomas 01,03` | genera solo esas tomas |
| `generar <p> --takes 3` | 3 variaciones por toma |
| `generar <p> --tomas 02 --rehacer` | vuelve a generar una toma que no te gustó |
| `estado <p>` | ver cada toma y take (★ = el que se usa) |
| `elegir <p> 02 3` | usar el take 3 de la toma 02 |
| `montar <p>` | rearmar el video final (gratis, no llama a la API) |

Si se corta la conexión o cierras la terminal, **vuelve a correr el mismo comando**: retoma lo que estaba en proceso
y no vuelve a cobrar lo que ya terminó.

## 3. Personalizar (todo es YAML, sin tocar código)

| Quiero… | Edita |
|---|---|
| Cambiar tomas, duración, quitar/agregar tomas, notas por toma | `shots:` en `projects/<p>/project.yaml` |
| Otro look (luz, lugar, cámara, color) | `config/styles/*.yaml` (copia uno y cámbialo) |
| Un tipo de vehículo nuevo (cuatrimoto, camión, jet ski…) | `config/vehicles/*.yaml` |
| Una estructura distinta de comercial | `config/shotlists/*.yaml` |
| Otro modelo de Higgsfield | `models:` en `config/settings.yaml` (copia el path desde la consola) |
| Formato 16:9, 1:1, 720p | `format:` en el proyecto |
| Música, título, texto final, transición | `edit:` en el proyecto |

Un proyecto también puede traer sus propios `styles/`, `vehicles/` o `shotlists/` dentro de su carpeta.
Mira `projects/ejemplo-moto/project.yaml`, que usa todas las opciones.

## 4. Reglas para que se vea 100 % real

1. **Fotos de referencia buenas** = vehículo fiel. Varios ángulos, nítidas, luz pareja, sin gente ni texto encima.
2. **Una acción + un movimiento de cámara por toma.** Tomas de 4–6 s. Para un comercial largo, haz más tomas, no tomas más largas.
3. **Física, no adjetivos.** "Polvo que sale de la llanta trasera" funciona; "épico, cinematográfico" no hace nada.
4. **Genera 2–3 takes** por toma y quédate con el mejor (`--takes 2` + `elegir`).
5. Los logos y el texto se ponen en la edición, no se le piden al modelo.
6. Si una toma deforma el vehículo: usa `extra:` en esa toma, simplifica la acción o prueba `model: kling-o3-ref`.

## 5. Fotograma clave (opcional, más control)

En `config/settings.yaml` → `keyframes.enabled: true` y pon en `model_path` un modelo de **edición de imagen con
referencias** de tu consola de Higgsfield. Cada toma genera primero una imagen fija perfecta y luego la anima.
Cuesta una imagen extra por toma.

## Costos aproximados

`plan` te da el estimado antes de gastar. Como referencia, 5 tomas de 5 s en Seedance 2.5 ≈ $1.85 USD por take.
Los precios en `settings.yaml` son aproximados; confirma en la consola.

## Desarrollo

```bash
pip install -e ".[dev,director]" && pytest
```

Estructura: `vidios/higgsfield.py` (cliente API: uploads, submit, polling, reintentos, idempotencia) ·
`prompts.py` (constructor de prompts/payloads) · `pipeline.py` (orquestación y estado) · `director.py` (Claude) ·
`assemble.py` (ffmpeg) · `cli.py`.
