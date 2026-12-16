/**
 * Ventas a Meta: cuando un chat que llegó por un anuncio termina en venta (tarjeta en «ganado»), Riverrun le avisa a Meta
 * por Zernio con un evento Purchase. Apagado por defecto, solo ventas desde que se enciende, solo chats de WhatsApp con la
 * API oficial, una vez por tarjeta, reintentos con espera, nada del cliente y sin mezclar negocios.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, zer } from './harness.js';

const ms = await import('../src/ads/meta-sales.js');
const { ZernioError } = await import('../src/channels/zernio.js');
const { ZernioBusyError } = await import('../src/channels/zernio-budget.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let otherAccount: string;
const pipelines = new Map<string, string>();
const channels = new Map<string, string>();
let n = 0;

const STAGES = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }, { id: 'perdido', name: 'Perdido', kind: 'lost' }]);

async function pipelineOf(accountId: string) {
  if (!pipelines.has(accountId)) {
    pipelines.set(accountId, (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas', $2, 'MXN') RETURNING id`, [accountId, STAGES])).rows[0].id);
  }
  return pipelines.get(accountId)!;
}

/** El WhatsApp con la API oficial (Zernio) del negocio, o uno por código QR (`official: false`). */
async function channelOf(accountId: string, official = true) {
  const k = `${accountId}:${official}`;
  if (!channels.has(k)) {
    const id = official
      ? (await pool.query(`INSERT INTO channels (account_id, type, name, webhook_token, config) VALUES ($1, 'zernio', 'WhatsApp oficial', $2, $3) RETURNING id`,
        [accountId, `tok-ms-${++n}`, JSON.stringify({ platform: 'whatsapp', account_id: `wa_${accountId.slice(0, 8)}` })])).rows[0].id
      : (await pool.query(`INSERT INTO channels (account_id, type, name, webhook_token, config) VALUES ($1, 'whatsapp', 'WhatsApp QR', $2, '{}') RETURNING id`,
        [accountId, `tok-ms-${++n}`])).rows[0].id;
    channels.set(k, id);
  }
  return channels.get(k)!;
}

/**
 * Un chat (opcionalmente llegado por un anuncio) con una tarjeta del embudo. `wonAgo`: hace cuántos minutos entró a su
 * columna; `refDays`: hace cuántos días llegó el último mensaje del anuncio.
 */
async function sale(o: { accountId?: string; official?: boolean; ad?: string | null; value?: number; stage?: string; wonAgo?: number; refDays?: number } = {}) {
  const accountId = o.accountId ?? h.accountId;
  const ch = await channelOf(accountId, o.official ?? true);
  const ext = `zconv_${++n}`;
  const contact = (await pool.query(`INSERT INTO contacts (account_id, channel_id, external_id, phone, name) VALUES ($1, $2, $3, $4, 'Cliente') RETURNING id`,
    [accountId, ch, ext, `52155${String(n).padStart(8, '0')}`])).rows[0].id;
  const conv = (await pool.query(`INSERT INTO conversations (account_id, channel_id, contact_id) VALUES ($1, $2, $3) RETURNING id`, [accountId, ch, contact])).rows[0].id;
  const ad = o.ad === undefined ? 'pad_ventas' : o.ad;
  if (ad) {
    const refDays = o.refDays ?? 1;
    await pool.query(
      `INSERT INTO ad_referrals (account_id, conversation_id, contact_id, platform_ad_id, headline, click_id, first_at, last_at)
       VALUES ($1, $2, $3, $4, 'Promo', 'Clk_x', now() - make_interval(days => $5 + 1), now() - make_interval(days => $5))`,
      [accountId, conv, contact, ad, refDays]);
  }
  const card = String((await pool.query(
    `INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value, stage_entered_at)
     VALUES ($1, $2, $3, $4, $5, now() - make_interval(mins => $6)) RETURNING id`,
    [accountId, await pipelineOf(accountId), conv, o.stage ?? 'ganado', o.value ?? 1200, o.wonAgo ?? 0])).rows[0].id);
  return { card, conv, ext };
}

const row = async (card: string) => (await pool.query(`SELECT * FROM ad_conversions WHERE card_id = $1`, [card])).rows[0];
const enable = (accountId = h.accountId, testCode = '') => ms.saveMetaSalesSettings(accountId, null, { enabled: true, test_code: testCode });
const disable = (accountId = h.accountId) => ms.saveMetaSalesSettings(accountId, null, { enabled: false, test_code: '' });

