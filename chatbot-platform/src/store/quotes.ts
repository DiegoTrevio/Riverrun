/**
 * Cotizaciones: ajustes de la cuenta, lista de precios y las cotizaciones con sus renglones e historial. Todo se consulta
 * con la cuenta, para que un negocio nunca vea ni toque lo de otro.
 */
import type { PoolClient } from 'pg';
import { query, queryOne, withTransaction } from '../db.js';
import { lineProblem, priceQuote, type IvaMode, type LineInput, type PriceMode, type PricedQuote } from '../quotes/pricing.js';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
const pooled: Queryable = { query: (t, p) => query(t, p).then((rows) => ({ rows })) };

export type QuoteKind = 'approximate' | 'final';
export type QuoteStatus = 'draft' | 'pending_approval' | 'approved' | 'sent' | 'accepted' | 'rejected' | 'expired' | 'failed';
export type QuoteSource = 'bot' | 'panel';

export interface QuoteSettings {
  account_id: string;
  currency: string;
  iva_rate: number;
  /** Valor inicial del IVA de los conceptos nuevos: si el precio que se escribe ya incluye IVA. */
  prices_include_iva: boolean;
  validity_days: number;
  legend_approx: string;
  legend_final: string;
  business_name: string;
  business_phone: string;
  business_email: string;
  business_address: string;
  folio_prefix: string;
  next_folio: number;
}

export interface PriceItem {
  id: string;
  account_id: string;
  code: string;
  name: string;
  description: string;
  unit: string;
  price_mode: PriceMode;
  price_min: number | null;
  price_max: number | null;
  iva_mode: IvaMode;
  active: boolean;
  sort: number;
  /** Familia para la calculadora (p. ej. «panel», «flete»); vacía si el concepto se usa solo, como antes. */
  family: string;
  /** Atributos con los que la calculadora encuentra el precio (p. ej. producto, altura, escalón). */
  attributes: Record<string, string>;
  /** Inventario: si la unidad (casa, auto) sigue disponible, está apartada o ya se vendió. */
  status: ItemStatus;
  /** Dónde está la unidad (colonia, ciudad, sucursal); vacío si no aplica. */
  location: string;
  /** Enlace a la ficha o anuncio de la unidad; vacío si no tiene. */
  listing_url: string;
  status_changed_at: string | null;
  /** Fotos reales de la unidad (ids de archivos de la cuenta), en orden. */
  photos: string[];
}

