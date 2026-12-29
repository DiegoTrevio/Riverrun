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
- `vidios/truth.py`: que ninguna pieza muestre algo falso. `copy.revision` {ok, problemas, revisada, producto real|redibujado}
  en cada imagen; perfiles `real_only` (`config/subjects/inmueble.yaml`) que la IA nunca dibuja; `truth_rule` en settings.
  Si agregas un trabajo que crea imágenes, entrega su `revision`. Pruebas: `tests/test_truth.py`.
- `vidios/qc.py`: Claude compara cuadros vs fotos → vehicle_match/artifacts/realism/follows_shot, pisos duros en
  fidelidad (≥6) y artefactos (≥5). Un error de QC nunca detiene la corrida.
- `vidios/media.py`: HEIC/enormes → JPEG (`refs_ready/`), extracción de cuadros para QC.
- `vidios/director.py`: Claude (visión) → descripción exacta del vehículo, cacheada por hash de fotos.
- `vidios/assemble.py`: ffmpeg (normaliza tamaño/fps/audio, xfade, música, texto con `textfile`).
- `vidios/images.py`: fotos de producto con modelos de imagen por referencias (`settings.image_models`, default
  Nano Banana Pro edit). Jobs = `config/imagesets/<set>.yaml` (héroe, detalle, lifestyle, interacción, cenital,
  catálogo con `style_override: neutral`) + un fondo por plantilla de diseño (`fondo-<plantilla>`, compuesto con
  el `background.layout` de la plantilla = espacio libre para texto). Mismo State con tier `imagenes`, QC con
  `media="image"`, reintentos guiados, presupuesto `images.max_usd`. 404 + `verified: false` → error accionable.
- `vidios/design.py`: diseños (`config/designs/*.yaml`: post-feed 1080x1350, historia 1080x1920, banner 1200x628).
  La IA nunca escribe texto: Pillow compone `copy` (título/subtítulo/CTA/precio) con auto-ajuste, contraste
  WCAG ≥4.5 (velo difuminado), sombra suave, logo/colores/fuente de `brand`. Copy faltante → `director.write_copy`
  (cacheado en state `copy_auto`, límites de palabras, sin precios inventados).
- **Modo fiel** (`fidelity.default_mode: composite`, por toma `mode:`): `cutout.py` recorta la foto real
  (rembg/colorkey con flood-fill desde el borde, caché por hash; `VIDIOS_CUTOUT_METHOD` lo sobrescribe), la IA genera
  solo una escena VACÍA (`settings.default_scene_model`, t2i, sin enviar fotos del producto) y `composite.py` pega el
  producto pixel exacto + integración (`composite:` en settings): `clean_alpha`/`defringe`, `harmonize` (exposición/WB
  global en lineal, 0 = exacto), `light_wrap`, grano igualado, `ground_line` (envolvente convexa inferior → puntos de
  contacto reales en perspectiva) para oclusión + sombra bajo el producto, `cast_shadow` según `light_from`.
  `cutout.photo_view` (Claude o `hero_view` en YAML, caché `output/cutouts/view-*.json`) pone cámara y luz de la foto
  en el prompt de escena (`fidelity.match_camera`). Aviso si `upscale > max_upscale`. QC con `media="composite"`.
- **Física por toma**: perfiles con `physics` (materiales, siempre) y `physics_motion` (solo tomas con `motion: true`;
  fotos nunca), vía `prompts.physics_for`; `prompts.look_of` une camera_look + grade.
- **Editable**: `layers.py` → `editable/<nombre>/` con `editor.html` autocontenido, PSD (pytoshop, zip), SVG con texto vivo,
  `capas/`, `doc.json` (`editable.formats`). `images.edit_image` (CLI `editar`): fiel = regenera escena con
  "Edit request" acumulado; generada = edición IA con la imagen actual como primera ref. `images.recompose` (CLI
  `imagenes --recomponer`) es gratis.
