# Motor creativo: contrato entre Riverrun y `motor-creativo/`

El motor creativo (antes Vidios, ahora en `motor-creativo/`, Python) genera fotos de producto, diseños, anuncios por
plataforma, videos de anuncio y comerciales con la API de Higgsfield. Riverrun (`chatbot-platform/`) es el único que le
habla: el negocio nunca ve al motor. Este documento es el contrato entre los dos; si cambia, se cambia aquí primero.

## Decisiones

- **Higgsfield:** una sola llave de la plataforma, en el entorno del motor. Riverrun descuenta lo que cuesta cada
  trabajo del presupuesto de IA de la cuenta (`src/ai/budget.ts`): aparta el estimado antes y liquida lo real al final.
- **Complemento de pago:** el módulo "Contenido" se activa por cuenta, con su propio límite de gasto, igual que los
  extras de redes (`src/billing/social-extras.ts`).
- **Nada inventado:** las ofertas también (meses sin intereses, sin enganche, a mitad de precio): se revisan en anuncios,
  guiones y en las letras de diseños y carruseles (`vidios/offers.py`), y lo que el negocio no dijo se cambia por un texto
  neutro. Los precios, especificaciones y reseñas solo salen de lo que el negocio dio. El motor ya lo cumple
  (Brand DNA verifica citas, los textos de anuncio descartan precios que no son el del producto).
- **Cada pieza se adapta a lo que pide el negocio:** el producto lleva un `brief` (lo que el negocio quiere ver, en sus
  palabras) y cada trabajo puede traer el suyo. El motor lo vuelve dirección de arte (lugar, luz, ambiente, utilería,
  paleta y qué evitar) para fotos, escenas, primeros cuadros y tomas de video, y el control de calidad revisa que se
  cumpla. Si el pedido cambia, lo hecho con el pedido anterior cuenta como pendiente (se rehace y se cobra en el estimado).
- **Lineamientos de la marca:** `guidelines` del perfil (máx. 1000 letras, *Ajustes → Identidad*) dice lo que siempre y lo que
  nunca debe aparecer, y llega a todas las fotos, videos y textos; si el pedido de una pieza dice otra cosa, gana el pedido.
  Las palabras que el negocio no usa se revisan en los textos del motor (`vidios/voice.py`). Cambiar los lineamientos deja
  pendientes las piezas hechas con los anteriores.
  La foto de catálogo con fondo limpio no cambia con el pedido. La IA nunca escribe textos, precios ni logos en la imagen.
- **Pedir un diseño** (`#/contenido/disenar`, `vidios/design_texts.py`): la persona elige una base con su muestra, escribe
  los textos, ve gratis cómo queda y crea. Higgsfield solo hace el fondo vacío; el producto es su foto recortada y las letras
  las pone el motor con tipografías reales.
  - Bases (`public/js/creative-designs-catalog.js`): producto, oferta, novedad, carrusel, financiamiento, ficha técnica, aviso y
    vacante. Las muestras (`public/img/disenos/`) salen de `motor-creativo/scripts/muestras_disenos.py`: córrelo si cambias una plantilla.
  - `textos` (`DesignTexts`) sale palabra por palabra y lo escribe una persona: del Copiloto o del Equipo se rechaza, y sin ellos no se hace un aviso ni una vacante. El precio es
    siempre el del producto; `con_precio: false` lo quita. Lo que queda vacío no lo llena nadie.
  - Antes de cobrar se revisa que no falte nada de lo que la plantilla necesita (`needs` en su YAML), que cada texto quepa a un
    tamaño legible y que la letra pueda escribirlo (sin emojis). Si algo falla, el estimado viene `blocked` y el trabajo se rechaza.
  - Vista previa: `POST /cuentas/{a}/productos/{p}/disenos/vista` con `{plantilla, textos, con_precio}` →
    `{images: [JPEG en base64], problem, sample_background}`. No gasta ni guarda nada; en Riverrun es
    `POST /api/creative/products/:id/design-preview` (120 por hora y cuenta).
  - Avisos y vacantes no llevan producto (`background.product: false`): no piden fotos ni recorte, y se guardan en un «producto» de
    tipo `negocio` que el panel crea solo y muestra como «Avisos y vacantes». Su `revision.producto` es `ninguno`.
  - Con el mismo fondo, cambiar los textos no cuesta («Cambiar los textos» en un trabajo terminado).
