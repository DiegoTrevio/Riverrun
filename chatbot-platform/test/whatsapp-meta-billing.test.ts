/**
 * Los mensajes de WhatsApp Business (API oficial, por Zernio) los cobra Meta directo a la tarjeta que el negocio puso en
 * su cuenta de WhatsApp Business. Antes de conectar, el negocio ve el aviso con los precios y lo acepta (queda registrado
 * quién y cuándo), tanto en el panel como con el enlace de conexión; y si Meta rechaza mensajes por falta de pago, los
 * administradores reciben un aviso (uno al día por número) con el enlace para poner la tarjeta.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createHarness, dbAvailable, ext, pool, store, zer } from './harness.js';
// Después del arnés (que define las variables de entorno con await de nivel superior).
const { platformWebhookSecret } = await import('../src/channels/zernio.js');
const { META_WHATSAPP_TERMS_VERSION } = await import('../src/billing/whatsapp-meta.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let ownerId = '';
let wa: any;

const lastConnect = () => [...ext.requests].reverse().find((r) => r.path.startsWith('/api/v1/connect/'))!;
const tokenOf = (redirect: string) => redirect.split('/').pop()!;
const back = (token: string, query: string) => h.app.inject({ method: 'GET', url: `/zernio/return/${token}?${query}` });
const deliver = (body: Record<string, unknown>) => {
  const raw = JSON.stringify(body);
  const sig = crypto.createHmac('sha256', platformWebhookSecret()).update(raw).digest('hex');
  return h.app.inject({ method: 'POST', url: '/zernio/events', headers: { 'content-type': 'application/json', 'x-zernio-signature': sig }, payload: raw });
};
const acceptances = async (accountId: string) =>
  (await pool.query(`SELECT user_id, via, version FROM whatsapp_billing_acceptances WHERE account_id = $1 ORDER BY accepted_at`, [accountId])).rows;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  h.setScript(() => ({ messages: ['Hola, ¿en qué te ayudo?'] }));
  ownerId = (await h.addUser({ account_id: h.accountId, email: 'cobro@palmas.mx', name: 'Dueña', password: 'Pz-161-Qx-361-Kv', role: 'admin' })).id;
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('cobro@palmas.mx', 'Pz-161-Qx-361-Kv');
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('el panel recibe los precios de Meta para mostrar el aviso antes de conectar WhatsApp', async () => {
  const r = (await owner('GET', '/api/social-accounts')).json();
  const b = r.whatsapp_billing;
  assert.equal(b.version, META_WHATSAPP_TERMS_VERSION);
  assert.equal(b.currency, 'USD');
  assert.deepEqual(b.markets.map((m: any) => m.country), ['MX', 'US']);
  for (const m of b.markets) assert.ok(m.marketing > 0 && m.utility > 0);
  assert.equal(b.free_service_per_month, 1000);
  assert.match(b.payment_url, /^https:\/\/business\.facebook\.com\//);
  assert.match(b.rates_url, /^https:\/\/developers\.facebook\.com\//);
  assert.equal(b.accepted_at, null, 'todavía nadie lo aceptó');
});

t('sin aceptar el cobro de Meta no se conecta WhatsApp; al aceptarlo queda registrado quién y cuándo', async () => {
  const before = ext.requests.filter((r) => r.path.startsWith('/api/v1/connect/')).length;
  let r = await owner('POST', '/api/social-accounts/connect', { platform: 'whatsapp', chatbot_id: h.botId, onboarding: 'business_app' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Meta cobra los mensajes de WhatsApp/);
  r = await owner('POST', '/api/social-accounts/connect', { platform: 'whatsapp', chatbot_id: h.botId, onboarding: 'business_app', accept_meta_billing: false });
  assert.equal(r.statusCode, 400);
  assert.equal(ext.requests.filter((x) => x.path.startsWith('/api/v1/connect/')).length, before, 'no se abrió la conexión en Zernio');
  assert.deepEqual(await acceptances(h.accountId), []);

  r = await owner('POST', '/api/social-accounts/connect', { platform: 'whatsapp', chatbot_id: h.botId, onboarding: 'business_app', accept_meta_billing: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(await acceptances(h.accountId), [{ user_id: ownerId, via: 'panel', version: META_WHATSAPP_TERMS_VERSION }]);
  const accepted = (await owner('GET', '/api/social-accounts')).json().whatsapp_billing.accepted_at;
  assert.ok(accepted && Date.parse(accepted) > Date.now() - 60_000);

  // Termina de conectar el número.
  const q = lastConnect().query;
  const profileId = q.get('profileId')!;
  zer.accounts.set('acc_cobro', { _id: 'acc_cobro', platform: 'whatsapp', profileId, username: '+52 81 1111 2222', displayName: 'Hotel Cobro', isActive: true });
  const ret = await back(tokenOf(q.get('redirect_url')!), `connected=whatsapp&profileId=${profileId}&accountId=acc_cobro`);
  assert.match(String(ret.headers.location), /conexion=ok$/);
  wa = (await owner('GET', '/api/social-accounts')).json().accounts.find((a: any) => a.platform === 'whatsapp');
  assert.ok(wa);
  assert.equal(wa.meta_payment_issue, false);
});

t('reconectar un número o conectar otra red no pide aceptar de nuevo', async () => {
  let r = await owner('POST', '/api/social-accounts/connect', { platform: 'whatsapp', reconnect: wa.id });
  assert.equal(r.statusCode, 200, r.body);
  r = await owner('POST', '/api/social-accounts/connect', { platform: 'linkedin' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await acceptances(h.accountId)).length, 1);
});

t('el enlace de conexión de WhatsApp muestra el aviso y solo lleva a Meta después de aceptarlo', async () => {
  const other = (await h.authed('POST', '/api/accounts', { name: 'Florería Lila' })).json().id;
  const link = (await h.authed('POST', `/api/system/zernio/tenants/${other}/connect-link`, { platform: 'whatsapp' })).json();
  const path = new URL(link.url).pathname;

  let r = await h.app.inject({ method: 'GET', url: path });
  assert.equal(r.statusCode, 200, 'no redirige: primero el aviso');
  assert.match(r.body, /Meta/);
  assert.match(r.body, /tarjeta/);
  assert.match(r.body, /0\.0397/, 'precio de marketing en México');
  assert.match(r.body, /<form method="post"/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual(await acceptances(other), []);

  // En inglés para quien tiene el navegador en inglés.
  r = await h.app.inject({ method: 'GET', url: path, headers: { 'accept-language': 'en-US,en;q=0.9' } });
  assert.match(r.body, /Meta charges/);
  assert.match(r.body, /<html lang="en"/);

  // Enviar el formulario sin marcar la casilla no avanza.
  r = await h.app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(await acceptances(other), []);

  // Tras aceptar no se redirige (form-action 'self' del navegador lo bloquearía): una página lleva sola a autorizar.
  const accept = () => h.app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Navegador de prueba' }, payload: 'accept=1' });
  r = await accept();
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<meta http-equiv="refresh" content="0;url=https:\/\/zernio\.example\/auth\//);
  assert.match(r.body, /<a href="https:\/\/zernio\.example\/auth\//);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.deepEqual(await acceptances(other), [{ user_id: null, via: 'link', version: META_WHATSAPP_TERMS_VERSION }]);
  const origin = (await pool.query(`SELECT ip, user_agent FROM whatsapp_billing_acceptances WHERE account_id = $1`, [other])).rows[0];
  assert.ok(origin.ip, 'guarda la IP como constancia');
  assert.equal(origin.user_agent, 'Navegador de prueba');
  // Volver a enviar el formulario no repite la constancia.
  assert.equal((await accept()).statusCode, 200);
  assert.equal((await acceptances(other)).length, 1);

  // Otra red con enlace sigue yendo directo a autorizar.
  const tw = (await h.authed('POST', `/api/system/zernio/tenants/${other}/connect-link`, { platform: 'twitter' })).json();
  assert.equal((await h.app.inject({ method: 'GET', url: new URL(tw.url).pathname })).statusCode, 302);
});

t('si Meta rechaza mensajes por falta de pago, los administradores reciben un aviso al día con el enlace para pagar', async () => {
  const ch = (await store.getChannel(wa.channel_id))!;
  const inbound = { id: `evt_${crypto.randomUUID()}`, event: 'message.received', timestamp: new Date().toISOString(),
    message: { id: 'zm_cobro_in', conversationId: 'conv_cobro', platformMessageId: 'wamid_cobro', direction: 'incoming', text: 'Hola', sender: { name: 'Ana', phoneNumber: '+5218100000009' }, sentAt: new Date().toISOString() },
    conversation: { id: 'conv_cobro' }, account: { id: 'acc_cobro', profileId: ch.config.profile_id, platform: 'whatsapp' } };
  assert.equal((await deliver(inbound)).statusCode, 200);
  await h.idle();
  const out = (await pool.query(
    `SELECT m.external_message_id FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts k ON k.id = c.contact_id
      WHERE k.external_id = 'conv_cobro' AND m.direction = 'out' ORDER BY m.id DESC LIMIT 1`)).rows[0];
  assert.ok(out?.external_message_id);
  const failed = (code: unknown, message: string) => deliver({ id: `evt_${crypto.randomUUID()}`, event: 'message.failed', timestamp: new Date().toISOString(),
    message: { id: out.external_message_id, conversationId: 'conv_cobro' }, account: { id: 'acc_cobro', profileId: ch.config.profile_id, platform: 'whatsapp' },
    error: { code, message } });
  const notes = async () => (await pool.query(`SELECT title, body, link FROM notifications WHERE account_id = $1 AND title LIKE '%pago%'`, [h.accountId])).rows;

  // Otro motivo de falla no es un problema de pago.
  await failed('TEMPLATE_REQUIRED', 'Outside the 24h window');
  await h.idle();
  assert.deepEqual(await notes(), []);

  await failed(131042, 'Business eligibility payment issue');
  await h.idle();
  let n = await notes();
  assert.equal(n.length, 1);
  assert.match(n[0].body, /tarjeta/);
  assert.match(n[0].body, /Meta/);
  assert.equal(n[0].link, '#/conexiones');
  const listed = (await owner('GET', '/api/social-accounts')).json().accounts.find((a: any) => a.id === wa.id);
  assert.equal(listed.meta_payment_issue, true);

  // Una segunda falla el mismo día no repite el aviso.
  await failed('131042', 'Business eligibility payment issue');
  await h.idle();
  n = await notes();
  assert.equal(n.length, 1);
});
