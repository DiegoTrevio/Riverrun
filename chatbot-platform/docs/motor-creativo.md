# Motor creativo: contrato entre Riverrun y `motor-creativo/`

El motor creativo (antes Vidios, ahora en `motor-creativo/`, Python) genera fotos de producto, diseños, anuncios por
plataforma, videos de anuncio y comerciales con la API de Higgsfield. Riverrun (`chatbot-platform/`) es el único que le
habla: el negocio nunca ve al motor. Este documento es el contrato entre los dos; si cambia, se cambia aquí primero.

## Decisiones

- **Higgsfield:** una sola llave de la plataforma, en el entorno del motor. Riverrun descuenta lo que cuesta cada
  trabajo del presupuesto de IA de la cuenta (`src/ai/budget.ts`): aparta el estimado antes y liquida lo real al final.
- **Complemento de pago:** el módulo "Contenido" se activa por cuenta, con su propio límite de gasto, igual que los
  extras de redes (`src/billing/social-extras.ts`).
- **Nada inventado:** precios, especificaciones y reseñas solo salen de lo que el negocio dio. El motor ya lo cumple
  (Brand DNA verifica citas, los textos de anuncio descartan precios que no son el del producto).
- **Cada pieza se adapta a lo que pide el negocio:** el producto lleva un `brief` (lo que el negocio quiere ver, en sus
  palabras) y cada trabajo puede traer el suyo. El motor lo vuelve dirección de arte (lugar, luz, ambiente, utilería,
  paleta y qué evitar) para fotos, escenas, primeros cuadros y tomas de video, y el control de calidad revisa que se
  cumpla. Si el pedido cambia, lo hecho con el pedido anterior cuenta como pendiente (se rehace y se cobra en el estimado).
  La foto de catálogo con fondo limpio no cambia con el pedido. La IA nunca escribe textos, precios ni logos en la imagen.
- **Publicidad es un apartado propio:** los trabajos `anuncios` y `video_anuncio` (y sus plantillas, marcadas
  `section: publicidad` en `config/designs/`) son de Publicidad, no de Contenido. Comparten marca, productos, complemento
  y tope de gasto (decisión de Diego, 2026-12-10); en Riverrun viven en `/api/advertising/...` y `disenos` rechaza esas
  plantillas.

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
`price` es texto tal cual lo muestra el negocio ("" = sin precio). `subject_type` vacío = el motor lo deduce. `brief`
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
| `imagenes` | sí | `{"solo": ["01-hero"]}` (opcional) | Fotos de producto |
| `disenos` | sí | `{"plantillas": ["post-feed"], "sin_generar": bool}` (sin plantillas de Publicidad) | Diseños editables |
| `anuncios` | sí | `{"plataformas": [...], "objetivo": "whatsapp|formulario|visita|sitio", "variantes": n, "sin_generar": bool}` | Imágenes por plataforma, `textos.csv`, ZIP (Publicidad) |
| `video_anuncio` | sí | `{"objetivo": "…", "duracion": 15}` | Video 9:16 (gratis: usa tomas existentes) (Publicidad) |
| `comercial` | sí | `{"calidad": "borrador|economico|final|realista|cine", "tomas": ["01"], "cine": {…}?}` (tomas opcional; `cine` solo con calidad cine) | Tomas + `final.mp4` |
| `ideas` | sí | `{"cantidad": 1-8, "tema": "…"?}` | Ideas para elegir (`outputs` json), gratis (Claude) |
| `variaciones` | sí | `{"cantidad": 1-4, "formato": "1:1|4:5|9:16|16:9", "nuevas": bool}` | Imágenes del pedido con el producto real |
| `clonar` | sí | `{"referencia": "ab12cd34.png", "cantidad": 1-4, "formato": "…", "nuevas": bool}` | Imágenes con el estilo de una referencia |
| `traducir` | sí | `{"idioma": "es|en|pt|fr", "plantillas": [...]?}` | Diseños en otro idioma, gratis (Claude) |
| `editar` | sí | `{"pieza": "post-feed" o id de imagen, "instruccion": "…"}` | La pieza editada (textos gratis; escena nueva se cobra) |
| `video_ideas` | sí | `{"cantidad": 3, "duracion": 15, "voz": "narrador|presentador|sin_voz", "idioma": "es|en|pt|fr", "presentador": "sofia"?, "referencia": "…mp4"?, "video": "v-…-1"?}` | Guiones para escoger (gratis; json con `copy.guiones`) |
| `video_guion` | sí | `{"guion": Guion, "formato": "vertical|cuadrado|horizontal|retrato", "duracion": 4–30, "cantidad": 1–4, "resolucion": "480p|720p|1080p"?, "idioma", "voz": "narrador|sin_voz", "foto": "nombre en refs"?}` | Videos desde el guion (con `foto`: esa foto real es el primer cuadro) |
| `video_presentador` | sí | lo de `video_guion` sin `voz`/`foto` + `"presentador": "sofia"` | Persona de IA que dice el guion con el producto |
| `video_clonar` | sí | lo de `video_guion` sin `foto` + `"referencia": "…mp4"`, `"presentador"?` | Mismo ritmo y tomas que el video subido, con este producto |
| `video_variaciones` | sí | `{"video": "v-1a2b3c4d-1", "guion": Guion, "formato"?, "duracion"?, "cantidad", "resolucion"?}` | Nuevas versiones de un video del estudio |
| `video_traducir` | sí | `{"video": "v-1a2b3c4d-1", "idioma": "en", "resolucion"?}` | El mismo video en otro idioma (pide `ANTHROPIC_API_KEY` en el motor) |
| `video_corregir` | sí | `{"video"│"referencia"│"comercial": …, "instruccion": "…", "resolucion"?}` | El mismo video con lo que se pidió cambiado (Seedance 2.5 video-edit) |
| `video_alargar` | sí | `{"video"│"referencia"│"comercial": …, "duracion": 4–30, "instruccion"?, "resolucion"?}` | La misma escena continúa (Seedance 2.5 video-extend); si Higgsfield devuelve solo lo nuevo, el motor lo une al original |
| `video_cambiar_producto` | sí | `{"video"│"referencia"│"comercial": …, "instruccion"?, "resolucion"?}` | Este producto en lugar del que sale en el video; cámara, luz y movimiento se conservan (Genjutsu object swap) |
| `video_mover` | sí | `{"video"│"referencia"│"comercial": …, "instruccion"?, "resolucion"?}` | El movimiento y la cámara de un video, con este producto (Genjutsu motion transfer) |
| `conceptos` | sí | `{"cantidad": 1–8, "formato": "1:1│4:5│9:16│16:9", "con_texto": bool, "idioma"}` | Ideas de anuncio dibujadas por Higgsfield Ads Studio (Publicidad). Sin texto por omisión; con `con_texto` solo el título y el botón del producto, nunca precios |

