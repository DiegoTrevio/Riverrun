/**
 * Sincroniza el inventario de un negocio con su proveedor (EasyBroker hoy): crea y actualiza las unidades publicadas,
 * baja sus fotos reales y apaga las que el proveedor ya no publica. Funciona igual con cualquier proveedor de inventario.
 *
 * Reglas:
 * - Una unidad capturada a mano con la misma clave nunca se pisa: se reporta como omitida.
 * - La disponibilidad que el negocio cambió en Riverrun (apartada, vendida) se respeta.
 * - Si el precio no viene en la moneda de las cotizaciones del negocio, queda «por confirmar»: el asistente no inventa
 *   una conversión.
 * - Si el proveedor de pronto no publica nada, no se apaga todo a la primera: se espera a confirmarlo en la siguiente.
 */
import { HttpError } from '../access.js';
import { assertWithinLimit } from '../billing/limits.js';
import { identifyAttachment, newAttachmentId, removeAttachmentFile, saveAttachment, ATTACHMENT_MAX_BYTES } from '../attachments.js';
import { deleteAttachment, insertAttachment } from '../automation/store.js';
import { completeImage } from '../files.js';
import { fetchPublic } from '../knowledge-import.js';
import { logEvent } from '../logs.js';
import { getQuoteSettings, priceItemProblem, type PriceItemInput } from '../store/quotes.js';
import { claimSync, dueConnections, finishSync, renewSync, type Connection, type SyncResult } from './connections.js';
import { activeImportedCount, appendImportedPhoto, deactivateMissing, knownItems, reactivate, setSourceVersion, upsertImported, type KnownItem } from './inventory-store.js';
import { inventoryProvider } from './registry.js';
import { ProviderError, type ExternalUnit, type FetchContext, type InventoryProvider } from './types.js';

/** Topes por vuelta: lo que no alcance se hace en la siguiente (la versión no se guarda hasta terminar la unidad). */
export const MAX_DETAILS_PER_RUN = 300;
export const MAX_PHOTOS_PER_RUN = 150;
/** Una vuelta no pasa de esto: lo que falte queda para la siguiente. */
const RUN_DEADLINE_MS = 20 * 60_000;
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MB = 1024 * 1024;

const codeFor = (externalId: string) => externalId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);

/** Unidad del proveedor → concepto de la lista de precios. */
export function toPriceItem(u: ExternalUnit, currency: string): PriceItemInput {
  const priced = u.priceCents != null && u.currency === currency;
  return {
    code: codeFor(u.externalId),
    name: u.title,
    description: u.description,
    unit: u.operation === 'rental' ? 'mes' : 'unidad',
    price_mode: priced ? 'exact' : 'tbd',
    price_min: priced ? u.priceCents : null,
    price_max: null,
    // El precio publicado es lo que paga el cliente: no se le suma IVA encima.
    iva_mode: 'included',
    active: true,
    sort: 0,
    family: '',
    attributes: u.attributes,
    location: u.location,
    listing_url: u.listingUrl,
  };
}

interface Budget { details: number; photos: number; until: number }

/** La reserva ya no es de esta corrida (se cambió la llave, se desconectó o la retomó otra instancia): se detiene. */
class LeaseLost extends Error {}

type PhotoOutcome = 'saved' | 'failed' | 'retry';

/**
 * Baja una foto pública y la guarda en los archivos de la cuenta. «failed» si nunca va a servir (no es imagen, el
 * servidor dice que no existe, ya no cabe en la unidad); «retry» si falló algo pasajero (caída, plazo vencido).
 */