- **Recorte:** al terminar el trabajo `recorte`, Riverrun lee su estado y el producto queda «por revisar»; el panel también lo
  pregunta al abrir el producto.
- **Estilo visual elegible y consistente:** `imagenes`, `disenos`, `variaciones`, `clonar`, `comercial`, `video_guion`,
  `video_presentador`, `video_clonar`, `video_variaciones`, `anuncios` y `conceptos` aceptan
  `"estilo_visual": "realista│animacion_3d│caricatura│ilustracion│plastilina│anime"` (motor: `vidios/looks.py`, textos en
  `settings.yaml → looks`). Sin él, el motor lo toma del pedido («video animado tipo caricatura», «que no sea realista»)
  o usa realista (el brief del producto no decide el estilo: describe el producto). El mismo estilo va en todas las tomas, primeros cuadros, escenas, fotos, dirección de arte y revisión de
  calidad del trabajo, y el producto se sigue reconociendo (silueta, colores, etiqueta) aunque esté dibujado. Con un estilo
  dibujado nunca se pega la foto real (el primer cuadro lo dibuja la IA con tus fotos de referencia), así que las calidades
  `realista`, `realista_hd` y `realista_kling` y la vista previa de cuadros solo aceptan el estilo realista (error claro
  antes de cobrar). Las fotos y escenas en un estilo dibujado también se dibujan completas (no se pega la foto real
  sobre una escena dibujada). Cambiar de estilo cuenta como pedido nuevo: lo hecho en otro estilo se rehace. `editar`
  conserva el estilo con que se hizo la pieza; `traducir` solo cambia textos.
- **Publicidad es un apartado propio:** los trabajos `anuncios` y `video_anuncio` (y sus plantillas, marcadas
  `section: publicidad` en `config/designs/`) son de Publicidad, no de Contenido. Comparten marca, productos, complemento
  y tope de gasto (decisión de Diego, 2026-12-10); en Riverrun viven en `/api/advertising/...` y `disenos` rechaza esas
  plantillas.

## Que no salgan imágenes falsas

- **Regla para la IA** (`truth_rule` en `config/settings.yaml`): el producto es el de las fotos, sin accesorios, sellos,
  regalos ni acabados que no tenga. Va en todos los pedidos de imagen y video.
- **Revisión**: con `ANTHROPIC_API_KEY`, el motor compara cada imagen generada con las fotos. Si aparece algo que no está en
  las fotos ni en los datos, la pieza se reprueba aunque lo demás salga perfecto.
- **Contrato**: las imágenes y los videos donde sale el producto traen `copy.revision = {ok, problemas, revisada, producto}`. `producto` es `real` (los pixeles
  de la foto) o `redibujado` (la IA lo dibujó) o `ninguno` (un aviso o una vacante, sin producto). Los
  videos del estudio traen además `corregido`; un video corregido se vuelve a comparar. El comercial y el video de anuncio
  valen lo que su peor toma o foto, y el video de anuncio con fotos solo usa las que se pueden usar.
- **Freno** (`src/creative/fidelity.ts`): una pieza con `ok: false`, o `redibujado` sin revisar, no entra a una
  publicación, a un anuncio de WhatsApp ni a Meta Ads (409 `piece_not_confirmed`) hasta que un administrador la compara con
  su foto en el panel: `POST /api/creative|advertising/assets/:id/confirm` guarda `meta.fidelidad`. El Copiloto y el Equipo
  no pueden confirmarla; el agente que la pidió recibe otra `pieza_terminada` cuando ya no falta ninguna. Sin la llave de
  Anthropic nadie compara lo que la IA redibuja (imágenes y videos), así que todo espera a una persona.
