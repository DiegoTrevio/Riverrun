import path from 'node:path';
import { capValue, runtimeEnv, validateConfig } from './config-check.js';
import { parseAlertMute } from './alert-mute.js';
import { usableGraphVersion } from './graph-version.js';

function env(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function rolloutAccounts(value: string): string[] {
  if (!value.trim()) return [];
  const ids = [...new Set(value.split(',').map(id => id.trim().toLowerCase()))];
  if (ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))) throw new Error('KNOWLEDGE_SEARCH_ACCOUNT_IDS debe contener UUID separados por comas.');
  return ids;
}

function monitorLimit(name: string, fallback: number, max: number) {
  const value = Number(env(name,String(fallback)));
  if (!Number.isFinite(value) || value < 0 || value > max) throw new Error('Umbral de supervisión inválido: '+name);
  return value;
}

/** Un número mayor que cero; si la variable trae otra cosa, el valor por omisión (un NaN apagaría el límite). */
function positiveOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function list(value: string): string[] {
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Un valor desconocido se rechaza: un typo que dejara los envíos reales en una prueba sería peor que no arrancar. */
function outboundMode(value: string): 'live' | 'sandbox' {
  if (value === 'live' || value === 'sandbox') return value;
  throw new Error('OUTBOUND_MODE debe ser "live" o "sandbox" (valor recibido: ' + JSON.stringify(value.slice(0, 20)) + ').');
}

function quotePdfBackend(value: string): 'soffice' | 'gotenberg' | 'fake' {
  if (value === 'soffice' || value === 'gotenberg' || value === 'fake') return value;
  throw new Error('QUOTE_PDF_BACKEND debe ser "soffice", "gotenberg" o "fake" (valor recibido: ' + JSON.stringify(value.slice(0, 20)) + ').');
}

const aiBaseUrl = env('OPENROUTER_BASE_URL', env('OPENAI_BASE_URL', 'https://openrouter.ai/api/v1')).replace(/\/$/, '');
const useOpenRouter = new URL(aiBaseUrl).hostname === 'openrouter.ai';

export const config = {
  port: Number(env('PORT', '3000')),
  host: env('HOST', '0.0.0.0'),
  databaseUrl: env('DATABASE_URL', 'postgres://chatbot:chatbot@localhost:5432/chatbot'),
  /** Base de datos: tiempos límite (0 = sin límite), tamaño del pool y espera máxima de una migración por un candado. */
  db: {
    statementTimeoutMs: Math.max(0, Number(env('DB_STATEMENT_TIMEOUT_MS', '60000')) || 0),
    idleTxTimeoutMs: Math.max(0, Number(env('DB_IDLE_TX_TIMEOUT_MS', '60000')) || 0),
    poolMax: Math.max(2, Number(env('DB_POOL_MAX', '')) || Math.max(10, Number(env('QUEUE_CONCURRENCY', '2')) * 3 + 4)),
    migrationLockTimeoutMs: Math.max(0, Number(env('MIGRATION_LOCK_TIMEOUT_MS', '30000')) || 0),
  },
  /** URL con la que Evolution API puede llegar a este backend (p.ej. http://backend:3000 en docker). */
  webhookBaseUrl: env('WEBHOOK_BASE_URL', 'http://localhost:3000').replace(/\/$/, ''),
  /**
   * URL pública (HTTPS) del backend: la usan Telegram, Meta (Messenger/Instagram),
   * el chat web y los enlaces de imágenes. Si no se define, se usa WEBHOOK_BASE_URL.
   */
  publicBaseUrl: env('PUBLIC_BASE_URL', env('WEBHOOK_BASE_URL', 'http://localhost:3000')).replace(/\/$/, ''),
  telegramApiUrl: env('TELEGRAM_API_URL', 'https://api.telegram.org').replace(/\/$/, ''),
  metaGraphUrl: env('META_GRAPH_URL', 'https://graph.facebook.com').replace(/\/$/, ''),
  /**
   * App de Meta para publicar directo en Facebook e Instagram, sin Zernio. Va aparte de META_APP_ID a propósito: aquella
   * apaga los mensajes de Facebook e Instagram por Zernio en toda la instalación; esta no toca los mensajes de nadie.
   */
  metaPublish: {
    appId: env('META_PUBLISH_APP_ID', ''),
    appSecret: env('META_PUBLISH_APP_SECRET', ''),
    graphVersion: env('META_PUBLISH_GRAPH_VERSION', 'v25.0'),
  },
  /** App de Meta de la plataforma: cada negocio conecta Facebook e Instagram con un botón. */
  meta: {
    appId: env('META_APP_ID', ''),
    appSecret: env('META_APP_SECRET', ''),
    /** Configuración de «Facebook Login for Business» (opcional; si falta se piden los permisos uno por uno). */
    configId: env('META_CONFIG_ID', ''),
    /** Token que Meta envía al verificar el webhook; vacío = derivado de la clave del servidor. */
    verifyToken: env('META_VERIFY_TOKEN', ''),
    graphVersion: usableGraphVersion(env('META_GRAPH_VERSION', '')),
    dialogUrl: env('META_DIALOG_URL', 'https://www.facebook.com').replace(/\/$/, ''),
  },
  /** Base de la API de Zernio (https://zernio.com/api + /v1). */
  zernioApiUrl: env('ZERNIO_API_URL', 'https://zernio.com/api/v1').replace(/\/$/, ''),
  /**
   * Motor creativo (docs/motor-creativo.md): servicio interno de Docker. Sin MOTOR_TOKEN el módulo Contenido queda
   * apagado y sus rutas responden 503. Las esperas (fijas): peticiones normales, descargas de piezas y cada cuánto se
   * consulta un trabajo en curso.
   */
  motor: {
    url: env('MOTOR_URL', 'http://motor:8790').replace(/\/$/, ''),
    token: env('MOTOR_TOKEN', ''),
    timeoutMs: 30_000,
    downloadTimeoutMs: 120_000,
    pollSeconds: 10,
  },
  uploadsDir: path.resolve(env('UPLOADS_DIR', './data/uploads')),
  /** Cotizaciones: el Word del negocio se convierte a PDF con LibreOffice (o con un servicio Gotenberg si se configura). */
  quotes: {
    pdfBackend: quotePdfBackend(env('QUOTE_PDF_BACKEND', env('QUOTE_PDF_URL') ? 'gotenberg' : 'soffice')),
    pdfUrl: env('QUOTE_PDF_URL').replace(/\/$/, ''),
    sofficePath: env('SOFFICE_PATH', 'soffice'),
    timeoutMs: Number(env('QUOTE_PDF_TIMEOUT_MS', '60000')),
  },
  adminUser: env('ADMIN_USER', 'admin'),
  adminPassword: env('ADMIN_PASSWORD', ''),
  sessionSecret: env('SESSION_SECRET', ''),
  /**
   * INF-6: llave de los datos cifrados en la base (tokens de Google y Outlook, 2FA, credenciales de canales), aparte de
   * SESSION_SECRET: cambiar una no rompe la otra. DATA_KEYS_OLD (separadas por coma) solo descifran, durante una rotación.
   * Sin DATA_KEY se sigue usando la llave derivada de SESSION_SECRET (formato v1, el de antes).
   */
  /** Etapa 7: días que se conserva la bitácora de seguridad (aunque la cuenta ya no exista). */
  securityLogDays: Math.max(30, Number(env('SECURITY_LOG_DAYS', '365')) || 365),
  /** Umbrales de las reglas de detección (etapa 7); ver .env.example. */
  securityRules: {
    stuffingFailures: Math.max(3, Number(env('SECURITY_STUFFING_FAILURES', '8')) || 8),
    stuffingEmails: Math.max(2, Number(env('SECURITY_STUFFING_EMAILS', '5')) || 5),
    globalFailures: Math.max(10, Number(env('SECURITY_GLOBAL_FAILURES', '100')) || 100),
    bruteForceFailures: Math.max(3, Number(env('SECURITY_BRUTEFORCE_FAILURES', '10')) || 10),
    exportsPerHour: Math.max(2, Number(env('SECURITY_EXPORTS_PER_HOUR', '5')) || 5),
    erasuresPerHour: Math.max(2, Number(env('SECURITY_ERASURES_PER_HOUR', '25')) || 25),
    alertsPerHour: Math.max(1, Number(env('SECURITY_ALERTS_PER_HOUR', '10')) || 10),
    /** Minutos que una IP que prueba listas de contraseñas queda sin poder entrar (0 = no se bloquea, solo se avisa). */
    autoblockMinutes: Math.max(0, Number(env('SECURITY_AUTOBLOCK_MINUTES', '60')) || 0),
  },
  dataKey: env('DATA_KEY', ''),
  dataKeysOld: env('DATA_KEYS_OLD', '').split(',').map((x) => x.trim()).filter(Boolean),
  secureCookies: env('SECURE_COOKIES', 'false') === 'true',
  /** Contraseñas filtradas (Have I Been Pwned por rango). `off` la apaga: decide solo la lista local. */
  pwnedPasswordsUrl: env('PWNED_PASSWORDS_URL', 'https://api.pwnedpasswords.com/range/'),
  /** Costo de scrypt: `test` solo para la suite (config-check lo rechaza con HTTPS); cualquier otro valor usa el normal. */
  passwordHashCost: (env('PASSWORD_HASH_COST', 'standard') === 'test' ? 'test' : 'standard') as 'standard' | 'test',
  evolution: {
    url: env('EVOLUTION_URL', 'http://localhost:8080').replace(/\/$/, ''),
    apiKey: env('EVOLUTION_API_KEY', ''),
    /** Imagen configurada en docker-compose.yml (la recibe también el backend para compararla con la versión que responde). */
    image: env('EVOLUTION_IMAGE', ''),
  },
  openai: {
    apiKey: env('OPENROUTER_API_KEY', env('OPENAI_API_KEY', '')),
    baseUrl: aiBaseUrl,
    /** Modelo del asistente. Con OpenRouter, GPT-6 Luna: unas 4 veces más barato que gpt-4.1-mini (docs/escalar-y-modelos.md). */
    defaultModel: env('OPENROUTER_MODEL', env('OPENAI_MODEL', useOpenRouter ? 'openai/gpt-6-luna' : 'gpt-4.1-mini')),
    /** Modelos de respaldo (separados por coma): si el principal falla o está saturado, OpenRouter prueba estos en orden. */
    // "none" desactiva el modelo de respaldo.
    fallbackModels: env('OPENROUTER_FALLBACK_MODELS', '').split(',').map((m) => m.trim()).filter((m) => m && m !== 'none'),
    summaryModel: env('OPENROUTER_SUMMARY_MODEL', env('OPENAI_SUMMARY_MODEL', useOpenRouter ? 'openai/gpt-4.1-mini' : 'gpt-4.1-mini')),
    transcriptionModel: env('OPENROUTER_TRANSCRIPTION_MODEL', env('OPENAI_TRANSCRIPTION_MODEL', useOpenRouter ? 'google/gemini-3.5-flash-lite' : 'gpt-4o-mini-transcribe')),
    /** Lee las fotos y los PDF que mandan los clientes (necesita un modelo que vea imágenes y documentos). */
    mediaModel: env('OPENROUTER_MEDIA_MODEL', env('OPENAI_MEDIA_MODEL', useOpenRouter ? 'google/gemini-3.5-flash-lite' : 'gpt-4.1-mini')),
    timeoutMs: Number(env('OPENROUTER_TIMEOUT_MS', env('OPENAI_TIMEOUT_MS', '45000'))),
    /**
     * Tope por contacto y hora (AI-15): turnos de IA (pasado el tope, el asistente se pausa una hora) y lecturas de
     * medios (audio, foto, PDF; pasado el tope, el archivo se guarda sin leer). 0 = sin tope; un valor que no es entero
     * ≥ 0 usa el de por omisión y la revisión de configuración avisa.
     */
    turnsPerContactHour: capValue('AI_TURNS_PER_CONTACT_HOUR', env('AI_TURNS_PER_CONTACT_HOUR')),
    mediaPerContactHour: capValue('AI_MEDIA_PER_CONTACT_HOUR', env('AI_MEDIA_PER_CONTACT_HOUR')),
  },
  knowledgeSearch: {
    forceOff: env('KNOWLEDGE_SEARCH_FORCE_OFF','false')==='true',
    minSimilarity: monitorLimit('KNOWLEDGE_MIN_SIMILARITY',0.25,1),
    pricePerMillion: env('EMBEDDING_PRICE_PER_MILLION') ? monitorLimit('EMBEDDING_PRICE_PER_MILLION',0,10000) : null as number|null,
    enabled: env('KNOWLEDGE_SEARCH_ENABLED', 'false') === 'true',
    accountIds: rolloutAccounts(env('KNOWLEDGE_SEARCH_ACCOUNT_IDS')),
    model: env('OPENROUTER_EMBEDDING_MODEL', useOpenRouter ? 'openai/text-embedding-3-small' : 'text-embedding-3-small'),
  },
  knowledgeMonitor: {
    enabled: env('KNOWLEDGE_MONITOR_ENABLED','true') === 'true',
    pendingMinutes: monitorLimit('KNOWLEDGE_ALERT_PENDING_MINUTES',15,1440),
    fallbackRatio: monitorLimit('KNOWLEDGE_ALERT_FALLBACK_RATIO',0.05,1),
    minAttempts: monitorLimit('KNOWLEDGE_ALERT_MIN_ATTEMPTS',20,10000),
    latencyMs: monitorLimit('KNOWLEDGE_ALERT_P95_MS',10000,300000),
    hourlyUsd: monitorLimit('KNOWLEDGE_ALERT_HOURLY_USD',5,100000),
  },
  /**
   * Copiloto: el ayudante con IA del panel que hace cambios por quien se lo pide (docs/copiloto.md). Además de este
   * interruptor general, cada cuenta lo tiene encendido por omisión y se puede apagar en Cuentas
   * (`accounts.copilot_enabled`, migración 114).
   */
  /**
   * Cotizador escrito: traduce una vez el texto de precios y reglas de un negocio a su calculadora. Es una traducción
   * exigente y rara (al configurar), así que usa un modelo más capaz que el de las conversaciones.
   */
  quoteBuilder: {
    model: env('OPENROUTER_QUOTE_BUILDER_MODEL', useOpenRouter ? 'google/gemini-3.8-flash' : 'gpt-4.1'),
  },
  /**
   * Anuncios que abren WhatsApp (docs/anuncios.md): «Lanzar» gasta dinero de verdad en la cuenta publicitaria del negocio,
   * así que viene apagado. Con `ADS_LAUNCH_ENABLED=true` un administrador puede lanzar (con su código) un anuncio ya
   * revisado cuyo presupuesto diario no pase de `ADS_MAX_DAILY_BUDGET` (en la moneda de la cuenta publicitaria).
   */
  ads: {
    launchEnabled: env('ADS_LAUNCH_ENABLED', 'false') === 'true',
    maxDailyBudget: positiveOr(Number(env('ADS_MAX_DAILY_BUDGET', '1000')), 1000),
  },
  /**
   * Meta Ads MCP oficial (https://mcp.facebook.com/ads): conecta cada negocio directo con el servidor MCP remoto de
   * Meta Ads para leer reportes, crear/editar campañas, creativos, audiencias, catálogos, píxeles y experimentos.
   */
  metaAdsMcp: {
    enabled: env('META_ADS_MCP_ENABLED', 'true') === 'true',
    defaultUrl: env('META_ADS_MCP_URL', 'https://mcp.facebook.com/ads').replace(/\/$/, ''),
    timeoutMs: positiveOr(Number(env('META_ADS_MCP_TIMEOUT_MS', '30000')), 30_000),
  },
  /**
   * Conexión MCP (`/mcp`): asistentes de IA externos como Grok Bot usan las herramientas de lectura del Copiloto con una
   * llave por persona (docs/mcp.md). `MCP_ENABLED=false` la apaga para todas las cuentas.
   */
  mcp: {
    enabled: env('MCP_ENABLED', 'true') === 'true',
    /** Llamadas a herramientas por llave y por minuto. */
    perMinute: positiveOr(Number(env('MCP_CALLS_PER_MINUTE', '60')), 60),
  },
  /**
   * Equipo de agentes (src/team/scheduler.ts): cuántos turnos con IA corren a la vez en este proceso. Los agentes de
   * reglas (sin IA) van por un carril aparte y no cuentan contra estos topes.
   */
  team: {
    /** Turnos con IA a la vez, sumando todas las cuentas. */
    maxConcurrent: Math.max(1, Math.floor(positiveOr(Number(env('TEAM_MAX_CONCURRENT', '12')), 12))),
    /** Turnos con IA a la vez de una misma cuenta: una cuenta con muchos agentes no acapara los lugares. */
    maxPerAccount: Math.max(1, Math.floor(positiveOr(Number(env('TEAM_MAX_PER_ACCOUNT', '5')), 5))),
    /**
     * Veces al día que un agente puede despertar al instante a otro de la misma cuenta al dejarle trabajo. Frena un ciclo
     * entre agentes que gaste IA sin parar: al llegar al tope, el que recibe espera la vuelta de cada minuto. 0 = nunca
     * despertar al instante.
     */
    wakesPerDay: Math.max(0, Math.floor(Number(env('TEAM_WAKES_PER_DAY', '60')) || 0)),
  },
  copilot: {
    enabled: env('COPILOT_ENABLED', 'true') === 'true',
    /** Un modelo capaz de encadenar herramientas; con límites de gasto necesita su precio en ai_prices. */
    model: env('OPENROUTER_COPILOT_MODEL', useOpenRouter ? 'deepseek/deepseek-v4.1-flash-1017' : 'gpt-4.1'),
    /** Respaldos del Copiloto (deben saber usar herramientas); vacío o "none" = ninguno. */
    fallbackModels: env('OPENROUTER_COPILOT_FALLBACK_MODELS', '').split(',').map((m) => m.trim()).filter((m) => m && m !== 'none'),
    // Topes por pedido: alcanzan para armar un agente completo (crearlo, sus preguntas, su flujo) en un solo pedido.
    maxSteps: Number(env('COPILOT_MAX_STEPS', '16')),
    maxToolCalls: Number(env('COPILOT_MAX_TOOL_CALLS', '40')),
    maxChanges: Number(env('COPILOT_MAX_CHANGES', '30')),
    maxProposals: Number(env('COPILOT_MAX_PROPOSALS', '8')),
    turnSeconds: Number(env('COPILOT_TURN_SECONDS', '300')),
    turnMaxUsd: Number(env('COPILOT_TURN_MAX_USD', '1')),
    /** Herramientas por paquetes (núcleo + los que hacen falta); false = todas en cada paso, como antes. */
    toolPacks: env('COPILOT_TOOL_PACKS', 'true') !== 'false',
    /** Horas que vive un archivo adjunto al Copiloto (foto, PDF, CSV). */
    fileHours: Math.max(1, Number(env('COPILOT_FILE_HOURS', '24')) || 24),
    /** Acciones delicadas que se confirman con el código escrito en la tarjeta; false = el Copiloto no las propone. */
    // Sin verificación en dos pasos no hay código que escribir: el Copiloto no propone esas acciones.
    codeActions: env('COPILOT_CODE_ACTIONS', 'true') !== 'false' && env('MFA_REQUIRED', 'false') === 'true',
    /** «Confirmar y seguir»: cuántas continuaciones seguidas puede encadenar un pedido (0 = nunca sigue solo). */
    maxContinuations: Math.max(0, Number(env('COPILOT_MAX_CONTINUATIONS', '4')) || 0),
    turnsPerHour: Number(env('COPILOT_TURNS_PER_HOUR', '30')),
    /** Pedidos al Copiloto en curso a la vez por cuenta (AI-16). 0 = sin tope; un valor inválido usa 3 (y se avisa). */
    concurrentPerAccount: capValue('COPILOT_CONCURRENT_PER_ACCOUNT', env('COPILOT_CONCURRENT_PER_ACCOUNT')),
    accountTurnsPerDay: Number(env('COPILOT_ACCOUNT_TURNS_PER_DAY', '300')),
    /** Tope de gasto del Copiloto por cuenta en 24 horas, en USD (0 = sin tope; aparte del presupuesto de IA). */
    accountUsdPerDay: Math.max(0, Number(env('COPILOT_ACCOUNT_USD_PER_DAY', '3')) || 0),
    proposalMinutes: Number(env('COPILOT_PROPOSAL_MINUTES', '30')),
    undoDays: Number(env('COPILOT_UNDO_DAYS', '7')),
    retentionDays: Number(env('COPILOT_RETENTION_DAYS', '90')),
  },
  logRetentionDays: Number(env('LOG_RETENTION_DAYS', '30')),
  /** Días que se conserva el detalle técnico de cada respuesta de la IA (después solo queda consumo y costo). */
  aiRunDetailDays: Number(env('AI_RUN_DETAIL_DAYS', '14')),
  /**
   * Proxies delante del backend en los que se confía para conocer la IP real (X-Forwarded-For).
   * 1 = solo el proxy inmediato (Caddy). 0 = ninguno (backend expuesto directamente).
   * Confiar en todos permitiría falsear la IP y saltarse los límites por IP.
   */
  trustProxyHops: Number(env('TRUST_PROXY_HOPS', '1')),
  /** Permitir webhooks salientes hacia redes internas (solo para pruebas o redes controladas). */
  emailPollSeconds: Math.max(15, Number(env('EMAIL_POLL_SECONDS', '60'))),
  allowPrivateWebhooks: env('ALLOW_PRIVATE_WEBHOOKS', 'false') === 'true',
  schedulerIntervalMs: Number(env('SCHEDULER_INTERVAL_MS', '5000')),
  /** Tiempo máximo de una tarea programada (recordatorio, campaña, sincronización…) antes de cortarla y reintentarla. */
  jobTimeoutMs: Math.max(1000, Number(env('JOB_TIMEOUT_MS', '180000')) || 180000),
  /** Vigilante: un bucle de trabajo sin avanzar este tiempo, o el proceso bloqueado, hacen que se reinicie. WATCHDOG=off lo apaga. */
  watchdog: {
    enabled: env('WATCHDOG', 'on') !== 'off',
    stallMs: Math.max(60_000, Number(env('WATCHDOG_STALL_MS', '600000')) || 600000),
    blockMs: Math.max(10_000, Number(env('WATCHDOG_BLOCK_MS', '60000')) || 60000),
  },
  /** Al apagar: tiempo máximo para terminar lo que está en curso (menor que stop_grace_period de compose, 300 s). */
  shutdownTimeoutMs: Math.max(1000, Number(env('SHUTDOWN_TIMEOUT_MS', '240000')) || 240000),
  queue: {
    concurrency: Math.max(1, Math.min(6, Number(env('QUEUE_CONCURRENCY', '2')) || 2)),
    attempts: Math.max(1, Math.min(20, Number(env('QUEUE_MAX_ATTEMPTS', '3')) || 3)),
    retryMs: Math.max(50, Number(env('QUEUE_RETRY_MS', '60000')) || 60000),
    maxRetryMs: Math.max(50, Number(env('QUEUE_MAX_RETRY_MS', '900000')) || 900000),
    pollMs: Math.max(50, Number(env('QUEUE_POLL_MS', '500')) || 500),
    role: env('PROCESS_ROLE', 'all'),
  },
  /** Correo saliente (verificación, recuperación de contraseña, avisos). Sin SMTP_URL, los correos van al registro. */
  mail: {
    /** SMTP_URL manda; si no hay y sí hay RESEND_API_KEY, se usa el SMTP de Resend con esa llave, por el puerto 2465
     *  (SMTPS como el 465, que DigitalOcean y otros proveedores de servidores bloquean). */
    smtpUrl: env('SMTP_URL', '') || (env('RESEND_API_KEY', '') ? `smtps://resend:${encodeURIComponent(env('RESEND_API_KEY', ''))}@smtp.resend.com:2465` : ''),
    /** Llave de Resend (también sirve para revisar en su API si el dominio del remitente está verificado). */
    resendApiKey: env('RESEND_API_KEY', ''),
    provider: (env('SMTP_URL', '') ? 'smtp' : env('RESEND_API_KEY', '') ? 'resend' : '') as 'smtp' | 'resend' | '',
    from: env('MAIL_FROM', 'Chatbots <no-responder@localhost>'),
  },
  /**
   * Canal de correo por reenvío: el negocio reenvía su buzón a <alias>@EMAIL_INBOUND_DOMAIN, Resend lo recibe y avisa a
   * /email/resend (firmado con RESEND_WEBHOOK_SECRET), y las respuestas salen por la API de Resend (RESEND_API_KEY)
   * desde esa misma dirección. El dominio debe estar verificado en Resend para enviar y recibir.
   */
  emailInbound: {
    domain: env('EMAIL_INBOUND_DOMAIN', '').trim().toLowerCase(),
    webhookSecret: env('RESEND_WEBHOOK_SECRET', ''),
  },
  /**
   * Campañas por correo: salen por la API de Resend desde <alias>@EMAIL_CAMPAIGN_DOMAIN, un subdominio aparte (p. ej.
   * envios.tudominio.com) para que una campaña con quejas no dañe la entrega de las respuestas ni de los correos del
   * sistema. Las respuestas del cliente van a la dirección de reenvío del canal (Reply-To). Sin este dominio no se
   * pueden enviar campañas de correo.
   */
  emailCampaigns: {
    domain: env('EMAIL_CAMPAIGN_DOMAIN', '').trim().toLowerCase(),
    /** Tope de correos de campaña por negocio al día, ya calentado el dominio. */
    dailyMax: Math.max(1, Number(env('EMAIL_CAMPAIGN_DAILY_MAX', '5000')) || 5000),
    /** Llamadas por segundo a la API de Resend desde este servidor (su límite por cuenta es 2 por omisión). */
    apiPerSecond: Math.max(1, Number(env('RESEND_API_PER_SECOND', '2')) || 2),
  },
  /**
   * Verificación en dos pasos (código de una app de autenticación). Apagada (por defecto): se entra solo con correo y
   * contraseña (o Google), y las acciones delicadas no piden código. MFA_REQUIRED=true la vuelve obligatoria.
   */
  mfa: {
    required: env('MFA_REQUIRED', 'false') === 'true',
  },
  /** Autoregistro de empresas. */
  signup: {
    enabled: env('SIGNUP_ENABLED', 'true') === 'true',
    trialDays: Number(env('TRIAL_DAYS', '14')),
    /** Cuentas nuevas por día en toda la plataforma (al 80 % se avisa al superadministrador). */
    dailyMax: Number(env('SIGNUP_DAILY_MAX', '200')),
    /** Exigir correo verificado para conectar canales reales. Sin SMTP conviene "false". */
    // En producción el correo siempre se verifica (la tarjeta solo se pide con el correo verificado).
    requireEmail: env('SIGNUP_REQUIRE_EMAIL', 'true') === 'true' || runtimeEnv() === 'production',
    /** Correo del superadmin para avisos (cuentas nuevas, pruebas que vencen, gasto alto). */
    superadminEmail: env('SUPERADMIN_EMAIL', ''),
    /** Lo no urgente llega en un solo correo al día (false: un correo por aviso, como antes). */
    superadminDigest: env('SUPERADMIN_DIGEST', 'true') !== 'false',
    /** Hora de México desde la que sale el resumen diario. */
    superadminDigestHour: Math.min(23, Math.max(0, Number(env('SUPERADMIN_DIGEST_HOUR', '8')) || 0)),
    /** Límites de la prueba gratuita (0 = sin límite). Evitan que una prueba sin tarjeta gaste IA sin tope. */
    trialLimits: {
      messages: Number(env('TRIAL_MAX_MESSAGES', '300')),
      channels: Number(env('TRIAL_MAX_CHANNELS', '2')),
      users: Number(env('TRIAL_MAX_USERS', '3')),
      chatbots: Number(env('TRIAL_MAX_CHATBOTS', '2')),
      socialAccounts: Number(env('TRIAL_MAX_SOCIAL_ACCOUNTS', '2')),
      /** Archivos que sube una cuenta en prueba (IN-19). */
      storageMb: Number(env('TRIAL_MAX_STORAGE_MB', '200')),
    },
    /**
     * Topes de un plan que no tiene los suyos (0 = sin tope): gasto de IA al mes en USD y megabytes de archivos. El
     * superadmin los cambia por plan en Planes y cobro; estos aplican mientras el plan los deje vacíos.
     */
    planDefaultAiUsd: Number(env('PLAN_DEFAULT_AI_USD', '20')),
    planDefaultStorageMb: Number(env('PLAN_DEFAULT_STORAGE_MB', '1024')),
    /** Gasto de IA al mes de una cuenta en prueba, en USD (0 = sin tope). Los planes llevan el suyo (PAY-20). */
    trialAiUsd: Number(env('TRIAL_AI_USD', '5')),
    /** Direcciones públicas de tus términos y tu aviso de privacidad (se enlazan en el registro). */
    termsUrl: env('TERMS_URL', ''),
    privacyUrl: env('PRIVACY_URL', ''),
    /** Aviso de privacidad propio (/privacidad): quién es el responsable y dónde se ejercen los derechos ARCO. */
    privacyCompany: env('PRIVACY_COMPANY', ''),
    privacyAddress: env('PRIVACY_ADDRESS', ''),
    privacyContact: env('PRIVACY_CONTACT', ''),
    /** Versión de los términos que se acepta al registrarse (p. ej. "2026-10"); se guarda con cada aceptación. */
    termsVersion: env('TERMS_VERSION', ''),
    /** Dominios de correo que no pueden registrarse, además de la lista de correos desechables (separados por comas). */
    blockedDomains: env('SIGNUP_BLOCKED_DOMAINS', '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
    /** Captcha de Cloudflare Turnstile en el registro (opcional: con las dos claves se activa). */
    turnstile: {
      siteKey: env('TURNSTILE_SITE_KEY', ''),
      secretKey: env('TURNSTILE_SECRET_KEY', ''),
      verifyUrl: env('TURNSTILE_VERIFY_URL', 'https://challenges.cloudflare.com/turnstile/v0/siteverify'),
    },
    /** Contacto que ve el cliente cuando su cuenta está pausada. */
    supportContact: env('SUPPORT_CONTACT', ''),
  },
  /** Cobro automático de suscripciones. Cada proveedor se activa con sus claves; si ninguno está, el cobro sigue siendo manual. */
  billing: {
    graceDays: Number(env('BILLING_GRACE_DAYS', '5')),
    /** Días que se conserva una cuenta pausada sola (prueba vencida o falta de pago) antes de borrarla. 0 = nunca se borra. */
    retentionDays: Number(env('ACCOUNT_RETENTION_DAYS', '90')),
    /** Días en pausa por falta de pago tras los que se cancela la suscripción en el proveedor (deja de reintentar cobrar). 0 = nunca. */
    cancelAfterPauseDays: Number(env('BILLING_CANCEL_AFTER_PAUSE_DAYS', '30')),
    /** IVA que se suma al precio de los planes (los precios se capturan sin IVA). 0 = no se suma. */
    taxPercent: Number(env('BILLING_TAX_PERCENT', '16')),
    /** Monedas a las que se suma ese IVA (los planes en otra moneda, como USD para Estados Unidos, se cobran sin IVA). */
    taxCurrencies: env('BILLING_TAX_CURRENCIES', 'MXN').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean),
    stripe: {
      secretKey: env('STRIPE_SECRET_KEY', ''),
      webhookSecret: env('STRIPE_WEBHOOK_SECRET', ''),
      apiUrl: env('STRIPE_API_URL', 'https://api.stripe.com'),
    },
    mercadopago: {
      accessToken: env('MERCADOPAGO_ACCESS_TOKEN', ''),
      webhookSecret: env('MERCADOPAGO_WEBHOOK_SECRET', ''),
      apiUrl: env('MERCADOPAGO_API_URL', 'https://api.mercadopago.com'),
    },
    /** Facturas electrónicas (CFDI 4.0) con Facturapi. Sin clave no se emiten (quedan pendientes hasta configurarla). */
    cfdi: {
      apiKey: env('FACTURAPI_API_KEY', ''),
      apiUrl: env('FACTURAPI_API_URL', 'https://www.facturapi.io/v2'),
      /** Clave de producto/servicio del SAT: 81112106 = Proveedores de servicios de aplicación (software como servicio). */
      productKey: env('CFDI_PRODUCT_KEY', '81112106'),
      /** Código postal del domicilio fiscal del emisor (lugar de expedición de la factura global). */
      issuerZip: env('CFDI_ISSUER_ZIP', ''),
      /** Intentos ante fallas del PAC antes de dejar el CFDI con error y avisar. */
      maxAttempts: Number(env('CFDI_MAX_ATTEMPTS', '8')),
    },
  },
  /** Monitoreo: ping periódico (healthchecks.io, Uptime Kuma…) y aviso por webhook (Slack, ntfy, Telegram…) además del correo. */
  monitor: {
    heartbeatUrl: env('HEARTBEAT_URL', ''),
    alertWebhookUrl: env('ALERT_WEBHOOK_URL', ''),
    backupDir: env('BACKUP_DIR', '/backups'),
    /** Horas sin respaldo nuevo antes de avisar. */
    backupMaxAgeHours: Number(env('BACKUP_MAX_AGE_HOURS', '36')),
    version: env('APP_VERSION', 'dev'),
    /** Token para /health/functional y /metrics (cabecera Authorization: Bearer). Vacío = esos endpoints no existen (404). */
    healthToken: env('HEALTH_TOKEN', ''),
    /** Componentes cuyas alertas se registran pero no se envían: ALERT_MUTE=backup,disk (sin fecha) o backup=AAAA-MM-DDTHH:MM:SSZ (vence). */
    alertMute: parseAlertMute(env('ALERT_MUTE', '')).mutes,
    /** Minutos que una incidencia puede seguir abierta antes de enviar un aviso de escalamiento. */
    escalateMinutes: monitorLimit('ALERT_ESCALATE_MINUTES', 60, 10080),
    /** Memoria residente del proceso que avisa, en MB (0 = sin aviso). Pensado para un VPS de ~2 GB. */
    rssWarnMb: monitorLimit('RESOURCE_WARN_RSS_MB', 1024, 65536),
    /** Milisegundos a partir de los cuales una respuesta del backend cuenta como lenta y se anota en el registro (0 = sin aviso). */
    slowRequestMs: Math.max(0, Number(env('SLOW_REQUEST_MS', '2000')) || 0),
  },
  /**
   * Salida real de mensajes. `sandbox` (staging) bloquea todo envío a WhatsApp, correo o webhooks salvo a los destinos de
   * OUTBOUND_SANDBOX_ALLOW (teléfonos o correos de prueba). El simulador del panel nunca se bloquea.
   */
  outbound: {
    mode: outboundMode(env('OUTBOUND_MODE', 'live')),
    allow: list(env('OUTBOUND_SANDBOX_ALLOW', '')),
  },
  /**
   * Umbrales de la vigilancia de WhatsApp (sesiones y entregas). Son heurísticas: ajústalas con datos de tu operación
   * sin tocar código. Ver docs/evolution-api.md → Monitoreo preventivo.
   */
  whatsappAlerts: {
    /** Fracción de los canales vinculados que, desconectados tras un cambio de versión, cuenta como falla. */
    downRatio: Number(env('WHATSAPP_ALERT_DOWN_RATIO', '0.5')),
    /** Envíos fallidos en 15 minutos que avisan. */
    sendFailures: Number(env('WHATSAPP_ALERT_SEND_FAILURES', '5')),
    /** Horas tras un cambio de versión de Evolution en las que se vigilan desconexiones y fallos. */
    postUpdateHours: Number(env('WHATSAPP_POST_UPDATE_HOURS', '24')),
  },
  /** Aviso (sin bloqueo) cuando una cuenta supera este gasto de IA en el mes, en USD. 0 = sin aviso. */
  aiAlertUsdPerAccount: Number(env('AI_ALERT_USD_PER_ACCOUNT', '0')),
  /**
   * Cobros de los negocios a sus clientes y sus recordatorios de pago. Los días y la hora son con los que nace la
   * configuración de cada cuenta; cada negocio los cambia en Cobros → Ajustes.
   */
  receivables: {
    enabled: env('RECEIVABLES_ENABLED', 'true') !== 'false',
    /** Días respecto al vencimiento (negativo = antes): "-3,0,3,7". */
    defaultReminders: receivableDays(env('RECEIVABLE_DEFAULT_REMINDERS', '-3,0,3,7')),
    defaultSendAt: /^([01]\d|2[0-3]):[0-5]\d$/.test(env('RECEIVABLE_DEFAULT_SEND_AT', '10:00')) ? env('RECEIVABLE_DEFAULT_SEND_AT', '10:00') : '10:00',
    /** Tope de recordatorios automáticos por cobro. */
    maxReminders: Math.max(1, Math.min(20, Number(env('RECEIVABLE_MAX_REMINDERS', '8')) || 8)),
    /** «Enviar recordatorio ahora» por cobro y por día. */
    manualRemindPerDay: Math.max(1, Math.min(20, Number(env('RECEIVABLE_MANUAL_REMIND_PER_DAY', '3')) || 3)),
    /** Pagos recurrentes: con cuántos días de anticipación se crea el cobro de cada periodo. */
    recurringLeadDays: Math.max(0, Math.min(60, Number.isFinite(Number(env('RECEIVABLE_RECURRING_LEAD_DAYS', '7'))) ? Math.trunc(Number(env('RECEIVABLE_RECURRING_LEAD_DAYS', '7'))) : 7)),
  },
};

/** "-3,0,3,7" → [-3, 0, 3, 7] (enteros entre -60 y 120, sin repetir, ordenados). Algo inválido usa los de siempre. */
export function receivableDays(raw: string): number[] {
  const days = raw.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < -60 || d > 120)) return [-3, 0, 3, 7];
  return [...new Set(days)].sort((a, b) => a - b);
}

/**
 * Compatibilidad: lista de problemas como texto. La validación completa (niveles, entorno y cómo corregir)
 * está en config-check.ts; el arranque la aplica antes de importar este módulo.
 */
export function assertProductionConfig(): string[] {
  return validateConfig({ ...process.env, RIVERRUN_ENV: 'production' }).issues.filter((i) => i.level !== 'optional').map((i) => i.message);
}

/** Empty pilot list preserves the global rollout; false disables all accounts. */
export function semanticEnabledFor(accountId: string) {
  return config.knowledgeSearch.enabled && (!config.knowledgeSearch.accountIds.length || config.knowledgeSearch.accountIds.includes(accountId));
}
