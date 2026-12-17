/**
 * Con la base: el turno del Auditor dispara solo el aviso urgente de pago o precio (un anuncio publicado cuyo precio ya
 * cambió en el inventario, y un cliente que escribe que su pago no pasó), sin repetirse, sin copiar lo que escribió el
 * cliente y sin escribirle a nadie; y los agentes que antes solo se anotaban se miden con resultados reales (piezas
 * que terminaron en un anuncio que funcionó, avisos al Vendedor que el dueño aprobó).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const { priceAlertPass } = await import('../src/team/price-alerts.js');
const { measurePass } = await import('../src/team/measure.js');
const { inventoryPrice } = await import('../src/creative/service.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let otherAccount = '';

const DAY = 86400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const alerts = async (accountId: string) => (await pool.query(
  `SELECT title, body, dedupe_key FROM team_digest_items WHERE account_id = $1 AND urgency = 'pago_o_precio' ORDER BY id`, [accountId])).rows;

/** Un concepto del inventario traído a Contenido, una pieza de anuncio con él y su anuncio a WhatsApp publicado. */
async function inventoryAd(accountId: string, priceMin: number) {
  const item = (await pool.query(`INSERT INTO price_items (account_id, code, name, price_min) VALUES ($1, 'MOTO1', 'Moto 150', $2) RETURNING *`, [accountId, priceMin])).rows[0];
  const shown = inventoryPrice({ price_mode: item.price_mode, price_min: Number(item.price_min), price_max: null } as any, 'MXN');
  const product = (await pool.query(
    `INSERT INTO creative_products (account_id, title, price, currency, source, source_ref) VALUES ($1, 'Moto 150', $2, 'MXN', 'inventario', $3) RETURNING id`,
    [accountId, shown, item.id])).rows[0].id;
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'anuncios', 'done', 'llave-precio-0001', now()) RETURNING id`,
    [accountId, product])).rows[0].id;
  const asset = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, 'image', 'out-precio', 'x/pieza.png', $4, 10) RETURNING id`,
    [accountId, job, product, 'd'.repeat(64)])).rows[0].id as string;
  const conn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'precio_meta', 'meta', 'metaads', 'Motos') RETURNING id`, [accountId])).rows[0].id;
  const draft = (await pool.query(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, asset_id, name, headline, body, daily_budget, currency, status, platform_campaign_id, platform_ad_id, launched_at, launch_price)
     VALUES ($1, $2, 'act_1', $3, 'Moto de diciembre', 'Moto', 'Escríbenos', 150, 'MXN', 'launched', 'c_precio', 'a_precio', now() - interval '3 days', $4) RETURNING id`,
    [accountId, conn, asset, shown])).rows[0].id as string;
  return { item: item.id as string, asset, draft, shown };
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  otherAccount = (await h.addAccount({ name: 'Otro negocio de precios', admin: { email: 'dueno@otroprecio.mx', name: 'Dueño B', password: 'Pr-552-Kd-918-Wq' } })).id;
  h.setScript(() => ({ messages: ['¡Hola! ¿En qué te ayudo?'] }));
});

after(async () => {
  if (ok) await h.app.close();
});

t('aviso de pago o precio: precio que cambió con el anuncio publicado y chat con problema de pago, una sola vez', async () => {
  const ad = await inventoryAd(h.accountId, 120000);
  assert.deepEqual(await priceAlertPass(h.accountId, ago(1)), [], 'mismo precio: nada que avisar');

  // El inventario cambia de precio y el anuncio sigue publicado.
  await pool.query(`UPDATE price_items SET price_min = 150000 WHERE id = $1`, [ad.item]);
  const notes = await priceAlertPass(h.accountId, ago(1));
  assert.equal(notes.length, 1);
  let got = await alerts(h.accountId);
  assert.equal(got.length, 1);
  assert.equal(got[0].title, 'El precio de «Moto 150» cambió y el anuncio «Moto de diciembre» sigue publicado');
  assert.ok(got[0].body.includes(ad.shown), 'dice el precio de cuando se publicó');
  assert.deepEqual(await priceAlertPass(h.accountId, ago(1)), [], 'el mismo cambio no se avisa dos veces');
  assert.equal((await alerts(h.accountId)).length, 1);

  // Un cliente escribe que le rechazaron la tarjeta; otro solo pregunta el precio.
  await h.webhook('Hola, ¿cuánto cuesta?', { phone: '5215500009001' });
  await h.webhook('Me rechazaron la tarjeta, ¿qué hago?', { phone: '5215500009002' });
  await h.idle();
  const sentChats = h.sent.length;
  await priceAlertPass(h.accountId, ago(1));
  got = await alerts(h.accountId);
  assert.equal(got.length, 2, 'solo el chat con problema de pago');
  assert.equal(got[1].title, 'Un cliente dice que tuvo un problema con su pago');
  assert.ok(!got[1].body.includes('rechazaron'), 'no copia lo que escribió el cliente');
  await priceAlertPass(h.accountId, ago(1));
  assert.equal((await alerts(h.accountId)).length, 2, 'el mismo chat no se avisa otra vez');

  // A ningún cliente se le escribe y nada sale de esta cuenta.
  assert.equal(h.sent.length, sentChats);
  assert.equal((await alerts(otherAccount)).length, 0);
});

t('medir a todos: la pieza que terminó en un anuncio que siguió es acierto; el aviso que el dueño aprobó también', async () => {
  const { asset, draft } = (await pool.query(
    `SELECT a.id AS asset, d.id AS draft FROM ad_whatsapp_drafts d JOIN creative_assets a ON a.id = d.asset_id WHERE d.account_id = $1`, [h.accountId])).rows[0];
  await pool.query(`INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, status, created_at, finished_at) VALUES ($1, 'pieza_lista', 'contenido', 'campana', 'Pieza de la moto', $2, 'done', $3, $3)`,
    [h.accountId, JSON.stringify({ pieza_ids: [asset] }), ago(5)]);
  await pool.query(`INSERT INTO ad_judgments (account_id, draft_id, verdict, rule, reason, metrics, decided_at) VALUES ($1, $2, 'seguir', 'regla', 'Prueba', '{}', $3)`, [h.accountId, draft, ago(1)]);
  await pool.query(`INSERT INTO seller_notices (account_id, from_role, kind, text, status, activated_at, proposed_at) VALUES ($1, 'calidad_chats', 'regla', 'Pregunta la cilindrada antes de mandar fotos.', 'activo', $3, $2)`,
    [h.accountId, ago(2), ago(1)]);

  await measurePass(h.accountId);
  const rows = (await pool.query(`SELECT role, kind, outcome, rule, measured_by FROM team_decisions WHERE account_id = $1 ORDER BY role`, [h.accountId])).rows;
  const pieza = rows.find((r) => r.kind === 'pieza_lista');
  assert.deepEqual(pieza && [pieza.role, pieza.outcome, pieza.rule, pieza.measured_by], ['contenido', 'acierto', 'anuncio_funciono', 'auditor']);
  const aviso = rows.find((r) => r.kind === 'aviso_vendedor');
  assert.deepEqual(aviso && [aviso.role, aviso.outcome, aviso.rule, aviso.measured_by], ['calidad_chats', 'acierto', 'aviso_aprobado', 'dueno']);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_decisions WHERE account_id = $1`, [otherAccount])).rows[0].n, 0);
});
