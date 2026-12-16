/**
 * "Publicar anuncios" desde el panel: solo el superadministrador lo ve y lo cambia (con código reciente); el .env manda
 * si define ADS_LAUNCH_ENABLED; el tope del .env es el máximo que el panel puede poner; y lo que se guarda vale al
 * instante para los anuncios de cualquier negocio.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';
const { adsLaunchSettings } = await import('../src/ads/launch-settings.js');
const { config } = await import('../src/config.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;

const clearRow = () => pool.query(`DELETE FROM system_state WHERE key = 'ads_launch'`);
const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>) => {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { await fn(); } finally { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@lanzar.mx', name: 'Dueña', password: 'Pz-150-Qx-350-Kv', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@lanzar.mx', 'Pz-150-Qx-350-Kv');
  await clearRow();
});
after(async () => {
  if (ok) await clearRow();
  if (h) await h.app.close();
  await pool.end();
});

t('sin nada guardado viene apagado, con el tope del servidor; un administrador de negocio no lo ve ni lo cambia', async () => withEnv({ ADS_LAUNCH_ENABLED: undefined, ADS_MAX_DAILY_BUDGET: undefined }, async () => {
  const r = await h.authed('GET', '/api/system/ads-launch');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual({ ...r.json(), updated_at: null }, { enabled: config.ads.launchEnabled, max_daily_budget: config.ads.maxDailyBudget, source: 'panel', budget_ceiling: null, updated_at: null });
  assert.equal((await owner('GET', '/api/system/ads-launch')).statusCode, 403);
  assert.equal((await owner('PUT', '/api/system/ads-launch', { enabled: true, max_daily_budget: 500 })).statusCode, 403);
  assert.equal((await owner('GET', '/api/ads/whatsapp')).json().launch_enabled, false, 'los negocios lo ven apagado');
}));

t('el superadministrador lo enciende con un tope; vale al instante para los negocios y queda en la bitácora', async () => withEnv({ ADS_LAUNCH_ENABLED: undefined, ADS_MAX_DAILY_BUDGET: undefined }, async () => {
  const bad = await h.authed('PUT', '/api/system/ads-launch', { enabled: true, max_daily_budget: 0 });
  assert.equal(bad.statusCode, 400, 'un tope de 0 no se guarda');
  const r = await h.authed('PUT', '/api/system/ads-launch', { enabled: true, max_daily_budget: 450 });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().enabled, true);
  assert.equal(r.json().max_daily_budget, 450);
  assert.ok(r.json().updated_at);
  const seen = (await owner('GET', '/api/ads/whatsapp')).json();
  assert.equal(seen.launch_enabled, true);
  assert.equal(seen.max_daily_budget, 450);
  const log = await pool.query(`SELECT level FROM event_logs WHERE message LIKE 'Publicar anuncios encendido desde el panel%' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(log.rows[0]?.level, 'warn');
  // Apagarlo también vale al instante.
  await h.authed('PUT', '/api/system/ads-launch', { enabled: false, max_daily_budget: 450 });
  assert.equal((await owner('GET', '/api/ads/whatsapp')).json().launch_enabled, false);
}));

t('si el .env define ADS_LAUNCH_ENABLED, manda él y el panel no lo cambia; ADS_MAX_DAILY_BUDGET es el máximo', async () => {
  await clearRow();
  await withEnv({ ADS_LAUNCH_ENABLED: undefined, ADS_MAX_DAILY_BUDGET: undefined }, async () => {
    await h.authed('PUT', '/api/system/ads-launch', { enabled: true, max_daily_budget: 5000 });
  });
  // El .env dice que no: queda apagado aunque el panel lo haya encendido, y el panel no lo puede cambiar.
  await withEnv({ ADS_LAUNCH_ENABLED: 'false' }, async () => {
    const s = await adsLaunchSettings();
    assert.equal(s.source, 'env');
    assert.equal(s.enabled, config.ads.launchEnabled);
    assert.equal((await h.authed('PUT', '/api/system/ads-launch', { enabled: true, max_daily_budget: 100 })).statusCode, 409);
  });
  // Con tope en el .env, el del panel no lo pasa.
  await withEnv({ ADS_LAUNCH_ENABLED: undefined, ADS_MAX_DAILY_BUDGET: String(config.ads.maxDailyBudget) }, async () => {
    const s = await adsLaunchSettings();
    assert.equal(s.source, 'panel');
    assert.equal(s.enabled, true);
    assert.equal(s.budget_ceiling, config.ads.maxDailyBudget);
    assert.equal(s.max_daily_budget, Math.min(5000, config.ads.maxDailyBudget));
  });
  await clearRow();
});