- **App web** (`vidios/webapp.py` + `vidios/web/index.html`, CLI `app`, extra `[app]` FastAPI): solo 127.0.0.1;
  llaves en `.env` del servidor (la página solo ve booleanos en `/api/estado`). Endpoints `/api/proyectos` (crear con
  `cli.create_project`, leer, PUT solo `brand`/`copy`, logo), `/estimar` (solo lo que falta), `/generar`, `/textos`
  (gratis), `/editar`; trabajos en hilo, uno por proyecto, log por polling `/api/trabajos/{id}`; `/archivos/` solo
  sirve `output|refs|brand`. Modelos de Higgsfield por corrida (`modelo_escena`/`modelo_foto`, filtrados por
  `image_models.*.uses: [escena|foto]`).
- **Plantillas promo**: `oferta` (kinds `tag`, `discount` = sello circular calculado con `design.discount_text`,
  `price_before` tachado, `deadline` con `prefix`), `carrusel` (`slides:` con `role: portada|beneficio|cierre`, un
  solo fondo; `design.resolve_slides` + `director.write_slides` con caché `slides_auto_N`), `ad-cuadrado`,
  `google-rectangulo`. Colores `accent`/`on_accent`. `images.all_design_names` para editar/recomponer cualquiera.
- **Pósters de motos**: plantillas `poster-pista`, `ficha-tecnica`, `agencia`, `financiamiento` con `style_override`
  (`pista-lluvia`, `estudio-claro`, `agencia`, `neon-rojo`) y `composite:` propio. Fuentes OFL en `vidios/fonts/`
  (`font: display|wide|italic|bold|regular`, `brand.fonts.*` las cambia). Texto-arte (`ART_KEYS`: `effect: grunge`,
  `skew`, `outline`, `marks`, `watermark`, `underline`, `rotate`, `fit: width`) → capa `art` + `raster: true` (el
  editor/SVG no lo redibujan). Kinds `specs` (copy.specs, nunca inventadas), `offer_box` (finance_label/value/term),
  `logos` (brand.partner_logos), `logo2`, `line`, y textos `model|tagline|legal|footer|price_label` o `field:`.
  `background.user_photo` (p. ej. `brand/fachada.*`) usa una foto real y salta la generación. Nombres de capa
  seguros (`layers._file_safe`).
- **Personalización**: `design.design_template` = YAML (proyecto gana) + `design_overrides.<plantilla>`
  (`apply_design_overrides`: style, layout, product_scale/shift desde el piso, title_font/color, hide, elements).
  `background_id` cambia solo con style/layout (escena nueva; la anterior queda y se usa mientras tanto);
  `design_of_background` mapea id→plantilla. App: botón Ajustar (`_clean_overrides` valida). Robustez: placa
  automática de logo con poco contraste (`_plated`), `fit: width` pasa a 2 líneas si quedaría chico (`min_fill`),
  `///` solo en la primera línea, `line` con `from: price, to: product`.
- `vidios/cli.py`: comandos en español `crear` (fotos → proyecto; Claude clasifica el tipo con
  `director.classify_subject`; `--variantes N`, `--generar`), `nuevo, opciones, plan, generar, todo, campana,
  imagenes, disenos, estado, elegir, montar, lote`; flags `--calidad borrador|final|hd`, `--variante`,
  `--presupuesto`, `--presupuesto-imagenes`, `--sin-qc`, `--que videos,imagenes,disenos` (default los tres),
  `disenos --sin-generar` (recomponer gratis), `estado/elegir --imagenes`. Con variantes y sin `--variante`:
  `generar/todo/imagenes/disenos/montar` corren en TODAS (`cli._each`, una que falla no detiene las demás);
  `elegir/editar` piden `--variante` (`cli._single`). `elegir` sin `--calidad` busca el take en la mejor calidad
  (`settings.tier_priority`, también usado por `montar`; económico nunca gana a hd/final). La app abre la primera variante.
- Recorte sin IA (`colorkey`) solo con fondo liso: `cutout.min_plain_border` (3 de 4 lados, mediana por lado);
  si no, error claro antes de gastar (instalar rembg). Prueba de estrés de la CLI con fotos reales: todos los tipos,
  calidades y comandos pasan con Higgsfield simulado.
