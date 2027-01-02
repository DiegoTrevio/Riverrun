/**
 * Revisor de campañas de punta a punta: los chats que llegan por un anuncio (externalAdReply de Evolution) quedan ligados
 * al anuncio, las ventas son tarjetas ganadas de esos chats, y la revisión decide con las metas del negocio. Pausa solo
 * con la pausa automática encendida y datos frescos, no repite el mismo juicio, nunca reanuda, no mezcla negocios y solo
 * la ven los administradores.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, zer } from './harness.js';
const { runJudge, runDueJudges } = await import('../src/ads/judge.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let otherAccount: string;
let connectionId: string;
let otherConnectionId: string;
let pipelineMx: string;
let pipelineUs: string;
let msgN = 0;

async function metaConnection(accountId: string, zid: string) {
  zer.accounts.set(zid, { _id: zid, platform: 'metaads', profileId: 'p', username: 'palmas', displayName: 'Hotel Palmas', isActive: true });
  const id = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name, synced_at) VALUES ($1, $2, 'meta', 'metaads', 'Hotel Palmas', now()) RETURNING id`,
    [accountId, zid])).rows[0].id as string;
  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_111', 'Palmas Ads', 'MXN')`, [id, accountId]);
  return id;
}

/** Un anuncio a WhatsApp ya publicado (hace `days` días) con las cifras que trajo la última sincronización. */
async function launched(o: { accountId?: string; conn?: string; ad: string; campaign: string; days?: number; spend: number; impressions?: number; name?: string; status?: string; budget?: number }) {
  const accountId = o.accountId ?? h.accountId;
  const conn = o.conn ?? connectionId;
  const id = (await pool.query(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, headline, body, daily_budget, currency, status, platform_campaign_id, platform_ad_id, launched_at)
     VALUES ($1, $2, 'act_111', $3, 'Promo', 'Escríbenos', $4, 'MXN', $5, $6, $7, now() - make_interval(days => $8)) RETURNING id`,
    [accountId, conn, o.name ?? `Anuncio ${o.ad}`, o.budget ?? 150, o.status ?? 'launched', o.campaign, o.ad, o.days ?? 7])).rows[0].id as string;
  await setMetrics(conn, accountId, o.campaign, o.spend, o.impressions ?? 20000);
  return id;
}
const setMetrics = (conn: string, accountId: string, campaign: string, spend: number, impressions = 20000) => pool.query(
  `INSERT INTO ad_campaigns (connection_id, account_id, platform_id, name, status, currency, metrics) VALUES ($1, $2, $3, $3, 'active', 'MXN', $4)
   ON CONFLICT (connection_id, platform_id) DO UPDATE SET metrics = $4`,
  [conn, accountId, campaign, JSON.stringify({ spend, impressions, clicks: 200 })]);

/** Un cliente escribe tocando el anuncio (como lo manda Evolution: contextInfo.externalAdReply). */
async function fromAd(phone: string, adId: string, text = 'Hola, vi su anuncio') {
  const r = await h.app.inject({
    method: 'POST', url: `/webhook/${h.token}`,
    payload: {
      event: 'messages.upsert', instance: 'palmas',
      data: {
        key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id: `AD-${++msgN}-${Date.now()}` }, pushName: 'Cliente',
        message: { extendedTextMessage: { text, contextInfo: { externalAdReply: { sourceType: 'ad', sourceId: adId, sourceUrl: 'https://fb.me/promo', title: 'Promo diciembre', ctwaClid: 'Clk_1' } } } },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    },
  });
  assert.equal(r.statusCode, 200, r.body);
}
const convOf = async (phone: string) => (await pool.query(
  `SELECT c.id FROM conversations c JOIN contacts k ON k.id = c.contact_id WHERE k.phone = $1 AND c.account_id = $2`, [phone, h.accountId])).rows[0]?.id as string;
const judgments = async (draft: string) => (await pool.query(`SELECT * FROM ad_judgments WHERE draft_id = $1 ORDER BY id`, [draft])).rows;
const draftStatus = async (id: string) => (await pool.query(`SELECT status FROM ad_whatsapp_drafts WHERE id = $1`, [id])).rows[0].status;
const settings = (b: Record<string, unknown>) => owner('PUT', '/api/ads/judge/settings', b);

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@revisor.mx', name: 'Dueña', password: 'Pz-151-Qx-351-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@revisor.mx', name: 'Agente', password: 'Pz-151-Qx-351-Kv', role: 'agent' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@revisor.mx', 'Pz-151-Qx-351-Kv');
  agent = await h.loginAs('agente@revisor.mx', 'Pz-151-Qx-351-Kv');
  otherAccount = (await h.authed('POST', '/api/accounts', { name: 'Otro negocio del revisor' })).json().id;
  connectionId = await metaConnection(h.accountId, 'ads_judge_meta');
  otherConnectionId = await metaConnection(otherAccount, 'ads_judge_meta_otro');
  const stages = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }, { id: 'perdido', name: 'Perdido', kind: 'lost' }]);
  pipelineMx = (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas', $2, 'MXN') RETURNING id`, [h.accountId, stages])).rows[0].id;
  pipelineUs = (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas USD', $2, 'USD') RETURNING id`, [h.accountId, stages])).rows[0].id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('solo administradores ven, cambian y corren el revisor', async () => {
  assert.equal((await agent('GET', '/api/ads/judge')).statusCode, 403);
  assert.equal((await agent('PUT', '/api/ads/judge/settings', { auto_pause: true })).statusCode, 403);
  assert.equal((await agent('POST', '/api/ads/judge/run')).statusCode, 403);
  const r = await owner('GET', '/api/ads/judge');
  assert.equal(r.statusCode, 200, r.body);
  const o = r.json();
  assert.deepEqual([o.settings.enabled, o.settings.auto_pause, o.settings.target_cost_per_chat], [true, false, null], 'encendido, sin pausa automática y sin metas');
  assert.deepEqual([o.results, o.judgments], [[], []]);
});

