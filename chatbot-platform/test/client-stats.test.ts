/**
 * Las cifras de cada cliente para la cuenta maestra (pantalla «Clientes»): cada perfil con lo suyo, igual que en sus
 * Reportes, sin las pruebas del simulador; solo la cuenta maestra las ve.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
const PASS = 'Pz-427-Qx-527-Kv';
const STAGES = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }]);
let h: Awaited<ReturnType<typeof createHarness>>;
let n = 0;

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const stats = async (range = '') => {
  const r = await h.authed('GET', `/api/accounts/stats${range ? `?range=${range}` : ''}`);
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const of = (s: any, id: string) => s.accounts.find((a: any) => a.id === id);

/** Un negocio con su agente y un canal (o el simulador). */
async function business(name: string) {
  const acc = await h.addAccount({ name });
  const bot = await one(`INSERT INTO chatbots (account_id, name) VALUES ($1, 'Agente') RETURNING id`, [acc.id]);
  const channel = async (type: string) => (await one(
    `INSERT INTO channels (account_id, chatbot_id, type, name, webhook_token) VALUES ($1, $2, $3, $3, gen_random_uuid()::text) RETURNING id`, [acc.id, bot.id, type])).id as string;
  return { id: acc.id as string, bot: bot.id as string, web: await channel('webchat'), test: await channel('playground') };
}
type Business = Awaited<ReturnType<typeof business>>;

/** Una conversación con `replies` respuestas del agente, creada en el momento que dice `at` (SQL). */
async function chat(b: Business, o: { at?: string; replies?: number; channel?: string; status?: string } = {}) {
  const at = o.at ?? 'now()';
  const contact = (await one(`INSERT INTO contacts (account_id, name, phone, external_id, channel_id) VALUES ($1, 'Cliente', $2, $2, $3) RETURNING id`, [b.id, `52155${String(1000000 + ++n)}`, o.channel ?? b.web])).id;
  const conv = (await one(
    `INSERT INTO conversations (account_id, chatbot_id, channel_id, contact_id, status, created_at, last_message_at) VALUES ($1, $2, $3, $4, $5, ${at}, ${at}) RETURNING id`,
    [b.id, b.bot, o.channel ?? b.web, contact, o.status ?? 'bot'])).id as string;
  for (let i = 0; i < (o.replies ?? 0); i++) {
    await pool.query(`INSERT INTO messages (conversation_id, direction, sender, type, content, processed, status, created_at) VALUES ($1, 'out', 'bot', 'text', 'Hola', true, 'ok', ${at})`, [conv]);
  }
  return { conv, contact: contact as string };
}

let uno: Business;
let dos: Business;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  uno = await business('Uno');
  dos = await business('Dos');
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('un cliente recién creado sale con todo en cero', async () => {
  const nuevo = await h.addAccount({ name: 'Nuevo sin nada' });
  assert.deepEqual(of(await stats(), nuevo.id), {
    id: nuevo.id, conversations: 0, conversations_prev: 0, replies: 0, appointments: 0, quotes: 0, quotes_accepted: 0,
    sales: 0, sales_amounts: [], waiting: 0, last_activity_at: null, ai_cost_usd: 0,
  });
});

