/**
 * El Equipo de agentes como complemento de pago por cliente: quién lo puede usar, encenderlo y apagarlo (con el cobro
 * ajustado en el proveedor, que aquí es un doble), el tope de IA que suma, «Primeros pasos» con los agentes
 * recomendados y el gasto por cuenta sin que un negocio vea el de otro.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

const { applySinglePlan } = await import('../src/billing/single-plan.js');
const { providers } = await import('../src/billing/service.js');
const { ProviderError } = await import('../src/billing/types.js');
const { platformAiCap } = await import('../src/ai/budget.js');
const ts = await import('../src/team/store.js');

let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let accA = '';
let accB = '';
let ownerA: Session;
let ownerB: Session;
let calls: { sub: string; social: number; team: boolean }[] = [];
let fail = false;
const saved = providers.stripe.setExtras;

const subOf = async (id: string) => (await pool.query(`SELECT * FROM subscriptions WHERE account_id = $1`, [id])).rows[0];
const enabledRoles = async (id: string) => (await pool.query(`SELECT role FROM team_agents WHERE account_id = $1 AND enabled ORDER BY role`, [id])).rows.map((r) => r.role);

/** Una cuenta con el plan único pagado con Stripe (la suscripción la ajusta el doble del proveedor). */
async function paying(name: string, email: string, password: string, subId: string) {
  const acc = (await h.addAccount({ name, admin: { name: 'Dueña', email, password } })).id;
  await pool.query(`UPDATE accounts SET plan = 'riverrun', status = 'active' WHERE id = $1`, [acc]);
  await pool.query(
    `INSERT INTO subscriptions (account_id, provider, provider_customer_id, provider_subscription_id, plan_key, status, current_period_end)
     VALUES ($1, 'stripe', $2, $3, 'riverrun', 'active', now() + interval '20 days')
     ON CONFLICT (account_id) DO UPDATE SET provider = 'stripe', provider_subscription_id = $3, plan_key = 'riverrun', status = 'active'`,
    [acc, `cus_${subId}`, subId]);
  return { acc, session: await h.loginAs(email, password) };
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await applySinglePlan();
  providers.stripe.setExtras = async (sub, _plan, want) => {
    if (fail) throw new ProviderError('Stripe no respondió');
    calls.push({ sub: sub.provider_subscription_id, social: want.social, team: want.team });
  };
  ({ acc: accA, session: ownerA } = await paying('Motos Ana', 'ana@motos.mx', 'Mo-418-Tz-662-Rq', 'sub_equipo_a'));
  ({ acc: accB, session: ownerB } = await paying('Motos Beto', 'beto@motos.mx', 'Mo-519-Tz-773-Rq', 'sub_equipo_b'));
});

after(async () => {
  providers.stripe.setExtras = saved;
  if (h) await h.app.close();
  if (ok) await pool.end();
});