- **Casas y terrenos** (`subject_type: inmueble`): la IA nunca los dibuja. Solo aceptan `recorte`, `disenos`, `anuncios`,
  `video_anuncio`, `traducir`, `editar` (textos de un diseño) y `personaje` sin el producto, siempre con las fotos tal cual.
  Lo demás se bloquea antes de gastar.

## Red y seguridad

- El motor corre como servicio `motor` de Docker, solo en la red interna; no publica puertos.
- Dirección: `MOTOR_URL` (por omisión `http://motor:8790`). Toda petición lleva `Authorization: Bearer <MOTOR_TOKEN>`;
  sin el token correcto responde 401. El token lo genera `./riverrun install`.
- Llaves solo en el entorno del motor: `HF_API_KEY_ID`, `HF_API_KEY_SECRET`, `ANTHROPIC_API_KEY`. Riverrun no las ve.
- `account_id` y `product_id` son UUID y se validan; el motor arma las rutas con ellos y nunca acepta rutas del cliente.
- Espacio de trabajo por producto: `/data/cuentas/<account_id>/productos/<product_id>/` (un proyecto del motor:
  `project.yaml`, `refs/`, `output/`). Marca de la cuenta: `/data/cuentas/<account_id>/marca/`.

## Formato

JSON en UTF-8. Errores: código HTTP + `{"error": {"code": "...", "message": "texto en español para el negocio"}}`.

| code | HTTP | Cuándo |
| --- | --- | --- |
| `auth` | 401 | Falta o no coincide el token |
| `invalid` | 400 | Entrada inválida (el mensaje dice qué campo) |
| `not_found` | 404 | No existe el producto, trabajo o archivo |
| `busy` | 409 | Ya hay un trabajo corriendo para ese producto |
| `blocked_cutout` | 409 | El recorte del producto no está aprobado (modo fiel) |
| `budget_exceeded` | 402 | El trabajo costaría más que `budget_usd` |
| `higgsfield_auth` | 502 | Higgsfield rechazó la llave de la plataforma |
| `higgsfield_balance` | 502 | Sin saldo en Higgsfield |
| `motor_error` | 500 | Cualquier otra falla (el detalle queda en el registro del motor, no en la respuesta) |

## Endpoints

### `GET /salud`
`{"ok": true, "version": "...", "higgsfield": bool, "claude": bool, "ffmpeg": bool, "rembg": bool, "workers": n,
"queued": n, "running": n}` — `higgsfield`/`claude` dicen si la llave existe, nunca su valor.

### `PUT /cuentas/{account_id}/marca`
Cuerpo: el perfil de marca (contrato `brand.yaml` del motor: `name`, `logo` vacío o nombre de archivo subido, `colors`
{primary, on_primary, accent, on_accent, text, muted}, `fonts`, `voice`, `audience`, `offer`, `contact` {whatsapp,
phone, email, address, hours, website, socials}). Riverrun manda **solo los campos confirmados**. Respuesta
`{"ok": true}`. `POST /cuentas/{account_id}/marca/logo` (multipart `file`, PNG/JPG/WEBP/SVG ≤ 5 MB).

### `PUT /cuentas/{account_id}/productos/{product_id}`
Crea o actualiza el producto. Cuerpo:
```json
{"title": "Tenis Modelo 2", "description": "Piel genuina", "price": "$899 MXN", "price_before": "$1,199 MXN",
 "subject_type": "calzado", "copy": {"title": "", "subtitle": "", "cta": ""}, "specs": [], "variants": 1,
 "brief": "En una terraza al atardecer, para Día de las Madres, ambiente cálido"}
```
`price` es texto tal cual lo muestra el negocio ("" = sin precio). `subject_type` vacío = el motor lo deduce (en una cuenta
inmobiliaria, Riverrun manda `inmueble`). `brief`
(hasta 1500 caracteres, "" = sin pedido) es lo que el negocio quiere ver en las fotos y videos.
Respuesta: `{"ok": true, "refs": n}`.