- **Fase 1 (réplica mejorada de Holo; plan en el doc "Vidios vs Holo")**:
  - `brand_dna.py` (CLI `marca <url>`): sitio/Shopify → `marcas/<slug>/brand.yaml` (claves de `brand:` + voice, audience,
    offer, contact, `sources` con cita verificada textual, `confirmed`), `brand/logo.*`, `fuente/productos.json`. Nunca
    manda precios a Claude; cita que no aparece en el sitio se descarta. `marcas/` está en `.gitignore`.
  - `brand_edit.py` + pantalla Marcas en la app (`/api/marcas…`, `/archivos-marca/` solo sirve `brand/`) + CLI
    `marca-confirmar`. Editar un campo lo confirma.
  - `catalog.py` (CLI `catalogo importar|vincular|lista`): producto = proyecto con `marca: <slug>`; `config.load_project`
    hereda la marca (solo campos confirmados si `brand_dna.use_only_confirmed`; el proyecto gana). Re-importar respeta
    ediciones a mano (`catalog_import.hashes`).
  - `ads.py` + `ad_copy.py` (CLI `anuncios`): Meta/TikTok/Google con `safe_zone` (design.py la impone), textos con
    límites (`ads.copy_limits`), ZIP + `textos.csv` por plataforma, Google ≤5 MB y versión `-limpia` sin texto (Display y
    Demand Gen no aceptan texto sobre la imagen). Zona de TikTok `verified: false`.
  - `video_ad.py` (CLI `video-anuncio`): 9:16 de 15 s con las tomas existentes + `cierre-video` (precio solo de
    `copy.price`, botón de `ads.objectives`); gratis.
  - `cutout_batch.py` (CLI `catalogo recortar|aprobar`, auto tras `importar` con `catalog.auto_cutout`): revisión en
    `output/cutouts/review.json` (`approved` vale solo para `hero_sha`; foto principal en `subject.hero_ref`). Con
    `catalog.require_cutout_approval`, un recorte sin aprobar bloquea el modo fiel antes de gastar (`require_approved`).
    App: catálogo en el perfil de marca, selector de marca al crear producto, panel "Anuncios y video" por producto.
- **Servicio interno de Riverrun** (`vidios/service.py` + `service_jobs.py` cola, `service_kinds.py` estimar/correr
  por tipo, `service_work.py` espacio por cuenta, `service_models.py` pydantic estricto; CLI `servicio`, `uvicorn
  vidios.service:app`). Contrato: `chatbot-platform/docs/motor-creativo.md` (si cambia, se cambia ahí primero).
  Bearer `MOTOR_TOKEN` (no arranca sin él salvo `MOTOR_ALLOW_NO_TOKEN=1`), datos en `MOTOR_DATA_DIR`
  (`cuentas/<cuenta>/marca/brand.yaml`, `.../marca_extraida/`, `.../productos/<id>/` = proyecto normal con
  `marca_dir: ../../marca`, que `config.load_project` hereda como `marca:`), cola JSON en `trabajos/` (atómica, uno
  activo por producto, idempotency_key, reinicio → se retoma hasta `service.max_resumes`, retención
  `MOTOR_JOB_RETENTION_DAYS`). `budget_usd` = tope de la corrida (gastado = delta del `ledger` de todos los state.json
  del producto); cancelar = el cliente de Higgsfield ya no sube ni envía nada. Modo fiel sin recorte aprobado →
  `blocked_cutout`. Opciones en `settings.yaml → service:`. Pruebas: `tests/test_service.py`.
