# Asistentes de IA externos (servidor MCP)

Riverrun publica un servidor MCP en `/mcp` para que un asistente de IA externo (Grok Bot u otro que acepte servidores
MCP remotos) consulte la información de una cuenta. Por ahora es **de solo lectura**: no cambia nada, no manda
mensajes a clientes y no sube archivos. Las acciones con aprobación llegan en una etapa posterior (G2 del plan).

## Conectar Grok Bot

1. Un administrador entra a **Integraciones → Asistentes de IA (MCP)** y crea una llave: nombre (por ejemplo «Grok Bot
   inventario»), qué puede consultar (áreas) y cuándo vence (7, 30 o 90 días). La llave (`rrm_…`) se muestra **una sola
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
| `datos` | Estadísticas | `estadisticas` |

Lo que escriben los clientes (conversaciones, notas, nombres) se entrega marcado como dato, no como instrucción.

## Cómo funciona por dentro

- MCP sin estado sobre JSON-RPC 2.0: `initialize`, `ping`, `tools/list` y `tools/call`; las notificaciones responden
  202 (también las respuestas del cliente) y `GET`/`DELETE` responden 405. Versiones del protocolo: 2025-11-25, 2025-06-18 y 2025-03-26.
- Cada llamada usa una sesión del panel del usuario que creó la llave (`user_sessions.via = 'mcp'`, 12 horas) y pasa
  por las mismas rutas, permisos y validaciones que el Copiloto, con un llamador que rechaza todo lo que no sea `GET`.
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

## Rutas del panel

- `GET /api/mcp-keys`: si está encendido, la dirección, las áreas y las llaves de la cuenta.
- `POST /api/mcp-keys`: `{ name, areas, days }`; devuelve la llave una sola vez.
- `DELETE /api/mcp-keys/:id`: revoca.
- `GET /api/mcp-activity`: las últimas 100 llamadas.

Todas son solo para administradores.

## Variables

- `MCP_ENABLED` (por omisión `true`): `false` apaga `/mcp` (responde 404) y la pantalla lo dice.
- `MCP_CALLS_PER_MINUTE` (por omisión `60`).

Al actualizar el servidor: migración `139_mcp_keys.sql`.
