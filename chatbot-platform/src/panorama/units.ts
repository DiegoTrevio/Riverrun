/**
 * El hilo que une las partes: una pieza de Contenido o Publicidad sale de un producto, y ese producto puede venir de una
 * unidad del inventario (`creative_products.source = 'inventario'`, `source_ref` = id del concepto). Con ese hilo se sabe
 * si lo que se anuncia o se publica todavía se puede vender. Todo va por `account_id`.
 */
import { queryOne } from '../db.js';

/** Por qué una unidad ya no se ofrece: apartada, vendida, desactivada o borrada del inventario. */
export type Unavailable = 'reserved' | 'sold' | 'inactive' | 'gone';

/** SQL: el motivo por el que la unidad `pi` (de un LEFT JOIN) ya no se ofrece, o NULL si sí se ofrece. */
export const UNAVAILABLE_SQL = `CASE WHEN pi.id IS NULL THEN 'gone' WHEN pi.status <> 'available' THEN pi.status WHEN NOT pi.active THEN 'inactive' END`;

/** SQL: de una pieza `a` a su producto `cp` y su unidad `pi` (solo productos que vienen del inventario). */
export const UNIT_OF_ASSET_SQL = `JOIN creative_products cp ON cp.id = a.product_id AND cp.account_id = a.account_id AND cp.source = 'inventario'
  LEFT JOIN price_items pi ON pi.id::text = cp.source_ref AND pi.account_id = cp.account_id`;

export const UNAVAILABLE_ES: Record<Unavailable, string> = {
  reserved: 'está apartada', sold: 'ya se vendió', inactive: 'está desactivada en el inventario', gone: 'ya no está en el inventario',
};

/** La unidad de una pieza, si ya no se ofrece (null: se ofrece, o la pieza no es de una unidad del inventario). */
export async function unavailableUnitOf(accountId: string, assetId: string | null): Promise<{ name: string; why: Unavailable } | null> {
  if (!assetId) return null;
  const r = await queryOne<{ name: string; why: Unavailable | null }>(
    `SELECT coalesce(pi.name, cp.title) AS name, ${UNAVAILABLE_SQL} AS why
       FROM creative_assets a ${UNIT_OF_ASSET_SQL}
      WHERE a.id = $1 AND a.account_id = $2`, [assetId, accountId]);
  return r?.why ? { name: r.name, why: r.why } : null;
}

/** Por qué no se publica (ni se reanuda) un anuncio con esa pieza, o null si se puede. Borrada del inventario solo avisa. */
export async function adUnitBlocker(accountId: string, assetId: string | null): Promise<string | null> {
  const u = await unavailableUnitOf(accountId, assetId);
  if (!u || u.why === 'gone') return null;
  return `«${u.name}» ${UNAVAILABLE_ES[u.why]}: tu agente ya no la ofrece y el anuncio gastaría en algo que no se puede vender. Cámbiala a disponible en Cotizaciones › Lista de precios o elige otra pieza.`;
}
