/**
 * Cuando cambia el inventario, las demás partes se enteran:
 * - el producto de Contenido que salió de esa unidad toma el nombre y el precio nuevos (los manda el inventario, que es lo
 *   que contesta el agente), así lo siguiente que se diseñe no lleva un precio viejo;
 * - si la unidad deja de ofrecerse y sigue en anuncios publicados o en publicaciones programadas, se le avisa al negocio.
 * No pausa, no cancela ni gasta: eso lo decide una persona en Panorama.
 *
 * El cambio del inventario ya quedó guardado: una falla aquí se anota y nunca lo deshace.
 */
import { query, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { inventoryPrice } from '../creative/service.js';
import { getQuoteSettings, listPriceItems, type PriceItem } from '../store/quotes.js';
import { adsOfUnavailable, postsOfUnavailable } from './issues.js';

export type AlertTeam = (accountId: string, o: { title: string; body: string; link?: string; kind?: string; roles?: ('admin' | 'agent')[] }) => Promise<unknown>;

const offered = (i: PriceItem) => i.active && i.status === 'available';
/** Unidades que nombra un aviso (el resto, por su cantidad). */
const NAMES_IN_ALERT = 5;

/** Corre un cambio del inventario y después pone al día lo que depende de él. */
export async function withInventorySync<T>(accountId: string, alertTeam: AlertTeam, change: () => Promise<T>): Promise<T> {
  // Lo que se ofrecía antes: solo se avisa de lo que deja de ofrecerse con este cambio, no cada vez que se guarda la lista.
  const before = new Set((await listPriceItems(accountId)).filter(offered).map((i) => i.id));
  const result = await change();
  try {
    const items = await listPriceItems(accountId);
    await refreshProducts(accountId, items);
    const now = new Set(items.filter(offered).map((i) => i.id));
    const lost = [...before].filter((id) => !now.has(id));
    if (lost.length) await alertStillPromoted(accountId, lost, alertTeam);
  } catch (e) {
    await logEvent({ level: 'error', source: 'system', message: `Inventario: no se pudo poner al día Contenido o avisar: ${e instanceof Error ? e.message : String(e)}`, accountId }).catch(() => undefined);
  }
  return result;
}

/** Nombre, precio y moneda de los productos de Contenido que vienen del inventario. Se copian al motor antes del siguiente trabajo. */
export async function refreshProducts(accountId: string, items: PriceItem[]): Promise<number> {
  const linked = await query<{ id: string; source_ref: string; title: string; price: string; currency: string }>(
    `SELECT id::text, source_ref, title, price, currency FROM creative_products WHERE account_id = $1 AND source = 'inventario'`, [accountId]);
  if (!linked.length) return 0;
  const settings = await getQuoteSettings(accountId);
  const currency = /^[A-Z]{3}$/.test(settings.currency) ? settings.currency : '';
  const byId = new Map(items.map((i) => [i.id, i]));
  const changed = linked.flatMap((p) => {
    const item = byId.get(p.source_ref);
    if (!item) return [];
    const price = inventoryPrice(item, settings.currency);
    return p.title === item.name && p.price === price && p.currency === currency ? [] : [{ id: p.id, title: item.name, price }];
  });
  if (!changed.length) return 0;
  await withTransaction(async (client) => {
    const ids = changed.map((c) => c.id);
    // Los anuncios publicados antes de guardar su precio lo toman del producto: se les guarda antes de cambiarlo, para
    // que el aviso de «precio distinto al del anuncio» siga comparando con el que de verdad se publicó.
    await client.query(
      `UPDATE ad_whatsapp_drafts d SET launch_price = left(cp.price, 60) FROM creative_assets a JOIN creative_products cp ON cp.id = a.product_id AND cp.account_id = a.account_id
        WHERE a.id = d.asset_id AND a.account_id = d.account_id AND d.account_id = $1 AND d.status IN ('launched', 'paused') AND d.launch_price IS NULL
          AND cp.price <> '' AND cp.id = ANY($2::uuid[])`, [accountId, ids]);
    await client.query(
      `UPDATE creative_products cp SET title = c.title, price = c.price, currency = $5, motor_synced = false, updated_at = now()
         FROM unnest($2::uuid[], $3::text[], $4::text[]) AS c(id, title, price) WHERE cp.id = c.id AND cp.account_id = $1`,
      [accountId, ids, changed.map((c) => c.title), changed.map((c) => c.price), currency]);
  });
  return changed.length;
}

async function alertStillPromoted(accountId: string, itemIds: string[], alertTeam: AlertTeam): Promise<void> {
  const [ads, posts] = await Promise.all([adsOfUnavailable(accountId, itemIds), postsOfUnavailable(accountId, itemIds)]);
  if (!ads.length && !posts.length) return;
  const units = [...new Set([...ads, ...posts].map((i) => i.unit))];
  const names = `${units.slice(0, NAMES_IN_ALERT).map((u) => `«${u}»`).join(', ')}${units.length > NAMES_IN_ALERT ? ` y ${units.length - NAMES_IN_ALERT} más` : ''}`;
  await alertTeam(accountId, {
    title: 'Sigues promoviendo algo que ya no ofreces',
    body: `Ya no se ofrece: ${names}. Anuncios que siguen gastando: ${ads.length}. Publicaciones programadas: ${posts.length}. Pausa o cambia cada cosa en Panorama.`,
    link: '#/panorama', kind: 'alert', roles: ['admin'],
  });
}
