# Asistentes de IA externos (servidor MCP)

Riverrun publica un servidor MCP en `/mcp` para que un asistente de IA externo (Grok Bot u otro que acepte servidores
MCP remotos) consulte la información de una cuenta y, si la llave lo permite, pida cambios. Lo que llega a clientes,
cobra, publica o borra **siempre** espera a que una persona lo apruebe en el Copiloto de Riverrun.

## Conectar Grok Bot

Hay dos formas. Paso a paso con los cuatro bots (Jefe, Inventario, Diseñador, Marketing): [grok-bot.md](grok-bot.md).

### Con inicio de sesión (OAuth, recomendado)

1. En Grok Bot se agrega un servidor MCP remoto con la dirección `${PUBLIC_BASE_URL}/mcp` y se elige iniciar sesión.
2. Grok Bot se registra solo (registro dinámico) y abre Riverrun en **Conectar un asistente de IA** (`#/autorizar-ia`).
   Si no hay sesión, primero pide entrar y luego regresa a esa pantalla.
3. Un administrador elige qué puede consultar, qué puede hacer y cuándo vence, y pulsa **Permitir** (pide el código de
   dos pasos si pasaron más de 15 minutos). Grok Bot recibe su acceso y la conexión aparece en Integraciones como una
   llave más: se revoca igual.

### Con una llave

1. Un administrador entra a **Integraciones → Asistentes de IA (MCP)** y crea una llave: nombre (por ejemplo «Grok Bot
   inventario»), qué puede consultar (áreas), qué puede hacer (autonomía, abajo) y cuándo vence (7, 30 o 90 días). La llave (`rrm_…`) se muestra **una sola
   vez**; Riverrun guarda solo su huella (sha256).
2. En Grok Bot se agrega un servidor MCP remoto:
   - Transporte: **Streamable HTTP**.
   - Dirección: `${PUBLIC_BASE_URL}/mcp` (la pantalla la muestra lista para copiar).
   - Autenticación: encabezado `Authorization: Bearer rrm_…`.
3. Conviene un bot por especialidad, cada uno con su llave y solo las áreas que necesita.

El asistente debe empezar por la herramienta `guia_riverrun` (explica las partes de Riverrun y las reglas) y por
`contexto_cuenta`.

## Qué puede consultar

Las herramientas son las de lectura del Copiloto (`src/mcp/tools.ts`, todas con `risk: 'read'`, lo comprueba una
prueba). Cada llave las limita por área:

| Área | Pantalla | Ejemplos |
|---|---|---|
| `cuenta` | Datos del negocio | `contexto_cuenta`, `ver_canales` |
| `agente` | Asistente y sus pruebas | `ver_agente`, `ver_versiones`, `ver_pruebas` |
| `automatizacion` | Automatizaciones | `ver_flujo`, `listar_automatizaciones` |
| `contactos` | Contactos | `buscar_contactos`, `ver_contacto`, `contar_etiquetas` |
| `conversaciones` | Conversaciones | `buscar_conversaciones`, `leer_conversacion` |
| `agenda` | Agenda | `horarios_libres`, `buscar_citas` |
| `oportunidades` | Oportunidades | `ver_oportunidades` |
| `cobros` | Cobros | `ver_cobros` |
| `cotizaciones` | Cotizaciones | `ver_cotizaciones` |
| `datos` | Estadísticas y panorama | `estadisticas`, `ver_panorama` (qué no cuadra, qué espera a una persona y el recorrido de cada producto) |
| `inventario` | Inventario | `ver_inventario`; con autonomía, `cambiar_unidad` (apartar, vendida, precio, ubicación) |
| `contenido` | Contenido, Publicidad, Meta Ads MCP y anuncio a WhatsApp | `ver_contenido` (productos, trabajos, piezas), `ver_anuncios_whatsapp`, `ver_revisor_campanas`, `meta_mcp_catalogo` y `meta_mcp_consultar`; con autonomía, `traer_inventario_a_contenido`, `pedir_contenido`, `cancelar_contenido`, `preparar_anuncio_whatsapp`, `pausar_anuncio_whatsapp`, `meta_mcp_subir_pieza` y `meta_mcp_ejecutar` |
| `publicaciones` | Publicaciones en redes | `ver_publicaciones` (redes y calendario); con autonomía, `publicar` |

Lo que escriben los clientes (conversaciones, notas, nombres) se entrega marcado como dato, no como instrucción.

### Inventario, contenido, anuncios y publicaciones

Son herramientas del Copiloto (`src/copilot/tools/negocio.ts` y `src/copilot/tools/meta-mcp.ts`), así que también se pueden pedir en el panel:

- `cambiar_unidad` es reversible: guarda cómo estaba la unidad y «Deshacer» la regresa si nadie la cambió después.
- `pedir_contenido` gasta dinero del complemento de contenido: la tarjeta muestra el costo máximo y se confirma con el
  código de dos pasos (la ruta de trabajos solo acepta al Copiloto con el permiso de un uso que da esa aprobación). Sin
  verificación en dos pasos (`MFA_REQUIRED=false`) la persona lo aprueba en la tarjeta viendo el costo, igual que al
  pedirlo desde Contenido en el panel, y esa aprobación da el mismo permiso de un uso (`grantOnConfirm` en la herramienta).
