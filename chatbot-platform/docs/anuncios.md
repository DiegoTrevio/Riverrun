# Anuncios de todas las redes

La pantalla **Anuncios** (`#/anuncios`, solo administradores) junta en un lugar los administradores de anuncios de cada red: cuánto se gasta hoy, en 7 y en 30 días, qué campañas están activas, cuáles tienen un problema y qué hay que revisar. En esta primera etapa **solo se ve**: pausar, cambiar presupuestos y crear anuncios llegan después.

## Cómo funciona

Todo pasa por la API de anuncios de [Zernio](https://docs.zernio.com) con la misma llave de la plataforma y el mismo perfil de Zernio del negocio (ver [zernio.md](zernio.md)). No hay apps propias en Meta, Google ni TikTok.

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

## Costo

Zernio cobra 0.01 USD por anuncio activo al mes, con 500 gratis por cuenta de Zernio (sumando todos los negocios). **Sin tarjeta registrada en Zernio, la sincronización se detiene al llegar a 500**; el panel lo dice con un aviso. Cada conexión de anuncios también cuenta como cuenta conectada en Zernio; hoy no cuenta contra el límite de redes del plan.

## Al actualizar el servidor

`./riverrun update` aplica las migraciones 142 (anuncios) y 143 (historia de Actividad). No hay variables nuevas: basta con la llave de Zernio en *Sistema → Redes sociales*.

Código: `src/ads/ads.ts` (conexión, sincronización y resumen), `src/routes/ads.ts` (rutas), `public/js/ads.js` (pantalla). Pruebas: `test/ads.test.ts` y `npm run test:ads:ux`.

## Actividad

La pantalla **Actividad** (`#/actividad`, solo administradores) junta en una línea de tiempo lo que pasó y lo que está en curso en el negocio, con quién lo hizo (una persona, la IA, la red o «Automático»):

| Tipo | De dónde sale |
|---|---|
| Anuncios | `ad_events`: conectar y desconectar (con la persona), campañas nuevas, cambios de estado (rechazada, pausada…) y de presupuesto, y las que ya no están; además el gasto de cada día por moneda (`ad_daily`) |
| Publicaciones | `social_publications`: borrador, programada, publicada, en parte o fallida, con sus redes |
| Contenido y publicidad | `creative_jobs`: en fila, haciéndose (con avance), listo o con falla |
| Campañas | `campaigns` de mensajes o correo: programada, enviándose, enviada o cancelada |
| La IA | `copilot_actions` del Copiloto o de un asistente de IA conectado: hecho, no pudo, deshecho o rechazado |

Arriba, **En curso ahora**: trabajos de contenido en fila o haciéndose, publicaciones enviándose o programadas para los próximos 7 días, campañas enviándose o programadas, anuncios trayendo cifras y propuestas de la IA esperando aprobación. Mientras haya algo en curso, la pantalla se pone al día sola cada 15 segundos.

Filtros por tipo, red y persona (quedan en la dirección: `#/actividad?tipo=anuncios&red=meta&persona=<id>`). Se ven los últimos 90 días, 50 a la vez con «Ver más».

`ad_events` lo llena la sincronización de anuncios (migración `143_ad_events.sql`): compara la foto nueva con la guardada; la primera sincronización de una conexión no anota «campañas nuevas» (serían todas) y las que ya no están solo se anotan si la lista llegó completa. Como Riverrun todavía no cambia anuncios, esos cambios se muestran hechos «en la red».

API: `GET /api/activity?type=&network=&user=&before=&limit=` devuelve `items` (lo más nuevo primero) y `next_before`; la primera página trae además `now`, `people` y `networks`. Código: `src/activity/activity.ts`, `src/routes/activity.ts`, `public/js/activity.js`. Pruebas: `test/activity.test.ts` y `npm run test:ads:ux`.