t('sin el complemento no se enciende un agente; en prueba, con excepción o sin plan, sí', async () => {
  const r = await ownerA('PUT', '/api/team/agents/reporte', { enabled: true });
  assert.equal(r.statusCode, 402, r.body);
  assert.equal(r.json().code, 'team_addon');
  assert.match(r.json().error, /complemento/);
  assert.equal((await ownerA('POST', '/api/team/recommended', {})).statusCode, 402);
  const team = (await ownerA('GET', '/api/team')).json();
  assert.deepEqual([team.access.allowed, team.addon.on, team.addon.available], [false, false, true]);
  // El panel muestra el total exacto: 2,500 + IVA, y con el Equipo 1,200 + IVA más.
  assert.deepEqual([team.addon.total_now_cents, team.addon.total_on_cents, team.addon.price_cents, team.addon.net_cents], [290_000, 429_200, 139_200, 120_000]);

  // Prueba: lo usa con el tope de IA de la prueba (sin IA extra).
  const trial = (await h.addAccount({ name: 'En prueba', admin: { name: 'Pía', email: 'pia@prueba.mx', password: 'Pr-301-Ub-442-Ea' } })).id;
  await pool.query(`UPDATE accounts SET status = 'trial', trial_ends_at = now() + interval '10 days' WHERE id = $1`, [trial]);
  const pia = await h.loginAs('pia@prueba.mx', 'Pr-301-Ub-442-Ea');
  assert.equal((await pia('PUT', '/api/team/agents/reporte', { enabled: true })).statusCode, 200);
  assert.equal((await pia('GET', '/api/team')).json().access.reason, 'trial');

  // Activada a mano, sin plan ni suscripción: como hasta ahora.
  const manual = (await h.addAccount({ name: 'Sin plan', admin: { name: 'Manu', email: 'manu@sinplan.mx', password: 'Sp-302-Ub-443-Ea' } })).id;
  await pool.query(`UPDATE accounts SET status = 'active', plan = '' WHERE id = $1`, [manual]);
  const manu = await h.loginAs('manu@sinplan.mx', 'Sp-302-Ub-443-Ea');
  assert.equal((await manu('PUT', '/api/team/agents/reporte', { enabled: true })).statusCode, 200);

  // Excepción del superadmin: solo él la pone.
  assert.equal((await ownerA('PUT', `/api/accounts/${accA}`, { team_override: true })).statusCode, 403);
  assert.equal((await h.authed('PUT', `/api/accounts/${accA}`, { team_override: true })).statusCode, 200);
  assert.equal((await ownerA('PUT', '/api/team/agents/reporte', { enabled: true })).statusCode, 200);
  assert.equal((await ownerA('GET', '/api/team')).json().access.reason, 'override');
  assert.equal((await h.authed('PUT', `/api/accounts/${accA}`, { team_override: false })).statusCode, 200);
  await pool.query(`UPDATE team_agents SET enabled = false WHERE account_id = $1`, [accA]);
  // El runner tampoco corre a un agente que quedó encendido sin acceso.
  await pool.query(`UPDATE team_agents SET enabled = true WHERE account_id = $1 AND role = 'reporte'`, [accA]);
  const { runAgent } = await import('../src/team/runner.js');
  const out = await runAgent({ ai: h.ai as any, tools: [], inject: async () => ({ statusCode: 500, body: '' }) }, accA, 'reporte', 'manual');
  assert.equal(out.status, 'skipped');
  assert.match(out.reason ?? '', /complemento/);
  await pool.query(`UPDATE team_agents SET enabled = false WHERE account_id = $1`, [accA]);
});

t('encender el complemento es del dueño con verificación; si el proveedor falla, no queda encendido', async () => {
  // Otro administrador (no el dueño) no lo cambia.
  await h.addUser({ account_id: accA, email: 'admin2@motos.mx', name: 'Admin', password: 'Ad-614-Kz-115-Wp', role: 'admin' });
  const admin2 = await h.loginAs('admin2@motos.mx', 'Ad-614-Kz-115-Wp');
  const denied = await admin2('POST', '/api/team/addon', { on: true });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(denied.json().code, 'owner_only');
  // El Copiloto tampoco.
  const copilot = await h.app.inject({ method: 'POST', url: '/api/team/addon', payload: { on: true }, headers: { cookie: ownerA.cookie, 'x-copilot': '1' } });
  assert.equal(copilot.statusCode, 403);

  fail = true;
  const r = await ownerA('POST', '/api/team/addon', { on: true });
  fail = false;
  assert.equal(r.statusCode, 502, r.body);
  assert.match(r.json().error, /referencia R-/);
  const sub = await subOf(accA);
  assert.deepEqual([sub.team_addon, sub.team_addon_billed], [false, false]);
  assert.equal(await platformAiCap(accA), 20);
});

t('un plan sin el complemento o con la cancelación pendiente no lo enciende (409)', async () => {
  await pool.query(`UPDATE subscriptions SET cancel_at_period_end = true WHERE account_id = $1`, [accB]);
  const r = await ownerB('POST', '/api/team/addon', { on: true });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.json().error, /cancela/);
  await pool.query(`UPDATE subscriptions SET cancel_at_period_end = false WHERE account_id = $1`, [accB]);
  await pool.query(`UPDATE plans SET team_addon_cents = 0 WHERE key = 'riverrun'`);
  try {
    const r2 = await ownerB('POST', '/api/team/addon', { on: true });
    assert.equal(r2.statusCode, 409, r2.body);
    assert.match(r2.json().error, /no ofrece/);
  } finally {
    await pool.query(`UPDATE plans SET team_addon_cents = 120000 WHERE key = 'riverrun'`);
  }
  assert.deepEqual(calls, []);
});

