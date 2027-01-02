/**
 * Panorama: inventario, Contenido, anuncios, publicaciones, chats y ventas trabajan juntos. Al vender o cambiar una unidad,
 * Contenido toma el precio nuevo y se avisa si sigue anunciada; no se lanza ni se reanuda un anuncio de algo vendido; y
 * una sola vista (panel y Copiloto) dice qué no cuadra, qué espera a una persona y cómo va cada producto.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, waitFor, zer } from './harness.js';
const { config } = await import('../src/config.js');
const { adUnitBlocker } = await import('../src/panorama/units.js');
const { withInventorySync } = await import('../src/panorama/inventory-sync.js');
const { OPERATION_TOOLS } = await import('../src/copilot/tools/operacion.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
const PASS = 'Pz-151-Qx-351-Kv';
const STAGES = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }]);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let ownerId: string;
let agentId: string;
let other: string;
let bot: any;
let n = 0;

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const panorama = async () => {
  const r = await owner('GET', '/api/panorama');
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const issues = async (kind: string) => (await panorama()).issues.filter((i: any) => i.kind === kind);

/** Una unidad del inventario creada por la API, como en el panel. */
async function unit(name: string, over: Record<string, unknown> = {}) {
  const r = await owner('POST', '/api/price-items', { code: `U${++n}`, name, price_mode: 'exact', price_min: 100_000_00, location: 'Centro', ...over });
  assert.ok(r.statusCode < 300, r.body);
  return r.json();
}

/** Su producto en Contenido con una pieza lista (sin unidad: un producto escrito a mano). */
async function pieceOf(item: { id: string; name: string } | null, accountId = h.accountId) {
  const product = (await one(
    `INSERT INTO creative_products (account_id, title, price, currency, source, source_ref, motor_synced) VALUES ($1, $2, '$100,000.00 MXN', 'MXN', $3, $4, true) RETURNING id`,
    [accountId, item?.name ?? 'Suelto', item ? 'inventario' : 'manual', item?.id ?? ''])).id;
  const job = (await one(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key) VALUES ($1, $2, 'anuncios', 'done', $3) RETURNING id`,
    [accountId, product, `pano-job-${++n}`])).id;
  const asset = (await one(
    `INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, 'image', $4, 'x/creativo/p.png', $5, 10) RETURNING id`,
    [accountId, job, product, `out-${n}`, 'a'.repeat(64)])).id;
  return { product, asset } as { product: string; asset: string };
}

async function ad(asset: string, status = 'launched', accountId = h.accountId) {
  const zid = `ads-pano-${++n}`;
  zer.accounts.set(zid, { _id: zid, platform: 'metaads', profileId: 'p', isActive: true });
  const conn = (await one(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, $2, 'meta', 'metaads', 'Meta') RETURNING id`, [accountId, zid])).id;
  return one(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, asset_id, name, body, daily_budget, status, version, checked_version, platform_campaign_id, platform_ad_id, launched_at)
     VALUES ($1, $2, 'act_1', $3, $4, 'Escríbenos', 100, $5, 1, 1, $6, $7, now()) RETURNING id, platform_ad_id, name`,
    [accountId, conn, asset, `Anuncio ${n}`, status, `camp${n}`, `pad${n}`]);
}

const post = (asset: string, status = 'programada', accountId = h.accountId) => one(
  `INSERT INTO social_publications (account_id, status, text, media, scheduled_for, created_by) VALUES ($1, $2, 'Conoce esta casa', $3, now() + interval '1 day', $4) RETURNING id`,
  [accountId, status, JSON.stringify([{ url: 'https://x.example/a.png', type: 'image', token: 't', asset_id: asset }]), accountId === h.accountId ? ownerId : null]);

/** Un chat; opcionalmente traído por un anuncio, con una cotización o con una venta ganada. */
async function chat(accountId: string, o: { ad?: string; quote?: string[]; quoteStatus?: string; won?: number } = {}) {
  n++;
  const channel = await one(`SELECT id FROM channels WHERE account_id = $1 LIMIT 1`, [accountId])
    ?? await one(`INSERT INTO channels (account_id, type, name, webhook_token, config) VALUES ($1, 'webchat', 'Web', $2, '{}') RETURNING id`, [accountId, `tok-pano-${n}`]);
  const contact = (await one(`INSERT INTO contacts (account_id, channel_id, external_id, phone, name) VALUES ($1, $3, $2, $2, 'Cliente Pano') RETURNING id`, [accountId, `52155${String(10_000_000 + n)}`, channel.id])).id;
  const conv = (await one(`INSERT INTO conversations (account_id, channel_id, contact_id, status) VALUES ($1, $2, $3, 'bot') RETURNING id`, [accountId, channel.id, contact])).id;
  if (o.ad) await pool.query(`INSERT INTO ad_referrals (account_id, conversation_id, platform_ad_id, first_at) VALUES ($1, $2, $3, now() - interval '2 hours')`, [accountId, conv, o.ad]);
  if (o.quote) {
    const q = (await one(
      `INSERT INTO quotes (account_id, conversation_id, contact_id, folio, kind, status, iva_rate, valid_until, created_at) VALUES ($1, $2, $3, $4, 'final', $5, 0.16, now()::date + 5, now() - interval '1 hour') RETURNING id`,
      [accountId, conv, contact, `F-${n}`, o.quoteStatus ?? 'sent'])).id;
    for (const [i, id] of o.quote.entries()) {
      await pool.query(`INSERT INTO quote_lines (quote_id, position, price_item_id, name, qty, price_mode, iva_mode) VALUES ($1, $2, $3, 'x', 1, 'exact', 'plus')`, [q, i + 1, id]);
    }
  }
  if (o.won !== undefined) {
    const pipe = await one(`SELECT id FROM pipelines WHERE account_id = $1 AND name = 'Ventas pano'`, [accountId])
      ?? await one(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas pano', $2, 'MXN') RETURNING id`, [accountId, STAGES]);
    await pool.query(
      `INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value, created_at, stage_entered_at) VALUES ($1, $2, $3, 'ganado', $4, now() - interval '1 hour', now())`,
      [accountId, pipe.id, conv, o.won]);
  }
  return conv as string;
}