**Herramientas sobre un video ya hecho** (`vidios/video_tools.py`, modelos en `settings.yaml → video_tools`). El
video fuente es exactamente uno: `video` (un video del estudio de este producto), `referencia` (uno subido con
`…/videos-referencia`) o `comercial` (el comercial de este producto en esa calidad). Debe durar al menos 4 s (se cobra
hasta 30 s); Genjutsu pide además al menos 409,600 píxeles por cuadro. El resultado es un video nuevo del estudio
(`v-…-1`), que se puede volver a corregir o alargar; uno que salió de un video sin guion no admite variaciones ni
traducción (400). La instrucción pasa sin precios ni cantidades. Los precios de estas herramientas no están
publicados: el motor usa estimados altos (`price_verified: false`).

**Calidad `cine` y opción `cine`** (Cinema Studio 4.0): `comercial` acepta `calidad: "cine"` y `video_guion`,
`video_presentador`, `video_clonar` y `video_variaciones` aceptan `"cine": {…}` (un objeto vacío también vale). Los
controles son `camara`, `lente`, `camara_tipo`, `apertura`, `luz`, `ritmo`, `epoca`, `genero` y `paleta`; los valores
permitidos están en `settings.yaml → models.cinema-studio-4.controls` y uno que no esté ahí responde `blocked`. Solo
480p y 720p; no se combina con `foto`. `cine` con otra calidad de comercial: 400.

**Revisión de los videos del estudio**: cada video sale revisado gratis con ffmpeg (que se reproduzca, que no salga en
negro ni congelado, que tenga sonido si lleva voz) y, con `ANTHROPIC_API_KEY`, contra las fotos del producto. Si falla
se corrige una vez con video-edit; `worst_usd` ya aparta esa corrección. Si el tope del trabajo no alcanza, el video se
entrega con `copy.revision = {"ok": false, "problemas": [...], "corregido": false}` para que el negocio pida
`video_corregir`.

