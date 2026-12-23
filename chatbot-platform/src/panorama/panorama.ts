/**
 * Panorama: el negocio completo en una vista, del inventario a la venta. Junta (solo lee) las cifras de los últimos 30
 * días de cada etapa, todo lo que espera a una persona, lo que no cuadra entre las partes y el recorrido de cada
 * producto: sus piezas, anuncios, publicaciones, chats, cotizaciones y ventas.
 */
import { query, queryOne } from '../db.js';
import { pendingApprovals, pendingLearning } from '../team/digest.js';
import { listIssues, WON_STAGE_SQL } from './issues.js';
import { UNAVAILABLE_SQL } from './units.js';

export const PANORAMA_DAYS = 30;
const PRODUCTS = 20;
/** SQL: sin las pruebas del simulador, como en la bandeja y los reportes. */
const REAL_CHAT_SQL = ` AND EXISTS (SELECT 1 FROM channels ch WHERE ch.id = conversations.channel_id AND ch.type <> 'playground')`;

export const PENDING_KINDS = ['personas', 'equipo', 'copiloto', 'aprendizaje', 'avisos', 'anuncios', 'cotizaciones', 'cobros', 'publicaciones'] as const;
export type PendingKind = (typeof PENDING_KINDS)[number];
/** Algo que espera a una persona. `thread_id`: la conversación del Copiloto donde se aprueba. */
export interface Pending { kind: PendingKind; count: number; name: string; link: string; thread_id?: string }

/** Todo lo que espera a una persona, en un solo lugar. Las propuestas del Copiloto son privadas: solo las de `userId`. */
export async function pendingWork(accountId: string, userId: string): Promise<Pending[]> {
  const [team, own, learning, n] = await Promise.all([
    pendingApprovals(accountId),
    query<{ thread_id: string; title: string; count: number }>(
      `SELECT ca.thread_id::text, t.title, count(*)::int AS count
         FROM copilot_actions ca JOIN copilot_threads t ON t.id = ca.thread_id AND t.account_id = ca.account_id
        WHERE ca.account_id = $1 AND t.user_id = $2 AND ca.risk <> 'read' AND ca.status = 'proposed' AND (ca.expires_at IS NULL OR ca.expires_at > now())
          AND NOT EXISTS (SELECT 1 FROM team_agents a WHERE a.account_id = ca.account_id AND a.thread_id = ca.thread_id)
        GROUP BY ca.thread_id, t.title ORDER BY max(ca.created_at) DESC LIMIT 20`, [accountId, userId]),
    pendingLearning(accountId),
    queryOne<Record<'personas' | 'avisos' | 'anuncios' | 'cotizaciones' | 'cobros' | 'publicaciones', number>>(
      `SELECT (SELECT count(*)::int FROM conversations WHERE account_id = $1 AND status = 'human'${REAL_CHAT_SQL}) AS personas,
              (SELECT count(*)::int FROM seller_notices WHERE account_id = $1 AND status = 'propuesto') AS avisos,
              (SELECT count(*)::int FROM ad_whatsapp_drafts WHERE account_id = $1 AND status = 'checked' AND checked_version = version) AS anuncios,
              (SELECT count(*)::int FROM quotes WHERE account_id = $1 AND status = 'pending_approval') AS cotizaciones,
              (SELECT count(*)::int FROM receivables WHERE account_id = $1 AND status = 'pending' AND approved_at IS NULL) AS cobros,
              (SELECT count(*)::int FROM social_publications WHERE account_id = $1 AND status = 'borrador') AS publicaciones`, [accountId]),
  ]);
  const one = (kind: PendingKind, count: number | undefined, link: string): Pending[] => (count ? [{ kind, count, name: '', link }] : []);
  return [
    ...one('personas', n?.personas, '#/conversations?status=human'),
    ...team.map((t): Pending => ({ kind: 'equipo', count: t.count, name: t.title, link: '#/equipo?aprobar=1', thread_id: t.thread_id })),
    ...own.map((t): Pending => ({ kind: 'copiloto', count: t.count, name: t.title, link: '', thread_id: t.thread_id })),
    ...one('anuncios', n?.anuncios, '#/anuncios?tab=whatsapp'),
    ...one('cotizaciones', n?.cotizaciones, '#/cotizaciones/historial'),
    ...one('cobros', n?.cobros, '#/cobros'),
    ...one('publicaciones', n?.publicaciones, '#/publicaciones'),
    ...one('avisos', n?.avisos, '#/equipo'),
    ...one('aprendizaje', learning.lessons + learning.levels, '#/equipo'),
  ];
}

