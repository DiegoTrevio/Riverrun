/**
 * Anuncios de todas las redes (Zernio Ads): conectar el administrador de anuncios de una red, la regla de propiedad
 * (solo cuentas del perfil del negocio y de la red elegida), la sincronización de cuentas, campañas, gasto y problemas,
 * y lo que ve el negocio: gasto por moneda sin mezclarlas, problemas en español, sin ids de Zernio ni enlaces a Zernio.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, ext, pool, zer } from './harness.js';
const { syncAdConnection, queueDueAdSyncs, toAlert } = await import('../src/ads/ads.js');
const { zernioFootprint } = await import('../src/channels/zernio-connect.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let otherAccount: string;

const day = (offset: number) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
const lastConnect = () => [...ext.requests].reverse().find((x) => /^\/api\/v1\/connect\/[a-z]+\/ads$/.test(x.path))!;
const profileOf = async (accountId: string) => (await pool.query(`SELECT zernio_profile_id FROM accounts WHERE id = $1`, [accountId])).rows[0].zernio_profile_id as string;
const zAccount = (id: string, profileId: string, platform: string) =>
  zer.accounts.set(id, { _id: id, platform, profileId, username: 'palmas', displayName: 'Hotel Palmas', isActive: true });
const connRow = async (zid: string) => (await pool.query(`SELECT * FROM ad_connections WHERE zernio_account_id = $1`, [zid])).rows[0];

/** Pide conectar los anuncios de una red y devuelve el estado de un solo uso del retorno. */
async function begin(as: typeof owner, network: string) {
  const r = await as('POST', '/api/ads/connect', { network });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().kind, 'oauth');
  const q = lastConnect().query;
  return { token: q.get('redirect_url')!.split('/').pop()!, profileId: q.get('profileId')! };
}
const finish = (token: string, zid: string, connected = 'googleads') =>
  h.app.inject({ method: 'GET', url: `/zernio/ads-return/${token}?connected=${connected}&accountId=${zid}&username=x` });

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@anuncios.mx', name: 'Dueña', password: 'Pz-151-Qx-351-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@anuncios.mx', name: 'Agente', password: 'Pz-151-Qx-351-Kv', role: 'agent' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@anuncios.mx', 'Pz-151-Qx-351-Kv');
  agent = await h.loginAs('agente@anuncios.mx', 'Pz-151-Qx-351-Kv');
  otherAccount = (await h.authed('POST', '/api/accounts', { name: 'Otro negocio de anuncios' })).json().id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('conectar Google Ads: autoriza en Zernio, vuelve una sola vez y queda lista para traer sus cifras', async () => {
  const { token, profileId } = await begin(owner, 'google');
  assert.equal(lastConnect().path, '/api/v1/connect/googleads/ads');
  assert.equal(profileId, await profileOf(h.accountId));
  zAccount('ads_g', profileId, 'googleads');
  const r = await finish(token, 'ads_g');
  assert.equal(r.statusCode, 302);
  assert.match(String(r.headers.location), /#\/anuncios\?anuncios=ok$/);
  const row = await connRow('ads_g');
  assert.equal(row.account_id, h.accountId);
  assert.equal(row.network, 'google');
  const job = (await pool.query(`SELECT 1 FROM jobs WHERE type = 'ads_sync' AND status = 'pending' AND payload->>'connection_id' = $1`, [row.id])).rowCount;
  assert.equal(job, 1);
  // El estado no sirve dos veces.
  assert.equal((await finish(token, 'ads_g')).statusCode, 403);
});

t('propiedad: no se guarda una cuenta de otro perfil, de otra red ni la que ya es de otro negocio', async () => {
  // Cuenta de anuncios en el perfil de OTRO negocio.
  const theirs = await begin((m, u, b) => h.authed(m, u, { ...(b ?? {}), account_id: otherAccount }), 'google');
  zAccount('ads_ajena', theirs.profileId, 'googleads');
  assert.match(String((await finish(theirs.token, 'ads_ajena')).headers.location), /anuncios=ok$/);

  const a = await begin(owner, 'google');
  assert.match(String((await finish(a.token, 'ads_ajena')).headers.location), /anuncios=not_yours$/);
  assert.equal((await connRow('ads_ajena')).account_id, otherAccount);

  // En su perfil, pero de otra red (se pidió Google y volvió TikTok).
  const b = await begin(owner, 'google');
  zAccount('ads_tt', b.profileId, 'tiktokads');
  assert.match(String((await finish(b.token, 'ads_tt')).headers.location), /anuncios=not_yours$/);
  assert.equal(await connRow('ads_tt'), undefined);

  // Una cuenta que ya está guardada en otro negocio (p. ej. se movió de perfil en Zernio) no cambia de dueño.
  zer.accounts.get('ads_ajena').profileId = b.profileId;
  const c = await begin(owner, 'google');
  assert.match(String((await finish(c.token, 'ads_ajena')).headers.location), /anuncios=in_use$/);
  assert.equal((await connRow('ads_ajena')).account_id, otherAccount);
  zer.accounts.get('ads_ajena').profileId = theirs.profileId;

  // Cancelar en la red no guarda nada.
  const d = await begin(owner, 'google');
  const r = await h.app.inject({ method: 'GET', url: `/zernio/ads-return/${d.token}?error=access_denied` });
  assert.match(String(r.headers.location), /anuncios=cancelled$/);
});

t('Meta usa la autorización de Facebook ya conectado; X pide primero la cuenta de X', async () => {
  const profileId = await profileOf(h.accountId);
  zAccount('fb_1', profileId, 'facebook');
  await pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, profile_id, platform, username, status) VALUES ($1, 'fb_1', $2, 'facebook', 'palmas', 'active')`, [h.accountId, profileId]);
  zAccount('ads_m', profileId, 'metaads');
  zer.adsAlready = 'ads_m';
  const r = await owner('POST', '/api/ads/connect', { network: 'meta' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().kind, 'connected');
  assert.equal(lastConnect().path, '/api/v1/connect/facebook/ads');
  assert.equal(lastConnect().query.get('accountId'), 'fb_1');
  assert.equal((await connRow('ads_m')).network, 'meta');

  const x = await owner('POST', '/api/ads/connect', { network: 'x' });
  assert.equal(x.statusCode, 400);
  assert.match(x.json().error, /Primero conecta tu cuenta de X/);
  assert.equal((await owner('POST', '/api/ads/connect', { network: 'myspace' })).statusCode, 400);
});

t('sincronizar: cuentas, todas las páginas de campañas, gasto por moneda sin mezclar y problemas en español', async () => {
  const g = await connRow('ads_g');
  const m = await connRow('ads_m');
  zer.adAccounts.set('ads_g', [{ id: '123-456-7890', name: 'Palmas MX', currency: 'mxn', status: 'ENABLED' }]);
  zer.adCampaigns.set('ads_g', [
    [{ platformCampaignId: 'g1', campaignName: 'Búsqueda hotel', status: 'active', currency: 'MXN', budget: { amount: 500, type: 'daily' }, adCount: 3, platformAdAccountName: 'Palmas MX', goal: 'traffic', metrics: { spend: 1200.5, impressions: 40000, clicks: 900, conversions: 12, costPerConversion: 100.04 } }],
    [{ platformCampaignId: 'g2', campaignName: 'Pausada', status: 'paused', currency: 'MXN', metrics: { spend: 0 } }],
  ]);
  zer.adTimeline.set('ads_g', [
    { date: day(0), currency: 'MXN', adAccountId: '123-456-7890', spend: 100, impressions: 1000, clicks: 20, conversions: 1 },
    { date: day(-3), currency: 'MXN', adAccountId: '123-456-7890', spend: 200, impressions: 2000, clicks: 30, conversions: 2 },
    { date: day(-20), currency: 'MXN', adAccountId: '123-456-7890', spend: 900.5, impressions: 37000, clicks: 850, conversions: 9 },
  ]);
  zer.adAlerts.set('ads_g', [
    { id: 'al1', kind: 'ad_rejected', severity: 'error', title: 'Ad rejected', entity: { level: 'ad', name: 'Anuncio 1' }, fix: { label: 'Open', url: 'https://zernio.com/dashboard/ads' } },
  ]);
  zer.adAccounts.set('ads_m', [{ id: 'act_1', name: 'Palmas US', currency: 'USD', accountStatus: 1 }]);
  zer.adCampaigns.set('ads_m', [[{ platformCampaignId: 'm1', campaignName: 'Reels verano', status: 'active', currency: 'USD', metrics: { spend: 40 } }]]);
  zer.adTimeline.set('ads_m', [{ date: day(0), currency: 'USD', adAccountId: 'act_1', spend: 40, impressions: 5000, clicks: 70, conversions: 0 }]);
  zer.adAlerts.set('ads_m', [{ id: 'al2', kind: 'payment', severity: 'warning', entity: { level: 'ad_account', name: 'Palmas US' }, fix: { url: 'https://business.facebook.com/billing_hub' } }]);
  await syncAdConnection(g.id);
  await syncAdConnection(m.id);

  const r = await owner('GET', '/api/ads');
  assert.equal(r.statusCode, 200, r.body);
  const o = r.json();
  assert.deepEqual(o.spend.today, { MXN: 100, USD: 40 });
  assert.deepEqual(o.spend.week, { MXN: 300, USD: 40 });
  assert.deepEqual(o.spend.month, { MXN: 1200.5, USD: 40 });
  assert.deepEqual(o.campaigns.map((c: any) => c.name), ['Búsqueda hotel', 'Reels verano', 'Pausada']);
  const top = o.campaigns[0];
  assert.deepEqual(top.budget, { amount: 500, type: 'daily' });
  assert.equal(top.metrics.conversions, 12);
  assert.equal(top.network_label, 'Google Ads');
  const google = o.connections.find((c: any) => c.network === 'google');
  assert.deepEqual(google.totals.spend, { MXN: 1200.5 });
  assert.equal(google.totals.clicks, 900);
  // Problemas: primero los graves, en español; el enlace al panel de Zernio no sale, el de la red sí.
  assert.equal(o.alerts[0].title, 'La red rechazó un anuncio');
  assert.equal(o.alerts[0].fix_url, '');
  assert.equal(o.alerts[1].title, 'La cuenta publicitaria tiene un problema de pago');
  assert.equal(o.alerts[1].fix_url, 'https://business.facebook.com/billing_hub');
  // Sin ids de Zernio ni de las campañas de la red.
  assert.doesNotMatch(r.body, /ads_g|ads_m|"g1"|"m1"|zernio_account_id|profile_id/);
});

t('lo que se borró en la red desaparece; si Zernio ya no tiene la conexión queda por reconectar', async () => {
  const g = await connRow('ads_g');
  zer.adCampaigns.set('ads_g', [[{ platformCampaignId: 'g1', campaignName: 'Búsqueda hotel', status: 'active', currency: 'MXN', metrics: { spend: 1300 } }]]);
  await syncAdConnection(g.id);
  const names = (await pool.query(`SELECT name FROM ad_campaigns WHERE connection_id = $1`, [g.id])).rows.map((x) => x.name);
  assert.deepEqual(names, ['Búsqueda hotel']);

  zer.accounts.delete('ads_g');
  await syncAdConnection(g.id);
  const row = await connRow('ads_g');
  assert.equal(row.status, 'needs_reconnect');
  assert.match(row.sync_error, /vuelve a conectarla/);
  // Las campañas que ya había se conservan (no se borran por un error).
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ad_campaigns WHERE connection_id = $1`, [g.id])).rows[0].n, 1);
  // La revisión de cada hora no la vuelve a pedir mientras esté por reconectar.
  await pool.query(`UPDATE ad_connections SET synced_at = now() - interval '2 hours'`);
  await pool.query(`DELETE FROM jobs WHERE type = 'ads_sync'`);
  await queueDueAdSyncs();
  const queued = (await pool.query(`SELECT payload->>'connection_id' AS id FROM jobs WHERE type = 'ads_sync'`)).rows.map((x) => x.id);
  assert.ok(!queued.includes(g.id));
  assert.ok(queued.includes((await connRow('ads_m')).id));
  zAccount('ads_g', await profileOf(h.accountId), 'googleads');
});

