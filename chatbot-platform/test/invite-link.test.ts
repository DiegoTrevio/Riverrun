/**
 * Dar de alta a un cliente con su propia cuenta aunque el correo no salga (servidor sin dominio o sin SMTP): la cuenta
 * maestra recibe el enlace para mandárselo ella. Un administrador de negocio nunca lo recibe.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;

const PASS = 'Pz-418-Qx-518-Kv';
const tokenOf = (link: string) => decodeURIComponent(link.split('#/invitacion/')[1]);
let ip = 0;
const accept = (link: string) =>
  h.app.inject({ method: 'POST', url: '/api/invitation/accept', remoteAddress: `10.8.1.${++ip}`, headers: { 'user-agent': 'Prueba' }, payload: { token: tokenOf(link), name: 'Dueño', password: PASS, accept_terms: true } });

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('crear dos clientes sin correo: cada dueño entra con su enlace y solo ve su propia cuenta', async () => {
  const owners = [];
  for (const [name, email] of [['Metromalla', 'dueno@metromalla.mx'], ['Los Trompitos', 'dueno@trompitos.mx']]) {
    const r = await h.authed('POST', '/api/accounts', { name, owner: { name: 'Dueño', email } });
    assert.equal(r.statusCode, 200, r.body);
    const { id, invitation } = r.json();
    assert.equal(invitation.mail_sent, false);
    assert.match(invitation.link, /^https?:\/\/.+\/#\/invitacion\/.+/);
    const done = await accept(invitation.link);
    assert.equal(done.statusCode, 200, done.body);
    owners.push({ id, email, api: await h.loginAs(email, PASS) });
  }
  for (const [mine, other] of [owners, [...owners].reverse()]) {
    const me = (await mine.api('GET', '/api/me')).json().user;
    assert.deepEqual([me.account_id, me.role], [mine.id, 'admin']);
    assert.equal((await pool.query(`SELECT owner_user_id FROM accounts WHERE id = $1`, [mine.id])).rows[0].owner_user_id, me.id, 'queda como dueño');
    assert.deepEqual((await mine.api('GET', '/api/accounts')).json().map((a: any) => a.id), [mine.id]);
    assert.deepEqual((await mine.api('GET', '/api/accounts?view=selector')).json().map((a: any) => a.id), [mine.id]);
    assert.deepEqual((await mine.api('GET', '/api/users')).json().map((u: any) => u.email), [mine.email]);
    assert.equal((await mine.api('GET', `/api/users?account_id=${other.id}`)).body.includes(other.email), false, 'pedir la otra cuenta no la muestra');
    assert.equal((await mine.api('POST', `/api/accounts/${other.id}/switch`)).statusCode, 403);
  }
});

t('la cuenta maestra invita y reenvía con enlace; el anterior deja de servir y la bitácora no lo guarda', async () => {
  const inv = await h.authed('POST', `/api/invitations?account_id=${h.accountId}`, { email: 'nueva@cliente.mx', role: 'admin' });
  assert.equal(inv.statusCode, 200, inv.body);
  const again = await h.authed('POST', `/api/invitations/${inv.json().id}/resend?account_id=${h.accountId}`);
  assert.equal(again.statusCode, 200, again.body);
  assert.notEqual(again.json().link, inv.json().link);
  assert.equal((await accept(inv.json().link)).statusCode, 400);
  const logs = JSON.stringify((await pool.query(`SELECT message, details FROM event_logs`)).rows) + JSON.stringify((await pool.query(`SELECT * FROM security_events`)).rows);
  assert.equal(logs.includes(tokenOf(again.json().link)), false);
  assert.equal((await accept(again.json().link)).statusCode, 200);
});

t('la lista de perfiles dice quién está por entrar y quién ya tiene administrador', async () => {
  const { id } = (await h.authed('POST', '/api/accounts', { name: 'Por Entrar' })).json();
  const row = async () => (await h.authed('GET', '/api/accounts')).json().find((a: any) => a.id === id);
  assert.deepEqual([(await row()).has_admin, (await row()).owner_invite], [false, null]);
  const inv = (await h.authed('POST', `/api/invitations?account_id=${id}`, { email: 'por@entrar.mx', role: 'admin' })).json();
  assert.deepEqual((await row()).owner_invite, { id: inv.id, email: 'por@entrar.mx' });
  assert.equal((await accept(inv.link)).statusCode, 200);
  assert.deepEqual([(await row()).has_admin, (await row()).owner_invite, (await row()).owner_email], [true, null, 'por@entrar.mx']);
});

t('el administrador de un negocio no recibe el enlace', async () => {
  const owner = await h.loginAs('dueno@metromalla.mx', PASS);
  const r = await owner('POST', '/api/invitations', { email: 'equipo@metromalla.mx', role: 'agent' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().mail_sent, 'link' in r.json()], [false, false]);
  assert.equal('link' in (await owner('POST', `/api/invitations/${r.json().id}/resend`)).json(), false);
});

t('un correo que ya tiene cuenta: la cuenta maestra lo sabe al invitar', async () => {
  const r = await h.authed('POST', `/api/invitations?account_id=${h.accountId}`, { email: 'dueno@metromalla.mx', role: 'admin' });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.json().error, /ya tiene cuenta/);
});

t('perfiles con el mismo nombre: el selector trae el dueño y la fecha para distinguirlos (solo la cuenta maestra)', async () => {
  await h.authed('POST', '/api/accounts', { name: 'Los Trompitos' });
  const twins = (await h.authed('GET', '/api/accounts?view=selector')).json().filter((a: any) => a.name === 'Los Trompitos');
  assert.deepEqual(twins.map((a: any) => a.owner_email), [null, 'dueno@trompitos.mx']);
  assert.ok(twins.every((a: any) => a.created_at));
  const owner = await h.loginAs('dueno@trompitos.mx', PASS);
  assert.equal('owner_email' in (await owner('GET', '/api/accounts?view=selector')).json()[0], false);
});