- **Dirección creativa** (`vidios/brief.py`): `brief` del proyecto (o de un trabajo del servicio, `with_brief`) → Claude
  (`settings.direction`) lo vuelve `environment/light/mood/props/palette/avoid` en inglés, caché `output/direccion.json`
  por hash del brief; sin llave va como nota. `prompts.style_value` usa lugar y luz del brief; `art_direction` y
  `constraints_for` (con `avoid` y `anti_ai_look`) entran en fotos, escenas, primeros cuadros y video. Trabajos con
  `style_override` (catálogo neutral) lo ignoran (`_with_style` pone `_no_direction`). Cada take guarda `direction` (y
  los primeros cuadros `keyframe_direction`): `brief.is_current` hace que lo de otro brief cuente como pendiente en
  `generate`, `generate_images`, `_image_todo` y `_est_comercial`; un borrador de otro brief no se usa de referencia. El QC
  recibe `qc_text` para revisar que se cumpla el pedido.
- **Realismo**: `realism` (video), `realism_photo`, `realism_scene`, `photo_camera` y `lens:` por foto del set (lenguaje
  de cámara real en vez de adjetivos), `anti_ai_look` en las restricciones. Escenas: `default_scene_model: grok-image-2`
  (Grok Imagine Image 2.0, `xai/grok-imagine-image-2.0`, $0.04, esquema verificado dic 2026). Nivel `realista`:
  `seedance-2.5-i2v` (`bytedance/seedance-2.5/image-to-video`, `image_url` + `end_image_url`) desde el primer cuadro fiel.
  **Que no parezca IA** (pruebas en `tests/test_se_vea_real.py`): `realism_people` (piel, manos, mirada) entra con
  `prompts.people_text` solo si la toma, el guion o el pedido muestran personas; `realism_phone` para el presentador a
  cámara (celular, no comercial; con `cine` vuelve a `realism`); `realism_core` = frase corta que resiste los límites
  chicos. `anti_ai_look` es para video; fotos y escenas usan `anti_ai_photo`, en positivo (la guía de Grok Imagine pide no
  listar prohibiciones ni nombrar polvo o rayones). `prompts.fit_sections` recorta por prioridad y nunca pierde la última
  sección (sin producto, personas ni letras). `look_of` omite el color del estilo si el pedido trae luz o ambiente, y en
  fotos omite su lente de cine. QC: `HARD_FLOORS["realism"] = 6`. Montaje: `edit.fps`/`video_ad.fps` = `auto` conserva los
  cuadros por segundo de las tomas (`assemble.edit_fps`); 24 → 30 repetía cuadros.
- **Fidelidad del video** (`vidios/anchors.py`, pruebas en `tests/test_realismo.py`; niveles `realista`, `realista_hd`
  1080p y `realista_kling` = Kling O3 con `first_frame_url` + `last_frame_url` + fotos, por `tiers.<n>.first_frame`).
  Claves de nivel: `anchors` (ancla doble: `images.end_keyframe` recorta el primer cuadro con `end_frame.zoom/shift` o la
  regla `end_frame.by_camera`; se manda en `models.<m>.last_frame_field`; tomas que se alejan van sin último cuadro),
  `safe_motion` (`Project.shots` → `anchors.safe_shot`: tope `max_seconds`, `unsafe` en cámara / `unsafe_action` en la
  acción → `fallback_*`, salvo `can_orbit`: modelo con fotos y ≥ `min_photos_to_orbit`; y la restricción en el prompt) y
  `fidelity` (`pipeline.review`: `anchors.check_take` compara inicio/mitad/final del video con el primer cuadro y la
  ventana interpolada hacia `end_keyframe_window`, con `slack`; reprobada = `qc` con `source: fidelidad` → repetición
  con `fix_hint`, aun sin Claude). El take guarda `keyframe_rect`, `end_keyframe_url/_file/_window`.
  `generate(preview=True)` / servicio `comercial` con `vista_previa` = solo cuadros (`pipeline.preview_files`); la
  corrida normal los reutiliza y el estimado no los vuelve a cobrar. Umbrales sin calibrar con video real.
- **Publicidad aparte**: plantillas con `section: publicidad` (Meta, TikTok, Google, `ad-cuadrado`, `cierre-video`); el
  trabajo `disenos` del servicio las rechaza (`service_kinds.is_ad_template`), solo salen por `anuncios`/`video_anuncio`.
