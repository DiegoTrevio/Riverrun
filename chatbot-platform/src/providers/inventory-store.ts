/** Lo que la sincronización de inventario lee y escribe en la lista de precios (unidades importadas y sus fotos). */
import { query, withTransaction } from '../db.js';
import { MAX_ITEM_PHOTOS, upsertPriceItems, type PriceItemInput } from '../store/quotes.js';

export interface KnownItem {
  id: string;
  code: string;
  source: string;
  source_version: string;
  active: boolean;
  synced_off: boolean;
  updated_at: Date;
  photo_urls: string[];
  photo_count: number;
}

/** Todas las claves de la cuenta (las importadas y las capturadas a mano), para no pisar una capturada. */
export async function knownItems(accountId: string): Promise<Map<string, KnownItem>> {
  const rows = await query<KnownItem>(
    `SELECT i.id, i.code, i.source, i.source_version, i.active, i.synced_off, i.updated_at,
            coalesce(array_agg(ph.source_url) FILTER (WHERE ph.source_url <> ''), '{}') AS photo_urls,
            count(ph.attachment_id)::int AS photo_count
       FROM price_items i LEFT JOIN price_item_photos ph ON ph.item_id = i.id
      WHERE i.account_id = $1 GROUP BY i.id`,
    [accountId],
  );
  return new Map(rows.map((r) => [r.code.toLowerCase(), r]));
}

/**
 * Crea o actualiza una unidad importada y la marca como del proveedor, en una transacción con la fila bloqueada: si
 * mientras tanto alguien capturó a mano un concepto con esa clave, no se toca (devuelve null). No cambia la
 * disponibilidad (apartada o vendida en Riverrun se respeta) ni enciende una unidad que el negocio apagó a mano; solo
 * vuelve a encender la que apagó la sincronización. La versión se guarda aparte, cuando ya llegaron sus fotos.
 */
export async function upsertImported(accountId: string, source: string, item: PriceItemInput): Promise<string | null> {
  return withTransaction(async (client) => {
    const { rows: found } = await client.query<{ source: string; active: boolean; synced_off: boolean }>(
      `SELECT source, active, synced_off FROM price_items WHERE account_id = $1 AND lower(code) = lower($2) FOR UPDATE`,
      [accountId, item.code],
    );
    if (found.some((r) => r.source !== source)) return null;
    const prev = found[0];
    const active = prev ? prev.active || prev.synced_off : true;
    await upsertPriceItems(client, accountId, [{ ...item, active }]);
    const { rows } = await client.query<{ id: string }>(
      `UPDATE price_items SET source = $3, synced_off = false, updated_at = now() WHERE account_id = $1 AND code = $2 RETURNING id`,
      [accountId, item.code, source],
    );
    return rows[0].id;
  });
}

export async function setSourceVersion(itemId: string, version: string): Promise<void> {
  await query(`UPDATE price_items SET source_version = $2 WHERE id = $1`, [itemId, version.slice(0, 100)]);
}

/** Vuelve a ofrecer una unidad que el proveedor volvió a publicar sin cambios (solo si la apagó la sincronización). */
export async function reactivate(itemId: string): Promise<boolean> {
  const rows = await query(`UPDATE price_items SET active = true, synced_off = false, updated_at = now() WHERE id = $1 AND synced_off RETURNING id`, [itemId]);
  return rows.length > 0;
}

/** Agrega una foto importada al final (hasta el tope de fotos por unidad). false si ya no cabe o ya estaba. */
export async function appendImportedPhoto(itemId: string, attachmentId: string, sourceUrl: string): Promise<boolean> {
  const rows = await query(
    `INSERT INTO price_item_photos (item_id, attachment_id, sort, source_url)
     SELECT $1::uuid, $2::uuid, coalesce(max(sort) + 1, 0), $3 FROM price_item_photos WHERE item_id = $1
     HAVING count(*) < $4 AND NOT coalesce(bool_or(source_url = $3), false)
     ON CONFLICT DO NOTHING RETURNING item_id`,
    [itemId, attachmentId, sourceUrl.slice(0, 1000), MAX_ITEM_PHOTOS],
  );
  return rows.length > 0;
}

/** Apaga (no borra) las unidades de este proveedor que ya no publica. Lo capturado a mano no se toca. */
export async function deactivateMissing(accountId: string, source: string, keepCodes: string[]): Promise<number> {
  const rows = await query(
    `UPDATE price_items SET active = false, synced_off = true, updated_at = now()
      WHERE account_id = $1 AND source = $2 AND active AND NOT (lower(code) = ANY($3::text[]))
      RETURNING id`,
    [accountId, source, keepCodes.map((c) => c.toLowerCase())],
  );
  return rows.length;
}

export async function activeImportedCount(accountId: string, source: string): Promise<number> {
  const rows = await query<{ n: number }>(`SELECT count(*)::int AS n FROM price_items WHERE account_id = $1 AND source = $2 AND active`, [accountId, source]);
  return rows[0]?.n ?? 0;
}
