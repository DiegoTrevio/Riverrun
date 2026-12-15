/**
 * Quién puede tener encendido el Equipo de agentes. Es un complemento de pago (src/billing/social-extras.ts ›
 * setTeamAddon), así que una cuenta lo puede usar solo si:
 * - el superadmin lo habilitó para ella (`accounts.team_override`), sin cobro;
 * - está en prueba: lo prueba con el tope de IA de prueba (sin la IA extra del complemento);
 * - pagó el complemento y su suscripción sigue vigente (activa o con un cobro pendiente);
 * - es una cuenta activada a mano, sin plan ni suscripción (como hoy: sin cobro de por medio).
 * Las rutas lo revisan al encender un agente y el runner antes de cada turno; si se pierde el acceso, los agentes se
 * quedan encendidos pero no corren (y al apagar el complemento se apagan, sin borrar su memoria ni sus tareas).
 */
import type pg from 'pg';
import { queryOne } from '../db.js';

export type TeamAccessReason = 'override' | 'trial' | 'addon' | 'sin_plan';
export interface TeamAccess {
  allowed: boolean;
  reason: TeamAccessReason | null;
  /** Por qué no (para el panel y el historial); vacío si se puede. */
  message: string;
  /** El complemento está pedido en la suscripción (aunque la cuenta tenga acceso por otra razón). */
  addon: boolean;
}

export const NO_ACCESS_MESSAGE = 'El Equipo de agentes es un complemento: enciéndelo en «Equipo de agentes» para usar a los agentes.';

export async function teamAccess(accountId: string, client?: pg.PoolClient): Promise<TeamAccess> {
  const sql = `SELECT a.status, a.plan, a.team_override, s.team_addon, s.status AS sub_status, s.provider_subscription_id AS sub_id
    FROM accounts a LEFT JOIN subscriptions s ON s.account_id = a.id WHERE a.id = $1`;
  const r = client ? (await client.query(sql, [accountId])).rows[0] : await queryOne<any>(sql, [accountId]);
  if (!r) return { allowed: false, reason: null, message: 'No existe la cuenta.', addon: false };
  const live = ['active', 'past_due'].includes(r.sub_status ?? '');
  const addon = !!r.team_addon && live;
  const ok = (reason: TeamAccessReason): TeamAccess => ({ allowed: true, reason, message: '', addon });
  if (r.team_override) return ok('override');
  if (addon) return ok('addon');
  if (r.status === 'trial') return ok('trial');
  if (r.status === 'active' && !r.plan && !(live && r.sub_id)) return ok('sin_plan');
  return { allowed: false, reason: null, message: NO_ACCESS_MESSAGE, addon };
}