async function importPhoto(accountId: string, itemId: string, code: string, url: string): Promise<PhotoOutcome> {
  let body: Buffer;
  try {
    ({ body } = await fetchPublic(url, { maxBytes: ATTACHMENT_MAX_BYTES, accept: 'image/jpeg,image/png,image/webp', deadlineMs: 30_000 }));
  } catch (e) {
    const permanent = e instanceof HttpError && /respondió 4\d\d|demasiado grande|no es pública|Solo se aceptan/.test(e.message);
    return permanent ? 'failed' : 'retry';
  }
  const type = identifyAttachment(body, 'foto.jpg');
  if (!type || type.kind !== 'image' || !PHOTO_TYPES.has(type.mime) || !completeImage(body, type.mime)) return 'failed';
  try {
    await assertWithinLimit(accountId, 'storage_mb', Math.ceil(body.length / MB));
  } catch (e) {
    // Sin espacio: se detiene toda la importación de fotos (no tiene caso seguir bajando).
    if (e instanceof HttpError) throw new ProviderError(`No se bajaron todas las fotos: ${e.message}`, 'limit');
    throw e;
  }
  const id = newAttachmentId();
  const rel = await saveAttachment(accountId, id, body, type);
  try {
    await insertAttachment({ id, account_id: accountId, name: `${code}.${type.mime.split('/')[1]}`, mime: type.mime, kind: 'image', size_bytes: body.length, file_path: rel });
  } catch (e) {
    await removeAttachmentFile(rel);
    throw e;
  }
  if (await appendImportedPhoto(itemId, id, url)) return 'saved';
  await deleteAttachment(id);
  await removeAttachmentFile(rel);
  return 'failed';
}

/** Fotos que faltan de una unidad. true si ya no queda ninguna por reintentar. */
async function syncPhotos(accountId: string, itemId: string, code: string, unit: ExternalUnit, have: Set<string>, budget: Budget, result: SyncResult): Promise<boolean> {
  let complete = true;
  for (const url of unit.photoUrls) {
    if (have.has(url)) continue;
    if (budget.photos <= 0) return false;
    budget.photos--;
    const outcome = await importPhoto(accountId, itemId, code, url);
    if (outcome === 'saved') result.photos = (result.photos ?? 0) + 1;
    else result.photos_failed = (result.photos_failed ?? 0) + 1;
    if (outcome === 'retry') complete = false;
    else have.add(url);
  }
  return complete;
}

interface Candidate { externalId: string; code: string; version: string; prev: KnownItem | undefined }

/**
 * Qué hay que traer: las nuevas primero y luego las que hace más tiempo que no se tocan. Así, si el proveedor no da
 * versión o hay más unidades que el tope por vuelta, cada vuelta avanza con otras.
 */
function plan(listed: { externalId: string; version: string }[], known: Map<string, KnownItem>, providerId: string, result: SyncResult) {
  const keep = new Set<string>();
  const unchanged: KnownItem[] = [];
  const work: Candidate[] = [];
  for (const { externalId, version } of listed) {
    const code = codeFor(externalId);
    if (!code || keep.has(code.toLowerCase())) continue;
    const prev = known.get(code.toLowerCase());
    if (prev && prev.source !== providerId) { result.skipped!.push(code); continue; }
    keep.add(code.toLowerCase());
    if (prev && version && prev.source_version === version) unchanged.push(prev);
    else work.push({ externalId, code, version, prev });
  }
  const age = (c: Candidate) => (c.prev ? new Date(c.prev.updated_at).getTime() : -Infinity);
  work.sort((a, b) => age(a) - age(b));
  return { keep, unchanged, work };
}