t('cada cliente trae solo lo suyo y el simulador no cuenta', async () => {
  const a = await chat(uno, { replies: 2 });
  await chat(uno, { replies: 1, status: 'human' });
  await chat(uno, { at: `now() - interval '40 days'`, replies: 5 }); // periodo anterior
  await chat(uno, { channel: uno.test, replies: 4, status: 'human' }); // simulador
  await chat(dos, { replies: 1 });
  await pool.query(`INSERT INTO ai_runs (account_id, chatbot_id, kind, model, cost_usd) VALUES ($1, $2, 'decision', 'm', 0.25), ($1, $2, 'decision', 'm', 0.5)`, [uno.id, uno.bot]);
  for (const status of ['sent', 'accepted', 'draft']) {
    await pool.query(`INSERT INTO quotes (account_id, conversation_id, contact_id, folio, kind, status, iva_rate, valid_until) VALUES ($1, $2, $3, $4, 'final', $5, 0.16, now()::date + 5)`, [uno.id, a.conv, a.contact, `F-${++n}`, status]);
  }
  for (const [currency, value] of [['MXN', 1500], ['USD', 100]] as const) {
    const pipe = (await one(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, $3, $2, $3) RETURNING id`, [uno.id, STAGES, currency])).id;
    const { conv } = await chat(uno);
    await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value, stage_entered_at) VALUES ($1, $2, $3, 'ganado', $4, now())`, [uno.id, pipe, conv, value]);
    const open = await chat(uno);
    await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value, stage_entered_at) VALUES ($1, $2, $3, 'nuevo', 999, now())`, [uno.id, pipe, open.conv]);
  }

  const s = await stats();
  assert.equal(s.range, '30');
  const u = of(s, uno.id);
  assert.equal(u.conversations, 6);
  assert.equal(u.conversations_prev, 1);
  assert.equal(u.replies, 3);
  assert.equal(u.waiting, 1);
  assert.equal(u.ai_cost_usd, 0.75);
  assert.deepEqual([u.quotes, u.quotes_accepted], [2, 1], 'un borrador no es una cotización enviada');
  assert.equal(u.sales, 2, 'solo las oportunidades ganadas');
  assert.deepEqual(u.sales_amounts, [{ currency: 'MXN', amount: 1500 }, { currency: 'USD', amount: 100 }], 'por moneda, sin sumarlas');
  const d = of(s, dos.id);
  assert.deepEqual([d.conversations, d.replies, d.waiting, d.quotes, d.sales, d.ai_cost_usd], [1, 1, 0, 0, 0, 0]);
});

t('probar el agente en el simulador no cuenta como actividad del cliente', async () => {
  const b = await business('Solo pruebas');
  await chat(b, { channel: b.test, replies: 2 });
  assert.equal(of(await stats(), b.id).last_activity_at, null);
  await chat(b, { at: `now() - interval '3 days'` });
  const days = (Date.now() - Date.parse(of(await stats(), b.id).last_activity_at)) / 86400_000;
  assert.ok(days > 2.9 && days < 3.1);
});

t('las cifras cuadran con los Reportes de ese cliente, también en otra zona horaria', async () => {
  // Kiritimati (UTC+14) y Honolulu (UTC-10): casi un día de diferencia entre sus calendarios.
  for (const [b, tz] of [[uno, 'Pacific/Kiritimati'], [dos, 'Pacific/Honolulu']] as const) {
    await pool.query(`UPDATE accounts SET settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('timezone', $2::text) WHERE id = $1`, [b.id, tz]);
    for (const hours of [12, 20, 150, 160, 170]) await chat(b, { at: `now() - interval '${hours} hours'`, replies: 1 });
    await pool.query(`INSERT INTO appointments (account_id, contact_id, starts_at, ends_at, status) SELECT $1, id, now() - interval '2 days', now() - interval '47 hours', 'completed' FROM contacts WHERE account_id = $1 LIMIT 1`, [b.id]);
  }
  for (const range of ['today', '7', '30', '90']) {
    const s = await stats(range);
    for (const b of [uno, dos]) {
      const r = await h.authed('GET', `/api/analytics?range=${range}&account_id=${b.id}`);
      assert.equal(r.statusCode, 200, r.body);
      const { totals, previous } = r.json();
      const c = of(s, b.id);
      assert.deepEqual(
        [c.conversations, c.conversations_prev, c.replies, c.appointments, c.waiting, c.ai_cost_usd],
        [totals.conversations_new, previous.conversations_new, totals.messages_sent_bot, totals.appointments, totals.conversations_waiting_people_now, totals.ai_cost_usd],
        `${range} de ${b.id}`);
    }
  }
});

t('solo la cuenta maestra las ve y un periodo desconocido se rechaza', async () => {
  await h.addUser({ account_id: uno.id, email: 'duena@uno.mx', name: 'Dueña', password: PASS, role: 'admin' });
  const duena = await h.loginAs('duena@uno.mx', PASS);
  assert.equal((await duena('GET', '/api/accounts/stats')).statusCode, 403);
  assert.equal((await h.authed('GET', '/api/accounts/stats?range=siempre')).statusCode, 400);
});
