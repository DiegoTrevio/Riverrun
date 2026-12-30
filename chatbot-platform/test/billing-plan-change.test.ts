/** Cambiar de plan, cambiar la tarjeta y reanudar desde el panel, con Stripe y con Mercado Pago. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
// Orden obligatorio: los simulados fijan las claves y URLs ANTES de que el arnés cargue la configuración.
const { fake, mpEvent, stripeEvent, stripeSub } = await import('./billing-fakes.js');
const { createHarness, dbAvailable, pool } = await import('./harness.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
const { outbox } = await import('../src/mailer.js');
const store = await import('../src/store/index.js');
const { setTeamAddon, syncAllSocialExtras, syncSocialExtras } = await import('../src/billing/social-extras.js');
const { promotePendingPlan } = await import('../src/billing/service.js');

type Api = (method: string, url: string, payload?: unknown) => ReturnType<typeof h.app.inject>;
let ip = 0;
const DAY = 86400_000;
const periodEnd = new Date(Date.now() + 20 * DAY);

async function signup(email: string, plan: string, provider: 'stripe' | 'mercadopago') {
  const r = await h.app.inject({
    method: 'POST', url: '/api/signup', remoteAddress: `10.88.0.${++ip}`,
    payload: { name: 'Eva Ruiz', company: `Negocio ${ip}`, business_type: 'belleza', email, password: 'Pz-124-Qx-324-Kv', accept_terms: true, plan, provider },
  });
  assert.equal(r.statusCode, 200, r.body);
  const cookie = await h.sessionFrom(r);
  const from = `10.88.0.${ip}`;
  const api: Api = (method, url, payload) => h.app.inject({ method: method as any, url, remoteAddress: from, payload: payload as any, headers: { cookie } });
  // El pago se abre desde Mi plan (ya no al registrarse), con el correo verificado.
  await pool.query(`UPDATE users SET email_verified_at = now() WHERE lower(email) = lower($1)`, [email]);
  const co = await api('POST', '/api/billing/checkout', { plan, provider });
  assert.equal(co.statusCode, 200, co.body);
  return { api, accountId: r.json().account.id as string, checkout: co.json().url as string };
}

/** Cuenta que ya paga `plan` con Stripe (suscripción `subId`). */
async function paidStripe(email: string, plan: string, subId: string) {
  const a = await signup(email, plan, 'stripe');
  const session = a.checkout.split('/').pop()!;
  fake.stripe.subs[subId] = stripeSub({ id: subId, customer: `cus_${subId}`, metadata: { account_id: a.accountId, plan_key: plan }, items: { data: [{ id: `si_${subId}`, price: { id: `price_${plan}`, product: `riverrun_${plan}` } }] } });
  Object.assign(fake.stripe.sessions[session], { status: 'complete', subscription: subId });
  assert.equal((await a.api('POST', '/api/billing/confirm')).json().confirmed, true);
  return a;
}

/** Cuenta que ya paga `plan` con Mercado Pago (suscripción `preId`). */
async function paidMp(email: string, plan: string, preId: string) {
  fake.mp.nextId = preId;
  const a = await signup(email, plan, 'mercadopago');
  fake.mp.preapprovals[preId] = { id: preId, status: 'authorized', external_reference: `${a.accountId}:${plan}`, payer_id: 7, next_payment_date: periodEnd.toISOString(), auto_recurring: { transaction_amount: 230.84, currency_id: 'MXN' } };
  assert.equal((await a.api('POST', '/api/billing/confirm')).json().confirmed, true);
  return a;
}

const subOf = async (id: string) => (await pool.query(`SELECT * FROM subscriptions WHERE account_id = $1`, [id])).rows[0];
const planOf = async (id: string) => (await pool.query(`SELECT plan FROM accounts WHERE id = $1`, [id])).rows[0].plan;
const lastStripe = (path: string) => fake.stripe.requests.filter((x) => x.method === 'POST' && x.path === path).at(-1)!.body;
const lastMp = (method: string, path: string) => fake.mp.requests.filter((x) => x.method === method && x.path === path).at(-1)!.body;
const superNotices = async (title: string) =>
  (await pool.query(`SELECT count(*)::int AS n FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.role = 'superadmin' AND n.title LIKE $1`, [`${title}%`])).rows[0].n;
const mpHook = (type: string, id: string) => {
  const e = mpEvent(type, id);
  return h.app.inject({ method: 'POST', url: e.url, payload: e.payload, headers: e.headers });
};
const stripeHook = (type: string, sub: unknown) => {
  const e = stripeEvent(type, sub);
  return h.app.inject({ method: 'POST', url: '/webhook/billing/stripe', payload: e.payload, headers: e.headers });
};
/** Cuenta de Stripe que canceló al final de su periodo y abrió el pago de Mercado Pago (`preId`), todavía sin autorizar. */
async function leavingStripe(email: string, subId: string, preId: string) {
  const a = await paidStripe(email, 'pro', subId);
  assert.equal((await a.api('POST', '/api/billing/cancel', {})).statusCode, 200);
  fake.mp.nextId = preId;
  const co = await a.api('POST', '/api/billing/checkout', { plan: 'pro', provider: 'mercadopago' });
  assert.equal(co.statusCode, 200, co.body);
  fake.mp.preapprovals[preId] = { id: preId, status: 'pending', external_reference: `${a.accountId}:pro`, payer_id: 7 };
  return a;
}
const accountStatus = async (id: string) => (await pool.query(`SELECT status FROM accounts WHERE id = $1`, [id])).rows[0].status;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  for (const p of [
    { key: 'basico', name: 'Básico', price: 199, limits: { channels: 1 } },
    { key: 'pro', name: 'Pro', price: 499 },
    { key: 'pro2', name: 'Pro doble', price: 899 },
    { key: 'anual', name: 'Pro anual', price: 4990, interval: 'year' },
    { key: 'chico', name: 'Chico', price: 99, limits: { storage_mb: 1 } },
  ]) assert.equal((await h.authed('POST', '/api/plans', p)).statusCode, 200);
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('Stripe: subir de plan cobra hoy la diferencia proporcional y cambia el plan y sus límites', async () => {
  const a = await paidStripe('eva@salon.mx', 'basico', 'sub_eva');
  outbox.length = 0;
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().url, undefined, 'sin pasar por la página de pago');
  const body = lastStripe('/v1/subscriptions/sub_eva');
  assert.equal(body.get('items[0][id]'), 'si_sub_eva');
  assert.equal(body.get('items[0][price_data][unit_amount]'), '57884', 'precio + IVA');
  assert.equal(body.get('items[0][price_data][recurring][interval]'), 'month');
  assert.equal(body.get('proration_behavior'), 'always_invoice');
  assert.equal(body.get('payment_behavior'), 'error_if_incomplete', 'si el cobro falla, no cambia nada');
  assert.equal(body.get('metadata[plan_key]'), 'pro');
  assert.equal((await subOf(a.accountId)).plan_key, 'pro');
  assert.equal(await planOf(a.accountId), 'pro');
  assert.equal(r.json().subscription.plan_key, 'pro');
  const mail = outbox.find((m) => m.to === 'eva@salon.mx' && m.subject === 'Cambiaste al plan Pro');
  assert.match(mail!.text, /diferencia proporcional/);
  assert.ok(!outbox.some((m) => m.to === 'eva@salon.mx' && /plan está activo/.test(m.subject)), 'no es una contratación nueva');
});

t('Stripe: bajar de plan deja saldo a favor; antes, la cuenta tiene que caber en los límites', async () => {
  const a = await paidStripe('ian@salon.mx', 'pro', 'sub_ian');
  const bot = (await a.api('POST', '/api/chatbots', { name: 'Ian' })).json();
  const chs = [];
  for (const n of ['Uno', 'Dos']) chs.push(await store.createChannel({ account_id: a.accountId, chatbot_id: bot.id, type: 'webchat', name: n, config: {} }));
  const r = await a.api('POST', '/api/billing/change', { plan: 'basico' });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /2 canales .*permite 1/);
  assert.equal((await subOf(a.accountId)).plan_key, 'pro', 'no se tocó nada');

  await pool.query(`DELETE FROM channels WHERE id = $1`, [chs[1].id]);
  const ok2 = await a.api('POST', '/api/billing/change', { plan: 'basico' });
  assert.equal(ok2.statusCode, 200, ok2.body);
  const body = lastStripe('/v1/subscriptions/sub_ian');
  assert.equal(body.get('proration_behavior'), 'create_prorations');
  assert.equal(body.get('payment_behavior'), null);
  assert.equal(await planOf(a.accountId), 'basico');
});

