/**
 * Dinero del módulo Contenido. Cada trabajo del motor aparta su peor caso (`worst_usd`) en `ai_spend` (kind
 * 'creative'), con el mismo candado por cuenta que las llamadas de IA (`ai-budget:<cuenta>`), y respeta:
 *   1. el complemento: la cuenta debe tenerlo encendido (`accounts.creative_enabled`) y su tope del mes
 *      (`creative_monthly_usd`, null = sin tope propio) cuenta solo lo de Contenido;
 *   2. el presupuesto de IA del negocio (límite del mes, del día y por modelo `motor-creativo`);
 *   3. el tope de IA de la plataforma (plan, prueba o excepción).
 * Al terminar se liquida con lo que cobró el motor, nunca más de lo apartado; lo demás vuelve al presupuesto.
 */
import type { PoolClient } from 'pg';
import { HttpError } from '../access.js';
import { AiBudgetBlocked, BudgetSettings, normalize, notice, platformAiCap } from '../ai/budget.js';
import { query, queryOne, withTransaction } from '../db.js';

export const SPEND_KIND = 'creative';
export const SPEND_MODEL = 'motor-creativo';
const EPS = 0.000001;
const MONTH = `date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

export const ADDON_DISABLED = 'Contenido es un complemento de pago y no está activo en tu cuenta. Escríbenos para activarlo.';
export const ADDON_LIMIT = 'Llegaste al tope de gasto de Contenido de este mes. Escríbenos si necesitas ampliarlo.';

export interface AddonStatus {
  enabled: boolean;
  monthly_usd: number | null;
  /** Gastado y apartado este mes en Contenido (USD). */
  used_usd: number;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export async function addonStatus(accountId: string): Promise<AddonStatus> {
  const row = await queryOne<{ creative_enabled: boolean; creative_monthly_usd: string | null; used: number }>(
    `SELECT a.creative_enabled, a.creative_monthly_usd,
       coalesce((SELECT sum(coalesce(s.charged_usd, s.reserved_usd)) FROM ai_spend s WHERE s.account_id = a.id AND s.kind = $2 AND s.state <> 'rejected' AND s.created_at >= ${MONTH}), 0)::float8 AS used
     FROM accounts a WHERE a.id = $1`,
    [accountId, SPEND_KIND],
  );
  return { enabled: !!row?.creative_enabled, monthly_usd: row?.creative_monthly_usd == null ? null : Number(row.creative_monthly_usd), used_usd: round6(Number(row?.used ?? 0)) };
}

export async function assertAddonEnabled(accountId: string): Promise<void> {
  const row = await queryOne<{ creative_enabled: boolean }>(`SELECT creative_enabled FROM accounts WHERE id = $1`, [accountId]);
  if (!row?.creative_enabled) throw new HttpError(402, ADDON_DISABLED, undefined, { code: 'creative_disabled' });
}

export async function setAddon(accountId: string, o: { enabled?: boolean; monthly_usd?: number | null }): Promise<void> {
  await query(
    `UPDATE accounts SET creative_enabled = coalesce($2, creative_enabled), creative_monthly_usd = CASE WHEN $3 THEN $4::numeric ELSE creative_monthly_usd END WHERE id = $1`,
    [accountId, o.enabled ?? null, o.monthly_usd !== undefined, o.monthly_usd ?? null],
  );
}

async function usedSince(client: PoolClient, accountId: string, period: 'month' | 'day', o: { kind?: string; model?: string } = {}) {
  const r = (await client.query(
    `SELECT coalesce(sum(coalesce(charged_usd, reserved_usd)), 0)::float8 AS used,
       count(*) FILTER (WHERE charged_usd IS NULL AND reserved_usd IS NULL AND state <> 'rejected')::int AS unknown
     FROM ai_spend WHERE account_id = $1 AND state <> 'rejected' AND created_at >= date_trunc($2, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       AND ($3::text IS NULL OR kind = $3) AND ($4::text IS NULL OR $4 = ANY(models))`,
    [accountId, period, o.kind ?? null, o.model ?? null],
  )).rows[0];
  return { used: Number(r.used), unknown: Number(r.unknown) };
}

/**
 * Aparta `amount` USD dentro de la transacción de quien llama (que crea el trabajo en la misma transacción: si algo
 * falla, no queda ni el trabajo ni la reserva). Devuelve el id de la reserva, o null si el trabajo es gratis.
 * Lanza 402 `creative_disabled`/`creative_limit` o `AiBudgetBlocked` (presupuesto del negocio o tope de la plataforma).
 */
export async function reserveCreative(client: PoolClient, accountId: string, amount: number, quote: Record<string, unknown>): Promise<string | null> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ai-budget:${accountId}`]);
  const acc = (await client.query(`SELECT creative_enabled, creative_monthly_usd FROM accounts WHERE id = $1`, [accountId])).rows[0];
  if (!acc?.creative_enabled) throw new HttpError(402, ADDON_DISABLED, undefined, { code: 'creative_disabled' });
  if (!(amount > 0)) return null;
  if (acc.creative_monthly_usd !== null) {
    const { used } = await usedSince(client, accountId, 'month', { kind: SPEND_KIND });
    if (used + amount > Number(acc.creative_monthly_usd) + EPS) throw new HttpError(402, ADDON_LIMIT, undefined, { code: 'creative_limit', limit_usd: Number(acc.creative_monthly_usd), used_usd: round6(used) });
  }
  const row = (await client.query('SELECT revision, settings FROM ai_budget_settings WHERE account_id = $1', [accountId])).rows[0];
  const policy = BudgetSettings.parse(row?.settings ?? {});
  const caps = [
    ...(policy.monthly_usd !== null ? [{ period: 'month' as const, limit: policy.monthly_usd, model: undefined }] : []),
    ...(policy.daily_usd !== null ? [{ period: 'day' as const, limit: policy.daily_usd, model: undefined }] : []),
    ...policy.models.filter((m) => normalize(m.model) === SPEND_MODEL).map((m) => ({ period: m.period, limit: m.limit_usd, model: SPEND_MODEL })),
  ];
  for (const cap of caps) {
    const { used, unknown } = await usedSince(client, accountId, cap.period, { model: cap.model });
    if (unknown > 0) throw new AiBudgetBlocked('unresolved_cost');
    if (used + amount > cap.limit + EPS) throw new AiBudgetBlocked('budget_exhausted');
  }
  const platform = await platformAiCap(accountId, client);
  if (platform !== null) {
    const { used, unknown } = await usedSince(client, accountId, 'month');
    if (unknown > 0) throw new AiBudgetBlocked('unresolved_cost');
    if (used + amount > platform + EPS) throw new AiBudgetBlocked('platform_cap');
  }
  const inserted = (await client.query(
    `INSERT INTO ai_spend (account_id, kind, models, state, reserved_usd, cost_source, policy_revision, quote) VALUES ($1, $2, $3, 'reserved', $4, 'unknown', $5, $6) RETURNING id`,
    [accountId, SPEND_KIND, [SPEND_MODEL], amount, row?.revision ?? 0, JSON.stringify(quote)],
  )).rows[0];
  return inserted.id as string;
}

