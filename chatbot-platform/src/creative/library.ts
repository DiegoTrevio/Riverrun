/**
 * Piezas guardadas de Contenido y Publicidad: las que hizo el motor creativo y las que sube el negocio (estas no
 * necesitan el motor ni el complemento). Aquí se sabe en qué publicaciones va cada una, para programarla desde su
 * apartado. Programar en sí es de Publicaciones (social/posts.ts).
 */
import { query } from '../db.js';

/** Estados que dicen algo de la pieza: una publicación cancelada ya no cuenta. */
const SHOWN = ['borrador', 'programada', 'enviando', 'publicando', 'publicada', 'parcial', 'fallida'];
const PER_ASSET = 20;

export interface AssetPost { id: string; status: string; at: Date | null; timezone: string }

/** Las publicaciones donde va cada pieza (hasta 20 de cada una), de la más próxima o reciente a la más vieja. */
export async function postsOfAssets(accountId: string, assetIds: string[]): Promise<Map<string, AssetPost[]>> {
  const out = new Map<string, AssetPost[]>();
  if (!assetIds.length) return out;
  const rows = await query<AssetPost & { asset_id: string }>(
    `SELECT asset_id, id, status, at, timezone FROM (
       SELECT x.*, row_number() OVER (PARTITION BY asset_id ORDER BY at DESC NULLS LAST, created_at DESC, id) AS n FROM (
         SELECT DISTINCT m->>'asset_id' AS asset_id, p.id, p.status, p.timezone, p.created_at,
                CASE WHEN p.status IN ('publicada', 'parcial') THEN coalesce(p.published_at, p.scheduled_for) ELSE p.scheduled_for END AS at
           FROM social_publications p
           JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.media) = 'array' THEN p.media ELSE '[]'::jsonb END) m ON true
          WHERE p.account_id = $1 AND p.status = ANY($3::text[]) AND m->>'asset_id' = ANY($2::text[])) x) y
      WHERE n <= $4 ORDER BY asset_id, n`, [accountId, assetIds, SHOWN, PER_ASSET]);
  for (const { asset_id, ...p } of rows) out.set(asset_id, [...(out.get(asset_id) ?? []), p]);
  return out;
}