- **Estudio de imagen** (`vidios/studio.py`, trabajos `ideas`, `variaciones`, `clonar`, `traducir`, `editar`; pruebas en
  `tests/test_studio.py`): ideas = Claude → `output/estudio/ideas-<trabajo>.json` (sin cifras fuera de los datos del
  producto, `pedido` pasa por `brief._scrub`). Variaciones/clones = trabajos fieles extra (`images.image_jobs(extra=)`,
  `generate_images(extra_jobs=)`) con id `var|clon-<clave>-<n>`, clave = prefijo+formato+hash del pedido(+referencia,
  +id del trabajo si `nuevas`); se guardan en `output/estudio/piezas.json` con su `brief` para que `edit_image` los
  encuentre y los edite con su propio look. Clonar: referencia en `<producto>/estilo/<sha8>.<ext>` (`POST …/referencias`),
  Claude visión → `estilo-<sha8>.json` → `studio.clone_brief`. Traducir: `translate_project_copy` (en memoria, caché
  `traduccion-<idioma>-<hash>.json`, un número distinto = se deja el original, precios nunca se mandan) +
  `render_designs(out_dir=output/traducciones/<idioma>)`. Editar: `plan_edit` (Claude) → textos/color en
  `design_overrides.<plantilla>` (`copy` por plantilla gana sobre el copy del producto en `render_designs`) y escena con
  `images.edit_image`. Ajustes en `settings.yaml → studio`. Sin `ANTHROPIC_API_KEY`, `/estimar` los bloquea (menos variaciones).
- **Estudio de video** (`vidios/video_studio.py` + `video_scripts.py` + `video_studio_models.py`, ajustes en
  `config/video_studio.yaml`; kinds `video_ideas|video_guion|video_presentador|video_clonar|video_variaciones|
  video_traducir`, inspirados en las funciones de video de Holo con nombres e interfaz propios). Guion = escenas
  `{visual (inglés), voz}` + `cierre`; Seedance 2.5 por referencias (o `seedance-2.5-i2v` con `foto` como primer cuadro),
  diálogo entre comillas en el prompt y `generate_audio`. Presentadores ficticios con retrato generado una vez por
  cuenta (`cuentas/<c>/presentadores/<id>.png`, Grok Imagine) y pasado como `@Image1`. Clonar sube el video
  (`POST …/videos-referencia`, ≤30 s) como `video_urls` y Claude describe su estructura (caché
  `output/estudio-video/referencias/`). Variaciones/traducción parten de `videos/<run>/meta.json` y usan el video base
  como referencia. Bloqueos antes de gastar: palabras > `palabras_por_segundo` × duración y precios que no estén escritos
  igual que `copy.price`. Pruebas: `tests/test_video_studio.py`.
- **Herramientas sobre un video ya hecho** (`vidios/video_tools.py`, `settings.yaml → video_tools`; kinds
  `video_corregir` = Seedance 2.5 video-edit, `video_alargar` = video-extend (si Higgsfield devuelve solo la parte nueva
  se une al original con ffmpeg), `video_cambiar_producto` = Genjutsu object swap, `video_mover` = Genjutsu motion
  transfer). Fuente: `video` del estudio, `referencia` subida o `comercial` de una calidad. Precios sin publicar:
  `price_verified: false`, estimado alto. **Revisión** de cada video del estudio (`video_studio.yaml → revision`): ffmpeg
  gratis (reproducible, negro, congelado, sin sonido con voz) y `qc.review_take` con Claude; si falla, una corrección con
  video-edit (`worst_usd` ya la aparta) y `copy.revision = {ok, problemas, corregido}`. Pruebas: `tests/test_video_tools.py`.
- **Modo cine** (Cinema Studio 4.0, modelo `cinema-studio-4`, tier `cine`): referencias `<<<image_N>>>`
  (`prompts.adapt_tags`), controles en español → campos de la API (`prompts.cine_controls`, valores en
  `models.cinema-studio-4.controls`; el panel de Riverrun ofrece una selección y una prueba verifica que existan aquí).
