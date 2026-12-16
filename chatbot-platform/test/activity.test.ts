/**
 * Actividad (A4): la línea de tiempo del negocio junta anuncios, publicaciones, contenido, campañas y la IA con quién lo
 * hizo; «En curso ahora» muestra lo que se está trabajando; los filtros por tipo, red y persona; otro negocio no ve
 * nada; y la sincronización de anuncios anota campañas nuevas, cambios de estado y de presupuesto.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, zer } from './harness.js';
const { diffCampaigns, syncAdConnection } = await import('../src/ads/ads.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void> | void) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let ana: string;
let other: string;

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const kinds = (items: any[]) => items.map((i) => `${i.type}:${i.kind}`);

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  ana = (await h.addUser({ account_id: h.accountId, email: 'ana@actividad.mx', name: 'Ana', password: 'Pz-151-Qx-351-Kv', role: 'admin' })).id;
  await h.addUser({ account_id: h.accountId, email: 'agente@actividad.mx', name: 'Agente', password: 'Pz-151-Qx-351-Kv', role: 'agent' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('ana@actividad.mx', 'Pz-151-Qx-351-Kv');
  agent = await h.loginAs('agente@actividad.mx', 'Pz-151-Qx-351-Kv');
  other = (await h.addAccount({ name: 'Otro negocio de actividad' })).id;

  const acc = h.accountId;
  // Anuncios: una conexión con su historia y el gasto de hoy en dos monedas.
  const conn = (await one(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'act_meta', 'meta', 'metaads', 'Hotel Palmas') RETURNING id`, [acc])).id;
  await pool.query(`INSERT INTO ad_events (account_id, connection_id, network, kind, name, user_id, created_at) VALUES ($1, $2, 'meta', 'connected', 'Hotel Palmas', $3, now() - interval '3 hours')`, [acc, conn, ana]);
  await pool.query(`INSERT INTO ad_events (account_id, connection_id, network, kind, campaign_id, name, before, after, created_at) VALUES ($1, $2, 'meta', 'status', 'c1', 'Reels verano', 'active', 'rejected', now() - interval '2 hours')`, [acc, conn]);
  await pool.query(`INSERT INTO ad_daily (connection_id, account_id, ad_account_id, day, currency, spend) VALUES ($1, $2, 'a1', (now() AT TIME ZONE 'UTC')::date, 'MXN', 120.5), ($1, $2, 'a2', (now() AT TIME ZONE 'UTC')::date, 'USD', 40)`, [conn, acc]);
  // Publicaciones: una publicada en Instagram por Ana y una programada para mañana.
  const pub = (await one(`INSERT INTO social_publications (account_id, status, text, published_at, created_by) VALUES ($1, 'publicada', 'Promo de diciembre\nsegunda línea', now() - interval '1 hour', $2) RETURNING id`, [acc, ana])).id;
  await pool.query(`INSERT INTO social_publication_targets (publication_id, account_id, zernio_account_id, platform, status) VALUES ($1, $2, 'ig_act', 'instagram', 'publicada')`, [pub, acc]);
  const next = (await one(`INSERT INTO social_publications (account_id, status, text, scheduled_for, created_by) VALUES ($1, 'programada', 'Rifa de enero', now() + interval '1 day', $2) RETURNING id`, [acc, ana])).id;
  await pool.query(`INSERT INTO social_publication_targets (publication_id, account_id, zernio_account_id, platform) VALUES ($1, $2, 'tt_act', 'tiktok')`, [next, acc]);
  // Contenido: un trabajo haciéndose.
  const product = (await one(`INSERT INTO creative_products (account_id, title) VALUES ($1, 'Suite con vista') RETURNING id`, [acc])).id;
  await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, progress, idempotency_key, created_by, started_at) VALUES ($1, $2, 'imagenes', 'running', 0.4, 'act-job-0001', $3, now())`, [acc, product, ana]);
  // Campaña de mensajes enviándose.
  const ch = (await one(`INSERT INTO channels (account_id, type, name, webhook_token, config) VALUES ($1, 'whatsapp', 'WA', 'tok-actividad', '{}') RETURNING id`, [acc])).id;
  await pool.query(`INSERT INTO campaigns (account_id, channel_id, name, status, stats) VALUES ($1, $2, 'Aviso de temporada', 'sending', '{"sent": 3, "pending": 7}')`, [acc, ch]);
  // La IA: un cambio hecho por el Copiloto para Ana y una propuesta de un asistente externo esperando aprobación.
  const thread = (await one(`INSERT INTO copilot_threads (account_id, user_id) VALUES ($1, $2) RETURNING id`, [acc, ana])).id;
  const turn = (await one(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status, finished_at) VALUES ($1, $2, $3, 'done', now()) RETURNING id`, [thread, acc, ana])).id;
  const mcpTurn = (await one(`INSERT INTO copilot_turns (thread_id, account_id, user_id, origin, status, finished_at) VALUES ($1, $2, $3, 'mcp', 'done', now()) RETURNING id`, [thread, acc, ana])).id;
  await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, risk, status, title, executed_at) VALUES ($1, $2, $3, $4, 'x', 'reversible', 'done', 'Etiquetar a 4 contactos', now() - interval '30 minutes')`, [thread, turn, acc, ana]);
  await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, risk, status, title, expires_at) VALUES ($1, $2, $3, $4, 'x', 'confirm', 'proposed', 'Cambiar el horario', now() + interval '1 hour')`, [thread, mcpTurn, acc, ana]);
  // Otro negocio: nada de esto debe verse.
  await pool.query(`INSERT INTO social_publications (account_id, status, text, published_at) VALUES ($1, 'publicada', 'SECRETO-OTRO', now())`, [other]);
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('una sola línea de tiempo con anuncios, publicaciones, contenido, campañas y la IA, y quién lo hizo', async () => {
  const r = await owner('GET', '/api/activity');
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json();
  const k = kinds(d.items);
  for (const want of ['anuncios:connected', 'anuncios:status', 'anuncios:spend', 'publicaciones:publicada', 'contenido:running', 'campanas:sending', 'ia:done']) assert.ok(k.includes(want), `${want} en ${k}`);
  // Lo más nuevo primero.
  assert.deepEqual(d.items.map((i: any) => i.at), [...d.items.map((i: any) => i.at)].sort().reverse());
  const by = (kind: string) => d.items.find((i: any) => `${i.type}:${i.kind}` === kind);
  assert.deepEqual(by('anuncios:connected').actor, { kind: 'persona', name: 'Ana' });
  assert.equal(by('anuncios:status').actor.kind, 'red');
  assert.equal(by('anuncios:status').data.after, 'rejected');
  // El gasto del día va por moneda, sin convertir.
  assert.deepEqual(by('anuncios:spend').data.spend.sort((a: any, b: any) => a.currency.localeCompare(b.currency)), [{ currency: 'MXN', amount: 120.5 }, { currency: 'USD', amount: 40 }]);
  assert.equal(by('publicaciones:publicada').name, 'Promo de diciembre');
  assert.deepEqual(by('publicaciones:publicada').networks, ['instagram']);
  assert.deepEqual(by('ia:done').actor, { kind: 'ia', name: 'copilot' });
  assert.equal(by('ia:done').data.for, 'Ana');
  // Lo que se está trabajando ahora.
  const now = kinds(d.now);
  for (const want of ['ia:proposed', 'contenido:running', 'publicaciones:programada', 'campanas:sending']) assert.ok(now.includes(want), `${want} en ${now}`);
  assert.deepEqual(d.now.find((i: any) => i.kind === 'proposed').actor, { kind: 'ia', name: 'external' });
  assert.ok(d.people.some((p: any) => p.name === 'Ana'));
  assert.deepEqual(d.networks.map((n: any) => n.id), ['meta', 'tiktok', 'instagram'], 'primero las redes de anuncios');
  // Nada de otro negocio, ni ids de Zernio.
  assert.doesNotMatch(r.body, /SECRETO-OTRO|act_meta|ig_act|tt_act/);
});

t('filtros por tipo, red y persona; la página siguiente sigue donde quedó', async () => {
  const ads = (await owner('GET', '/api/activity?type=anuncios')).json();
  assert.ok(ads.items.length && ads.items.every((i: any) => i.type === 'anuncios'));
  assert.ok(ads.now.every((i: any) => i.type === 'anuncios'));
  const ig = (await owner('GET', '/api/activity?network=instagram')).json();
  assert.deepEqual(kinds(ig.items), ['publicaciones:publicada']);
  const byAna = (await owner('GET', `/api/activity?user=${ana}`)).json();
  assert.ok(byAna.items.length && byAna.items.every((i: any) => i.user_id === ana), 'solo lo de Ana (sin gasto del día ni campañas automáticas)');
  const first = (await owner('GET', '/api/activity?limit=2')).json();
  assert.equal(first.items.length, 2);
  assert.ok(first.next_before);
  const second = (await owner('GET', `/api/activity?limit=2&before=${encodeURIComponent(first.next_before)}`)).json();
  assert.ok(second.items.length);
  assert.ok(second.items.every((i: any) => i.at < first.next_before));
  assert.equal(second.now, undefined, 'las páginas siguientes no repiten «En curso ahora»');
  assert.equal((await owner('GET', '/api/activity?type=otra')).statusCode, 400);
  assert.equal((await owner('GET', '/api/activity?before=ayer')).statusCode, 400);
});

t('quien atiende conversaciones no la ve; pedir otro negocio devuelve el propio', async () => {
  assert.equal((await agent('GET', '/api/activity')).statusCode, 403);
  const r = await owner('GET', `/api/activity?account_id=${other}`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /SECRETO-OTRO/);
});

t('cambios de campañas: la primera sincronización no anota «nuevas»; luego sí, con estado, presupuesto y las que ya no están', () => {
  const stored = [{ platform_id: 'a', name: 'A', status: 'active', budget_amount: '100.00', currency: 'MXN' }, { platform_id: 'b', name: 'B', status: 'active', budget_amount: null, currency: 'MXN' }];
  const fresh = [{ id: 'a', name: 'A', status: 'paused', budget: '150', currency: 'MXN' }, { id: 'c', name: 'C', status: 'active', budget: '', currency: 'USD' }];
  assert.deepEqual(diffCampaigns([], fresh, true, true), []);
  assert.deepEqual(diffCampaigns(stored, fresh, false, true).map((e) => `${e.kind}:${e.campaignId}:${e.before ?? ''}>${e.after ?? ''}`),
    ['status:a:active>paused', 'budget:a:100>150', 'created:c:>active', 'removed:b:active>']);
  // Con la lista incompleta no se anota que desaparecieron.
  assert.ok(!diffCampaigns(stored, fresh, false, false).some((e) => e.kind === 'removed'));
  // El mismo presupuesto escrito distinto ("100.00" y 100) no es un cambio.
  assert.deepEqual(diffCampaigns(stored, [{ id: 'a', name: 'A', status: 'active', budget: '100', currency: 'MXN' }, { id: 'b', name: 'B', status: 'active', budget: '', currency: 'MXN' }], false, true), []);
});

t('la sincronización de anuncios deja en Actividad lo que cambió en la red', async () => {
  const profileId = (await one(`SELECT zernio_profile_id FROM accounts WHERE id = $1`, [h.accountId])).zernio_profile_id ?? 'prof_act';
  const conn = (await one(`INSERT INTO ad_connections (account_id, zernio_account_id, profile_id, network, platform, display_name) VALUES ($1, 'act_g', $2, 'google', 'googleads', 'Hotel Palmas') RETURNING id`, [h.accountId, profileId])).id;
  zer.accounts.set('act_g', { _id: 'act_g', platform: 'googleads', profileId, isActive: true });
  zer.adCampaigns.set('act_g', [[{ platformCampaignId: 'g1', campaignName: 'Búsqueda hotel', status: 'active', currency: 'MXN', budget: { amount: 200 } }]]);
  await syncAdConnection(conn);
  assert.equal((await one(`SELECT count(*)::int AS n FROM ad_events WHERE connection_id = $1`, [conn])).n, 0, 'la primera foto no se anota');
  zer.adCampaigns.set('act_g', [[
    { platformCampaignId: 'g1', campaignName: 'Búsqueda hotel', status: 'paused', currency: 'MXN', budget: { amount: 350 } },
    { platformCampaignId: 'g2', campaignName: 'Display diciembre', status: 'active', currency: 'MXN' },
  ]]);
  await syncAdConnection(conn);
  const rows = (await pool.query(`SELECT kind, name, before, after FROM ad_events WHERE connection_id = $1 ORDER BY id`, [conn])).rows;
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.name}:${r.before}>${r.after}`), ['status:Búsqueda hotel:active>paused', 'budget:Búsqueda hotel:200>350', 'created:Display diciembre:>active']);
  // Al desconectar queda quién lo hizo, aunque la conexión ya no exista.
  const r = await owner('POST', `/api/ads/connections/${conn}/disconnect`, {});
  assert.equal(r.statusCode, 200, r.body);
  const gone = await one(`SELECT connection_id, user_id, network FROM ad_events WHERE kind = 'disconnected' AND network = 'google'`);
  assert.deepEqual({ ...gone }, { connection_id: null, user_id: ana, network: 'google' });
  const d = (await owner('GET', '/api/activity?type=anuncios')).json();
  assert.ok(d.items.some((i: any) => i.kind === 'disconnected' && i.actor.name === 'Ana'));
});

t('muchos cambios del mismo momento (una sincronización) no se pierden ni se repiten al pasar de página; el filtro de X sirve', async () => {
  const acc = (await h.addAccount({ name: 'Negocio de páginas', admin: { email: 'paginas@actividad.mx', password: 'Pz-151-Qx-351-Kv' } })).id;
  await pool.query(`UPDATE users SET email_verified_at = now() WHERE email = 'paginas@actividad.mx'`);
  const as = await h.loginAs('paginas@actividad.mx', 'Pz-151-Qx-351-Kv');
  // 7 cambios con la misma hora exacta (microsegundos incluidos), como los de una sola sincronización.
  await pool.query(`INSERT INTO ad_events (account_id, network, kind, campaign_id, name, before, after, created_at)
    SELECT $1, 'x', 'status', 'c' || n, 'Campaña ' || n, 'active', 'paused', '2026-12-10 10:00:00.123456+00' FROM generate_series(1, 7) n`, [acc]);
  const seen: string[] = [];
  let url = '/api/activity?limit=3';
  for (let i = 0; i < 5; i++) {
    const d = (await as('GET', url)).json();
    seen.push(...d.items.map((it: any) => it.name));
    if (!d.next_before) break;
    url = `/api/activity?limit=3&before=${encodeURIComponent(d.next_before)}&key=${d.next_key}`;
  }
  assert.deepEqual([...seen].sort(), Array.from({ length: 7 }, (_, n) => `Campaña ${n + 1}`).sort());
  const x = await as('GET', '/api/activity?network=x');
  assert.equal(x.statusCode, 200, x.body);
  assert.equal(x.json().items.length, 7);
});

t('si la primera sincronización falló, la siguiente no anota todas las campañas como nuevas', async () => {
  const profileId = (await one(`SELECT zernio_profile_id FROM accounts WHERE id = $1`, [h.accountId])).zernio_profile_id ?? 'prof_act';
  // Ya hubo un intento (con error: synced_at tiene valor) pero no quedó ninguna campaña guardada.
  const conn = (await one(`INSERT INTO ad_connections (account_id, zernio_account_id, profile_id, network, platform, display_name, status, synced_at) VALUES ($1, 'act_li', $2, 'linkedin', 'linkedinads', 'Palmas', 'error', now()) RETURNING id`, [h.accountId, profileId])).id;
  zer.accounts.set('act_li', { _id: 'act_li', platform: 'linkedinads', profileId, isActive: true });
  zer.adCampaigns.set('act_li', [[{ platformCampaignId: 'l1', campaignName: 'Empresas', status: 'active', currency: 'USD' }]]);
  await syncAdConnection(conn);
  assert.equal((await one(`SELECT status FROM ad_connections WHERE id = $1`, [conn])).status, 'active');
  assert.equal((await one(`SELECT count(*)::int AS n FROM ad_events WHERE connection_id = $1`, [conn])).n, 0);
});
