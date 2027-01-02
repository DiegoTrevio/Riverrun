# Plataforma de chatbots multicanal (WhatsApp, Telegram, Messenger, Instagram y chat web)

Plataforma propia para crear, configurar y operar chatbots para varios clientes. Cada **cuenta** (cliente) tiene sus propios usuarios, chatbots y **canales**: WhatsApp (vía Evolution API), Telegram, Facebook Messenger, Instagram y un chat para su sitio web. Un mismo chatbot puede atender varios canales a la vez. Todo lo que cambia de un negocio a otro (prompt, tono, información, imágenes, reglas, datos a recopilar, flujo) vive en **PostgreSQL** y se edita desde un **panel web**, sin tocar código. Para pasar de un hotel a una inmobiliaria se cambia la configuración, no el sistema.

```
WhatsApp (Evolution) ┐                                  ┌► misma plataforma
Telegram             │                                  │
Messenger/Instagram  ├─► Backend (este proyecto) ───────┤
Chat web (widget)    ┘    │                             │
                          ├─ Cuenta → canal → chatbot asignado
                          │
                              ├─ Cola por conversación (agrupa mensajes seguidos)
                              ├─ Contexto controlado: prompt + conocimiento relevante + memoria + mensajes recientes
                              ├─ OpenRouter PROPONE una acción (JSON estricto)
                              ├─ El backend VALIDA: imágenes, datos, precios/links/teléfonos, frases, formato
                              ├─ Ejecuta: texto · texto+imagen · pregunta · guardar dato · no responder · transferir
                              └─ PostgreSQL: chatbots, conocimiento, imágenes, contactos, conversaciones, mensajes, uso de IA, registros
```

## Lo que resuelve

**Búsqueda semántica y evaluaciones.** pgvector permite recuperar conocimiento por significado y Promptfoo comprueba el contexto, las reglas y el motor completo con PostgreSQL temporal y transporte simulado. Consulta [configuración, funcionamiento, costos y pruebas](docs/knowledge-evaluations.md), y [CI protegido, límites y habilitación periódica](docs/quality-production.md), y [piloto, monitoreo y recuperación](docs/production-rollout.md), y [supervisión automática y avisos](docs/knowledge-supervision.md). El desarrollo requiere Node.js 22.22 o posterior; la búsqueda semántica se activa explícitamente y conserva la selección por palabras ante fallos.