const alerts = async () => (await pool.query(`SELECT user_id, title, body FROM notifications WHERE account_id = $1 AND link = '#/panorama' ORDER BY created_at`, [h.accountId])).rows;
const ownerAlerts = async () => (await alerts()).filter((a) => a.user_id === ownerId);

before(async () => {
  if (!ok) return;
  h = await createHarness();
  bot = await h.createBot();
  ownerId = (await h.addUser({ account_id: h.accountId, email: 'duena@panorama.mx', name: 'Dueña', password: PASS, role: 'admin' })).id;
  agentId = (await h.addUser({ account_id: h.accountId, email: 'agente@panorama.mx', name: 'Agente', password: PASS, role: 'agent' })).id;
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@panorama.mx', PASS);
  agent = await h.loginAs('agente@panorama.mx', PASS);
  other = (await h.addAccount({ name: 'Otro negocio panorama' })).id;
});
beforeEach(async () => {
  if (!ok) return;
  for (const table of ['ad_whatsapp_drafts', 'social_publications', 'creative_products', 'quotes', 'pipelines', 'price_items', 'ad_referrals', 'copilot_threads', 'team_tasks']) {
    await pool.query(`DELETE FROM ${table}`);
  }
  await pool.query(`DELETE FROM notifications WHERE link = '#/panorama'`);
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('vender una unidad anunciada y programada: avisa una vez a los administradores y sale en Panorama; otro negocio no aparece', async () => {
  const casa = await unit('Casa Olivos');
  const { asset } = await pieceOf(casa);
  const live = await ad(asset);
  const pub = await post(asset);
  // El mismo caso en otro negocio, que nunca debe verse.
  const foreign = await one(`INSERT INTO price_items (account_id, code, name, price_mode, price_min, status) VALUES ($1, 'X1', 'AJENA', 'exact', 100, 'sold') RETURNING id, name`, [other]);
  const fp = await pieceOf(foreign, other);
  await ad(fp.asset, 'launched', other);
  await post(fp.asset, 'programada', other);

  assert.deepEqual(await issues('ad_unavailable'), []);
  const r = await owner('PUT', `/api/price-items/${casa.id}`, { status: 'sold' });
  assert.equal(r.statusCode, 200, r.body);
  await waitFor(async () => (await ownerAlerts()).length > 0);
  const mine = await ownerAlerts();
  assert.equal(mine.length, 1);
  assert.ok(!(await alerts()).some((a) => a.user_id === agentId), 'quien solo atiende no puede abrir Panorama');
  assert.match(mine[0].body, /«Casa Olivos».*siguen gastando: 1.*programadas: 1/);
  // Guardar otra cosa de la misma unidad no repite el aviso.
  await owner('PUT', `/api/price-items/${casa.id}`, { description: 'Vendida en diciembre' });
  assert.equal((await ownerAlerts()).length, 1);

  const p = await panorama();
  const adIssue = p.issues.find((i: any) => i.kind === 'ad_unavailable');
  assert.deepEqual([adIssue.id, adIssue.unit, adIssue.why], [live.id, 'Casa Olivos', 'sold']);
  const postIssue = p.issues.find((i: any) => i.kind === 'post_unavailable');
  assert.deepEqual([postIssue.id, postIssue.why, postIssue.link], [pub.id, 'sold', `#/publicaciones/${pub.id}`]);
  assert.ok(!JSON.stringify(p).includes('AJENA'));
  assert.equal(p.products[0].status, 'sold');
  assert.equal(p.stages.inventory.sold, 1);
});

t('borrar una unidad anunciada también avisa; una unidad sin anuncios no molesta', async () => {
  const quiet = await unit('Casa Sola');
  await owner('PUT', `/api/price-items/${quiet.id}`, { status: 'reserved' });
  assert.equal((await alerts()).length, 0);
  const casa = await unit('Casa Pinos');
  await ad((await pieceOf(casa)).asset);
  assert.equal((await owner('DELETE', `/api/price-items/${casa.id}`)).statusCode, 200);
  await waitFor(async () => (await ownerAlerts()).length === 1);
  assert.equal((await issues('ad_unavailable'))[0].why, 'gone');
});

t('cambiar el precio o el nombre pone al día Contenido y conserva el precio con que se publicó el anuncio', async () => {
  const casa = await unit('Casa Nogal');
  const { product, asset } = await pieceOf(casa);
  const live = await ad(asset);
  const manual = await pieceOf(null);
  assert.equal((await owner('PUT', `/api/price-items/${casa.id}`, { price_min: 90_000_00, name: 'Casa Nogal II' })).statusCode, 200);
  const p = await one(`SELECT title, price, motor_synced FROM creative_products WHERE id = $1`, [product]);
  assert.equal(p.title, 'Casa Nogal II');
  assert.match(p.price, /90,000/);
  assert.equal(p.motor_synced, false, 'el motor recibe el precio nuevo antes del siguiente trabajo');
  assert.equal((await one(`SELECT title FROM creative_products WHERE id = $1`, [manual.product])).title, 'Suelto');
  assert.match((await one(`SELECT launch_price FROM ad_whatsapp_drafts WHERE id = $1`, [live.id])).launch_price, /100,000/);
  const [i] = await issues('ad_price');
  assert.match(i.before, /100,000/);
  assert.match(i.now, /90,000/);
});

t('si poner al día falla, el cambio del inventario queda guardado; si falla el cambio, el error llega a quien lo pidió', async () => {
  const casa = await unit('Casa Roble');
  await ad((await pieceOf(casa)).asset);
  const out = await withInventorySync(h.accountId, async () => { throw new Error('correo caído'); }, async () => {
    await pool.query(`UPDATE price_items SET status = 'sold' WHERE id = $1`, [casa.id]);
    return 'guardado';
  });
  assert.equal(out, 'guardado');
  assert.equal((await one(`SELECT status FROM price_items WHERE id = $1`, [casa.id])).status, 'sold');
  assert.ok(await one(`SELECT 1 FROM event_logs WHERE account_id = $1 AND message LIKE '%correo caído%'`, [h.accountId]));
  await assert.rejects(withInventorySync(h.accountId, async () => undefined, async () => { throw new Error('no se pudo guardar'); }), /no se pudo guardar/);
});

t('no se lanza ni se reanuda un anuncio de algo que ya no se ofrece; pausar sí se puede', async () => {
  const casa = await unit('Casa Cedro');
  const { asset } = await pieceOf(casa);
  assert.equal(await adUnitBlocker(h.accountId, asset), null);
  assert.equal(await adUnitBlocker(h.accountId, (await pieceOf(null)).asset), null, 'una pieza sin inventario no se detiene');
  const paused = await ad(asset, 'paused');
  const ready = await ad(asset, 'checked');
  const live = await ad(asset);
  await owner('PUT', `/api/price-items/${casa.id}`, { status: 'reserved' });
  await pool.query(`UPDATE user_sessions SET mfa_at = now()`);
  const created = zer.adsCreated.length;
  const prev = config.ads.launchEnabled;
  (config.ads as { launchEnabled: boolean }).launchEnabled = true;
  try {
    const l = await owner('POST', `/api/ads/whatsapp/${ready.id}/launch`, { confirm_budget: 100 });
    assert.equal(l.statusCode, 409, l.body);
    assert.match(l.json().error, /Casa Cedro.*está apartada/);
    const r = await owner('POST', `/api/ads/whatsapp/${paused.id}/resume`, {});
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, /Casa Cedro.*está apartada/);
  } finally { (config.ads as { launchEnabled: boolean }).launchEnabled = prev; }
  assert.equal(zer.adsCreated.length, created, 'no se creó nada en la red');
  const s = await owner('POST', `/api/ads/whatsapp/${live.id}/pause`, {});
  assert.doesNotMatch(s.body, /está apartada/);
});

t('una venta ganada con la unidad todavía disponible se avisa; con dos unidades en la cotización no se adivina', async () => {
  const casa = await unit('Casa Lirio');
  const b = await unit('Casa Rosa');
  const servicio = await unit('Avalúo', { location: '' });
  // Vencida después de ganar la venta: sigue contando.
  await chat(h.accountId, { quote: [casa.id, servicio.id], quoteStatus: 'expired', won: 100_000 });
  await chat(h.accountId, { quote: [casa.id, b.id], won: 5 });
  await chat(h.accountId, { quote: [servicio.id], won: 5 });
  await chat(h.accountId, { quote: [b.id], quoteStatus: 'rejected', won: 5 });
  assert.deepEqual((await issues('sale_not_marked')).map((i: any) => i.unit), ['Casa Lirio']);
  await owner('PUT', `/api/price-items/${casa.id}`, { status: 'sold' });
  assert.deepEqual(await issues('sale_not_marked'), []);
});

t('anuncios publicados sin un agente con WhatsApp que conteste', async () => {
  const live = await ad((await pieceOf(null)).asset);
  assert.equal((await issues('ads_no_answer'))[0].count, 1);
  const ch = (await one(
    `INSERT INTO channels (account_id, chatbot_id, type, name, webhook_token, config, active, connection_state) VALUES ($1, $2, 'whatsapp', 'WA', 'tok-pano-wa', '{}', true, 'open') RETURNING id`,
    [h.accountId, bot.id])).id;
  assert.deepEqual(await issues('ads_no_answer'), []);
  await pool.query(`UPDATE channels SET active = false WHERE id = $1`, [ch]);
  assert.equal((await issues('ads_no_answer')).length, 1);
  // Uno que lleva a una página web no abre un chat; uno a Messenger pide un agente en Messenger.
  await pool.query(`UPDATE ad_whatsapp_drafts SET destination = 'web', link_url = 'https://hotel.mx', cta = 'LEARN_MORE' WHERE id = $1`, [live.id]);
  assert.deepEqual(await issues('ads_no_answer'), []);
  await pool.query(`UPDATE channels SET active = true WHERE id = $1`, [ch]);
  await pool.query(`UPDATE ad_whatsapp_drafts SET destination = 'messenger' WHERE id = $1`, [live.id]);
  assert.equal((await issues('ads_no_answer')).length, 1);
  await pool.query(`INSERT INTO channels (account_id, chatbot_id, type, name, webhook_token, config, active) VALUES ($1, $2, 'zernio', 'FB', 'tok-pano-fb', '{"platform":"facebook","account_id":"fb_1"}', true)`, [h.accountId, bot.id]);
  assert.deepEqual(await issues('ads_no_answer'), []);
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'paused' WHERE id = $1`, [live.id]);
  assert.deepEqual(await issues('ads_no_answer'), []);
});

t('el recorrido de un producto: piezas, anuncio, publicación, chats, cotizaciones y la venta contada una vez', async () => {
  const casa = await unit('Casa Jade');
  const { asset } = await pieceOf(casa);
  const live = await ad(asset);
  await post(asset);
  await chat(h.accountId, { ad: live.platform_ad_id, quote: [casa.id], won: 1500.5 });
  await chat(h.accountId, { ad: live.platform_ad_id });
  const p = await panorama();
  const row = p.products.find((x: any) => x.name === 'Casa Jade');
  assert.deepEqual([row.pieces, row.ads, row.posts, row.chats, row.quotes, row.sales], [1, 1, 1, 2, 1, 1]);
  assert.deepEqual(p.stages.sales, { count: 1, from_ads: 1, amounts: [{ currency: 'MXN', amount: 1500.5 }] });
  assert.equal(p.stages.chats.from_ads, 2);
});

t('lo que espera a una persona: cada quien ve sus propuestas del Copiloto, no las de otra persona', async () => {
  const propose = async (user: string, title: string) => {
    const th = (await one(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, $3) RETURNING id`, [h.accountId, user, title])).id;
    const turn = (await one(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status, finished_at) VALUES ($1, $2, $3, 'done', now()) RETURNING id`, [th, h.accountId, user])).id;
    await pool.query(
      `INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, risk, status, title, expires_at) VALUES ($1, $2, $3, $4, 'x', 'confirm', 'proposed', 'Algo', now() + interval '1 hour')`,
      [th, turn, h.accountId, user]);
    return th;
  };
  const mine = await propose(ownerId, 'Mi plan');
  await propose(agentId, 'PRIVADO');
  await ad((await pieceOf(null)).asset, 'checked');
  await post(crypto.randomUUID(), 'borrador');
  // Una prueba del simulador no es un cliente esperando.
  const sim = (await one(`INSERT INTO channels (account_id, type, name, webhook_token, config) VALUES ($1, 'playground', 'Simulador', 'tok-pano-sim', '{}') RETURNING id`, [h.accountId])).id;
  const visitor = (await one(`INSERT INTO contacts (account_id, channel_id, external_id, name) VALUES ($1, $2, 'sim', 'Prueba') RETURNING id`, [h.accountId, sim])).id;
  await pool.query(`INSERT INTO conversations (account_id, channel_id, contact_id, status) VALUES ($1, $2, $3, 'human')`, [h.accountId, sim, visitor]);
  const { pending, stages } = await panorama();
  assert.ok(!pending.some((x: any) => x.kind === 'personas'));
  const chats = await one(`SELECT count(*)::int AS n FROM conversations c JOIN channels ch ON ch.id = c.channel_id WHERE c.account_id = $1 AND ch.type <> 'playground'`, [h.accountId]);
  assert.equal(stages.chats.total, chats.n);
  const own = pending.filter((x: any) => x.kind === 'copiloto');
  assert.deepEqual(own.map((x: any) => [x.thread_id, x.count, x.name]), [[mine, 1, 'Mi plan']]);
  assert.ok(!JSON.stringify(pending).includes('PRIVADO'));
  assert.equal(pending.find((x: any) => x.kind === 'anuncios').count, 1);
  assert.equal(pending.find((x: any) => x.kind === 'publicaciones').count, 1);

  // La herramienta (Copiloto, Equipo e IA conectada) no lleva el título de la conversación privada.
  const tool = OPERATION_TOOLS.find((x) => x.name === 'ver_panorama')!;
  const out: any = await tool.execute({}, { timezone: 'America/Mexico_City', call: { get: async (url: string) => (await owner('GET', url)).json() } } as any);
  assert.ok(out.data.espera_a_una_persona.some((x: any) => x.que === 'copiloto' && x.cuantos === 1));
  assert.ok(!JSON.stringify(out).includes('Mi plan'));
});

t('solo administradores; pedir otro negocio devuelve el propio', async () => {
  assert.equal((await agent('GET', '/api/panorama')).statusCode, 403);
  await pool.query(`INSERT INTO price_items (account_id, code, name, price_mode, price_min) VALUES ($1, 'Z9', 'AJENA2', 'exact', 100)`, [other]);
  const r = await owner('GET', `/api/panorama?account_id=${other}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().stages.inventory.available, 0);
});