/** Un Zernio falso que anota lo que se le mandó y responde lo que le toque. */
function fakeSender(replies: unknown[] = []) {
  const calls: Array<{ accountId: string; body: any; key: string }> = [];
  const send = async (accountId: string, body: any, key: string) => {
    calls.push({ accountId, body, key });
    const v = replies.length ? replies.shift() : undefined;
    if (v instanceof Error) throw v;
    return v ?? { success: true, eventsReceived: 1, eventsFailed: 0, traceId: `tr_${calls.length}` };
  };
  return { send, calls };
}
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@ventasmeta.mx', name: 'Dueña', password: 'Pz-152-Qx-352-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@ventasmeta.mx', name: 'Agente', password: 'Pz-152-Qx-352-Kv', role: 'agent' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@ventasmeta.mx', 'Pz-152-Qx-352-Kv');
  agent = await h.loginAs('agente@ventasmeta.mx', 'Pz-152-Qx-352-Kv');
  otherAccount = (await h.authed('POST', '/api/accounts', { name: 'Otro negocio de ventas a Meta' })).json().id;
});

after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('apagado por defecto: solo administradores lo ven y lo cambian', async () => {
  for (const [m, u] of [['GET', '/api/ads/meta-sales'], ['PUT', '/api/ads/meta-sales'], ['POST', '/api/ads/meta-sales/run'], ['POST', '/api/ads/meta-sales/prepare']] as const) {
    assert.equal((await agent(m, u, m === 'PUT' ? { enabled: true } : undefined)).statusCode, 403, `${m} ${u}`);
  }
  const r = await owner('GET', '/api/ads/meta-sales');
  assert.equal(r.statusCode, 200, r.body);
  const o = r.json();
  assert.equal(o.settings.enabled, false);
  assert.deepEqual(o.counts, { pendiente: 0, enviada: 0, fallida: 0, omitida: 0 });
  assert.deepEqual(o.recent, []);
});

t('apagado no anota ni manda nada, aunque haya ventas de anuncios', async () => {
  const s = await sale();
  const f = fakeSender();
  assert.deepEqual(await ms.runMetaSales(h.accountId, f.send), { ran: false, queued: 0, sent: 0 });
  assert.equal(await row(s.card), undefined);
  assert.equal(f.calls.length, 0);
});

