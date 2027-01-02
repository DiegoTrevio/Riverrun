/**
 * Lo que no cuadra entre las partes de Riverrun, calculado al momento con datos reales (no guarda nada, no usa IA y no
 * cambia nada): anuncios y publicaciones de algo que ya no se vende, precios que cambiaron, ventas sin marcar en el
 * inventario y anuncios que traen chats sin nadie que conteste. Cada cosa lleva a dónde se arregla.
 */
import { query, queryOne } from '../db.js';
import { priceChanges } from '../team/price-alerts.js';
import { UNAVAILABLE_SQL, UNIT_OF_ASSET_SQL, type Unavailable } from './units.js';

export const ISSUE_KINDS = ['ads_no_answer', 'ad_unavailable', 'ad_price', 'post_unavailable', 'sale_not_marked'] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

export interface Issue {
  kind: IssueKind;
  /** El anuncio, la publicación o la unidad a la que se refiere (vacío si es de todo el negocio). */
  id: string;
  /** El nombre del anuncio o la primera línea de la publicación. */
  name: string;
  /** La unidad del inventario. */
  unit: string;
  why?: Unavailable;
  /** Precio con el que se publicó y el de hoy. */
  before?: string;
  now?: string;
  /** Cuándo sale la publicación programada, o cuándo se ganó la venta. */
  at?: string;
  count?: number;
  link: string;
}

const LIMIT = 50;
/** Ventas de hace más de esto ya no se preguntan. */
export const SALE_DAYS = 30;

export const WON_STAGE_SQL = `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.stages) = 'array' THEN p.stages ELSE '[]'::jsonb END) s
  WHERE s->>'id' = pc.stage_id AND s->>'kind' = 'won')`;

/** Anuncios publicados (gastando) de una unidad que ya no se ofrece. `itemIds`: solo de esas unidades. */
export async function adsOfUnavailable(accountId: string, itemIds?: string[]): Promise<Issue[]> {
  const rows = await query<{ id: string; name: string; unit: string; why: Unavailable }>(
    `SELECT * FROM (
       SELECT d.id::text, d.name, coalesce(pi.name, cp.title) AS unit, ${UNAVAILABLE_SQL} AS why, d.launched_at
         FROM ad_whatsapp_drafts d
         JOIN creative_assets a ON a.id = d.asset_id AND a.account_id = d.account_id
         ${UNIT_OF_ASSET_SQL}
        WHERE d.account_id = $1 AND d.status = 'launched' AND ($2::text[] IS NULL OR cp.source_ref = ANY($2))) x
      WHERE why IS NOT NULL ORDER BY launched_at DESC NULLS LAST, id LIMIT ${LIMIT}`, [accountId, itemIds ?? null]);
  return rows.map((r) => ({ kind: 'ad_unavailable', id: r.id, name: r.name, unit: r.unit, why: r.why, link: '#/anuncios?tab=whatsapp' }));
}

/** Publicaciones programadas con una pieza de una unidad que ya no se ofrece. */
export async function postsOfUnavailable(accountId: string, itemIds?: string[]): Promise<Issue[]> {
  const rows = await query<{ id: string; text: string; unit: string; why: Unavailable; at: Date }>(
    `SELECT * FROM (
       SELECT DISTINCT ON (sp.id) sp.id::text, sp.text, coalesce(pi.name, cp.title) AS unit, ${UNAVAILABLE_SQL} AS why, sp.scheduled_for AS at
         FROM social_publications sp
         JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sp.media) = 'array' THEN sp.media ELSE '[]'::jsonb END) m ON true
         JOIN creative_assets a ON a.id::text = m->>'asset_id' AND a.account_id = sp.account_id
         ${UNIT_OF_ASSET_SQL}
        WHERE sp.account_id = $1 AND sp.status = 'programada' AND ($2::text[] IS NULL OR cp.source_ref = ANY($2))
          AND ${UNAVAILABLE_SQL} IS NOT NULL
        ORDER BY sp.id, pi.name) x
      ORDER BY at, id LIMIT ${LIMIT}`, [accountId, itemIds ?? null]);
  return rows.map((r) => ({
    kind: 'post_unavailable', id: r.id, name: firstLine(r.text), unit: r.unit, why: r.why, at: r.at ? new Date(r.at).toISOString() : undefined, link: `#/publicaciones/${r.id}`,
  }));
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim())?.trim() ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/**
 * Ventas ganadas cuya unidad sigue «disponible». La unidad sale de la cotización del chat (enviada, aprobada o aceptada, aunque ya haya vencido,
 * con una sola unidad: con varias no se sabe cuál se vendió). Solo unidades únicas (con ubicación o enlace de su ficha):
 * lo que se vende por pieza muchas veces no se marca vendido. Si se volvió a poner disponible después de la venta, no.
 */
