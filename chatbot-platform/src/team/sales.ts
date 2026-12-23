/**
 * Ventas e interesados para el Vendedor de WhatsApp (agente de reglas, sin IA y sin mensajes a clientes).
 *
 * Venta: una tarjeta del embudo que entró a una columna «ganado» (la misma señal que usa el revisor de campañas,
 * src/ads/judge.ts › adResults). Se anota una sola vez por tarjeta en `team_sales`, con el anuncio de origen: el último
 * anuncio de Meta que trajo ese chat (ad_referrals) antes de ganarse y dentro de la ventana de cifras de anuncios
 * (AD_WINDOW_DAYS), y el borrador de Riverrun que lanzó ese anuncio.
 *
 * Interesado sin cierre: una tarjeta abierta que avanzó en el embudo (o tiene cotización), lleva 48 horas sin moverse y
 * el cliente no escribe hace 24 horas. Nunca uno que pidió que no le escribieran ni uno que ya atiende una persona.
 *
 * Todo es de la cuenta: cada consulta va por `account_id`.
 */
import { query } from '../db.js';
import { AD_WINDOW_DAYS } from '../ads/ads.js';

/** Ventas que anota el Vendedor por turno (las demás, en el siguiente). */
export const SALES_PER_RUN = 20;
/** Interesados que pasa a Seguimiento por turno. */
export const LEADS_PER_RUN = 5;
/** Hasta cuántos días atrás busca ventas nuevas (y nunca antes de que lo encendieran). */
export const SALES_LOOKBACK_DAYS = 7;

export interface SaleRow {
  id: string; account_id: string; card_id: string; conversation_id: string; value: string; currency: string; won_at: Date;
  platform_ad_id: string | null; draft_id: string | null; ad_name: string; task_id: string | null; judgment_id: string | null;
  measured_at: Date | null; recorded_at: Date;
}

const WON = `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.stages) = 'array' THEN p.stages ELSE '[]'::jsonb END) s
                      WHERE s->>'id' = pc.stage_id AND s->>'kind' = 'won')`;

/**
 * Anota las ventas nuevas (tarjetas que entraron a «ganado» desde `since`) con su anuncio de origen. Si dos turnos
 * corren a la vez, la tarjeta se anota una sola vez (índice único por tarjeta). Devuelve las que anotó en este turno.
 */
export async function recordSales(accountId: string, since: Date): Promise<SaleRow[]> {
  return query<SaleRow>(
    `WITH won AS (
       SELECT pc.id AS card_id, pc.conversation_id, greatest(pc.value, 0) AS value, upper(left(coalesce(p.currency, ''), 3)) AS currency,
              pc.stage_entered_at AS won_at
         FROM pipeline_cards pc
         JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
        WHERE pc.account_id = $1 AND pc.stage_entered_at >= $2 AND ${WON}
          AND NOT EXISTS (SELECT 1 FROM team_sales t WHERE t.card_id = pc.id)
        ORDER BY pc.stage_entered_at, pc.id
        LIMIT $3
     )
     INSERT INTO team_sales (account_id, card_id, conversation_id, value, currency, won_at, platform_ad_id, draft_id, ad_name)
     SELECT $1, w.card_id, w.conversation_id, w.value, w.currency, w.won_at, r.platform_ad_id, d.id, left(coalesce(d.name, r.headline, ''), 200)
       FROM won w
       -- Último toque: el anuncio más reciente que trajo el chat antes de ganarse (dentro de la ventana de anuncios).
       LEFT JOIN LATERAL (
         SELECT platform_ad_id, headline FROM ad_referrals r
          WHERE r.account_id = $1 AND r.conversation_id = w.conversation_id
            AND r.first_at <= w.won_at AND r.last_at >= w.won_at - make_interval(days => $4)
          ORDER BY r.last_at DESC LIMIT 1
       ) r ON true
       LEFT JOIN LATERAL (
         SELECT id, name FROM ad_whatsapp_drafts d
          WHERE d.account_id = $1 AND r.platform_ad_id IS NOT NULL AND (d.platform_ad_id = r.platform_ad_id OR r.platform_ad_id = ANY(d.platform_ad_ids))
          ORDER BY d.launched_at DESC NULLS LAST, d.created_at DESC LIMIT 1
       ) d ON true
     ON CONFLICT (card_id) DO NOTHING
     RETURNING id, account_id, card_id::text, conversation_id, value::text, currency, won_at, platform_ad_id, draft_id, ad_name, task_id,
               judgment_id::text, measured_at, recorded_at`,
    [accountId, since, SALES_PER_RUN, AD_WINDOW_DAYS],
  );
}

export interface Lead {
  card_id: string; conversation_id: string; stage: string; days: number; value: string; currency: string; platform_ad_id: string | null;
}

/** Interesados que dejaron de contestar sin comprar y que todavía no se le pasaron a Seguimiento. */
export async function staleLeads(accountId: string, limit = LEADS_PER_RUN): Promise<Lead[]> {
  return query<Lead>(
    `SELECT pc.id::text AS card_id, pc.conversation_id, left(coalesce(st.s->>'name', 'sin nombre'), 120) AS stage,
            floor(extract(epoch FROM now() - pc.stage_entered_at) / 86400)::int AS days,
            greatest(pc.value, 0)::text AS value, upper(left(coalesce(p.currency, ''), 3)) AS currency,
            (SELECT r.platform_ad_id FROM ad_referrals r WHERE r.account_id = $1 AND r.conversation_id = pc.conversation_id
              ORDER BY r.last_at DESC LIMIT 1) AS platform_ad_id
       FROM pipeline_cards pc
       JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
       JOIN LATERAL (
         SELECT e.s, e.ord FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.stages) = 'array' THEN p.stages ELSE '[]'::jsonb END) WITH ORDINALITY AS e(s, ord)
          WHERE e.s->>'id' = pc.stage_id
       ) st ON true
       JOIN conversations c ON c.id = pc.conversation_id AND c.account_id = pc.account_id
       LEFT JOIN contacts ct ON ct.id = c.contact_id AND ct.account_id = pc.account_id
      WHERE pc.account_id = $1 AND pc.closed_at IS NULL
        AND coalesce(st.s->>'kind', 'open') = 'open'
        -- Mostró interés: pasó de la primera columna o pidió cotización.
        AND (st.ord > 1 OR EXISTS (SELECT 1 FROM quotes q WHERE q.account_id = $1 AND q.conversation_id = pc.conversation_id))
        AND pc.stage_entered_at < now() - interval '48 hours'
        AND pc.created_at > now() - interval '30 days'
        AND c.last_message_at < now() - interval '24 hours'
        AND c.status <> 'human'
        AND NOT coalesce(ct.opted_out, false)
        AND NOT EXISTS (SELECT 1 FROM team_tasks t WHERE t.account_id = $1 AND t.kind = 'interesado_sin_cierre' AND t.payload->>'tarjeta_id' = pc.id::text)
      ORDER BY pc.value DESC, pc.stage_entered_at, pc.id
      LIMIT $2`,
    [accountId, limit],
  );
}