/** Avisa a los administradores cuando una reserva se bloqueó por presupuesto (una vez al día por motivo). */
export async function noticeBlocked(accountId: string, e: unknown): Promise<void> {
  if (e instanceof AiBudgetBlocked) await notice(accountId, e.code);
}

/**
 * Liquida la reserva con lo que el motor cobró: se cobra `min(spent, apartado)` y lo demás vuelve al presupuesto.
 * Idempotente: una reserva ya liquidada no cambia (devuelve lo que ya se cobró). Sin reserva (trabajo gratis), 0.
 */
export async function settleCreative(accountId: string, spendId: string | null, spent: number): Promise<number> {
  if (!spendId) return 0;
  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ai-budget:${accountId}`]);
    const cur = (await client.query(`SELECT state, reserved_usd, charged_usd, cost_source FROM ai_spend WHERE id = $1 AND account_id = $2 FOR UPDATE`, [spendId, accountId])).rows[0];
    if (!cur) return 0;
    // Ya liquidada, o confirmada a mano por la plataforma en Consumo de IA: un sondeo tardío no la cambia.
    if (!['reserved', 'uncertain'].includes(cur.state) || cur.cost_source === 'confirmed') return Number(cur.charged_usd ?? 0);
    const charged = round6(Math.min(Math.max(0, Number.isFinite(spent) ? spent : 0), Number(cur.reserved_usd ?? 0)));
    await client.query(`UPDATE ai_spend SET state = 'settled', charged_usd = $2, cost_source = 'reported', finished_at = now() WHERE id = $1`, [spendId, charged]);
    return charged;
  });
}

/** El motor nunca recibió el trabajo (lo rechazó de entrada): la reserva se descarta completa. */
export async function rejectCreative(spendId: string | null): Promise<void> {
  if (!spendId) return;
  await query(`UPDATE ai_spend SET state = 'rejected', charged_usd = 0, cost_source = 'unknown', finished_at = now() WHERE id = $1 AND state IN ('reserved', 'uncertain')`, [spendId]);
}
