/**
 * Las cifras de cada cliente para la cuenta maestra (pantalla «Clientes»): todos los perfiles en una sola consulta.
 * Los periodos son días completos en la zona horaria de cada negocio y las definiciones son las de sus Reportes
 * (`analytics.ts`) y las de Panorama, para que el mismo cliente no muestre dos números distintos.
 */
import { accountSettings } from '../automation/types.js';
import { query } from '../db.js';
import { WON_STAGE_SQL } from '../panorama/issues.js';

/** Días de cada periodo, contando hoy. */
const RANGE_DAYS = { today: 1, '7': 7, '30': 30, '90': 90 } as const;
export type ClientRange = keyof typeof RANGE_DAYS;
export const CLIENT_RANGES = ['today', '7', '30', '90'] as const satisfies readonly ClientRange[];

export interface ClientStats {
  id: string;
  /** Conversaciones nuevas en el periodo y en el anterior (para la variación). */
  conversations: number;
  conversations_prev: number;
  /** Mensajes que contestó el agente. */
  replies: number;
  appointments: number;
  quotes: number;
  quotes_accepted: number;
  sales: number;
  /** Lo vendido, por moneda y sin convertir. */
  sales_amounts: { currency: string; amount: number }[];
  /** Chats que esperan a una persona en este momento (no depende del periodo). */
  waiting: number;
  ai_cost_usd: number;
}

/** SQL: la conversación `c` no es una prueba del simulador. */
const REAL_SQL = `EXISTS (SELECT 1 FROM channels ch WHERE ch.id = c.channel_id AND ch.type <> 'playground')`;

export async function clientStats(range: ClientRange): Promise<ClientStats[]> {
  const accounts = await query<{ id: string; settings: unknown }>('SELECT id, settings FROM accounts');
  return query<ClientStats>(
    `WITH b AS (
       SELECT x.id, timezone(x.tz, (d.today - ($3::int - 1))::timestamp) AS from_at, timezone(x.tz, (d.today + 1)::timestamp) AS to_at,
              timezone(x.tz, (d.today - (2 * $3::int - 1))::timestamp) AS prev_from
         FROM unnest($1::uuid[], $2::text[]) AS x(id, tz)
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE x.tz)::date AS today) d
     )
     SELECT b.id, conv.conversations, conv.conversations_prev, msg.replies, appt.appointments, q.quotes, q.quotes_accepted,
            sale.sales, sale.sales_amounts, wait.waiting, ai.ai_cost_usd
       FROM b
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE c.created_at >= b.from_at)::int AS conversations, count(*) FILTER (WHERE c.created_at < b.from_at)::int AS conversations_prev
          FROM conversations c WHERE c.account_id = b.id AND c.created_at >= b.prev_from AND c.created_at < b.to_at AND ${REAL_SQL}) conv
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS replies FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.account_id = b.id AND m.direction = 'out' AND m.sender = 'bot' AND m.status = 'ok' AND m.created_at >= b.from_at AND m.created_at < b.to_at AND ${REAL_SQL}) msg
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS appointments FROM appointments a WHERE a.account_id = b.id AND a.starts_at >= b.from_at AND a.starts_at < b.to_at) appt
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS quotes, count(*) FILTER (WHERE status = 'accepted')::int AS quotes_accepted
          FROM quotes WHERE account_id = b.id AND status IN ('sent', 'accepted', 'expired') AND created_at >= b.from_at AND created_at < b.to_at) q
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(w.n), 0)::int AS sales,
               coalesce(json_agg(json_build_object('currency', w.currency, 'amount', w.amount) ORDER BY w.currency) FILTER (WHERE w.amount > 0), '[]'::json) AS sales_amounts
          FROM (SELECT upper(coalesce(p.currency, '')) AS currency, count(*) AS n, sum(greatest(pc.value, 0)) AS amount
                  FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
                 WHERE pc.account_id = b.id AND pc.stage_entered_at >= b.from_at AND pc.stage_entered_at < b.to_at AND ${WON_STAGE_SQL}
                 GROUP BY 1) w) sale
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS waiting FROM conversations c WHERE c.account_id = b.id AND c.status = 'human' AND ${REAL_SQL}) wait
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(r.cost_usd), 0)::float AS ai_cost_usd FROM ai_runs r WHERE r.account_id = b.id AND r.created_at >= b.from_at AND r.created_at < b.to_at) ai`,
    [accounts.map((a) => a.id), accounts.map((a) => accountSettings(a.settings).timezone), RANGE_DAYS[range]],
  );
}