t('encenderlo ajusta el cobro una vez, sube el tope de IA 15 USD y avisa con el nuevo total', async () => {
  calls = [];
  const r = await ownerA('POST', '/api/team/addon', { on: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(calls, [{ sub: 'sub_equipo_a', social: 0, team: true }]);
  const sub = await subOf(accA);
  assert.deepEqual([sub.team_addon, sub.team_addon_billed], [true, true]);
  assert.equal(await platformAiCap(accA), 35, '20 del plan + 15 del Equipo');
  assert.equal(await platformAiCap(accB), 20, 'otra cuenta no cambia');
  const note = (await pool.query(`SELECT title, body FROM notifications WHERE account_id = $1 AND title LIKE '%Equipo%' ORDER BY created_at DESC LIMIT 1`, [accA])).rows[0];
  assert.ok(note && /\$4,292/.test(note.body) && /\$1,392/.test(note.body), JSON.stringify(note));
  // Volver a pedirlo no cobra dos veces; la revisión periódica tampoco.
  assert.equal((await ownerA('POST', '/api/team/addon', { on: true })).statusCode, 200);
  const { syncAllSocialExtras } = await import('../src/billing/social-extras.js');
  await syncAllSocialExtras();
  assert.equal(calls.length, 1);
  const team = (await ownerA('GET', '/api/team')).json();
  assert.deepEqual([team.access.reason, team.addon.on, team.addon.total_now_cents, team.spend.allowance_usd, team.spend.platform_cap_usd], ['addon', true, 429_200, 15, 35]);
  assert.equal((await ownerA('PUT', '/api/team/agents/reporte', { enabled: true })).statusCode, 200);
});

t('apagarlo deja de cobrarlo y apaga los agentes, sin borrar su memoria ni sus tareas', async () => {
  await ts.addNote(accA, 'reporte', 'El dueño prefiere cifras en pesos.');
  await pool.query(`INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title) VALUES ($1, 'objetivo', 'owner', 'reporte', 'Ventas de diciembre')`, [accA]);
  calls = [];
  const r = await ownerA('POST', '/api/team/addon', { on: false });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().agents_disabled, 1);
  assert.deepEqual(calls, [{ sub: 'sub_equipo_a', social: 0, team: false }]);
  assert.deepEqual(await enabledRoles(accA), []);
  assert.equal((await ts.listNotes(accA, 'reporte')).length, 1, 'la memoria se queda');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1`, [accA])).rows[0].n, 1, 'las tareas se quedan');
  const sub = await subOf(accA);
  assert.deepEqual([sub.team_addon, sub.team_addon_billed], [false, false]);
  assert.equal(await platformAiCap(accA), 20);
});

t('Primeros pasos: dice qué falta y enciende solo los recomendados que ya pueden, en orden', async () => {
  const acc = (await h.addAccount({ name: 'Recomendados', admin: { name: 'Rita', email: 'rita@reco.mx', password: 'Rc-221-Ub-554-Ea' } })).id;
  const rita = await h.loginAs('rita@reco.mx', 'Rc-221-Ub-554-Ea');
  const s = (await rita('GET', '/api/team/setup')).json();
  assert.deepEqual(s.items.map((i: any) => [i.key, i.done]), [['addon', true], ['ad_targets', false], ['brand', false], ['whatsapp', false], ['ads', false]]);
  assert.deepEqual(s.recommended.map((r: any) => [r.role, r.ready]), [['auditor', false], ['inventario_precios', false], ['revisor_marca', false], ['vendedor', false], ['reporte', true]]);

  const first = (await rita('POST', '/api/team/recommended', {})).json();
  assert.deepEqual(first.enabled, ['reporte']);
  assert.deepEqual(first.skipped.map((x: any) => x.role), ['auditor', 'inventario_precios', 'revisor_marca', 'vendedor']);
  assert.ok(first.skipped.every((x: any) => x.reason.length > 10), 'cada uno dice qué le falta');

  // Con precios, voz de marca, WhatsApp, anuncios y metas, se encienden los demás (el reporte ya estaba).
  await pool.query(`INSERT INTO price_items (account_id, code, name, price_min) VALUES ($1, 'MOTO150', 'Moto 150cc', 3500000)`, [acc]);
  await pool.query(`INSERT INTO creative_brand (account_id, profile, confirmed) VALUES ($1, '{}', '{"voice.tone": true}')`, [acc]);
  await pool.query(`INSERT INTO channels (account_id, type, name, webhook_token, connection_state, config) VALUES ($1, 'whatsapp', 'WhatsApp', 'tok-reco', 'open', '{"instance": "reco"}')`, [acc]);
  await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network) VALUES ($1, 'zad-reco', 'metaads')`, [acc]);
  await pool.query(`INSERT INTO ad_judge_settings (account_id, target_cost_per_chat) VALUES ($1, 40)`, [acc]);
  const second = (await rita('POST', '/api/team/recommended', {})).json();
  assert.deepEqual(second.enabled, ['auditor', 'inventario_precios', 'revisor_marca', 'vendedor']);
  assert.deepEqual(second.already, ['reporte']);
  assert.deepEqual(second.skipped, []);
  assert.deepEqual(await enabledRoles(acc), ['auditor', 'inventario_precios', 'reporte', 'revisor_marca', 'vendedor']);
  assert.ok((await rita('GET', '/api/team/setup')).json().items.every((i: any) => i.done));
  // Lo de otra cuenta no cuenta: la cuenta A sigue sin datos.
  const a = (await h.authed('GET', `/api/team/setup?account_id=${accA}`)).json();
  assert.ok(a.items.filter((i: any) => i.key !== 'addon').every((i: any) => !i.done));
});

