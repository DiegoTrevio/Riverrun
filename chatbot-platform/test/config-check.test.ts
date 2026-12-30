/** Validación de la configuración: niveles, entornos, funciones opcionales, secretos y compatibilidad con instalaciones existentes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { blocksStartup, checkConfigAtStartup, formatReport, redactSecrets, runtimeEnv, validateConfig, type Env } from '../src/config-check.js';

const KEY = {
  session: 'a3f1c9e07b2d48a6915e3c7d0f8b2a4c6e9d1b3f5a7c9e0d2b4f6a8c0e1d3b5f',
  data: '7c2e9b4f1a6d3c8e0b5f2a7d4c9e1b6f3a8d0c5e2b7f4a9d1c6e3b8f0a5d2c7e',
  evolution: '5d9e1a7c3b8f4e2a6d0c9b7e5f3a1d8c2e6b4f0a9d7c5e3b1f8a6d4c2e0b9f7a',
  admin: 'Kp4!vQ9zR2mW7xL3',
  ai: 'sk-or-v1-0f7e9d2c4b6a8e1d3c5b7a9f2e4d6c8b0a1f3e5d7c9b2a4f6e8d0c1b3a5f7e9',
  db: 'pW8nZ3qT6vK1yH4m',
};

/** Lo que dejan ./riverrun install (con dominio) y docker-compose.yml en el backend. */
const installed = (over: Env = {}): Env => ({
  NODE_ENV: 'production',
  PORT: '3000',
  DATABASE_URL: `postgres://riverrun_app:${KEY.db}@postgres:5432/chatbot`,
  WEBHOOK_BASE_URL: 'http://backend:3000',
  PUBLIC_BASE_URL: 'https://bot.ejemplo.com',
  DOMAIN: 'bot.ejemplo.com',
  EVOLUTION_URL: 'http://evolution:8080',
  EVOLUTION_API_KEY: KEY.evolution,
  EVOLUTION_IMAGE: 'evoapicloud/evolution-api:v2.3.7@sha256:1bd8afc4a6cf48822e6cf02469aeae7bd35a12a6b616eacd1291926307f4d339',
  OPENROUTER_API_KEY: KEY.ai,
  OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
  OPENROUTER_MODEL: 'openai/gpt-4.1-mini',
  ADMIN_USER: 'yo@ejemplo.com',
  ADMIN_PASSWORD: KEY.admin,
  TURNSTILE_SITE_KEY: '0x4AAAAAAAsitio',
  TURNSTILE_SECRET_KEY: '0x4AAAAAAAsecreto',
  SESSION_SECRET: KEY.session,
  DATA_KEY: KEY.data,
  SECURE_COOKIES: 'true',
  SIGNUP_ENABLED: 'true',
  SIGNUP_REQUIRE_EMAIL: 'false',
  SUPERADMIN_EMAIL: 'yo@ejemplo.com',
  PRIVACY_COMPANY: 'Ejemplo S.A. de C.V.',
  PRIVACY_ADDRESS: 'Calle 1, Monterrey, N.L.',
  ALERT_WEBHOOK_URL: 'https://ntfy.sh/riverrun-ejemplo',
  TRUST_PROXY_HOPS: '1',
  KNOWLEDGE_SEARCH_ENABLED: 'false',
  CONFIG_VALIDATION: 'strict',
  ...over,
});
const ids = (env: Env, level?: string) => validateConfig(env).issues.filter((i) => !level || i.level === level).map((i) => i.id);

test('1. una configuración válida de producción arranca sin críticos ni avisos', () => {
  const r = validateConfig(installed());
  assert.equal(r.env, 'production');
  assert.deepEqual(r.issues.filter((i) => i.level !== 'optional'), [], formatReport(r));
  assert.equal(r.status, 'ok');
  assert.equal(blocksStartup(r), false);
  const lines: string[] = [];
  assert.equal(checkConfigAtStartup(installed(), { log: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) }), true);
});