export const ITEM_STATUSES = ['available', 'reserved', 'sold'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const MAX_ITEM_PHOTOS = 20;

export interface QuoteLine extends LineInput {
  id: number;
  position: number;
  price_item_id: string | null;
  amount_min: number | null;
  amount_max: number | null;
  edited_by_team: boolean;
}

export interface Quote {
  id: string;
  account_id: string;
  chatbot_id: string | null;
  conversation_id: string | null;
  contact_id: string | null;
  request_id: number | null;
  pipeline_card_id: number | null;
  template_id: string | null;
  folio: string;
  kind: QuoteKind;
  status: QuoteStatus;
  source: QuoteSource;
  currency: string;
  iva_rate: number;
  subtotal_min: number;
  subtotal_max: number;
  iva_min: number;
  iva_max: number;
  total_min: number;
  total_max: number;
  open_ended: boolean;
  has_tbd: boolean;
  notes: string;
  valid_until: string;
  customer_snapshot: Record<string, string>;
  business_snapshot: Record<string, string>;
  docx_path: string | null;
  pdf_path: string | null;
  pdf_sha256: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  sent_at: Date | null;
  accepted_at?: Date | null;
  accepted_by?: string | null;
  /** El cliente dijo en el chat que la acepta (falta que el equipo la marque aceptada). */
  customer_accepted_at?: Date | null;
  customer_accepted_text?: string;
  /** Datos con los que la calculó la calculadora (`null` con la lista simple). */
  calculator_inputs?: Record<string, unknown> | null;
  rejected_reason: string;
  created_at: Date;
  updated_at: Date;
  lines?: QuoteLine[];
}

/** Cotizaciones que todavía están en proceso: solo puede haber una por solicitud. */
export const OPEN_STATUSES: readonly QuoteStatus[] = ['draft', 'pending_approval', 'approved'];

/** Cambios de estado permitidos. */
const TRANSITIONS: Record<QuoteStatus, readonly QuoteStatus[]> = {
  draft: ['pending_approval', 'approved', 'sent', 'failed'],
  pending_approval: ['approved', 'sent', 'rejected', 'expired', 'failed'],
  approved: ['sent', 'failed', 'expired'],
  failed: ['draft', 'pending_approval', 'approved', 'sent', 'rejected'],
  // El cliente la aceptó (lo marca el equipo): ya no vence y de ella salen sus cobros.
  sent: ['accepted', 'expired'],
  accepted: [],
  rejected: [],
  expired: [],
};

export const canTransition = (from: QuoteStatus, to: QuoteStatus) => TRANSITIONS[from].includes(to);

/* ------------------------------ Conversión de filas ------------------------------ */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function settingsRow(r: any): QuoteSettings {
  return { ...r, iva_rate: Number(r.iva_rate) };
}

function itemRow(r: any): PriceItem {
  return {
    ...r, price_min: num(r.price_min), price_max: num(r.price_max), family: r.family ?? '', attributes: r.attributes ?? {},
    status: r.status ?? 'available', location: r.location ?? '', listing_url: r.listing_url ?? '',
    status_changed_at: r.status_changed_at instanceof Date ? r.status_changed_at.toISOString() : (r.status_changed_at ?? null),
    photos: r.photos ?? [],
  };
}

/** Columnas del concepto más sus fotos en orden. */
const ITEM_SELECT = `SELECT p.*, COALESCE((SELECT array_agg(ph.attachment_id::text ORDER BY ph.sort, ph.attachment_id)
    FROM price_item_photos ph WHERE ph.item_id = p.id), '{}') AS photos FROM price_items p`;

const MONEY_COLUMNS = ['subtotal_min', 'subtotal_max', 'iva_min', 'iva_max', 'total_min', 'total_max'] as const;

function quoteRow(r: any): Quote {
  const q = { ...r, iva_rate: Number(r.iva_rate), request_id: num(r.request_id), pipeline_card_id: num(r.pipeline_card_id) };
  for (const k of MONEY_COLUMNS) q[k] = Number(r[k]);
  if (r.valid_until instanceof Date) q.valid_until = r.valid_until.toISOString().slice(0, 10);
  return q;
}

function lineRow(r: any): QuoteLine {
  return {
    ...r,
    qty: Number(r.qty),
    price_min: num(r.price_min),
    price_max: num(r.price_max),
    amount_min: num(r.amount_min),
    amount_max: num(r.amount_max),
  };
}

/* ------------------------------ Ajustes ------------------------------ */

export async function getQuoteSettings(accountId: string, db: Queryable = pooled): Promise<QuoteSettings> {
  await db.query('INSERT INTO quote_settings (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING', [accountId]);
  return settingsRow((await db.query('SELECT * FROM quote_settings WHERE account_id = $1', [accountId])).rows[0]);
}

export type SettingsPatch = Partial<Omit<QuoteSettings, 'account_id' | 'next_folio'>>;

export function settingsProblem(p: SettingsPatch): string | null {
  if (p.currency !== undefined && !/^[A-Z]{3}$/.test(p.currency)) return 'La moneda debe ser un código de 3 letras (p. ej. MXN)';
  if (p.iva_rate !== undefined && !(Number.isFinite(p.iva_rate) && p.iva_rate >= 0 && p.iva_rate < 1)) return 'El IVA debe estar entre 0 % y 99 %';
  if (p.validity_days !== undefined && !(Number.isInteger(p.validity_days) && p.validity_days >= 1 && p.validity_days <= 365)) return 'La vigencia debe ser de 1 a 365 días';
  if (p.folio_prefix !== undefined && !/^[A-Za-z0-9_-]{0,12}$/.test(p.folio_prefix)) return 'El prefijo del folio admite hasta 12 letras, números o guiones';
  for (const k of ['legend_approx', 'legend_final'] as const) {
    if (p[k] !== undefined && (typeof p[k] !== 'string' || p[k]!.length > 500)) return 'Cada leyenda admite hasta 500 caracteres';
  }
  for (const k of ['business_name', 'business_phone', 'business_email', 'business_address'] as const) {
    if (p[k] !== undefined && (typeof p[k] !== 'string' || p[k]!.length > 300)) return 'Los datos del negocio admiten hasta 300 caracteres';
  }
  return null;
}

export async function updateQuoteSettings(accountId: string, patch: SettingsPatch): Promise<QuoteSettings> {
  const problem = settingsProblem(patch);
  if (problem) throw new Error(problem);
  await getQuoteSettings(accountId);
  const fields = (['currency', 'iva_rate', 'prices_include_iva', 'validity_days', 'legend_approx', 'legend_final', 'folio_prefix',
    'business_name', 'business_phone', 'business_email', 'business_address'] as const)
    .filter((k) => patch[k] !== undefined);
  if (fields.length) {
    await query(
      `UPDATE quote_settings SET ${fields.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE account_id = $1`,
      [accountId, ...fields.map((k) => patch[k])],
    );
  }
  return getQuoteSettings(accountId);
}

/* ------------------------------ Lista de precios ------------------------------ */

export async function listPriceItems(accountId: string, opts: { activeOnly?: boolean } = {}): Promise<PriceItem[]> {
  // Para el asistente (activeOnly) solo cuenta lo que se puede ofrecer: activo y disponible (ni apartado ni vendido).
  const rows = await query(
    `${ITEM_SELECT} WHERE p.account_id = $1 ${opts.activeOnly ? "AND p.active AND p.status = 'available'" : ''} ORDER BY p.sort, p.name`,
    [accountId],
  );
  return rows.map(itemRow);
}

export async function getPriceItem(accountId: string, id: string): Promise<PriceItem | null> {
  if (!UUID.test(id)) return null;
  const r = await queryOne(`${ITEM_SELECT} WHERE p.account_id = $1 AND p.id = $2`, [accountId, id]);
  return r ? itemRow(r) : null;
}

/** Busca un concepto solo por su id (la ruta luego verifica que sea de la cuenta de quien pregunta). */
export async function findPriceItem(id: string): Promise<PriceItem | null> {
  if (!UUID.test(id)) return null;
  const r = await queryOne(`${ITEM_SELECT} WHERE p.id = $1`, [id]);
  return r ? itemRow(r) : null;
}

/**
 * Datos de un concepto al crearlo o cambiarlo. Estado, ubicación y enlace son opcionales: quien no los manda (el CSV
 * sin esas columnas, el cotizador escrito) deja los que ya tenía la unidad. Las fotos se cambian aparte.
 */
export type PriceItemInput = Omit<PriceItem, 'id' | 'account_id' | 'status' | 'location' | 'listing_url' | 'status_changed_at' | 'photos'>
  & Partial<Pick<PriceItem, 'status' | 'location' | 'listing_url'>>;

const STATUS_SET = new Set<string>(ITEM_STATUSES);

function inventoryProblem(i: PriceItemInput): string | null {
  if (i.status != null && !STATUS_SET.has(i.status)) return 'El estado debe ser disponible, apartada o vendida';
  if (i.location != null && (typeof i.location !== 'string' || i.location.length > 200)) return 'La ubicación admite hasta 200 caracteres';
  if (i.listing_url != null) {
    if (typeof i.listing_url !== 'string' || i.listing_url.length > 500) return 'El enlace admite hasta 500 caracteres';
    if (i.listing_url.trim() && !safeListingUrl(i.listing_url.trim())) return 'El enlace debe empezar con https:// y llevar un sitio válido';
  }
  return null;
}

/** Enlace que se podrá mostrar a clientes: https, con dominio real y sin usuario ni contraseña. */
function safeListingUrl(raw: string): boolean {
  if (/\s/.test(raw)) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname.includes('.') && !u.username && !u.password && !/[<>"']/.test(raw);
  } catch {
    return false;
  }
}

export function priceItemProblem(i: PriceItemInput): string | null {
  if (typeof i.code !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(i.code)) return 'La clave admite letras, números o guiones (hasta 40)';
  if (typeof i.name !== 'string' || !i.name.trim() || i.name.length > 200) return 'Escribe el nombre del concepto (hasta 200 caracteres)';
  if (typeof i.description !== 'string' || i.description.length > 1000) return 'La descripción admite hasta 1000 caracteres';
  if (typeof i.unit !== 'string' || !i.unit.trim() || i.unit.length > 40) return 'Escribe la unidad (p. ej. servicio, pieza, hora)';
  // Familia y atributos son opcionales: quien no los manda (la lista simple) queda con '' y {}.
  if (i.family != null && (typeof i.family !== 'string' || i.family.length > 60)) return 'La familia admite hasta 60 caracteres';
  const attrs = i.attributes ?? {};
  if (attrs === null || typeof attrs !== 'object' || Array.isArray(attrs)) return 'Los atributos no son válidos';
  if (Object.keys(attrs).length > 20) return 'Un concepto admite hasta 20 atributos';
  for (const [k, v] of Object.entries(attrs)) {
    if (!/^[a-z_][a-z0-9_]{0,39}$/.test(k)) return `El atributo «${k}» admite minúsculas, números y guion bajo`;
    if (typeof v !== 'string' || v.length > 60) return `El valor del atributo «${k}» admite hasta 60 caracteres`;
  }
  return inventoryProblem(i) ?? lineProblem({ ...i, qty: 1 });
}

const ITEM_FIELDS = ['code', 'name', 'description', 'unit', 'price_mode', 'price_min', 'price_max', 'iva_mode', 'active', 'sort', 'family', 'attributes'] as const;
const itemValues = (i: PriceItemInput) => ITEM_FIELDS.map((k) => {
  if (k === 'name' || k === 'unit' || k === 'family') return String(i[k] ?? '').trim();
  if (k === 'attributes') return JSON.stringify(i.attributes ?? {});
  return i[k];
});

/** Estado, ubicación y enlace: `null` cuando no vienen, para conservar lo que ya tenía la unidad. */
const inventoryValues = (i: PriceItemInput) => [
  i.status ?? null,
  i.location == null ? null : i.location.trim(),
  i.listing_url == null ? null : i.listing_url.trim(),
];

/**
 * SET de inventario para un UPDATE u ON CONFLICT, con los parámetros $s (estado), $s+1 (ubicación) y $s+2 (enlace).
 * Al cambiar el estado se anota cuándo.
 */
const inventorySet = (s: number) => `status = COALESCE($${s}::text, price_items.status),
  status_changed_at = CASE WHEN $${s}::text IS NOT NULL AND $${s}::text <> price_items.status THEN now() ELSE price_items.status_changed_at END,
  location = COALESCE($${s + 1}::text, price_items.location),
  listing_url = COALESCE($${s + 2}::text, price_items.listing_url)`;

function friendlyUnique(e: any): never {
  if (e?.code === '23505') throw new Error('Ya hay un concepto con esa clave');
  throw e;
}

export async function createPriceItem(accountId: string, input: PriceItemInput): Promise<PriceItem> {
  const problem = priceItemProblem(input);
  if (problem) throw new Error(problem);
  const n = ITEM_FIELDS.length + 2;
  const r = await queryOne<{ id: string }>(
    `INSERT INTO price_items (account_id, ${ITEM_FIELDS.join(', ')}, status, location, listing_url, status_changed_at)
     VALUES ($1, ${ITEM_FIELDS.map((_, i) => `$${i + 2}`).join(', ')}, COALESCE($${n}::text, 'available'), COALESCE($${n + 1}::text, ''), COALESCE($${n + 2}::text, ''),
       CASE WHEN COALESCE($${n}::text, 'available') <> 'available' THEN now() END)
     RETURNING id`,
    [accountId, ...itemValues(input), ...inventoryValues(input)],
  ).catch(friendlyUnique);
  return (await getPriceItem(accountId, r!.id))!;
}

export async function updatePriceItem(accountId: string, id: string, input: PriceItemInput): Promise<PriceItem | null> {
  const problem = priceItemProblem(input);
  if (problem) throw new Error(problem);
  if (!UUID.test(id)) return null;
  const r = await queryOne<{ id: string }>(
    `UPDATE price_items SET ${ITEM_FIELDS.map((k, i) => `${k} = $${i + 3}`).join(', ')}, ${inventorySet(ITEM_FIELDS.length + 3)}, updated_at = now()
      WHERE account_id = $1 AND id = $2 RETURNING id`,
    [accountId, id, ...itemValues(input), ...inventoryValues(input)],
  ).catch(friendlyUnique);
  return r ? getPriceItem(accountId, r.id) : null;
}

/**
 * Cambia las fotos de una unidad (reemplaza la lista, en el orden dado). Solo imágenes de los archivos de la misma
 * cuenta y hasta MAX_ITEM_PHOTOS. Devuelve null si el concepto no es de la cuenta.
 */
export async function setPriceItemPhotos(accountId: string, itemId: string, attachmentIds: string[]): Promise<PriceItem | null> {
  if (!UUID.test(itemId)) return null;
  const ids = [...new Set(attachmentIds.map((x) => String(x).toLowerCase()))];
  if (ids.length > MAX_ITEM_PHOTOS) throw new Error(`Una unidad admite hasta ${MAX_ITEM_PHOTOS} fotos`);
  if (ids.some((x) => !UUID.test(x))) throw new Error('Alguna foto no existe');
  const ok = await withTransaction(async (client) => {
    const item = await client.query('SELECT id FROM price_items WHERE account_id = $1 AND id = $2 FOR UPDATE', [accountId, itemId]);
    if (!item.rowCount) return false;
    const found = await client.query<{ id: string; kind: string }>(
      'SELECT id::text, kind FROM attachments WHERE account_id = $1 AND id = ANY($2::uuid[]) FOR SHARE', [accountId, ids]);
    if (found.rowCount !== ids.length) throw new Error('Alguna foto no existe');
    if (found.rows.some((a) => a.kind !== 'image')) throw new Error('Solo se pueden agregar imágenes como fotos de la unidad');
    await client.query('DELETE FROM price_item_photos WHERE item_id = $1', [itemId]);
    if (ids.length) {
      await client.query(
        `INSERT INTO price_item_photos (item_id, attachment_id, sort)
         SELECT $1, a.id, a.ord - 1 FROM unnest($2::uuid[]) WITH ORDINALITY AS a(id, ord)`,
        [itemId, ids],
      );
    }
    await client.query('UPDATE price_items SET updated_at = now() WHERE id = $1', [itemId]);
    return true;
  });
  return ok ? getPriceItem(accountId, itemId) : null;
}

/** Borrar un concepto no altera las cotizaciones hechas: sus renglones guardan nombre y precio. */
export async function deletePriceItem(accountId: string, id: string): Promise<boolean> {
  return (await query('DELETE FROM price_items WHERE account_id = $1 AND id = $2 RETURNING id', [accountId, id])).length > 0;
}

/**
 * Sube muchos conceptos (CSV): crea los que no existen y actualiza los que ya tienen esa clave, todo o nada. No borra
 * lo que no venga en el archivo. Cada concepto ya viene revisado por `priceItemProblem`.
 */
export async function importPriceItems(accountId: string, items: PriceItemInput[]): Promise<{ created: number; updated: number }> {
  return withTransaction((client) => upsertPriceItems(client, accountId, items));
}

/**
 * Crea o actualiza precios por clave dentro de una transacción. Con `calculatorId` quedan marcados como de esa
 * calculadora (el cotizador escrito): así se sabe cuáles apagar si se quitan del texto.
 */
export async function upsertPriceItems(client: PoolClient, accountId: string, items: PriceItemInput[], calculatorId: string | null = null): Promise<{ created: number; updated: number }> {
  let created = 0;
  let updated = 0;
  for (const item of items) {
    const problem = priceItemProblem(item);
    if (problem) throw new Error(`${item.code}: ${problem}`);
    const n = ITEM_FIELDS.length + 3; // parámetros de inventario después de cuenta, campos y calculadora
    const { rows } = await client.query(
      `INSERT INTO price_items (account_id, ${ITEM_FIELDS.join(', ')}, calculator_id, status, location, listing_url, status_changed_at)
       VALUES ($1, ${ITEM_FIELDS.map((_, i) => `$${i + 2}`).join(', ')}, $${ITEM_FIELDS.length + 2},
         COALESCE($${n}::text, 'available'), COALESCE($${n + 1}::text, ''), COALESCE($${n + 2}::text, ''),
         CASE WHEN COALESCE($${n}::text, 'available') <> 'available' THEN now() END)
       ON CONFLICT (account_id, code) DO UPDATE SET ${ITEM_FIELDS.filter((k) => k !== 'code').map((k) => `${k} = EXCLUDED.${k}`).join(', ')},
         calculator_id = COALESCE(EXCLUDED.calculator_id, price_items.calculator_id), ${inventorySet(n)}, updated_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [accountId, ...itemValues(item), calculatorId, ...inventoryValues(item)],
    );
    if (rows[0].inserted) created++;
    else updated++;
  }
  return { created, updated };
}

/** Apaga (no borra) los precios de una calculadora que ya no vienen en su texto. */
export async function deactivateCalculatorItems(client: PoolClient, accountId: string, calculatorId: string, keepCodes: string[]): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE price_items SET active = false, updated_at = now()
      WHERE account_id = $1 AND calculator_id = $2 AND active AND NOT (upper(code) = ANY($3::text[]))`,
    [accountId, calculatorId, keepCodes.map((c) => c.toUpperCase())],
  );
  return rowCount ?? 0;
}

/* ------------------------------ Cotizaciones ------------------------------ */

export interface NewQuote {
  accountId: string;
  kind: QuoteKind;
  status: QuoteStatus;
  source: QuoteSource;
  lines: (LineInput & { price_item_id?: string | null })[];
  chatbotId?: string | null;
  conversationId?: string | null;
  contactId?: string | null;
  requestId?: number | null;
  pipelineCardId?: number | null;
  templateId?: string | null;
  notes?: string;
  customer?: Record<string, string>;
  business?: Record<string, string>;
  userId?: string | null;
  /** Fecha de hoy (`YYYY-MM-DD`) en la zona del negocio; de ella sale la vigencia. */
  today: string;
  /** Operación del motor que la creó: si se reintenta tras un reinicio, se reutiliza en vez de crear otra. */
  operation?: string;
  /** Si salió de una calculadora: cuál, en qué versión y con qué datos (para reproducirla). */
  calculator?: { id: string; version: number; inputs: Record<string, unknown> } | null;
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function insertLines(db: Queryable, quoteId: string, priced: PricedQuote, src: NewQuote['lines'], edited = false) {
  for (const [i, l] of priced.lines.entries()) {
    // La línea solo se liga a un concepto de la lista de precios de la misma cuenta que la cotización: un id de otra
    // cuenta se guarda vacío (si esa cuenta borrara su concepto, no tocaría cotizaciones ajenas).
    await db.query(
      `INSERT INTO quote_lines (quote_id, position, price_item_id, code, name, description, unit, qty, price_mode, price_min,
         price_max, iva_mode, amount_min, amount_max, edited_by_team)
       VALUES ($1, $2, (SELECT p.id FROM price_items p JOIN quotes q ON q.account_id = p.account_id WHERE p.id = $3 AND q.id = $1),
         $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [quoteId, i + 1, src[i].price_item_id ?? null, l.code ?? '', l.name, l.description ?? '', l.unit ?? 'servicio', l.qty,
        l.price_mode, l.price_min, l.price_max, l.iva_mode, l.amount_min, l.amount_max, edited],
    );
  }
}

const linesOf = async (db: Queryable, quoteId: string) =>
  (await db.query('SELECT * FROM quote_lines WHERE quote_id = $1 ORDER BY position', [quoteId])).rows.map(lineRow);

/**
 * Crea una cotización con su folio (reservado en la misma transacción, sin huecos por fallas), sus renglones y el primer
 * evento del historial. Una final necesita que todos los precios sean exactos.
 */
export async function createQuote(input: NewQuote): Promise<Quote> {
  return withTransaction(async (client) => {
    const settings = await getQuoteSettings(input.accountId, client);
    const priced = priceQuote(input.lines, settings);
    if (input.kind === 'final' && !priced.can_be_final) throw new Error('Una cotización final necesita precio exacto en todos los conceptos');
    const folioRow = (await client.query(
      'UPDATE quote_settings SET next_folio = next_folio + 1 WHERE account_id = $1 RETURNING folio_prefix, next_folio - 1 AS n',
      [input.accountId],
    )).rows[0];
    const folio = `${folioRow.folio_prefix}${String(folioRow.n).padStart(4, '0')}`;
    const q = (await client.query(
      `INSERT INTO quotes (account_id, chatbot_id, conversation_id, contact_id, request_id, pipeline_card_id, template_id, folio,
         kind, status, source, currency, iva_rate, subtotal_min, subtotal_max, iva_min, iva_max, total_min, total_max, open_ended,
         has_tbd, notes, valid_until, customer_snapshot, business_snapshot, calculator_id, calculator_version, calculator_inputs)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
       RETURNING *`,
      [input.accountId, input.chatbotId ?? null, input.conversationId ?? null, input.contactId ?? null, input.requestId ?? null,
        input.pipelineCardId ?? null, input.templateId ?? null, folio, input.kind, input.status, input.source, settings.currency,
        settings.iva_rate, priced.subtotal_min, priced.subtotal_max, priced.iva_min, priced.iva_max, priced.total_min,
        priced.total_max, priced.open_ended, priced.has_tbd, (input.notes ?? '').slice(0, 2000),
        addDays(input.today, settings.validity_days), input.customer ?? {}, input.business ?? {},
        input.calculator?.id ?? null, input.calculator?.version ?? null, input.calculator ? JSON.stringify(input.calculator.inputs) : null],
    )).rows[0];
    await insertLines(client, q.id, priced, input.lines);
    await addQuoteEvent(q.id, 'created', { kind: input.kind, status: input.status, source: input.source, ...(input.operation ? { operation: input.operation } : {}) }, input.userId ?? null, client);
    return { ...quoteRow(q), lines: await linesOf(client, q.id) };
  });
}

export async function getQuote(accountId: string, id: string): Promise<Quote | null> {
  const r = await queryOne('SELECT * FROM quotes WHERE account_id = $1 AND id = $2', [accountId, id]);
  return r ? { ...quoteRow(r), lines: await linesOf(pooled, id) } : null;
}

/** Busca una cotización solo por su id (la ruta luego verifica la cuenta). */
export async function findQuote(id: string): Promise<Quote | null> {
  if (!UUID.test(id)) return null;
  const r = await queryOne('SELECT account_id FROM quotes WHERE id = $1', [id]);
  return r ? getQuote(r.account_id, id) : null;
}

export interface QuoteFilters {
  status?: QuoteStatus;
  kind?: QuoteKind;
  chatbotId?: string;
  conversationId?: string;
  contactId?: string;
  /** Folio o nombre del cliente. */
  search?: string;
  limit?: number;
}

export async function listQuotes(accountId: string, f: QuoteFilters = {}): Promise<Quote[]> {
  const where = ['account_id = $1'];
  const params: unknown[] = [accountId];
  const add = (column: string, v: unknown) => { params.push(v); where.push(`${column} = $${params.length}`); };
  if (f.status) add('status', f.status);
  if (f.kind) add('kind', f.kind);
  if (f.chatbotId) add('chatbot_id', f.chatbotId);
  if (f.conversationId) add('conversation_id', f.conversationId);
  if (f.contactId) add('contact_id', f.contactId);
  if (f.search?.trim()) {
    params.push(`%${f.search.trim().replace(/[%_\\]/g, '\\$&')}%`);
    where.push(`(folio ILIKE $${params.length} OR customer_snapshot->>'nombre' ILIKE $${params.length})`);
  }
  params.push(Math.min(Math.max(f.limit ?? 100, 1), 500));
  const rows = await query(`SELECT * FROM quotes WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`, params);
  return rows.map(quoteRow);
}

/** Cotización que creó una operación del motor (para no duplicarla si la operación se repite tras un reinicio). */
export async function quoteByOperation(accountId: string, operation: string): Promise<Quote | null> {
  const r = await queryOne(
    `SELECT q.id FROM quote_events e JOIN quotes q ON q.id = e.quote_id
      WHERE e.type = 'created' AND e.detail->>'operation' = $2 AND q.account_id = $1 LIMIT 1`,
    [accountId, operation],
  );
  return r ? getQuote(accountId, r.id) : null;
}

/** Cotización abierta de una conversación (en preparación, por aprobar o aprobada sin enviar). */
export async function openQuoteForConversation(accountId: string, conversationId: string): Promise<Quote | null> {
  const r = await queryOne(
    `SELECT * FROM quotes WHERE account_id = $1 AND conversation_id = $2 AND status = ANY($3) ORDER BY created_at DESC LIMIT 1`,
    [accountId, conversationId, OPEN_STATUSES],
  );
  return r ? quoteRow(r) : null;
}

/** Última cotización enviada en una conversación, con sus renglones. */
export async function lastSentQuote(accountId: string, conversationId: string): Promise<Quote | null> {
  const r = await queryOne(
    `SELECT * FROM quotes WHERE account_id = $1 AND conversation_id = $2 AND status IN ('sent', 'expired') ORDER BY sent_at DESC NULLS LAST LIMIT 1`,
    [accountId, conversationId],
  );
  return r ? { ...quoteRow(r), lines: await linesOf(pooled, r.id) } : null;
}

/** Cotización abierta de una solicitud (en preparación, por aprobar o aprobada sin enviar). */
export async function openQuoteForRequest(accountId: string, requestId: number): Promise<Quote | null> {
  const r = await queryOne(
    `SELECT * FROM quotes WHERE account_id = $1 AND request_id = $2 AND status = ANY($3) ORDER BY created_at DESC LIMIT 1`,
    [accountId, requestId, OPEN_STATUSES],
  );
  return r ? quoteRow(r) : null;
}

export async function addQuoteEvent(quoteId: string, type: string, detail: Record<string, unknown> = {}, userId: string | null = null, db: Queryable = pooled) {
  await db.query('INSERT INTO quote_events (quote_id, type, user_id, detail) VALUES ($1, $2, $3, $4)', [quoteId, type, userId, detail]);
}

export async function listQuoteEvents(accountId: string, quoteId: string) {
  return query(
    `SELECT e.id, e.type, e.detail, e.created_at, u.name AS user_name FROM quote_events e
       JOIN quotes q ON q.id = e.quote_id LEFT JOIN users u ON u.id = e.user_id
      WHERE q.account_id = $1 AND e.quote_id = $2 ORDER BY e.created_at, e.id`,
    [accountId, quoteId],
  );
}

/**
 * Cambia el estado solo si el actual lo permite (dos personas aprobando a la vez: gana una). Devuelve la cotización
 * actualizada o `null` si no se pudo.
 */
export async function transitionQuote(
  accountId: string, id: string, to: QuoteStatus,
  opts: { userId?: string | null; detail?: Record<string, unknown>; set?: Partial<Pick<Quote, 'rejected_reason' | 'docx_path' | 'pdf_path' | 'pdf_sha256'>> } = {},
): Promise<Quote | null> {
  return withTransaction(async (client) => {
    const cur = (await client.query('SELECT status FROM quotes WHERE account_id = $1 AND id = $2 FOR UPDATE', [accountId, id])).rows[0];
    if (!cur || !canTransition(cur.status, to)) return null;
    const extra: string[] = [];
    const params: unknown[] = [accountId, id, to];
    for (const [k, v] of Object.entries(opts.set ?? {})) { params.push(v); extra.push(`${k} = $${params.length}`); }
    if (to === 'approved' || (to === 'sent' && cur.status === 'pending_approval')) {
      params.push(opts.userId ?? null);
      extra.push(`approved_by = $${params.length}, approved_at = now()`);
    }
    if (to === 'sent') extra.push('sent_at = now()');
    if (to === 'accepted') {
      params.push(opts.userId ?? null);
      extra.push(`accepted_by = $${params.length}, accepted_at = now()`);
    }
    const r = (await client.query(
      `UPDATE quotes SET status = $3, updated_at = now()${extra.length ? `, ${extra.join(', ')}` : ''} WHERE account_id = $1 AND id = $2 RETURNING *`,
      params,
    )).rows[0];
    await addQuoteEvent(id, to, { from: cur.status, ...opts.detail }, opts.userId ?? null, client);
    return quoteRow(r);
  });
}

/** El equipo corrige los renglones antes de aprobar: se recalculan los totales con el IVA con que se cotizó. */
export async function replaceQuoteLines(
  accountId: string, id: string, lines: NewQuote['lines'], opts: { notes?: string; userId?: string | null; kind?: QuoteKind } = {},
): Promise<Quote | null> {
  return withTransaction(async (client) => {
    const cur = (await client.query('SELECT * FROM quotes WHERE account_id = $1 AND id = $2 FOR UPDATE', [accountId, id])).rows[0];
    if (!cur || !['draft', 'pending_approval', 'failed'].includes(cur.status)) return null;
    const priced = priceQuote(lines, { iva_rate: Number(cur.iva_rate) });
    const kind = opts.kind ?? cur.kind;
    if (kind === 'final' && !priced.can_be_final) throw new Error('Una cotización final necesita precio exacto en todos los conceptos');
    await client.query('DELETE FROM quote_lines WHERE quote_id = $1', [id]);
    await insertLines(client, id, priced, lines, true);
    const r = (await client.query(
      `UPDATE quotes SET kind = $3, subtotal_min = $4, subtotal_max = $5, iva_min = $6, iva_max = $7, total_min = $8, total_max = $9,
         open_ended = $10, has_tbd = $11, notes = COALESCE($12, notes), docx_path = NULL, pdf_path = NULL, pdf_sha256 = NULL,
         updated_at = now()
       WHERE account_id = $1 AND id = $2 RETURNING *`,
      [accountId, id, kind, priced.subtotal_min, priced.subtotal_max, priced.iva_min, priced.iva_max, priced.total_min,
        priced.total_max, priced.open_ended, priced.has_tbd, opts.notes === undefined ? null : opts.notes.slice(0, 2000)],
    )).rows[0];
    await addQuoteEvent(id, 'edited', { lines: lines.length, kind }, opts.userId ?? null, client);
    return { ...quoteRow(r), lines: await linesOf(client, id) };
  });
}

/** Las cotizaciones enviadas o por aprobar cuya vigencia ya pasó se marcan vencidas. Devuelve cuántas. */
export async function expireQuotes(today: string, accountId?: string, onExpired?: (q: Quote) => void): Promise<number> {
  const rows = await query(
    `UPDATE quotes SET status = 'expired', updated_at = now()
      WHERE valid_until < $1 AND status IN ('pending_approval', 'approved', 'sent') AND ($2::uuid IS NULL OR account_id = $2) RETURNING *`,
    [today, accountId ?? null],
  );
  for (const r of rows) {
    await addQuoteEvent(r.id, 'expired');
    // Solo las que llegaron al cliente le interesan al seguimiento (una por aprobar que vence no la vio nadie), y no las
    // que el cliente ya dijo que acepta (el equipo las está confirmando).
    if (onExpired && r.conversation_id && r.sent_at && !r.customer_accepted_at) {
      try { onExpired(quoteRow(r)); } catch { /* un aviso que falla no detiene el vencimiento de las demás */ }
    }
  }
  return rows.length;
}

/**
 * Cotizaciones enviadas (sin aceptar, ni siquiera de palabra en el chat) a las que les quedan exactamente alguno de `days` días de vigencia y que todavía no
 * avisaron con esos días: deja el aviso en su historial y las devuelve. Dos tareas al mismo tiempo no avisan dos veces.
 */
export async function claimExpiringQuotes(accountId: string, today: string, days: number[]): Promise<(Quote & { days_left: number })[]> {
  if (!days.length) return [];
  return withTransaction(async (client) => {
    const rows = (await client.query(
      `SELECT q.*, (q.valid_until - $2::date) AS days_left FROM quotes q
        WHERE q.account_id = $1 AND q.status = 'sent' AND q.conversation_id IS NOT NULL AND q.customer_accepted_at IS NULL
          AND (q.valid_until - $2::date) = ANY($3::int[])
          AND NOT EXISTS (SELECT 1 FROM quote_events e WHERE e.quote_id = q.id AND e.type = 'expiring'
                           AND e.detail->>'days_left' = (q.valid_until - $2::date)::text)
        FOR UPDATE OF q SKIP LOCKED`,
      [accountId, today, days],
    )).rows;
    for (const r of rows) await addQuoteEvent(r.id, 'expiring', { days_left: Number(r.days_left) }, null, client);
    return rows.map((r) => ({ ...quoteRow(r), days_left: Number(r.days_left) }));
  });
}

/**
 * El cliente dijo en el chat que acepta la cotización: se anota una sola vez, con sus palabras. Solo una enviada (ni
 * vencida ni ya aceptada). `null` si no aplica o ya estaba anotada.
 */
export async function markCustomerAccepted(accountId: string, id: string, words: string): Promise<Quote | null> {
  const r = await queryOne(
    `UPDATE quotes SET customer_accepted_at = now(), customer_accepted_text = $3, updated_at = now()
      WHERE account_id = $1 AND id = $2 AND status = 'sent' AND customer_accepted_at IS NULL RETURNING *`,
    [accountId, id, words.slice(0, 300)],
  );
  if (!r) return null;
  await addQuoteEvent(id, 'customer_accepted', { text: words.slice(0, 300) });
  return quoteRow(r);
}

/** Guarda dónde quedaron el Word y el PDF generados. */
export async function setQuoteFiles(accountId: string, id: string, files: { docx_path: string; pdf_path: string; pdf_sha256: string }) {
  await query(
    'UPDATE quotes SET docx_path = $3, pdf_path = $4, pdf_sha256 = $5, updated_at = now() WHERE account_id = $1 AND id = $2',
    [accountId, id, files.docx_path, files.pdf_path, files.pdf_sha256],
  );
}

/* ------------------------------ Formatos (plantillas de Word) ------------------------------ */

export interface QuoteTemplate {
  id: string;
  account_id: string;
  name: string;
  version: number;
  file_path: string;
  sha256: string;
  size_bytes: number;
  placeholders: string[];
  status: 'active' | 'archived';
  created_by: string | null;
  created_at: Date;
}

export async function listTemplates(accountId: string): Promise<QuoteTemplate[]> {
  return query('SELECT * FROM quote_templates WHERE account_id = $1 ORDER BY status, name, version DESC', [accountId]);
}

export async function findTemplate(id: string): Promise<QuoteTemplate | null> {
  if (!UUID.test(id)) return null;
  return queryOne('SELECT * FROM quote_templates WHERE id = $1', [id]);
}

/**
 * Formato con que se cotiza: el elegido en el agente (si se subió una versión nueva, la vigente con ese nombre) o, si no
 * hay uno elegido, el más reciente de la cuenta. `null` = el formato del sistema.
 */
export async function resolveTemplate(accountId: string, id?: string | null): Promise<QuoteTemplate | null> {
  if (id && UUID.test(id)) {
    const t = await queryOne<QuoteTemplate>('SELECT * FROM quote_templates WHERE account_id = $1 AND id = $2', [accountId, id]);
    if (t?.status === 'active') return t;
    if (t) {
      const current = await queryOne<QuoteTemplate>(`SELECT * FROM quote_templates WHERE account_id = $1 AND name = $2 AND status = 'active' ORDER BY version DESC LIMIT 1`, [accountId, t.name]);
      if (current) return current;
    }
  }
  return queryOne(`SELECT * FROM quote_templates WHERE account_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`, [accountId]);
}

/** Una subida con el mismo nombre es una versión nueva: la anterior se archiva (las cotizaciones hechas la conservan). */
export async function insertTemplate(t: { id: string; accountId: string; name: string; filePath: string; sha256: string; size: number; placeholders: string[]; createdBy: string | null }): Promise<QuoteTemplate> {
  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`quote-template:${t.accountId}:${t.name}`]);
    const prev = (await client.query('SELECT COALESCE(max(version), 0) AS v FROM quote_templates WHERE account_id = $1 AND name = $2', [t.accountId, t.name])).rows[0].v;
    await client.query(`UPDATE quote_templates SET status = 'archived' WHERE account_id = $1 AND name = $2 AND status = 'active'`, [t.accountId, t.name]);
    return (await client.query(
      `INSERT INTO quote_templates (id, account_id, name, version, file_path, sha256, size_bytes, placeholders, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9) RETURNING *`,
      [t.id, t.accountId, t.name, Number(prev) + 1, t.filePath, t.sha256, t.size, JSON.stringify(t.placeholders), t.createdBy],
    )).rows[0];
  });
}

export async function archiveTemplate(accountId: string, id: string): Promise<boolean> {
  return (await query(`UPDATE quote_templates SET status = 'archived' WHERE account_id = $1 AND id = $2 RETURNING id`, [accountId, id])).length > 0;
}