- **Conceptos de anuncio** (`vidios/ads_studio.py`, kind `conceptos`, Publicidad): Higgsfield Ads Studio, sin texto por
  omisión; con `con_texto` solo título y botón del producto, nunca precios. Pruebas: `tests/test_ads_studio.py`.
- **Estudios de Marketing Studio** (`vidios/marketing_studio.py`, `settings.yaml → marketing_studio`; kinds `fotos_estudio`
  y `marketplace` en Contenido, `anuncios_graficos` en Publicidad): Product shots, Marketplace design y Graphic ads son
  `marketing-studio/image` con `preset_id` + `enhance_prompt: true` (1 foto, calidad alta), como sus playgrounds. Cada
  estilo busca su preset con `GET /marketing-studio/image/presets?search=` (`HiggsfieldClient.get_json`, caché 24 h en
  `<MOTOR_DATA_DIR>/cache/marketing-presets.json`); sin coincidencia, el `preset_id` del estudio; preset rechazado
  (400/404/422) → mismo pedido sin preset. Un pedido por imagen. Fotos y fichas sin letras; anuncios gráficos solo con
  título/subtítulo/botón del producto (bloquea si no hay), nunca precios. Precio por tokens: estimado por resolución.
  Pruebas: `tests/test_marketing_studio.py`.
- **Personaje de marca** (`vidios/ai_influencer.py`, kind `personaje`, `settings.yaml → ai_influencer`): AI Influencer
  (`higgsfield/ai-influencer`, sin `prompt`: `tier` + `brief` + `item_image_urls` con `con_producto`) → hoja 16:9 que se
  guarda como presentador propio de la cuenta (`presentadores/pj-xxxxxxxx.png` + `personajes/pj-….json` con nombre,
  descripción y voz); `video_studio.actor_of(id, project)` lo encuentra. Pruebas: `tests/test_ai_influencer.py`.
- **Modelo de imagen por trabajo**: `modelo_foto` / `modelo_escena` en `imagenes`, `variaciones` y `clonar`
  (`service_kinds.with_models`, validado contra `image_models.*.uses`); con modelo elegido, una foto hecha con otro modelo
  cuenta como pendiente y las variaciones forman otro juego. Nuevos en el catálogo: `seedream-5-pro-edit` (foto),
  `seedream-5-pro`, `ideogram-4`, `soul-standard` (escena). Kling Image 4.0 sin campos publicados. Pruebas:
  `tests/test_image_model_choice.py`. `marketing-studio-image`/`flare` cobran por tokens: estimado 0.48 (calidad alta 2k).
- **Extras de Higgsfield** (pruebas en `tests/test_higgsfield_extra.py`): `modelo_video` por trabajo en el estudio de
  video (modelos con `studio_role: referencias|primer_cuadro` en `models`; `video_studio.chosen_model` y `model_problem`
  bloquean voz sin `fields.audio`, duración fuera de rango, referencia o presentador sin soporte; `audio_values` de Kling
  = "on"). Nuevos: `minimax-h3-ref`/`-i2v` (2K, $0.065/s, sin audio), `pixverse-6-i2v` (estimado). `video_estilo` =
  Genjutsu Restyle (`video_tools.estilo`, preset por nombre exacto del catálogo `GET /models/higgsfield/genjutsu/restyle/
  v1.0/presets`, caché 24 h en `<data>/cache/genjutsu-restyle-presets.json`; precio publicado). `video_mover` con
  `economico` = Genjutsu Light (`video_tools.mover_ligero`, `max_source_seconds: 15`, campos no publicados en docs) y
  `presentador` (retrato primero en `image_urls`). Escenas `z-image-turbo` y `recraft-4-1` (`brand_colors_field: colors`
  → `prompts.brand_palette`). Sin integrar: Kling 4.0 y Kling Image 4.0 (precio sí, esquema no publicado); Lipsync,
  VoiceLab, Upscale, Relight, quitar fondo y Face Swap solo existen en la app web de Higgsfield.