t('quien atiende conversaciones no ve los anuncios; otro negocio no puede actualizar ni desconectar los ajenos', async () => {
  assert.equal((await agent('GET', '/api/ads')).statusCode, 403);
  const ajena = await connRow('ads_ajena');
  assert.equal((await owner('POST', `/api/ads/connections/${ajena.id}/sync`)).statusCode, 404);
  assert.equal((await owner('POST', `/api/ads/connections/${ajena.id}/disconnect`)).statusCode, 404);
  assert.ok(await connRow('ads_ajena'));
  // Pedir otro negocio por la URL devuelve el propio (solo el superadmin elige negocio).
  const own = (await owner('GET', `/api/ads?account_id=${otherAccount}`)).json();
  assert.ok(own.connections.every((c: any) => c.id !== ajena.id));
});

t('desconectar quita la conexión en Zernio y sus cifras; borrar el negocio también quita sus anuncios de Zernio', async () => {
  const m = await connRow('ads_m');
  const r = await owner('POST', `/api/ads/connections/${m.id}/disconnect`);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(ext.requests.some((x) => x.method === 'DELETE' && x.path === '/api/v1/accounts/ads_m'));
  assert.equal(await connRow('ads_m'), undefined);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ad_campaigns WHERE connection_id = $1`, [m.id])).rows[0].n, 0);

  const fp = await zernioFootprint(otherAccount);
  assert.ok(fp.accounts.includes('ads_ajena'));
});

t('respuestas raras de Zernio no borran nada: sin lista, sin paginación con página llena o un 404 de otra cosa', async () => {
  const g = (await connRow('ads_g')) ?? null;
  assert.ok(g);
  await pool.query(`UPDATE ad_connections SET status = 'active', sync_error = '' WHERE id = $1`, [g.id]);
  zer.adCampaigns.set('ads_g', [[{ platformCampaignId: 'g1', campaignName: 'Búsqueda hotel', status: 'active', currency: 'MXN', metrics: { spend: 10 } },
    { platformCampaignId: 'g3', campaignName: 'Con \u0000 nulo', status: 'active', currency: 'MXN', metrics: { spend: 1 } }]]);
  await syncAdConnection(g.id);
  const names = async () => (await pool.query(`SELECT name FROM ad_campaigns WHERE connection_id = $1 ORDER BY name`, [g.id])).rows.map((x) => x.name);
  assert.deepEqual(await names(), ['Búsqueda hotel', 'Con   nulo']);

  // Páginas llenas sin datos de paginación hasta el tope: no se sabe si hay más, así que no se borra lo demás.
  const full = Array.from({ length: 100 }, (_, i) => ({ platformCampaignId: `p${i}`, campaignName: `Campaña ${i}`, status: 'active', currency: 'MXN' }));
  const before = zer.adCampaigns.get('ads_g');
  zer.adCampaigns.set('ads_g', [full]);
  zer.adsNoPagination = true;
  await syncAdConnection(g.id);
  zer.adsNoPagination = false;
  zer.adCampaigns.set('ads_g', before!);
  assert.equal((await names()).length, 102, 'las dos de antes siguen junto a las 100 nuevas');

  // Un 404 de una ruta, con la cuenta todavía en el perfil: es un error, no «hay que reconectar».
  zer.adsFail = 404;
  await syncAdConnection(g.id);
  zer.adsFail = 0;
  const row = await connRow('ads_g');
  assert.equal(row.status, 'error');
  assert.equal((await names()).length, 102);
  assert.equal(row.sync_started_at, null, 'no queda «actualizando» colgado');
});

t('los enlaces para resolver un problema solo llevan a la red (no a Zernio ni a otro sitio)', async () => {
  const fix = (url: string) => toAlert({ id: 'x', kind: 'payment', fix: { url } }).fix_url;
  assert.equal(fix('https://business.facebook.com/billing_hub'), 'https://business.facebook.com/billing_hub');
  assert.equal(fix('https://ads.google.com/aw/billing'), 'https://ads.google.com/aw/billing');
  assert.equal(fix('https://zernio.com/dashboard'), '');
  assert.equal(fix('https://evil.example/pay'), '');
  assert.equal(fix('https://business.facebook.com@evil.example/x'), '');
  assert.equal(fix('javascript:alert(1)'), '');
  assert.equal(fix('http://business.facebook.com/x'), '');
  assert.notEqual(toAlert({ id: 'zernio_alert_1' }).id, 'zernio_alert_1');
});
