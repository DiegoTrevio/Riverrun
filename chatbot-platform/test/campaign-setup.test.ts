/**
 * Pantalla «Campañas»: el servidor dice qué está listo con lo que ya guarda la cuenta, solo al administrador de su
 * negocio, y una campaña de redes se crea sin escribirle nombre.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, zer } from './harness.js';
const { CampaignInputSchema, nameFromGoal } = await import('../src/social/campaigns.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let outsider: Awaited<ReturnType<typeof h.loginAs>>;
const PASS = 'Pz-139-Qx-339-Kv';
const setup = async (who = owner) => {
  const r = await who('GET', '/api/campaign-setup');
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  const other = (await h.authed('POST', '/api/accounts', { name: 'Otro negocio' })).json().id;
  await h.addUser({ account_id: h.accountId, email: 'duena@prepara.mx', name: 'Dueña', password: PASS, role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@prepara.mx', name: 'Agente', password: PASS, role: 'agent' });
  await h.addUser({ account_id: other, email: 'otra@prepara.mx', name: 'Otra', password: PASS, role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@prepara.mx', PASS);
  agent = await h.loginAs('agente@prepara.mx', PASS);
  outsider = await h.loginAs('otra@prepara.mx', PASS);
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

test('el nombre sale de la primera frase del objetivo, corto y sin partir palabras', () => {
  assert.equal(nameFromGoal('Llenar la suite en enero. Sobre todo entre semana.'), 'Llenar la suite en enero');
  assert.equal(nameFromGoal('Vender suites a $1.500 la noche'), 'Vender suites a $1.500 la noche');
  const long = nameFromGoal('Que más familias de Monterrey y Saltillo reserven la suite con vista al mar para sus vacaciones');
  assert.ok([...long].length <= 60 && long.endsWith('…'));
  assert.equal(CampaignInputSchema.shape.name.parse(undefined), '');
});

t('cuenta vacía: nada listo; solo entra el administrador', async () => {
  const s = await setup(outsider);
  assert.deepEqual(s.agent, { id: null, active: false, knowledge: 0 });
  assert.deepEqual([s.networks.ready, s.meta_ads.ready, s.whatsapp_answers, s.ads.length], [0, 0, false, 0]);
  assert.equal((await agent('GET', '/api/campaign-setup')).statusCode, 403);
});

t('lo conectado cuenta y lo de otro negocio no', async () => {
  await h.authed('POST', `/api/chatbots/${h.botId}/knowledge`, { category: 'precios', title: 'Suite', content: 'Suite: $2,900 MXN por noche.' });
  await pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, platform, username, status) VALUES
    ($1, 'set_li', 'linkedin', 'palmas', 'active'), ($1, 'set_ig', 'instagram', 'palmas', 'needs_reconnect'), ($1, 'set_wa', 'whatsapp', 'palmas', 'needs_reconnect')`, [h.accountId]);
  const conn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'set_meta', 'meta', 'metaads', 'Palmas') RETURNING id`, [h.accountId])).rows[0].id;
  let s = await setup();
  assert.equal(s.agent.id, h.botId);
  assert.ok(s.agent.active && s.agent.knowledge >= 1);
  assert.deepEqual(s.networks, { ready: 1, broken: 1 }, 'WhatsApp no publica: no cuenta como red caída');
  assert.deepEqual(s.meta_ads, { ready: 0, connected: 1, broken: 0 }, 'conectado, pero sus cuentas aún no llegan');

  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_1', 'Palmas MX', 'MXN')`, [conn, h.accountId]);
  await pool.query(`INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, body, daily_budget, currency) VALUES ($1, $2, 'act_1', 'Promo', 'Escríbenos', 100, 'MXN')`, [h.accountId, conn]);
  s = await setup();
  assert.equal(s.meta_ads.ready, 1);
  assert.deepEqual(s.ads.map((a: any) => [a.name, a.status, a.daily_budget]), [['Promo', 'draft', 100]]);
  const other = await setup(outsider);
  assert.deepEqual([other.agent.id, other.networks.ready, other.meta_ads.connected, other.ads.length], [null, 0, 0, 0]);
});

t('una campaña sin nombre se crea y toma el del objetivo', async () => {
  zer.accounts.set('set_li', { _id: 'set_li', platform: 'linkedin', profileId: 'p', username: 'palmas', isActive: true });
  h.setScript((req: any) => JSON.stringify({ posts: [...String(req.messages.at(-1).content).matchAll(/^(\d+)\. /gm)].map((m) => ({
    number: Number(m[1]), text: `Idea ${m[1]}: despierta frente al mar.`, short_text: 'Frente al mar.', title: 'La suite', visual: 'La suite' })) }));
  const net = (await pool.query(`SELECT id FROM social_accounts WHERE zernio_account_id = 'set_li'`)).rows[0].id;
  const day = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
  const r = await owner('POST', '/api/social-campaigns', { goal: 'Llenar la suite en enero. Sobre todo entre semana.', starts_on: day(3), ends_on: day(9), time: '10:00', posts: 3, accounts: [net] });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().name, 'Llenar la suite en enero');
});
