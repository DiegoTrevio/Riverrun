/**
 * Redes extra: un plan con `social_account_extra_cents` incluye `social_accounts_included` redes de Zernio sin límite y
 * cobra cada red conectada de más en su siguiente cobro (el plan único: 5 incluidas, 120 MXN + IVA o 7 USD cada extra).
 * Cuando cambia el número, se ajusta la suscripción en el proveedor y se avisa a los administradores con el nuevo monto.
 * La revisión periódica (`syncAllSocialExtras`) recoge cualquier cambio, venga de donde venga la conexión. Las cuentas que
 * fallan se toman en orden al azar para que no detengan a las demás.
 *
 * El Equipo de agentes (complemento que el dueño enciende desde su panel, `setTeamAddon`) viaja por el mismo camino: es
 * otro concepto aparte en la misma suscripción, con el mismo candado, las mismas reglas de cuándo se ajusta y el mismo
 * aviso. `team_addon` es lo que pidió el dueño; `team_addon_billed`, lo que ya se cobra en el proveedor.
 */
import type pg from 'pg';
import { HttpError } from '../access.js';
import { query, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { money, providers, tell } from './service.js';
import { chargeCents, extraChargeCents, taxPercent, teamChargeCents } from './tax.js';
import type { Plan, Subscription } from './types.js';

type Client = pg.PoolClient;
type ExtrasPlan = Pick<Plan, 'price_cents' | 'currency' | 'social_accounts_included' | 'social_account_extra_cents'> & Partial<Pick<Plan, 'team_addon_cents'>>;

/** Redes conectadas que el plan cobra aparte. */
export function socialExtras(plan: ExtrasPlan, connected: number): number {
  if (!(Number(plan.social_account_extra_cents) > 0)) return 0;
  return Math.max(0, connected - Number(plan.social_accounts_included ?? 0));
}

/** Cobro de un periodo: el plan más sus redes extra y, si está encendido, el Equipo de agentes; todo con IVA. */
export const chargeWithExtras = (plan: ExtrasPlan, extras: number, team = false) =>
  chargeCents(plan) + extras * extraChargeCents(plan) + (team ? teamChargeCents({ currency: plan.currency, team_addon_cents: plan.team_addon_cents ?? 0 }) : 0);

/** El plan ofrece el Equipo de agentes como complemento (tiene precio). */
export const offersTeam = (plan: Pick<Plan, 'team_addon_cents'> | null | undefined) => Number(plan?.team_addon_cents ?? 0) > 0;

/** Redes que cuentan: todas las que no se han desconectado (también las que piden reconectar: Zernio las sigue cobrando). */
const connectedSql = `(SELECT count(*)::int FROM social_accounts s WHERE s.account_id = x.account_id AND s.status <> 'disconnected')`;

/** Lo que cambió en el cobro de una cuenta, para el registro y el aviso. */
interface Change { plan: Plan; connected: number; extras: number; before: number; team: boolean; teamBefore: boolean; provider: string }

/**
 * Con el candado ya tomado: compara lo que se debe cobrar aparte (redes extra y Equipo) con lo que ya se cobra y, si
 * difiere, ajusta el proveedor y lo anota. Si el proveedor falla, lanza y la transacción no anota nada.
 */
async function adjustLocked(client: Client, accountId: string): Promise<Change | null> {
  const sub = (await client.query<Subscription>(`SELECT * FROM subscriptions WHERE account_id = $1`, [accountId])).rows[0];
  if (!sub || !adjustable(sub)) return null;
  const plan = (await client.query<Plan>(`SELECT * FROM plans WHERE key = $1`, [sub.plan_key])).rows[0];
  if (!plan) return null;
  const connected = Number((await client.query<{ n: number }>(`SELECT ${connectedSql} AS n FROM (SELECT $1::uuid AS account_id) x`, [accountId])).rows[0]?.n ?? 0);
  const extras = socialExtras(plan, connected);
  const before = Number(sub.social_extras ?? 0);
  // Un plan sin precio para el Equipo no lo cobra aunque el dueño lo haya pedido antes de un cambio de plan.
  const team = !!sub.team_addon && offersTeam(plan);
  const teamBefore = !!sub.team_addon_billed;
  if (extras === before && team === teamBefore) return null;
  await providers[sub.provider].setExtras(sub, plan, { social: extras, team });
  await client.query(`UPDATE subscriptions SET social_extras = $2, team_addon_billed = $3, updated_at = now() WHERE account_id = $1`, [accountId, extras, team]);
  return { plan, connected, extras, before, team, teamBefore, provider: sub.provider };
}

/** El candado de cobro de la cuenta (el de applyState y changePlan): un cambio de plan o un aviso del proveedor no se cruza con este. */
async function lock(client: Client, accountId: string) {
  await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('billing-apply:' || $1))`, [accountId]);
}

/** Registra el cambio y avisa a los administradores con el nuevo monto mensual. */
async function announce(accountId: string, c: Change) {
  const { plan, connected, extras, before, team, teamBefore, provider } = c;
  const parts = [extras !== before ? `redes extra ${before} → ${extras}` : '', team !== teamBefore ? `Equipo ${team ? 'encendido' : 'apagado'}` : ''].filter(Boolean);
  await logEvent({ level: 'info', source: 'admin', message: `Cobro aparte (${provider}): ${parts.join(', ')}`, accountId });
  const included = Number(plan.social_accounts_included ?? 0);
  const iva = taxPercent(plan.currency) ? ' con IVA' : '';
  const each = `${money(extraChargeCents(plan), plan.currency)}${iva}`;
  const total = `${money(chargeWithExtras(plan, extras, team), plan.currency)}${iva}`;
  const teamPrice = `${money(teamChargeCents(plan), plan.currency)}${iva}`;
  const social = extras === before ? ''
    : extras > 0
      ? `Tienes ${connected} redes sociales conectadas y tu plan incluye ${included}. Cada red extra cuesta ${each} al mes.`
      : `Tienes ${connected} redes sociales conectadas, dentro de las ${included} que incluye tu plan.`;
  const teamLine = team === teamBefore ? ''
    : team ? `Encendiste el Equipo de agentes: cuesta ${teamPrice} al mes.` : 'Apagaste el Equipo de agentes: ya no se cobra.';
  const title = !teamLine ? 'Cambió el cobro de tus redes sociales' : !social ? 'Cambió el cobro del Equipo de agentes' : 'Cambió el cobro de tu plan';
  try {
    await tell(accountId, title, `${[social, teamLine].filter(Boolean).join(' ')} Desde tu siguiente cobro pagarás ${total} al mes.`);
  } catch (e: unknown) {
    // El cobro ya cambió: si el aviso falla, queda en el registro para que el superadmin lo vea.
    await logEvent({ level: 'error', source: 'system', message: `Cambió el cobro aparte (${parts.join(', ')}) pero no se pudo avisar: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500), accountId });
  }
}