**Estudio de video** (`vidios/video_studio.py`, ajustes en `config/video_studio.yaml`). `Guion` =
`{"titulo", "angulo", "escenas": [{"visual": "lo que se ve (inglés)", "voz": "lo que se dice"}] (1–6), "cierre"}`. Cada
video sale con `format` = su id (`v-1a2b3c4d-1`) y `copy` = `{"video_id", "guion", "idioma"}`; ese id es el que piden
`video_variaciones`, `video_traducir` y `video_ideas` (`video`). Antes de gastar, el motor bloquea (`blocked`, 400) un
guion con más palabras de las que caben (2.6 por segundo), o con un precio, descuento o cifra que no esté en los datos
del producto (en español, inglés, portugués o francés; el precio vale solo escrito igual que el del producto, y una
cifra solo si aparece en título, descripción o especificaciones). Traducir un video sin voz se bloquea. Costo: Seedance 2.5 por segundo × duración × cantidad; el retrato de un presentador se cobra una
sola vez por cuenta (se reutiliza para que salga la misma persona). Presentadores: `sofia`, `mateo`, `valeria`,
`andres`, `lucia`, `emilio` (personas ficticias). Traducir rehace el video con el original como referencia de video:
las tomas quedan lo más parecidas posible, pero no idénticas.

`imagenes`, `disenos`, `anuncios` y `comercial` aceptan además `"brief": "…"` (hasta 1500 caracteres): reemplaza el
pedido del producto solo en ese trabajo. Calidad `realista`: cada toma arranca de un cuadro con el producto real
(recorte aprobado) en la escena del pedido y Seedance 2.5 le da movimiento; cuesta lo mismo por segundo que `final`
más una escena por toma, y necesita el recorte aprobado como `economico`.

### Estudio de imagen (`vidios/studio.py`)

Funciones de un estudio de anuncios con IA, hechas sobre las reglas del motor (producto real pegado, nada inventado):

- **`ideas`:** Claude propone conceptos para el producto: `{"titulo", "angulo", "pedido", "texto": {"title",
  "subtitle", "cta"}}` en `output/estudio/ideas-<trabajo>.json`. El `pedido` nunca pide letreros, precios ni logos, y
  un texto con una cifra que no está en los datos del producto se descarta. No necesita fotos. Sin `ANTHROPIC_API_KEY`
  en el motor, `/estimar` lo bloquea (`invalid`).
- **`variaciones`:** cada imagen es una escena vacía + el producto real (modo fiel, necesita el recorte aprobado), con
  una composición distinta (`studio.twists`) y el lugar del producto según el formato (`studio.formats`). El mismo
  pedido y formato reutilizan lo hecho sin cobrar; pedir más cantidad solo cobra las nuevas; `nuevas: true` hace otra
  tanda. Los ids de pieza son `var-<clave>-<n>`. Acepta `brief`.
- **`clonar`:** primero se sube la imagen con `POST /cuentas/{account_id}/productos/{product_id}/referencias`
  (multipart `file`, JPG/PNG/WEBP ≤ 15 MB, se guarda en `estilo/<sha8>.<ext>`, no en `refs/`) → `{"name": "ab12cd34.png"}`.
  Claude describe una vez su lugar, luz, ambiente, utilería, paleta y composición (nunca textos, logos, marcas, personas
  ni el producto de la referencia) y eso se vuelve el pedido de unas variaciones (`clon-<clave>-<n>`). `brief` aquí son
  notas que se suman al estilo.
- **`traducir`:** vuelve a armar los diseños (sin plantillas de Publicidad) en `output/traducciones/<idioma>/` sin
  llamar a Higgsfield. Precios no se mandan a traducir, y un texto traducido que cambia cualquier número se deja como
  estaba. Necesita diseños ya hechos.
- **`editar`:** Claude separa el pedido en textos (`title`, `subtitle`, `cta`, `tag`, `tagline`), color del título y
  cambio de escena. Textos y color se guardan solo para esa plantilla (`design_overrides.<plantilla>` del proyecto) y
  son gratis; un texto con cifras que no están en el producto se rechaza (queda en el registro). Un cambio de escena
  rehace solo la escena (el producto sigue siendo la foto real) y cuesta una imagen: el estimado siempre trae ese costo
  como máximo. Funciona con diseños y con cualquier imagen (`01-hero`, `var-…`, `clon-…`); una variación conserva su
  propio pedido al editarse.

### `GET /trabajos/{job_id}`
```json
{"job_id": "…", "account_id": "…", "product_id": "…", "kind": "anuncios",
 "status": "queued|running|done|error|canceled", "progress": 0.6, "log": ["…últimas 50 líneas…"],
 "estimate_usd": 0.16, "spent_usd": 0.12,
 "outputs": [{"id": "…", "kind": "image|video|zip|csv|json", "platform": "meta", "format": "meta-historia",
              "path": "output/anuncios/meta/meta-historia-1.jpg", "bytes": 123456, "sha256": "…",
              "width": 1440, "height": 2560, "duration": null, "copy": {"headline": "…"}}],
 "error": null}
```
`error`, si hay, es `{"code": "…", "message": "…"}`. `spent_usd` es lo que el motor cobró en su `ledger` (precio
estimado por pedido enviado); Riverrun liquida con ese número. `POST /trabajos/{job_id}/cancelar` detiene lo que no se
ha enviado a Higgsfield.

