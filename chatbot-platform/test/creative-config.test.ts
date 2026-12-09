/** Contenido sin motor configurado (sin MOTOR_TOKEN): rutas en 503 claro, revisión de configuración y rutas seguras del motor. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, redactSecrets } from '../src/config-check.js';

delete process.env.MOTOR_TOKEN;
delete process.env.MOTOR_URL;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { safeMotorPath, MotorError } = await import('../src/creative/motor-client.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [h.accountId]);
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('sin MOTOR_TOKEN: el módulo se reporta sin configurar y lo que usa el motor responde 503 en español', async () => {
  const s = (await h.authed('GET', `/api/creative/addon?account_id=${h.accountId}`)).json();
  assert.equal(s.configured, false);
  for (const [method, url, payload] of [
    ['POST', `/api/creative/products?account_id=${h.accountId}`, { title: 'Reloj' }],
    ['POST', `/api/creative/estimate?account_id=${h.accountId}`, { kind: 'marca', options: { url: 'https://tienda.example.com' } }],
    ['POST', `/api/creative/jobs?account_id=${h.accountId}`, { kind: 'marca', options: { url: 'https://tienda.example.com' }, confirm_usd: 1, idempotency_key: 'sin-motor-01' }],
    ['PUT', `/api/creative/brand?account_id=${h.accountId}`, { profile: { name: 'Relojes' } }],
  ] as const) {
    const r = await h.authed(method, url, payload);
    assert.equal(r.statusCode, 503, `${method} ${url}: ${r.body}`);
    assert.equal(r.json().code, 'motor_not_configured');
    assert.match(r.json().error, /no está configurado/);
  }
  // Leer lo guardado sigue funcionando.
  assert.equal((await h.authed('GET', `/api/creative/products?account_id=${h.accountId}`)).statusCode, 200);
});

test('revisión de configuración: el motor es opcional, el token es secreto y se avisa si es débil o falta su perfil', () => {
  const token = 'prueba-token-del-motor-para-config-check';
  const base = { NODE_ENV: 'development' };
  const off = validateConfig(base);
  assert.equal(off.services.find((s) => s.id === 'motor')?.state, 'disabled');
  const on = validateConfig({ ...base, MOTOR_TOKEN: token });
  assert.equal(on.services.find((s) => s.id === 'motor')?.state, 'configured');
  assert.ok(!on.issues.some((i) => i.id.startsWith('motor.')), 'en desarrollo sin Docker no se pide el perfil');
  const weak = validateConfig({ ...base, MOTOR_TOKEN: 'secreto', MOTOR_URL: 'motor:8790' });
  assert.ok(weak.issues.some((i) => i.id === 'motor.token_weak'));
  assert.ok(weak.issues.some((i) => i.id === 'motor.url_invalid'));
  assert.equal(weak.services.find((s) => s.id === 'motor')?.state, 'invalid');
  assert.doesNotMatch(redactSecrets(`token=${token}`, { MOTOR_TOKEN: token }), /prueba-token/);
  // Perfil de Docker: con el token y sin «motor» en COMPOSE_PROFILES, aviso; con el perfil, nada.
  const noProfile = validateConfig({ ...base, MOTOR_TOKEN: token, COMPOSE_PROFILES: 'https' });
  assert.equal(noProfile.issues.find((i) => i.id === 'motor.profile_missing')?.level, 'warning');
  assert.ok(!validateConfig({ ...base, MOTOR_TOKEN: token, COMPOSE_PROFILES: 'https, motor' }).issues.some((i) => i.id === 'motor.profile_missing'));
  assert.ok(!validateConfig({ ...base, COMPOSE_PROFILES: 'https' }).issues.some((i) => i.id === 'motor.profile_missing'), 'sin token no hay aviso');
  assert.ok(!validateConfig({ ...base, MOTOR_TOKEN: token, COMPOSE_PROFILES: 'https', MOTOR_URL: 'http://motor.interno.example.com:8790' }).issues.some((i) => i.id === 'motor.profile_missing'), 'un motor fuera de este compose no pide el perfil');
});

test('rutas de archivos del motor: no se aceptan rutas que salgan de la carpeta del producto', () => {
  assert.equal(safeMotorPath('output/anuncios/meta/meta historia.jpg'), 'output/anuncios/meta/meta%20historia.jpg');
  for (const bad of ['../state.json', 'output/../../otra', '/etc/passwd', 'output\\x.png', '', 'output//x.png']) {
    assert.throws(() => safeMotorPath(bad), MotorError, bad);
  }
});