/**
 * Ajusta el cobro aparte de una cuenta (redes extra y Equipo) si cambió. Devuelve si cambió algo. No hace nada sin
 * suscripción vigente, con un cambio de plan esperando su primer cobro en Mercado Pago (el monto ya lo fijó ese cambio),
 * con los cobros detenidos por una disputa o si no hay nada que cobrar aparte. Si el proveedor falla, no se anota: la
 * siguiente revisión lo intenta otra vez. Toma el candado de cobro de la cuenta (el de applyState) y vuelve a leer todo con él.
 */
export async function syncSocialExtras(accountId: string): Promise<boolean> {
  const changed = await withTransaction(async (client) => {
    await lock(client, accountId);
    return adjustLocked(client, accountId);
  });
  if (!changed) return false;
  await announce(accountId, changed);
  return true;
}

/**
 * El dueño enciende o apaga el Equipo de agentes como complemento de su suscripción. Encenderlo pide una suscripción
 * vigente que cobre sola y un plan que lo ofrezca; el ajuste al proveedor va en la misma transacción, así que si el
 * proveedor falla no queda encendido (la ruta lo convierte en un 502 con referencia). Apagarlo siempre se anota; el
 * cobro se ajusta si la suscripción se puede ajustar (si no, la revisión periódica lo hace en cuanto se pueda).
 * Devuelve si cambió el cobro.
 */