export interface Stages {
  inventory: { available: number; reserved: number; sold: number };
  content: { pieces: number; working: number };
  reach: { ads: number; published: number; scheduled: number };
  chats: { total: number; from_ads: number };
  quotes: { sent: number; accepted: number };
  sales: { count: number; from_ads: number; amounts: { currency: string; amount: number }[] };
}

/** El camino del cliente en los últimos 30 días (el inventario, lo publicado y lo programado son de este momento). */
export async function stages(accountId: string): Promise<Stages> {
  const since = `now() - make_interval(days => ${PANORAMA_DAYS})`;
  const [n, sales] = await Promise.all([
    queryOne<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM price_items WHERE account_id = $1 AND active AND status = 'available') AS available,
              (SELECT count(*)::int FROM price_items WHERE account_id = $1 AND active AND status = 'reserved') AS reserved,
              (SELECT count(*)::int FROM price_items WHERE account_id = $1 AND status = 'sold' AND status_changed_at > ${since}) AS sold,
              (SELECT count(*)::int FROM creative_assets WHERE account_id = $1 AND kind IN ('image', 'video') AND created_at > ${since}) AS pieces,
              (SELECT count(*)::int FROM creative_jobs WHERE account_id = $1 AND status IN ('queued', 'running')) AS working,
              (SELECT count(*)::int FROM ad_whatsapp_drafts WHERE account_id = $1 AND status = 'launched') AS ads,
              (SELECT count(*)::int FROM social_publications WHERE account_id = $1 AND status IN ('publicada', 'parcial') AND published_at > ${since}) AS published,
              (SELECT count(*)::int FROM social_publications WHERE account_id = $1 AND status = 'programada') AS scheduled,
              (SELECT count(*)::int FROM conversations WHERE account_id = $1 AND created_at > ${since}${REAL_CHAT_SQL}) AS chats,
              (SELECT count(DISTINCT conversation_id)::int FROM ad_referrals WHERE account_id = $1 AND first_at > ${since}) AS chats_ads,
              (SELECT count(*)::int FROM quotes WHERE account_id = $1 AND status IN ('sent', 'accepted', 'expired') AND created_at > ${since}) AS quotes_sent,
              (SELECT count(*)::int FROM quotes WHERE account_id = $1 AND status = 'accepted' AND created_at > ${since}) AS quotes_accepted`, [accountId]),
    query<{ currency: string; amount: string; count: number; from_ads: number }>(
      `SELECT upper(coalesce(p.currency, '')) AS currency, sum(greatest(pc.value, 0))::text AS amount, count(*)::int AS count,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ad_referrals r WHERE r.account_id = $1 AND r.conversation_id = pc.conversation_id AND r.first_at <= pc.stage_entered_at))::int AS from_ads
         FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
        WHERE pc.account_id = $1 AND pc.stage_entered_at > ${since} AND ${WON_STAGE_SQL}
        GROUP BY 1 ORDER BY 1`, [accountId]),
  ]);
  const v = (k: string) => n?.[k] ?? 0;
  return {
    inventory: { available: v('available'), reserved: v('reserved'), sold: v('sold') },
    content: { pieces: v('pieces'), working: v('working') },
    reach: { ads: v('ads'), published: v('published'), scheduled: v('scheduled') },
    chats: { total: v('chats'), from_ads: v('chats_ads') },
    quotes: { sent: v('quotes_sent'), accepted: v('quotes_accepted') },
    sales: {
      count: sales.reduce((s, r) => s + r.count, 0), from_ads: sales.reduce((s, r) => s + r.from_ads, 0),
      amounts: sales.filter((r) => Number(r.amount) > 0).map((r) => ({ currency: r.currency, amount: Number(r.amount) })),
    },
  };
}

export interface ProductPath {
  id: string; name: string; price: string; status: 'available' | 'reserved' | 'sold' | 'inactive' | 'gone' | 'manual';
  pieces: number; ads: number; posts: number; chats: number; quotes: number; sales: number;
}

/**
 * El recorrido de los productos de Contenido con más movimiento: de sus piezas a la venta. Los chats son los que trajeron
 * sus anuncios en 30 días; las ventas, las ganadas de esos chats o de una cotización que lleva ese producto (cada venta
 * cuenta una vez por producto).
 */
export async function productPaths(accountId: string): Promise<ProductPath[]> {
  return query<ProductPath>(
    `WITH prod AS (
       SELECT cp.id, coalesce(pi.name, cp.title) AS name, cp.price, pi.id AS item_id, cp.created_at,
              CASE WHEN cp.source <> 'inventario' THEN 'manual' ELSE coalesce(${UNAVAILABLE_SQL}, 'available') END AS status
         FROM creative_products cp
         LEFT JOIN price_items pi ON cp.source = 'inventario' AND pi.id::text = cp.source_ref AND pi.account_id = cp.account_id
        WHERE cp.account_id = $1
     ), piece AS (
       SELECT id, product_id FROM creative_assets WHERE account_id = $1 AND product_id IS NOT NULL AND kind IN ('image', 'video')
     ), ad AS (
       SELECT d.id, d.status, d.platform_ad_id, piece.product_id FROM ad_whatsapp_drafts d JOIN piece ON piece.id = d.asset_id WHERE d.account_id = $1
     ), chat AS (
       SELECT DISTINCT ad.product_id, r.conversation_id FROM ad JOIN ad_referrals r ON r.account_id = $1 AND r.platform_ad_id = ad.platform_ad_id
        WHERE ad.platform_ad_id <> '' AND r.first_at > now() - make_interval(days => $2)
     ), post AS (
       SELECT piece.product_id, count(DISTINCT sp.id)::int AS n
         FROM social_publications sp
         JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sp.media) = 'array' THEN sp.media ELSE '[]'::jsonb END) m ON true
         JOIN piece ON piece.id::text = m->>'asset_id'
        WHERE sp.account_id = $1 AND (sp.status IN ('programada', 'publicando') OR (sp.status IN ('publicada', 'parcial') AND sp.published_at > now() - make_interval(days => $2)))
        GROUP BY 1
     ), quoted AS (
       SELECT DISTINCT prod.id AS product_id, q.id AS quote_id, q.conversation_id
         FROM prod JOIN quote_lines l ON l.price_item_id = prod.item_id JOIN quotes q ON q.id = l.quote_id AND q.account_id = $1
        WHERE q.status IN ('approved', 'sent', 'accepted', 'expired') AND q.created_at > now() - make_interval(days => $2)
     ), won AS (
       SELECT pc.id, pc.conversation_id FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
        WHERE pc.account_id = $1 AND pc.stage_entered_at > now() - make_interval(days => $2) AND ${WON_STAGE_SQL}
     ), sale AS (
       SELECT x.product_id, count(DISTINCT won.id)::int AS n
         FROM (SELECT product_id, conversation_id FROM chat UNION SELECT product_id, conversation_id FROM quoted) x
         JOIN won ON won.conversation_id = x.conversation_id GROUP BY 1
     )
     SELECT * FROM (
       SELECT prod.id::text, prod.name, prod.price, prod.status,
              (SELECT count(*)::int FROM piece WHERE piece.product_id = prod.id) AS pieces,
              (SELECT count(*)::int FROM ad WHERE ad.product_id = prod.id AND ad.status = 'launched') AS ads,
              coalesce((SELECT n FROM post WHERE post.product_id = prod.id), 0) AS posts,
              (SELECT count(*)::int FROM chat WHERE chat.product_id = prod.id) AS chats,
              (SELECT count(*)::int FROM quoted WHERE quoted.product_id = prod.id) AS quotes,
              coalesce((SELECT n FROM sale WHERE sale.product_id = prod.id), 0) AS sales
         FROM prod) t
      ORDER BY sales DESC, ads DESC, chats DESC, quotes DESC, posts DESC, pieces DESC, name, id LIMIT ${PRODUCTS}`,
    [accountId, PANORAMA_DAYS]);
}

export async function panorama(accountId: string, userId: string) {
  const [s, pending, issues, products] = await Promise.all([stages(accountId), pendingWork(accountId, userId), listIssues(accountId), productPaths(accountId)]);
  return { days: PANORAMA_DAYS, stages: s, pending, issues, products };
}