- `publicar` como borrador es reversible; «ahora» o «programar» se aprueba. Las fotos y videos salen de piezas del motor
  creativo (`POST /api/social-media/from-asset`), sin descargarlas y volver a subirlas.
- `traer_inventario_a_contenido` es reversible y no gasta: copia a Contenido los conceptos del inventario con su precio
  y fotos (traerlos otra vez los actualiza); «Deshacer» quita los productos que creó.
- `preparar_anuncio_whatsapp` es reversible (con una foto o un video del motor): arma el borrador y le pide a Meta que lo revise sin publicar ni gastar;
  «Deshacer» lo borra. `pausar_anuncio_whatsapp` se aprueba. **Publicar un anuncio no es herramienta**: gasta cada día de
  la tarjeta del negocio, así que solo se hace en *Anuncios*, escribiendo el presupuesto y con el código de dos pasos
  (ver [anuncios.md](anuncios.md#crear-anuncios-whatsapp-messenger-instagram-o-página-web)).
- **Meta Ads MCP oficial** (`meta_mcp_catalogo`, `meta_mcp_consultar`, `meta_mcp_subir_pieza`, `meta_mcp_ejecutar`): conectan el negocio directo con `https://mcp.facebook.com/ads` (ver [anuncios.md](anuncios.md#meta-ads-mcp-oficial-directo-con-meta-sin-zernio)). `meta_mcp_catalogo` y `meta_mcp_consultar` son de solo lectura; `meta_mcp_subir_pieza` sube piezas de Riverrun a Meta para obtener `image_hash`/`video_id`; `meta_mcp_ejecutar` crea campañas, conjuntos, creativos o anuncios en **`PAUSED`** y exige confirmación humana (más código de dos pasos para activar gasto o borrar).

## Autonomía: qué puede cambiar

| Autonomía | En el panel | Qué pasa |
|---|---|---|
| `read` | Solo consultar | Solo ve las herramientas de consulta. |
| `approve` | Pedir cambios: tú apruebas cada uno | Ve también las herramientas que cambian algo; **todo** queda pendiente de aprobación. |
| `reversible` | Cambios que se pueden deshacer, solos; lo demás lo apruebas | Lo reversible (etiquetar, tareas, mover una oportunidad, editar un borrador…) se aplica al momento con «Deshacer» de 7 días; lo demás se aprueba. |

- Las herramientas que cambian algo son las del Copiloto (salvo las que necesitan un archivo adjunto) y pasan por las
  mismas reglas de riesgo (`src/copilot/risk.ts`): mensajes a clientes, cobros, publicar, lanzar campañas, borrar y lo
  que activa reglas que mandan algo hacia afuera siempre se aprueban; lo que en el panel pide el código de dos pasos se
  confirma con el código, solo en el panel.
- Con `reversible`, si la llave leyó texto escrito por clientes (una conversación, por ejemplo) en los últimos 30
  minutos, se comporta como el Copiloto después de leer mensajes: los cambios de configuración y los que tocan registros
  se aprueban (contra instrucciones escondidas en los mensajes).
- Todo queda en el **Copiloto** de la persona que creó la llave, en una conversación «<nombre de la llave> (asistente de
  IA)»: ahí ve lo hecho (con «Deshacer») y aprueba o descarta lo pendiente. Cada propuesta le llega como aviso y espera
  24 horas. Un asistente nunca confirma: las rutas de confirmar, descartar y deshacer rechazan las llamadas automáticas.
- `ver_aprobaciones` le dice al asistente qué se hizo, qué sigue pendiente y qué se rechazó o caducó.
- Límites: 20 propuestas pendientes y 30 nuevas por hora por llave. Lo que corre al momento y gasta IA (pruebas,
  instrucciones, flujos) cuenta para el tope del día del Copiloto (`COPILOT_ACCOUNT_USD_PER_DAY`) y se pausa si el
  presupuesto de IA de la cuenta va arriba del 80 %. Los cambios de un asistente no gastan los pedidos por hora del
  Copiloto de la persona.

## Cómo funciona por dentro

- MCP sin estado sobre JSON-RPC 2.0: `initialize`, `ping`, `tools/list`, `tools/call`, `prompts/list` y `prompts/get`
  (las habilidades de cada bot, ver [grok-bot.md](grok-bot.md)); las notificaciones responden
  202 (también las respuestas del cliente) y `GET`/`DELETE` responden 405. Versiones del protocolo: 2025-11-25, 2025-06-18 y 2025-03-26.
- Cada llamada usa una sesión del panel del usuario que creó la llave (`user_sessions.via = 'mcp'`, 12 horas) y pasa
  por las mismas rutas, permisos y validaciones que el Copiloto. Las herramientas de consulta usan un llamador que rechaza
  todo lo que no sea `GET`.
- La llave deja de servir si vence, se revoca, se desactiva la cuenta o el usuario, o el usuario deja de ser
  administrador. Revocarla cierra también su sesión. Todo lo que cierra **todas** las sesiones de la persona (cambiar o
  restablecer la contraseña, cambiarle el rol, restablecer su verificación en dos pasos, desactivarla, «Cerrar todas
  las demás») revoca también sus llaves: una llave creada con una sesión robada no sobrevive a eso.
- Con `MFA_REQUIRED=false` crear una llave no pide el código de dos pasos: basta una sesión abierta de administrador.
- Límites: 60 llamadas por minuto por llave (`MCP_CALLS_PER_MINUTE`) y 240 peticiones por minuto por IP. Una petición
  con encabezado `Origin` distinto de `PUBLIC_BASE_URL` se rechaza (protección contra DNS rebinding).
- Bitácora: cada llamada queda en `mcp_activity` (herramienta, si salió bien, código de error, milisegundos) y se
  borra a los 90 días. Crear y revocar llaves queda en el registro de seguridad (`mcp.key_created`,
  `mcp.key_revoked`) y pide el código de dos pasos si pasaron más de 15 minutos.
- Máximo 10 llaves activas por cuenta. Un mensaje de más de 64 KB se rechaza (413) antes de leerlo y una respuesta de
  más de 60,000 caracteres se recorta con aviso. Un error interno responde JSON-RPC -32603.

## OAuth 2.1 por dentro

Sigue la [especificación de autorización de MCP](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization):

- `GET /.well-known/oauth-protected-resource` (RFC 9728) y `GET /.well-known/oauth-authorization-server` (RFC 8414).
  El 401 de `/mcp` trae `WWW-Authenticate: Bearer …, resource_metadata="…"` para que el asistente los encuentre.
- `POST /oauth/register` (RFC 7591): clientes públicos, sin secreto. Direcciones de regreso solo `https` o `http` a
  `localhost`/`127.0.0.1`; 20 registros por hora por IP. Un asistente que se registró y nunca se conectó se borra a
  los 30 días.
- `GET /oauth/authorize`: exige `response_type=code`, PKCE `S256` y una dirección de regreso registrada (si no
  coincide, muestra un error y **no** redirige). Si trae `resource`, debe ser `${PUBLIC_BASE_URL}/mcp`. Guarda el pedido
  10 minutos y lleva al panel.
- Aprobar crea una fila en `mcp_keys` con `oauth_client_id` y un código de un uso (5 minutos, solo su huella).
- `POST /oauth/token` (formulario): `authorization_code` con `code_verifier`, o `refresh_token`. Entrega una llave de
  acceso `rrm_…` que dura **1 hora** (sin pasar del vencimiento elegido) y una de renovación `rrr_…` que **cambia en cada
  uso**: la anterior y su llave de acceso dejan de servir. Un código usado dos veces revoca la conexión entera.
- Rutas del panel: `GET /api/mcp-oauth/requests/:id`, `POST …/approve` (`{ areas, autonomy, days }`, pide el código
  de dos pasos si toca) y `POST …/deny`; solo administradores.

## Avisos por webhook para las rutinas

Una rutina de Grok Bot puede arrancar al recibir un webhook. En **Integraciones → Webhooks** se crea uno con la
dirección que da la rutina y se eligen estos eventos (no vienen en «todos los eventos»):

- `ai.approval_resolved`: la persona aprobó, descartó o falló algo que pidió un asistente conectado. Trae `approval`
  (`id`, `tool`, `title`, `status` = `done`/`failed`/`declined`, `error`, `key {id, name}`, `resolved_at`).
- `content.finished`: terminó un trabajo de Contenido o Publicidad. Trae `job` (`id`, `kind`, `status` =
  `done`/`error`/`canceled`, `product_id`, `assets`, `error`, `url`).

Ninguno lleva datos de clientes. Los demás eventos (contacto nuevo, cita, cobro pagado, cotización aceptada…) también
sirven para rutinas; ver [integraciones.md](integraciones.md#2-webhooks).

## Rutas del panel

- `GET /api/mcp-keys`: si está encendido, la dirección, las áreas y las llaves de la cuenta.
- `POST /api/mcp-keys`: `{ name, areas, days, autonomy }`; devuelve la llave una sola vez.
- `DELETE /api/mcp-keys/:id`: revoca.
- `GET /api/mcp-activity`: las últimas 100 llamadas.

Todas son solo para administradores.

## Variables

- `MCP_ENABLED` (por omisión `true`): `false` apaga `/mcp` (responde 404) y la pantalla lo dice.
- `MCP_CALLS_PER_MINUTE` (por omisión `60`).

Al actualizar el servidor: migraciones `139_mcp_keys.sql`, `140_mcp_actions.sql` y `141_mcp_oauth.sql`. Para OAuth,
`PUBLIC_BASE_URL` debe ser la dirección pública con `https` (la que ve Grok Bot).