t('Actividad: ventas, cambios del inventario y tareas del Equipo, sin las de otro negocio y sin repetir al pasar de página', async () => {
  const casa = await unit('Casa Ámbar');
  await owner('PUT', `/api/price-items/${casa.id}`, { status: 'sold' });
  await chat(h.accountId, { won: 900 });
  await chat(other, { won: 777 });
  await pool.query(
    `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, status, finished_at)
     VALUES ($1, 'plan', 'jefe', 'auditor', 'Revisar precios', 'done', now()), ($2, 'plan', 'jefe', 'auditor', 'AJENA3', 'done', now())`, [h.accountId, other]);
  const get = async (q: string) => {
    const r = await owner('GET', `/api/activity?${q}`);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  assert.deepEqual((await get('type=ventas')).items.map((i: any) => [i.kind, i.data.amount, i.data.currency, i.name]), [['ganada', 900, 'MXN', 'Cliente Pano']]);
  assert.deepEqual((await get('type=inventario')).items.map((i: any) => [i.kind, i.name]), [['sold', 'Casa Ámbar']]);
  const tasks = (await get('type=equipo')).items;
  assert.deepEqual(tasks.map((i: any) => [i.kind, i.name, i.data.from]), [['done', 'Revisar precios', 'Jefe']]);
  assert.ok(tasks[0].data.agent, 'el agente que la hizo sale por su nombre');
  const seen: string[] = [];
  let q = 'limit=1';
  for (let i = 0; i < 40; i++) {
    const d = await get(q);
    seen.push(...d.items.map((x: any) => x.key));
    if (!d.next_before) break;
    q = `limit=1&before=${encodeURIComponent(d.next_before)}&key=${d.next_key}`;
  }
  assert.equal(new Set(seen).size, seen.length, 'nada repetido');
  for (const p of ['v:', 'u:', 't:']) assert.ok(seen.some((k) => k.startsWith(p)), p);
});
