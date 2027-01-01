/**
 * Lo que un plan cobra aparte: redes extra y el Equipo de agentes. Aquí solo se calcula; ajustar la suscripción en el
 * proveedor es de `social-extras.ts` y del cambio de plan (`service.ts`).
 */
import { query } from '../db.js';
import { chargeCents, extraChargeCents, teamChargeCents } from './tax.js';
import type { Extras, Plan, Subscription } from './types.js';

export type ExtrasPlan = Pick<Plan, 'price_cents' | 'currency' | 'social_accounts_included' | 'social_account_extra_cents'> & Partial<Pick<Plan, 'team_addon_cents'>>;

/** Redes conectadas que el plan cobra aparte. */
export function socialExtras(plan: ExtrasPlan, connected: number): number {
  if (!(Number(plan.social_account_extra_cents) > 0)) return 0;
  return Math.max(0, connected - Number(plan.social_accounts_included ?? 0));
}

/** Cobro de un periodo: el plan más sus redes extra y, si está encendido, el Equipo de agentes; todo con IVA. */
export const chargeWithExtras = (plan: ExtrasPlan, extras: number, team = false): number =>
  chargeCents(plan) + extras * extraChargeCents(plan) + (team ? teamChargeCents({ currency: plan.currency, team_addon_cents: plan.team_addon_cents ?? 0 }) : 0);

/** El plan ofrece el Equipo de agentes como complemento (tiene precio). */
export const offersTeam = (plan: Pick<Plan, 'team_addon_cents'> | null | undefined): boolean => Number(plan?.team_addon_cents ?? 0) > 0;

/** Redes que cuentan: todas las que no se han desconectado (también las que piden reconectar: Zernio las sigue cobrando). */
export const connectedSql = `(SELECT count(*)::int FROM social_accounts s WHERE s.account_id = x.account_id AND s.via = 'zernio' AND s.status <> 'disconnected')`;

type Rows = (sql: string, params: unknown[]) => Promise<{ n: number }[]>;

/** Lo que `plan` debe cobrar aparte a la cuenta con lo que tiene hoy. Dentro de una transacción, `run` consulta con su conexión. */
export async function wantedExtras(sub: Pick<Subscription, 'account_id' | 'team_addon'>, plan: Plan, run: Rows = query): Promise<Extras & { connected: number }> {
  const [row] = await run(`SELECT ${connectedSql} AS n FROM (SELECT $1::uuid AS account_id) x`, [sub.account_id]);
  const connected = Number(row?.n ?? 0);
  // Un plan sin precio para el Equipo no lo cobra aunque el dueño lo haya pedido antes de un cambio de plan.
  return { connected, social: socialExtras(plan, connected), team: !!sub.team_addon && offersTeam(plan) };
}