- **Estilo visual** (`vidios/looks.py`, `settings.yaml → looks`, pruebas en `tests/test_looks.py`): `estilo_visual` en las
  opciones (`WithBrief`) o inferido del brief con reglas (`looks.infer`: «animado», «caricatura», «que no sea realista»…);
  `service_kinds.with_brief` → `looks.apply` lo deja en `project.data["look"]` (variantes del comercial lo heredan). Con un
  estilo no realista: `prompts._style_section` (nunca se recorta), keyframe/foto/escena con los textos del estilo,
  `constraints_for` usa `constraints`/`avoid` del estilo, `composite_first_frame` = False (el primer cuadro se dibuja con
  `keyframes.model_path`), `qc.review_take(style_rule=)` califica consistencia del estilo, `brief.brief_hash` incluye el
  estilo (lo de otro estilo se rehace), `looks.check_tier` rechaza `realista*`. Realista = prompts de siempre.
- `config/`: `settings.yaml` (modelos, realismo, restricciones), `vehicles/`, `styles/`, `shotlists/`.
  Un proyecto puede sobrescribir todo en `projects/<p>/project.yaml` o traer sus propios YAML.

## Comandos
```bash
pip install -e ".[dev,director,fiel,app]"
pytest                                  # 183 pruebas, API y Claude simulados + ffmpeg real + fotos→campaña completa
python -m vidios crear fotos/ --generar # flujo completo
python -m vidios plan ejemplo-perfume   # ver prompts/costo sin gastar
python -m vidios todo <proyecto>        # requiere HF_API_KEY_ID/HF_API_KEY_SECRET (+ ANTHROPIC_API_KEY para QC)
```

Costos (Higgsfield API, dic 2026): Seedance 2.5 "desde $0.118/s" (480p, open.higgsfield.ai/pricing); 720p/1080p con
la proporción 24:56:128 → 0.275 / 0.63. Comercial 5×5 s ≈ $3.05 borrador / $7.15 final / $16.40 hd.
**Nivel `economico`** (`tiers.economico.model`, default `hailuo-2.3-i2v` $0.0467/s, 6|10 s; alternativas `wan-3-i2v`,
`kling-2.5-turbo-i2v`): modelos con `input: image` + `first_frame_field`; cada toma arranca de un primer cuadro fiel
(`images.shot_keyframe`: escena vacía con el modelo de escena + producto real con `compose_take`, subido) ≈ $1.60 por
comercial. `keyframes.mode: composite`, `keyframe_box/anchor/framing` por toma, `reuse_on_retry`.
`prompts.shot_duration` ajusta a `durations` fijas; `first_frame_needed`/`keyframe_cost` entran en el estimado.

## Pendiente / sin verificar (prioridad)
1. **Nunca se ha corrido contra la API real.** Guía paso a paso para Diego: `PRUEBAS.md` (escalera de 7 pasos, ~$4.50,
   probada completa con Higgsfield simulado). Primera corrida: 1 toma, 1 take (`generar <p> --tomas 01 --takes 1`)
   y revisar la respuesta real. Si un campo no coincide, corregir en `config/settings.yaml` (no en código).
2. La sintaxis `@Image1` en el prompt de Seedance 2.5 en Higgsfield no está documentada; es `reference_syntax`
   en settings. Confirmar en el API Playground de la consola.
2b. Modo económico: probar con video real que Hailuo/Wan mantengan el producto del primer cuadro sin deformarlo
   y elegir el default; precios de Wan 720p/1080p y Soul Cinema son estimados.
3. Los precios en `price_per_second_usd` son aproximados: después de la primera corrida real, compara el saldo
   descontado en la consola con `ledger` de state.json y ajusta.
3b. Calibrar el QC con videos reales: si rechaza tomas buenas o aprueba malas, ajustar `qc.min_score` y los
   pisos en `qc.py` (`HARD_FLOORS`). Verificar que la URL de un borrador (`video.url`) sea aceptada como `video_urls`.
