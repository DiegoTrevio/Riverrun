# CLAUDE.md — Vidios

## Qué es
Herramienta de Diego: el usuario sube 1+ fotos de **cualquier producto** (calzado, reloj, perfume, bebida,
tecnología, genérico) o vehículo (moto, carro, racer) y salen **varios comerciales cinematográficos ultra
realistas del mismo estilo** (campaña con variantes) usando la **API de Higgsfield**. Referencia de estilo:
comerciales tipo "Videos Cinematográficos IA" (Porsche 911 en terreno volcánico, hora azul, dron siguiendo un
drift, macro, toma heroica final, vertical 9:16): oscuro, dramático, premium.

Objetivo de diseño: usar la API de Higgsfield lo más posible, que todo sea personalizable por YAML sin tocar
código, que el producto salga idéntico a las fotos, barato (tiers + presupuesto) y casi sin errores (QC).

Conceptos: **subject** = perfil en `config/subjects/<tipo>.yaml` con `category: product|vehicle`, `noun`,
`physics`, `interaction`, `extra_constraints`, `default_shotlist`, `campaign_styles` (se acepta la clave vieja
`vehicle:` y la carpeta `vehicles/`). En tomas/estilos, los textos pueden ser dict por tipo → categoría →
`default`, y usar `{noun}`/`{interaction}`; estilos tienen `environment_overrides`/`light_overrides`.
**variants** en project.yaml = comerciales distintos (estilo/tomas/notas/formato); salida en
`output/variants/<nombre>/`, uploads y descripción compartidos en `output/shared.json`.

## Cómo funciona
`fotos (refs/) → [director: Claude describe el vehículo] → [fotograma clave opcional] → video por referencias
(Seedance 2.5 por defecto, Kling O3 alternativo) → ffmpeg monta final.mp4`

- `vidios/higgsfield.py`: cliente REST. Base `https://api.higgsfield.ai`, auth `Key ID:SECRET`,
  `POST /{model-path}` con `Idempotency-Key`, `GET /requests/{id}/status`, uploads vía
  `POST /files/generate-upload-url` → PUT presignado (sin credenciales) → `public_url`. Resultado en `video.url`.
- `vidios/prompts.py`: arma prompt (refs → sujeto → acción → cámara → lugar/luz → look → física → realismo →
  restricciones) y payload genérico mapeado por `settings.models.<m>.fields`. Recorta por prioridad si excede
  `prompt_max_chars`.
- `vidios/pipeline.py`: orquesta; estado en `projects/<p>/output/state.json` separado por nivel
  (`tiers.borrador|final|hd`, con `spent_usd` y `ledger`); envía todas las tomas, polling en conjunto, QC de
  cada take, reintentos guiados (`fix_hint` del QC → "Important fix:" en el prompt) hasta `qc.max_retries`,
  selección automática del mejor take (respeta `manual` si el usuario eligió con `elegir`), tope
  `budget.max_usd` (se cobra el estimado al enviar). En final/hd usa el borrador aprobado como `video_urls`.
- `vidios/qc.py`: Claude compara cuadros vs fotos → vehicle_match/artifacts/realism/follows_shot, pisos duros en
  fidelidad (≥6) y artefactos (≥5). Un error de QC nunca detiene la corrida.
- `vidios/media.py`: HEIC/enormes → JPEG (`refs_ready/`), extracción de cuadros para QC.
- `vidios/director.py`: Claude (visión) → descripción exacta del vehículo, cacheada por hash de fotos.
- `vidios/assemble.py`: ffmpeg (normaliza tamaño/fps/audio, xfade, música, texto con `textfile`).
- `vidios/cli.py`: comandos en español `crear` (fotos → proyecto; Claude clasifica el tipo con
  `director.classify_subject`; `--variantes N`, `--generar`), `nuevo, opciones, plan, generar, todo, campana,
  estado, elegir, montar, lote`; flags `--calidad borrador|final|hd`, `--variante`, `--presupuesto`, `--sin-qc`.
- `config/`: `settings.yaml` (modelos, realismo, restricciones), `vehicles/`, `styles/`, `shotlists/`.
  Un proyecto puede sobrescribir todo en `projects/<p>/project.yaml` o traer sus propios YAML.

## Comandos
```bash
pip install -e ".[dev,director]"
pytest                                  # 31 pruebas, API y Claude simulados + ffmpeg real + fotos→campaña
python -m vidios crear fotos/ --generar # flujo completo
python -m vidios plan ejemplo-perfume   # ver prompts/costo sin gastar
python -m vidios todo <proyecto>        # requiere HF_API_KEY_ID/HF_API_KEY_SECRET (+ ANTHROPIC_API_KEY para QC)
```

Costos (Higgsfield, aprox.): Seedance 2.5 publica $0.0738/s como tarifa mínima; en créditos 480p:720p:1080p ≈
24:56:128, de ahí `price_per_second_usd` por resolución. Seedance 2.0 cuesta ~$0.93/s en la API: no usarlo.
Default `final` = 720p. Comercial de 5×5 s ≈ $1.85 borrador / $4.30 final / $9.85 hd por pasada.

## Pendiente / sin verificar (prioridad)
1. **Nunca se ha corrido contra la API real.** Primera corrida: 1 toma, 1 take (`generar <p> --tomas 01 --takes 1`)
   y revisar la respuesta real. Si un campo no coincide, corregir en `config/settings.yaml` (no en código).
2. La sintaxis `@Image1` en el prompt de Seedance 2.5 en Higgsfield no está documentada; es `reference_syntax`
   en settings. Confirmar en el API Playground de la consola.
3. Los precios en `price_per_second_usd` son aproximados: después de la primera corrida real, compara el saldo
   descontado en la consola con `ledger` de state.json y ajusta.
3b. Calibrar el QC con videos reales: si rechaza tomas buenas o aprueba malas, ajustar `qc.min_score` y los
   pisos en `qc.py` (`HARD_FLOORS`). Verificar que la URL de un borrador (`video.url`) sea aceptada como `video_urls`.
4. `keyframes.model_path` está vacío: falta el path de un modelo de edición de imagen con referencias de la consola.
5. Ideas siguientes: versión artifact en claude.ai usando el conector MCP de Higgsfield
   (`https://mcp.higgsfield.ai/mcp`, créditos del plan, sin API key); integración con Viralize para publicar.

## Reglas
- UX, mensajes y docs en **español**; identificadores de código en inglés; prompts al modelo en inglés.
- Nunca subir `.env`, `projects/*/output/` ni fotos de clientes (`projects/*/refs/*`); ya están en `.gitignore`.
- Nada de llaves en el frontend ni en artifacts.
- Comportamiento nuevo → agregar opción YAML con default, no hardcodear. Mantener `pytest` en verde.
- Realismo: una acción + un movimiento de cámara por toma, tomas de 4–6 s, describir física, no adjetivos.