t('el interruptor se valida y anota quién lo encendió', async () => {
  for (const bad of [{ enabled: 'sí' }, { test_code: 'TEST 123' }, { test_code: 'x'.repeat(41) }, { test_code: 'a;b' }]) {
    assert.equal((await owner('PUT', '/api/ads/meta-sales', bad)).statusCode, 400, JSON.stringify(bad));
  }
  const r = await owner('PUT', '/api/ads/meta-sales', { enabled: true, test_code: 'TEST12345' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().settings.enabled, true);
  assert.equal(r.json().settings.test_code, 'TEST12345');
  const db = (await pool.query(`SELECT s.enabled_at, u.email FROM ad_conversion_settings s JOIN users u ON u.id = s.updated_by WHERE s.account_id = $1`, [h.accountId])).rows[0];
  assert.equal(db.email, 'duena@ventasmeta.mx');
  assert.ok(db.enabled_at, 'guarda desde cuándo cuenta');
  const off = await owner('PUT', '/api/ads/meta-sales', { enabled: false, test_code: '' });
  assert.equal(off.json().settings.enabled, false);
  assert.equal(off.json().settings.enabled_at, null);
});

t('encendido: solo ventas nuevas de chats que llegaron por un anuncio, una vez cada una y sin datos del cliente', async () => {
  await disable();
  const before = await sale({ wonAgo: 30 });
  await enable();
  const yes = await sale({ value: 1499.5 });
  const noAd = await sale({ ad: null });
  const open = await sale({ stage: 'nuevo' });
  const oldAd = await sale({ refDays: 9 });
  const f = fakeSender();
  const r = await ms.runMetaSales(h.accountId, f.send);
  assert.deepEqual(r, { ran: true, queued: 1, sent: 1 });
  for (const c of [before, noAd, open, oldAd]) assert.equal(await row(c.card), undefined, 'no cuenta');

  assert.equal(f.calls.length, 1);
  const { body, key } = f.calls[0];
  assert.deepEqual(Object.keys(body).sort(), ['accountId', 'conversationId', 'currency', 'eventId', 'eventName', 'eventTime', 'value']);
  assert.equal(body.accountId, `wa_${h.accountId.slice(0, 8)}`);
  assert.equal(body.conversationId, yes.ext);
  assert.equal(body.eventName, 'Purchase');
  assert.equal(body.eventId, `riverrun-venta-${yes.card}`);
  assert.equal(body.value, 1499.5);
  assert.equal(body.currency, 'MXN');
  assert.ok(Math.abs(body.eventTime - Date.now() / 1000) < 120);
  assert.equal(key, `riverrun-venta-${yes.card}-i1`);
  assert.doesNotMatch(JSON.stringify(body), /Cliente|52155/, 'ni nombre ni teléfono');

  const sent = await row(yes.card);
  assert.equal(sent.status, 'enviada');
  assert.equal(sent.platform_ad_id, 'pad_ventas');
  assert.equal(sent.trace_id, 'tr_1');
  assert.equal(sent.test, false);

  const again = fakeSender();
  assert.deepEqual(await ms.runMetaSales(h.accountId, again.send), { ran: true, queued: 0, sent: 0 });
  assert.equal(again.calls.length, 0, 'no la manda dos veces');
});

t('si Meta no acepta el evento, espera y reintenta con otra llave; al último intento queda fallida', async () => {
  await disable();
  await enable();
  const s = await sale();
  const rejected = { success: true, eventsReceived: 0, eventsFailed: 1, traceId: 'tr_mal', failures: [{ message: 'Invalid parameter' }] };
  const f = fakeSender([rejected]);
  assert.equal((await ms.runMetaSales(h.accountId, f.send)).sent, 0);
  let r = await row(s.card);
  assert.equal(r.status, 'pendiente');
  assert.equal(r.attempts, 1);
  assert.match(r.last_error, /Invalid parameter/);
  assert.ok(new Date(r.next_try_at).getTime() > Date.now() + 10 * 60_000, 'espera antes de reintentar');

  const soon = fakeSender();
  await ms.runMetaSales(h.accountId, soon.send);
  assert.equal(soon.calls.length, 0, 'no reintenta antes de tiempo');

  const retry = fakeSender();
  assert.equal((await ms.runMetaSales(h.accountId, retry.send, later(16))).sent, 1);
  assert.equal(retry.calls[0].key, `riverrun-venta-${s.card}-i2`);
  assert.equal(retry.calls[0].body.eventId, `riverrun-venta-${s.card}`, 'el id del evento no cambia');
  assert.equal((await row(s.card)).status, 'enviada');

  const s2 = await sale();
  const dataset = () => new ZernioError('Zernio POST /whatsapp/conversions → 422: No dataset configured for this account', 422, {});
  const failing = fakeSender(Array.from({ length: ms.MAX_ATTEMPTS }, dataset));
  for (let i = 0; i < ms.MAX_ATTEMPTS; i++) await ms.runMetaSales(h.accountId, failing.send, later(13 * 60 * i + 1));
  r = await row(s2.card);
  assert.equal(failing.calls.length, ms.MAX_ATTEMPTS);
  assert.equal(r.status, 'fallida');
  assert.equal(r.attempts, ms.MAX_ATTEMPTS);
  assert.match(r.last_error, /Preparar Meta/);
});

t('lo que no se arregla repitiendo queda omitido con su motivo', async () => {
  await disable();
  await enable();
  const noClick = await sale();
  const qr = await sale({ official: false });
  const f = fakeSender([new ZernioError('Zernio POST /whatsapp/conversions → 422: No ctwa_clid captured for this conversation', 422, {})]);
  await ms.runMetaSales(h.accountId, f.send);
  assert.equal(f.calls.length, 1, 'el chat por código QR ni se intenta');
  const a = await row(noClick.card);
  assert.equal(a.status, 'omitida');
  assert.match(a.last_error, /clic del anuncio/);
  const b = await row(qr.card);
  assert.equal(b.status, 'omitida');
  assert.match(b.last_error, /API oficial/);

  const old = await sale();
  const g = fakeSender();
  await ms.runMetaSales(h.accountId, g.send, later(8 * 24 * 60));
  assert.equal(g.calls.length, 0);
  const c = await row(old.card);
  assert.equal(c.status, 'omitida');
  assert.match(c.last_error, /7 días/);

  const busy = await sale();
  await ms.runMetaSales(h.accountId, fakeSender([new ZernioBusyError()]).send);
  assert.equal((await row(busy.card)).status, 'pendiente', 'Zernio ocupado se reintenta');
});

t('el código de prueba de Meta viaja con el evento y la venta queda marcada como de prueba', async () => {
  await disable();
  await enable(h.accountId, 'TEST98765');
  const s = await sale();
  const f = fakeSender();
  await ms.runMetaSales(h.accountId, f.send);
  assert.equal(f.calls.find((c) => c.body.eventId === `riverrun-venta-${s.card}`)?.body.testCode, 'TEST98765');
  assert.equal((await row(s.card)).test, true);
});

t('cada negocio solo anota y ve sus ventas', async () => {
  await disable();
  await enable();
  const mine = await sale();
  const theirs = await sale({ accountId: otherAccount });
  const f = fakeSender();
  await ms.runMetaSales(h.accountId, f.send);
  assert.ok(await row(mine.card));
  assert.equal(await row(theirs.card), undefined, 'apagado en el otro negocio');
  assert.ok(f.calls.every((c) => c.accountId === h.accountId));

  await enable(otherAccount);
  const theirs2 = await sale({ accountId: otherAccount });
  const g = fakeSender();
  await ms.runMetaSales(otherAccount, g.send);
  assert.deepEqual(g.calls.map((c) => c.body.conversationId), [theirs2.ext]);
  const theirIds = new Set((await ms.metaSalesOverview(otherAccount)).recent.map((x: any) => x.id));
  assert.equal(theirIds.size, 1);
  assert.ok((await ms.metaSalesOverview(h.accountId)).recent.every((x: any) => !theirIds.has(x.id)));
  await disable(otherAccount);
});

t('desde la app: «Preparar Meta» y «Mandar ahora» van a Zernio con la cuenta de WhatsApp del negocio', async () => {
  await disable();
  assert.equal((await owner('PUT', '/api/ads/meta-sales', { enabled: true, test_code: '' })).statusCode, 200);
  const s = await sale();
  zer.datasets.length = 0;
  zer.conversions.length = 0;
  const p = await owner('POST', '/api/ads/meta-sales/prepare');
  assert.equal(p.statusCode, 200, p.body);
  assert.deepEqual(zer.datasets, [`wa_${h.accountId.slice(0, 8)}`]);
  assert.equal(p.json().results[0].ok, true);

  const r = await owner('POST', '/api/ads/meta-sales/run');
  assert.equal(r.statusCode, 200, r.body);
  const mine = zer.conversions.find((c) => c.body.eventId === `riverrun-venta-${s.card}`);
  assert.ok(mine, 'llegó a Zernio');
  assert.equal(mine!.key, `riverrun-venta-${s.card}-i1`);
  assert.equal((await row(s.card)).status, 'enviada');
  const o = (await owner('GET', '/api/ads/meta-sales')).json();
  assert.ok(o.counts.enviada >= 1);
  assert.ok(o.recent.some((x: any) => x.ad_name === 'Promo'));
  assert.deepEqual(o.whatsapps, ['WhatsApp oficial']);
});

t('sin WhatsApp oficial, «Preparar Meta» explica qué falta', async () => {
  const empty = (await h.authed('POST', '/api/accounts', { name: 'Negocio sin WhatsApp oficial' })).json().id;
  await assert.rejects(ms.prepareMeta(empty, async () => ({})), (e: any) => e instanceof ms.MetaSalesError && /API oficial/.test(e.message));
});

t('el id del clic del anuncio se guarda con el chat', async () => {
  const r = await h.app.inject({
    method: 'POST', url: `/webhook/${h.token}`,
    payload: {
      event: 'messages.upsert', instance: 'palmas',
      data: {
        key: { remoteJid: '5215599990001@s.whatsapp.net', fromMe: false, id: `CLK-${Date.now()}` }, pushName: 'Cliente',
        message: { extendedTextMessage: { text: 'Hola, vi su anuncio', contextInfo: { externalAdReply: { sourceType: 'ad', sourceId: 'pad_clic', sourceUrl: 'https://fb.me/x', title: 'Promo', ctwaClid: 'Clk_ABC123' } } } },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    },
  });
  assert.equal(r.statusCode, 200, r.body);
  await h.idle();
  const db = (await pool.query(`SELECT click_id FROM ad_referrals WHERE account_id = $1 AND platform_ad_id = 'pad_clic'`, [h.accountId])).rows[0];
  assert.equal(db?.click_id, 'Clk_ABC123');
});