t('Stripe: de mensual a anual en el mismo paso; mismo plan, plan inexistente, agente y proveedor caído', async () => {
  const a = await paidStripe('ana@salon.mx', 'pro', 'sub_ana');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 400);
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'nada' })).statusCode, 404);

  await h.addUser({ account_id: a.accountId, name: 'Beto', email: 'beto@salon.mx', password: 'Pz-108-Qx-308-Kv', role: 'agent' });
  assert.equal((await (await h.loginAs('beto@salon.mx', 'Pz-108-Qx-308-Kv'))('POST', '/api/billing/change', { plan: 'anual' })).statusCode, 403);

  fake.stripe.fail = true;
  try {
    const r = await a.api('POST', '/api/billing/change', { plan: 'anual' });
    assert.equal(r.statusCode, 502);
    assert.match(r.json().error, /No pudimos completar el cambio.*referencia R-/, 'el texto del proveedor no llega al cliente (PAY-12)');
    assert.doesNotMatch(r.json().error, /tarjeta fue rechazada/);
  } finally {
    fake.stripe.fail = false;
  }
  assert.equal((await subOf(a.accountId)).plan_key, 'pro');

  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'anual' })).statusCode, 200);
  assert.equal(lastStripe('/v1/subscriptions/sub_ana').get('items[0][price_data][recurring][interval]'), 'year');
  assert.equal(lastStripe('/v1/subscriptions/sub_ana').get('proration_behavior'), 'always_invoice', 'mensual → anual es subir: se cobra hoy con prorrateo (PAY-11)');
  assert.equal(await planOf(a.accountId), 'anual');

  // Con la cancelación pendiente, primero hay que mantener el plan.
  assert.equal((await a.api('POST', '/api/billing/cancel', {})).statusCode, 200);
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 400);
});

t('Mercado Pago: subir de plan en el mismo periodo cobra el monto nuevo y da el plan nuevo con ese cobro, no antes', async () => {
  const a = await paidMp('lia@cafe.mx', 'basico', 'pre_lia');
  outbox.length = 0;
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().starts_at, 'el panel dice cuándo empieza');
  const body = lastMp('PUT', '/preapproval/pre_lia');
  assert.deepEqual(body.auto_recurring, { transaction_amount: 578.84, currency_id: 'MXN' });
  assert.equal(body.external_reference, `${a.accountId}:pro`);
  assert.equal(body.reason, 'Pro');
  // Mercado Pago no cobra la diferencia: con Pro desde hoy se usaría Pro todo el periodo pagando Básico (y se repetiría).
  const pending = await subOf(a.accountId);
  assert.deepEqual([pending.plan_key, pending.pending_plan_key, await planOf(a.accountId)], ['basico', 'pro', 'basico']);
  assert.match(outbox.find((m) => m.subject === 'Tu plan cambia a Pro')!.text, /siguiente cobro/);

  // El aviso de la suscripción (que ya trae la referencia de Pro) no adelanta el cambio.
  assert.equal((await mpHook('subscription_preapproval', 'pre_lia')).statusCode, 200);
  assert.equal(await planOf(a.accountId), 'basico');
  // El cobro con el monto nuevo sí lo aplica.
  fake.mp.payments.ap_lia = { id: 'ap_lia', preapproval_id: 'pre_lia', status: 'processed', transaction_amount: 578.84, currency_id: 'MXN', debit_date: new Date().toISOString(), payment: { id: 1991, status: 'approved' } };
  assert.equal((await mpHook('subscription_authorized_payment', 'ap_lia')).statusCode, 200);
  const done = await subOf(a.accountId);
  assert.deepEqual([done.plan_key, done.pending_plan_key, await planOf(a.accountId)], ['pro', '', 'pro']);
});

t('Mercado Pago: volver al plan actual antes del cobro deshace el cambio programado', async () => {
  const a = await paidMp('noe@cafe.mx', 'basico', 'pre_noe');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 400, 'ya está programado');
  const r = await a.api('POST', '/api/billing/change', { plan: 'basico' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(lastMp('PUT', '/preapproval/pre_noe').auto_recurring, { transaction_amount: 230.84, currency_id: 'MXN' });
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.pending_plan_key, await planOf(a.accountId)], ['basico', '', 'basico']);
});

t('Mercado Pago con un cobro fallido: primero se actualiza la tarjeta (cambiar de plan lo daría por pagado)', async () => {
  const a = await paidMp('ugo@cafe.mx', 'basico', 'pre_ugo');
  await pool.query(`UPDATE subscriptions SET status = 'past_due', past_due_since = now() WHERE account_id = $1`, [a.accountId]);
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.json().error, /pago pendiente/);
  assert.deepEqual([(await subOf(a.accountId)).status, await planOf(a.accountId)], ['past_due', 'basico']);
});

t('Stripe con un cobro fallido sí puede subir de plan: el cobro de la diferencia decide', async () => {
  const a = await paidStripe('pia@cafe.mx', 'basico', 'sub_pia');
  await pool.query(`UPDATE subscriptions SET status = 'past_due', past_due_since = now() WHERE account_id = $1`, [a.accountId]);
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(lastStripe('/v1/subscriptions/sub_pia').get('payment_behavior'), 'error_if_incomplete', 'si el cobro falla, no cambia nada');
});

t('Stripe: de anual a mensual se programa para el fin del año pagado, sin reembolso; elegir el actual lo deshace (PAY-11)', async () => {
  const a = await paidStripe('ana2@salon.mx', 'anual', 'sub_ana2');
  fake.stripe.subs.sub_ana2.items.data[0].price = { id: 'price_anual', product: 'riverrun_anual', recurring: { interval: 'year' } };
  const posts = () => fake.stripe.requests.filter((x) => x.method === 'POST' && x.path === '/v1/subscriptions/sub_ana2').length;
  const before = posts();
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().scheduled, true);
  assert.equal(posts(), before, 'la suscripción no cambia hoy');
  const schedId = fake.stripe.subs.sub_ana2.schedule;
  const upd = fake.stripe.schedules[schedId].update as URLSearchParams;
  assert.equal(upd.get('phases[0][items][0][price]'), 'price_anual');
  assert.equal(upd.get('phases[1][items][0][price_data][recurring][interval]'), 'month');
  assert.equal(upd.get('proration_behavior'), 'none');
  assert.equal(upd.get('end_behavior'), 'release');
  let sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.pending_plan_key, await planOf(a.accountId)], ['anual', 'pro', 'anual']);
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 400, 'ya está programado');
  // Elegir el plan actual deshace el cambio.
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'anual' })).statusCode, 200);
  assert.equal(fake.stripe.schedules[schedId].status, 'released');
  assert.equal((await subOf(a.accountId)).pending_plan_key, '');
  // Se programa otra vez y llega la renovación con el precio mensual: el plan cambia y deja de estar pendiente.
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  fake.stripe.subs.sub_ana2.items.data[0].price = { id: 'price_m', product: 'riverrun_pro', recurring: { interval: 'month' } };
  const e = (await import('./billing-fakes.js')).stripeEvent('customer.subscription.updated', fake.stripe.subs.sub_ana2);
  assert.equal((await h.app.inject({ method: 'POST', url: '/webhook/billing/stripe', payload: e.payload, headers: e.headers })).statusCode, 200);
  sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.pending_plan_key, await planOf(a.accountId)], ['pro', '', 'pro']);
});