### `POST /cuentas/{account_id}/productos/{product_id}/fotos`
Multipart `file` (JPG/PNG/WEBP/HEIC ≤ 15 MB). Respuesta `{"name": "01-ab12cd34.jpg", "refs": n}`.
`DELETE /cuentas/{account_id}/productos/{product_id}/fotos/{name}`. `DELETE /cuentas/{account_id}/productos/{product_id}`
borra todo el espacio del producto.

### `POST /cuentas/{account_id}/productos/{product_id}/videos-referencia`
Multipart `file` (MP4/MOV/WebM ≤ 50 MB y ≤ 30 s; el motor lo revisa por sus bytes y con ffprobe). Respuesta
`{"name": "0a1b2c3d4e5f6a7b.mp4", "seconds": 12.5}`: el nombre (16 hex del SHA-256 + extensión) es lo que piden `video_clonar` y
`video_ideas` en `referencia`. Vive solo en el motor (`videos_ref/`, los 10 más recientes por producto); si se pierde, se sube otra vez.

### `GET /cuentas/{account_id}/productos/{product_id}/recorte`
`{"status": "pending|review|approved|rejected|error", "hero_ref": "refs/…", "file": "output/cutouts/…png" | null,
"error": "…" | null}`. `POST …/recorte/aprobar` `{"aprobar": true|false, "foto": "refs/…"?}` (cambiar la foto vuelve a
recortar y deja el estado en `review`).

### `POST /estimar`
```json
{"account_id": "…", "product_id": "…", "kind": "anuncios", "options": {"plataformas": ["meta", "tiktok"], "objetivo": "whatsapp", "variantes": 2}}
```
Respuesta: `{"usd": 0.16, "worst_usd": 0.32, "free": false, "items": [{"what": "fondo meta-historia", "usd": 0.04}],
"blocked": null | {"code": "blocked_cutout", "message": "…"}}`. `worst_usd` incluye reintentos del control de calidad:
es lo que Riverrun aparta.

### `POST /trabajos`
```json
{"account_id": "…", "product_id": "…", "kind": "anuncios", "options": {}, "budget_usd": 0.32, "idempotency_key": "…"}
```
Responde `202 {"job_id": "…"}`. Con la misma `idempotency_key` devuelve el mismo trabajo. El motor nunca gasta más de
`budget_usd`; si el estimado lo pasa, responde 402 sin empezar.