export async function setTeamAddon(accountId: string, on: boolean): Promise<boolean> {
  const changed = await withTransaction(async (client) => {
    await lock(client, accountId);
    const sub = (await client.query<Subscription>(`SELECT * FROM subscriptions WHERE account_id = $1`, [accountId])).rows[0];
    if (on) {
      const plan = sub ? (await client.query<Plan>(`SELECT * FROM plans WHERE key = $1`, [sub.plan_key])).rows[0] : undefined;
      const why = teamAddonBlocker(sub, plan);
      if (why) throw new HttpError(409, why);
    }
    if (!sub) return null;
    await client.query(`UPDATE subscriptions SET team_addon = $2, team_addon_changed_at = now(), updated_at = now() WHERE account_id = $1 AND team_addon <> $2`, [accountId, on]);
    return adjustLocked(client, accountId);
  });
  if (!changed) return false;
  await announce(accountId, changed);
  return true;
}

/**
 * Se ajusta una suscripción vigente que cobra sola: no una que se cancela al final del periodo, con los cobros detenidos
 * por una disputa, con un cambio de plan esperando su primer cobro (el monto ya lo fijó ese cambio) o vencida en Mercado
 * Pago (ahí cambiar el monto no cobra lo pendiente; se ajusta al volver a pagar).
 */
const adjustable = (s: Subscription) => !!s.provider_subscription_id && ['active', 'past_due'].includes(s.status) && !s.cancel_at_period_end
  && !s.collection_paused && !s.pending_plan_key && !(s.provider === 'mercadopago' && s.status === 'past_due');

/** Por qué no se puede encender el Equipo como complemento en esta suscripción (vacío si se puede). */
export function teamAddonBlocker(sub: Subscription | null | undefined, plan: Plan | null | undefined): string {
  if (!sub?.provider_subscription_id || !['active', 'past_due'].includes(sub.status)) return 'Para encender el Equipo de agentes necesitas un plan activo.';
  if (!offersTeam(plan)) return 'Tu plan no ofrece el Equipo de agentes.';
  if (sub.cancel_at_period_end) return 'Tu plan se cancela al final del periodo: reanúdalo para encender el Equipo de agentes.';
  if (sub.pending_plan_key) return 'Tienes un cambio de plan esperando su primer cobro: enciende el Equipo cuando se cobre.';
  if (!adjustable(sub)) return 'Tu plan tiene un cobro pendiente: ponte al corriente para encender el Equipo de agentes.';
  return '';
}

/** Revisa todas las cuentas cuyo cobro aparte (redes extra o Equipo) cambió. Devuelve cuántas ajustó. */
export async function syncAllSocialExtras(): Promise<number> {
  const rows = await query<{ account_id: string }>(
    `SELECT x.account_id FROM subscriptions x JOIN plans p ON p.key = x.plan_key
     WHERE (p.social_account_extra_cents > 0 OR x.social_extras > 0 OR x.team_addon OR x.team_addon_billed) AND x.provider_subscription_id <> '' AND x.status IN ('active', 'past_due')
       AND x.pending_plan_key = '' AND NOT x.collection_paused AND NOT x.cancel_at_period_end AND NOT (x.provider = 'mercadopago' AND x.status = 'past_due')
       AND ((CASE WHEN p.social_account_extra_cents > 0 THEN greatest(0, ${connectedSql} - p.social_accounts_included) ELSE 0 END) <> x.social_extras
            OR (x.team_addon AND p.team_addon_cents > 0) <> x.team_addon_billed)
     ORDER BY random() LIMIT 100`);
  let done = 0;
  for (const r of rows) {
    try {
      if (await syncSocialExtras(r.account_id)) done++;
    } catch (e: unknown) {
      await logEvent({ level: 'warn', source: 'system', message: `No se pudo ajustar el cobro aparte (redes extra o Equipo): ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`, accountId: r.account_id });
    }
  }
  return done;
}