t('metas: se validan, se guardan con quién las cambió y una meta vacía es «sin meta»', async () => {
  for (const bad of [{ min_days: 0 }, { min_days: 31 }, { min_impressions: -1 }, { min_impressions: 2_000_000 }, { target_cost_per_chat: -5 }, { target_cost_per_chat: 0 }, { auto_pause: 'sí' }]) {
    assert.equal((await settings(bad)).statusCode, 400, JSON.stringify(bad));
  }
  const r = await settings({ target_cost_per_chat: 100, target_cost_per_sale: 800, min_days: 3, min_impressions: 1000 });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().target_cost_per_chat, r.json().target_cost_per_sale, r.json().auto_pause], [100, 800, false]);
  assert.equal((await settings({ target_cost_per_sale: null })).json().target_cost_per_sale, null);
  const row = (await pool.query(`SELECT s.updated_by, u.email FROM ad_judge_settings s JOIN users u ON u.id = s.updated_by WHERE s.account_id = $1`, [h.accountId])).rows[0];
  assert.equal(row.email, 'duena@revisor.mx');
});

t('los chats que llegan por el anuncio se ligan a él (una vez por conversación) y las ventas son tarjetas ganadas', async () => {
  await settings({ target_cost_per_chat: 100, target_cost_per_sale: null, auto_pause: false });
  const d = await launched({ ad: 'pad_ventas', campaign: 'cmp_ventas', spend: 450, name: 'Con ventas' });
  await fromAd('5215500000001', 'pad_ventas');
  await fromAd('5215500000001', 'pad_ventas', 'Otra pregunta');
  await fromAd('5215500000002', 'pad_ventas');
  await fromAd('5215500000003', 'pad_ventas');
  await fromAd('5215500000004', 'pad_ventas');
  await fromAd('5215500000005', 'pad_ventas');
  await h.idle();
  const refs = (await pool.query(`SELECT * FROM ad_referrals WHERE platform_ad_id = 'pad_ventas' ORDER BY first_at`)).rows;
  assert.equal(refs.length, 5);
  // Los mensajes se procesan a la vez: el primero en guardarse no siempre es el del primer cliente.
  const twice = await convOf('5215500000001');
  const first = refs.find((r) => r.conversation_id === twice);
  assert.deepEqual([first?.hits, first?.headline, first?.source_url, first?.account_id], [2, 'Promo diciembre', 'https://fb.me/promo', h.accountId]);
  assert.ok(refs.every((r) => r.contact_id), 'con su contacto');
  // El mensaje se atendió igual (el agente contestó).
  assert.ok(h.sent.some((s) => s.to === '5215500000001'));
  // Dos ventas: una en pesos (suma su valor) y otra en un embudo en dólares (cuenta, pero no suma); una perdida no cuenta.
  await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value) VALUES ($1, $2, $3, 'ganado', 2500)`, [h.accountId, pipelineMx, await convOf('5215500000001')]);
  await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value) VALUES ($1, $2, $3, 'ganado', 300)`, [h.accountId, pipelineUs, await convOf('5215500000002')]);
  await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value) VALUES ($1, $2, $3, 'perdido', 900)`, [h.accountId, pipelineMx, await convOf('5215500000003')]);
  const o = (await owner('GET', '/api/ads/judge')).json();
  const res = o.results.find((x: any) => x.draft_id === d);
  assert.deepEqual([res.spend, res.chats, res.cost_per_chat, res.sales, res.sales_value, res.sales_other_currency, res.cost_per_sale],
    [450, 5, 90, 2, 2500, 1, 225]);
  assert.deepEqual([res.verdict, res.rule], ['seguir', 'seguir']);
  assert.match(res.reason, /\$90 MXN por chat/);
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'paused' WHERE id = $1`, [d]);
});