| kind | product_id | options | Qué produce |
| --- | --- | --- | --- |
| `marca` | null | `{"url": "https://…"}` | Perfil de marca + productos de la tienda (`outputs` json) |
| `recorte` | sí | `{"forzar": bool}` | Recorte del producto para revisar (gratis) |
| `imagenes` | sí | `{"solo": ["01-hero"], "modelo_foto"?, "modelo_escena"?}` (todo opcional; escenas también con `z-image-turbo` o `recraft-4-1`, que usa los colores de la marca) | Fotos de producto (con otro modelo, las que se hicieron con otro se rehacen) |
| `disenos` | sí | `{"plantillas": ["post-feed"], "sin_generar": bool, "textos": {…}, "con_precio": bool}` (sin plantillas de Publicidad; `textos` y `con_precio`, en «Pedir un diseño») | Diseños editables |
| `anuncios` | sí | `{"plataformas": [...], "objetivo": "whatsapp|formulario|visita|sitio", "variantes": n, "sin_generar": bool, "promocion": "…"?, "textos_nuevos": bool?}` | Imágenes por plataforma, `textos.csv`, ZIP (Publicidad). Cada variante trae su título y su texto con un enfoque de venta (`copy.angulo`: beneficio, problema, uso, emocion o confianza). `promocion` (máx. 60) sale entera y tal cual en las imágenes de Meta y TikTok y en sus textos; en Google solo donde cabe completa. Los textos no llevan cifras, ofertas ni garantías que el negocio no haya escrito. `textos_nuevos` escribe ideas distintas a las ya usadas |
| `video_anuncio` | sí | `{"objetivo": "…", "duracion": 15, "gancho": "…"?}` | Video 9:16, gratis: usa las tomas del comercial o, si no hay, las fotos del producto (sin sonido). `gancho` (máx. 60) es la frase de los primeros segundos, tal cual (Publicidad) |
| `comercial` | sí | `{"calidad": "borrador|economico|final|realista|realista_hd|realista_kling|cine", "tomas": ["01"], "cine": {…}?, "vista_previa": bool?}` (tomas opcional; `cine` solo con calidad cine; `vista_previa` solo con economico y realista*) | Tomas + `final.mp4`; con `vista_previa`, solo las imágenes `inicio-<toma>` y `fin-<toma>` (el comercial después las reutiliza y no las vuelve a cobrar) |
| `ideas` | sí | `{"cantidad": 1-8, "tema": "…"?}` | Ideas para elegir (`outputs` json), gratis (Claude). En el panel salen en **Ideas**: guardar, descartar o «Crear esta foto» |
| `variaciones` | sí | `{"cantidad": 1-4, "formato": "1:1|4:5|9:16|16:9", "nuevas": bool, "modelo_escena"?}` | Imágenes del pedido con el producto real |
| `clonar` | sí | `{"referencia": "ab12cd34.png", "cantidad": 1-4, "formato": "…", "nuevas": bool, "modelo_escena"?}` | Imágenes con el estilo de una referencia |
| `traducir` | sí | `{"idioma": "es|en|pt|fr", "plantillas": [...]?}` | Diseños en otro idioma, gratis (Claude) |
| `editar` | sí | `{"pieza": "post-feed" o id de imagen, "instruccion": "…"}` | La pieza editada (textos gratis; escena nueva se cobra) |
| `video_ideas` | sí | `{"cantidad": 3, "duracion": 15, "voz": "narrador|presentador|sin_voz", "idioma": "es|en|pt|fr", "presentador": "sofia"?, "referencia": "…mp4"?, "video": "v-…-1"?}` | Guiones para escoger (gratis; json con `copy.guiones`). En el panel, «Hacer este video» llena el formulario con el guion |
| `video_guion` | sí | `{"guion": Guion, "formato": "vertical|cuadrado|horizontal|retrato", "duracion": 4–30, "cantidad": 1–4, "resolucion": "480p|720p|1080p"?, "idioma", "voz": "narrador|sin_voz", "foto": "nombre en refs"?}` | Videos desde el guion (con `foto`: esa foto real es el primer cuadro) |
| `video_presentador` | sí | lo de `video_guion` sin `voz`/`foto` + `"presentador": "sofia"` (o el id `pj-…` de un `personaje` de la cuenta) | Persona de IA que dice el guion con el producto |
| `video_clonar` | sí | lo de `video_guion` sin `foto` + `"referencia": "…mp4"`, `"presentador"?` | Mismo ritmo y tomas que el video subido, con este producto |

