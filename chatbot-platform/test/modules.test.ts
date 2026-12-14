/**
 * Dos módulos por cliente: Atención (el chatbot) y Vendedor (el vendedor automatizado). Interruptores por cuenta, quién
 * contesta cada conversación y los mensajes entre módulos. Ver docs/modulos.md.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, sleep, waitFor } from './harness.js';
const mod = await import('../src/modules/core.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;

const setModules = (o: { support_enabled?: boolean; sales_enabled?: boolean }) =>
  pool.query('UPDATE accounts SET support_enabled = COALESCE($2, support_enabled), sales_enabled = COALESCE($3, sales_enabled) WHERE id = $1',
    [h.accountId, o.support_enabled ?? null, o.sales_enabled ?? null]);
const outCount = async (phone: string) => (await pool.query(
  `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts ct ON ct.id = c.contact_id
    WHERE ct.phone = $1 AND m.direction = 'out'`, [phone])).rows[0].n;
const say = async (text: string, phone: string) => {
  const r = await h.webhook(text, { phone });
  assert.equal(r.statusCode, 200, r.body);
  await sleep(350);
  await waitFor(async () => (await pool.query(`SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts ct ON ct.id = c.contact_id WHERE ct.phone = $1 AND m.direction = 'in' AND NOT m.processed`, [phone])).rows[0].n === 0, 8000);
  await h.idle();
};
const otherAccount = async (): Promise<string> => (await pool.query(`INSERT INTO accounts (name) VALUES ('Otra agencia') RETURNING id`)).rows[0].id;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot({});
  h.setScript(() => ({ messages: ['Hola, ¿en qué te ayudo?'] }));
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

test('quién contesta: el dueño si su módulo está encendido; si no, el otro; sin módulos, nadie', () => {
  const both = { support: true, sales: true };
  assert.equal(mod.whoAnswers('support', both), 'support');
  assert.equal(mod.whoAnswers('sales', both), 'sales');
  assert.equal(mod.whoAnswers('sales', { support: true, sales: false }), 'support', 'al apagar el Vendedor, Atención retoma');
  assert.equal(mod.whoAnswers('support', { support: false, sales: true }), 'sales');
  assert.equal(mod.whoAnswers('support', { support: false, sales: false }), null);
});

t('las cuentas quedan con Atención encendida y Vendedor apagado; las rutas de un módulo apagado responden 403', async () => {
  assert.deepEqual(await mod.accountModules(h.accountId), { support: true, sales: false });
  await assert.rejects(mod.assertModule(h.accountId, 'sales'), (e: any) => e.statusCode === 403 && /módulo Vendedor/.test(e.message));
  await mod.assertModule(h.accountId, 'support');
});

t('el superadministrador enciende y apaga cada módulo; queda en el registro', async () => {
  const on = await h.authed('PUT', `/api/accounts/${h.accountId}`, { sales_enabled: true });
  assert.equal(on.statusCode, 200, on.body);
  assert.equal(on.json().sales_enabled, true);
  assert.equal(on.json().support_enabled, true, 'lo que no se manda se conserva');
  const log = (await pool.query(`SELECT message FROM event_logs WHERE account_id = $1 AND message LIKE 'Cuenta actualizada%' ORDER BY id DESC LIMIT 1`, [h.accountId])).rows[0].message;
  assert.match(log, /Vendedor encendido/);
  assert.equal((await h.authed('PUT', `/api/accounts/${h.accountId}`, { sales_enabled: 'si' })).statusCode, 400);
  await setModules({ sales_enabled: false });
});

t('Atención apagada no contesta; la conversación del Vendedor tampoco; al apagar el Vendedor, Atención retoma', async () => {
  const phone = '5215500000001';
  await say('Hola', phone);
  assert.equal(await outCount(phone), 1, 'con Atención encendida contesta');

  await setModules({ support_enabled: false });
  await say('¿Siguen ahí?', phone);
  assert.equal(await outCount(phone), 1, 'Atención apagada: no contesta');

  await setModules({ support_enabled: true, sales_enabled: true });
  const conv = await h.conversationFor(phone);
  const msg = await mod.handOffConversation({ accountId: h.accountId, conversationId: conv.id, from: 'support', kind: 'lead_ready', payload: { interes: 'casa en Cumbres' } });
  assert.equal(msg?.to_module, 'sales');
  await say('Quiero ver la casa', phone);
  assert.equal(await outCount(phone), 1, 'la conversación es del Vendedor: Atención no contesta encima');

  await setModules({ sales_enabled: false });
  await say('¿Hola?', phone);
  assert.equal(await outCount(phone), 2, 'Vendedor apagado: Atención retoma la conversación');
});

t('pasar una conversación: cambia el dueño y deja el mensaje; solo dentro de la cuenta y si el otro módulo está contratado', async () => {
  await setModules({ support_enabled: true, sales_enabled: false });
  const phone = '5215500000002';
  await say('Hola', phone);
  const conv = await h.conversationFor(phone);
  const input = { accountId: h.accountId, conversationId: conv.id, from: 'support' as const, kind: 'lead_ready' as const };
  assert.equal(await mod.handOffConversation(input), null, 'Vendedor no contratado: no se pasa');
  assert.equal((await pool.query('SELECT owner_module FROM conversations WHERE id = $1', [conv.id])).rows[0].owner_module, 'support');

  await setModules({ sales_enabled: true });
  const other = await otherAccount();
  await pool.query('UPDATE accounts SET sales_enabled = true WHERE id = $1', [other]);
  assert.equal(await mod.handOffConversation({ ...input, accountId: other }), null, 'otra cuenta no puede tomarla');
  assert.ok(await mod.handOffConversation(input));
  assert.equal(await mod.handOffConversation(input), null, 'ya es del Vendedor: no se duplica el mensaje');
  assert.equal((await pool.query('SELECT owner_module FROM conversations WHERE id = $1', [conv.id])).rows[0].owner_module, 'sales');
  await assert.rejects(mod.handOffConversation({ ...input, from: 'sales', kind: 'not_sales', payload: { texto: 'ñ'.repeat(5000) } }), /demasiado grande/,
    'el tope cuenta bytes, no letras');
  const back = await mod.handOffConversation({ ...input, from: 'sales', kind: 'not_sales' });
  assert.equal(back?.to_module, 'support', 'una duda que no es de venta regresa a Atención');
});

t('avisos: se guardan solo si el otro módulo está contratado; cada uno lee los suyos, en orden y sin repetirse', async () => {
  await pool.query('UPDATE module_messages SET handled_at = now() WHERE handled_at IS NULL');
  await setModules({ support_enabled: true, sales_enabled: false });
  assert.equal(await mod.sendModuleMessage({ accountId: h.accountId, from: 'support', kind: 'appointment' }), null);
  await setModules({ sales_enabled: true });
  for (const n of [1, 2, 3]) await mod.sendModuleMessage({ accountId: h.accountId, from: 'sales', kind: 'unit_status', payload: { n } });
  await mod.sendModuleMessage({ accountId: h.accountId, from: 'support', kind: 'appointment', payload: { n: 4 } });
  const other = await otherAccount();
  const foreign = (await pool.query(`SELECT c.id FROM conversations c WHERE c.account_id = $1 LIMIT 1`, [h.accountId])).rows[0].id;
  await pool.query('UPDATE accounts SET support_enabled = true, sales_enabled = true WHERE id = $1', [other]);
  assert.equal(await mod.sendModuleMessage({ accountId: other, from: 'sales', kind: 'unit_status', conversationId: foreign }), null,
    'no se puede ligar una conversación de otra cuenta');

  const [a, b] = await Promise.all([mod.claimModuleMessages('support', 2), mod.claimModuleMessages('support', 2)]);
  const got = [...a, ...b].map((m) => m.payload.n).sort();
  assert.deepEqual(got, [1, 2, 3], 'dos lectores a la vez no reciben el mismo aviso');
  const forSales = await mod.claimModuleMessages('sales');
  assert.deepEqual(forSales.map((m) => m.payload.n), [4]);
  assert.deepEqual(await mod.claimModuleMessages('support'), [], 'tomados: no se entregan otra vez mientras se atienden');

  for (const m of [...a, ...b]) assert.equal(await mod.finishModuleMessage(m.id), true);
  // El Vendedor tomó el suyo y «se cayó» sin terminarlo: pasado el plazo vuelve a entregarse.
  await pool.query(`UPDATE module_messages SET claimed_at = now() - interval '6 minutes' WHERE id = $1`, [forSales[0].id]);
  assert.deepEqual((await mod.claimModuleMessages('sales')).map((m) => m.payload.n), [4], 'se vuelve a entregar');
  assert.equal(await mod.finishModuleMessage(forSales[0].id), true);
  assert.equal(await mod.finishModuleMessage(forSales[0].id), false, 'terminar dos veces no hace nada');
  assert.deepEqual(await mod.claimModuleMessages('sales'), []);
  await assert.rejects(mod.sendModuleMessage({ accountId: h.accountId, from: 'support', kind: 'regalo' as never }), /desconocido/);
});