async function syncUnits(conn: Connection, token: string, provider: InventoryProvider, ctx: FetchContext): Promise<SyncResult> {
  const alive = async () => { if (!(await renewSync(conn.id, token))) throw new LeaseLost(); };
  const listed = await provider.list(ctx);
  await alive();
  const { currency } = await getQuoteSettings(conn.account_id);
  const result: SyncResult = { listed: listed.length, created: 0, updated: 0, unchanged: 0, deactivated: 0, photos: 0, skipped: [] };
  const { keep, unchanged, work } = plan(listed, await knownItems(conn.account_id), provider.id, result);
  for (const prev of unchanged) {
    // Vuelve a publicarse sin cambios: se enciende solo si la había apagado la sincronización, no el negocio.
    if (!prev.active && (await reactivate(prev.id))) result.updated!++;
    else result.unchanged!++;
  }
  const budget: Budget = { details: MAX_DETAILS_PER_RUN, photos: MAX_PHOTOS_PER_RUN, until: Date.now() + RUN_DEADLINE_MS };
  for (const { externalId, code, version, prev } of work) {
    if (budget.details <= 0 || Date.now() > budget.until) { result.pending = true; break; }
    budget.details--;
    await alive();
    let unit: ExternalUnit;
    try {
      unit = await provider.detail(ctx, externalId);
    } catch (e) {
      if (e instanceof ProviderError && e.kind === 'invalid') { result.skipped!.push(code); continue; }
      throw e;
    }
    const item = toPriceItem(unit, currency);
    if (priceItemProblem(item)) { result.skipped!.push(code); continue; }
    const itemId = await upsertImported(conn.account_id, provider.id, item);
    if (!itemId) { result.skipped!.push(code); keep.delete(code.toLowerCase()); continue; }
    if (prev) result.updated!++; else result.created!++;
    const done = await syncPhotos(conn.account_id, itemId, code, unit, new Set(prev?.photo_urls ?? []), budget, result);
    if (done) await setSourceVersion(itemId, version);
    else result.pending = true;
  }
  await alive();
  // Una lista vacía de golpe puede ser una falla del proveedor: se apaga todo solo si la vuelta anterior también vino vacía.
  const emptyTwice = listed.length === 0 && conn.last_result?.listed === 0;
  if (listed.length > 0 || emptyTwice || (await activeImportedCount(conn.account_id, provider.id)) === 0) {
    result.deactivated = await deactivateMissing(conn.account_id, provider.id, [...keep]);
  }
  return result;
}

/**
 * Corre una sincronización si nadie más la está corriendo. Devuelve el resultado, o null si ya había otra en curso (o
 * si a media corrida se cambió la llave o se desconectó: entonces se detiene sin escribir el resultado).
 * Nunca lanza: el error queda en la conexión (lo ve el negocio en el panel) y en el registro de la cuenta.
 */
export async function runInventorySync(connectionId: string): Promise<SyncResult | null> {
  const conn = await claimSync(connectionId);
  if (!conn?.sync_token) return null;
  const token = conn.sync_token;
  const provider = inventoryProvider(conn.provider);
  const fail = async (error: string, result?: SyncResult): Promise<SyncResult | null> => {
    if (!(await finishSync(conn.id, token, { ok: false, error, result }))) return null;
    await logEvent({ level: 'warn', source: 'system', message: `Inventario de ${provider?.name ?? conn.provider}: ${error}`, accountId: conn.account_id });
    return result ?? {};
  };
  if (!provider) return fail('Este proveedor ya no está disponible.');
  if (!conn.secret) return fail('La llave guardada no se pudo leer. Vuelve a pegarla para seguir importando.');
  try {
    const result = await syncUnits(conn, token, provider, { secret: conn.secret });
    if (!(await finishSync(conn.id, token, { ok: true, result }))) return null;
    await logEvent({ level: 'info', source: 'system', accountId: conn.account_id,
      message: `Inventario de ${provider.name}: ${result.created} nuevas, ${result.updated} actualizadas, ${result.deactivated} apagadas, ${result.photos} fotos` });
    return result;
  } catch (e: unknown) {
    if (e instanceof LeaseLost) return null;
    if (e instanceof ProviderError) return fail(e.message);
    await logEvent({ level: 'error', source: 'system', message: `Sincronización de inventario (${conn.provider}): ${e instanceof Error ? e.message : String(e)}`, accountId: conn.account_id });
    return fail('No se pudo terminar la importación. Se vuelve a intentar más tarde.');
  }
}

/** Vuelta automática (cada hora desde el servidor): sincroniza las conexiones a las que ya les toca, una tras otra. */
export const AUTO_SYNC_EVERY_HOURS = 6;
export async function runDueInventorySyncs(): Promise<number> {
  let n = 0;
  for (const { id } of await dueConnections(AUTO_SYNC_EVERY_HOURS)) {
    if (await runInventorySync(id)) n++;
  }
  return n;
}