t('una campaña con varios anuncios suma los chats y ventas de todos, cada conversación y tarjeta una sola vez', async () => {
  await settings({ target_cost_per_chat: 100, target_cost_per_sale: null, auto_pause: false });
  const d = await launched({ ad: 'pad_multi_1', campaign: 'cmp_multi', spend: 300, name: 'Varios anuncios' });
  await pool.query(`UPDATE ad_whatsapp_drafts SET platform_ad_ids = ARRAY['pad_multi_1', 'pad_multi_2'] WHERE id = $1`, [d]);
  await fromAd('5215500000021', 'pad_multi_1');
  await fromAd('5215500000021', 'pad_multi_2', 'Vi también este');
  await fromAd('5215500000022', 'pad_multi_2');
  await fromAd('5215500000023', 'pad_de_otra_campana');
  await h.idle();
  await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value) VALUES ($1, $2, $3, 'ganado', 700)`, [h.accountId, pipelineMx, await convOf('5215500000021')]);
  const res = (await owner('GET', '/api/ads/judge')).json().results.find((x: any) => x.draft_id === d);
  assert.deepEqual([res.chats, res.cost_per_chat, res.sales, res.sales_value], [2, 150, 1, 700]);
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'paused' WHERE id = $1`, [d]);
});

t('un anuncio que lleva a una página web o que ya terminó no se juzga por chats ni se pausa', async () => {
  await settings({ target_cost_per_chat: 100, auto_pause: true });
  const web = await launched({ ad: 'pad_web', campaign: 'cmp_web', spend: 1000, name: 'A la web' });
  await pool.query(`UPDATE ad_whatsapp_drafts SET destination = 'web', link_url = 'https://hotel.mx', cta = 'LEARN_MORE' WHERE id = $1`, [web]);
  const over = await launched({ ad: 'pad_fin', campaign: 'cmp_fin', spend: 1000, name: 'Ya terminó' });
  await pool.query(`UPDATE ad_whatsapp_drafts SET ends_on = current_date - 3 WHERE id = $1`, [over]);
  const ids = (await owner('GET', '/api/ads/judge')).json().results.map((x: any) => x.draft_id);
  assert.ok(!ids.includes(web) && !ids.includes(over));
  await runJudge(h.accountId);
  assert.deepEqual([await draftStatus(web), await draftStatus(over)], ['launched', 'launched']);
  assert.deepEqual([...(await judgments(web)), ...(await judgments(over))], []);
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'paused' WHERE id = ANY($1::uuid[])`, [[web, over]]);
});

t('pausa automática apagada: decide «pausar» y lo anota, pero no toca la campaña; repetir no anota de nuevo', async () => {
  await settings({ target_cost_per_chat: 100, auto_pause: false });
  const d = await launched({ ad: 'pad_caro', campaign: 'cmp_caro', spend: 1000, name: 'Caro' });
  for (const p of ['5215500000011', '5215500000012', '5215500000013']) await fromAd(p, 'pad_caro');
  await h.idle();
  const before = zer.adStatusChanges.length;
  const r = await owner('POST', '/api/ads/judge/run');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().paused, 0);
  const js = await judgments(d);
  assert.equal(js.length, 1);
  assert.deepEqual([js[0].verdict, js[0].rule, js[0].action], ['pausar', 'chat_caro', 'none']);
  assert.match(js[0].reason, /\$333\.33 MXN/);
  assert.deepEqual([js[0].metrics.chats, js[0].metrics.spend, js[0].settings.target_cost_per_chat], [3, 1000, 100]);
  assert.equal(zer.adStatusChanges.length, before, 'no se llamó a Zernio');
  assert.equal(await draftStatus(d), 'launched');
  // Otra vuelta con lo mismo: nada nuevo.
  await runJudge(h.accountId);
  assert.equal((await judgments(d)).length, 1);
  // El juicio aparece en la pantalla.
  const o = (await owner('GET', '/api/ads/judge')).json();
  assert.ok(o.judgments.some((x: any) => x.draft_id === d && x.verdict === 'pausar' && x.name === 'Caro'));
  // Más de 24 horas después, el mismo juicio se vuelve a anotar.
  await pool.query(`UPDATE ad_judgments SET decided_at = now() - interval '25 hours' WHERE draft_id = $1`, [d]);
  await runJudge(h.accountId);
  assert.equal((await judgments(d)).length, 2);
});

t('pausa automática encendida: pausa en Meta, lo anota y nunca la reanuda aunque mejore', async () => {
  const d = (await pool.query(`SELECT id FROM ad_whatsapp_drafts WHERE platform_ad_id = 'pad_caro'`)).rows[0].id;
  await settings({ auto_pause: true });
  const r = await owner('POST', '/api/ads/judge/run');
  assert.equal(r.json().paused, 1, r.body);
  assert.deepEqual(zer.adStatusChanges.at(-1), { campaignId: 'cmp_caro', status: 'paused', platform: 'facebook' });
  assert.equal(await draftStatus(d), 'paused');
  const last = (await judgments(d)).at(-1);
  assert.deepEqual([last.verdict, last.action], ['pausar', 'paused']);
  // Mejoran las cifras: el revisor no revisa las pausadas ni las reanuda.
  await setMetrics(connectionId, h.accountId, 'cmp_caro', 100);
  const n = (await judgments(d)).length;
  await runJudge(h.accountId);
  assert.equal((await judgments(d)).length, n);
  assert.equal(await draftStatus(d), 'paused');
  assert.ok(!zer.adStatusChanges.some((c) => c.campaignId === 'cmp_caro' && c.status === 'active'), 'nunca reanuda');
});

t('si Zernio no acepta la pausa, queda anotado el intento con su error y la campaña sigue publicada', async () => {
  const d = await launched({ ad: 'pad_falla', campaign: 'cmp_falla', spend: 900, name: 'Falla' }); // 0 chats con 9 veces la meta
  zer.unauthorized = true;
  try {
    const r = await runJudge(h.accountId);
    assert.equal(r.pause_failed, 1);
  } finally {
    zer.unauthorized = false;
  }
  const last = (await judgments(d)).at(-1);
  assert.deepEqual([last.verdict, last.rule, last.action], ['pausar', 'sin_chats', 'pause_failed']);
  assert.ok(last.action_error.length > 0);
  assert.equal(await draftStatus(d), 'launched');
  // En la siguiente vuelta lo vuelve a intentar (y esta vez sí).
  await runJudge(h.accountId);
  assert.equal(await draftStatus(d), 'paused');
  assert.equal((await judgments(d)).at(-1).action, 'paused');
});

t('con datos viejos no se pausa nada aunque las cifras sean malas', async () => {
  const d = await launched({ ad: 'pad_viejo', campaign: 'cmp_viejo', spend: 5000, name: 'Viejo' });
  await pool.query(`UPDATE ad_connections SET synced_at = now() - interval '5 hours' WHERE id = $1`, [connectionId]);
  const before = zer.adStatusChanges.length;
  try {
    await runJudge(h.accountId);
  } finally {
    await pool.query(`UPDATE ad_connections SET synced_at = now() WHERE id = $1`, [connectionId]);
  }
  assert.equal(zer.adStatusChanges.length, before);
  const last = (await judgments(d)).at(-1);
  assert.deepEqual([last.verdict, last.rule, last.action], ['esperar', 'datos_viejos', 'none']);
  assert.equal(await draftStatus(d), 'launched');
  // Con datos frescos ya decide (y pausa, porque la pausa automática sigue encendida).
  await runJudge(h.accountId);
  assert.equal(await draftStatus(d), 'paused');
});

t('muy por debajo de la meta con 10 chats: sugiere más presupuesto sin cambiarlo', async () => {
  await settings({ auto_pause: true, target_cost_per_chat: 100 });
  const d = await launched({ ad: 'pad_bueno', campaign: 'cmp_bueno', spend: 500, name: 'Bueno', budget: 200 });
  for (let i = 0; i < 10; i++) await fromAd(`52155000001${String(i).padStart(2, '0')}`, 'pad_bueno');
  await h.idle();
  const before = zer.adStatusChanges.length;
  const r = await runJudge(h.accountId);
  assert.equal(r.suggested, 1);
  const last = (await judgments(d)).at(-1);
  assert.deepEqual([last.verdict, last.action, last.metrics.suggested_budget], ['escalar', 'suggested', 240]);
  assert.match(last.reason, /de \$200 MXN a \$240 MXN/);
  assert.equal(zer.adStatusChanges.length, before, 'no toca Meta');
  assert.equal(Number((await pool.query(`SELECT daily_budget FROM ad_whatsapp_drafts WHERE id = $1`, [d])).rows[0].daily_budget), 200, 'el presupuesto sigue igual');
  const res = (await owner('GET', '/api/ads/judge')).json().results.find((x: any) => x.draft_id === d);
  assert.deepEqual([res.verdict, res.suggested_budget, res.chats], ['escalar', 240, 10]);
});

t('otro negocio: no ve los anuncios ni los chats de este, aunque su anuncio tenga el mismo id; su revisión no toca este', async () => {
  const mine = (await pool.query(`SELECT id FROM ad_whatsapp_drafts WHERE platform_ad_id = 'pad_bueno'`)).rows[0].id;
  const theirs = await launched({ accountId: otherAccount, conn: otherConnectionId, ad: 'pad_bueno', campaign: 'cmp_otro', spend: 50, name: 'De otro' });
  const asOther = (m: string, u: string, b?: any) => h.authed(m, u, b);
  const o = (await asOther('GET', `/api/ads/judge?account_id=${otherAccount}`)).json();
  assert.deepEqual(o.results.map((x: any) => [x.draft_id, x.chats]), [[theirs, 0]], 'los chats de este negocio no cuentan para el otro');
  assert.ok(o.judgments.every((x: any) => x.draft_id !== mine));
  const minesBefore = (await judgments(mine)).length;
  await runJudge(otherAccount);
  assert.equal((await judgments(mine)).length, minesBefore);
  assert.ok((await judgments(theirs)).length >= 1);
  // Y las metas son de cada negocio.
  assert.equal(o.settings.target_cost_per_chat, null);
  const mineView = (await owner('GET', '/api/ads/judge')).json();
  assert.ok(!mineView.results.some((x: any) => x.draft_id === theirs));
});

t('revisor apagado: no revisa ni anota; la vuelta de cada hora se salta ese negocio', async () => {
  await settings({ enabled: false });
  const d = await launched({ ad: 'pad_apagado', campaign: 'cmp_apagado', spend: 5000, name: 'Apagado' });
  const r = await owner('POST', '/api/ads/judge/run');
  assert.equal(r.json().ran, false);
  await runDueJudges();
  assert.equal((await judgments(d)).length, 0);
  assert.equal(await draftStatus(d), 'launched');
  await settings({ enabled: true, auto_pause: false });
});

t('«Revisar ahora» tiene un límite por minuto', async () => {
  let last = 0;
  for (let i = 0; i < 5; i++) last = (await owner('POST', '/api/ads/judge/run')).statusCode;
  assert.equal(last, 429);
});

t('Copiloto y asistentes externos: ver_revisor_campanas solo lee las metas, los veredictos y su porqué', async () => {
  const k = await owner('POST', '/api/mcp-keys', { name: 'Hermes revisor', areas: ['contenido'], autonomy: 'reversible' });
  assert.equal(k.statusCode, 200, k.body);
  let n = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await h.app.inject({ method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${k.json().key}` } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().result;
  };
  const names: string[] = (await rpc('tools/list')).tools.map((x: any) => x.name);
  assert.ok(names.includes('ver_revisor_campanas'), names.join(','));
  const res = await rpc('tools/call', { name: 'ver_revisor_campanas', arguments: {} });
  assert.equal(res.isError, false, res.content[0].text);
  const data = JSON.parse(res.content[0].text.split('\n\n').pop());
  assert.equal(data.metas.costo_por_chat, 100);
  const bueno = data.anuncios.find((a: any) => a.nombre === 'Bueno');
  assert.deepEqual([bueno.veredicto, bueno.chats, bueno.presupuesto_sugerido], ['sugerir más presupuesto', 10, 240]);
  assert.match(bueno.por_que, /\$50 MXN por chat/);
  assert.ok(!data.anuncios.some((a: any) => a.nombre === 'De otro'), 'solo los de este negocio');
});