export async function salesNotMarked(accountId: string): Promise<Issue[]> {
  const rows = await query<{ id: string; unit: string; at: Date }>(
    `SELECT pi.id::text, pi.name AS unit, max(pc.stage_entered_at) AS at
       FROM pipeline_cards pc
       JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
       JOIN LATERAL (
         SELECT min(l.price_item_id::text) AS item_id FROM quotes q JOIN quote_lines l ON l.quote_id = q.id
          WHERE q.account_id = pc.account_id AND q.conversation_id = pc.conversation_id AND q.status IN ('approved', 'sent', 'accepted', 'expired')
            AND q.created_at BETWEEN pc.created_at - interval '1 day' AND pc.stage_entered_at
            AND EXISTS (SELECT 1 FROM price_items u WHERE u.id = l.price_item_id AND u.account_id = pc.account_id AND (u.location <> '' OR u.listing_url <> ''))
         HAVING count(DISTINCT l.price_item_id) = 1
       ) q ON true
       JOIN price_items pi ON pi.id::text = q.item_id AND pi.account_id = pc.account_id
      WHERE pc.account_id = $1 AND pc.stage_entered_at > now() - make_interval(days => $2) AND ${WON_STAGE_SQL}
        AND pi.active AND pi.status = 'available' AND (pi.status_changed_at IS NULL OR pi.status_changed_at < pc.stage_entered_at)
      GROUP BY pi.id, pi.name ORDER BY at DESC, pi.id LIMIT ${LIMIT}`, [accountId, SALE_DAYS]);
  return rows.map((r) => ({ kind: 'sale_not_marked', id: r.id, name: '', unit: r.unit, at: new Date(r.at).toISOString(), link: '#/cotizaciones/precios' }));
}

/** Dónde se contesta un chat que abre un anuncio: el canal propio (`type`) o el de la red social conectada (`platform`). */
const CHAT_PLACES = {
  whatsapp: { type: 'whatsapp', platform: 'whatsapp' }, messenger: { type: 'messenger', platform: 'facebook' }, instagram: { type: 'instagram', platform: 'instagram' },
} as const;
export type ChatPlace = keyof typeof CHAT_PLACES;

/** Hay un agente encendido contestando ahí: responde a quien escribe (también desde un anuncio). */
export async function answersOn(accountId: string, place: ChatPlace): Promise<boolean> {
  const { type, platform } = CHAT_PLACES[place];
  const r = await queryOne<{ live: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM channels c JOIN chatbots b ON b.id = c.chatbot_id AND b.account_id = c.account_id
                     WHERE c.account_id = $1 AND c.active AND b.active
                       AND ((c.type = $2 AND (c.connection_state = 'open' OR (c.type <> 'whatsapp' AND c.connection_state IS DISTINCT FROM 'close')))
                         OR (c.type = 'zernio' AND c.config->>'platform' = $3 AND coalesce(c.config->>'account_id', '') <> '' AND c.connection_state IS DISTINCT FROM 'close'))) AS live`,
    [accountId, type, platform]);
  return !!r?.live;
}
export const answersWhatsapp = (accountId: string) => answersOn(accountId, 'whatsapp');

/** Anuncios gastando para abrir un chat que ningún agente encendido contesta (los que llevan a una página web no cuentan). */
export async function adsWithoutAnswer(accountId: string): Promise<Issue[]> {
  const rows = await query<{ destination: ChatPlace; ads: number }>(
    `SELECT destination, count(*)::int AS ads FROM ad_whatsapp_drafts
      WHERE account_id = $1 AND status = 'launched' AND destination <> 'web' AND (ends_on IS NULL OR ends_on >= current_date - 1) GROUP BY destination`, [accountId]);
  let ads = 0;
  for (const r of rows) if (!(await answersOn(accountId, r.destination))) ads += r.ads;
  if (!ads) return [];
  return [{ kind: 'ads_no_answer', id: '', name: '', unit: '', count: ads, link: '#/agentes' }];
}

/** Todo lo que no cuadra, lo que cuesta dinero primero. */
export async function listIssues(accountId: string): Promise<Issue[]> {
  const [noAnswer, ads, prices, posts, sales] = await Promise.all([
    adsWithoutAnswer(accountId), adsOfUnavailable(accountId), priceChanges(accountId), postsOfUnavailable(accountId), salesNotMarked(accountId),
  ]);
  const gone = new Set(ads.map((a) => a.id));
  return [
    ...noAnswer, ...ads,
    ...prices.filter((p) => !gone.has(p.draft_id)).map((p): Issue => ({ kind: 'ad_price', id: p.draft_id, name: p.name, unit: p.item, before: p.antes, now: p.ahora, link: '#/anuncios?tab=whatsapp' })),
    ...posts, ...sales,
  ];
}