| Requisito | Cómo se cumple |
|---|---|
| **Conversación natural** | Guía de estilo de WhatsApp en el prompt (frases cortas, una pregunta por turno, no repetir saludo), tono/idioma/longitud/emojis/trato configurables, ejemplos de estilo, formato WhatsApp (`*negritas*`, sin Markdown), división en 1–N mensajes, "escribiendo…" proporcional, y agrupación de mensajes seguidos del cliente (debounce) para contestar una sola vez. |
| **Contexto correcto** | Se envía: prompt + conocimiento (si excede el presupuesto, solo lo relevante + lo marcado como "siempre incluir") + catálogo de imágenes + datos del cliente + notas + resumen + últimos N mensajes. Nunca el historial completo. La parte fija va primero para aprovechar el caché de prompts del modelo (más barato). |
| **Cero invenciones** | 1) Instrucción explícita de usar solo la información cargada. 2) El validador extrae **precios, números, URLs, correos y teléfonos** de la respuesta y verifica que existan en el conocimiento/configuración. Los **montos de dinero** solo se aceptan si vienen del negocio (el cliente no puede "dictar" un precio). Cada cifra debe aparecer **completa**: "$650" no se valida porque exista "$1,650" ni porque esté dentro de un teléfono o de la fecha. Un enlace debe estar en las fuentes (o ser el dominio de una página conocida): una ruta inventada sobre el dominio real ("hotel.mx/promo-50") se rechaza. 3) Si falla, se pide a la IA que corrija; si insiste, se envía un mensaje de respaldo o se transfiere, según la regla configurada. |
| **Preguntas en orden** | Pestaña **Preguntas**: una lista separada de las instrucciones que el asistente sigue paso a paso, una por mensaje y con el texto exacto. El sistema calcula cuál sigue, la agrega si la IA la omite, quita las que se adelantan y no acepta respuestas inventadas. Activadores por palabra clave y desactivador «al responder todas las preguntas» en la pestaña **Activación** ([detalle](docs/preguntas-y-activacion.md)). |
| **Imágenes correctas** | **Mensajes guardados** (texto + foto) que la IA elige por código y se envían tal cual, en un solo mensaje con la foto y el texto como pie ([detalle](docs/image-delivery.md#mensajes-guardados-texto--foto)). La IA solo ve un catálogo con ID, nombre, qué muestra y cuándo usarla. El backend descarta IDs inexistentes o inactivos, evita reenviar la misma imagen, limita cuántas se envían y rechaza respuestas del tipo "te mando la foto" sin imagen válida. Los archivos se validan por su firma real (JPG/PNG/WEBP, máx. 5 MB). |
| **Memoria** | Datos del cliente guardados automáticamente a partir de sus respuestas (nombre, correo y teléfono validados), notas de intereses, nombre, y un **resumen acumulado** de lo antiguo que se genera automáticamente. La IA recibe el resumen + todos los mensajes aún no resumidos (sin huecos), y ve qué datos ya tiene y cuáles faltan, así no vuelve a preguntar. Si atendió una persona o un resumen falló, se pone al día antes de responder. También ve a qué mensaje responde el cliente («Responder» en WhatsApp, Telegram, Messenger e Instagram conectados directamente) y la fecha de los mensajes cuando hubo una pausa de más de 6 horas. |
| **Transferencia a humano** | Por palabras clave (sin gastar IA), por decisión de la IA según reglas, o manualmente desde el panel. Aviso opcional por WhatsApp a un encargado. Si alguien responde desde el teléfono, el bot se pausa en esa conversación. Retoma automática opcional tras X minutos. |
| **Registros** | Cada error/evento de Evolution, IA, validador, webhook y panel queda en `event_logs` y se ve en el panel. Cada llamada a la IA queda en `ai_runs` con tokens (incluidos los cacheados), latencia, decisión y validación. |
| **Cuentas y usuarios** | Cada cliente es una cuenta con sus usuarios: un **dueño** (el único que maneja el plan, los pagos, la facturación, descargar o borrar la cuenta y a los administradores; la transfiere con «Hacer dueño»), administradores y agentes. Al equipo se le **invita** y cada persona elige su contraseña al aceptar: nadie escribe la contraseña ni el correo de otro. Todos entran con contraseña y el código de una app de autenticación. Solo ven lo suyo: cualquier intento de acceder a otra cuenta responde 404. El superadministrador ve y administra todas. Desactivar una cuenta corta el acceso de sus usuarios y detiene sus canales (los mensajes se siguen guardando); dar de baja a alguien revoca sus llaves de API, pausa sus webhooks y cancela sus invitaciones. |
| **Multicanal** | WhatsApp, Telegram, Messenger, Instagram, chat web y redes sociales por Zernio (Instagram, Facebook, WhatsApp Business, Telegram, X, Bluesky y Reddit, conectadas desde el panel). Cada canal pertenece a una cuenta y se asigna a un chatbot; un chatbot puede atender varios canales con la misma configuración. Webhooks verificados por plataforma (secreto de Telegram, firma `X-Hub-Signature-256` de Meta, firma `X-Zernio-Signature` de Zernio, URL secreta de Evolution). Se puede duplicar un chatbot como plantilla, incluso en otra cuenta. |

### Llamadas con el equipo y página para reservar

Los servicios de **llamada** pueden ser telefónicos (la persona le marca al cliente) o **videollamada** (sala de Google Meet o Teams creada en el calendario de la persona, o su enlace fijo). Se reparten por la **persona que pide el cliente** (si el servicio lo permite), **primero con quien ya atiende al cliente**, y luego **por turnos o porcentajes**. La persona asignada recibe un correo; el cliente recibe el enlace. **Agenda → Enlaces para reservar** crea páginas públicas tipo Calendly (del negocio o de una persona) con confirmación y recordatorios por correo. Detalles: [docs/agenda-equipo.md](docs/agenda-equipo.md).

### Redes sociales (Zernio)

Instagram, Facebook Messenger, WhatsApp Business (API oficial), Telegram, X, Bluesky y Reddit llegan por [Zernio](https://zernio.com), una API unificada de **mensajes directos**; LinkedIn, TikTok, YouTube, Threads, Pinterest y Google (perfil de negocio) se conectan para comentarios, publicaciones y estadísticas. Implementación: `src/channels/zernio.ts` (API, envíos y qué permite cada red), `src/channels/zernio-connect.ts` (conexión, perfiles y ciclo de vida), `src/channels/zernio-accounts.ts` (redes del negocio, enlace para el cliente y página del administrador), `src/channels/zernio-events.ts` (webhook y cola de eventos) y `src/channels/zernio-budget.ts` (llamadas por minuto compartidas). Arquitectura, separación entre negocios y el manual del administrador: [docs/zernio.md](docs/zernio.md).

**La plataforma tiene una sola llave; cada negocio solo conecta sus redes.**

1. El superadministrador pega la llave en **Conexiones → Llave de conexión** (o define `ZERNIO_API_KEY` en el `.env`, que tiene prioridad), con `PUBLIC_BASE_URL` en HTTPS. La llave se prueba con Zernio antes de guardarse, se guarda cifrada con la clave del servidor, queda activa sin reiniciar en todos los procesos (en menos de un minuto) y nunca sale al navegador: el panel solo muestra sus últimos 4 caracteres. Al guardarla se registra el webhook único. **Probar y reparar** lo vuelve a enviar completo (también el secreto) y revisa que los perfiles de los negocios sigan existiendo en Zernio. Si la llave nueva es de **otra cuenta de Zernio**, el panel pide confirmación: las redes de los negocios tendrán que volver a conectarse.
2. En su agente, el negocio pulsa **+ Conectar teléfono u otro canal**, elige la red (Instagram, Facebook, Telegram…) y la conecta desde el panel, sin ver llaves ni identificadores:
   - **Instagram, Facebook, WhatsApp Business, X y Reddit:** se abre la autorización de la red (Zernio aloja la elección de página o número) y al terminar vuelve al canal con la cuenta conectada. El retorno usa un estado de un solo uso que vence a los 30 minutos, y la cuenta solo se guarda si Zernio confirma que está en el perfil de **ese** negocio y es de la red elegida (armar el retorno a mano con la cuenta de otro negocio no sirve). Una cuenta solo puede estar en una conexión.
   - **Telegram:** el panel muestra un código; el negocio agrega el bot de conexión y le envía el código. El panel revisa cada 3 s hasta que queda conectado.
   - **Bluesky:** usuario y contraseña de aplicación en el mismo panel (la contraseña no se guarda).
3. El servidor crea un **perfil de Zernio por negocio** la primera vez que conecta una red (se reconoce por `externalId` = id de la cuenta) y registra **un solo webhook** para toda la instalación en `/zernio/events`, firmado con un secreto derivado de `SESSION_SECRET` (por eso, con Zernio activo, que falte `SESSION_SECRET` es un error crítico). Cada evento cuenta una sola vez (por su id), los de más de 35 días no se aceptan y solo llega al canal del perfil que dice el evento. Los mensajes se guardan al momento; la conexión, entregado, leído y fallido se procesan en una cola.

Como con el QR de WhatsApp, el canal muestra la foto, el nombre y el usuario de la cuenta conectada, su estado, y botones para **Reconectar**, **Revisar conexión** y **Desconectar** (quita la cuenta en Zernio). Si Zernio avisa que la cuenta se desconectó (`account.disconnected`, p. ej. token vencido), el canal queda desconectado y los administradores reciben una notificación y un correo.

Mensajes: el cliente se identifica por la conversación de Zernio; el agente contesta en el mismo hilo con «escribiendo…» donde la red lo permite (Instagram, Facebook, WhatsApp, Telegram). Envía texto, fotos y archivos (los archivos se suben a Zernio con URL firmada; Bluesky y Reddit solo admiten texto). Las fotos, notas de voz y documentos del cliente se descargan (los de WhatsApp con la llave de la plataforma) y las notas de voz se transcriben. Los ecos de lo que envía el agente (`message.sent`) se reconocen por el id de la plataforma y aunque vuelvan sin formato. Cada mensaje enviado guarda si se **entregó**, se **leyó** o **falló** (con el código, p. ej. `TEMPLATE_REQUIRED`). Meta (Instagram, Messenger y WhatsApp oficial) permite escribir solo dentro de la ventana de 24 h; fuera de ella no se envían campañas por esas redes. Telegram, X, Bluesky y Reddit no tienen esa regla.

**WhatsApp Business (API oficial)**: alta guiada (con la opción de seguir usando la app WhatsApp Business en el teléfono), un perfil de Zernio por número, PIN de verificación en dos pasos, plantillas (crear, revisión de Meta con aviso, traer de Meta y borrar) y, fuera de las 24 h, envío con plantilla aprobada desde reglas, secuencias, campañas o la conversación (`src/channels/zernio-templates.ts`).

**Comentarios y reseñas** (`src/social/`): bandeja en *Comentarios* con los comentarios de las publicaciones y las reseñas de Google y Facebook; responder, ocultar, me gusta, eliminar y responder en privado según la red; respuesta sugerida por la IA con el conocimiento del agente (sin cifras inventadas) y, si el negocio lo activa, respuesta automática solo a lo positivo con tope por hora. Detalles en [docs/zernio.md](docs/zernio.md#comentarios-y-reseñas).

**Publicaciones** (`src/social/posts.ts`): escribir una vez y publicar ya o programar en varias redes (texto, fotos o video y opciones por red), con validación por red antes de enviar, un solo envío aunque se mande dos veces o Zernio no conteste, estado y enlace por red (webhook o revisión), reintentar, cambiar o cancelar lo programado, y lista o calendario del mes en *Publicaciones*. Desde *Contenido* y *Publicidad*, **Tus piezas** guarda fotos y videos (propios o creados) y los programa con un clic. **Campañas de redes** (`src/social/campaigns.ts`): de un objetivo y unas fechas, la IA arma varias publicaciones en borrador (marca lo que no está en la información del negocio), se programan juntas y se ve cómo van. Detalles en [docs/zernio.md](docs/zernio.md#publicaciones). Las páginas de Facebook y el Instagram de tu propia empresa también se pueden conectar **directo, sin Zernio** (`src/social/direct-posts.ts`): [docs/publicar-directo-meta.md](docs/publicar-directo-meta.md).

**Estadísticas y salud** (`src/social/stats.ts`, `src/social/health.ts`): seguidores, impresiones, alcance e interacción por red y por día en *Reportes → Redes sociales* (una vez al día, con prioridad baja); cada 6 h se revisa la salud de todas las cuentas: avisa una vez si una red se cae o su permiso está por vencer, la reabre al recuperarse y reactiva el webhook si Zernio lo apagó. Detalles en [docs/zernio.md](docs/zernio.md#estadísticas-y-salud).

**Anuncios** (`src/ads/`): conecta los administradores de anuncios de Meta, Google, TikTok, LinkedIn, Pinterest, X, Reddit, Microsoft y Snapchat por Zernio y los junta en *Anuncios*: gasto de hoy, 7 y 30 días por moneda (sin convertir), campañas por red y estado, y problemas en español. Además arma, revisa con Meta y publica **anuncios a WhatsApp** (Facebook e Instagram con botón a WhatsApp); publicar gasta y está apagado hasta que el superadministrador lo enciende en *Sistema › Publicar anuncios* (o con `ADS_LAUNCH_ENABLED=true`). *Actividad* junta en una línea de tiempo lo que pasó y lo que está en curso (anuncios, publicaciones, contenido, campañas, ventas, inventario y lo que hicieron la IA y el Equipo) con quién lo hizo. *Panorama* muestra el negocio completo, del inventario a la venta: qué no cuadra, qué espera a una persona y cómo va cada producto ([docs/panorama.md](docs/panorama.md)). Detalles en [docs/anuncios.md](docs/anuncios.md). Para probar anuncios, contenido y el equipo de agentes con un negocio real desde el panel: [docs/probar-desde-la-app.md](docs/probar-desde-la-app.md).

**Contenido (motor creativo)** (`src/creative/`, `src/routes/creative.ts`): complemento de pago por cuenta que genera fotos de producto, diseños, anuncios por plataforma, videos de anuncio y comerciales con el servicio interno `motor-creativo/`. En *Contenido → Pedir un diseño* se elige una base (oferta, novedad, aviso, vacante…), se escriben los textos y se ve gratis cómo queda antes de crearlo. Cada trabajo se estima, el negocio confirma el costo, se aparta del presupuesto de IA y se liquida con lo que realmente gastó. Se activa con `MOTOR_URL` y `MOTOR_TOKEN`. Contrato y reglas: [docs/motor-creativo.md](docs/motor-creativo.md). Los productos se escriben a mano, se importan de la tienda o se traen del inventario del bot (*Traer del inventario*: nombre, precio como lo ve el cliente y fotos; traerlos otra vez los actualiza, no gasta).

**Conexiones** (menú principal) muestra al negocio todas sus redes conectadas, con su estado, quién contesta los mensajes de cada una y un botón para conectar otra. **Conexiones → Negocios, enlaces y webhook** es la página del superadministrador: cada negocio con su perfil y sus redes, crear el perfil, sincronizar con Zernio (adopta lo que conectaste allá), **enlace de conexión** para mandarle al cliente (sirve 7 días, sin iniciar sesión, hasta que conecta), desconectar todo, el registro de entregas del webhook con **Reenviar**, perfiles sin dueño, el costo estimado y las llamadas disponibles. Cada plan limita cuántas redes se conectan (`social_accounts`; en la prueba, `TRIAL_MAX_SOCIAL_ACCOUNTS`).

Variables: `ZERNIO_API_KEY` (obligatoria para activar las redes), `ZERNIO_API_URL` (por defecto `https://zernio.com/api/v1`) y `ZERNIO_RATE_PER_MIN` (opcional: llamadas por minuto de toda la instalación; si no, según las cuentas conectadas). Los canales creados antes con su propia llave y webhook siguen funcionando (esa llave se guarda cifrada).

### Facebook e Instagram con un botón (app de Meta de la plataforma)

Lo recomendado es que **todas las redes, Facebook e Instagram incluidos, pasen por Zernio** (Conexiones) y dejar `META_APP_ID` vacío; si sigue activo, **Conexiones → Llave de conexión** lo avisa, porque entonces los mensajes de Facebook e Instagram van por la app de Meta y no por Zernio. Opcionalmente, con `META_APP_ID` y `META_APP_SECRET` definidos, cada negocio conecta su página de Facebook (Messenger) y su Instagram profesional con **Conectar con Facebook**, sin copiar tokens ni configurar webhooks. Implementación: `src/channels/meta-connect.ts`.

1. El negocio pulsa **Conectar con Facebook** (en las conexiones del agente), inicia sesión y acepta los permisos. El regreso (`/meta/callback`) usa un estado de un solo uso que vence a los 30 minutos.
2. El servidor cambia el código por un token de larga duración y lee las páginas con su Instagram vinculado. El negocio elige qué conectar (Messenger, Instagram o ambos) y el agente que responde; los tokens nunca llegan al navegador.
3. Cada página elegida se suscribe a la app (`subscribed_apps`) y queda **en línea**. Todos los eventos llegan a **un solo webhook** de la plataforma, `/meta/webhook`, firmado con `X-Hub-Signature-256` usando `META_APP_SECRET`, y se entregan al canal de esa página o cuenta de Instagram. Volver a conectar renueva el token sin duplicar canales; una página ya atendida por otro negocio de la plataforma no se conecta dos veces.
4. Cada 6 horas se revisan los tokens: si Meta los invalidó (contraseña cambiada, permiso retirado), el canal queda **Desconectado** y el negocio recibe el aviso (según sus **alertas de conexión**) con el botón para volver a conectar. **Desconectar** quita la suscripción de la página y borra el token.

Configuración única en Meta for Developers (la hace el administrador de la plataforma): producto *Inicio de sesión con Facebook* (o *Facebook Login for Business*, con `META_CONFIG_ID`) con la URI de redirección `https://TU_DOMINIO/meta/callback`; productos *Messenger* e *Instagram* con el webhook `https://TU_DOMINIO/meta/webhook` y el token `META_VERIFY_TOKEN` (cualquier texto largo que elijas; debe ser el mismo en Meta y en el servidor), campos `messages`, `messaging_postbacks` y `message_echoes`; y la revisión de la app para `pages_messaging`, `pages_manage_metadata`, `pages_show_list`, `instagram_basic` e `instagram_manage_messages`. Con el botón activo, Facebook e Instagram ya no aparecen como redes de Zernio; los canales conectados antes con tokens manuales siguen funcionando. Solo el botón marca un canal como conectado (`connected_via: facebook` y `meta_connected_at`): desde el panel nadie puede escribir esos campos ni cambiar la página de un canal ya conectado, y una página conectada pertenece a un solo canal de la plataforma (índice único).

**Perfil de Zernio por cuenta:** se crea la primera vez que el negocio conecta una red (no al darse de alta, para no llenar Zernio de perfiles sin uso) y se guarda en la cuenta. Nunca se crean dos: se busca por `externalId` y se crea con `Idempotency-Key`. Al borrar un negocio, sus redes y su perfil se quitan de Zernio en un trabajo aparte.

> **WhatsApp:** la conexión por Zernio es la API oficial de WhatsApp Business (Meta); Zernio no ofrece vinculación por QR. El WhatsApp normal con QR sigue siendo su propio canal (Evolution).

| **Económico** | Todo corre en un VPS con Docker (Evolution, Postgres, Redis, backend). Solo se paga la API de OpenRouter; el contexto acotado, el caché de prompts y el modelo configurable por chatbot mantienen bajo el costo. |

## Instalación en un VPS (Docker)

Requisitos: un VPS con Linux. Recomendado: 4 GB de RAM y 2 CPU (con 2 GB cabe, pero queda justo con WhatsApp y el PDF de las cotizaciones). Si no tiene Docker, el instalador ofrece instalarlo.

**Paso a paso en DigitalOcean** (servidor, dominio, correo, respaldos en Spaces, endurecer y revisar): [docs/publicar-digitalocean.md](docs/publicar-digitalocean.md).

```bash
git clone <este repo> && cd Riverrun/chatbot-platform
./riverrun install
```

El instalador hace las preguntas mínimas (dominio, tu correo y la clave de OpenRouter), **genera solo todas las contraseñas y claves**, levanta los servicios, espera a que respondan y te imprime la dirección del panel, el usuario y la contraseña (solo en una terminal). Las llaves que hay que guardar fuera del servidor no se imprimen solas: `./riverrun keys` las muestra. También se puede instalar sin preguntas con variables (`RIVERRUN_DOMAIN`, `RIVERRUN_ADMIN_EMAIL`, `OPENROUTER_API_KEY`, `SMTP_URL`) y `--non-interactive`.

Un solo comando para todo lo que sigue:

| Comando | Qué hace |
|---|---|
| `./riverrun status` | Servicios, salud, último respaldo y si hay versión nueva |
| `./riverrun preflight [--offline]` | Revisión previa a producción, solo lectura: memoria, disco, configuración, Evolution fijada y dominio. Lo que no puede comprobar sin red o sin servicios queda como **no verificado**, nunca como aprobado |
| `./riverrun update` | Revisa la configuración y la compatibilidad de Evolution, respalda, aplica y comprueba que quedó sana; **si no, vuelve sola a la anterior** (sin bajar Evolution si ya migró su base) |
| `./riverrun backup` | Respaldo inmediato (también corre solo cada noche) |
| `./riverrun restore [archivo]` | Restaura el último respaldo, o un archivo (por ejemplo en un servidor nuevo) |
| `./riverrun logs [servicio]` | Registros en vivo |
| `./riverrun restart` | Aplica cambios hechos a `.env` (antes revisa que la configuración no tenga problemas críticos) |
| `sudo ./riverrun harden` | Endurece el servidor (Debian, Ubuntu, Fedora, AlmaLinux, Rocky, RHEL): firewall que también cubre lo que publica Docker, SSH solo con llave (si ya tienes una), fail2ban y actualizaciones de seguridad automáticas |
| `./riverrun domain app.tumarca.com` | Cambia el dominio y reinicia. Sin dominio propio todavía: `./riverrun install --nip-io` (o `./riverrun domain nip.io`) usa `<IP-del-servidor>.nip.io` con HTTPS, solo para probar; el correo necesita tu dominio ([guía](docs/publicar-digitalocean.md#sin-dominio-todavía-probar-con-nipio)) |
| `./riverrun keys` | Muestra las llaves que hay que guardar fuera del servidor (`BACKUP_PASSPHRASE`, `SESSION_SECRET`, `DATA_KEY`) |
| `./riverrun rotate-secret` | Cambia `SESSION_SECRET` (respaldo verificado antes, confirmación escrita; cierra sesiones y pide reconectar Google Calendar) |
| `./riverrun motor activar\|desactivar\|estado` | Motor creativo **opcional** (fotos de producto, diseños, anuncios y videos con Higgsfield): pide sus llaves, lo levanta en la red interna y lo incluye en `status`, `update`, `backup` y `restore`. Ver [operación del motor creativo](docs/motor-creativo-operacion.md) |

- Con dominio, `install` activa HTTPS automático (Caddy). Antes apunta el dominio (registro DNS tipo A) a la IP del servidor y abre los puertos 80 y 443. HTTPS es necesario para Telegram, Messenger, Instagram y el chat web.
- Sin dominio, el panel queda en `http://127.0.0.1:3000` del VPS; desde tu computadora: `ssh -L 3000:127.0.0.1:3000 usuario@tu-vps` y visita `http://localhost:3000`.
- Al arrancar se crea el **superadministrador** (tu correo). `ADMIN_PASSWORD` solo sirve para crearlo la primera vez: si olvidas la contraseña o pierdes tu teléfono, en el servidor ejecuta `./riverrun admin-password [correo]` ([recuperar el acceso](docs/produccion.md#recuperar-el-acceso)).
- Evolution API solo escucha en `127.0.0.1:8080` (no queda expuesta a internet) y viene **fijada a una versión verificada** (2.3.7, por digest): una descarga futura nunca la cambia. Para cambiarla: `EVOLUTION_IMAGE` en `.env` y `./riverrun update`. Ver [Evolution API: versión, actualización y recuperación](docs/evolution-api.md).
- **Validación de la configuración:** antes de arrancar, el servidor revisa `.env` y distingue problemas **críticos** (no arranca y dice cómo corregirlos), **avisos** (arranca con funciones limitadas) y servicios **opcionales** apagados. Revisión sin arrancar: `npm run config:check` o `docker compose run --rm --no-deps backend node dist/cli/config-check.js`. Ver [configuración](docs/configuracion.md).
- Instalación manual (sin el script): `cp .env.example .env`, edita los valores y `docker compose up -d --build`.

## Respaldos

Un contenedor (`backup`) respalda **cada noche** (03:30 UTC) lo que no se puede perder: la base del chatbot, la base de Evolution, las fotos subidas y las sesiones de WhatsApp **con sus claves de cifrado** (Evolution las guarda en Redis; sin ellas, una sesión restaurada no descifra los mensajes y habría que volver a escanear el QR). Cada respaldo es **un solo archivo** con cada parte **cifrada desde que se escribe** (gpg, AES-256 con verificación de integridad: un archivo alterado no se abre ni se restaura) con `BACKUP_PASSPHRASE`, que `install` genera y te pide guardar fuera del servidor. Nada queda en claro en el disco.

- **Se verifica solo:** después de crear cada respaldo se abre, se comprueban sus sumas y se **restaura en una base temporal**. Si algo falla, el panel (Sistema) y las alertas lo avisan.
- **Retención:** 7 diarios, 4 semanales y 6 mensuales (configurable con `BACKUP_KEEP_*`).
- **Copia en la nube (recomendado):** si el servidor se pierde, los respaldos locales también. Define `BACKUP_S3_BUCKET`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_KEY` y `BACKUP_S3_SECRET` (Backblaze B2, Cloudflare R2, Wasabi, AWS S3…) y cada respaldo se copia ahí. Usa una llave que **solo pueda subir** (sin listar ni borrar) y una regla de ciclo de vida del bucket que borre lo de más de 45 días: así, alguien que entre al servidor no puede borrar las copias de afuera. Para el simulacro de restauración usa otra llave, de solo lectura, desde otra máquina.
- **Restaurar:** `./riverrun restore` (detiene el sistema, restaura, carga las claves de las sesiones en Redis y lo vuelve a levantar). Un respaldo anterior a esta versión no trae esas claves: la restauración lo avisa. En un servidor nuevo: `./riverrun install`, baja el archivo de la nube y `./riverrun restore ruta/riverrun-….gpg.tar` con la misma `BACKUP_PASSPHRASE`. Antes de restaurar se hace un respaldo de seguridad de lo que hubiera.
- Pruebas automáticas del ciclo completo (respaldar → destruir → restaurar → detectar archivos dañados): `scripts/test-backup.sh`.

## Cobro automático (Stripe y Mercado Pago)

Los clientes contratan y pagan solos desde **Ajustes → Mi plan y pagos**: al registrarse eligen su plan y, con el correo confirmado, agregan su tarjeta ahí (con prueba gratis, no se cobra hasta que termina). Tú no cobras ni activas nada a mano.

1. **Claves:** en `.env` pon `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` y/o `MERCADOPAGO_ACCESS_TOKEN` + `MERCADOPAGO_WEBHOOK_SECRET`; `./riverrun restart`. Cada proveedor se activa solo con sus dos claves.
2. **Webhooks:** en el panel, **Planes y cobro** muestra la dirección exacta que debes registrar en cada proveedor (`/webhook/billing/stripe` y `/webhook/billing/mercadopago`) y qué eventos activar (en Stripe también `charge.refunded`, `charge.dispute.*` e `invoice.payment_action_required`; en Mercado Pago también «Pagos», para reembolsos y contracargos). Son la vía rápida para renovaciones, cobros fallidos, cancelaciones y el registro de pagos; si alguno se pierde, la conciliación diaria lo recupera.
3. **Planes:** Riverrun se vende con un **plan único** de $2,500 MXN + IVA al mes (y $149 USD para Estados Unidos), con 5 redes sociales incluidas y cada red extra a $120 MXN + IVA al mes: `./riverrun plan-unico` lo crea con sus límites y apaga los demás planes ([plan-unico.md](docs/plan-unico.md)). También puedes crear tus planes (nombre, precio **sin IVA**, cada mes o cada año, moneda). **No hace falta crear nada en Stripe:** al primer pago de cada plan se crea su producto en Stripe (`riverrun_<clave>`) y se cobra el total con IVA, la moneda y el periodo del plan; si cambias el precio, los nuevos clientes pagan el nuevo y los que ya pagaban conservan el suyo. Si ya tienes un precio en Stripe (`price_…`), pégalo y se usa ese (debe ser por el total con IVA).

**IVA:** los precios se publican «+ IVA» y se cobra precio + IVA (`BILLING_TAX_PERCENT`, 16 por defecto; `0` = no se suma). Solo se suma a los planes en las monedas de `BILLING_TAX_CURRENCIES` (`MXN` por defecto): un plan en USD se cobra sin IVA y solo con Stripe (Mercado Pago cobra en pesos). El panel, el registro y «Mi plan» muestran el total con IVA. El ingreso mensual recurrente de **Planes y cobro** va sin IVA (los planes anuales cuentan su doceava parte).

**Registro de pagos:** cada cobro confirmado (factura pagada en Stripe, pago autorizado en Mercado Pago) se guarda una sola vez con su subtotal, IVA y total, aunque el aviso llegue repetido; los reembolsos se acumulan (parcial o completo). El cliente ve el historial en **Mi plan y pagos**. Si se borra una cuenta, sus pagos se conservan sin la cuenta (contabilidad). Es la base de la facturación (CFDI).

**Registro con tarjeta:** con cobro configurado, el registro (`/#/registro`) pide el captcha y deja elegir un plan o la prueba gratis. La cuenta nace **esperando tarjeta**: el panel sirve para prepararla, pero el asistente no responde y la IA no se usa. Con el correo confirmado y la verificación en dos pasos, el dueño agrega su tarjeta en Mi plan; con prueba disponible no se cobra nada hasta que termina (`TRIAL_DAYS`), y si no la tiene (el mismo correo, la misma cuenta de Google o la misma tarjeta ya tuvieron una), agregarla es el primer cobro. Para enlazar desde tu página de precios usa `https://tu-dominio/#/registro?plan=<clave>` (deja ese plan elegido). Con `TRIAL_DAYS=0` no hay prueba: la cuenta se activa al pagar. Para una excepción (una demostración, una tarjeta que no pasa), **Cuentas → Activar sin tarjeta**.

**Página de precios:** `https://tu-dominio/precios` publica los planes activos (precio + IVA, total, periodo y límites) y preguntas frecuentes, con la marca del dominio desde el que se visita. «Probar gratis» lleva al registro sin plan; «Contratar» lleva al registro con ese plan elegido, que pasa al pago. Se actualiza sola al cambiar los planes (caché de 5 minutos). El registro enlaza de vuelta a ella.

**El pago se confirma aunque el aviso no llegue:** al abrir el pago se guarda su referencia; al volver de la página de pago el panel le pregunta al proveedor y, si ya se cobró, activa la cuenta en ese momento. Si la persona cierra la ventana, la revisión de cada 10 minutos hace lo mismo durante 2 días. El aviso del proveedor (webhook) sigue funcionando igual y nada se aplica dos veces. El regreso del pago (`/pago/stripe`, `/pago/mercadopago`) vuelve al mismo dominio desde el que se pagó (también el de una marca blanca), con la sesión abierta.

**Conciliación diaria:** una vez al día cada suscripción que cobra (o cancelada con acceso vigente) se compara con el proveedor. Si se perdió un aviso, se aplica igual que si hubiera llegado: una renovación pagada se registra (con su factura), un cobro fallido o una cancelación se reflejan (con sus correos y su pausa) y un pago que llegó reactiva la cuenta. En Mercado Pago, una suscripción «autorizada» cuyo último cobro se rechazó (también mientras lo reintenta), o que nunca cobró en 3 días, pasa a pago pendiente; si se cancela así, el acceso termina con lo último que sí se pagó, no en la siguiente fecha de cobro. Te avisa (una vez por semana) si tuvo que recuperar algo que el aviso no trajo o si un proveedor con suscripciones no manda ningún aviso en 35 días: señal de que el webhook está mal configurado. Si una suscripción ya no existe en el proveedor, también te avisa, una vez.

**Cobro duplicado:** si alguien paga dos veces (por ejemplo, en dos pestañas), se conserva la suscripción vigente y la otra **se cancela y se reembolsa sola**; al cliente le llega «Te devolvimos un cobro doble» y a ti un aviso de que ya quedó resuelto. Las acciones en el proveedor (cancelar o reembolsar, también la suscripción anterior a un cambio de tarjeta y la de una cuenta borrada) se reintentan solas (5 min, 30 min, 2 h, 6 h y luego cada día); solo si fallan 8 veces te pide hacerlo a mano.

**Contracargos:** si un cliente desconoce un cobro con su banco, el pago queda en disputa, su asistente se pausa y te llega el enlace para responder la disputa. Si la ganas, la cuenta se reactiva sola; si la pierdes, se registra como reembolso (con su nota de crédito si había factura) y su suscripción se cancela.

**El banco pide confirmar el pago (3DS):** el correo y la franja del panel dicen «Confirma tu pago con tu banco» y llevan a la página de Stripe para confirmarlo, en lugar de pedir otra tarjeta.

**Pagar durante la prueba no la acorta:** quien contrata en su prueba registra la tarjeta ese día, su plan queda activo y el primer cobro es al terminar la prueba (si le quedan más de 2 días).

Qué pasa solo: el pago **activa** la cuenta (sale de prueba o de pausa) y le asigna el plan; la renovación mensual la cobra el proveedor; si un cobro **falla**, la cuenta sigue funcionando `BILLING_GRACE_DAYS` (5 por defecto) mientras se avisa por correo y panel, y luego se **pausa sola**; al pagar, se **reactiva sola**. Al cancelar, el acceso dura hasta el final del periodo ya pagado. El cliente cambia su tarjeta y ve sus facturas en la página de Stripe ("Administrar pago") o cancela desde el panel.

**Facturación («con o sin factura»):** en **Mi plan → Facturación** el cliente elige *sin factura* (sus pagos van a la factura global a público en general) o *con factura a su nombre*, y captura los datos de su Constancia de Situación Fiscal. Se validan como pide el CFDI 4.0: RFC con su dígito verificador (no se aceptan los genéricos), régimen fiscal según sea persona física o moral, uso del CFDI permitido para ese régimen (G03 o S01), código postal de 5 dígitos y razón social sin «S.A. de C.V.». Si pidió factura, no puede pagar hasta completarlos.

**Facturas (CFDI 4.0) con Facturapi:** con `FACTURAPI_API_KEY` y `CFDI_ISSUER_ZIP`, cada pago de quien pidió factura genera su CFDI a su nombre (el total cobrado con IVA incluido, método PUE, forma de pago 04 tarjeta en Stripe o 31 intermediario de pagos en Mercado Pago, clave de producto `CFDI_PRODUCT_KEY`) y le llega por correo con el PDF y el XML; también se descarga en **Mi plan → Tus pagos**. Los pagos sin factura entran a la **factura global** del mes a público en general (XAXX010101000, una por forma de pago), que se emite en la primera revisión del mes siguiente (hora de México); solo el superadmin la descarga. Un reembolso de un pago ya facturado genera su **nota de crédito** por lo reembolsado; un pago reembolsado completo antes de facturarse ya no se factura. Si el cliente pide factura a mitad de mes, sus pagos de ese mes reciben la suya.

Las facturas se emiten en la revisión periódica (cada 10 minutos), nunca dos veces: antes de reintentar se busca en Facturapi por nuestra referencia. Si Facturapi no responde se reintenta (5 min, 30 min, 2 h, 6 h y luego cada día) hasta `CFDI_MAX_ATTEMPTS` y después te avisa (`SUPERADMIN_EMAIL`). Si el SAT rechaza los datos del cliente, se le avisa con el motivo y se emite sola en cuanto los corrige. Los CFDI se conservan aunque se borre la cuenta. Antes de pasar a producción, emite una factura de prueba con tu clave `sk_test_` de Facturapi y confirma con tu contador la clave de producto y las formas de pago. En `OUTBOUND_MODE=sandbox` solo se aceptan claves de prueba.

**Cobro fallido:** además del aviso al fallar, salen dos recordatorios (a los 3 días y un día antes de pausar, cada uno una sola vez) y los administradores ven en todo el panel la franja «No pudimos cobrar tu plan» con la fecha límite y el botón «Actualizar pago». Si la cuenta sigue en pausa por falta de pago `BILLING_CANCEL_AFTER_PAUSE_DAYS` días (30 por defecto; `0` = nunca), su suscripción se cancela en el proveedor (deja de intentar cobrar), se le avisa y la cuenta sigue el plazo de retención; puede volver a contratar cuando quiera.

**Retención de cuentas en pausa:** una cuenta que se pausó sola (prueba vencida o falta de pago) y nadie reactiva se borra a los `ACCOUNT_RETENTION_DAYS` días (90 por defecto; `0` = nunca), con aviso al dueño 7 días antes. Se borra todo (agente, contactos, conversaciones, archivos, su WhatsApp y Zernio) y su suscripción deja de cobrar; los pagos y la constancia de términos se conservan sin la cuenta. Reactivarla o pagar cancela el borrado; las cuentas que pausas a mano o que diste de alta tú no se borran solas, y en **Cuentas** ves la fecha de borrado y puedes marcar «Conservar sus datos».

**Cambiar de plan, de tarjeta y reanudar** (en **Mi plan y pagos**, sin tu intervención):
- *Stripe*: el cambio es inmediato. Al subir se cobra hoy la parte proporcional (si el cobro falla, no cambia nada); al bajar, lo ya pagado se descuenta del siguiente cobro. También sirve para pasar de mensual a anual.
- *Mercado Pago*: en el mismo periodo, el nuevo monto aplica desde el siguiente cobro (Mercado Pago no cobra la diferencia). Al **subir**, el plan nuevo y sus límites empiezan con ese cobro, no antes: así nadie usa el plan caro pagando el barato. Mientras tanto «Mi plan» lo muestra programado y el cliente puede quedarse con el actual. Lo mismo con una sustitución a un plan más caro (de mensual a anual, o contratar otro tras cancelar con lo ya pagado): empieza con su primer cobro. Al bajar, los límites cambian ya. Con un cobro fallido, primero «Cambiar tarjeta» (cobra lo pendiente) y luego se cambia de plan; en Stripe, subir cobra la diferencia al momento y, si el cobro falla, no cambia nada. Para cambiar entre mensual y anual, cambiar la tarjeta («Cambiar tarjeta») o reanudar un plan cancelado («Mantener mi plan»), el cliente autoriza una suscripción nueva cuyo primer cobro es al terminar lo ya pagado; al autorizarse, la anterior se cancela sola (sin el aviso de «cobro duplicado», que sigue saliendo para cobros que nadie pidió).
- Para bajar de plan, la cuenta tiene que caber en sus límites (canales, usuarios, asistentes, redes): si no, el panel dice qué ajustar. Si reactivas a mano una cuenta pausada por pago, el sistema respeta tu decisión. Los avisos de los proveedores se verifican con su firma, se consultan de nuevo al proveedor (llegan repetidos o desordenados sin problema) y las cuentas activadas a mano sin suscripción no se tocan. Nunca pasan datos de tarjeta por tu servidor: el pago ocurre en la página de Stripe / Mercado Pago.

## Monitoreo y alertas

- `GET /health` (el servicio vive), `GET /health/ready` (puede atender: base de datos y tareas; público, **503** solo si esas fallan, sin detalles) para cualquier monitor externo.
- Con `HEALTH_TOKEN` (lo genera `./riverrun install`): `GET /health/functional` (estado de cada componente: operativo, degradado, no disponible, no configurado o no verificado, con qué hacer) y `GET /metrics` (formato Prometheus, sin datos personales). Sin token, ambos responden 404.
- Incidencias con historial, severidad, una sola por componente, silencio (`ALERT_MUTE`) y escalamiento. Detalle, métricas y lo que no está incluido: [docs/observabilidad.md](docs/observabilidad.md). Procedimientos de producción: [docs/produccion.md](docs/produccion.md). Lista de producción (compresión, aislamiento, versiones, límites, caché, escalar y monitoreo) con lo que falta: [docs/produccion-10-puntos.md](docs/produccion-10-puntos.md).
- **Revisión cada minuto** de: base de datos, servicio de Evolution (responde, acepta la llave, versión compatible), **WhatsApp real** (sesiones desconectadas o perdidas, webhooks incorrectos, envíos fallidos y desconexiones tras actualizar Evolution), tareas programadas atrasadas, IA (clave y errores recientes), **antigüedad y éxito del último respaldo** (y su copia en la nube) y espacio en disco. Cada 15 minutos, una revisión más profunda (sesión y webhook de cada WhatsApp, credenciales de IA y correo).
- **Alertas:** un fallo avisa al segundo minuto seguido (evita falsas alarmas), se repite cada 6 h y avisa cuando se recupera. Llegan por correo (`SUPERADMIN_EMAIL` + SMTP) y, si quieres, a un webhook (`ALERT_WEBHOOK_URL`: Slack, Discord, ntfy.sh…).
- **Latido externo (`HEARTBEAT_URL`):** el sistema visita esa dirección cada 5 minutos mientras está sano (healthchecks.io tiene plan gratuito; Uptime Kuma también). Si dejan de llegar, *ellos* te avisan, incluso si el servidor completo cayó, algo que el sistema no puede avisar por sí mismo.
- **Panel → Sistema** (superadmin): arriba, **lo que hay que revisar** (lo que falla o pide atención, con su detalle, en una sola lista; no aparece si todo está bien); luego todo lo anterior en una pantalla, con versión, tiempo encendido, errores de 24 h, WhatsApp por estado y suscripciones; además **Configuración** (críticos, avisos y opcionales con cómo corregirlos), **Servicios** por niveles (configurado → accesible → credenciales válidas → funcional → listo; sin mostrar nunca claves) y **Evolution API** (versión esperada, imagen configurada, versión detectada o "No verificada", compatibilidad y última verificación).

## Actualizaciones

`./riverrun update` hace, en orden: comprobar que no hay cambios locales → descargar la versión → construirla **sin arrancarla** → revisar que la configuración no tenga problemas críticos para la versión nueva → si cambia Evolution, revisar su compatibilidad y si migrará su esquema (pide confirmación cuando hay riesgo y bloquea versiones incompatibles o bajadas de esquema) → **respaldo** (si falla, no sigue; si cambia Evolution es obligatorio y se verifica restaurando también su base) → levantar → verificar Evolution y que las sesiones abiertas vuelvan → esperar a que `/health` responda y que la salud funcional (o, sin token, `/health/ready`) no tenga fallas nuevas. WhatsApp cuenta: si Evolution estaba bien antes de actualizar y no responde después, la versión nueva se revierte (si ya estaba caída, no bloquea). Cualquier problema antes de levantar deja todo como estaba. Si la versión nueva no queda sana, **vuelve sola** al código y a la imagen anteriores; Evolution solo vuelve a su imagen anterior si su esquema no cambió (si ya migró, se queda fijado en la versión nueva y se explica cómo recuperar desde el respaldo, sin borrar ni recrear sesiones). Las migraciones de base de datos de RiverRun se aplican solas al arrancar y son aditivas, por lo que volver atrás es seguro; en el improbable caso contrario, `./riverrun restore latest`. `./riverrun status` avisa cuando hay cambios nuevos y muestra la versión de Evolution. `scripts/test-cli.sh` prueba este flujo con un docker simulado y `scripts/evolution-compat.sh` corre la suite contra Evolution real (también en CI: `.github/workflows/evolution-compat.yml`). Detalle en [docs/evolution-api.md](docs/evolution-api.md).

## Integración continua

`.github/workflows/ci.yml` corre en cada pull request y en `main`: revisión de tipos, sintaxis del panel, **todas las pruebas** (contra PostgreSQL real), auditoría de dependencias, `shellcheck` de los scripts, la prueba de respaldo y restauración de punta a punta, la del flujo de actualización, la validación del `docker-compose` y la construcción de las imágenes.

**Español e inglés.** El panel se ve en inglés si el navegador de la persona está en inglés o si lo elige (Español · English en la entrada, en el menú de su cuenta o en Mi perfil); fechas y números en formato de Estados Unidos. Cada texto nuevo necesita su traducción en `public/i18n/en.json`: `npm run check:frontend` y `npm test` avisan si falta, y `npm run test:english:ux` revisa cada pantalla en inglés. Ver [idiomas del panel](docs/idiomas.md).

El panel también tiene regresión de navegador y accesibilidad: `npm run test:ux`, con Chromium y axe-core. Se ejecuta después de las pruebas del motor, contra una base aislada que el arnés reinicia. CI adjunta los resultados y las capturas. Consulta la [auditoría UX/UI](docs/ux-ui/audit.md) y su [cobertura de implementación, criterios y ejecución](docs/ux-ui/implementation.md).

Cada botón del panel se presiona con cada rol en `npm run test:buttons` (trabajo «Botones del panel» del CI): un recorrido que anota qué hace cada control, acepta cada diálogo y comprueba por área, en la base, que el botón hizo lo que dice. Ver la [auditoría de botones](docs/auditoria-botones.md), con sus hallazgos, su cobertura y la lista de lo que solo se prueba con servicios reales.

## IA con OpenRouter

El proveedor predeterminado es OpenRouter. Configura en el servidor (no en el prompt):

```dotenv
OPENROUTER_API_KEY=<tu clave de OpenRouter>
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
OPENROUTER_MODEL=openai/gpt-6-luna
OPENROUTER_SUMMARY_MODEL=openai/gpt-4.1-mini
OPENROUTER_TRANSCRIPTION_MODEL=google/gemini-3.5-flash-lite
```

`OPENAI_API_KEY` sigue funcionando como variable de compatibilidad; una clave existente de OpenRouter puede quedarse ahí. Las variables `OPENROUTER_*` tienen prioridad sobre las equivalentes `OPENAI_*`. Docker transmite la clave, la URL y los modelos al backend. Después de actualizar y configurar, ejecuta `docker compose up -d --build backend` para recrearlo con los nuevos valores. No basta reiniciar el proceso si cambió el entorno del contenedor.

Los modelos antiguos de cada bot, como `gpt-4.1-mini`, se envían como `openai/gpt-4.1-mini` sin modificar su configuración guardada. Para otros proveedores usa el ID completo de OpenRouter. El modelo del agente debe admitir JSON Schema: se solicita `provider.require_parameters=true` para evitar rutas que ignoren este formato. Los resúmenes usan el modelo de resumen; las notas de voz, si se habilitan, se envían como `input_audio` al modelo de audio, que debe aceptar su formato (WhatsApp suele enviar OGG/Opus).

**Modelo por omisión.** El asistente contesta con `openai/gpt-6-luna` (unas 4 veces más barato que `gpt-4.1-mini`), con `deepseek/deepseek-v4-flash-0731` de respaldo; los resúmenes siguen en `gpt-4.1-mini`. A GPT-6 se le pide no razonar salvo que el asistente tenga un *Esfuerzo de razonamiento*, y su respaldo no puede ser un `gpt-4`: OpenRouter lo salta. Cuentas y procedimiento en [escalar y modelos](docs/escalar-y-modelos.md).

**Modelos de respaldo.** `OPENROUTER_FALLBACK_MODELS=deepseek/deepseek-v4-flash-0731,google/gemini-3.5-flash-lite` (máximo 2) hace que OpenRouter pruebe el siguiente modelo si el principal falla, está saturado o rechaza la petición; cada asistente puede definir los suyos en *Instrucciones → Opciones avanzadas*. Los modelos de respaldo deben soportar salidas estructuradas (JSON Schema). El consumo se registra con el modelo que realmente respondió. El panel (**Sistema**) consulta el catálogo público de OpenRouter y avisa si algún modelo configurado (global, de respaldo o de un asistente) **ya no existe**, antes de que los clientes se queden sin respuestas.

**Elegir modelo con datos, no a ojo.** El modelo por defecto no se cambia sin medirlo. Las evaluaciones en vivo (`evals/`) están bloqueadas a propósito a `gpt-4.1-mini`, `deepseek/deepseek-v4-flash-0731` y `openai/gpt-6-luna` para controlar el gasto: probar otro modelo ahí exige primero revisar su precio en `evals/live-budget.mjs`. Mientras tanto, compara con un asistente duplicado que use el candidato (*Asistentes → Duplicar*), las mismas conversaciones en **Probar** y el costo y la latencia por respuesta en **Consumo de IA**. Procedimiento completo en [escalar y modelos](docs/escalar-y-modelos.md).

El servidor necesita acceso HTTPS a `openrouter.ai`, una clave válida y saldo. Los errores de autenticación, saldo o modelo se muestran sin devolver el cuerpo técnico ni fragmentos de la clave. Para mantener OpenAI directo, configura explícitamente `OPENROUTER_BASE_URL=https://api.openai.com/v1`, una clave de OpenAI y los modelos sin prefijo.

## Empresas que se registran solas (modo servicio)

Así funciona para vender el servicio sin que tú entres a configurar nada:

```
Internet ──HTTPS──> Caddy (app.tudominio.com)
                      └─> backend :3000   panel, registro, webhooks, tareas
                            ├─> PostgreSQL   BD "chatbot" (todo) + BD "evolution"
                            ├─> OpenRouter       tu clave; el gasto se registra por cuenta
                            └─> Evolution API :8080  (solo red interna, nunca expuesta)
                                  ├─ Redis
                                  └─ 1 instancia por canal de WhatsApp de cada empresa: "acc<id>_<aleatorio>"
```

1. **Registro** (`/#/registro`, enlazado desde el inicio de sesión): nombre, empresa, tipo de negocio, correo, contraseña y el captcha. Se crea su cuenta con ella como dueña y configura su verificación en dos pasos. Sin cobro en línea, la cuenta entra en **prueba** (`TRIAL_DAYS`, 14 por defecto). Con cobro en línea, la cuenta **espera su tarjeta**: al confirmar el correo la agrega en Mi plan y ahí empieza la prueba, sin cobro hasta que termina (ver [Cobro automático](#cobro-automático-stripe-y-mercado-pago)). Tú recibes un aviso (panel y `SUPERADMIN_EMAIL`).
2. **Confirmar correo**: le llega un enlace (48 h, un solo uso). Mientras no lo confirme puede configurar y probar todo, pero **no puede conectar WhatsApp** ni otros canales reales.
3. **Crea tu agente** (`/#/agentes/nuevo`), 3 pantallas (detalle en [docs/agent-creation.md](docs/agent-creation.md)):
   1. *Tu negocio*: nombre, tipo de negocio y de dónde aprende (su página web, un archivo o lo escribe); al pulsar *Siguiente* la IA lo lee y lo ordena. De su página web se toma también su **identidad**: logo, colores, trato y contacto, que revisa en el paso siguiente y cambia después en **Ajustes → Identidad**, donde también escribe los **lineamientos de su marca** (lo que siempre y lo que nunca debe aparecer en campañas, anuncios, fotos y videos).
   2. *Qué hará*: resolver dudas, agendar citas, tomar pedidos o solo tomar datos, ya elegido y ajustado según su **tipo de negocio** (trato, datos que pide, agenda), y **su horario** ya elegido (el que se leyó de su información o el típico de su negocio), que se cambia con un clic. Lo demás va plegado en *Personalizar (opcional)*. *Crear mi agente* lo crea apagado.
   3. *Pruébalo y conéctalo* (`/#/bot/:id/empezar`): el simulador y *Conectar mi WhatsApp* (el QR aparece en la misma pantalla; "Con mi número" queda como alternativa). **Al conectarse por primera vez, el agente se enciende solo** y la pantalla dice "¡Listo! Tu agente ya responde en tu WhatsApp". Ahí mismo, un botón por red social (por Zernio) conecta Instagram, Facebook, TikTok y más al mismo agente.
   `#/empezar` lleva siempre a lo que falta (y los enlaces viejos de Primeros pasos, `#/inicio`, también).
4. **Si su WhatsApp se desconecta** (teléfono sin internet, sesión cerrada) se le avisa en el panel y por correo con un enlace que abre directo el código para volver a vincularlo.
5. **Fin de la prueba**: 3 días antes se avisa a la empresa y a ti; al vencer la cuenta queda **en pausa**: puede entrar al panel, pero el bot no responde ni salen mensajes. Con cobro en línea, los correos llevan el enlace para pagar y la cuenta se reactiva sola al pagar. Sin cobro en línea, tú, en **Cuentas**, pulsas **Activar plan** (o **Extender prueba**) y `SUPPORT_CONTACT` es lo que ven para contratar.

**Resúmenes y respuestas del cliente.** El asistente guarda las respuestas clave del prompt en el contacto y la conversación, con referencia al mensaje original. Al cerrar, completar el objetivo o transferir a una persona se genera un resumen consultable. En **Conversaciones**, el botón *Generar/Actualizar resumen* lo obtiene en cualquier momento. Los datos se actualizan en una transacción y PostgreSQL impide mezclar cuentas, canales y contactos. Consulta [el esquema y las reglas de almacenamiento](docs/data-storage.md).

**Usuarios y permisos por perfil (subcuentas).** Un perfil de negocio corresponde a una cuenta existente: conserva sus asistentes, hasta cuatro WhatsApps, conversaciones, contactos, agenda, automatizaciones, consumo y registros. No se duplican datos al presentar la cuenta como perfil.

| Nivel | Alcance |
| --- | --- |
| Maestro (`superadmin`) | Todos los perfiles; crea perfiles, asigna usuarios y concede acceso global. |
| Administrador del perfil (`admin`) | Gestiona el perfil asignado y sus usuarios; no puede cambiar de perfil ni conceder acceso maestro. |
| Operador del perfil (`agent`) | Conversaciones, contactos, agenda y notificaciones de su perfil. |

En **Configuración → Perfiles**, el maestro crea el perfil con su tipo de negocio (así «Crear agente» ya propone las preguntas y reglas de su giro) e invita a su dueño (elige su contraseña al aceptar y queda como dueño). En **Usuarios y permisos**, selecciona el perfil de cada usuario o concede acceso maestro. Si el correo no sale (por ejemplo, con nip.io o sin correo configurado), el panel le da a la cuenta maestra el enlace de acceso para copiarlo o mandarlo por WhatsApp; es personal, de un solo uso y vence en 7 días. El servidor necesita una dirección pública (dominio o nip.io) para que el enlace abra fuera de él. **Accesos** (en cada tarjeta de Clientes y en cada renglón de Perfiles) es la ventana de quién entra a ese cliente: da acceso a varias personas, como administrador (todo el cliente) u operador (solo las conversaciones que le asignen y la agenda); manda un enlace nuevo, cancela una invitación y quita o devuelve el acceso (al quitarlo, sus sesiones se cierran al momento). El primer administrador queda como dueño, y al dueño no se le quita el acceso sin antes pasar la cuenta a otro. Código en `public/js/profile-access.js`; que nadie vea lo de otro cliente lo recorre `test/isolation.test.ts` en todas las rutas del panel. Si dos perfiles se llaman igual, las listas muestran debajo su dueño o su fecha de creación. Cada usuario tiene un único perfil; varios usuarios pueden compartirlo. La reasignación se aplica a las sesiones ya abiertas en la siguiente petición y retira al usuario como propietario del perfil anterior para evitar sus alertas. Las rutas y las APIs conservan `account_id` por compatibilidad.

**Clientes (cuenta maestra).** La primera entrada del menú, **Clientes**, muestra una tarjeta por perfil con su nombre y sus cifras de hoy o de los últimos 7, 30 o 90 días: conversaciones nuevas (y su variación), respuestas del asistente, chats que esperan a una persona, citas, cotizaciones, ventas por moneda, última actividad y costo de IA. Conversaciones, respuestas, citas y costo de IA se cuentan igual que en los Reportes de cada perfil: días completos en la zona horaria del negocio, sin las pruebas del simulador. Con **Nuevo cliente**, también en el selector de perfiles, se crea uno solo con su nombre; el acceso de su dueño y de su equipo se le puede dar después con **Accesos**. Si ya hay un perfil con ese nombre, pregunta antes de crear otro. La API es `GET /api/accounts/stats?range=today|7|30|90` (solo maestro; código en `src/accounts/stats.ts` y `public/js/clients.js`). El plan, los límites y borrar un perfil siguen en **Ajustes → Perfiles de negocio**.

**Cambiar de perfil (cuenta maestra).** Arriba del menú lateral está el perfil en el que estás; al tocarlo se abre una búsqueda (sin importar acentos ni mayúsculas) con «Todos los perfiles» y los últimos cinco que abriste primero. Flechas e Intro para elegir, Escape para cerrar. Mientras estás dentro de un negocio, un aviso amarillo arriba de cada pantalla dice cuál es, con «Cambiar de perfil» y «Ver todos los perfiles». Cada entrada a un perfil queda en la bitácora de seguridad como «La cuenta maestra entró a este perfil» (una vez por persona y perfil cada media hora). La anota el servidor en cualquier petición del maestro que traiga `account_id`, aunque no pase por el selector: la ves en **Sistema → Seguridad** y los administradores de ese negocio en su **Actividad de seguridad**. La API es `POST /api/accounts/:id/switch` (solo maestro).

La migración `009_master_access.sql` asigna una sola vez acceso maestro al usuario existente y verificado **diegoa.trevio@gmail.com**, conservando su contraseña. Si ese usuario aún no existe o su correo no está confirmado, no lo crea ni le concede acceso. Después de registrar y verificar el correo, el operador del servidor puede ejecutar:

```bash
npm run user:master -- diegoa.trevio@gmail.com
```

En una imagen de producción ya compilada: `docker compose exec backend node dist/cli/grant-master.js diegoa.trevio@gmail.com`. El comando usa la base de datos configurada y no cambia la contraseña. El registro público nunca concede acceso maestro por el correo enviado.

**Conectar WhatsApp (QR).** Se conecta en la pantalla **Prueba tu agente y conéctalo** (`#/empezar`) o en **Agentes → tu agente → Conexiones**. Mientras el número no esté conectado, un aviso amarillo en las demás pantallas lleva a conectarlo (o a reconectar el que se cayó); no aparece en las pantallas donde ya se está conectando. La conexión muestra el QR (o el código "Con mi número"), confirma la conexión, permite enviar un mensaje de prueba y desvincular para conectar otro número.

**Navegación y perfiles.** El menú agrupa todas las herramientas en cuatro apartados: Asistentes y conexiones, Conversaciones, Operación y Configuración. En *Asistentes y conexiones → WhatsApp y otros canales*, cada cuenta puede crear hasta **cuatro perfiles de WhatsApp**, cada uno con instancia, QR y webhook propios. Cada perfil elige un asistente de su misma cuenta; varios perfiles pueden compartirlo. *Ver QR* abre la vinculación del teléfono elegido. Las conversaciones siguen separadas por canal. Desactivar o desconectar un perfil conserva su lugar; eliminarlo libera uno y elimina sus conversaciones. Los otros tipos de canal no consumen estos lugares. Las cuentas que ya tengan más de cuatro conservan sus perfiles, pero no pueden crear otros hasta quedar por debajo del límite.

**WhatsApp por empresa, aislado.** Todas las empresas comparten tu servidor de Evolution, pero cada canal tiene su propia instancia (su sesión de WhatsApp, su QR, su webhook secreto). El nombre de la instancia lo genera el servidor y el cliente **no puede** cambiarlo, ni apuntar su canal a otro servidor de Evolution, ni ver tu `EVOLUTION_API_KEY`. Solo el superadministrador puede asignar a un canal otro servidor de Evolution (útil para repartir clientes grandes) y, en ese caso, debe darle su propia llave: la llave global nunca se envía a otra URL. Al borrar un canal o una cuenta, su instancia se cierra y se elimina de Evolution.

**Gasto de IA por cuenta.** Cada llamada a la IA vía OpenRouter (respuestas, resúmenes y notas de voz) guarda el costo en USD reportado por OpenRouter; si no lo reporta, lo estima con la tabla de precios (**Consumo de IA → Precios por modelo**, editable; verifica en openrouter.ai/models). Tú ves el gasto del mes por cuenta en **Cuentas** y **Consumo de IA**; cada empresa ve el suyo (por día, por tipo y costo promedio por conversación). No hay límite: con `AI_ALERT_USD_PER_ACCOUNT` recibes un aviso cuando una cuenta lo supera en el mes.

**Para producción:**

- Correo saliente con **Resend** (recomendado): crea una llave en resend.com → API Keys y ponla en `RESEND_API_KEY`; da de alta tu dominio en resend.com → Domains y publica en tu DNS los registros que te da (DKIM en `resend._domainkey`, SPF y MX en `send.`) más un DMARC (`_dmarc`, mínimo `v=DMARC1; p=none;`). `MAIL_FROM` debe ser de ese dominio. En **Sistema → Correo saliente** ves si cada registro está bien, si Resend ya verificó el dominio, y puedes mandarte un correo de prueba.
- ¿Otro proveedor? `SMTP_URL` (tu hosting, Amazon SES, SendGrid, Brevo…) manda sobre `RESEND_API_KEY`. Sin correo, los mensajes solo quedan en **Registros**; en ese caso usa `SIGNUP_REQUIRE_EMAIL=false` o nadie podrá conectar WhatsApp.
- Servidor recomendado para empezar: 4 vCPU / 8 GB. Cada sesión de WhatsApp vive en Evolution; vigila su memoria (`docker stats`) conforme crecen las empresas.
- **Respaldos y restauración**: conservar las bases `chatbot` y `evolution`, archivos y sesiones. Consulta la [revisión inicial de producción y herramientas de respaldo](docs/production-review.md). Sin las sesiones de Evolution las empresas podrían necesitar volver a escanear sus QR; sin `uploads` se perderían fotos referenciadas en la base.
- Evolution ya viene fijado a una versión verificada. Antes de cambiarla, pruébala con `scripts/evolution-compat.sh <imagen>` y aplícala con `./riverrun update` ([docs/evolution-api.md](docs/evolution-api.md)).
- Evolution conecta WhatsApp como "dispositivo vinculado" (no es la API oficial de Meta). El registro lo advierte: las campañas masivas a números que no te escribieron pueden provocar el bloqueo del número.
- Para cerrar el registro: `SIGNUP_ENABLED=false` (puedes seguir creando cuentas a mano en **Cuentas**).

## Cuentas, usuarios y roles

| Rol | Qué puede hacer |
|---|---|
| **Superadministrador** | Todo, en todas las cuentas. Crea cuentas (e invita a su dueño), las activa/desactiva o elimina, activa planes, pausa o extiende pruebas y ve el gasto de IA de todas. Tiene un selector de cuenta en el menú para trabajar dentro de una o ver todas. |
| **Administrador** | Todo dentro de su cuenta: chatbots, canales, usuarios, conversaciones y registros. |
| **Agente** | Solo conversaciones de su cuenta: verlas, tomarlas, responder, devolverlas al bot y editar datos del cliente. No ve la configuración ni credenciales. |

**Invitar al equipo:** en **Mi equipo → Invitar a tu equipo** el administrador escribe el correo y el rol (operador o administrador). La persona recibe un enlace (7 días, un solo uso; «Reenviar» manda uno nuevo y anula el anterior, «Cancelar» lo anula) para unirse eligiendo su propia contraseña o entrando con Google, acepta los términos (queda la constancia) y entra directo a esa cuenta, aunque el registro público esté cerrado. Las invitaciones pendientes cuentan para el límite de usuarios del plan, que se vuelve a revisar al aceptar. Un correo que ya tiene cuenta en la plataforma no se puede invitar (cada correo pertenece a una sola cuenta). Nadie escribe la contraseña de otro: a todo el equipo se le invita. Las invitaciones de administrador (crearlas, reenviarlas o cancelarlas) son del dueño de la cuenta. Cada quien cambia su correo en **Mi perfil**, con su contraseña actual, y el cambio se aplica al abrir el enlace que llega al correo nuevo.

**Verificación en dos pasos (obligatoria):** todos entran con su contraseña y el código de 6 dígitos de una app de autenticación; la primera vez el panel guía la configuración (QR o clave) y entrega 10 códigos de recuperación. «Recordar este dispositivo 30 días» salta el código en ese navegador (nunca para el superadministrador). Las acciones delicadas (contraseña, plan y tarjeta, llaves de API, webhooks, exportar o borrar la cuenta…) piden el código otra vez si pasaron más de 15 minutos. **Mi perfil → Verificación en dos pasos** cambia de app, genera códigos nuevos y olvida dispositivos; **Equipo → Restablecer 2FA** ayuda a quien perdió el teléfono. Contraseñas de 12 caracteres como mínimo y que no estén filtradas. Qué cambió y cómo se prueba: [docs/seguridad.md](docs/seguridad.md#etapa-2a-lo-que-se-corrigió); recuperar el acceso: [docs/produccion.md](docs/produccion.md#recuperar-el-acceso).

**Sesiones:** cada inicio de sesión queda registrado. **Cerrar sesión** la invalida en el servidor: una copia de la cookie ya no sirve. En **Mi perfil → Sesiones abiertas** cada persona ve dónde está abierta su cuenta (navegador, sistema, parte de la IP, cuándo empezó y cuándo se usó por última vez) y puede cerrar una o **todas las demás**. Al cambiar una contraseña (también al restablecerla por correo o cuando un administrador la cambia), las demás sesiones abiertas de ese usuario se cierran. Desactivar un usuario o cambiarle el correo cierra todas sus sesiones y le quita el acceso al instante; cambiarle el rol cierra sus sesiones (vuelve a entrar con sus permisos nuevos) y un cambio de cuenta aplica al momento en sus sesiones abiertas. Una sesión se cierra tras 12 horas sin usar el panel y dura 7 días como máximo (30 minutos y 12 horas para el superadministrador). Las sesiones vencidas o cerradas se borran a los 30 días. Cualquiera puede recuperar su contraseña con **¿Olvidaste tu contraseña?** (enlace por correo de 1 hora y un solo uso).

*Desactivar* una cuenta le quita todo acceso; *pausarla* (o que venza su prueba) le deja el panel pero detiene el bot y los envíos.

## Copiloto: pedirle al panel que haga las cosas

El **Copiloto** es un panel lateral (botón en el menú, o Ctrl/⌘ + .) donde administradores y agentes escriben qué quieren y la IA lo hace con sus mismos permisos: etiquetar y editar contactos, pendientes, conversaciones, mensajes, citas, oportunidades, cobros, cotizaciones y estadísticas; y, para administradores, las instrucciones y ajustes del agente, su conocimiento, el horario, flujos del lienzo con IA, reglas, secuencias y campañas. Sabe qué página está abierta («este contacto»).

- **Lo reversible** se aplica al momento y su tarjeta trae **Deshacer** (7 días; no pisa lo que alguien cambió después). **Lo que llega a clientes o no se puede deshacer** (mensajes, cobros, publicar, lanzar, cancelar, borrar) queda como propuesta y solo se ejecuta con **Confirmar**, con los datos que se vieron. **Cambiar esto** en una tarjeta pide un cambio sobre esa acción.
- Cada herramienta llama a las mismas rutas del panel con la sesión de quien pide: mismos permisos, validaciones, límites y registros (origen `copilot`). Lo que escriben los clientes se trata como dato, no como instrucción: tras leerlo, los cambios fuera de lo que se está viendo y los de configuración se confirman.
- **Encendido:** viene encendido en todas las cuentas; el superadministrador lo apaga cuenta por cuenta en **Cuentas** (casilla «Copiloto»). `COPILOT_ENABLED=false` lo apaga en toda la plataforma.
- **Modelo y costo:** `OPENROUTER_COPILOT_MODEL` (por defecto `deepseek/deepseek-v4.1-flash-1017`, el que pasó la prueba con la IA real; debe saber usar herramientas) y `OPENROUTER_COPILOT_FALLBACK_MODELS`. Se cobra del presupuesto de IA de la cuenta (tipo «Copiloto» en Consumo) y no arranca si el presupuesto va arriba del 80 %, para no dejar sin IA al agente de los clientes. Límites por pedido, por usuario y por cuenta en las variables `COPILOT_*` (ver `.env.example`), con un tope de gasto de 3 USD por cuenta en 24 horas (`COPILOT_ACCOUNT_USD_PER_DAY`).
- Diseño, catálogo de herramientas y seguridad: [docs/copiloto.md](docs/copiloto.md).
- **Asistentes de IA externos (MCP)**: Grok Bot u otro asistente que acepte servidores MCP puede consultar la cuenta y pedir cambios (lo delicado siempre con aprobación) con una llave que un administrador crea en Integraciones → Asistentes de IA. Se conecta con inicio de sesión (OAuth) o con llave; cómo conectarlo y qué puede ver: [docs/mcp.md](docs/mcp.md). Equipo de bots (Jefe, Inventario, Diseñador, Marketing), sus textos y rutinas por webhook: [docs/grok-bot.md](docs/grok-bot.md).

## Primeros pasos en el panel

1. **Cuentas** (superadministrador): crea la cuenta del cliente y, opcionalmente, invita a su dueño (elige su contraseña al aceptar).
2. **Agentes → + Crear agente** abre **Crea tu agente**, 3 pantallas: tu negocio y de dónde aprende → qué hará (ya elegido según el tipo de negocio, con lo demás plegado en *Personalizar*) → pruébalo y conéctalo. Al conectar su WhatsApp por primera vez el agente **se enciende solo** ([docs/agent-creation.md](docs/agent-creation.md)). Después, cada agente se ajusta en cuatro secciones:
   - **Instrucciones**: escribe cómo debe atender, qué debe preguntar y cuál es su objetivo. Con el agente ya creado, lo primero es pedir el cambio en palabras («¿Qué quieres cambiar en cómo atiende?»); el texto completo está en **Ver o editar las instrucciones completas**. El estilo y las opciones avanzadas quedan plegados.
   - **Conocimiento**: **Enséñale a tu agente** recibe todo en el mismo lugar: hasta 10 archivos a la vez (PDF, Word, Excel, PowerPoint, fotos, CSV o texto), enlaces (tu página o un Google Sheets compartido) o lo que escribas. Lo ordena en secciones, tú lo revisas y lo guardas de una vez; avisa si dos fuentes dan precios distintos o si un Excel trae columnas de costo o proveedor. En **De dónde aprendió** está cada fuente: volver a subir un archivo con el mismo nombre reemplaza solo lo suyo, y **Quitar** borra todo lo que aprendió de ahí. **Le falta saber** pide lo que casi todos preguntan y aún no está. Solo se usa lo que está en la fuente (no inventa) y las páginas internas están bloqueadas. Detalles: [docs/ensenar-con-archivos.md](docs/ensenar-con-archivos.md).
   - **Fotos y archivos**: sube fotos, videos (MP4, MOV, WEBM), documentos (PDF, Word, Excel, PowerPoint, CSV, TXT) o audio y explica cuándo enviarlos; la IA los elige por contexto igual que las fotos y el cliente los recibe como archivo (en WhatsApp, Telegram, Messenger, Instagram, redes por Zernio, chat web y correo; donde un canal no admite archivos llega un enlace firmado). Las reglas de envío son opcionales. Fotos hasta 5 MB; lo demás hasta 16 MB.
   - **Probar**: conversa como un cliente y revisa los datos guardados automáticamente. Los detalles técnicos de cada respuesta quedan plegados. Funciona aunque el asistente esté apagado.
   La ficha de cada agente tiene una sola fila de secciones (**Instrucciones · Información · Fotos y archivos · Probar · Conexiones · Más ajustes**), un interruptor **Encendido / En pausa** y, mientras falte algo, los pasos **Para empezar a atender**. **Guardar cambios** aplica de inmediato; cada guardado queda en **Opciones avanzadas → Historial de versiones** para volver atrás (ver [docs/agent-versions-and-tests.md](docs/agent-versions-and-tests.md)).
   Quien administra su propia cuenta ve un **menú simple** (Conversaciones, Mi asistente, Probar mi asistente, Agenda, Ajustes y Notificaciones); el resto vive en **Ajustes** o en «☰ Mostrar todas las opciones». Facebook, Instagram y las demás redes (X, Telegram, Bluesky, Reddit, WhatsApp Business por Zernio) se conectan en **Conexiones** del agente.
3. Para más teléfonos u otras redes: **Agentes → tu agente → Conexiones**, elige la plataforma y sigue las instrucciones de conexión (abajo).
4. Para pausarlo o encenderlo a mano: el interruptor **Encendido / En pausa** de la ficha del agente. Hacerlo a mano quita el encendido automático.

No hay que crear campos para guardar las respuestas. Por ejemplo, si las instrucciones dicen «pregunta la dirección para entregar» y el cliente responde «Av. Reforma 25», el asistente propone guardar `direccion: Av. Reforma 25` y el backend verifica que ese valor aparezca en un mensaje del cliente. Los datos se ven en la ficha de la conversación y en **Probar**; se reutilizan para evitar preguntas repetidas y se actualizan cuando el cliente los corrige. Nombre, correo y teléfono se normalizan y validan. Los campos de configuraciones anteriores siguen siendo compatibles.

Cada ajuste del panel indica si está **✓ Garantizado** (el sistema lo revisa antes de enviar y, si no se cumple, corrige la respuesta o pide otra) o si es una **Guía** para la IA (la sigue casi siempre; compruébalo en Probar):

| Garantizado por el sistema | Guía para la IA |
|---|---|
| No inventar precios, cantidades, teléfonos, correos ni enlaces · mensaje de respaldo · qué hacer si falta un dato | Instrucciones y tono |
| Trato tú/usted · largo de las respuestas · emojis · número y tamaño de mensajes | Cuándo pasar con una persona (situaciones) |
| Temas prohibidos (no los saca por su cuenta) · frases prohibidas | Reglas de tu negocio (texto libre) · de qué puede hablar |
| Palabras que pasan con una persona · callarse si contesta el equipo | Cuándo mandar fotos |
| Fotos solo del catálogo, sin repetir, con máximo por respuesta | Recorrido de la conversación |
| Datos del cliente con formato válido · agenda solo con horarios reales | |
| Recorrido: el objetivo solo cuenta con los datos "importantes" · acción al cumplirlo (pasar a una persona o avisar), una vez | |

**Reglas generales del agente.** Todo asistente sigue las mismas reglas de seguridad y conversación, aplique o no el negocio: emergencias pasan a una persona con un mensaje fijo, los contestadores no se contestan, los bucles se pausan, los datos sensibles no se guardan y lo que el asistente promete le llega al equipo. Qué se garantiza, qué depende del modelo y cómo se prueba: [docs/agente.md](docs/agente.md).

**Recorrido de la conversación** (Opciones avanzadas): objetivo, etapas y qué hacer al cumplirlo. En cada turno la IA indica en qué etapa queda y si se cumplió el objetivo; el sistema lo guarda y se lo recuerda en el siguiente turno, junto con los datos importantes que faltan, para que no repita etapas ni preguntas. El objetivo se acepta solo si ya están todos los datos marcados como "Importante". Cuando se marca (una sola vez por recorrido) el sistema, en este orden: envía las fotos de objetivo, **genera el resumen y el análisis**, **pasa la conversación a una persona** o **avisa al equipo** (según lo elegido) —el aviso del panel y de WhatsApp lleva el resumen, los datos confirmados y los pendientes— y dispara las reglas «Se cumple el objetivo» (con el reporte ya listo, por ejemplo para `Enviar reporte`) y los webhooks `goal.completed` / `conversation.handoff`, que incluyen resumen, análisis y datos. Cada cambio de etapa dispara la regla «El recorrido llega a una etapa» (una etapa concreta o cualquiera) y envía las fotos de esa etapa. Las fotos que no cupieron en la respuesta o que la plataforma rechazó se reintentan solas (ver `docs/image-delivery.md`). La etapa y el objetivo se ven en cada conversación; al cerrarla y que el cliente vuelva a escribir, el recorrido empieza de nuevo (también las fotos «una sola vez»). El asistente conoce el horario de atención y la zona horaria de **Horario y ajustes** (sabe si en este momento está abierto).

Consejo: si una regla del negocio tiene cifra (precio, descuento, anticipo), escríbela también en **Conocimiento**; así queda garantizada por la verificación de datos.

Para ver un ejemplo completo: `npm run seed:demo` (o `docker compose exec backend node dist/cli/seed-demo.js`) crea la cuenta "Demo" con un chatbot de hotel y un canal de chat web.

## Conectar cada plataforma

| Plataforma | Qué necesitas | Cómo se conecta |
|---|---|---|
| **WhatsApp** | Un teléfono con WhatsApp (normal o Business) | Al abrir el canal (o al pulsar **Conectar mi WhatsApp** en la pantalla de crear el agente) el código **aparece solo** y se renueva solo, con cuenta regresiva: **Escanear código QR** es la opción inicial en todos los dispositivos; como alternativa, **Con mi número**: escribe tu número, recibes un código de 8 letras y en WhatsApp → Dispositivos vinculados → *Vincular con el número de teléfono* lo tecleas. El panel detecta la conexión y muestra "Conectado como …". Dos pestañas reutilizan el QR vigente sin reiniciar la vinculación. Si Evolution responde sin código durante un tiempo, se comprueba otra vez el estado antes de recuperar una instancia trabada; los fallos de autorización o de API se muestran como errores, sin eliminar la sesión. |
| **Telegram** | Un bot creado con **@BotFather** | Pega el token, guarda y pulsa **Conectar con Telegram**: se valida el token y se registra el webhook con un secreto (los mensajes sin ese secreto se rechazan). Solo chats privados. |
| **Facebook e Instagram (botón)** | Ser administrador de la página; Instagram profesional vinculado a ella | **Conectar con Facebook**: inicia sesión, elige páginas e Instagram y el agente. Requiere que la plataforma tenga su app de Meta (ver arriba). |
| **Messenger (manual)** | Una app en Meta for Developers con el producto Messenger y una página de Facebook | Pega el token de la página y la clave secreta de la app. En la app de Meta configura el webhook con la **URL** y el **token de verificación** que muestra el panel, suscrito a `messages`, `messaging_postbacks` y `message_echoes`. Pulsa **Verificar y suscribir la página**. |
| **Instagram** | Cuenta profesional de Instagram vinculada a la página, en la misma app de Meta | Igual que Messenger, en la sección Instagram de la app. |
| **Chat web** | Nada | Personaliza título, color, bienvenida y hasta 5 preguntas rápidas que el visitante toca para empezar (un chat nuevo ya trae tres: precios, horario y hablar con una persona). En el celular se abre a pantalla completa; copia el código `<script …>` en el sitio del cliente. Opcional: limita los dominios que pueden insertarlo. Hay una **vista previa** en el panel. |

Detalles por plataforma:

- Si alguien del equipo responde **directamente** desde WhatsApp o desde la bandeja de la página de Facebook/Instagram, el bot se pausa en esa conversación.
- El formato `*negritas*` se usa en WhatsApp; en las demás plataformas se envía como texto plano.
- Messenger e Instagram descargan las imágenes desde una URL pública firmada (`/media/…`), por eso necesitan HTTPS.
- Los avisos de transferencia al encargado salen siempre por un WhatsApp activo de la cuenta, aunque la conversación sea de otra plataforma.
- Un canal **sin chatbot** asignado guarda los mensajes pero no responde; al asignarle uno, empieza a atender.

## Automatización

Menú **Automatización** (administradores). Todo corre sobre tareas programadas guardadas en PostgreSQL, así que sobreviven a reinicios del servidor.

### Lienzo de flujos (como una pizarra)

**Automatización → Lienzo** (la pestaña por omisión) dibuja un flujo completo sin formularios: inicio (cuándo empieza), mensajes con texto, foto o archivo y hasta 3 botones de respuesta y 2 de enlace, esperas y acciones (etiqueta, pasar con una persona, avisar al equipo, empezar otro flujo, terminar), unidos con líneas. Notas, títulos y fotos de referencia viven solo en el lienzo. Se guarda solo (con número de revisión: dos pestañas no se pisan), tiene deshacer, plantillas, vista previa tipo WhatsApp y, en el teléfono, una vista de lista con hoja inferior.

Al **publicar**, el servidor lo compila (`src/automation/flow-board.ts`, sin base de datos y con pruebas) y en una sola transacción crea o actualiza: una **regla** con el disparador, sus condiciones y las acciones previas al primer mensaje, que inicia el **flujo principal**; y un **flujo (secuencia)** por cada rama de botón. Un botón unido a lo que sigue en la misma línea es «seguir ya»; unido a otro mensaje, «empezar esa rama»; a una acción, esa acción; sin línea, «terminar». Volver a publicar actualiza los mismos (`published_map`; el flujo principal con una clave fija, así que cambiar su primer mensaje no saca a quien va a medio flujo) y borra las ramas que se quitaron; mover tarjetas no cuenta como cambio por publicar (`published_hash`). Pausar desactiva la regla y sus flujos; borrar el lienzo borra lo que publicó. Un mensaje con botones que «espera a que elija» sin una Espera después le da al cliente un día para elegir (lo siguiente sale al elegir). Un flujo que empezó el cliente (escribió una palabra, es nuevo o tocó un botón) le contesta lo que pidió: mientras haya escrito en las últimas 24 h no pide el consentimiento de promociones (`sequence_enrollments.started_by_customer`; el pie de baja sí va). Lo que inicia el equipo, una campaña u otro disparador sigue pidiéndolo. Las reglas y flujos que salieron de un lienzo llevan `board_id` y el panel avisa que se editan desde ahí.

Desde el lienzo, **Instrucciones del agente** edita por párrafos el texto «Cómo debe atender» del agente (cambiar, quitar, agregar u ordenar, con vista antes/después) y lo aplica con `/api/chatbots/:id/version-apply`, así que queda en su historial de versiones.

**Con IA.** En la lista de lienzos se escribe la idea («cuando escriban PROMO, manda la promo con Apartar y Ver precios…») o se sube una foto (un dibujo, un pizarrón, una captura de Miro o un volante; también se pega con Ctrl+V o se arrastra) y se arma el lienzo completo; dentro del lienzo, **Cambiar con IA** aplica un cambio pedido en palabras, con un solo paso de deshacer. `POST /api/flow-boards/ai` (formulario: `idea`, `file` opcional, `board` y `name` al cambiar uno abierto) no guarda nada: la IA (`src/automation/flow-ai.ts`, modelo `OPENROUTER_MODEL`, salida estructurada) describe el flujo como bloques con sus conexiones; el servidor lo convierte sin IA en un lienzo válido, conserva lo que no se pidió cambiar (posición, fotos, condiciones del inicio, notas), lo revisa con el mismo compilador y, si quedó algo que no se puede publicar, le pide una sola corrección. Usa el nombre del negocio y la información de su agente para escribir datos reales; lo que falte queda entre corchetes (`[precio]`), que impide publicar hasta llenarlo, y la foto que haga falta queda como aviso en la tarjeta. Si la imagen es para los clientes (un volante), se guarda en los archivos y va en el mensaje. **Cambiar las instrucciones del agente** también se pide en palabras («quita lo de envíos gratis y agrega que los domingos cerramos»), en el lienzo y en la pestaña Instrucciones del agente: `POST /api/chatbots/:id/prompt-edit` (`src/agent-prompt-edit.ts`) recibe el texto en renglones numerados y la IA solo devuelve operaciones (quitar, sustituir o agregar renglones), que se aplican tal cual: lo demás queda idéntico. El panel muestra el antes y el después; al aplicarlo usa el guardado de siempre y se puede deshacer. Ambas usan el presupuesto de IA de la cuenta (`flow_ai`, `prompt_edit` en Consumo) y un límite de 60 por hora por cuenta.

### Reglas: "cuando pase X, si se cumple Y, haz Z"

| Cuándo (disparador) | Solo si (condiciones) | Hacer (acciones) |
|---|---|---|
| El cliente escribe (palabras clave, frase exacta, texto o cualquier mensaje; opcional: solo el primer mensaje) | Canal | Enviar mensaje o foto (con espera opcional) |
| Cliente nuevo | Dentro/fuera del horario del negocio | Alertar al equipo (panel + WhatsApp) |
| **Intención detectada por la IA** ("quiere cotizar", "queja"… las defines tú) | Tiene / no tiene etiqueta | Agregar / quitar etiqueta |
| Se guarda un dato (p. ej. correo) | Dato del cliente presente, vacío, igual o que contiene | Guardar un dato |
| Se agrega una etiqueta | Estado de la conversación (bot, persona, cerrada) | Pasar a una persona / devolver al bot / cerrar |
| **No responde en X minutos** (seguimiento automático, una sola vez por silencio) | | Iniciar / detener secuencias |
| Pasa a una persona | | **Webhook** a otro sistema (n8n, Zapier, CRM), firmado con `X-Signature` |
| Cita agendada / cancelada | | |
| Se da de baja | Asistente activo / en pausa | Pausar al asistente (con reactivación opcional en N horas) / activarlo |
| Se cumple el objetivo | | **Enviar reporte de la conversación** (resumen, análisis y datos; panel, correo y WhatsApp) |
| **El recorrido llega a una etapa** (una concreta o cualquiera) | | Asignar a alguien del equipo (por turnos) |
| El asistente se desactiva | | |

- **Dar seguimiento con IA** (acción): la IA escribe un mensaje corto que retoma lo que el cliente quería, con su conversación y la información del negocio (`src/automation/follow-up-ai.ts`), y opcionalmente una indicación («pregunta si pudo revisar la cotización»). Se revisa como cualquier respuesta: si trae un precio, enlace, teléfono o algo que el negocio no dijo, no sale; en su lugar sale el **mensaje de respaldo** de la regla, si tiene uno. Si la IA ve que el cliente se despidió o dijo que no le interesa, no escribe. Con «No responde en X minutos» se repite con la misma espera hasta el **máximo de seguimientos sin respuesta** (1 a 5, por omisión 2); si el cliente contesta, el conteo vuelve a empezar. Sale por el envío de siempre (bajas, conversación con una persona, ventana de 24 h de Meta y Zernio) y su costo cuenta en Consumo como `follow_up`. En correo no hay ventana de 24 h.
- **Plantillas rápidas:** bienvenida, fuera de horario, palabra urgente → alerta, seguimiento, seguimiento con IA, queja → persona, listo para comprar → ventas, correo → CRM, palabra → pausar / activar al asistente, agradecer cita, objetivo cumplido → reporte al equipo, objetivo cumplido → resumen a tu app, marcada por el equipo (etiqueta) → conversación completa a tu app.
- **Probar palabras:** escribe un mensaje de ejemplo y ve qué reglas se activarían (sí o no, con el motivo), sin IA y sin enviar nada.
- **Detener la IA:** una regla puede impedir que la IA responda el mensaje que la disparó.
- **Variables en los textos.** Debajo de cada mensaje, **Variables (clic para insertar)** muestra las que aplican ahí (en una regla, según su disparador) y cada una se inserta donde está el cursor. Una variable que no aplica queda vacía; en una plantilla oficial de WhatsApp, el envío no sale si una de sus variables queda vacía.
  - **Del cliente:** `{{nombre}}`, `{{nombre_completo}}`, `{{cliente}}`, `{{telefono}}`, `{{negocio}}`, `{{canal}}`, `{{link}}`, `{{fecha_hoy}}` (en la zona del negocio), `{{asesor}}` (la persona asignada a la conversación), `{{dato.CLAVE}}` (cualquier dato guardado) y `{{campo.CLAVE}}` (un dato de **Datos de tus clientes**, con su formato: una fecha como «3 de noviembre de 1990»).
  - **Cobros y citas:** `{{saldo}}` (lo pendiente del cliente, por moneda), `{{pagos_pendientes}}`, y `{{proxima_cita.fecha}}`, `{{proxima_cita.hora}}` y `{{proxima_cita.servicio}}` (su próxima cita confirmada).
  - **Del evento:** `{{mensaje}}` (lo que escribió el cliente); `{{cita.servicio}}`, `{{cita.fecha}}`, `{{cita.hora}}`, `{{cita.lugar}}`, `{{cita.tipo}}`, `{{cita.persona}}` y `{{cita.enlace}}` en las citas; `{{pago.*}}` en las reglas de pagos; `{{cotizacion.folio}}`, `{{cotizacion.total}}` y `{{cotizacion.vigencia}}` en las de cotizaciones. Un mensaje con espera guarda las variables del evento para cuando sale.

### Activadores y desactivadores del asistente

Pestaña **Activación** de cada asistente. Lo aplica el sistema (no la IA), por conversación:

- **Cuándo empieza a responder:** siempre, o **solo después de que el cliente escriba una palabra de activación** ("info", "hola asistente"…). Las mismas palabras lo **reactivan** si está en pausa.
- **Cuándo se apaga:** si el cliente escribe ciertas palabras ("ya no", "gracias, es todo"), al **cumplirse el objetivo**, al **agendar una cita** o cuando el cliente **ya dio todos los datos elegidos** (p. ej. nombre y teléfono: responde ese mensaje y después se apaga).
- **Qué pasa al apagarse:** pausa en silencio, pasar a una persona (con aviso al equipo) o cerrar la conversación; mensaje opcional; reactivación automática tras N horas (0 = solo con palabra, regla o el botón **Reactivar asistente** de la conversación).
- **Cómo probarlo:** el **probador de palabras** (en la misma pestaña) dice, sin IA, si el asistente respondería y qué reglas se dispararían; el **Simulador** muestra en cada mensaje "Qué se activó" y el estado del asistente.

### Flujos (mensajes programados, con botones)

- Serie de mensajes con espera entre ellos (minutos, horas o días) y hora del día opcional ("1 día después a las 10:00" = al día siguiente a las 10:00). Ej.: 3 mensajes con un día de separación.
- Cada paso puede tener condiciones propias.
- **Botones** (`src/automation/buttons.ts`): hasta 3 de respuesta y 2 de enlace por mensaje. Cada botón de respuesta hace algo al tocarlo: seguir ya con el mensaje siguiente, terminar el flujo, empezar otro flujo, poner una etiqueta o pasar con una persona, y puede contestar con un texto antes.
  - Salen como botones en Telegram (teclado en línea), Messenger e Instagram (hasta 3 en la misma burbuja o respuestas rápidas), WhatsApp oficial y demás redes con botones por Zernio, chat web y simulador. En WhatsApp con QR y correo van numerados: el cliente contesta con el número o con el texto del botón.
  - El toque se reconoce por su identificador (un toque de un mensaje viejo no cuenta); escrito, vale el texto del botón y el número solo si los botones son lo último que se le envió. Cada mensaje con botones se aplica una vez. La palabra de baja siempre gana.
  - Tocar un botón no cuenta como "el cliente respondió" (el flujo sigue) y la IA no contesta ese toque.
  - **Esperar a que elija:** si llega la hora del mensaje siguiente y no eligió, el flujo termina o sigue, según se configure.
- Respetan el horario del negocio: lo que caiga fuera se pasa a la siguiente apertura.
- Se detienen si el cliente responde (sin contar los botones), si se da de baja o, al momento, si una persona toma la conversación.
- Si la cuenta está en pausa o el canal apagado, esperan (reintentan cada hora hasta 7 días) en lugar de perderse.
- Se inician con una regla, manualmente desde la conversación o **enviándolos a un grupo** (campaña de flujo).

### Campañas

- Mensaje (o flujo) a un segmento: con o sin ciertas etiquetas, o que escribieron en los últimos N días. Envío inmediato o programado.
- **Campaña de flujo:** cada persona entra al flujo; el primer mensaje sale con la campaña y los siguientes a su hora, espaciados por número al ritmo de la campaña. El cupo del plan y el tope diario por número cuentan todos los mensajes del flujo (con un tope de 100 y un flujo de 4 mensajes, entran 25 personas por día). Cancelar la campaña (o "Detener el flujo" cuando ya terminó de enviarse) detiene el flujo para todos.
- Se envían a ritmo controlado (mensajes por minuto) para proteger el número.
- Por defecto solo se envían en horario de atención: lo que no alcance sale en la siguiente apertura, al mismo ritmo.
- Siempre excluyen a quien se dio de baja y no interrumpen conversaciones que está atendiendo una persona. Muestran vista previa de destinatarios y estadísticas por destinatario.
- **Por correo:** en un canal de correo por reenvío la campaña lleva asunto y sale por la API de Resend desde un subdominio aparte (`EMAIL_CAMPAIGN_DOMAIN`), con enlace de baja y baja de un clic, tope diario que sube solo (calentamiento) y pausa automática si hay muchos rebotes o quejas. Las respuestas caen en Conversaciones y las contesta el asistente. Ver [campañas por correo](docs/campanas-correo.md).

### Horario y ajustes

- Zona horaria, horario semanal y días festivos.
- **Bajas:** "BAJA"/"STOP" (configurable) deja de enviar mensajes promocionales; "ALTA" los reactiva. Los recordatorios de citas sí llegan.
- **Recordatorio de cita en WhatsApp oficial:** fuera de la ventana de 24 h, Meta solo deja escribir con una plantilla aprobada. En cada servicio (Agenda → Servicios), **Plantilla de WhatsApp para el recordatorio** elige esa plantilla y el texto de sus variables (`{{nombre}}`, `{{cita.fecha}}`, `{{cita.hora}}`…). Sin plantilla, el recordatorio no sale y el registro dice por qué.
- Aviso al equipo cuando una conversación pasa a una persona.
- URL del calendario `.ics` y clave de los webhooks.

### Reglas de las plataformas

- **Messenger e Instagram:** solo se escribe a quien envió un mensaje en las últimas 24 horas (regla de Meta). Lo demás se omite y queda registrado.
- **WhatsApp:** envía solo a clientes que esperan saber de ti y con ritmo moderado, porque WhatsApp puede bloquear números que envían mensajes masivos no deseados.

## Agenda: citas y llamadas

Menú **Agenda**, para administradores y agentes.

- **Servicios:** cita o llamada, con duración, descanso entre citas, clientes a la vez, anticipación mínima, días a futuro, lugar, horario propio o del negocio, y personas que atienden.
- **La IA agenda por el chat:**
  - Ve los horarios realmente libres y ofrece 2 o 3 opciones.
  - Agenda cuando el cliente elige y cancela sus citas a pedido.
  - El backend valida el horario y la cita en una transacción bloqueada, así que no hay dobles reservas.
  - Si la IA propone un horario que no existe, se rechaza y se ofrecen horarios reales.
- **Recordatorios** automáticos al cliente (por defecto 1 día y 1 hora antes) y **aviso al equipo** (a quien atiende) al agendar o cancelar.
- **Desde el panel:**
  - vista semanal en la hora del negocio;
  - nueva cita;
  - agendar desde una conversación (el cliente recibe la confirmación por su chat);
  - reprogramar, completar, marcar "no asistió" y cancelar (con aviso al cliente).
- **Calendario suscribible** (`.ics`) para Google Calendar, Outlook o Apple.
- **Simulador:** las citas de prueba quedan marcadas "prueba", no ocupan horarios reales y no avisan al equipo. Las alertas y webhooks de las reglas se muestran como notas en el chat de prueba.

## Cotizaciones en PDF

Menú **Cotizaciones** (administradores). Detalle en [docs/cotizaciones.md](docs/cotizaciones.md).

- **Lista de precios** con precio exacto, «desde», rango o «por confirmar», e IVA por concepto.
- **Formato en Word:**
  - el negocio sube su documento con marcas como `{{nombre}}` o `{{total}}` y el sistema solo las llena;
  - el cliente recibe un PDF.
- **La IA elige conceptos y cantidades** (dichas por el cliente); el sistema calcula montos e IVA. El archivo y el chat dicen siempre si es **APROXIMADA** o **FINAL**.
- **Aproximadas automáticas; finales con aprobación** del equipo desde la conversación (editar, aprobar y enviar, o rechazar).


- Cada usuario ve sus **notificaciones** en el panel (con contador).
- Quien activa "Recibir alertas por WhatsApp" en **Mi perfil** (o su administrador en **Usuarios**) las recibe también en su WhatsApp, a través de un canal de WhatsApp de la cuenta.

## Conversaciones

**Lo que manda el cliente.** Fotos, documentos y videos se guardan tal como llegaron y se ven o descargan en la conversación (WhatsApp, Telegram y redes por Zernio). Con **Entender fotos y documentos del cliente** (encendido por defecto, en los ajustes de IA del agente), el asistente **ve la foto y lee el PDF** una sola vez al recibirlos (`OPENROUTER_MEDIA_MODEL`, por defecto `google/gemini-3.5-flash-lite`; cuenta en el gasto de IA y respeta el presupuesto) y responde con base en lo que contienen (un comprobante, una receta, una cotización…); Word, TXT y CSV se leen directo, sin IA. El panel muestra «Lo que entendió el asistente» debajo del archivo. Los videos se guardan para el equipo; el asistente solo lee su texto.

- Lista filtrable por chatbot, plataforma, canal, estado (bot / humano / cerrada) y búsqueda.
- Detalle con el historial (imágenes incluidas), datos del cliente editables, notas y resumen de memoria.
- **Tomar conversación** (el bot deja de responder), **responder manualmente** desde el panel, **devolver al bot** (los mensajes que llegaron mientras atendía una persona no se contestan en automático) y **borrar memoria**.

- **Exportar a CSV**: menú **Exportar** en Conversaciones (contactos, conversaciones y mensajes; solo administradores, queda en el registro).

### Datos de tus clientes

**Ajustes** (`#/ajustes`) dice, para cada parte de la configuración, si está **Lista**, si **Falta**, si hay que **Revisarla** (por ejemplo, el WhatsApp se desconectó o una red pide reconectarse) o si es **Opcional**: agentes y conexiones, horario, lista de precios, redes sociales, equipo y plan. Arriba muestra cuántos pasos faltan para atender y un botón al siguiente. Todo sale de lo que ya guardó la cuenta (`GET /api/onboarding/setup`, solo administradores); el horario cuenta como listo en cuanto se guarda una vez.

**Ajustes → Datos de tus clientes** (`#/datos-clientes`): los datos que el negocio guarda de cada cliente (cumpleaños, número de cliente, plan…), cada uno con etiqueta, clave y tipo (texto, número, fecha, lista de opciones, correo o teléfono). Solo un administrador los agrega, edita, ordena o borra; borrar un campo no borra lo que ya tienen guardado los clientes.

- **Ficha del cliente:** van primero y en su orden, cada uno con su control (fecha, número, lista…). Se guardan con su formato (la fecha como AAAA-MM-DD; «15/05/1990» también se acepta) y un valor que no corresponde a su tipo no se guarda.
- **El asistente** los ve con su etiqueta en los datos del cliente y, si el cliente los menciona, los guarda validando su tipo. No los pide: lo que pide cada agente se configura en sus preguntas y datos a recopilar.
- **Exportar contactos** trae una columna por campo (con su etiqueta), antes de las de los agentes.
- **Importar contactos** (Contactos → **Importar contactos**, solo administradores): un CSV con `telefono` (obligatorio, con lada de país), `nombre`, `etiquetas` (separadas por punto y coma) y una columna por campo, reconocida por su etiqueta o su clave; acepta coma o punto y coma como separador y una exportación se puede volver a importar. Es alta o actualización por teléfono en el canal de WhatsApp elegido (el mismo camino que `POST /api/v1/contacts`), hasta 5,000 filas. Una celda vacía no borra nada y las etiquetas se suman. Las filas con un error (teléfono inválido o repetido, una fecha que no existe, una opción que no está en la lista) no se importan y el resumen dice cuáles y por qué. Importar no dispara reglas ni envía mensajes.
- **Importar una base de correos**: en el mismo botón, eligiendo un canal de correo. La columna obligatoria es `correo` (o `email`) y el teléfono pasa a ser opcional. Pide de dónde salió la base y si esas personas aceptaron recibir correos; las dos cosas quedan en cada contacto. Quien se dio de baja, o cuyo correo rebotó o se quejó, sigue fuera aunque venga en el archivo. Ver [campañas por correo](docs/campanas-correo.md).
- **API:** `GET /api/contact-fields` (todo el equipo), `POST`, `PUT /:id`, `DELETE /:id` y `PUT /order` (administradores); `POST /api/contacts/import` con `{ channel_id, csv }`.

## Planes y límites

Cada plan define mensajes del mes, canales, usuarios y asistentes (0 o vacío = sin límite); la prueba gratuita usa `TRIAL_MAX_*`, y el superadmin puede dar una excepción por cuenta (**Cuentas → Límites**). Al llegar al 80 % y al 100 % de mensajes se avisa al administrador; al agotarse, el asistente deja de responder solo (sin llamar a la IA) hasta el mes siguiente o hasta subir de plan, y una campaña mayor al cupo restante no se lanza. El simulador no gasta cupo.

**Subir de plan al topar un límite:** si alguien intenta agregar un canal, un usuario, una invitación, un asistente o una red social por encima de su plan, el panel no muestra un error de formulario. Muestra «Llegaste al límite de … de tu plan (N de N)» y el botón **Subir a {plan}**, con el plan público más barato de su misma moneda en el que cabe todo lo que ya usa (primero los de su mismo periodo, mensual o anual). Si no hay ninguno (plan único), el mensaje pide escribir para ampliarlo. El botón lleva a **Mi plan** con ese plan elegido y «Subir ahora», que en Stripe cambia el plan al momento con prorrateo. Quien no administra la cuenta ve que debe pedírselo a un administrador. La API responde 403 con `issues: ['limit_reached']` y `limit: { key, label, used, max, next_plan }`. Los avisos del 80 % y del 100 % de mensajes nombran el plan sugerido y enlazan a `#/plan?subir=<clave>`.

## Varios números de WhatsApp

Una cuenta puede conectar varios WhatsApp. Las **campañas** pueden salir de varios números a la vez (cada uno con su ritmo y su tope diario, **Ajustes → Horario y avisos**), y un **enlace de reparto** (`/wa/<token>`, en Canales) manda a cada cliente nuevo al número conectado menos ocupado o por turnos.

## Cumplimiento

- **Consentimiento**: las campañas y secuencias solo escriben a contactos con consentimiento (se registra la fecha y el origen; por palabra clave de alta, casilla en el contacto o al reanudar). Se puede desactivar por cuenta.
- **Baja**: la palabra de baja ("STOP") ya existía; los mensajes promocionales llevan un pie configurable con las instrucciones.
- **Retención**: borrado automático de mensajes y de contactos inactivos tras los días que elijas (cada 6 horas).
- **Derechos del titular**: descarga de todos los datos de un contacto (JSON) y borrado definitivo desde el panel o `DELETE /api/contacts/:id`.
- Los términos y el aviso de privacidad se enlazan desde el registro (`TERMS_URL`, `PRIVACY_URL`) y cada aceptación queda guardada con su versión (`TERMS_VERSION`), IP, navegador y fecha. Quien entra por primera vez con Google acepta los términos antes de que se cree su cuenta.
- **Registro protegido**: no se aceptan correos temporales (lista incluida, más `SIGNUP_BLOCKED_DOMAINS`), hay un límite de 5 registros por hora por conexión y, si defines `TURNSTILE_SITE_KEY` y `TURNSTILE_SECRET_KEY`, se pide el captcha de Cloudflare (si Cloudflare no responde, el registro no se bloquea).

## Cobros a tus clientes y recordatorios de pago

Cada negocio registra lo que le deben sus clientes en **Cobros** (`#/cobros`, admin y agentes; `GET/POST /api/receivables`).
El asistente les recuerda el pago por WhatsApp. El dinero no pasa por la plataforma: el cliente paga con las
instrucciones del negocio (CLABE, enlace fijo de Mercado Pago o Stripe, efectivo) o con el enlace propio del cobro, y el
equipo lo marca como pagado.

- **Un cobro** tiene cliente, concepto, monto, fecha de vencimiento, enlace de pago (opcional, solo `https://`) y referencia.
- **Recordatorios** en *Cobros → Ajustes de cobro*:
  - días respecto al vencimiento, por ejemplo `-3, 0, 3, 7`: 3 días antes, el día y 3 y 7 días después;
  - la hora de envío, en la zona del negocio y respetando su horario si así se elige;
  - tres textos: antes, el día y vencido.
  - Cada cobro puede tener días propios.
  - Salen por la conversación más reciente del cliente. En WhatsApp oficial, fuera de las 24 h, salen con la plantilla aprobada que se elija.
  - Son mensajes de servicio: no exigen consentimiento de promociones. No le llegan a quien escribió la palabra de baja.
- **Variables:** `{{pago.concepto}}`, `{{pago.monto}}`, `{{pago.vencimiento}}`, `{{pago.dias_atraso}}`, `{{pago.dias_para_vencer}}`, `{{pago.link}}`, `{{pago.instrucciones}}`, `{{pago.referencia}}` y `{{pago.parcialidad}}` («2 de 3»), además de `{{nombre}}` y las demás. Si el texto no trae el enlace, las instrucciones o la referencia, se agregan al final.
- **«Ya pagué» o un comprobante:**
  - El asistente no confirma el pago: dice que el equipo lo verifica.
  - Se avisa al equipo (grupo **Pagos** de *Mis avisos*) y los recordatorios de ese cliente se pausan 2 días.
  - Al marcarlo pagado ya no se insiste.
- **Vencido sin pagar:** el día siguiente se avisa al equipo una sola vez (se puede apagar).
- **El asistente sabe lo que debe el cliente** y le da el monto, la fecha y las instrucciones si pregunta «¿cuánto debo?» o «¿cómo pago?».
- **Reglas:** disparadores *Hoy vence un pago*, *Un pago vence sin pagarse* y *El equipo marca un pago como pagado*, con las mismas variables `{{pago.*}}`.
- **API v1:**
  - `GET /api/v1/receivables` y `POST /api/v1/receivables` (con `contact_id`, o `channel_id` de WhatsApp y `phone`; con `source_id`, un reintento no duplica el cobro);
  - `POST /api/v1/receivables/:id/paid` y `/cancel`;
  - pagos recurrentes: `GET` y `POST /api/v1/receivable-plans` y `POST /api/v1/receivable-plans/:id/deactivate`.
- **Variables de entorno:** `RECEIVABLES_ENABLED`, `RECEIVABLE_DEFAULT_REMINDERS`, `RECEIVABLE_DEFAULT_SEND_AT`, `RECEIVABLE_MAX_REMINDERS`, `RECEIVABLE_MANUAL_REMIND_PER_DAY` y `RECEIVABLE_RECURRING_LEAD_DAYS`.

**Cobros que se crean solos.** Son cobros normales, con sus recordatorios, su pausa por «ya pagué» y su «Marcar pagado». Ninguno se duplica aunque su tarea corra dos veces: cada uno lleva el folio de su origen.

- **Pagos recurrentes** (*Cobros → Recurrentes*, `GET/POST /api/receivable-plans`):
  - una mensualidad o una cuota cada semana o cada 2 semanas, con su día (el 31 cae en el último día de los meses cortos);
  - tiene fecha de inicio, y opcionalmente de fin o un número de pagos;
  - el cobro de cada periodo se crea `RECEIVABLE_RECURRING_LEAD_DAYS` días antes (7 por defecto);
  - cambiar el día (`PUT /api/receivable-plans/:id`) no vuelve a cobrar el mes, la semana o la quincena que ya se cobró: el día nuevo empieza en el periodo siguiente;
  - pausar o borrar el plan no toca los cobros que ya creó, y al llegar a su fin el plan se desactiva solo.
- **Anticipo de cita** (en el servicio de la agenda: monto fijo y cuántas horas antes de la cita vence):
  - al agendar, por el asistente, el panel o la página pública, se registra el cobro;
  - si hay conversación, el cliente recibe en un par de minutos cuánto y cómo pagar; si reservó en la página, va en su correo de confirmación;
  - cancelar la cita cancela el anticipo, y cambiarla de hora mueve su vencimiento;
  - con *cancelar si no se pagó*, a la hora límite sin pago la cita se cancela sola y se avisa al cliente y al equipo.
- **Desde una cotización** (`POST /api/quotes/:id/accept`, admin):
  - en una cotización enviada, el botón *El cliente aceptó* la marca como **aceptada**, y una cotización aceptada ya no vence;
  - ofrece crear sus cobros: el total, un anticipo (%) y el resto, o N parcialidades cada mes, cada 15 días o cada semana; los centavos que no se reparten parejo van en el último;
  - si la cotización es un rango, se pide el monto final acordado;
  - dispara la regla *El cliente acepta una cotización*.

## Tu negocio: tablero, resumen diario y pasar a cobro real

- **Tablero** (*Ajustes → Plataforma → Tu negocio*, `#/negocio`, solo superadmin; `GET /api/platform/business`):
  - registros de 30 días contra los 30 anteriores, pruebas activas y conversión de prueba a pago (90 días);
  - MRR y ARR sin IVA (los anuales cuentan su doceava parte) y lo cobrado en 30 días sin IVA ni reembolsos;
  - suscripciones activas, bajas, cobros fallidos en curso, contracargos y facturas (CFDI) por emitir o con error;
  - la última revisión contra el proveedor;
  - «Para cobrar de verdad»: lo que la revisión de configuración encuentra en cobro, facturas y avisos.
- **Avisos para ti**:
  - En el panel llegan al momento.
  - Por correo solo llega al momento lo urgente: contracargos, facturas que no salieron, cancelaciones o reembolsos que hay que hacer a mano, una suscripción que no existe en el proveedor y un proveedor que no manda avisos.
  - Lo demás (cuentas nuevas, pruebas que vencen o terminan, cobros fallidos que se recuperan solos, bajas, borrados) llega en un solo correo al día, con las cifras del tablero.
  - El correo diario sale desde `SUPERADMIN_DIGEST_HOUR` (8, hora de México), solo si hubo avisos.
  - `SUPERADMIN_DIGEST=false` vuelve a un correo por aviso.
- **Pasar a cobro real**: los pasos están en [docs/produccion.md](docs/produccion.md#pasar-a-cobro-real).
  - En producción con cobro activo son **críticos** (no arranca en modo estricto):
    - claves de prueba de Stripe, Mercado Pago o Facturapi;
    - una `PUBLIC_BASE_URL` sin HTTPS;
    - que falte `SUPERADMIN_EMAIL`.
  - En un servidor de pruebas (`RIVERRUN_ENV=test`) siguen siendo avisos.

## El dueño se atiende solo: datos, borrado, contacto y estado

- **Descargar la cuenta**: en *Mi plan y pagos → Tus datos*, el dueño baja un ZIP (`GET /api/account/export.zip`, cinco al día) con equipo, agentes y su conocimiento, automatizaciones, agenda, canales (sin credenciales), contactos, conversaciones y mensajes, cotizaciones, pagos y facturas. Solo trae datos de su cuenta.
- **Borrar la cuenta**: el dueño escribe el nombre de la cuenta y recibe un enlace firmado por correo (vence en 24 h). Al confirmarlo se pide al proveedor cancelar la suscripción al final del periodo y la cuenta se borra a los 7 días (`deleteAccountFully`); mientras tanto cualquier administrador puede pulsar «Cancelar el borrado». Los pagos y CFDI se conservan sin la cuenta, como en la retención.
- **`/contacto`**: formulario público con límite de 5 envíos por hora y por conexión, campo trampa y Turnstile si está configurado. Llega a `SUPERADMIN_EMAIL` (o al contacto de soporte) con «responder a» del remitente.
- **`/estado`**: el estado de cada componente (WhatsApp, IA, correo, cobro…) sin detalles internos.
- **Avisos de privacidad** (Ley Federal de Protección de Datos Personales en Posesión de los Particulares, 2025):
  - **`/privacidad`**: aviso integral: responsable y domicilio, datos que se tratan (y que no se piden datos sensibles), finalidades necesarias y secundarias (hoy ninguna), transferencias, derechos ARCO (20 días hábiles para responder y 15 para hacerlo efectivo), revocación, cookies, conservación con los plazos configurados, seguridad y la autoridad (Secretaría Anticorrupción y Buen Gobierno).
  - **`/privacidad/simplificado`**: el aviso corto que se da al registrarse en línea; el registro lo resume junto a la casilla de aceptación.
  - **`/proteccion-de-datos`**: los datos de los clientes de cada negocio (el negocio es responsable y la plataforma su encargado), la lista de proveedores que tratan datos (`PROCESSORS` en `src/routes/legal-pages.ts`), medidas de seguridad, aviso de vulneraciones y un texto de aviso que el negocio puede usar con sus clientes.
  - Los datos del responsable salen de `PRIVACY_COMPANY`, `PRIVACY_ADDRESS` y `PRIVACY_CONTACT` (o, para el correo, `SUPPORT_CONTACT`/`SUPERADMIN_EMAIL`). Mientras falten, la página los muestra como `[marcador]` y `npm run config:check` lo avisa en producción. Si defines `PRIVACY_URL`, `/privacidad`, el simplificado y `/privacy` llevan a tu aviso.
  - **En inglés, para Estados Unidos:** `/privacy` (Privacy Policy) y `/data-protection`, con los mismos datos del responsable. Es un borrador: revísalo con un abogado de EE. UU. antes de vender allá ([idiomas](docs/idiomas.md#avisos-legales-en-inglés)).
  - El registro (normal, con Google y por invitación) siempre enlaza el aviso, y cada constancia de aceptación guarda la dirección con su versión (`PRIVACY_NOTICE_VERSION` en `src/signup-guard.ts`: cámbiala cuando cambie el texto). La pantalla de entrar y las demás públicas llevan enlaces a los avisos al pie.
- **Ayuda** (`/ayuda.html`, y en inglés `/help.html`; ver [idiomas](docs/idiomas.md#la-guía-de-ayuda)): secciones con anclas para WhatsApp (`#whatsapp`), pagos (`#pagos`), facturas (`#facturas`), cuenta y privacidad (`#cuenta`) y preguntas frecuentes (`#preguntas`).

## Alta sin ayuda: «Para empezar» y correos de seguimiento

- **Para empezar** (inicio, solo administradores de cuentas del registro): lista de lo que falta para que el agente atienda: confirmar el correo, crear el agente, probarlo en el simulador, conectar WhatsApp u otro canal, encenderlo y, si hay cobro en línea, elegir plan (invitar al equipo es opcional y avisa cuántas invitaciones faltan por aceptarse). Si el WhatsApp se cayó y hay que volver a escanear el QR, lo dice con el motivo y lleva a volver a vincularlo. Se oculta sola al terminar o con «Ocultar» (`GET /api/onboarding/checklist`).
- **Correos de seguimiento** (cada uno una sola vez por cuenta, solo a cuentas del registro de los últimos 14 días, y nunca si el paso ya está hecho): al día 1 sin canal conectado, «Conecta tu WhatsApp»; al día 3 sin ninguna conversación, «Prueba tu agente»; 3 días después de la pausa por fin de la prueba sin plan, «Reactívalo». El aviso de fin de prueba sigue igual. Cada correo trae un enlace firmado para darse de baja (`/baja-recordatorios`); la baja no afecta los correos de pagos ni de seguridad.

## Crear un agente sin escribir un prompt

En **Agentes → + Crear agente** (`#/agentes/nuevo`) hay 3 pantallas: tu negocio y de dónde aprende (web, PDF, foto, CSV o texto), qué hará (resolver dudas, agendar citas, tomar pedidos o solo tomar datos, ya elegido según el tipo de negocio; datos que pide, límites y cómo suena quedan plegados en *Personalizar*) y pruébalo y conéctalo, donde al conectar su WhatsApp se enciende solo. De ahí se genera solo el prompt con los lineamientos de siempre (natural, sin dar información de más, sin inventar y sin salirse de su papel), las reglas, el conocimiento y, si agenda, el servicio de la agenda. Detalle en [docs/agent-creation.md](docs/agent-creation.md).

## Asignación por turnos (round robin) y avisos internos

**El asistente nunca se queda callado** (*Más ajustes → Avisos al equipo → Al pasar con una persona*). Por omisión, cuando no puede ayudar con algo (no sabe un dato, falta un precio, el cliente pide un asesor o la IA no logra una respuesta válida), le dice al cliente que en este momento no puede ayudar con eso pero que alguien del equipo lo atenderá cuando se ponga en contacto, **avisa y asigna al equipo** (con las reglas de abajo y las de Automatización) y **sigue respondiendo** lo demás hasta que una persona escriba en la conversación. El aviso al equipo sale una vez cada 12 horas por cliente; la respuesta al cliente sale siempre. Las emergencias, el presupuesto de IA agotado y el apagado configurado del asistente sí pasan la conversación a una persona. La opción *Deja de responder hasta que se la devuelvas* mantiene el comportamiento anterior. Para mandar cada tema a una persona distinta: **Automatización → Nueva regla → Intención detectada** (describe el tema: «quejas», «pedidos de mayoreo») **→ Asignar** a quien corresponda (sin «tomar la conversación», el asistente sigue atendiendo).

- **Reparto automático** (Automatización → Ajustes → *Reparto de conversaciones por turnos*): cada conversación que pasa a una persona se asigna a la siguiente del turno entre los roles (y, si quieres, solo entre las personas que elijas). Solo esa persona recibe la notificación en el panel (y por WhatsApp si la tiene activada); puedes avisar además a todo el equipo. El turno recuerda a quién le tocó la última vez, así que si alguien se desactiva o se ausenta no se descompone, y es seguro con varias réplicas.
- **Disponibilidad**: cada persona se marca *disponible / fuera de turno* en **Mi perfil** (o un administrador en **Usuarios**) y se salta en el reparto. Si nadie está disponible, la transferencia avisa a todo el equipo como antes.
- **En las reglas**: la acción *Asignar a alguien del equipo (por turnos)* (con opción de pasar la conversación a una persona) y la opción *avisar a una sola persona, por turnos* en *Alertar al equipo*.
- **A mano**: en cada conversación se ve quién atiende; cualquiera se la queda ("Quedármela"), y un administrador la pasa a una persona o a la siguiente del turno. Quien toma una conversación sin dueña se queda con ella. La lista filtra *Asignadas a mí / Sin asignar*.
- **Avisos internos manuales**: en **Notificaciones → Enviar un aviso interno** (administradores) a todo el equipo, a un rol, a personas o a quien toque por turnos; también por API (`POST /api/v1/notifications`, `GET /api/v1/team`, `PUT /api/v1/conversations/:id/assign`) para que Zapier, Make o tu CRM avisen al equipo.

- **Mis avisos** (Mi perfil; un administrador también lo ajusta por persona en **Usuarios → Avisos**): cada persona elige, por grupo, si le llega en el panel, por WhatsApp y por correo. Los grupos son: *Esperan a una persona*, *Asignadas a mí*, *Citas*, *Cotizaciones*, *Objetivos y reglas*, *Seguimientos prometidos*, *Redes sociales* y *Errores y emergencias* (este siempre llega al panel). Lo que no cambies queda como antes: todo en el panel, WhatsApp si tienes número y lo activaste, y correo solo lo urgente. **Notificaciones** se filtra por grupo.
- **Avisos más completos**: los de una conversación traen nombre y teléfono del cliente, canal, motivo, un resumen breve y el enlace directo (espera de una persona, asignaciones, reglas *Alertar al equipo*, cotización por aprobar). La cita cancelada trae el teléfono.
- **Sin avisos repetidos**:
  - la misma persona no recibe dos veces el mismo aviso (mismo título y texto) de la misma conversación en 10 minutos, por ningún canal; uno distinto (otra cotización, otro motivo) sí llega, y las fallas, emergencias y recordatorios llegan cada vez;
  - quien recibe «Te asignaron una conversación que espera a una persona» no recibe además el aviso general;
  - el encargado del agente (*avisar a este número*) recibe un solo WhatsApp: si su aviso propio no salió (o la transferencia vino de una regla o un botón), le llega el del equipo;
  - si alguien contesta desde el teléfono, el asistente se pausa y la conversación se reparte por turnos, pero no se avisa de una espera;
  - los números extra de *Alertar al equipo* reciben solo el mensaje de la regla, sin los datos del cliente;
  - el eco del aviso al encargado ya no abre una conversación falsa;
  - la cita cancelada respeta *Avisar al equipo* del servicio.
- **Tiempos y escalamiento** (Automatización → Ajustes → *Avisos al equipo*): cada cuánto se repite «un cliente espera a una persona» (por defecto 2 h; 0 = una vez) y «el asistente no pudo responder» (por defecto 30 min). Si una conversación asignada lleva N minutos sin respuesta de una persona, se avisa una vez a los administradores que elijas (o a todos si no eliges, o si los elegidos ya no están activos); apagado por defecto.
- **Entrega confiable**: cada aviso por WhatsApp o correo queda registrado con su resultado.
  - Si falla, se reintenta solo (1, 5 y 15 minutos después); al cuarto intento queda como *no llegó*.
  - Los urgentes (esperas, escalamientos, errores del asistente, emergencias, reseñas malas y WhatsApp desconectado) salen también por el otro canal de la persona si el primero falla, aunque tenga ese canal apagado en *Mis avisos*.
  - Si no llega por ningún lado, el aviso del panel lo dice y los administradores reciben un aviso (una vez al día por persona) para revisar su teléfono o su correo.
  - Los WhatsApp internos salen por un WhatsApp conectado del negocio; uno desconectado no se usa.
  - Si una cuenta no tiene a nadie activo para un aviso urgente, queda en la bitácora y te llega un correo (una vez al día).
- **Ver las entregas**: en **Notificaciones** cada aviso dice por dónde llegó (*WhatsApp: entregado · Correo: no llegó*). Los administradores ven *Avisos que no llegaron (7 días)* con **Reintentar**, y si tus últimos WhatsApp no llegaron aparece una franja para revisar tu número. También por API: `GET /api/alert-deliveries` y `POST /api/alert-deliveries/:id/retry`.
- **Teléfono del equipo**: el WhatsApp de cada persona se guarda con la lada del país (de 11 a 15 dígitos, por ejemplo 52 55 1234 5678).
- Los avisos urgentes sin leer no se borran en la limpieza de 60 días (se conservan hasta un año).

## Integraciones

Canal de **correo electrónico** (reenvío con Resend, o IMAP/SMTP), inicio de sesión con Google, Google Calendar, webhooks firmados (Zapier, Make, n8n) y API v1 con llaves y especificación OpenAPI: ver [docs/integraciones.md](docs/integraciones.md).

- **Conecta tu sistema** (Ajustes → Integraciones): la dirección, la llave, una prueba y ejemplos listos para copiar con los datos de la cuenta; la referencia completa está en `/api/v1/docs` (generada de `/api/v1/openapi.json`, sin llave).
- **API sin adivinar** (`src/routes/api-v1.ts`):
  - `GET /channels` y `GET /contact-fields` dan los ids y las claves que piden las demás rutas;
  - con un solo WhatsApp no hace falta `channel_id`;
  - el teléfono se acepta en cualquier formato y se encuentra en sus dos formas de México (52/521) y con `@lid`; cuando el cliente contesta a un contacto dado de alta por la API, sigue siendo el mismo (`src/contacts/phone.ts`, `claimPhoneContact`);
  - `data` acepta números y sí/no y se valida contra los datos definidos;
  - cada error trae un `code` estable y `fields`;
  - `Idempotency-Key` hace seguro reintentar un POST/PUT durante 24 h (`api_idempotency`).
- **Webhooks coherentes** (`src/integrations/webhooks.ts`):
  - el contacto, la cita y el cobro con la misma forma que en la API, más `origin` (`api` o `riverrun`);
  - firma con hora (`x-riverrun-signature: t=…,v1=…`);
  - eventos de cobros, cotizaciones y citas reprogramadas o sin chat;
  - 6 reintentos en unas 8 h;
  - cada evento se guarda 30 días (`webhook_events`) para verlo y **Reenviarlo** desde el panel;
  - «Enviar prueba» manda un ejemplo real del evento elegido.

## Marca blanca

El superadmin crea **marcas** (**Marca blanca** en el menú) con nombre, color, logo, correo de soporte y, opcionalmente, un dominio propio (`panel.miagencia.com`). Se asigna a cada cuenta (**Cuentas → Marca**) y quien se registre desde ese dominio queda con ella. Cambia el nombre, el color y el logo del panel, del inicio de sesión y del registro, y el nombre del remitente y los enlaces de los correos. Para un dominio propio, el cliente apunta un registro DNS al servidor y Caddy genera el certificado HTTPS al primer acceso (solo para dominios registrados). Es marca blanca para **tus** clientes: no hay todavía un panel donde un revendedor administre sus propias cuentas (eso sigue siendo del superadmin).

## Cómo decide y valida (el núcleo)

> **Nuevo — afirmaciones sin números.** Además de precios, teléfonos y enlaces, el sistema revisa lo que la respuesta *afirma que el negocio tiene o hace* ("sí tenemos alberca", "aceptamos mascotas", "incluye desayuno"): eso debe estar en la información cargada (o ser un sinónimo: alberca ≈ piscina, estacionamiento ≈ parking…). Lo que el cliente haya dicho **no** cuenta como respaldo, ni lo que el propio bot dijo antes. Si no está, se pide corregir y, si insiste, sale el mensaje seguro. Tres modos por asistente (*Reglas → No afirmar lo que no esté en tu información*): **rápido** (sin costo, por defecto), **estricto** (una segunda IA barata también juzga la respuesta; se registra como consumo `verify`) y **sin revisar**. Es deliberadamente conservador: prefiere dejar pasar una paráfrasis a bloquear una buena respuesta.
>
> **Lo que el negocio no dijo, ni sí ni no.** La misma opción revisa también lo que más compromete: existencia y disponibilidad, apartados y citas dadas por hechas, formas de pago, factura, cancelaciones, devoluciones, garantía, descuentos sin cifra, plazos («llega en 5 días») y días de apertura. Además frena contradecir la información («sí aceptamos mascotas» cuando dice que no) y negar algo que la información no menciona («no tenemos spa»): en ese caso el asistente contesta lo que sí sabe, dice que esa parte no la tiene confirmada, y la pregunta queda en *Preguntas sin respuesta* para enseñársela. Si un dato cambia seguido (existencia, promociones), escríbelo en Información o el asistente dirá que lo confirma con el equipo.

La IA responde siempre con este JSON (structured outputs con JSON Schema vía OpenRouter):

```json
{
  "thinking": "análisis interno breve",
  "action": "reply | reply_with_image | ask | no_reply | handoff",
  "messages": ["mensaje 1", "mensaje 2"],
  "image_ids": ["habitacion_doble"],
  "save_data": [{ "field": "correo", "value": "ana@mail.com" }],
  "remember": ["Viaja con dos niños"],
  "handoff_reason": "",
  "info_not_found": false
}
```

El backend (`src/engine/validator.ts`) nunca confía en la propuesta:

- JSON válido y acción conocida.
- Imágenes: solo IDs del catálogo del chatbot, activas, sin repetir, con límite por turno.
- Datos: admite respuestas útiles sin campos predefinidos, siempre que el valor aparezca en los mensajes originales del cliente. Se normalizan las claves y se validan nombre, correo y teléfono. Los campos antiguos conservan su validación de formato.
- Hechos: precios/números/links/correos/teléfonos deben existir en las fuentes (dinero: solo fuentes del negocio).
- Estilo: frases prohibidas, temas prohibidos (si el cliente no los mencionó), trato tú/usted, emojis (máximo 2 en "pocos"), largo según la configuración, Markdown → formato WhatsApp, número y tamaño de mensajes.
- Mensajes fijos (transferencia y respaldo): al cambiar el trato, los de fábrica se ajustan a tú/usted.
- Coherencia: `no_reply` sin mensajes, respuestas vacías, promesas de foto sin imagen.

Problemas corregibles → se reintenta **una vez** con la corrección. En el último intento:

- Problemas de **estilo** se corrigen solos: se quitan las oraciones con frases o temas prohibidos, con promesas de fotos inexistentes o con el trato equivocado (tú/usted), y una respuesta demasiado larga se recorta por oraciones completas al máximo por mensaje y al largo configurado. Si las correcciones vacían la respuesta, sale la pregunta pendiente o el mensaje de respaldo (el cliente no se queda sin respuesta).
- Las **frases prohibidas** se buscan como palabras completas, sin importar acentos, mayúsculas ni signos ("ia" no coincide dentro de "día"; "¿En qué más puedo ayudarte?" se detecta aunque la IA agregue ", Juan").
- Los **temas prohibidos** se reconocen por la raíz de sus palabras: "política" también detecta "políticos" y "armas" detecta "arma".
- Un **dato obligatorio** (los marcados "Importante", que bloquean el objetivo) solo se acepta si el cliente lo dio o confirmó lo que propuso el asistente ("¿Le reservo el 15?" → "sí"): la IA puede normalizarlo ("el 1 de noviembre" → fecha, "2 adultos y 1 niño" → 3, "1,500" → 1500, "la segunda" → la segunda opción), pero no inventarlo. Si lo intenta, se le pide confirmarlo con el cliente.
- Si el cliente **se quedó a medias** (dio respuestas y no terminó) y vuelve antes de 7 días, se retoma con lo que ya dijo aunque hayan pasado las horas configuradas para empezar una solicitud nueva. Si pide algo distinto, la IA abre la nueva; después de 7 días empieza otra.
- En cada **solicitud nueva** se vuelven a pedir las preguntas (salvo nombre, correo y teléfono) y, de los datos sin pregunta, las fechas y cantidades: una segunda reserva no se cumple con las fechas de la anterior, y la dirección, la empresa o el RFC se conservan. `per_request` en cada dato siempre manda.
- **Devolver al asistente después de N minutos**: si nadie del equipo escribe en ese tiempo, la conversación vuelve al asistente aunque el cliente no escriba otra vez, y si el cliente quedó esperando (en las últimas 24 h) se le contesta. Se revisa cada minuto. Una transferencia por emergencia o riesgo para la vida nunca vuelve sola al asistente.
- Las **notas de voz** se transcriben aunque la cuenta tenga presupuesto de IA: se reserva y cobra por la duración que informa la plataforma (o estimada por el tamaño del audio).
- Datos **no verificables** → respuesta de respaldo o transferencia, según la regla configurada.
- Respuesta **inválida** (JSON roto o vacía) → no se envía nada; se registra el error y se reintenta en 1 minuto.

Las cotizaciones simples (precio del catálogo × cantidad que dijo el cliente, p. ej. 3 noches) se aceptan; cualquier otro monto se rechaza. Si la regla es "transferir cuando falta un dato" y la IA marca `info_not_found`, el backend transfiere aunque la IA haya propuesto solo responder. Además, si el cliente escribe mientras la IA piensa, la respuesta se descarta y se vuelve a generar con todos los mensajes; si una persona toma la conversación mientras tanto, no se envía nada.

## Desarrollo local

```bash
npm install
cp .env.example .env   # usa las variables de "desarrollo local"
npm run migrate
npm run dev            # http://localhost:3000
```

Pruebas (unitarias + integración de extremo a extremo con PostgreSQL real, IA y WhatsApp simulados):

```bash
TEST_DATABASE_URL=postgres://chatbot:chatbot@localhost:5432/chatbot_test npm test
```

> La base de pruebas se borra por completo en cada ejecución. Si no está disponible, las pruebas de integración se omiten.

## Estructura

```
src/
  engine/
    context.ts     construcción del contexto (prompt, conocimiento relevante, memoria, historial)
    decision.ts    esquema de la decisión de la IA
    validator.ts   validación y saneamiento de la propuesta
    engine.ts      pipeline: IA → validar → reintentar → ejecutar → memoria
    memory.ts      resumen acumulado de la conversación
    queue.ts       cola por conversación (agrupar mensajes, sin respuestas cruzadas) + arrendamiento en PostgreSQL (varios procesos)
    claims.ts      verificación de afirmaciones sin números ("sí tenemos alberca") y juez de IA opcional
    unbacked.ts    existencia, políticas, plazos, promesas y días de apertura que el negocio no dijo (ni sí ni no)
    transport.ts   interfaz de salida común y simulador
    text.ts        normalización, extracción de hechos, formato WhatsApp / texto plano
  automation/      reglas, secuencias, campañas, agenda, alertas, envíos proactivos y programador de tareas
  channels/        un adaptador por plataforma (whatsapp, telegram, meta, webchat): webhook, firma, envío, conexión
  evolution/       cliente de Evolution API v2 y parser del webhook
  ai/provider.ts   cliente compatible con OpenRouter (chat, resúmenes, audio, modelos de respaldo)
  ai/models.ts     catálogo de OpenRouter: avisa de modelos configurados que ya no existen
  billing/         cobro automático: Stripe y Mercado Pago (sin SDK), planes y estado de suscripciones
  monitor.ts       salud del sistema, alertas, latido externo y estado para el panel
  brand-identity.ts     identidad del negocio (logo, colores, tono, contacto) y dónde se aplica
  site-brand/           leer la identidad de una página web (páginas internas, logo, colores)
  knowledge-import.ts   importar conocimiento desde web, PDF, foto, Office, CSV o texto
  office-text.ts        lee Word, Excel y PowerPoint (sin hojas, columnas ni texto ocultos)
  knowledge-sources.ts  lo aprendido de cada archivo, página o nota: guardar, reemplazar y quitar
  routes/          API del panel (cuentas, usuarios, chatbots, canales, conversaciones, primeros pasos, consumo) y rutas públicas (registro, webhooks, chat web, imágenes)
  templates/       plantillas de chatbot por tipo de negocio (asistente de primeros pasos)
  lifecycle.ts     fin de pruebas, avisos de gasto y de WhatsApp desconectado
  mailer.ts        correo saliente (SMTP)
  access.ts        reglas de acceso por cuenta y rol
  auth.ts          usuarios, contraseñas (scrypt) y sesiones
  store/           acceso a PostgreSQL
migrations/        esquema SQL
public/            panel web: index.html + app.js (entrada) + js/*.js (20 módulos ES nativos, sin build: core, shell, bot, conversations, channels, automation, billing, …),
                   styles.css, widget del chat web (widget.js) y la guía del cliente (ayuda.html)
scripts/           check-frontend (imports del panel), test-backup, test-cli
test/              pruebas
```

## API (resumen)

Panel (bajo `/api`, con sesión por cookie; todo se limita a la cuenta del usuario):

- Sesión: `POST /api/login`, `GET /api/me`, `PUT /api/me/password`, `POST /api/me/resend-verification`
- Crear agente: `POST /api/chatbots/draft` y `/wizard` (con `request_id` para no duplicar y `start_on_connect`), `POST /api/chatbots/:id/whatsapp` (su WhatsApp, creado una sola vez), `POST /api/onboarding/import` (lee una web, archivo o texto y devuelve la propuesta de conocimiento). Los demás `/api/onboarding/*` siguen funcionando por compatibilidad.
- Consumo de IA: `GET /api/usage?month=AAAA-MM`, `/api/ai-prices` (superadmin)
- Cuentas: `/api/accounts`
- Usuarios: `/api/users`
- Chatbots: `/api/chatbots`, `/:id/duplicate`, `/:id/knowledge` (`POST /:id/knowledge/import`: propuesta sin guardar; `POST /:id/knowledge/import-reviewed`: guarda lo revisado de una fuente; `DELETE /:id/knowledge/sources?name=|url=`: quita lo aprendido de ella), `/:id/images`, `/:id/playground`, `/:id/test-message` (probador de palabras: reglas, activadores y desactivadores, sin IA)
- Canales: `/api/channels`, `/:id/setup`, `/:id/status`, `/:id/rotate-token`, `/:id/whatsapp/{session,connect,logout,test}` (`session`: crea la instancia si hace falta y devuelve el QR vigente o el código por número; el panel la consulta cada 3 s)
- Conversaciones: `/api/conversations`, `/:id/{takeover,release,close,send,send-image,reset-memory,automation,sequences}`, `/:id/send-to-app` y `/:id/app-destinations` (enviar la conversación a tu app: resumen, completa o ambos; ver [integraciones](docs/integraciones.md#enviar-conversaciones-a-tu-app-resumen-o-completa))
- Automatización: `/api/automations`, `/api/sequences`, `/api/campaigns` (`/:id/{preview,launch,cancel,recipients}`), `/api/settings`
- Lienzo de flujos: `/api/flow-boards` (`/:id`, `/:id/{check,publish,pause,duplicate}`, `/ai` para armarlo o cambiarlo con IA); instrucciones con IA: `/api/chatbots/:id/prompt-edit`
- Agenda: `/api/services` (`/:id/slots`), `/api/appointments` (`/:id/cancel`), `/api/agenda/info`
- Notificaciones: `/api/notifications`, `/api/notifications/read`
- Contactos: `/api/contacts/:id`
- Registros, uso de IA y estadísticas: `/api/logs`, `/api/ai-runs`, `/api/stats`
- Cobro: `GET /api/billing`, `POST /api/billing/{checkout,confirm,portal,cancel}`, `/api/plans` (crear/editar: superadmin; al dueño de una cuenta solo le muestra los planes que puede contratar, sin ids del proveedor ni el tope de IA), `GET /api/billing/overview` (superadmin)
- Sistema: `GET /api/system/status` (superadmin)

Públicas:

- Registro y contraseñas: `GET /api/signup/info` (incluye los planes que se pueden pagar), `POST /api/signup` (con `plan` y `provider` opcionales: devuelve `checkout_url` para pagar en ese momento), `POST /api/verify-email`, `POST /api/forgot-password`, `POST /api/reset-password` (con límite de intentos por IP).
- Salud: `GET /health`, `GET /health/ready`. Cobro: `POST /webhook/billing/{stripe,mercadopago}` (firmados) y `GET /pago/{stripe,mercadopago}` (regreso desde la página de pago al panel).
- Webhooks: `GET|POST /webhook/:token`. El token es una URL secreta por canal; `GET` sirve para la verificación de Meta.
- Chat web: `/webchat/:token/{config,session,messages}`, con CORS y límite de 15 mensajes por minuto por sesión.
- Imágenes firmadas: `GET /media/:id?e=…&s=…`.
- Calendario: `GET /calendar/:token.ics`.

Actualización desde la versión anterior: la migración `002` pasa automáticamente todo a una "Cuenta principal" y convierte el WhatsApp de cada chatbot en un canal, **conservando la URL del webhook** para que Evolution siga funcionando sin reconfigurar.

## Operación y resiliencia

- Si PostgreSQL se reinicia, el backend se reconecta solo (no hace falta reiniciarlo).
- Si el backend se reinicia a mitad de una conversación, al arrancar retoma los mensajes sin responder de los últimos 15 minutos.
- Si la IA no responde ni al reintentar, el equipo recibe el aviso "⚠️ Un cliente espera respuesta" con el enlace a la conversación.
- Los webhooks salientes validan la IP de destino al conectar (bloquean la red interna, también ante DNS cambiante) y no siguen redirecciones.
- Detalles de la última auditoría y una lista de verificación para el servidor: [AUDITORIA.md](AUDITORIA.md).

## Notas y límites de esta versión

- La cola es durable y segura con varios procesos, sin Redis: cada conversación se atiende con un arrendamiento (*lease*) en PostgreSQL (un solo proceso a la vez) y un barrido cada 30 s retoma mensajes sin responder si se perdió un temporizador o un proceso murió a la mitad (ventana de 15 min; los errores de la IA no se reintentan en bucle). Los límites de intentos (inicio de sesión, registro, chat web, API) se guardan en PostgreSQL y los comparten todas las réplicas. Detalle en [escalar y modelos](docs/escalar-y-modelos.md).
- La recuperación de conocimiento es por palabras por defecto y solo entra en juego si el conocimiento excede el presupuesto (24 000 caracteres). Busca por partes: de un catálogo o PDF largo toma los renglones que responden, reconoce sinónimos, conjugaciones y faltas de ortografía, y le avisa al asistente que hay más para que no niegue lo que no ve. Si necesitas que entienda preguntas todavía más distintas a tu texto, activa la **búsqueda semántica** (pgvector) con `./riverrun semantic` (ver [activación](docs/semantic-activation.md)): conserva las palabras clave como respaldo si el proveedor falla.
- Se ignoran grupos, estados y canales de WhatsApp.
- El cobro es automático con Stripe y/o Mercado Pago (ver arriba). Sin ninguno configurado, sigue siendo manual: activas el plan en **Cuentas**.
- Los mensajes con más de 30 minutos de antigüedad (p. ej. al reconectar el teléfono) se guardan pero no se contestan automáticamente.
- Una conversación **cerrada** se reabre (con su memoria) cuando el cliente vuelve a escribir.
- La verificación cubre cifras, links, correos, teléfonos y afirmaciones de "tenemos / ofrecemos / incluye / aceptamos", existencia, políticas, plazos, promesas y días de apertura (ver *Cómo decide y valida*). Lo que no sea una afirmación de ese tipo (tono, recomendaciones, matices) sigue dependiendo del prompt; el modo estricto añade un juez de IA para esos casos.