### `GET /archivos/{account_id}/{product_id}/{path}`
Devuelve un archivo de `refs/` u `output/` de ese producto (nunca `project.yaml`, `state.json` ni otra cuenta). Riverrun
lo pasa al panel con su propio control de acceso; el navegador nunca habla con el motor.

### En el panel
Contenido (`#/contenido`) y Publicidad (`#/publicidad`) aparecen en el menú de los administradores cuando el motor está
configurado (`creative_enabled` en `/api/meta`). Por producto: fotos y recorte, formulario de cada tipo de trabajo con
sus opciones (`public/js/creative-kinds.js`), cotizar y confirmar el máximo, trabajos con su avance y galería. En cada
video del estudio la galería muestra lo que encontró la revisión y botones para corregirlo, alargarlo, cambiar el
producto, copiar su movimiento, hacer variaciones o traducirlo. Prueba en navegador: `npm run test:creative:ux`.

### Ajustes de la primera implementación

- `GET /salud` también exige el token.
- Los trabajos `marca` no tienen producto: sus piezas tienen rutas relativas a la carpeta de la cuenta y se descargan con
  `GET /archivos/{account_id}/marca/{ruta}` (solo `marca/brand/*`, `marca_extraida/brand/*` y
  `marca_extraida/perfil.json`, que trae el perfil y los productos). Extraer la marca nunca sobrescribe la confirmada.
- `PUT …/marca`: sin la clave `logo` se conserva el actual; `"logo": ""` lo quita. Un logo SVG se convierte a PNG y se
  rechaza si trae scripts o enlaces externos.
- `comercial` acepta `borrador`, `economico`, `final` y `realista` (no `hd`).
- `anuncios` con `sin_generar` y fondos faltantes: `/estimar` responde `blocked: {"code": "invalid"}` y `POST /trabajos`, 400.
- `idempotency_key` es por cuenta; reutilizarla para otro tipo de trabajo da 400.

## Cola y reinicios

- `MOTOR_WORKERS` trabajos a la vez (por omisión 1); uno por producto como máximo. La cola vive en `/data/trabajos/`, así
  que sobrevive a un reinicio: un trabajo que estaba corriendo se retoma (el estado del motor no vuelve a cobrar lo que
  ya terminó) o termina en `error` con un mensaje claro.
- Los trabajos terminados se conservan 30 días (`MOTOR_JOB_RETENTION_DAYS`).

## Del lado de Riverrun

- Tablas por cuenta: perfil de marca, productos, trabajos y piezas (`creative_*`). Las piezas guardan copia del archivo
  del lado de Riverrun para servirlo, publicarlo con Zernio o dárselo al asistente (biblioteca `images`).
- Rutas `/api/creative/...` con el acceso por cuenta de siempre, Zod y límites de frecuencia.
- Cada trabajo: `POST /estimar` → el negocio confirma el costo → se aparta `worst_usd` del presupuesto → `POST /trabajos`
  → Riverrun consulta el estado mientras corre → al terminar copia las piezas y liquida con `spent_usd` (lo no usado
  vuelve al presupuesto). Si el motor falla, se libera lo apartado que no se gastó.

### Cómo lo implementa Riverrun (Ronda 1, backend)

- **Archivos de un trabajo `marca`:** no tienen producto; Riverrun los pide en `GET /archivos/{account_id}/marca/{path}`.
  Su json (`marca_extraida/perfil.json`, `{"profile": …, "products": […]}`) se aplica así: el perfil entra «por
  revisar» sin pisar lo que el negocio ya confirmó, y los productos se crean como `shopify` sin fotos, una vez por
  `handle`.
- **Marca hacia el motor:** `PUT …/marca` lleva solo lo confirmado y se manda siempre (el motor reemplaza su perfil con
  lo que recibe). Las fuentes del sitio (`web_fonts`) y las del negocio (`fonts`) van juntas en `fonts` (máximo 8), y
  `logo` va siempre: el nombre del logo confirmado o `""`. `DELETE /api/creative/brand/logo` quita el logo en los dos
  lados. El logo se sube en PNG, JPG o WEBP (Riverrun no acepta SVG porque sirve una copia desde el dominio del panel).
