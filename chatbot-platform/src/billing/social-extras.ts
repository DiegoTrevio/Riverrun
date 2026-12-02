/**
 * Redes extra: un plan con `social_account_extra_cents` incluye `social_accounts_included` redes de Zernio sin límite y
 * cobra cada red conectada de más en su siguiente cobro (el plan único: 5 incluidas, 120 MXN + IVA o 7 USD cada extra).
 * Cuando cambia el número, se ajusta la suscripción en el proveedor y se avisa a los administradores con el nuevo monto.
 * La revisión periódica (`syncAllSocialExtras`) recoge cualquier cambio, venga de donde venga la conexión. Las cuentas que
 * fallan se toman en orden al azar para que no detengan a las demás.
 */
import { query, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { money, providers, tell } from './service.js';
import { chargeCents, extraChargeCents, taxPercent } from './tax.js';
import type { Plan, Subscription } from './types.js';

type ExtrasPlan = Pick<Plan, 'price_cents' | 'currency' | 'social_accounts_included' | 'social_account_extra_cents'>;

/** Redes conectadas que el plan cobra aparte. */
export function socialExtras(plan: ExtrasPlan, connected: number): number {
  if (!(Number(plan.social_account_extra_cents) > 0)) return 0;
  return Math.max(0, connected - Number(plan.social_accounts_included ?? 0));
}

/** Cobro de un periodo: el plan más sus redes extra, todo con IVA. */
export const chargeWithExtras = (plan: ExtrasPlan, extras: number) => chargeCents(plan) + extras * extraChargeCents(plan);

/** Redes que cuentan: todas las que no se han desconectado (también las que piden reconectar: Zernio las sigue cobrando). */
const connectedSql = `(SELECT count(*)::int FROM social_accounts s WHERE s.account_id = x.account_id AND s.status <> 'disconnected')`;

/**
 * Ajusta el cobro de redes extra de una cuenta si cambió. Devuelve si cambió algo. No hace nada sin suscripción vigente,
 * con un cambio de plan esperando su primer cobro en Mercado Pago (el monto ya lo fijó ese cambio), con los cobros
 * detenidos por una disputa o si el plan no cobra redes extra. Si el proveedor falla, no se anota: la siguiente revisión
 * lo intenta otra vez. Toma el candado de cobro de la cuenta (el de applyState) y vuelve a leer todo con él.
 */
export async function syncSocialExtras(accountId: string): Promise<boolean> {
  const changed = await withTransaction(async (client) => {
    // El mismo candado que applyState y changePlan: un cambio de plan o un aviso del proveedor no se cruza con este.
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing-apply:' || $1))`, [accountId]);
    const sub = (await client.query<Subscription>(`SELECT * FROM subscriptions WHERE account_id = $1`, [accountId])).rows[0];
    if (!sub || !adjustable(sub)) return null;
    const plan = (await client.query<Plan>(`SELECT * FROM plans WHERE key = $1`, [sub.plan_key])).rows[0];
    if (!plan) return null;
    const connected = Number((await client.query<{ n: number }>(`SELECT ${connectedSql} AS n FROM (SELECT $1::uuid AS account_id) x`, [accountId])).rows[0]?.n ?? 0);
    const extras = socialExtras(plan, connected);
    const before = Number(sub.social_extras ?? 0);
    if (extras === before) return null;
    await providers[sub.provider].setSocialExtras(sub, plan, extras);
    await client.query(`UPDATE subscriptions SET social_extras = $2, updated_at = now() WHERE account_id = $1`, [accountId, extras]);
    return { plan, connected, extras, before, provider: sub.provider };
  });
  if (!changed) return false;
  const { plan, connected, extras, before, provider } = changed;
  await logEvent({ level: 'info', source: 'admin', message: `Redes extra (${provider}): ${before} → ${extras}`, accountId });
  const included = Number(plan.social_accounts_included ?? 0);
  const iva = taxPercent(plan.currency) ? ' con IVA' : '';
  const each = `${money(extraChargeCents(plan), plan.currency)}${iva}`;
  const total = `${money(chargeWithExtras(plan, extras), plan.currency)}${iva}`;
  try {
    await tell(accountId, 'Cambió el cobro de tus redes sociales',
      extras > 0
        ? `Tienes ${connected} redes sociales conectadas y tu plan incluye ${included}. Cada red extra cuesta ${each} al mes: desde tu siguiente cobro pagarás ${total} al mes.`
        : `Tienes ${connected} redes sociales conectadas, dentro de las ${included} que incluye tu plan. Desde tu siguiente cobro pagarás ${total} al mes.`);
  } catch (e: unknown) {
    // El cobro ya cambió: si el aviso falla, queda en el registro para que el superadmin lo vea.
    await logEvent({ level: 'error', source: 'system', message: `Cambió el cobro de redes extra (${before} → ${extras}) pero no se pudo avisar: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500), accountId });
  }
  return true;
}

/**
 * Se ajusta una suscripción vigente que cobra sola: no una que se cancela al final del periodo, con los cobros detenidos
 * por una disputa, con un cambio de plan esperando su primer cobro (el monto ya lo fijó ese cambio) o vencida en Mercado
 * Pago (ahí cambiar el monto no cobra lo pendiente; se ajusta al volver a pagar).
 */
const adjustable = (s: Subscription) => !!s.provider_subscription_id && ['active', 'past_due'].includes(s.status) && !s.cancel_at_period_end
  && !s.collection_paused && !s.pending_plan_key && !(s.provider === 'mercadopago' && s.status === 'past_due');

/** Revisa todas las cuentas cuyo número de redes extra cambió. Devuelve cuántas ajustó. */
export async function syncAllSocialExtras(): Promise<number> {
  const rows = await query<{ account_id: string }>(
    `SELECT x.account_id FROM subscriptions x JOIN plans p ON p.key = x.plan_key
     WHERE (p.social_account_extra_cents > 0 OR x.social_extras > 0) AND x.provider_subscription_id <> '' AND x.status IN ('active', 'past_due')
       AND x.pending_plan_key = '' AND NOT x.collection_paused AND NOT x.cancel_at_period_end AND NOT (x.provider = 'mercadopago' AND x.status = 'past_due')
       AND (CASE WHEN p.social_account_extra_cents > 0 THEN greatest(0, ${connectedSql} - p.social_accounts_included) ELSE 0 END) <> x.social_extras
     ORDER BY random() LIMIT 100`);
  let done = 0;
  for (const r of rows) {
    try {
      if (await syncSocialExtras(r.account_id)) done++;
    } catch (e: unknown) {
      await logEvent({ level: 'warn', source: 'system', message: `No se pudo ajustar el cobro de redes extra: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`, accountId: r.account_id });
    }
  }
  return done;
}
