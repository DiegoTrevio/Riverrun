/**
 * Enlace para que un cliente conecte su WhatsApp sin entrar al panel: el administrador elige qué agente contesta, el
 * cliente dice si sigue usando la app WhatsApp Business en su celular y, si algo falla, se le explica qué hacer.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, ext, pool, store, zer } from './harness.js';

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let client = '';
let botId = '';

const lastConnect = () => [...ext.requests].reverse().find((r) => r.path.startsWith('/api/v1/connect/whatsapp'))!;
const makeLink = async (body: Record<string, unknown> = {}) => h.authed('POST', `/api/system/zernio/tenants/${client}/connect-link`, { platform: 'whatsapp', ...body });
const pathOf = (r: { json: () => any }) => new URL(r.json().url).pathname;
const submit = (path: string, payload: string) => h.app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload });
const comeBack = (query: string) => {
  const token = lastConnect().query.get('redirect_url')!.split('/').pop();
  return h.app.inject({ method: 'GET', url: `/zernio/return/${token}?${query}` });
};

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  client = (await h.authed('POST', '/api/accounts', { name: 'Talento Norte' })).json().id;
  const bot = await h.authed('POST', '/api/chatbots', { account_id: client, name: 'Reclutador' });
  assert.equal(bot.statusCode, 200, bot.body);
  botId = bot.json().id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('el enlace solo acepta un agente del mismo negocio', async () => {
  const r = await makeLink({ chatbot_id: h.botId });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /otro negocio/);
});

t('la página pregunta si sigue usando la app del celular y avisa qué tener a la mano', async () => {
  const path = pathOf(await makeLink());
  let r = await h.app.inject({ method: 'GET', url: path });
  assert.match(r.body, /name="onboarding" value="business_app" checked/);
  assert.match(r.body, /name="onboarding" value="api"/);
  assert.match(r.body, /agente de IA de Meta/);
  r = await h.app.inject({ method: 'GET', url: path, headers: { 'accept-language': 'en-US,en;q=0.9' } });
  assert.match(r.body, /WhatsApp Business app on your phone/);
  // Sin marcar la casilla no avanza, pero conserva lo que eligió.
  r = await submit(path, 'onboarding=api');
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /name="onboarding" value="api" checked/);
});

t('lo que elige el cliente llega a Zernio; un valor inventado no', async () => {
  const path = pathOf(await makeLink());
  assert.equal((await submit(path, 'accept=1&onboarding=api')).statusCode, 200);
  assert.equal(lastConnect().query.get('onboarding'), 'api');
  assert.equal((await submit(path, 'accept=1&onboarding=business_app')).statusCode, 200);
  assert.equal(lastConnect().query.get('onboarding'), 'business_app', 'puede cambiar de opinión al volver a abrirlo');
  assert.equal((await submit(path, 'accept=1&onboarding=otra')).statusCode, 200);
  assert.equal(lastConnect().query.get('onboarding'), 'business_app', 'un valor inventado no cambia nada');
});

t('si Meta o Zernio rechazan el número, el cliente ve qué hacer y el enlace sigue sirviendo', async () => {
  const path = pathOf(await makeLink());
  await submit(path, 'accept=1&onboarding=business_app');
  const cases: [string, RegExp][] = [
    ['whatsapp_coexistence_not_registered', /abierta la app WhatsApp Business/],
    ['whatsapp_error', /agente de IA de Meta/],
    ['whatsapp_number_already_connected', /ya está conectada en otro lugar/],
    ['connection_cancelled', /volver a abrir el enlace/],
    ['session_expired', /volver a abrir el enlace/],
    ['payment_required', /No se pudo completar/],
  ];
  for (const [error, text] of cases) {
    const r = await comeBack(`error=${error}&platform=whatsapp&error_message=${encodeURIComponent('<b>Meta</b> 3441060')}`);
    assert.equal(r.statusCode, 200);
    assert.match(r.body, text, error);
    assert.doesNotMatch(r.body, /<b>Meta/, 'el texto de la dirección no se muestra');
  }
  const log = (await pool.query(`SELECT message FROM event_logs WHERE account_id = $1 AND message LIKE '%whatsapp_error%' ORDER BY id DESC LIMIT 1`, [client])).rows[0];
  assert.match(log.message, /3441060/, 'el motivo de Meta queda en los registros');
  assert.equal((await h.app.inject({ method: 'GET', url: path })).statusCode, 200);
});

t('al conectar, contesta el agente que eligió el administrador', async () => {
  const link = await makeLink({ chatbot_id: botId });
  assert.equal(link.statusCode, 200, link.body);
  await submit(pathOf(link), 'accept=1&onboarding=business_app');
  const profileId = lastConnect().query.get('profileId')!;
  zer.accounts.set('acc_link', { _id: 'acc_link', platform: 'whatsapp', profileId, username: '+52 81 1234', displayName: 'Talento Norte', isActive: true });
  assert.match((await comeBack(`connected=whatsapp&profileId=${profileId}&accountId=acc_link`)).body, /¡Listo!/);
  const row = (await pool.query(`SELECT channel_id FROM social_accounts WHERE account_id = $1 AND zernio_account_id = 'acc_link'`, [client])).rows[0];
  assert.equal((await store.getChannel(row.channel_id))!.chatbot_id, botId);
});

t('en el panel, el motivo también llega a «Redes sociales»', async () => {
  const start = await h.authed('POST', `/api/social-accounts/connect?account_id=${client}`, { platform: 'whatsapp', onboarding: 'business_app', accept_meta_billing: true });
  assert.equal(start.statusCode, 200, start.body);
  const r = await comeBack('error=whatsapp_coexistence_not_registered&platform=whatsapp');
  assert.match(String(r.headers.location), /conexion=wa_app$/);
});

t('elegir «Nadie» al volver a conectar se respeta: el agente de antes ya no contesta', async () => {
  const again = async (link: Awaited<ReturnType<typeof makeLink>>, zid: string) => {
    assert.equal(link.statusCode, 200, link.body);
    await submit(pathOf(link), 'accept=1&onboarding=business_app');
    const profileId = lastConnect().query.get('profileId')!;
    zer.accounts.set(zid, { _id: zid, platform: 'whatsapp', profileId, username: '+52 81 1234', displayName: 'Talento Norte', isActive: true });
    assert.match((await comeBack(`connected=whatsapp&profileId=${profileId}&accountId=${zid}`)).body, /¡Listo!/);
    const row = (await pool.query(`SELECT id, channel_id, chatbot_id FROM social_accounts WHERE account_id = $1 AND zernio_account_id = $2`, [client, zid])).rows[0];
    return { ...row, channelBot: (await store.getChannel(row.channel_id))!.chatbot_id };
  };
  const drop = async (id: string) => assert.equal((await h.authed('POST', `/api/social-accounts/${id}/disconnect`, { account_id: client })).statusCode, 200);
  const first = (await pool.query(`SELECT id, channel_id FROM social_accounts WHERE account_id = $1 AND zernio_account_id = 'acc_link'`, [client])).rows[0];
  await drop(first.id);
  const none = await again(await makeLink({ chatbot_id: null }), 'acc_link2');
  assert.equal(none.channel_id, first.channel_id, 'reutiliza la conexión con su historial');
  assert.deepEqual([none.channelBot, none.chatbot_id], [null, null]);
  // Sin decir nada del agente (API de antes), se conserva el que tenía la conexión.
  await store.updateChannel(none.channel_id, { chatbot_id: botId });
  await drop(none.id);
  assert.equal((await again(await makeLink(), 'acc_link3')).channelBot, botId);
});