4. **Modelos de imagen verificados contra docs.higgsfield.ai (dic 2026)**: Nano Banana Pro y Seedream 4.5 NO están en
   el catálogo de la API (se quitaron). Ahora: `marketing-studio-image` (`marketing-studio/image`, default fotos),
   `marketing-studio-flare`, `qwen-image-3-edit` (`alibaba/qwen-image-3/edit`, 1–3 refs), `soul-cinema`
   (`higgsfield-ai/soul/cinema`, antes default de escenas; ahora `grok-image-2`), `soul-2` (`higgsfield-ai/soul/v2/standard`). Soul usa
   `resolution: 720p|1080p` y `batch_size`; Marketing/Qwen `1k|2k|4k`; ninguno acepta 4:5. Cada modelo tiene
   `allowed_fields` y `prompts.validate_payload` revisa antes de enviar (varios son `additionalProperties: false`).
   Precios con `price_verified: false` son estimados altos: confirmarlos con la consola tras la primera corrida.
   Índice de docs para agentes: https://docs.higgsfield.ai/docs/llms.txt; página por modelo
   `docs/models/<slug>/<workflow>.md`.
4e. `python -m vidios revisar [proyecto] [--probar [--video]]` (`vidios/doctor.py`, botón Revisar en la app):
   llaves (chequeo gratis: status de un id inexistente → 404 = llaves OK, 401 = mal), herramientas, modelos y
   TODOS los pedidos del proyecto contra el esquema; `--probar` = 1 imagen real con el modelo de escena más barato.
   Cliente: errores en español por código (401/403 saldo/404/422 con detalle/423/429/503), `X-Correlation-ID`,
   423 se reintenta, 401/403 detienen la corrida, usa `status_url` del submit (solo si es del host de la API).
4c. Revisado con fotos reales (moto en garaje, taza) sobre escenas de prueba, no con escenas reales de Higgsfield.
   Falta confirmar con escenas generadas: que respeten cámara/luz del prompt, y calibrar `harmonize`/sombras. Revisar el recorte (rembg) y que la escena vacía deje libre el `product_box`; si la IA dibuja un
   producto propio ahí, endurecer `build_scene_prompt` o ajustar `product_box`.
4b. Revisar visualmente los primeros diseños reales: que los fondos respeten el espacio libre del `layout` y que
   las cajas de texto de `config/designs/` no tapen el producto; ajustar `box`/`layout` si hace falta.
4d. App: probada en navegador con Higgsfield simulado; falta la primera corrida real desde la app.
4f. Pendiente de probar con la API real: que Grok Imagine 2.0 deje libre el `product_box` y respete cámara/luz, y que
   `seedance-2.5-i2v` mantenga el producto del primer cuadro (si deforma, subir `bitrate_mode` o volver a `final`).
   Candidato siguiente de video: Kling 4.0 (`kling-video/v4.0/reference-to-video`, hasta 10 fotos y 5 videos de
   referencia, 3–30 s); sus campos no están publicados en texto, por eso no está en el catálogo.
4g. Estudio de video, sin probar con la API real: que Seedance 2.5 diga el diálogo entre comillas en español con
   labios sincronizados, que respete `@Image1` como el presentador y `@Video1` como referencia, y si las referencias
   de video cambian el precio por segundo (hoy se cobra igual). Primera corrida: `video_guion` de 5 s a 480p.
5. Ideas siguientes: versión artifact en claude.ai usando el conector MCP de Higgsfield
   (`https://mcp.higgsfield.ai/mcp`, créditos del plan, sin API key); integración con Viralize para publicar.

## Reglas
- UX, mensajes y docs en **español**; identificadores de código en inglés; prompts al modelo en inglés.
- Nunca subir `.env`, `projects/*/output/` ni fotos de clientes (`projects/*/refs/*`); ya están en `.gitignore`.
- Nada de llaves en el frontend ni en artifacts.
- Comportamiento nuevo → agregar opción YAML con default, no hardcodear. Mantener `pytest` en verde.
- Realismo: una acción + un movimiento de cámara por toma, tomas de 4–6 s, describir física, no adjetivos.