- **Topes:** Riverrun valida con los mismos topes que el motor (`vidios/service_models.py`, que rechaza campos
  desconocidos): listas de voz, público y oferta, horarios, redes (12), especificaciones (8, etiqueta de 40 y valor de 60
  caracteres) e ids de plantilla, imagen y toma (minúsculas, números y guiones). Así nada guardado falla al copiarse.
- **Llave de idempotencia hacia el motor:** el id del trabajo en Riverrun (`creative_jobs.id`). El negocio manda la suya
  (`idempotency_key` o el encabezado `Idempotency-Key`), única por cuenta; repetirla devuelve el mismo trabajo sin apartar
  otra vez. Si `POST /trabajos` se cae sin respuesta, el sondeo lo reenvía con la misma llave.
- **Dinero:** se aparta en `ai_spend` (kind `creative`, modelo `motor-creativo`) el peor caso; `budget_usd` = lo apartado.
  Topes, en orden: complemento encendido (`accounts.creative_enabled`, si no 402 `creative_disabled`), tope del mes del
  complemento (`creative_monthly_usd`, 402 `creative_limit`), presupuesto de IA del negocio (mes, día, por modelo) y tope
  de IA de la plataforma (409 como el resto de la IA). Se cobra `min(spent_usd, apartado)`; lo demás vuelve. Si el motor
  rechaza el trabajo de entrada, la reserva se descarta. Si el estimado nuevo pasa de `confirm_usd`, 409
  `estimate_changed`.
- **Sondeo:** tarea `creative_poll` en la tabla `jobs` (sobrevive a reinicios; la revisión periódica reprograma un trabajo
  abierto sin sondeo). Sin respuesta del motor por mucho tiempo (25 intentos con espera creciente) o si el motor perdió el
  trabajo, termina en error y la reserva queda `uncertain` para revisión: no se cobra ni se libera a ciegas.
- **Piezas:** se copian a `uploads/<cuenta>/creative/jobs/<trabajo>/`, verificando tamaño y SHA-256 (si no coincide, se
  reintenta 3 veces y el trabajo termina en `download_failed`, cobrando lo gastado). Solo JPG/PNG/WEBP, MP4/MOV/WEBM, ZIP,
  CSV y JSON; cuentan para el almacenamiento del plan.
- **Publicidad** (`/api/advertising/estimate`, `/jobs`, `/jobs/:id`, `/jobs/:id/cancel`, `/assets`, `/assets/:id/file`):
  mismas reglas que Contenido, pero solo `anuncios` y `video_anuncio`. Contenido (`/api/creative/...`) responde 400
  `use_advertising` a esos tipos y Publicidad 400 `use_creative` a los demás; cada apartado lista solo sus trabajos y
  piezas, y un trabajo o pieza del otro apartado responde 404. Marca y productos se editan en `/api/creative/...`.
- **Pedido del negocio:** `creative_products.brief` (migración 131) se manda en `PUT …/productos/{id}`.
- **Estudio de imagen** (migración 132): `ideas`, `variaciones`, `clonar`, `traducir` y `editar` son trabajos de
  Contenido con el mismo flujo de dinero. Al terminar un trabajo `ideas`, su json se guarda en `creative_ideas` (estado
  `new`); `GET /api/creative/ideas?product_id=&status=` las lista y `PATCH /api/creative/ideas/:id {"status":
  "saved|discarded|new"}` las guarda o descarta (administradores). `variaciones` acepta `idea_id`: Riverrun pone el
  pedido de esa idea como `brief` (uno escrito a mano gana) y no la manda al motor; una idea descartada responde 400
  `idea_discarded`. `POST /api/creative/products/:id/style-references` (multipart, JPG/PNG/WEBP ≤ 15 MB) pasa la imagen
  de referencia al motor y devuelve su `name` para `clonar`; Riverrun no la guarda.
- **Estudio de video:** los seis `video_*` son de Contenido (migración 133 amplía `creative_jobs.kind`; la 132 del
  estudio de imagen deja la misma lista). `POST /api/creative/products/:id/reference-videos` (administradores, MP4/MOV/
  WebM ≤ 50 MB revisado por su firma) copia el producto al motor y le pasa el video; responde lo que responde el motor.
- **Rutas** (`src/routes/creative.ts`): leer, cualquier persona de la cuenta; editar, administradores; gastar
  (`/estimate`, `/jobs`, `/brand/import`), administradores, nunca el Copiloto, con tope por hora. El complemento lo
  enciende el superadmin en `PUT /api/creative/addon`. Sin `MOTOR_TOKEN`, 503 `motor_not_configured`.
