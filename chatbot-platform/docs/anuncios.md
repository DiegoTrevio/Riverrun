# Anuncios de todas las redes

La pantalla **Anuncios** (`#/anuncios`, solo administradores) junta en un lugar los administradores de anuncios de cada red: cuánto se gasta hoy, en 7 y en 30 días, qué campañas están activas, cuáles tienen un problema y qué hay que revisar. Las campañas de todas las redes **solo se ven**; desde aquí se crean los de Facebook e Instagram que abren WhatsApp, Messenger o Instagram, o llevan a una página web (abajo).

## Cómo funciona

Todo pasa por la API de anuncios de [Zernio](https://docs.zernio.com) con la misma llave de la plataforma y el mismo perfil de Zernio del negocio (ver [zernio.md](zernio.md)). No hay apps propias en Meta, Google ni TikTok.

Sin llave de Zernio, la pantalla solo aparece en el menú de la cuenta maestra y le dice dónde pegarla (Ajustes → Sistema → Redes sociales, *Guardar y probar*); los demás administradores la ven en cuanto la llave está guardada.

| Red | Se conecta con |
|---|---|
| Meta (Facebook e Instagram) | La autorización de Facebook ya conectada en *Redes sociales*, si existe; si no, una nueva |
| Google Ads, Microsoft Ads, Reddit, Snapchat | Su propia autorización |
| TikTok, LinkedIn, Pinterest | Reutiliza la cuenta de la red si ya está conectada |
| X | Primero hay que conectar la cuenta de X en *Redes sociales* |

1. *Conectar* pide a Zernio el enlace de autorización (`GET /v1/connect/{red}/ads`) con un retorno de un solo uso (`/zernio/ads-return/:estado`, 30 minutos).
2. Al volver solo se guarda una cuenta del **perfil del negocio** y de la **red elegida**; una cuenta que ya es de otro negocio no se toma.
3. Cada hora (y al conectar o con *Actualizar*) se traen cuentas, campañas (todas las páginas), gasto por día de los últimos 30 días y problemas (`/v1/ads/accounts`, `/campaigns`, `/timeline`, `/alerts`). Si Zernio contesta algo incompleto o con otra forma, no se borra nada de lo guardado.
4. Lo guardado vive en `ad_connections`, `ad_accounts`, `ad_campaigns` y `ad_daily` (migración `142_ads.sql`) y se borra con el negocio.

## Lo que ve el negocio

- **Gasto por moneda, sin convertir**: si una cuenta gasta en MXN y otra en USD se muestran las dos cifras.
- **Problemas en español** (anuncio rechazado, sin entrega, pago, presupuesto limitado, gasto sin resultados, conexión perdida) con su enlace para resolverlo solo si lleva al sitio de la red.
- Campañas con filtros por red y estado (por omisión, las activas); se muestran las 500 con más gasto.
- Nunca ve ids ni enlaces de Zernio.

## Crear anuncios (WhatsApp, Messenger, Instagram o página web)

Anuncios pagados de Facebook e Instagram con la conexión de anuncios de Meta del negocio. La persona elige **qué pasa al tocarlo**:

| Destino | Qué hace | Cómo se crea (API de Zernio) |
|---|---|---|
| WhatsApp | Abre WhatsApp y el agente contesta (*Click-to-WhatsApp*) | `POST /v1/ads/messaging`, `preset: click_to_whatsapp` |
| Messenger o Instagram | Abre ese chat; contesta el agente conectado ahí | `POST /v1/ads/messaging`, `destination: messenger` o `instagram_direct` |
| Página web | Abre una página `https://` con un botón (Comprar, Reservar, Postularme…) | `POST /v1/ads/create`, `goal: traffic` |

1. **Armar** (borrador): cuenta publicitaria de Meta conectada, una foto o un video del motor creativo o subido a mano (el video hasta 100 MB), título, texto, presupuesto diario y país. En pantalla la cuenta publicitaria se pregunta solo si hay varias; edades, mensaje de bienvenida y nombre vienen puestos y se cambian aparte. *Guardar y revisar* guarda y manda a revisar en un paso. Además:
   - **Último día** (opcional): el anuncio se apaga solo al terminar ese día, en la hora de la cuenta publicitaria (`endDate`). Vacío: sigue gastando cada día hasta que alguien lo pausa. Al pasar ese día, Riverrun lo deja en pausa como «Terminado» y ya no cuenta como activo.
   - **Empleo, vivienda o servicios financieros** (créditos incluidos, `FINANCIAL_PRODUCTS_SERVICES`): Meta obliga a declararlo (`specialAdCategories`) y no deja elegir edades, así que quedan de 18 a 65 años.
2. **Revisar**: el anuncio se manda con `validateOnly: true`. Meta dice si lo aceptaría **sin crear nada ni gastar**; lo que rechaza queda en español (número de WhatsApp sin ligar a la página, falta de método de pago, presupuesto bajo el mínimo…). Un **video** se sube antes, una sola vez, a la cuenta publicitaria (`POST /v1/ads/videos`), porque Meta no revisa uno que todavía no tiene; se espera hasta 40 segundos a que lo procese y, si tarda más, se pide revisar otra vez en un minuto (no se vuelve a subir). Si ningún agente contesta en el chat que abre el anuncio, se avisa. Cualquier cambio al borrador lo regresa a *Borrador*.
3. **Publicar**: solo administradores, con el código de dos pasos reciente, sobre la versión exacta que Meta revisó, escribiendo otra vez el presupuesto diario y bajo el tope de la instalación. Antes se lee el anuncio completo en la lista; si alguien lo cambió y lo revisó otra vez mientras tanto, no se publica hasta leerlo de nuevo. Se manda con una llave de idempotencia por versión (`riverrun-ctwa-<id>-v<versión>`), así repetir la misma petición no crea un segundo anuncio. Lo que Meta rechaza con claridad queda en *No se publicó*, con el motivo, para corregirlo.
   **Sin confirmar**: si se corta la conexión, falla el servidor de Zernio (5xx) o el anuncio se queda *Lanzando* más de 5 minutos, no se sabe si Meta lo creó. No se puede editar, revisar ni borrar, porque publicar otro a ciegas sería pagar dos. Tiene tres salidas: *Volver a intentar* (misma llave y mismo contenido, así que si ya salió solo se recupera; **hasta 14 minutos después**, porque pasados 15 Zernio vuelve a correr una petición cortada y podría crear otro anuncio, y no después de un 5xx, que puede soltar la llave), *Sí se publicó* o *No se publicó*, estas dos después de buscarlo en el Administrador de anuncios de Meta. Al decir que no se publicó se vuelve a revisar y sale con una llave nueva.
4. **Pausar y reanudar** la campaña (`PUT /v1/ads/campaigns/{id}/status`). Reanudar vuelve a gastar: pide el código y la publicación encendida. Si Meta creó el anuncio pero no lo encendió queda *Pausado* con el motivo; al reanudarlo se encienden también el conjunto y el anuncio, no solo la campaña.

Los anuncios a una página web se miden por sus clics en la lista de campañas: el revisor de campañas no los juzga, porque no traen chats.

Todavía no se crean desde aquí: formularios de Facebook, catálogo, conversiones con píxel y anuncios en otras redes. Con Meta Ads MCP o en el Administrador de anuncios de Meta sí se puede, y sus cifras aparecen igual en *Anuncios*.

**Publicar está apagado por omisión.** El superadministrador lo enciende para toda la instalación en *Sistema › Publicar anuncios* (con su código), junto con el tope diario por anuncio, y vale al instante. Si el `.env` trae `ADS_LAUNCH_ENABLED` (`true` o `false`), manda él y el panel solo lo muestra; si trae `ADS_MAX_DAILY_BUDGET` (por omisión 1000, en la moneda de la cuenta publicitaria), ese es el máximo que el panel puede poner. Encenderlo no gasta nada por sí solo: cada anuncio se revisa en Meta y se lanza a mano. Meta cobra el gasto a la tarjeta de la cuenta publicitaria del negocio, no a Riverrun ni a Zernio.

Al elegir una pieza hecha en Publicidad, el título y el texto con que se hizo llenan el anuncio; lo que la persona ya escribió no se toca.

El Copiloto y los asistentes externos (Hermes, Grok Bot) pueden ver, armar y revisar (`preparar_anuncio_whatsapp`, reversible) y pausar (se aprueba). **Publicar no es herramienta**: solo lo hace una persona en esta pantalla.

**El flujo completo:** *Contenido → Traer del inventario* copia los conceptos disponibles del bot con su precio y fotos; con ese producto se piden fotos o un video de anuncio al motor (gasta del complemento, se confirma); la pieza se elige en el anuncio, Meta lo revisa y una persona lo publica. Quien toca el anuncio cae en el WhatsApp del negocio y el agente le contesta con el mismo inventario.

Lo que necesita el negocio en Meta: los anuncios de Meta conectados en *Anuncios*, una tarjeta en la cuenta publicitaria y, para los que abren WhatsApp, el número de WhatsApp Business ligado a la página de Facebook.

Se guarda en `ad_whatsapp_drafts` (migraciones `143_ad_whatsapp.sql` y `177_ad_destinations.sql`); al publicarlo, la campaña aparece en la lista de campañas con la siguiente actualización.

## Revisor de campañas

El revisor decide, cada hora, si cada anuncio publicado que abre un chat **sigue, se vigila, espera más datos, se pausa o merece más presupuesto**, y explica por qué con las cifras reales («Cada chat cuesta $166.67 MXN (3 chats con $500 MXN); tu meta es $100 MXN y se tolera hasta $150 MXN»). Está en *Anuncios → Revisor de campañas* (solo administradores) y el Copiloto lo lee con `ver_revisor_campanas`.

**De qué anuncio vino cada chat.** Meta manda el anuncio en el primer mensaje que el cliente escribe al tocarlo: por Evolution llega en `contextInfo.externalAdReply` (`sourceType: 'ad'`, `sourceId`, `sourceUrl`, `title`, `ctwaClid`; se busca en cualquier `contextInfo` del mensaje) y por Zernio en `metadata.referral` (el `referral` de Meta: `ad_id` de Messenger/Instagram o `source_id` con `source_type: 'ad'` de WhatsApp Cloud). Solo se acepta lo que claramente es un anuncio, con id de hasta 80 caracteres (`[A-Za-z0-9_.:-]`), enlaces https de hasta 500 y título recortado a 200 (`src/ads/referral.ts`). Se guarda una fila por conversación y anuncio en `ad_referrals` (con cuántos mensajes trajo); si algo falla al guardarla, el mensaje se atiende igual.

**Las cifras de cada anuncio** (`adResults`): gasto, impresiones y clics de Meta (los mismos 30 días de la sincronización); **chats** = conversaciones distintas que llegaron por ese anuncio (o por cualquiera de los anuncios de la campaña, si se conectó con Meta Ads MCP) desde que se publicó; **ventas** = tarjetas de esas conversaciones que entraron a una columna de tipo «ganado» del embudo después de que llegó el chat. El valor de las ventas solo se suma si el embudo está en la moneda del anuncio (nunca se convierten monedas).

**Metas del negocio** (`ad_judge_settings`): costo por chat **T**, costo por venta **S** (opcional), días mínimos (1–30, por omisión 3) e impresiones mínimas (0–1,000,000, por omisión 1,000). Sin fila de metas el revisor está encendido, con la pausa automática apagada y sin meta: solo espera.

| # | Regla | Cuándo | Veredicto |
|---|---|---|---|
| 1 | `datos_viejos` | La conexión de Meta no está activa, las cifras tienen más de 3 horas o la campaña aún no aparece | esperar |
| 2 | `sin_meta` | No hay meta de costo por chat | esperar |
| 3 | `rechazado` | Meta rechazó la campaña o alguno de sus anuncios | revisar |
| 4 | `sin_chats` | 0 chats y gasto ≥ 3T (aplica aun en los días de aprendizaje) | pausar |
| 5 | `aprendizaje` | Menos de los días mínimos y gasto < 3T | esperar |
| 6 | `pocos_datos` | Gasto < 2T o impresiones bajo el mínimo | esperar |
| 7 | `chat_caro` | Costo por chat > 1.5T (con al menos un chat) | pausar |
| 8 | `sin_ventas` / `venta_cara` | Con S: gasto ≥ 3S sin ventas, o costo por venta > 1.5S | pausar |
| 9 | `vigilar` | Costo por chat > T (o con 0 chats entre 2T y 3T), o con S, costo por venta > S | vigilar |
| 10 | `escalar` | Costo por chat ≤ 0.7T con al menos 10 chats (y, con S, ventas en meta) | sugerir +20 % de presupuesto (con montos solo si Meta da un presupuesto diario para la campaña) |
| 11 | `seguir` | Todo lo demás: dentro de la meta | seguir |

Gana la primera regla que aplica, en ese orden. La decisión es una función pura (`judge` en `src/ads/judge.ts`): mismas cifras y metas, misma decisión.

**Lo que hace con la decisión** (`runJudge`, cada hora en los negocios con anuncios publicados, y con *Revisar ahora*, máximo 3 veces por minuto; una sola revisión por negocio a la vez):

- Revisa solo los anuncios **publicados**; uno pausado no se vuelve a revisar.
- Anota la decisión en `ad_judgments` (veredicto, regla, porqué, cifras y metas que vio) cuando cambia el veredicto o la regla, o cuando la anterior tiene más de 24 horas.
- **Pausa automática apagada por omisión**: el revisor solo dice qué haría. Encendida, con el veredicto «pausar» pausa la campaña en Meta (`PUT /v1/ads/campaigns/{id}/status`) y lo anota como `paused`; si Meta o Zernio no lo aceptan queda `pause_failed` con el error y se reintenta en la siguiente vuelta. Con datos viejos (regla 1) nunca pausa.
- «Escalar» queda como **sugerencia** (`suggested`) con el presupuesto propuesto: lo aprueba una persona.
- **Nunca reanuda una campaña ni sube un presupuesto.** Las dos cosas gastan dinero y las decide una persona en esta pantalla.

Rutas (administradores): `GET /api/ads/judge` (metas, cada anuncio con su veredicto y las últimas 50 decisiones), `PUT /api/ads/judge/settings` y `POST /api/ads/judge/run`. Migración `146_ad_judge.sql`. Pruebas: `test/ad-judge.unit.test.ts` (cada regla y sus bordes), `test/ad-referral.unit.test.ts` (lectura del anuncio en Evolution y Zernio) y `test/ad-judge.test.ts` (de punta a punta).

## Ventas a Meta

Cuando un chat que llegó por un anuncio a WhatsApp termina en venta, Riverrun se lo dice a Meta con un evento **Purchase** (Conversions API para mensajes de negocio) por Zernio (`POST /whatsapp/conversions`). Así el anuncio aprende a buscar gente que compra, no solo gente que escribe. Está en *Anuncios → Ventas a Meta* (solo administradores).

- **Apagado por omisión** (`ad_conversion_settings`). Primero *Preparar Meta* crea el conjunto de datos de WhatsApp en Meta (`POST /whatsapp/dataset`, una vez por número; pide el WhatsApp con la API oficial conectado en Zernio). Luego el interruptor lo enciende; al encenderlo solo cuentan las ventas desde ese momento. Opcional: un código de prueba de Meta (Administrador de eventos → Probar eventos) para ver los eventos sin que cuenten.
- **Qué es una venta**: la tarjeta del embudo del chat entró a una columna «ganado» (la misma señal del revisor), una sola vez por tarjeta, si el chat llegó por un anuncio en los 7 días anteriores y por el WhatsApp oficial (un WhatsApp por código QR no manda eventos). Más de 7 días después de la venta, Meta ya no la acepta y queda «omitida» con el motivo.
- **Qué se manda**: el chat de Zernio, el valor de la tarjeta y la moneda del embudo, con un id fijo por tarjeta (`riverrun-venta-<tarjeta>`): si llega dos veces, Meta la cuenta una. Nada del cliente (ni nombre ni teléfono). El id del clic del anuncio (`ctwaClid`) se guarda en `ad_referrals.click_id`.
- **Cuándo**: cada 10 minutos (hasta 50 ventas anotadas y 20 envíos por negocio por vuelta) o con *Mandar ahora*. Si falla, reintenta a los 15 min, 1 h, 4 h y 12 h; al 5.º intento queda «fallida» con el error. Una respuesta 200 con eventos rechazados también cuenta como fallo.

Rutas (administradores): `GET /api/ads/meta-sales`, `PUT /api/ads/meta-sales`, `POST /api/ads/meta-sales/prepare` y `POST /api/ads/meta-sales/run`. Migración `152_meta_sales.sql`. Código: `src/ads/meta-sales.ts`. Pruebas: `test/meta-sales.test.ts`.

## Meta Ads MCP oficial (directo con Meta, sin Zernio)

Riverrun también se conecta de forma nativa al servidor oficial **Meta Ads MCP** (`https://mcp.facebook.com/ads`, protocolo Streamable HTTP JSON-RPC 2.0), de modo que el panel, el Copiloto, los asistentes externos (`/mcp`) y los 9 agentes del Equipo pueden usar todas las herramientas de la cuenta publicitaria de Meta —reportes, campañas, conjuntos, creativos, anuncios, audiencias, catálogos, píxeles/datasets, experimentos A/B y diagnóstico— **con o sin Zernio**.

- **Activación**: `META_ADS_MCP_ENABLED=true` (encendido por omisión; `META_ADS_MCP_URL` y `META_ADS_MCP_TIMEOUT_MS` opcionales). Un negocio solo puede usar el servidor oficial (`https://mcp.facebook.com/...`) o exactamente el de `META_ADS_MCP_URL`: el token de Meta viaja en cada llamada y no puede ir a otro servidor (tampoco por una redirección).
- **Conexión** (*Anuncios → Meta Ads MCP oficial*):
  1. **OAuth 2.0** con Facebook Login for Business (si `META_APP_ID`, `META_APP_SECRET` y `PUBLIC_BASE_URL=https://…` están configurados; retorno `/meta/ads-mcp/callback`), o
  2. **Access Token directo** (User Access Token o Employee System User Token con `ads_mcp_management`). El token se guarda cifrado con AES-256-GCM en `meta_mcp_connections` (migración `156_meta_ads_mcp.sql`).
- **Seguridad y permisos por perfil**:
  - Por omisión entra en **solo lectura** (`allow_writes = false`, `allow_activate = false`).
  - Con «Permitir borradores y cambios» encendido (`allow_writes = true`), toda creación de campaña/conjunto/anuncio nace en **`PAUSED`** y toda modificación, borrado o carga de listas exige confirmación humana.
  - Activar gasto real (`ads_activate_entity`, `ads_boost_ig_post`, `status: ACTIVE` en cualquier campo) o **cambiar presupuesto o puja** de algo que ya existe requiere además «Permitir proponer activación de gasto» (`allow_activate = true`, que se enciende con el código de verificación, también al conectar por token), confirmación con verificación en dos pasos (`step-up` MFA) y que *Sistema › Publicar anuncios* esté encendido (el mismo freno que los anuncios a WhatsApp).
  - **Tope diario también aquí** (`src/ads/meta-mcp-budget.ts`): el mismo tope de *Sistema › Publicar anuncios* se revisa al crear, cambiar presupuesto y activar. Meta manda los montos en la unidad mínima de la moneda (centavos; el yen y otras no tienen); un presupuesto total se reparte entre sus días, y si no se sabe la moneda se toma la lectura más cara. Si pasa del tope, no se manda a Meta. Al encender algo cuenta el presupuesto guardado en la última actualización, y mover las fechas de una campaña se trata como gasto. Si el presupuesto no se conoce (un conjunto de anuncios o una campaña recién creada), la tarjeta de aprobación lo dice para revisarlo en Meta. De cada cuenta se leen hasta 100 anuncios por actualización.
  - La tarjeta de aprobación muestra el gasto máximo por día y todos los argumentos que se van a mandar, con id, estado y presupuesto primero.
- **Sincronización y Auditor sin Zernio**: al conectar, con *Actualizar* y cada hora (`queueDueAdSyncs`), `syncMetaMcpSnapshot` vuelca cuentas publicitarias, campañas (30 días), gasto diario, alertas (`ads_get_errors` y campañas rechazadas) y seguimiento en `ad_connections` (`platform = 'meta_mcp'`), `ad_accounts`, `ad_campaigns`, `ad_daily` y `ad_whatsapp_drafts`. Así, `#/anuncios` muestra KPIs, alertas y campañas, y el **Revisor de campañas** (`src/ads/judge.ts`) evalúa gasto vs. chats (`ad_referrals`) y ventas del embudo —pudiendo pausar directo vía Meta Ads MCP (`ads_update_entity`) si la pausa automática está encendida. El revisor solo sigue las campañas de mensajes (objetivo «Interacción» o `MESSAGES`) y las que ya trajeron chats de WhatsApp: una campaña de ventas o tráfico no se pausa por «no traer chats». Una cuenta publicitaria que ya llega por Zernio no se cuenta dos veces, y si Meta falla al listar campañas no se deja de vigilar ninguna. Si Meta no da el gasto por día, el total de 30 días se anota al inicio del periodo (no infla «Gasto de hoy»). Si la campaña no trae presupuesto diario (está en el conjunto de anuncios o es un total), se guarda como desconocido (migración 171): la pantalla lo dice y el revisor puede sugerir subirlo, pero sin montos.
- **Subida directa de piezas**: `POST /api/ads/meta-mcp/upload-asset` (`meta_mcp_subir_pieza`) sube fotos o videos de `creative_assets` directo a Graph API (`/adimages`, `/advideos`) devolviendo `image_hash` o `video_id`.

Rutas (administradores): `GET /api/ads/meta-mcp`, `POST /api/ads/meta-mcp/token`, `POST /api/ads/meta-mcp/oauth/start`, `PUT /api/ads/meta-mcp/settings`, `POST /api/ads/meta-mcp/sync`, `POST /api/ads/meta-mcp/disconnect`, `GET /api/ads/meta-mcp/tools`, `GET /api/ads/meta-mcp/read`, `POST /api/ads/meta-mcp/call` y `POST /api/ads/meta-mcp/upload-asset`.

## Costo

Zernio cobra 0.01 USD por anuncio activo al mes, con 500 gratis por cuenta de Zernio (sumando todos los negocios). **Sin tarjeta registrada en Zernio, la sincronización se detiene al llegar a 500**; el panel lo dice con un aviso. Cada conexión de anuncios también cuenta como cuenta conectada en Zernio; hoy no cuenta contra el límite de redes del plan. Con **Meta Ads MCP oficial**, Riverrun se conecta directo a Meta sin intermediario ni costo de Zernio.

## Al actualizar el servidor

`./riverrun update` aplica las migraciones 142, 143 (anuncios a WhatsApp), 144 (historia de Actividad), 145 (inventario en Contenido), 146 (revisor de campañas), 152 (ventas a Meta, apagado), 155 (subida manual de fotos/videos), 156 (Meta Ads MCP oficial) y 177 (a dónde lleva el anuncio, último día y categoría especial). Para ver anuncios por Zernio basta con la llave en *Sistema → Redes sociales*; para usar **Meta Ads MCP** basta con conectar tu cuenta en *Anuncios → Meta Ads MCP oficial*; para publicar anuncios, además encender *Sistema › Publicar anuncios* (o `ADS_LAUNCH_ENABLED=true` en el `.env`).

Código: `src/ads/ads.ts` (conexión, sincronización y resumen), `src/ads/meta-mcp-client.ts` y `src/ads/meta-mcp.ts` (Meta Ads MCP oficial y sincronización directa), `src/ads/whatsapp.ts` (crear, revisar y publicar anuncios) y `src/ads/destinations.ts` (lo que cambia según el destino), `src/ads/referral.ts` y `src/ads/judge.ts` (revisor de campañas), `src/routes/ads.ts` (rutas), `public/js/ads.js` (pantalla). Pruebas: `test/ads.test.ts`, `test/ads-whatsapp.test.ts`, `test/ad-judge.test.ts`, `test/ad-judge.unit.test.ts`, `test/ad-referral.unit.test.ts`, `test/meta-mcp.unit.test.ts`, `test/meta-mcp.test.ts` y `npm run test:ads:ux`.

## Actividad

La pantalla **Actividad** (`#/actividad`, solo administradores) junta en una línea de tiempo lo que pasó y lo que está en curso en el negocio, con quién lo hizo (una persona, la IA, la red o «Automático»):

| Tipo | De dónde sale |
|---|---|
| Anuncios | `ad_events`: conectar y desconectar (con la persona), campañas nuevas, cambios de estado (rechazada, pausada…) y de presupuesto, y las que ya no están; además el gasto de cada día por moneda (`ad_daily`) |
| Publicaciones | `social_publications`: borrador, programada, publicada, en parte o fallida, con sus redes |
| Contenido y publicidad | `creative_jobs`: en fila, haciéndose (con avance), listo o con falla |
| Campañas | `campaigns` de mensajes o correo: programada, enviándose, enviada o cancelada |
| Ventas | Oportunidades en una columna «ganado», con su monto y si el chat llegó por un anuncio |
| Inventario | Unidades apartadas, vendidas o de nuevo disponibles (el último cambio de cada una) |
| Equipo de agentes | `team_tasks`: tareas terminadas o que no se pudieron, y las que se están haciendo |
| La IA | `copilot_actions` del Copiloto o de un asistente de IA conectado: hecho, no pudo, deshecho o rechazado |

Arriba, **En curso ahora**: trabajos de contenido en fila o haciéndose, publicaciones enviándose o programadas para los próximos 7 días, campañas enviándose o programadas, anuncios trayendo cifras y propuestas de la IA esperando aprobación. Mientras haya algo en curso, la pantalla se pone al día sola cada 15 segundos.

Filtros por tipo, red y persona (quedan en la dirección: `#/actividad?tipo=anuncios&red=meta&persona=<id>`). Se ven los últimos 90 días, 50 a la vez con «Ver más».

`ad_events` lo llena la sincronización de anuncios (migración `144_ad_events.sql`): compara la foto nueva con la guardada; la primera sincronización de una conexión no anota «campañas nuevas» (serían todas) y las que ya no están solo se anotan si la lista llegó completa. Esos cambios los trae la sincronización, así que se muestran hechos «en la red».

API: `GET /api/activity?type=&network=&user=&before=&limit=` devuelve `items` (lo más nuevo primero) y `next_before`; la primera página trae además `now`, `people` y `networks`. Código: `src/activity/activity.ts`, `src/routes/activity.ts`, `public/js/activity.js`. Pruebas: `test/activity.test.ts` y `npm run test:ads:ux`.
