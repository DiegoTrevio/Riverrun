/**
 * Vista del superadmin sobre el Equipo de agentes en todas las cuentas (solo lectura): si tienen el complemento o
 * acceso por otra razón, cuántos agentes encendidos, lo que gastó el equipo en IA este mes, el precio del complemento
 * y el margen. El gasto es en USD y el precio en la moneda del plan: para el margen en pesos se usa el tipo de cambio
 * del último cobro en dólares que lo tenga (el mismo que va a las facturas); sin ninguno, se muestran las dos monedas
 * sin convertir.
 */
import { query, queryOne } from '../db.js';
import { teamAccess } from './access.js';

export interface TeamOverviewRow {
  account_id: string;
  name: string;
  status: string;
  addon: boolean;
  access: string | null;
  agents_on: number;
  spend_usd: number;
  addon_cents: number;
  currency: string | null;
  /** Precio del complemento (sin IVA) menos el gasto del mes, en la moneda del plan; null si no se pudo convertir. */
  margin_cents: number | null;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export async function teamOverview(): Promise<{ rows: TeamOverviewRow[]; mxn_per_usd: number | null; rate_from: string | null }> {
  const rate = await queryOne<{ rate: string; paid_at: Date }>(
    `SELECT exchange_rate AS rate, paid_at FROM billing_payments WHERE upper(currency) = 'USD' AND exchange_rate IS NOT NULL ORDER BY paid_at DESC LIMIT 1`,
  );
  const mxnPerUsd = rate ? Number(rate.rate) : null;
  // Solo las cuentas que tocan al equipo: con agentes encendidos, con el complemento, con excepción o con gasto este mes.
  const rows = await query<{ id: string; name: string; status: string; team_addon: boolean | null; agents_on: number; spend: number; cents: number | null; currency: string | null }>(
    `SELECT a.id, a.name, a.status, s.team_addon,
       (SELECT count(*)::int FROM team_agents t WHERE t.account_id = a.id AND t.enabled) AS agents_on,
       (SELECT coalesce(sum(r.cost_usd), 0)::float8 FROM team_runs r WHERE r.account_id = a.id AND r.started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS spend,
       p.team_addon_cents AS cents, p.currency
     FROM accounts a
     LEFT JOIN subscriptions s ON s.account_id = a.id
     LEFT JOIN plans p ON p.key = coalesce(s.plan_key, a.plan)
     WHERE a.team_override OR coalesce(s.team_addon, false)
        OR EXISTS (SELECT 1 FROM team_agents t WHERE t.account_id = a.id AND t.enabled)
        OR EXISTS (SELECT 1 FROM team_runs r WHERE r.account_id = a.id AND r.started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
     ORDER BY spend DESC, a.name
     LIMIT 500`,
  );
  const out: TeamOverviewRow[] = [];
  for (const r of rows) {
    const access = await teamAccess(r.id);
    const addon = access.addon;
    const cents = addon ? Number(r.cents ?? 0) : 0;
    const spend = Number(r.spend);
    const cur = (r.currency ?? '').toUpperCase();
    // El gasto en la moneda del precio: en USD tal cual; en pesos, con el tipo de cambio del último cobro en dólares.
    const spendCents = cur === 'USD' ? spend * 100 : cur === 'MXN' && mxnPerUsd ? spend * mxnPerUsd * 100 : null;
    out.push({
      account_id: r.id, name: r.name, status: r.status, addon, access: access.reason, agents_on: r.agents_on, spend_usd: round4(spend),
      addon_cents: cents, currency: r.currency, margin_cents: addon && spendCents !== null ? Math.round(cents - spendCents) : null,
    });
  }
  return { rows: out, mxn_per_usd: mxnPerUsd, rate_from: rate ? new Date(rate.paid_at).toISOString() : null };
}
