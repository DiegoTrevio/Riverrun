/**
 * Redes extra: el plan único incluye 5 redes de Zernio sin límite, y cada red conectada de más se suma al cobro mensual
 * (120 MXN + IVA, o 7 USD). Riverrun ajusta el monto de la suscripción en Stripe o Mercado Pago cuando cambia el número.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
const extras = await import('../src/billing/social-extras.js');
const { planItem } = await import('../src/billing/stripe.js');
const { singlePlans } = await import('../src/billing/single-plan.js');

const mx = { price_cents: 250_000, currency: 'MXN', social_accounts_included: 5, social_account_extra_cents: 12_000 };

test('las redes de más sobre las incluidas son las extra; un plan sin precio por red extra no cobra ninguna', () => {
  assert.equal(extras.socialExtras(mx, 7), 2);
  assert.equal(extras.socialExtras(mx, 5), 0);
  assert.equal(extras.socialExtras(mx, 0), 0);
  assert.equal(extras.socialExtras({ ...mx, social_account_extra_cents: 0 }, 9), 0);
});

test('el cobro mensual suma cada red extra con su IVA', () => {
  // 2,500 + IVA = 2,900; cada red extra 120 + IVA = 139.20.
  assert.equal(extras.chargeWithExtras(mx, 0), 290_000);
  assert.equal(extras.chargeWithExtras(mx, 2), 290_000 + 2 * 13_920);
  // En dólares no hay IVA.
  assert.equal(extras.chargeWithExtras({ price_cents: 14_900, currency: 'USD', social_accounts_included: 5, social_account_extra_cents: 700 }, 3), 14_900 + 2_100);
});

test('el plan único incluye 5 redes sin límite y cada extra cubre lo que cobra Zernio por red', () => {
  for (const p of singlePlans()) {
    assert.equal(p.limits.social_accounts, undefined, 'sin límite de redes');
    assert.equal(p.social_accounts_included, 5);
    // Zernio cobra hasta 6 USD por red conectada; con el dólar a 20 pesos, 120 MXN siguen siendo 6 USD.
    const usd = p.currency === 'USD' ? p.social_account_extra_cents / 100 : p.social_account_extra_cents / 100 / 20;
    assert.ok(usd >= 6, `${p.key}: la red extra cuesta ${usd} USD`);
  }
});

test('Stripe: el plan sale del concepto del plan aunque el de redes extra venga primero', () => {
  const items = [
    { id: 'si_redes', price: { product: 'riverrun_red_extra', unit_amount: 13_920 }, quantity: 2 },
    { id: 'si_plan', price: { product: 'riverrun_riverrun', unit_amount: 290_000 }, quantity: 1 },
  ];
  assert.equal(planItem(items)?.id, 'si_plan');
  assert.equal(planItem([items[1]])?.id, 'si_plan');
});

let h: Awaited<ReturnType<typeof createHarness>>;
before(async () => {
  if (ok) h = await createHarness();
});
after(async () => {
  if (h) await h.app.close();
  if (ok) await pool.end();
});

t('al conectar o quitar redes se ajusta el cobro una sola vez y se avisa al negocio', async () => {
  const { applySinglePlan } = await import('../src/billing/single-plan.js');
  const { providers } = await import('../src/billing/service.js');
  await applySinglePlan();
  const acc = (await h.addAccount({ name: 'Redes extra', admin: { name: 'Dueña', email: 'duena@redes.mx', password: 'Pz-181-Qx-381-Kv' } })).id;
  await pool.query(`UPDATE accounts SET plan = 'riverrun', status = 'active' WHERE id = $1`, [acc]);
  await pool.query(`DELETE FROM subscriptions WHERE account_id = $1`, [acc]);
  await pool.query(
    `INSERT INTO subscriptions (account_id, provider, provider_customer_id, provider_subscription_id, plan_key, status, current_period_end)
     VALUES ($1, 'mercadopago', 'cus_redes', 'pre_redes', 'riverrun', 'active', now() + interval '20 days')`, [acc]);
  const calls: number[] = [];
  const saved = providers.mercadopago.setSocialExtras;
  providers.mercadopago.setSocialExtras = async (_sub, _plan, n) => { calls.push(n); };
  try {
    const add = (i: number) => pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, profile_id, platform, status) VALUES ($1, $2, 'prof', 'instagram', 'active')`, [acc, `acc_redes_${i}`]);
    for (let i = 0; i < 5; i++) await add(i);
    assert.equal(await extras.syncSocialExtras(acc), false, 'con 5 redes no hay extra');
    await add(5); await add(6);
    assert.equal(await extras.syncSocialExtras(acc), true);
    assert.equal(await extras.syncSocialExtras(acc), false, 'no se repite si no cambió');
    assert.deepEqual(calls, [2]);
    assert.equal((await pool.query(`SELECT social_extras FROM subscriptions WHERE account_id = $1`, [acc])).rows[0].social_extras, 2);
    const note = (await pool.query(`SELECT title, body FROM notifications WHERE account_id = $1 AND title LIKE '%redes%' ORDER BY created_at DESC LIMIT 1`, [acc])).rows[0];
    assert.ok(note && /7 redes/.test(note.body) && /\$3,178\.40/.test(note.body), JSON.stringify(note));
    // La revisión periódica recoge lo que cambió por cualquier camino (aquí, quitar las dos de más).
    await pool.query(`UPDATE social_accounts SET status = 'disconnected' WHERE account_id = $1 AND zernio_account_id IN ('acc_redes_5', 'acc_redes_6')`, [acc]);
    assert.equal(await extras.syncAllSocialExtras(), 1);
    assert.deepEqual(calls, [2, 0]);
    // Un fallo del proveedor no da por hecho el cambio: se reintenta en la siguiente revisión.
    await add(7); await add(8); await add(9);
    providers.mercadopago.setSocialExtras = async () => { throw new Error('Mercado Pago no respondió'); };
    assert.equal(await extras.syncAllSocialExtras(), 0);
    assert.equal((await pool.query(`SELECT social_extras FROM subscriptions WHERE account_id = $1`, [acc])).rows[0].social_extras, 0);
    providers.mercadopago.setSocialExtras = async (_sub, _plan, n) => { calls.push(n); };
    // No se toca una suscripción con los cobros detenidos por una disputa, que se cancela, o vencida en Mercado Pago.
    for (const state of [`collection_paused = true`, `cancel_at_period_end = true`, `status = 'past_due', past_due_since = now()`]) {
      await pool.query(`UPDATE subscriptions SET ${state} WHERE account_id = $1`, [acc]);
      assert.equal(await extras.syncSocialExtras(acc), false, state);
      await pool.query(`UPDATE subscriptions SET collection_paused = false, cancel_at_period_end = false, status = 'active', past_due_since = NULL WHERE account_id = $1`, [acc]);
    }
    assert.deepEqual(calls, [2, 0]);
    assert.equal(await extras.syncSocialExtras(acc), true);
    assert.deepEqual(calls, [2, 0, 3]);
    // Una suscripción nueva en el proveedor (p. ej. cambio de forma de pago) empieza sin redes extra y se vuelven a sumar.
    const { applyState } = await import('../src/billing/service.js');
    await pool.query(`UPDATE subscriptions SET checkout_provider = 'mercadopago', checkout_ref = 'pre_redes2', checkout_at = now() WHERE account_id = $1`, [acc]);
    await applyState({ provider: 'mercadopago', accountId: acc, customerId: 'cus_redes', subscriptionId: 'pre_redes2', planKey: 'riverrun', status: 'active', periodEnd: new Date(Date.now() + 30 * 86400_000), cancelAtPeriodEnd: false } as any);
    assert.equal((await pool.query(`SELECT social_extras FROM subscriptions WHERE account_id = $1`, [acc])).rows[0].social_extras, 0);
    assert.equal(await extras.syncAllSocialExtras(), 1);
    assert.deepEqual(calls, [2, 0, 3, 3]);
  } finally {
    providers.mercadopago.setSocialExtras = saved;
  }
});