t('el gasto del equipo es de cada cuenta; el superadmin ve todas con su margen', async () => {
  await pool.query(`INSERT INTO team_runs (account_id, role, trigger, status, cost_usd) VALUES ($1, 'reporte', 'manual', 'ok', 0.5), ($1, 'jefe', 'manual', 'ok', 0.25), ($2, 'reporte', 'manual', 'ok', 2)`, [accA, accB]);
  const a = (await ownerA('GET', '/api/team')).json();
  assert.equal(a.spend.month_usd, 0.75);
  assert.deepEqual(a.spend.by_agent, [{ role: 'reporte', usd: 0.5 }, { role: 'jefe', usd: 0.25 }]);
  const b = (await ownerB('GET', '/api/team')).json();
  assert.equal(b.spend.month_usd, 2);
  // Pedir la otra cuenta por parámetro no la abre.
  const leak = await ownerB('GET', `/api/team?account_id=${accA}`);
  assert.ok(leak.statusCode !== 200 || leak.json().spend.month_usd === 2, leak.body);

  // Solo el superadmin ve el resumen de todas las cuentas.
  assert.equal((await ownerA('GET', '/api/system/team')).statusCode, 403);
  assert.equal((await ownerA('POST', '/api/team/addon', { on: true })).statusCode, 200);
  let all = (await h.authed('GET', '/api/system/team')).json();
  const rowA = all.rows.find((r: any) => r.account_id === accA);
  const rowB = all.rows.find((r: any) => r.account_id === accB);
  assert.deepEqual([rowA.addon, rowA.spend_usd, rowA.addon_cents, rowA.currency, rowA.margin_cents], [true, 0.75, 120_000, 'MXN', null], 'sin tipo de cambio no se convierte');
  assert.deepEqual([rowB.addon, rowB.spend_usd, rowB.margin_cents], [false, 2, null]);
  // Con un cobro en dólares que trae tipo de cambio, el margen se calcula en pesos.
  await pool.query(
    `INSERT INTO billing_payments (account_id, provider, provider_payment_id, currency, total_cents, subtotal_cents, tax_cents, tax_percent, paid_at, exchange_rate)
     VALUES ($1, 'stripe', 'in_equipo_usd', 'USD', 6900, 6900, 0, 0, now(), 20)`, [accB]);
  all = (await h.authed('GET', '/api/system/team')).json();
  assert.equal(all.mxn_per_usd, 20);
  assert.equal(all.rows.find((r: any) => r.account_id === accA).margin_cents, 120_000 - 0.75 * 20 * 100);
});