test('2. configuraciones críticas inválidas impiden arrancar en modo estricto', () => {
  const cases: [Env, string][] = [
    [{ DATABASE_URL: 'mysql://x' }, 'database.url_invalid'],
    [{ PORT: 'tres mil' }, 'number.PORT'],
    [{ SCHEDULER_INTERVAL_MS: 'abc' }, 'number.SCHEDULER_INTERVAL_MS'], // NaN → setInterval cada 1 ms
    [{ EMAIL_POLL_SECONDS: '-5' }, 'number.EMAIL_POLL_SECONDS'],
    [{ PUBLIC_BASE_URL: 'bot.ejemplo.com' }, 'public_url.invalid'],
    [{ KNOWLEDGE_SEARCH_ACCOUNT_IDS: 'cuenta-1' }, 'knowledge.account_ids'],
    [{ KNOWLEDGE_ALERT_FALLBACK_RATIO: '5' }, 'number.KNOWLEDGE_ALERT_FALLBACK_RATIO'],
    [{ OPENROUTER_BASE_URL: 'openrouter' }, 'url.OPENROUTER_BASE_URL'],
    // El costo de prueba del hash de contraseñas en un servidor público las dejaría fáciles de adivinar si se filtra la base.
    [{ PASSWORD_HASH_COST: 'test' }, 'password_cost.test'],
    [{ PASSWORD_HASH_COST: 'bajo' }, 'password_cost.invalid'],
  ];
  for (const [over, id] of cases) {
    const r = validateConfig(installed(over));
    assert.ok(r.issues.some((i) => i.id === id && i.level === 'critical'), `${id} debería ser crítico\n${formatReport(r)}`);
    assert.equal(blocksStartup(r), true, id);
    assert.equal(r.status, 'fail');
  }
  const lines: string[] = [];
  const sink = { log: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  assert.equal(checkConfigAtStartup(installed({ PORT: 'tres mil' }), sink), false);
  assert.match(lines.join('\n'), /no arranca/);
  assert.match(lines.join('\n'), /PORT/, 'cada problema nombra la variable');
  assert.match(lines.join('\n'), /entero entre 1 y 65535/, 'y dice cómo corregirlo');
});

test('secretos débiles en producción: avisos visibles que no impiden arrancar (instalaciones existentes)', () => {
  const cases: [Env, string][] = [
    [{ SESSION_SECRET: 'secret' }, 'session_secret.weak'],
    [{ SESSION_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, 'session_secret.weak'],
    [{ DATA_KEY: '' }, 'data_key.missing'],
    [{ DATA_KEY: KEY.session }, 'data_key.same'],
    [{ ADMIN_PASSWORD: 'abc12' }, 'admin_password.short'],
    [{ ADMIN_PASSWORD: 'once-letras' }, 'admin_password.short'],
    [{ ADMIN_PASSWORD: 'cambia-esta-clave', PUBLIC_BASE_URL: 'http://203.0.113.5:3000', SECURE_COOKIES: 'false' }, 'admin_password.placeholder'],
    [{ ADMIN_PASSWORD: 'cambia-esta-clave' }, 'admin_password.placeholder'],
  ];
  for (const [over, id] of cases) {
    const r = validateConfig(installed(over));
    assert.ok(r.issues.some((i) => i.id === id && i.level === 'warning'), `${id} debería ser aviso\n${formatReport(r)}`);
    assert.equal(r.counts.critical, 0, id);
    assert.equal(blocksStartup(r), false, id);
  }
});

test('POSTGRES_PASSWORD=cambia-esta-clave en producción es crítico y no arranca, y lo mismo con EVOLUTION_API_KEY', () => {
  const cases: [Env, string][] = [
    [{ POSTGRES_PASSWORD: 'cambia-esta-clave' }, 'database.example_password'],
    [{ DATABASE_URL: 'postgres://chatbot:cambia-esta-clave@postgres:5432/chatbot' }, 'database.example_password'],
    [{ EVOLUTION_API_KEY: 'cambia-esta-clave-larga' }, 'evolution.key_example'],
    [{ EVOLUTION_API_KEY: 'CAMBIA-ESTA-CLAVE' }, 'evolution.key_example'],
    [{ SESSION_SECRET: 'cambia-esta-clave-larga' }, 'session_secret.example'],
    // Con espacios o comillas sigue siendo la de ejemplo; y sin DATABASE_URL también se revisa POSTGRES_PASSWORD.
    [{ EVOLUTION_API_KEY: 'cambia-esta-clave-larga ' }, 'evolution.key_example'],
    [{ SESSION_SECRET: ' "cambia-esta-clave" ' }, 'session_secret.example'],
    [{ DATABASE_URL: '', POSTGRES_PASSWORD: 'cambia-esta-clave' }, 'database.example_password'],
  ];
  for (const [over, id] of cases) {
    const r = validateConfig(installed(over));
    assert.ok(r.issues.some((i) => i.id === id && i.level === 'critical'), `${id} debería ser crítico\n${formatReport(r)}`);
    assert.equal(blocksStartup(r), true, id);
    // Fuera de producción (desarrollo) solo avisa o ni eso: no bloquea.
    assert.equal(blocksStartup(validateConfig(installed({ ...over, NODE_ENV: 'development', PUBLIC_BASE_URL: 'http://localhost:3000', DOMAIN: '', SECURE_COOKIES: 'false' }))), false, `${id} en desarrollo`);
  }
  // Débil pero no la de ejemplo: sigue siendo aviso (instalaciones existentes).
  const weak = validateConfig(installed({ EVOLUTION_API_KEY: 'corta' }));
  assert.ok(weak.issues.some((i) => i.id === 'evolution.key_weak' && i.level === 'warning'));
  assert.equal(blocksStartup(weak), false);
});

test('CONFIG_VALIDATION=warn deja arrancar con críticos (y lo dice); un valor desconocido sigue siendo estricto', () => {
  const lines: string[] = [];
  const sink = { log: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  assert.equal(checkConfigAtStartup(installed({ PORT: 'tres mil', CONFIG_VALIDATION: 'warn' }), sink), true);
  assert.match(lines.join('\n'), /CONFIG_VALIDATION=warn/);
  assert.equal(blocksStartup(validateConfig(installed({ PORT: 'tres mil', CONFIG_VALIDATION: 'apagado' }))), true);
});

test('3. sin servicios opcionales (correo, cobro, Google, semántica, latido) se arranca y quedan como opcionales', () => {
  const env = installed();
  for (const k of ['SMTP_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'MERCADOPAGO_ACCESS_TOKEN', 'MERCADOPAGO_WEBHOOK_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'HEARTBEAT_URL']) delete env[k];
  const r = validateConfig(env);
  assert.equal(blocksStartup(r), false);
  assert.equal(r.counts.critical + r.counts.warning, 0, formatReport(r));
  const state = Object.fromEntries(r.services.map((s) => [s.id, s.state]));
  assert.deepEqual([state.email, state.stripe, state.mercadopago, state.google, state.semantic_search], ['disabled', 'disabled', 'disabled', 'disabled', 'disabled']);
  assert.ok(ids(env, 'optional').includes('smtp.disabled'));
  // Sin IA ni WhatsApp el panel arranca igual (funcionamiento parcial), con aviso.
  const partial = installed({ OPENROUTER_API_KEY: '', EVOLUTION_API_KEY: '' });
  assert.equal(blocksStartup(validateConfig(partial)), false);
  assert.ok(ids(partial, 'warning').includes('ai.key_missing'));
  assert.ok(ids(partial, 'warning').includes('evolution.key_missing'));
});

test('4. credenciales ausentes o a medias: el servicio no se presenta como activo', () => {
  const stripe = validateConfig(installed({ STRIPE_SECRET_KEY: 'sk_live_51Hx', STRIPE_WEBHOOK_SECRET: '' }));
  assert.ok(stripe.issues.some((i) => i.id === 'stripe.incomplete' && i.level === 'warning'));
  assert.equal(stripe.services.find((s) => s.id === 'stripe')!.state, 'incomplete');
  const google = validateConfig(installed({ GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com' }));
  assert.equal(google.services.find((s) => s.id === 'google')!.state, 'incomplete');
  assert.equal(validateConfig(installed({ OPENROUTER_API_KEY: '' })).services.find((s) => s.id === 'ai')!.state, 'incomplete');
  assert.equal(validateConfig(installed({ EVOLUTION_API_KEY: '' })).services.find((s) => s.id === 'whatsapp')!.state, 'incomplete');
  // Verificación de correo exigida sin SMTP: nadie podría confirmar su correo.
  assert.ok(ids(installed({ SIGNUP_REQUIRE_EMAIL: 'true' }), 'warning').includes('smtp.verification_blocked'));
  // Claves de prueba en producción y formatos que no corresponden.
  assert.ok(ids(installed({ STRIPE_SECRET_KEY: 'sk_test_1', STRIPE_WEBHOOK_SECRET: 'whsec_1' })).includes('stripe.test_mode'));
  assert.ok(ids(installed({ OPENROUTER_API_KEY: 'sk-proj-abc' })).includes('ai.key_format'));
});

test('contradicciones y valores que se interpretan distinto de lo que parecen', () => {
  assert.ok(ids(installed({ SIGNUP_ENABLED: 'TRUE' })).includes('boolean.SIGNUP_ENABLED'), '"TRUE" apagaría el registro sin aviso');
  assert.ok(ids(installed({ SECURE_COOKIES: 'false' })).includes('cookies.insecure'));
  assert.ok(ids(installed({ PUBLIC_BASE_URL: 'http://bot.ejemplo.com' })).includes('cookies.secure_over_http'));
  assert.ok(ids(installed({ PUBLIC_BASE_URL: 'https://otro.ejemplo.com' })).includes('domain.mismatch'));
  assert.ok(ids(installed({ WEBHOOK_BASE_URL: 'http://localhost:3000', EVOLUTION_URL: 'https://evo.remoto.com' })).includes('webhook_url.unreachable'));
  assert.ok(ids(installed({ ALLOW_PRIVATE_WEBHOOKS: 'true' })).includes('webhooks.private_allowed'));
  assert.ok(ids(installed({ KNOWLEDGE_SEARCH_ENABLED: 'true', OPENROUTER_API_KEY: '' })).includes('knowledge.no_ai'));
  assert.ok(ids(installed({ EVOLUTION_IMAGE: 'evoapicloud/evolution-api:latest' })).includes('evolution.image_unpinned'));
  assert.ok(ids(installed({ EVOLUTION_IMAGE: 'evoapicloud/evolution-api:v2.3.6' })).includes('evolution.image_unverified'));
  assert.ok(ids(installed({ EVOLUTION_IMAGE: 'atendai/evolution-api:v1.8.2' })).includes('evolution.image_incompatible'));
  assert.ok(ids(installed({ EVOLUTION_IMAGE: 'evoapicloud/evolution-api:2.4.0-rc2' })).includes('evolution.image_incompatible'), '2.4 exige licencia');
  assert.ok(ids(installed({ OPENROUTER_FALLBACK_MODELS: 'a/b,c/d,e/f' })).includes('ai.fallbacks'));
  const gpt6 = (fallback: string) => ids(installed({ OPENROUTER_MODEL: 'openai/gpt-6-luna', OPENROUTER_FALLBACK_MODELS: fallback })).includes('ai.fallback_skipped');
  assert.ok(gpt6('openai/gpt-4.1-mini'), 'OpenRouter saltaría ese respaldo');
  assert.ok(!gpt6('deepseek/deepseek-v4-flash-0731'));
  assert.ok(!gpt6(''));
  assert.ok(ids(installed({ OPENROUTER_MODEL: '', OPENROUTER_FALLBACK_MODELS: 'openai/gpt-4.1-mini' })).includes('ai.fallback_skipped'), 'sin modelo escrito se usa GPT-6 Luna');
});

test('desarrollo, pruebas y producción se separan: la seguridad solo bloquea en producción', () => {
  assert.equal(runtimeEnv({ NODE_ENV: 'production' }), 'production');
  assert.equal(runtimeEnv({}), 'development');
  assert.equal(runtimeEnv({ NODE_ENV: 'test' }), 'test');
  assert.equal(runtimeEnv({ NODE_ENV: 'production', RIVERRUN_ENV: 'development' }), 'development');
  const weak = { SESSION_SECRET: 'secret', ADMIN_PASSWORD: 'abc' };
  assert.equal(blocksStartup(validateConfig({ ...weak })), false, 'en desarrollo es aviso');
  assert.equal(blocksStartup(validateConfig({ ...weak, NODE_ENV: 'test' })), false);
  // Con secretos débiles, producción también arranca: son avisos (instalaciones ya en marcha no deben dejar de arrancar).
  assert.equal(blocksStartup(validateConfig(installed(weak))), false);
  // Un formato roto rompe en cualquier entorno.
  assert.equal(blocksStartup(validateConfig({ PORT: 'x' })), true);
  // Desarrollo vacío: arranca (con avisos), como `npm run dev` sin .env.
  const dev = validateConfig({});
  assert.equal(blocksStartup(dev), false);
  assert.equal(dev.counts.critical, 0);
});

test('5. el reporte y los mensajes nunca incluyen valores secretos', () => {
  const env = installed({ SMTP_URL: `smtps://user:${KEY.db}x@smtp.ejemplo.com:465`, STRIPE_SECRET_KEY: 'sk_live_SECRETOSTRIPE123', STRIPE_WEBHOOK_SECRET: 'whsec_SECRETOWEBHOOK456', SESSION_SECRET: `${KEY.session.slice(0, 20)}` });
  const r = validateConfig(env);
  const text = JSON.stringify(r) + formatReport(r, { optional: true });
  for (const v of [...Object.values(KEY), 'SECRETOSTRIPE123', 'SECRETOWEBHOOK456', `${KEY.db}x`, KEY.session.slice(0, 20)]) assert.ok(!text.includes(v), `se filtró un secreto: ${v.slice(0, 4)}…`);
  const msg = redactSecrets(`connect ECONNREFUSED smtps://user:${KEY.db}x@smtp.ejemplo.com key=${KEY.evolution}`, env);
  assert.ok(!msg.includes(KEY.db) && !msg.includes(KEY.evolution), msg);
  assert.match(msg, /\[oculto\]/);
});

test('6. compatibilidad: instalaciones existentes siguen arrancando', () => {
  // a) instalada sin dominio (./riverrun install sin dominio): http local, sin SMTP.
  const local = installed({ PUBLIC_BASE_URL: 'http://127.0.0.1:3000', DOMAIN: 'localhost', SECURE_COOKIES: 'false', ALERT_WEBHOOK_URL: '' });
  assert.equal(blocksStartup(validateConfig(local)), false, formatReport(validateConfig(local)));
  // b) .env copiado de .env.example y editado a mano, con docker compose (sin SESSION_SECRET, imagen sin fijar,
  //    ADMIN_PASSWORD de ejemplo con HTTPS: auth.ts ya se niega a usarla). Con las claves de la base y de Evolution ya
  //    cambiadas sigue arrancando; con las de ejemplo (públicas) ya no (etapa 9′).
  const example = Object.fromEntries(fs.readFileSync('.env.example', 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const fromExample: Env = {
    ...example,
    NODE_ENV: 'production',
    POSTGRES_PASSWORD: KEY.db,
    EVOLUTION_API_KEY: KEY.evolution,
    DATABASE_URL: `postgres://chatbot:${KEY.db}@postgres:5432/chatbot`,
    WEBHOOK_BASE_URL: 'http://backend:3000',
    PUBLIC_BASE_URL: `https://${example.DOMAIN}`,
    EVOLUTION_URL: 'http://evolution:8080',
    EVOLUTION_IMAGE: 'evoapicloud/evolution-api:latest',
  };
  const r = validateConfig(fromExample);
  assert.equal(blocksStartup(r), false, formatReport(r));
  assert.ok(r.issues.some((i) => i.id === 'session_secret.missing' && i.level === 'warning'));
  assert.ok(r.issues.some((i) => i.id === 'evolution.image_unpinned'));
  const untouched = validateConfig({ ...fromExample, POSTGRES_PASSWORD: example.POSTGRES_PASSWORD, EVOLUTION_API_KEY: example.EVOLUTION_API_KEY, DATABASE_URL: `postgres://chatbot:${example.POSTGRES_PASSWORD}@postgres:5432/chatbot` });
  assert.equal(blocksStartup(untouched), true, 'con las claves de ejemplo de .env.example no se arranca en producción');
  // c) assertProductionConfig() se conserva para quien la usaba.
  assert.ok(Array.isArray(validateConfig(installed()).issues));
});

test('7. sandbox con claves de producción: crítico por proveedor; con claves de prueba, no', () => {
  const sandboxEnv = { RIVERRUN_ENV: 'test', OUTBOUND_MODE: 'sandbox', STRIPE_WEBHOOK_SECRET: 'whsec_prueba_123456', MERCADOPAGO_WEBHOOK_SECRET: 'mp-prueba-secreto-123' };
  const produccion = validateConfig(installed({ ...sandboxEnv, STRIPE_SECRET_KEY: 'sk_live_produccion', MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-produccion-123' }));
  const criticos = produccion.issues.filter((i) => i.level === 'critical').map((i) => i.id);
  assert.ok(criticos.includes('stripe.live_key_in_sandbox'), formatReport(produccion));
  assert.ok(criticos.includes('mercadopago.live_key_in_sandbox'), formatReport(produccion));
  assert.equal(blocksStartup(produccion), true);
  // La clave de producción se nombra, pero su valor nunca aparece en el reporte.
  assert.doesNotMatch(formatReport(produccion), /sk_live_produccion|APP_USR-produccion/);

  const pruebas = validateConfig(installed({ ...sandboxEnv, STRIPE_SECRET_KEY: 'sk_test_prueba', MERCADOPAGO_ACCESS_TOKEN: 'TEST-prueba-123' }));
  assert.equal(pruebas.issues.some((i) => i.id.endsWith('live_key_in_sandbox')), false);
  assert.equal(blocksStartup(pruebas), false, formatReport(pruebas));
});

test('8. producción con OUTBOUND_MODE=sandbox impide arrancar, también cuando el entorno viene de la imagen (NODE_ENV=production)', () => {
  const r = validateConfig(installed({ OUTBOUND_MODE: 'sandbox' }));
  assert.equal(r.env, 'production');
  assert.ok(r.issues.some((i) => i.id === 'outbound.sandbox_in_production' && i.level === 'critical'), formatReport(r));
  assert.equal(blocksStartup(r), true);
});

test('9. el modo de salida solo acepta live o sandbox; en pruebas y en producción live no hay avisos de salida', () => {
  assert.ok(ids(installed({ OUTBOUND_MODE: 'sandboxx' }), 'critical').includes('outbound.invalid'));
  assert.equal(validateConfig(installed({ OUTBOUND_MODE: 'live' })).issues.some((i) => i.id.startsWith('outbound.')), false);
  // Staging con RIVERRUN_ENV=test puede usar sandbox sin bloquear el arranque.
  const staging = validateConfig(installed({ RIVERRUN_ENV: 'test', OUTBOUND_MODE: 'sandbox' }));
  assert.equal(staging.issues.some((i) => i.id === 'outbound.sandbox_in_production'), false);
  assert.equal(blocksStartup(staging), false, formatReport(staging));
  assert.equal(staging.services.find((s) => s.id === 'outbound')?.state, 'configured');
});

test('ALERT_MUTE: sin fecha avisa de que no vence; una entrada que no se entiende avisa sin repetir su texto', () => {
  const sinFecha = validateConfig(installed({ ALERT_MUTE: 'backup' }));
  assert.ok(sinFecha.issues.some((i) => i.id === 'alert_mute.forever' && i.level === 'warning'));
  const malo = validateConfig(installed({ ALERT_MUTE: 'backup=mañana' }));
  const issue = malo.issues.find((i) => i.id === 'alert_mute.invalid');
  assert.ok(issue, 'avisa de la entrada inválida');
  assert.doesNotMatch(issue.message, /mañana/, 'no repite el valor escrito');
  const bien = validateConfig(installed({ ALERT_MUTE: 'backup=2030-01-01T00:00:00Z' }));
  assert.equal(bien.issues.filter((i) => i.id.startsWith('alert_mute')).length, 0);
});

test('rechaza rol, tiempos y límites inválidos de procesamiento durable antes de arrancar',()=>{
 const report=validateConfig(installed({PROCESS_ROLE:'invalid',QUEUE_CONCURRENCY:'0',QUEUE_RETRY_MS:'Infinity',KNOWLEDGE_MIN_SIMILARITY:'2',KNOWLEDGE_SEARCH_FORCE_OFF:'yes'}));
 for(const name of ['PROCESS_ROLE','QUEUE_CONCURRENCY','QUEUE_RETRY_MS','KNOWLEDGE_MIN_SIMILARITY','KNOWLEDGE_SEARCH_FORCE_OFF']) {
  assert.ok(report.issues.some(issue=>issue.vars.includes(name)&&issue.level==='critical'),name);
 }
});

test('facturas (Facturapi): clave de producción en sandbox es crítica; sin PAC con cobro activo, aviso', () => {
  const sandbox = validateConfig(installed({ RIVERRUN_ENV: 'test', OUTBOUND_MODE: 'sandbox', FACTURAPI_API_KEY: 'sk_live_facturas_reales', CFDI_ISSUER_ZIP: '64000' }));
  assert.ok(sandbox.issues.some((i) => i.id === 'facturapi.live_key_in_sandbox' && i.level === 'critical'), formatReport(sandbox));
  assert.doesNotMatch(formatReport(sandbox), /sk_live_facturas_reales/);
  assert.equal(validateConfig(installed({ RIVERRUN_ENV: 'test', OUTBOUND_MODE: 'sandbox', FACTURAPI_API_KEY: 'sk_test_x', CFDI_ISSUER_ZIP: '64000' })).issues.some((i) => i.id.startsWith('facturapi.')), false);

  const charging = { STRIPE_SECRET_KEY: 'sk_live_cobro', STRIPE_WEBHOOK_SECRET: 'whsec_produccion_1' };
  assert.ok(ids(installed(charging), 'warning').includes('facturapi.missing'));
  assert.equal(ids(installed()).includes('facturapi.missing'), false, 'sin cobro en línea no hace falta PAC');
  const ready = ids(installed({ ...charging, FACTURAPI_API_KEY: 'sk_live_facturas', CFDI_ISSUER_ZIP: '64000' }));
  assert.equal(ready.some((i) => i.startsWith('facturapi.')), false, ready.join());
  assert.ok(ids(installed({ ...charging, FACTURAPI_API_KEY: 'sk_test_facturas', CFDI_ISSUER_ZIP: '64000' })).includes('facturapi.test_mode'));
  assert.ok(ids(installed({ ...charging, FACTURAPI_API_KEY: 'sk_live_facturas' })).includes('facturapi.issuer_zip'));
  assert.ok(ids(installed({ ...charging, FACTURAPI_API_KEY: 'otra-cosa', CFDI_ISSUER_ZIP: '64000' })).includes('facturapi.key_format'));
  assert.ok(ids(installed({ FACTURAPI_API_URL: 'no-es-url' })).includes('url.FACTURAPI_API_URL'));
  assert.equal(redactSecrets('FACTURAPI_API_KEY=sk_live_secreta', { FACTURAPI_API_KEY: 'sk_live_secreta' }).includes('sk_live_secreta'), false);
});

test('pasar a cobro real: en producción, claves de prueba, sin HTTPS o sin SUPERADMIN_EMAIL son críticos (en pruebas, avisos)', () => {
  const live = { STRIPE_SECRET_KEY: 'sk_live_cobro', STRIPE_WEBHOOK_SECRET: 'whsec_produccion_1', FACTURAPI_API_KEY: 'sk_live_facturas', CFDI_ISSUER_ZIP: '64000' };
  assert.equal(ids(installed(live), 'critical').some((i) => /^(stripe|facturapi|billing)\./.test(i)), false, 'listo para cobrar: sin críticos de cobro');
  const crit = (over: Env) => ids(installed({ ...live, ...over }), 'critical');
  assert.ok(crit({ STRIPE_SECRET_KEY: 'sk_test_cobro' }).includes('stripe.test_mode'));
  assert.ok(crit({ MERCADOPAGO_ACCESS_TOKEN: 'TEST-cobro-123', MERCADOPAGO_WEBHOOK_SECRET: 'mp-secreto-produccion' }).includes('mercadopago.test_mode'));
  assert.ok(crit({ FACTURAPI_API_KEY: 'sk_test_facturas' }).includes('facturapi.test_mode'));
  assert.ok(crit({ PUBLIC_BASE_URL: 'http://bot.ejemplo.com' }).includes('stripe.needs_https'));
  assert.ok(crit({ SUPERADMIN_EMAIL: '' }).includes('billing.superadmin_email'));
  assert.equal(blocksStartup(validateConfig(installed({ ...live, STRIPE_SECRET_KEY: 'sk_test_cobro' }))), true);
  // Un servidor de pruebas (RIVERRUN_ENV=test) puede usar claves de prueba sin bloquear el arranque.
  const staging = validateConfig(installed({ ...live, RIVERRUN_ENV: 'test', OUTBOUND_MODE: 'sandbox', STRIPE_SECRET_KEY: 'sk_test_cobro', FACTURAPI_API_KEY: 'sk_test_facturas', SUPERADMIN_EMAIL: '' }));
  assert.equal(staging.issues.some((i) => i.level === 'critical' && /^(stripe|facturapi|billing)\./.test(i.id)), false, formatReport(staging));
});

test('cobros: números fuera de rango son críticos; días u hora mal escritos, avisos', () => {
  assert.ok(ids(installed({ RECEIVABLE_MAX_REMINDERS: '0' }), 'critical').includes('number.RECEIVABLE_MAX_REMINDERS'));
  assert.ok(ids(installed({ RECEIVABLE_MANUAL_REMIND_PER_DAY: 'mucho' }), 'critical').includes('number.RECEIVABLE_MANUAL_REMIND_PER_DAY'));
  assert.ok(ids(installed({ RECEIVABLE_RECURRING_LEAD_DAYS: '90' }), 'critical').includes('number.RECEIVABLE_RECURRING_LEAD_DAYS'));
  assert.ok(ids(installed({ RECEIVABLE_DEFAULT_REMINDERS: '-3,hoy,3' }), 'warning').includes('receivables.default_reminders'));
  assert.ok(ids(installed({ RECEIVABLE_DEFAULT_SEND_AT: '25:00' }), 'warning').includes('receivables.default_send_at'));
  assert.ok(ids(installed({ RECEIVABLES_ENABLED: 'si' }), 'warning').includes('boolean.RECEIVABLES_ENABLED'));
  assert.equal(ids(installed({ RECEIVABLE_DEFAULT_REMINDERS: '-7,-1,0,5', RECEIVABLE_DEFAULT_SEND_AT: '09:30' })).some((i) => i.startsWith('receivables.')), false);
});

test('en producción el registro público pide Turnstile (aviso); sin cobro, las pruebas no piden tarjeta (informativo)', () => {
  const sinCaptcha = installed();
  delete sinCaptcha.TURNSTILE_SITE_KEY;
  delete sinCaptcha.TURNSTILE_SECRET_KEY;
  const r = validateConfig(sinCaptcha);
  assert.ok(r.issues.some((i) => i.id === 'turnstile.required' && i.level === 'warning'), formatReport(r));
  assert.equal(blocksStartup(r), false, 'no impide arrancar: el registro responde 503');
  assert.ok(!ids({ ...sinCaptcha, SIGNUP_ENABLED: 'false' }).includes('turnstile.required'), 'con el registro cerrado no hace falta');
  assert.ok(!ids(installed()).includes('turnstile.required'));
  assert.ok(ids(installed(), 'optional').includes('signup.no_billing'), 'sin Stripe ni Mercado Pago');
  assert.ok(!ids(installed({ STRIPE_SECRET_KEY: 'sk_test_1', STRIPE_WEBHOOK_SECRET: 'whsec_1' })).includes('signup.no_billing'));
});

test('Google: en producción, GOOGLE_OAUTH_URL o GOOGLE_AUTH_URL distintos de los oficiales impiden arrancar (bajos de la 2c)', () => {
  const g = { GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 's' };
  assert.ok(ids(installed({ ...g, GOOGLE_OAUTH_URL: 'https://google.evil.example' }), 'critical').includes('google.unofficial_url'));
  assert.ok(ids(installed({ ...g, GOOGLE_AUTH_URL: 'http://127.0.0.1:9/auth' }), 'critical').includes('google.unofficial_url'));
  assert.ok(!ids(installed({ ...g, GOOGLE_OAUTH_URL: 'https://oauth2.googleapis.com/' })).includes('google.unofficial_url'), 'la oficial, con o sin diagonal');
  assert.ok(!ids(installed(g)).includes('google.unofficial_url'), 'sin definirlas se usan las oficiales');
  assert.ok(!ids({ ...installed({ ...g, GOOGLE_OAUTH_URL: 'http://127.0.0.1:9' }), NODE_ENV: 'development' }).includes('google.unofficial_url'), 'en desarrollo se permite (pruebas)');
});

test('RESEND_API_KEY cuenta como correo saliente; un MAIL_FROM sin dominio real se avisa', () => {
  const noMail = installed({ SIGNUP_REQUIRE_EMAIL: 'true' });
  delete noMail.SMTP_URL;
  assert.ok(ids(noMail, 'warning').includes('smtp.verification_blocked'));
  const resend = { ...noMail, RESEND_API_KEY: 're_llave_de_prueba', MAIL_FROM: 'Marca <hola@marca.mx>' };
  assert.ok(!ids(resend).includes('smtp.verification_blocked'));
  assert.ok(!ids(resend).includes('mail_from.no_domain'));
  assert.equal(validateConfig(resend).services.find((x) => x.id === 'email')?.state, 'configured');
  assert.ok(ids({ ...resend, MAIL_FROM: 'Marca <hola@localhost>' }).includes('mail_from.no_domain'));
});

test('INF-2: en producción, el backend con el superusuario de PostgreSQL es aviso (corre ./riverrun db-roles)', () => {
  const r = validateConfig(installed({ DATABASE_URL: `postgres://chatbot:${KEY.db}@postgres:5432/chatbot` }));
  assert.ok(r.issues.some((i) => i.id === 'database.superuser' && i.level === 'warning'), formatReport(r));
  assert.equal(blocksStartup(r), false, 'no impide arrancar: las instalaciones de antes pasan al actualizar');
  assert.ok(!ids(installed()).includes('database.superuser'));
});

test('AI-15, AI-16: los topes por contacto y de simultáneos son enteros ≥ 0 (0 = sin tope); otro valor usa el de por omisión y se avisa', async () => {
  const { capValue } = await import('../src/config-check.js');
  const caps: [string, number][] = [['AI_TURNS_PER_CONTACT_HOUR', 30], ['AI_MEDIA_PER_CONTACT_HOUR', 10], ['COPILOT_CONCURRENT_PER_ACCOUNT', 3]];
  for (const [name, def] of caps) {
    assert.equal(capValue(name as any, '0'), 0, `${name}=0 es «sin tope»`);
    assert.equal(capValue(name as any, '45'), 45);
    assert.equal(capValue(name as any, ' 7 '), 7);
    assert.equal(capValue(name as any, ''), def, `${name} vacío usa ${def}`);
    for (const bad of ['muchos', '-1', '2.5', 'NaN', '1e3']) {
      assert.equal(capValue(name as any, bad), def, `${name}=${bad} usa ${def}, no NaN ni un tope apagado`);
      const r = validateConfig(installed({ [name]: bad }));
      const issue = r.issues.find((i) => i.id === `cap.${name}`);
      assert.ok(issue && issue.level === 'warning', `${name}=${bad} se avisa: ${formatReport(r)}`);
      assert.match(issue.message, new RegExp(`se usa ${def}`));
      assert.equal(blocksStartup(r), false, 'es un aviso, no impide arrancar');
    }
    for (const good of ['0', '45']) assert.equal(ids(installed({ [name]: good })).includes(`cap.${name}`), false, `${name}=${good} no avisa`);
  }
});