`modelo_video` (opcional en `video_guion`, `video_presentador`, `video_clonar` y `video_variaciones`; no junto con `cine`):
el modelo de Higgsfield para ese video. Con el producto como referencia: `seedance-2.5-ref` (el de siempre),
`kling-o3-ref` (con sonido) o `minimax-h3-ref` (2K, $0.065/s, sin voz ni sonido, 5–15 s). Desde una `foto`:
`seedance-2.5-i2v` (el de siempre), `pixverse-6-i2v` (con sonido, 720p/1080p), `minimax-h3-i2v`, `wan-3-i2v`,
`kling-2.5-turbo-i2v` (5 o 10 s) o `hailuo-2.3-i2v` (6 o 10 s). El motor bloquea antes de gastar lo que el modelo no
puede hacer (voz en un modelo sin sonido, duración fuera de su rango, video de referencia o presentador sin soporte).
| `video_variaciones` | sí | `{"video": "v-1a2b3c4d-1", "guion": Guion, "formato"?, "duracion"?, "cantidad", "resolucion"?, "modelo_video"?}` | Nuevas versiones de un video del estudio |
| `video_traducir` | sí | `{"video": "v-1a2b3c4d-1", "idioma": "en", "resolucion"?}` | El mismo video en otro idioma (pide `ANTHROPIC_API_KEY` en el motor) |
| `video_corregir` | sí | `{"video"│"referencia"│"comercial": …, "instruccion": "…", "resolucion"?}` | El mismo video con lo que se pidió cambiado (Seedance 2.5 video-edit) |
| `video_alargar` | sí | `{"video"│"referencia"│"comercial": …, "duracion": 4–30, "instruccion"?, "resolucion"?}` | La misma escena continúa (Seedance 2.5 video-extend); si Higgsfield devuelve solo lo nuevo, el motor lo une al original |
| `video_cambiar_producto` | sí | `{"video"│"referencia"│"comercial": …, "instruccion"?, "resolucion"?}` | Este producto en lugar del que sale en el video; cámara, luz y movimiento se conservan (Genjutsu object swap) |
| `video_mover` | sí | `{"video"│"referencia"│"comercial": …, "instruccion"?, "resolucion"?, "economico": bool, "presentador"?}` | El movimiento y la cámara de un video, con este producto (Genjutsu motion transfer). Con `presentador` (del catálogo o `pj-…`) esa persona hace el movimiento, por ejemplo un baile de moda. `economico`: Genjutsu Light, más o menos la mitad del precio y solo los primeros 15 s |
| `video_estilo` | sí | `{"video"│"referencia"│"comercial": …, "estilo": "anime│caricatura│animacion_3d│juguete│comic│stop_motion│tejido│low_poly│pixel_art│neon│videojuego_retro│gouache", "instruccion"?, "resolucion"?}` | El mismo video (movimiento, cámara y ritmo) en otro estilo visual (Genjutsu Restyle). El motor busca el estilo en el catálogo de Higgsfield; si ya no existe, avisa sin gastar. Desde $0.32/s a 480p |
| `conceptos` | sí | `{"cantidad": 1–8, "formato": "1:1│4:5│9:16│16:9", "con_texto": bool, "idioma"}` | Ideas de anuncio dibujadas por Higgsfield Ads Studio (Publicidad). Sin texto por omisión; con `con_texto` solo el título y el botón del producto, nunca precios |
| `fotos_estudio` | sí | `{"cantidad": 1–4, "formato": "auto│1:1│3:4│4:3│2:3│3:2│9:16│16:9│21:9", "estilo": "estudio│lifestyle│con_modelo│editorial"?, "resolucion": "1k│2k│4k"?, "brief"?}` | Fotos de campaña con tu producto (Higgsfield Product shots: Marketing Studio Image con preset), sin letras |
| `marketplace` | sí | lo de `fotos_estudio` con `"estilo": "fondo_blanco│podio│detalle│en_uso"?` | Imágenes para fichas de tiendas en línea (Marketplace design), sin letras |
| `anuncios_graficos` | sí | lo de `fotos_estudio` con `"estilo": "moderno│llamativo│elegante│producto_heroe"?` y `"con_texto": bool` (por omisión `true`) | Anuncios con diseño, letras y colores (Graphic ads, Publicidad). Con texto, solo el título, subtítulo y botón del producto escritos tal cual; nunca precios. Sin título ni botón y con texto → bloqueado |
| `personaje` | sí | `{"nombre": "…", "descripcion": "…", "tipo": "persona│gato│perro│ave│capibara", "voz": "femenina│masculina│juvenil│madura│caricatura", "con_producto": bool}` | Hoja de un personaje de marca ficticio (Higgsfield AI Influencer, `copy.personaje` = id `pj-…`). Queda como presentador propio de la cuenta para `video_presentador` |