/** Cuenta con plan anual, 7 redes (2 extra) y Equipo encendido; los dos conceptos ya se cobran en Stripe. */
async function annualWithExtras(email: string, subId: string) {
  await pool.query(`UPDATE plans SET social_accounts_included = 5, social_account_extra_cents = 144000, team_addon_cents = 1440000 WHERE key = 'anual'`);
  await pool.query(`UPDATE plans SET social_accounts_included = 5, social_account_extra_cents = 12000, team_addon_cents = 120000 WHERE key = 'pro'`);
  const a = await paidStripe(email, 'anual', subId);
  fake.stripe.subs[subId].items.data[0].price = { id: 'price_anual', product: 'riverrun_anual', recurring: { interval: 'year' } };
  for (let i = 0; i < 7; i++) await addSocial(a.accountId, `${subId}_${i}`);
  await pool.query(`UPDATE subscriptions SET team_addon = true WHERE account_id = $1`, [a.accountId]);
  assert.equal(await syncSocialExtras(a.accountId), true);
  assert.equal(fake.stripe.subs[subId].items.data.length, 3, 'plan, redes extra y Equipo');
  return a;
}
const addSocial = (accountId: string, id: string) =>
  pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, profile_id, platform, status) VALUES ($1, $2, 'prof', 'instagram', 'active')`, [accountId, id]);
/** Los conceptos del cambio programado: el periodo en curso como [precio, cantidad]; el siguiente como [producto, monto, cantidad]. */
function phaseItems(subId: string, phase: number): (string | number)[][] {
  return fake.stripe.schedules[fake.stripe.subs[subId].schedule].phases[phase].items.map((i: any) => (phase ? [i.price.product, i.price.unit_amount, i.quantity] : [i.price.id, i.quantity]));
}
/** La suscripción pasa a los conceptos de la segunda fase (sin aviso todavía). */
function startNextPhase(subId: string) {
  const sub = fake.stripe.subs[subId];
  sub.items.data = fake.stripe.schedules[sub.schedule].phases[1].items.map((i: any, n: number) => ({ id: `si_m${n}_${subId}`, ...i }));
}
async function stripeUpdated(subId: string) {
  const e = (await import('./billing-fakes.js')).stripeEvent('customer.subscription.updated', fake.stripe.subs[subId]);
  assert.equal((await h.app.inject({ method: 'POST', url: '/webhook/billing/stripe', payload: e.payload, headers: e.headers })).statusCode, 200);
}
/** Llega la renovación y Stripe avisa. */
async function renewWithSchedule(subId: string) {
  startNextPhase(subId);
  await stripeUpdated(subId);
}

t('Stripe: al pasar de anual a mensual las redes extra y el Equipo se siguen cobrando', async () => {
  const a = await annualWithExtras('extras@salon.mx', 'sub_extras');
  const current = fake.stripe.subs.sub_extras.items.data.map((i: any) => [i.price.id, i.quantity ?? 1]);
  outbox.length = 0;
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  assert.deepEqual(phaseItems('sub_extras', 0), current, 'el año en curso conserva todos sus conceptos');
  assert.deepEqual(phaseItems('sub_extras', 1), [['riverrun_pro', 57884, 1], ['riverrun_red_extra', 13920, 2], ['riverrun_equipo', 139200, 1]]);
  const mail = outbox.find((m) => m.to === 'extras@salon.mx' && m.subject === 'Tu plan cambia a Pro');
  assert.match(mail!.text, /2,249\.24/, 'el aviso dice el total que de verdad se cobrará');

  await renewWithSchedule('sub_extras');
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.pending_plan_key, sub.social_extras, sub.team_addon_billed], ['pro', '', 2, true]);
  assert.equal(await syncSocialExtras(a.accountId), false, 'ya se cobra lo correcto: no hay nada que ajustar');
});

t('Stripe: lo que cambia mientras espera el plan mensual corrige el cambio programado, no el año en curso', async () => {
  const a = await annualWithExtras('extras2@salon.mx', 'sub_extras2');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  const phase0 = phaseItems('sub_extras2', 0);
  const posts = () => fake.stripe.requests.filter((x) => x.method === 'POST' && x.path === '/v1/subscriptions/sub_extras2').length;
  const before = posts();
  // El plan sube de precio después; luego conecta otra red y apaga el Equipo.
  await pool.query(`UPDATE plans SET price_cents = 59900 WHERE key = 'pro'`);
  await addSocial(a.accountId, 'sub_extras2_nueva');
  await setTeamAddon(a.accountId, false);
  assert.equal(posts(), before, 'la suscripción de hoy no cambia');
  assert.deepEqual(phaseItems('sub_extras2', 0), phase0);
  assert.deepEqual(phaseItems('sub_extras2', 1), [['riverrun_pro', 57884, 1], ['riverrun_red_extra', 13920, 3]], 'el plan conserva el precio aceptado aunque haya subido');
  await pool.query(`UPDATE plans SET price_cents = 49900 WHERE key = 'pro'`);
  // La revisión periódica también lo recoge.
  await addSocial(a.accountId, 'sub_extras2_otra');
  await syncAllSocialExtras();
  assert.deepEqual(phaseItems('sub_extras2', 1)[1], ['riverrun_red_extra', 13920, 4]);

  await renewWithSchedule('sub_extras2');
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.social_extras, sub.team_addon_billed], ['pro', 4, false]);
});

t('Stripe: deshacer el cambio programado deja el cobro aparte del plan anual como debe ser', async () => {
  const a = await annualWithExtras('extras3@salon.mx', 'sub_extras3');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  await setTeamAddon(a.accountId, false);
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'anual' })).statusCode, 200);
  // El Equipo se apagó con el cambio en espera: al volver al anual tampoco se cobra en la renovación.
  assert.equal(await syncSocialExtras(a.accountId), true);
  assert.deepEqual(fake.stripe.subs.sub_extras3.items.data.map((i: any) => i.price.product), ['riverrun_anual', 'riverrun_red_extra']);
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.social_extras, sub.team_addon_billed], ['anual', 2, false]);
});

t('Stripe: pagar la factura anual atrasada no adelanta el plan mensual; el primer cobro mensual sí lo empieza', async () => {
  const a = await annualWithExtras('extras4@salon.mx', 'sub_extras4');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  const pay = (periodStart: Date) => promotePendingPlan(a.accountId, 'stripe', { paymentId: `in_${+periodStart}`, chargeRef: '', subscriptionId: 'sub_extras4', totalCents: 9_000_000, currency: 'MXN', paidAt: new Date(), periodStart, periodEnd: null });
  await pay(new Date(Date.now() - 5 * DAY));
  assert.deepEqual([(await subOf(a.accountId)).plan_key, (await subOf(a.accountId)).pending_plan_key], ['anual', 'pro']);
  await pay(new Date(Date.now() + 5 * DAY));
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.pending_plan_key, sub.social_extras, sub.team_addon_billed], ['pro', '', 2, true]);
});

t('Stripe: si el plan mensual ya empezó y falta su aviso, el cobro aparte se ajusta en la suscripción, sin programar otro cambio', async () => {
  const a = await annualWithExtras('extras5@salon.mx', 'sub_extras5');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  const sched = fake.stripe.schedules[fake.stripe.subs.sub_extras5.schedule];
  const programmed = sched.update;
  startNextPhase('sub_extras5');
  await addSocial(a.accountId, 'sub_extras5_nueva');
  assert.equal(await syncSocialExtras(a.accountId), true);
  assert.equal(sched.update, programmed, 'el calendario no se toca');
  assert.equal(fake.stripe.subs.sub_extras5.items.data.find((i: any) => i.price.product === 'riverrun_red_extra').quantity, 3);
  await stripeUpdated('sub_extras5');
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.plan_key, sub.pending_plan_key, sub.social_extras], ['pro', '', 3]);
});

t('Stripe: cancelar con un cambio en espera lo deshace, y la revisión no lo vuelve a programar', async () => {
  const a = await annualWithExtras('extras6@salon.mx', 'sub_extras6');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  assert.equal((await a.api('POST', '/api/billing/cancel', {})).statusCode, 200);
  await addSocial(a.accountId, 'sub_extras6_nueva');
  await syncAllSocialExtras();
  assert.equal(fake.stripe.subs.sub_extras6.schedule, null);
  assert.equal(fake.stripe.subs.sub_extras6.cancel_at_period_end, true);
});

t('Stripe: si la cuenta ya no cabe cuando llega el plan programado, el cambio se aplica y avisa al dueño y al superadmin (PAY-27)', async () => {
  const a = await paidStripe('rut@salon.mx', 'anual', 'sub_rut');
  fake.stripe.subs.sub_rut.items.data[0].price = { id: 'price_anual', product: 'riverrun_anual', recurring: { interval: 'year' } };
  const bot = (await a.api('POST', '/api/chatbots', { name: 'Rut' })).json();
  await store.createChannel({ account_id: a.accountId, chatbot_id: bot.id, type: 'webchat', name: 'Uno', config: {} });
  const r = await a.api('POST', '/api/billing/change', { plan: 'basico' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().scheduled, true);
  // Mientras llega la renovación, la cuenta crece por encima del límite del plan programado.
  await store.createChannel({ account_id: a.accountId, chatbot_id: bot.id, type: 'webchat', name: 'Dos', config: {} });
  fake.stripe.subs.sub_rut.items.data[0].price = { id: 'price_m', product: 'riverrun_basico', recurring: { interval: 'month' } };
  outbox.length = 0;
  const before = await superNotices('Tu cuenta no cabe en el plan Básico');
  const e = (await import('./billing-fakes.js')).stripeEvent('customer.subscription.updated', fake.stripe.subs.sub_rut);
  assert.equal((await h.app.inject({ method: 'POST', url: '/webhook/billing/stripe', payload: e.payload, headers: e.headers })).statusCode, 200);
  assert.deepEqual([(await subOf(a.accountId)).plan_key, await planOf(a.accountId)], ['basico', 'basico'], 'el cambio se aplica');
  const mail = outbox.find((m) => m.to === 'rut@salon.mx' && m.subject === 'Tu cuenta no cabe en el plan Básico');
  assert.ok(mail, JSON.stringify(outbox.map((m) => m.subject)));
  assert.match(mail!.text, /Tienes 2 canales \(el plan Básico permite 1\)\. Lo que ya existe sigue funcionando, pero no puedes agregar más hasta ajustarlo o cambiar de plan\./);
  assert.equal(await superNotices('Tu cuenta no cabe en el plan Básico'), before + 1, 'el superadmin también se entera');
  // Un aviso más del mismo plan no repite el aviso.
  outbox.length = 0;
  assert.equal((await h.app.inject({ method: 'POST', url: '/webhook/billing/stripe', payload: e.payload, headers: e.headers })).statusCode, 200);
  assert.ok(!outbox.some((m) => m.subject === 'Tu cuenta no cabe en el plan Básico'));
});

t('bajar de plan también revisa el almacenamiento (PAY-27)', async () => {
  const a = await paidStripe('almacen@salon.mx', 'pro', 'sub_almacen');
  await (await import('../src/store/quotes.js')).insertTemplate({ id: crypto.randomUUID(), accountId: a.accountId, name: 'Formato', filePath: 'x.docx', sha256: 'abc', size: 5 * 1024 * 1024, placeholders: [], createdBy: null });
  const r = await a.api('POST', '/api/billing/change', { plan: 'chico' });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.json().error, /5 MB de archivos \(el plan Chico permite 1\)/);
  assert.equal((await subOf(a.accountId)).plan_key, 'pro', 'no se tocó nada');
});

t('Mercado Pago: subir cambiando de mensual a anual da el plan nuevo con el primer cobro de la sustitución, no al autorizarla', async () => {
  const a = await paidMp('ivo@cafe.mx', 'basico', 'pre_ivo');
  fake.mp.nextId = 'pre_ivo2';
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'anual' })).statusCode, 200);
  fake.mp.preapprovals.pre_ivo2 = { id: 'pre_ivo2', status: 'authorized', external_reference: `${a.accountId}:anual`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  outbox.length = 0;
  assert.equal((await mpHook('subscription_preapproval', 'pre_ivo2')).statusCode, 200);
  // Su primer cobro es al terminar el mes ya pagado: con Pro anual desde hoy, ese mes saldría gratis (y de anual a
  // mensual, hasta 12 meses).
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider_subscription_id, sub.plan_key, sub.pending_plan_key, await planOf(a.accountId)], ['pre_ivo2', 'basico', 'anual', 'basico']);
  assert.ok(outbox.some((m) => m.to === 'ivo@cafe.mx' && m.subject === 'Tu plan cambia a Pro anual'), JSON.stringify(outbox.map((m) => m.subject)));
  fake.mp.payments.ap_ivo = { id: 'ap_ivo', preapproval_id: 'pre_ivo2', status: 'processed', transaction_amount: 5788.4, currency_id: 'MXN', debit_date: new Date().toISOString(), payment: { id: 2991, status: 'approved' } };
  assert.equal((await mpHook('subscription_authorized_payment', 'ap_ivo')).statusCode, 200);
  assert.deepEqual([(await subOf(a.accountId)).plan_key, await planOf(a.accountId)], ['anual', 'anual']);
});

t('Mercado Pago: cancelar y contratar un plan más caro con lo ya pagado tampoco lo da antes de cobrarlo', async () => {
  const a = await paidMp('eli@cafe.mx', 'basico', 'pre_eli');
  assert.equal((await a.api('POST', '/api/billing/cancel', {})).statusCode, 200);
  fake.mp.nextId = 'pre_eli2';
  const r = await a.api('POST', '/api/billing/checkout', { plan: 'pro', provider: 'mercadopago' });
  assert.equal(r.statusCode, 200, r.body);
  fake.mp.preapprovals.pre_eli2 = { id: 'pre_eli2', status: 'authorized', external_reference: `${a.accountId}:pro`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  assert.equal((await mpHook('subscription_preapproval', 'pre_eli2')).statusCode, 200);
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider_subscription_id, sub.plan_key, sub.pending_plan_key, await planOf(a.accountId)], ['pre_eli2', 'basico', 'pro', 'basico']);
});

t('Mercado Pago: el plan programado no empieza con un cobro del monto anterior ni de antes del cambio; sí con el monto pactado aunque luego suba el precio', async () => {
  const a = await paidMp('ada@cafe.mx', 'basico', 'pre_ada');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 200);
  let n = 3000;
  const pay = (id: string, amount: number, at: Date) => {
    fake.mp.payments[id] = { id, preapproval_id: 'pre_ada', status: 'processed', transaction_amount: amount, currency_id: 'MXN', debit_date: at.toISOString(), payment: { id: ++n, status: 'approved' } };
    return mpHook('subscription_authorized_payment', id);
  };
  assert.equal((await pay('ap_ada_old', 230.84, new Date())).statusCode, 200);
  assert.equal(await planOf(a.accountId), 'basico', 'el cobro con el monto de Básico es del periodo de Básico');
  assert.equal((await pool.query(`SELECT plan_key FROM billing_payments WHERE provider_payment_id = 'ap_ada_old'`)).rows[0].plan_key, 'basico', 'y así queda registrado (y facturado)');
  assert.equal((await pay('ap_ada_before', 578.84, new Date(Date.now() - 86400_000))).statusCode, 200);
  assert.equal(await planOf(a.accountId), 'basico', 'un cobro de antes del cambio tampoco');
  // El superadmin sube el precio de Pro: Mercado Pago sigue cobrando el monto que se le fijó al cambiar.
  assert.equal((await h.authed('PUT', '/api/plans/pro', { name: 'Pro', price: 599 })).statusCode, 200);
  try {
    assert.equal((await pay('ap_ada_new', 578.84, new Date())).statusCode, 200);
    assert.equal(await planOf(a.accountId), 'pro');
  } finally {
    assert.equal((await h.authed('PUT', '/api/plans/pro', { name: 'Pro', price: 499 })).statusCode, 200);
  }
});

t('un plan al que alguien ya tiene programado el cambio no se puede borrar', async () => {
  assert.equal((await h.authed('POST', '/api/plans', { key: 'premium', name: 'Premium', price: 999 })).statusCode, 200);
  const a = await paidMp('flo@cafe.mx', 'basico', 'pre_flo');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'premium' })).statusCode, 200);
  const del = await h.authed('DELETE', '/api/plans/premium');
  assert.equal(del.statusCode, 409, del.body);
  assert.match(del.json().error, /programado/);
});

t('Mercado Pago: de mensual a anual por sustitución; al autorizarla, la anterior se cancela sin aviso de cobro duplicado', async () => {
  const a = await paidMp('ole@cafe.mx', 'pro', 'pre_ole');
  fake.mp.nextId = 'pre_ole2';
  const r = await a.api('POST', '/api/billing/change', { plan: 'anual' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().url, 'https://mp.test/checkout/pre_ole2');
  const created = lastMp('POST', '/preapproval');
  assert.equal(created.external_reference, `${a.accountId}:anual`);
  assert.equal(created.auto_recurring.frequency, 12);
  assert.equal(new Date(created.auto_recurring.start_date).getTime(), periodEnd.getTime(), 'primer cobro al terminar lo pagado');
  assert.equal((await subOf(a.accountId)).plan_key, 'pro', 'mientras no autoriza, sigue igual');

  fake.mp.preapprovals.pre_ole2 = { id: 'pre_ole2', status: 'authorized', external_reference: `${a.accountId}:anual`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  outbox.length = 0;
  assert.equal((await mpHook('subscription_preapproval', 'pre_ole2')).statusCode, 200);
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider_subscription_id, sub.plan_key, sub.status], ['pre_ole2', 'anual', 'active']);
  assert.equal(await planOf(a.accountId), 'anual');
  assert.equal(lastMp('PUT', '/preapproval/pre_ole').status, 'cancelled', 'la anterior deja de cobrar');
  assert.equal(await superNotices('Cobro duplicado: Negocio'), 0);
  assert.deepEqual(outbox.filter((m) => m.to === 'ole@cafe.mx').map((m) => m.subject), ['Actualizamos tu plan']);

  // El aviso de la anterior ya cancelada no pisa a la nueva.
  assert.equal((await mpHook('subscription_preapproval', 'pre_ole')).statusCode, 200);
  assert.equal((await subOf(a.accountId)).provider_subscription_id, 'pre_ole2');
});

t('Mercado Pago: cambiar la tarjeta y reanudar tras cancelar, sin cobrar dos veces el periodo pagado', async () => {
  const a = await paidMp('rui@cafe.mx', 'pro', 'pre_rui');
  fake.mp.nextId = 'pre_rui2';
  const card = await a.api('POST', '/api/billing/payment-method');
  assert.equal(card.statusCode, 200, card.body);
  assert.equal(card.json().url, 'https://mp.test/checkout/pre_rui2');
  let created = lastMp('POST', '/preapproval');
  assert.equal(created.external_reference, `${a.accountId}:pro`);
  assert.equal(new Date(created.auto_recurring.start_date).getTime(), periodEnd.getTime());

  // Reanudar: Mercado Pago cancela en el acto; volver a autorizar el mismo plan empieza a cobrar al terminar lo pagado.
  assert.equal((await a.api('POST', '/api/billing/cancel', {})).statusCode, 200);
  assert.equal(lastMp('PUT', '/preapproval/pre_rui').status, 'cancelled');
  fake.mp.nextId = 'pre_rui3';
  const resume = await a.api('POST', '/api/billing/cancel', { resume: true });
  assert.equal(resume.statusCode, 200, resume.body);
  assert.equal(resume.json().url, 'https://mp.test/checkout/pre_rui3');
  created = lastMp('POST', '/preapproval');
  assert.equal(new Date(created.auto_recurring.start_date).getTime(), periodEnd.getTime());

  fake.mp.preapprovals.pre_rui3 = { id: 'pre_rui3', status: 'authorized', external_reference: `${a.accountId}:pro`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  assert.equal((await mpHook('subscription_preapproval', 'pre_rui3')).statusCode, 200);
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider_subscription_id, sub.status, sub.cancel_at_period_end], ['pre_rui3', 'active', false]);
  assert.equal(await superNotices('Cobro duplicado: Negocio'), 0);

  // Stripe cambia la tarjeta en su propia página.
  const s = await paidStripe('sol@salon.mx', 'pro', 'sub_sol');
  assert.equal((await s.api('POST', '/api/billing/payment-method')).json().url, 'https://billing.stripe.test/p/1');
});

t('un segundo cobro que nadie pidió se cancela solo (y no se confunde con una sustitución)', async () => {
  const { processBillingActions } = await import('../src/billing/autopilot.js');
  const a = await paidMp('uma@cafe.mx', 'pro', 'pre_uma');
  fake.mp.preapprovals.pre_uma2 = { id: 'pre_uma2', status: 'authorized', external_reference: `${a.accountId}:pro`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  assert.equal((await mpHook('subscription_preapproval', 'pre_uma2')).statusCode, 200);
  assert.equal((await subOf(a.accountId)).provider_subscription_id, 'pre_uma');
  const actions = (await pool.query(`SELECT kind, reason FROM billing_actions WHERE ref = 'pre_uma2' ORDER BY kind`)).rows;
  assert.deepEqual(actions.map((x) => `${x.kind}:${x.reason}`), ['cancel:duplicate', 'refund_subscription:duplicate']);
  await processBillingActions(new Date(Date.now() + 1000)); // el reloj de PostgreSQL puede ir unos ms adelante
  assert.equal(fake.mp.preapprovals.pre_uma2.status, 'cancelled');
  assert.equal(fake.mp.preapprovals.pre_uma.status, 'authorized', 'la vigente sigue cobrando');
  assert.equal(await superNotices('Cobro duplicado resuelto'), 1);
});

t('Mercado Pago con el cobro rechazado: cambiar la tarjeta cobra ya y la cuenta queda al corriente, sin contarse como nueva', async () => {
  const a = await paidMp('ari@cafe.mx', 'pro', 'pre_ari');
  await pool.query(`UPDATE subscriptions SET status = 'past_due', past_due_since = now() WHERE account_id = $1`, [a.accountId]);
  fake.mp.nextId = 'pre_ari2';
  assert.equal((await a.api('POST', '/api/billing/payment-method')).statusCode, 200);
  assert.equal(lastMp('POST', '/preapproval').auto_recurring.start_date, undefined, 'lo vencido se cobra ya');

  fake.mp.preapprovals.pre_ari2 = { id: 'pre_ari2', status: 'authorized', external_reference: `${a.accountId}:pro`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  outbox.length = 0;
  const before = await superNotices('Nueva suscripción: Negocio');
  assert.equal((await mpHook('subscription_preapproval', 'pre_ari2')).statusCode, 200);
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider_subscription_id, sub.status, sub.past_due_since], ['pre_ari2', 'active', null]);
  assert.equal(lastMp('PUT', '/preapproval/pre_ari').status, 'cancelled');
  assert.deepEqual(outbox.filter((m) => m.to === 'ari@cafe.mx').map((m) => m.subject), ['Recibimos tu pago, ¡gracias!']);
  assert.equal(await superNotices('Nueva suscripción: Negocio'), before);
});

t('redes extra: Stripe las cobra en un concepto aparte y Mercado Pago sube el monto, sin cambiar el plan', async () => {
  const { stripe, stateFromSubscription } = await import('../src/billing/stripe.js');
  const { mercadopago } = await import('../src/billing/mercadopago.js');
  const plan = { key: 'riverrun', name: 'Riverrun', description: '', price_cents: 250_000, currency: 'MXN', stripe_price_id: '', active: true, sort_order: 0, limits: {}, billing_interval: 'month' as const, social_accounts_included: 5, social_account_extra_cents: 12_000 };
  const sub = { account_id: '00000000-0000-0000-0000-000000000000', provider_subscription_id: 'sub_redes', social_extras: 0 } as any;
  fake.stripe.subs.sub_redes = stripeSub({ id: 'sub_redes', metadata: { account_id: '', plan_key: 'riverrun' } });
  const items = () => fake.stripe.subs.sub_redes.items.data.filter((i: any) => i.price.product === 'riverrun_red_extra');
  const lastUpdate = () => fake.stripe.requests.filter((r) => r.path === '/v1/subscriptions/sub_redes' && r.method === 'POST').at(-1)!;
  await stripe.setExtras(sub, plan, { social: 2, team: false });
  assert.deepEqual(items().map((i: any) => [i.quantity, i.price.unit_amount, i.price.currency, i.price.recurring.interval]), [[2, 13_920, 'mxn', 'month']]);
  assert.equal(lastUpdate().body.get('proration_behavior'), 'none', 'se cobra desde el siguiente periodo');
  // Con el concepto de redes antes, el plan sigue saliendo del concepto del plan.
  fake.stripe.subs.sub_redes.items.data.reverse();
  assert.equal(stateFromSubscription(fake.stripe.subs.sub_redes, [plan as any]).planKey, 'riverrun');
  await stripe.setExtras(sub, plan, { social: 3, team: false });
  assert.deepEqual(items().map((i: any) => i.quantity), [3], 'cambia la cantidad del mismo concepto');
  const sent = fake.stripe.requests.length;
  await stripe.setExtras(sub, plan, { social: 3, team: false });
  assert.equal(fake.stripe.requests.filter((r) => r.method === 'POST').length, fake.stripe.requests.slice(0, sent).filter((r) => r.method === 'POST').length, 'sin cambio no se toca la suscripción');
  // Un concepto duplicado o con un precio viejo se quita en el mismo cambio.
  fake.stripe.subs.sub_redes.items.data.push({ id: 'si_viejo', quantity: 1, price: { product: 'riverrun_red_extra', unit_amount: 9_999, currency: 'mxn', recurring: { interval: 'month' } } });
  await stripe.setExtras(sub, plan, { social: 3, team: false });
  assert.deepEqual(items().map((i: any) => [i.quantity, i.price.unit_amount]), [[3, 13_920]]);
  await stripe.setExtras(sub, plan, { social: 0, team: false });
  assert.deepEqual(items(), [], 'sin redes extra se quita el concepto');
  assert.equal(fake.stripe.subs.sub_redes.items.data.length, 1, 'el concepto del plan sigue');

  // Mercado Pago: parte de lo que se cobra hoy, así quien aceptó un precio anterior lo conserva (PAY-28).
  const mpPut = () => fake.mp.requests.filter((r) => r.method === 'PUT' && r.path === '/preapproval/pre_redes').at(-1)!.body;
  fake.mp.preapprovals.pre_redes = { id: 'pre_redes', status: 'authorized', external_reference: 'x:riverrun', auto_recurring: { transaction_amount: 2900, currency_id: 'MXN', frequency: 1, frequency_type: 'months' } };
  const mpSub = { ...sub, provider_subscription_id: 'pre_redes' };
  await mercadopago.setExtras(mpSub, plan, { social: 2, team: false });
  assert.deepEqual(mpPut(), { auto_recurring: { transaction_amount: 3178.4, currency_id: 'MXN' } });
  await mercadopago.setExtras({ ...mpSub, social_extras: 2 }, plan, { social: 0, team: false });
  assert.deepEqual(mpPut(), { auto_recurring: { transaction_amount: 2900, currency_id: 'MXN' } });
  fake.mp.preapprovals.pre_redes.auto_recurring.transaction_amount = 5800;
  await mercadopago.setExtras(mpSub, plan, { social: 1, team: false });
  assert.deepEqual(mpPut(), { auto_recurring: { transaction_amount: 5939.2, currency_id: 'MXN' } }, 'el precio aceptado de 5,800 se queda');
});

t('Equipo de agentes: Stripe lo cobra en su propio concepto y Mercado Pago lo suma al monto, junto a las redes extra', async () => {
  const { stripe, stateFromSubscription } = await import('../src/billing/stripe.js');
  const { mercadopago } = await import('../src/billing/mercadopago.js');
  const plan = { key: 'riverrun', name: 'Riverrun', description: '', price_cents: 250_000, currency: 'MXN', stripe_price_id: '', active: true, sort_order: 0, limits: {}, billing_interval: 'month' as const,
    social_accounts_included: 5, social_account_extra_cents: 12_000, team_addon_cents: 120_000, team_ai_usd_per_month: 15 };
  const sub = { account_id: '00000000-0000-0000-0000-000000000000', provider_subscription_id: 'sub_equipo', social_extras: 0 } as any;
  fake.stripe.subs.sub_equipo = stripeSub({ id: 'sub_equipo', metadata: { account_id: '', plan_key: 'riverrun' } });
  const of = (product: string) => fake.stripe.subs.sub_equipo.items.data.filter((i: any) => i.price.product === product);
  await stripe.setExtras(sub, plan, { social: 2, team: true });
  assert.deepEqual(of('riverrun_equipo').map((i: any) => [i.quantity, i.price.unit_amount, i.price.currency]), [[1, 139_200, 'mxn']], '1,200 + IVA');
  assert.deepEqual(of('riverrun_red_extra').map((i: any) => i.quantity), [2]);
  const update = fake.stripe.requests.filter((r) => r.path === '/v1/subscriptions/sub_equipo' && r.method === 'POST').at(-1)!;
  assert.equal(update.body.get('proration_behavior'), 'none', 'se cobra desde el siguiente periodo');
  // El plan sigue saliendo de su propio concepto aunque el del Equipo venga primero.
  fake.stripe.subs.sub_equipo.items.data.reverse();
  assert.equal(stateFromSubscription(fake.stripe.subs.sub_equipo, [plan as any]).planKey, 'riverrun');
  await stripe.setExtras(sub, plan, { social: 2, team: false });
  assert.deepEqual(of('riverrun_equipo'), [], 'apagado: se quita el concepto');
  assert.deepEqual(of('riverrun_red_extra').map((i: any) => i.quantity), [2], 'las redes extra no se tocan');

  // Mercado Pago: lo que se cobra hoy, menos lo que ya se cobraba aparte, más lo nuevo.
  const mpPut = () => fake.mp.requests.filter((r) => r.method === 'PUT' && r.path === '/preapproval/pre_equipo').at(-1)!.body;
  fake.mp.preapprovals.pre_equipo = { id: 'pre_equipo', status: 'authorized', external_reference: 'x:riverrun', auto_recurring: { transaction_amount: 2900, currency_id: 'MXN', frequency: 1, frequency_type: 'months' } };
  const mpSub = { ...sub, provider_subscription_id: 'pre_equipo' };
  await mercadopago.setExtras(mpSub, plan, { social: 0, team: true });
  assert.deepEqual(mpPut(), { auto_recurring: { transaction_amount: 4292, currency_id: 'MXN' } }, '2,900 + 1,392');
  fake.mp.preapprovals.pre_equipo.auto_recurring.transaction_amount = 4292;
  await mercadopago.setExtras({ ...mpSub, team_addon_billed: true }, plan, { social: 1, team: true });
  assert.deepEqual(mpPut(), { auto_recurring: { transaction_amount: 4431.2, currency_id: 'MXN' } }, 'más una red extra');
  fake.mp.preapprovals.pre_equipo.auto_recurring.transaction_amount = 4431.2;
  await mercadopago.setExtras({ ...mpSub, social_extras: 1, team_addon_billed: true }, plan, { social: 1, team: false });
  assert.deepEqual(mpPut(), { auto_recurring: { transaction_amount: 3039.2, currency_id: 'MXN' } }, 'sin el Equipo');
});

t('de Stripe a Mercado Pago: el fin de la suscripción vieja (o su cobro fallido) no pisa la nueva ni pausa la cuenta', async () => {
  const { enforceAccess } = await import('../src/billing/service.js');
  const a = await leavingStripe('cambio1@salon.mx', 'sub_cambio1', 'pre_cambio1');
  Object.assign(fake.mp.preapprovals.pre_cambio1, { status: 'authorized', next_payment_date: periodEnd.toISOString() });
  assert.equal((await mpHook('subscription_preapproval', 'pre_cambio1')).statusCode, 200);
  assert.equal((await subOf(a.accountId)).provider_subscription_id, 'pre_cambio1');

  const old = fake.stripe.subs.sub_cambio1;
  const ended = Math.floor(Date.now() / 1000) - 60;
  for (const [status, type] of [['past_due', 'customer.subscription.updated'], ['canceled', 'customer.subscription.deleted']]) {
    Object.assign(old, { status, current_period_end: ended });
    assert.equal((await stripeHook(type, old)).statusCode, 200);
    await enforceAccess();
    const sub = await subOf(a.accountId);
    assert.deepEqual([sub.provider, sub.provider_subscription_id, sub.status], ['mercadopago', 'pre_cambio1', 'active'], status);
    assert.equal(await accountStatus(a.accountId), 'active', status);
  }
  assert.ok(!outbox.some((m) => m.to === 'cambio1@salon.mx' && m.subject === 'Tu suscripción se canceló'), 'no se avisa una cancelación que no es de su plan');
  // El fin de la suscripción vigente sí cuenta.
  Object.assign(fake.mp.preapprovals.pre_cambio1, { status: 'cancelled', next_payment_date: new Date(Date.now() - DAY).toISOString() });
  assert.equal((await mpHook('subscription_preapproval', 'pre_cambio1')).statusCode, 200);
  assert.equal((await subOf(a.accountId)).status, 'canceled');
  assert.notEqual(await accountStatus(a.accountId), 'active');
});

t('de Stripe a Mercado Pago: un pago abierto y abandonado no quita el periodo que ya pagó en Stripe', async () => {
  const { enforceAccess } = await import('../src/billing/service.js');
  const a = await leavingStripe('cambio2@salon.mx', 'sub_cambio2', 'pre_cambio2');
  for (const status of ['pending', 'cancelled']) {
    fake.mp.preapprovals.pre_cambio2.status = status;
    assert.equal((await mpHook('subscription_preapproval', 'pre_cambio2')).statusCode, 200);
    await enforceAccess();
    const sub = await subOf(a.accountId);
    assert.deepEqual([sub.provider, sub.provider_subscription_id, sub.status, sub.cancel_at_period_end], ['stripe', 'sub_cambio2', 'active', true], status);
    assert.equal(await accountStatus(a.accountId), 'active', status);
  }
});

t('ya cancelada pero con periodo pagado: un pago abandonado no lo recorta, y uno autorizado sí contrata', async () => {
  const { enforceAccess } = await import('../src/billing/service.js');
  const a = await paidMp('cambio3@cafe.mx', 'pro', 'pre_cambio3');
  fake.mp.preapprovals.pre_cambio3.status = 'cancelled';
  assert.equal((await mpHook('subscription_preapproval', 'pre_cambio3')).statusCode, 200);
  assert.equal((await subOf(a.accountId)).status, 'canceled');
  for (const status of ['pending', 'cancelled']) {
    fake.mp.preapprovals.pre_cambio3b = { id: 'pre_cambio3b', status, external_reference: `${a.accountId}:pro`, payer_id: 7 };
    assert.equal((await mpHook('subscription_preapproval', 'pre_cambio3b')).statusCode, 200);
    await enforceAccess();
    const sub = await subOf(a.accountId);
    assert.deepEqual([sub.provider_subscription_id, sub.status, sub.current_period_end?.getTime()], ['pre_cambio3', 'canceled', periodEnd.getTime()], status);
    assert.equal(await accountStatus(a.accountId), 'active', status);
  }
  fake.mp.preapprovals.pre_cambio3c = { id: 'pre_cambio3c', status: 'authorized', external_reference: `${a.accountId}:pro`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  assert.equal((await mpHook('subscription_preapproval', 'pre_cambio3c')).statusCode, 200);
  const sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider_subscription_id, sub.status], ['pre_cambio3c', 'active']);
});

t('de Stripe a Mercado Pago: un aviso de la vieja, que aún no termina, no pisa la nueva aunque también se haya cancelado', async () => {
  const a = await leavingStripe('cambio4@salon.mx', 'sub_cambio4', 'pre_cambio4');
  Object.assign(fake.mp.preapprovals.pre_cambio4, { status: 'authorized', next_payment_date: new Date(Date.now() + 90 * DAY).toISOString() });
  assert.equal((await mpHook('subscription_preapproval', 'pre_cambio4')).statusCode, 200);
  assert.equal((await a.api('POST', '/api/billing/cancel', {})).statusCode, 200);
  const old = fake.stripe.subs.sub_cambio4;
  assert.deepEqual([old.status, old.cancel_at_period_end], ['active', true]);
  // Antes y después de que Mercado Pago confirme la cancelación.
  for (const status of ['active', 'canceled']) {
    assert.equal((await stripeHook('customer.subscription.updated', old)).statusCode, 200);
    const sub = await subOf(a.accountId);
    assert.deepEqual([sub.provider, sub.provider_subscription_id, sub.status], ['mercadopago', 'pre_cambio4', status]);
    assert.equal((await mpHook('subscription_preapproval', 'pre_cambio4')).statusCode, 200);
  }
});

t('abrir el pago con otro proveedor tras cancelar no mezcla el proveedor nuevo con la suscripción anterior', async () => {
  const a = await paidStripe('cambio5@salon.mx', 'pro', 'sub_cambio5');
  Object.assign(fake.stripe.subs.sub_cambio5, { status: 'canceled' });
  assert.equal((await stripeHook('customer.subscription.deleted', fake.stripe.subs.sub_cambio5)).statusCode, 200);
  fake.mp.nextId = 'pre_cambio5';
  const co = await a.api('POST', '/api/billing/checkout', { plan: 'pro', provider: 'mercadopago' });
  assert.equal(co.statusCode, 200, co.body);
  let sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider, sub.provider_subscription_id, sub.checkout_provider], ['stripe', 'sub_cambio5', 'mercadopago']);
  fake.mp.preapprovals.pre_cambio5 = { id: 'pre_cambio5', status: 'authorized', external_reference: `${a.accountId}:pro`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  assert.equal((await a.api('POST', '/api/billing/confirm')).json().confirmed, true);
  sub = await subOf(a.accountId);
  assert.deepEqual([sub.provider, sub.provider_subscription_id, sub.status], ['mercadopago', 'pre_cambio5', 'active']);
});

/* ---------- El plan asignado a mano dura hasta que el dueño contrata de verdad (PAY-8) ---------- */

const assign = async (id: string, plan: string) => {
  const r = await h.authed('PUT', `/api/accounts/${id}`, { plan });
  assert.equal(r.statusCode, 200, r.body);
};
const planSource = async (id: string) => {
  const a = (await pool.query(`SELECT plan, plan_source FROM accounts WHERE id = $1`, [id])).rows[0];
  return [a.plan, a.plan_source];
};
/** Lo que llega con cada renovación: el estado de la suscripción, sin cambios. */
const renew = async (state: any, now?: Date) => (await import('../src/billing/service.js')).applyState(state, now);
const stripeState = async (subId: string) => {
  const { listPlans, providers } = await import('../src/billing/service.js');
  return providers.stripe.subscriptionState(subId, await listPlans(true), new Date());
};

t('plan a mano: abrir un pago que falla o se abandona no lo quita, y la renovación lo conserva', async () => {
  const a = await paidStripe('mano1@salon.mx', 'basico', 'sub_mano1');
  await assign(a.accountId, 'pro');
  // Ya tiene plan activo: contratar otro se rechaza.
  assert.equal((await a.api('POST', '/api/billing/checkout', { plan: 'basico', provider: 'stripe' })).statusCode, 409);
  assert.deepEqual(await planSource(a.accountId), ['pro', 'manual']);
  // Con la baja programada sí se puede abrir otro pago: primero falla el proveedor y luego se abre y se abandona.
  await pool.query(`UPDATE subscriptions SET cancel_at_period_end = true WHERE account_id = $1`, [a.accountId]);
  fake.stripe.fail = true;
  try {
    assert.equal((await a.api('POST', '/api/billing/checkout', { plan: 'basico', provider: 'stripe' })).statusCode, 502);
  } finally {
    fake.stripe.fail = false;
  }
  const open = await a.api('POST', '/api/billing/checkout', { plan: 'basico', provider: 'stripe' });
  assert.equal(open.statusCode, 200, open.body);
  assert.deepEqual(await planSource(a.accountId), ['pro', 'manual']);
  await renew(await stripeState('sub_mano1'));
  assert.deepEqual(await planSource(a.accountId), ['pro', 'manual'], 'la renovación no le quita sus límites');
});

t('plan a mano: un cambio de plan rechazado (no cabe, o el cobro falla) no lo quita; uno cobrado sí', async () => {
  const a = await paidStripe('mano2@salon.mx', 'basico', 'sub_mano2');
  await assign(a.accountId, 'chico');
  fake.stripe.fail = true;
  try {
    assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 502);
  } finally {
    fake.stripe.fail = false;
  }
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual']);
  await renew(await stripeState('sub_mano2'));
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual']);
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(await planSource(a.accountId), ['pro', 'provider'], 'el dueño pagó su cambio: manda la suscripción');
});

t('plan a mano: contratar y pagar pone el plan contratado; si el superadmin lo asigna con el pago abierto, se conserva', async () => {
  const pay = async (email: string, subId: string, late: boolean) => {
    const a = await signup(email, 'basico', 'stripe');
    if (!late) {
      await assign(a.accountId, 'pro');
      const again = await a.api('POST', '/api/billing/checkout', { plan: 'basico', provider: 'stripe' });
      assert.equal(again.statusCode, 200, again.body);
      assert.deepEqual(await planSource(a.accountId), ['pro', 'manual'], 'todavía no paga');
    } else await assign(a.accountId, 'pro');
    fake.stripe.subs[subId] = stripeSub({ id: subId, customer: `cus_${subId}`, metadata: { account_id: a.accountId, plan_key: 'basico' }, items: { data: [{ id: `si_${subId}`, price: { id: 'price_basico', product: 'riverrun_basico' } }] } });
    Object.assign(fake.stripe.sessions[a.checkout.split('/').pop()!], { status: 'complete', subscription: subId });
    assert.equal((await a.api('POST', '/api/billing/confirm')).json().confirmed, true);
    return planSource(a.accountId);
  };
  assert.deepEqual(await pay('mano3@salon.mx', 'sub_mano3', false), ['basico', 'provider']);
  assert.deepEqual(await pay('mano4@salon.mx', 'sub_mano4', true), ['pro', 'manual'], 'lo último que se decidió fue el plan a mano');
});

t('plan a mano: pasar de anual a mensual espera al fin del año; hasta entonces se conserva', async () => {
  const a = await paidStripe('mano5@salon.mx', 'anual', 'sub_mano5');
  await assign(a.accountId, 'chico');
  const r = await a.api('POST', '/api/billing/change', { plan: 'pro' });
  assert.equal(r.statusCode, 200, r.body);
  const state = await stripeState('sub_mano5');
  await renew(state);
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual']);
  await renew({ ...state, planKey: 'pro' });
  assert.deepEqual(await planSource(a.accountId), ['pro', 'provider'], 'empezó el plan que eligió');
});

t('plan a mano con Mercado Pago: cambiar la tarjeta lo conserva; cambiar de plan lo quita al autorizarse o cobrarse', async () => {
  const a = await paidMp('mano6@salon.mx', 'pro', 'pre_mano6');
  await assign(a.accountId, 'chico');
  const authorize = async (id: string, plan: string, amount: number) => {
    fake.mp.preapprovals[id] = { id, status: 'authorized', external_reference: `${a.accountId}:${plan}`, payer_id: 7, next_payment_date: periodEnd.toISOString(), auto_recurring: { transaction_amount: amount, currency_id: 'MXN' } };
    assert.equal((await mpHook('subscription_preapproval', id)).statusCode, 200);
  };
  fake.mp.nextId = 'pre_mano6b';
  const card = await a.api('POST', '/api/billing/payment-method');
  assert.equal(card.statusCode, 200, card.body);
  await authorize('pre_mano6b', 'pro', 578.84);
  assert.equal((await subOf(a.accountId)).provider_subscription_id, 'pre_mano6b');
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual'], 'solo cambió la tarjeta');
  // Subir de plan: el nuevo espera su cobro, y el plan a mano también.
  const up = await a.api('POST', '/api/billing/change', { plan: 'pro2' });
  assert.equal(up.statusCode, 200, up.body);
  await authorize('pre_mano6b', 'pro2', 1042.84);
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual']);
  const { promotePendingPlan } = await import('../src/billing/service.js');
  await promotePendingPlan(a.accountId, 'mercadopago', { subscriptionId: 'pre_mano6b', paidAt: new Date(Date.now() + 1000), totalCents: 104284, currency: 'MXN' } as any);
  assert.deepEqual(await planSource(a.accountId), ['pro2', 'provider']);
});

t('plan a mano: la prueba con tarjeta que el dueño contrata también pone su plan', async () => {
  const a = await signup('mano7@salon.mx', 'basico', 'stripe');
  await assign(a.accountId, 'pro');
  await pool.query(`UPDATE accounts SET status = 'paused', pause_reason = 'card' WHERE id = $1`, [a.accountId]);
  await pool.query(`UPDATE subscriptions SET owner_plan_key = 'basico' WHERE account_id = $1`, [a.accountId]);
  await renew({ provider: 'stripe', subscriptionId: 'sub_mano7', customerId: 'cus_mano7', status: 'active', planKey: 'basico', accountId: a.accountId,
    periodEnd, cancelAtPeriodEnd: false, trialEnd: periodEnd, cardKey: 'huella_mano7' });
  assert.equal((await pool.query(`SELECT status FROM accounts WHERE id = $1`, [a.accountId])).rows[0].status, 'trial');
  assert.deepEqual(await planSource(a.accountId), ['basico', 'provider']);
});

t('plan a mano: si Stripe no respondió pero sí cambió el plan, su aviso pone el plan que el dueño pagó', async () => {
  const a = await paidStripe('mano8@salon.mx', 'basico', 'sub_mano8');
  await assign(a.accountId, 'chico');
  const { providers } = await import('../src/billing/service.js');
  const { ProviderError } = await import('../src/billing/types.js');
  const real = providers.stripe.changePlan;
  providers.stripe.changePlan = async () => { throw new ProviderError('Stripe no respondió a tiempo'); };
  try {
    assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro' })).statusCode, 502);
  } finally {
    providers.stripe.changePlan = real;
  }
  const state = await stripeState('sub_mano8');
  await renew(state);
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual'], 'sin cambio en Stripe, se conserva');
  await renew({ ...state, planKey: 'pro' });
  assert.deepEqual(await planSource(a.accountId), ['pro', 'provider']);
});

t('plan a mano: si el superadmin lo asigna con un cambio ya programado en Mercado Pago, el cobro no lo quita y se le avisa', async () => {
  const a = await paidMp('mano9@salon.mx', 'pro', 'pre_mano9');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro2' })).statusCode, 200);
  await assign(a.accountId, 'chico');
  const before = await superNotices('Plan distinto en la suscripción');
  const { promotePendingPlan } = await import('../src/billing/service.js');
  await promotePendingPlan(a.accountId, 'mercadopago', { subscriptionId: 'pre_mano9', paidAt: new Date(Date.now() + 1000), totalCents: 104284, currency: 'MXN' } as any);
  assert.equal((await subOf(a.accountId)).plan_key, 'pro2');
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual']);
  assert.equal(await superNotices('Plan distinto en la suscripción'), before + 1);
});

t('plan a mano con Mercado Pago: abrir y abandonar otro plan no hace que se cobre la subida sin darla', async () => {
  const { promotePendingPlan } = await import('../src/billing/service.js');
  const charge = (id: string, subId: string, cents: number, wait = 1000) => promotePendingPlan(id, 'mercadopago', { subscriptionId: subId, paidAt: new Date(Date.now() + wait), totalCents: cents, currency: 'MXN' } as any);
  const open = async (email: string, preId: string) => {
    const a = await paidMp(email, 'pro', preId);
    await assign(a.accountId, 'chico');
    assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro2' })).statusCode, 200);
    fake.mp.nextId = `${preId}b`;
    const page = await a.api('POST', '/api/billing/change', { plan: 'anual' });
    assert.equal(page.statusCode, 200, page.body);
    assert.ok(page.json().url, 'abre la página de pago');
    return a;
  };
  // Se abandona: llega el cobro de lo que sí había pedido.
  const a = await open('mano20@salon.mx', 'pre_mano20');
  await charge(a.accountId, 'pre_mano20', 104284);
  assert.deepEqual(await planSource(a.accountId), ['pro2', 'provider']);
  // Se termina: vale el último que eligió, desde que se autoriza.
  const b = await open('mano21@salon.mx', 'pre_mano21');
  fake.mp.preapprovals.pre_mano21b = { id: 'pre_mano21b', status: 'authorized', external_reference: `${b.accountId}:anual`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
  assert.equal((await mpHook('subscription_preapproval', 'pre_mano21b')).statusCode, 200);
  assert.deepEqual(await planSource(b.accountId), ['anual', 'provider']);
  // Si el superadministrador asigna otro plan después, se conserva el suyo.
  const c = await open('mano22@salon.mx', 'pre_mano22');
  await assign(c.accountId, 'chico');
  await assign(c.accountId, 'basico');
  await charge(c.accountId, 'pre_mano22', 104284);
  assert.deepEqual(await planSource(c.accountId), ['basico', 'manual']);
});

t('plan a mano con Mercado Pago: terminar la página de un plan más caro, con otro cambio programado, lo da al cobrarse', async () => {
  const { promotePendingPlan } = await import('../src/billing/service.js');
  const a = await paidMp('mano23@salon.mx', 'pro', 'pre_mano23');
  await assign(a.accountId, 'chico');
  assert.equal((await a.api('POST', '/api/billing/change', { plan: 'pro2' })).statusCode, 200);
  await pool.query(`UPDATE plans SET price_cents = 1500000 WHERE key = 'anual'`);
  try {
    fake.mp.nextId = 'pre_mano23b';
    assert.equal((await a.api('POST', '/api/billing/change', { plan: 'anual' })).statusCode, 200);
    fake.mp.preapprovals.pre_mano23b = { id: 'pre_mano23b', status: 'authorized', external_reference: `${a.accountId}:anual`, payer_id: 7, next_payment_date: periodEnd.toISOString() };
    assert.equal((await mpHook('subscription_preapproval', 'pre_mano23b')).statusCode, 200);
    assert.equal((await subOf(a.accountId)).pending_plan_key, 'anual');
    await promotePendingPlan(a.accountId, 'mercadopago', { subscriptionId: 'pre_mano23b', paidAt: new Date(Date.now() + 1000), totalCents: 1740000, currency: 'MXN' } as any);
    assert.deepEqual(await planSource(a.accountId), ['anual', 'provider']);
  } finally {
    await pool.query(`UPDATE plans SET price_cents = 499000 WHERE key = 'anual'`);
  }
});

t('plan a mano: dos clics para pasar de anual a mensual programan un solo cambio y no olvidan que lo eligió el dueño', async () => {
  const a = await paidStripe('mano10@salon.mx', 'anual', 'sub_mano10');
  await assign(a.accountId, 'chico');
  const { providers } = await import('../src/billing/service.js');
  const real = providers.stripe.schedulePlanChange!;
  // El primero tarda en Stripe: el segundo ya leyó la suscripción y espera su turno.
  providers.stripe.schedulePlanChange = async (...args) => {
    await new Promise((r) => setTimeout(r, 500));
    return real.apply(providers.stripe, args);
  };
  try {
    const both = await Promise.all([1, 2].map(() => a.api('POST', '/api/billing/change', { plan: 'pro' })));
    assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 409], both.map((r) => r.body).join(' '));
  } finally {
    providers.stripe.schedulePlanChange = real;
  }
  assert.equal((await subOf(a.accountId)).pending_plan_key, 'pro');
  const state = await stripeState('sub_mano10');
  await renew(state);
  assert.deepEqual(await planSource(a.accountId), ['chico', 'manual']);
  await renew({ ...state, planKey: 'pro' });
  assert.deepEqual(await planSource(a.accountId), ['pro', 'provider'], 'empezó el plan que eligió');
});
