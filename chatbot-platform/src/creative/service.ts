/**
 * Productos del módulo Contenido. Los datos y las fotos viven en Riverrun (`creative_products` y la carpeta de la
 * cuenta) y se copian al motor: cada producto es un proyecto del motor. Si el motor no responde al guardar, el producto
 * queda guardado como «pendiente de copiar» y se copia antes del siguiente trabajo.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { HttpError, notFound } from '../access.js';
import { query, queryOne, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { attachmentAbsolutePath } from '../attachments.js';
import fs from 'node:fs/promises';
import { PHOTOS_PER_PRODUCT, photoTypeOrThrow, productDir, productPhotoPath, removeRel, writeNew, jobDir } from './files.js';
import * as motor from './motor-client.js';
import { MotorError } from './motor-client.js';

export const PRODUCTS_PER_ACCOUNT = 500;
/** Tope del pedido del negocio (el mismo del motor: BRIEF_MAX en vidios/service_models.py). */
export const BRIEF_MAX = 1500;

export interface Photo { id: string; name: string; file_path: string; sha256: string; mime: string; size: number }
export interface ProductRow {
  id: string; account_id: string; title: string; description: string; price: string; price_before: string; currency: string;
  subject_type: string; copy: Record<string, string>; specs: { label: string; value: string }[]; photos: Photo[]; brief: string;
  source: 'manual' | 'shopify' | 'motor'; source_ref: string; cutout_status: string; cutout_approved: boolean; motor_synced: boolean;
  created_at: Date; updated_at: Date;
}

const Text = (max: number) => z.string().trim().max(max);
export const ProductBody = z.object({
  title: z.string().trim().min(1, 'Escribe el nombre del producto').max(200),
  description: Text(5000).default(''),
  /** Texto tal cual lo muestra el negocio ("$899 MXN"); vacío = sin precio. Nunca se inventa. */
  price: Text(60).default(''),
  price_before: Text(60).default(''),
  currency: z.union([z.literal(''), z.string().regex(/^[A-Z]{3}$/, 'Moneda de 3 letras, como MXN')]).default(''),
  subject_type: z.string().trim().max(40).regex(/^[a-z0-9_-]*$/, 'Tipo de producto inválido').default(''),
  copy: z.object({ title: Text(200).default(''), subtitle: Text(200).default(''), cta: Text(80).default('') }).default({ title: '', subtitle: '', cta: '' }),
  // Topes del motor (vidios/service_models.py): hasta 8, etiqueta de 40 y valor de 60 caracteres.
  specs: z.array(z.object({ label: Text(40).min(1), value: Text(60).min(1) })).max(8, 'Máximo 8 especificaciones').default([]),
  /** Lo que pide el negocio para las fotos y videos, en sus palabras; el motor lo vuelve dirección de arte. */
  brief: Text(BRIEF_MAX).default(''),
});
/**
 * Editar: solo cambia lo que viene. Sin los valores por omisión (Zod 4 los aplica aunque el campo sea opcional), un PUT
 * con solo `title` borraría el pedido, la descripción o el precio guardados.
 */
const withoutDefault = (s: z.ZodType) => (s instanceof z.ZodDefault ? (s.unwrap() as z.ZodType) : s);
export const ProductPatch = z.object(Object.fromEntries(Object.entries(ProductBody.shape).map(([k, s]) => [k, withoutDefault(s as z.ZodType).optional()]))) as unknown as ReturnType<typeof ProductBody.partial>;

export const publicPhoto = (productId: string) => (p: Photo) => ({ id: p.id, name: p.name, sha256: p.sha256, mime: p.mime, size: p.size, synced: !!p.name, url: `/api/creative/products/${productId}/photos/${p.id}/file` });
export const publicProduct = (p: ProductRow) => ({
  id: p.id, account_id: p.account_id, title: p.title, description: p.description, price: p.price, price_before: p.price_before, currency: p.currency,
  subject_type: p.subject_type, copy: p.copy, specs: p.specs, brief: p.brief ?? '', photos: p.photos.map(publicPhoto(p.id)), source: p.source, source_ref: p.source_ref,
  cutout_status: p.cutout_status, cutout_approved: p.cutout_approved, synced: p.motor_synced && p.photos.every((ph) => !!ph.name),
  created_at: p.created_at, updated_at: p.updated_at,
});

export async function getProduct(accountId: string, id: string): Promise<ProductRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Producto no encontrado');
  const p = await queryOne<ProductRow>(`SELECT * FROM creative_products WHERE id = $1 AND account_id = $2`, [id, accountId]);
  if (!p) throw notFound('Producto no encontrado');
  return p;
}

export async function listProducts(accountId: string): Promise<ProductRow[]> {
  return query<ProductRow>(`SELECT * FROM creative_products WHERE account_id = $1 ORDER BY created_at DESC LIMIT ${PRODUCTS_PER_ACCOUNT}`, [accountId]);
}

const motorProduct = (p: ProductRow): motor.MotorProduct => ({
  title: p.title, description: p.description, price: p.price, price_before: p.price_before, subject_type: p.subject_type,
  copy: { title: p.copy?.title ?? '', subtitle: p.copy?.subtitle ?? '', cta: p.copy?.cta ?? '' }, specs: p.specs ?? [], variants: 1,
  brief: p.brief ?? '',
});

/** Copia al motor los datos y las fotos que le falten. Lanza el error del motor si no se puede. */
export async function syncProduct(p: ProductRow): Promise<ProductRow> {
  if (!p.motor_synced) {
    await motor.putProduct(p.account_id, p.id, motorProduct(p));
    await query(`UPDATE creative_products SET motor_synced = true WHERE id = $1 AND date_trunc('milliseconds', updated_at) = $2`, [p.id, p.updated_at]);
  }
  for (const ph of p.photos.filter((x) => !x.name)) {
    const buffer = await fs.readFile(attachmentAbsolutePath(ph.file_path));
    const r = await motor.uploadPhoto(p.account_id, p.id, { buffer, filename: `${ph.id}${ph.mime === 'image/heic' ? '.heic' : ph.mime === 'image/png' ? '.png' : ph.mime === 'image/webp' ? '.webp' : '.jpg'}`, mime: ph.mime });
    await query(
      `UPDATE creative_products SET photos = (SELECT jsonb_agg(CASE WHEN e->>'id' = $2 THEN e || jsonb_build_object('name', $3::text) ELSE e END ORDER BY o) FROM jsonb_array_elements(photos) WITH ORDINALITY AS t(e, o)) WHERE id = $1`,
      [p.id, ph.id, r.name],
    );
  }
  return getProduct(p.account_id, p.id);
}

/** Intenta copiar al motor sin fallar la petición: lo guardado ya está seguro en Riverrun. */
async function trySync(p: ProductRow): Promise<{ product: ProductRow; sync_error?: string }> {
  try {
    return { product: await syncProduct(p) };
  } catch (e) {
    if (!(e instanceof MotorError)) throw e;
    await logEvent({ level: 'warn', source: 'system', message: `Contenido: no se pudo copiar el producto al motor (${e.code})`, accountId: p.account_id });
    return { product: await getProduct(p.account_id, p.id), sync_error: e.message };
  }
}

export async function createProduct(accountId: string, body: z.infer<typeof ProductBody>) {
  const n = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM creative_products WHERE account_id = $1`, [accountId]))?.n ?? 0;
  if (n >= PRODUCTS_PER_ACCOUNT) throw new HttpError(400, `Máximo ${PRODUCTS_PER_ACCOUNT} productos por cuenta`);
  const p = (await queryOne<ProductRow>(
    `INSERT INTO creative_products (account_id, title, description, price, price_before, currency, subject_type, copy, specs, brief) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [accountId, body.title, body.description, body.price, body.price_before, body.currency, body.subject_type, JSON.stringify(body.copy), JSON.stringify(body.specs), body.brief],
  ))!;
  return trySync(p);
}

export async function updateProduct(accountId: string, id: string, patch: z.infer<typeof ProductPatch>) {
  const cur = await getProduct(accountId, id);
  const next = ProductBody.parse({ ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
  const p = (await queryOne<ProductRow>(
    `UPDATE creative_products SET title=$3, description=$4, price=$5, price_before=$6, currency=$7, subject_type=$8, copy=$9, specs=$10, brief=$11, motor_synced=false, updated_at=now()
     WHERE id=$1 AND account_id=$2 RETURNING *`,
    [id, accountId, next.title, next.description, next.price, next.price_before, next.currency, next.subject_type, JSON.stringify(next.copy), JSON.stringify(next.specs), next.brief],
  ))!;
  return trySync(p);
}

async function assertNoOpenJob(productId: string) {
  const open = await queryOne(`SELECT 1 FROM creative_jobs WHERE product_id = $1 AND status IN ('queued', 'running') LIMIT 1`, [productId]);
  if (open) throw new HttpError(409, 'Este producto tiene un trabajo en curso. Espera a que termine o cancélalo.', undefined, { code: 'busy' });
}

export async function deleteProduct(accountId: string, id: string): Promise<void> {
  const p = await getProduct(accountId, id);
  await assertNoOpenJob(p.id);
  // El producto queda bloqueado mientras se borra (un trabajo nuevo espera) y se revisa otra vez que no tenga uno
  // abierto. Si aun así choca con la regla de la tabla (un trabajo abierto necesita su producto), se responde «ocupado».
  const busy = () => new HttpError(409, 'Este producto tiene un trabajo en curso. Espera a que termine o cancélalo.', undefined, { code: 'busy' });
  const jobs = await withTransaction(async (client) => {
    const locked = await client.query(`SELECT id FROM creative_products WHERE id = $1 AND account_id = $2 FOR UPDATE`, [p.id, accountId]);
    if (!locked.rowCount) throw notFound('Producto no encontrado');
    const open = await client.query(`SELECT 1 FROM creative_jobs WHERE product_id = $1 AND status IN ('queued', 'running') LIMIT 1`, [p.id]);
    if (open.rowCount) throw busy();
    try {
      await motor.deleteProduct(accountId, p.id);
    } catch (e) {
      // Lo que el motor no tiene (o un motor apagado) no impide borrar lo de Riverrun; una falla del motor sí.
      if (!(e instanceof MotorError) || !['not_found', 'motor_not_configured'].includes(e.code)) throw e;
    }
    const used = (await client.query<{ id: string }>(`SELECT DISTINCT job_id AS id FROM creative_assets WHERE product_id = $1`, [p.id])).rows;
    await client.query(`DELETE FROM creative_products WHERE id = $1 AND account_id = $2`, [p.id, accountId]);
    return used;
  }).catch((e: unknown) => {
    if ((e as { code?: string })?.code === '23514') throw busy();
    throw e;
  });
  await removeRel(productDir(accountId, p.id), true);
  for (const j of jobs) {
    const left = await queryOne(`SELECT 1 FROM creative_assets WHERE job_id = $1 LIMIT 1`, [j.id]);
    if (!left) await removeRel(jobDir(accountId, j.id), true);
  }
  await logEvent({ level: 'info', source: 'admin', message: `Contenido: producto borrado (${p.title.slice(0, 80)})`, accountId });
}

export async function addPhoto(accountId: string, id: string, buffer: Buffer) {
  const p = await getProduct(accountId, id);
  if (p.photos.length >= PHOTOS_PER_PRODUCT) throw new HttpError(400, `Máximo ${PHOTOS_PER_PRODUCT} fotos por producto`);
  const type = photoTypeOrThrow(buffer, 'photo');
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (p.photos.some((ph) => ph.sha256 === sha256)) throw new HttpError(409, 'Esa foto ya está en el producto');
  const rel = productPhotoPath(accountId, p.id, type.ext);
  await writeNew(rel, buffer);
  const photo: Photo = { id: crypto.randomUUID(), name: '', file_path: rel, sha256, mime: type.mime, size: buffer.length };
  const row = await queryOne<ProductRow>(`UPDATE creative_products SET photos = photos || $3::jsonb, updated_at = now() WHERE id = $1 AND account_id = $2 RETURNING *`, [p.id, accountId, JSON.stringify([photo])]);
  if (!row) {
    await removeRel(rel);
    throw notFound('Producto no encontrado');
  }
  return trySync(row);
}

export async function removePhoto(accountId: string, id: string, photoId: string) {
  const p = await getProduct(accountId, id);
  const ph = p.photos.find((x) => x.id === photoId);
  if (!ph) throw notFound('Foto no encontrada');
  await assertNoOpenJob(p.id);
  if (ph.name) {
    try {
      await motor.deletePhoto(accountId, p.id, ph.name);
    } catch (e) {
      if (!(e instanceof MotorError) || e.code !== 'not_found') throw e;
    }
  }
  const row = (await queryOne<ProductRow>(
    `UPDATE creative_products SET photos = coalesce((SELECT jsonb_agg(e ORDER BY o) FROM jsonb_array_elements(photos) WITH ORDINALITY AS t(e, o) WHERE e->>'id' <> $3), '[]'::jsonb), updated_at = now() WHERE id = $1 AND account_id = $2 RETURNING *`,
    [p.id, accountId, photoId],
  ))!;
  await removeRel(ph.file_path);
  return publicProduct(row);
}

export function photoFile(p: ProductRow, photoId: string): Photo {
  const ph = p.photos.find((x) => x.id === photoId);
  if (!ph) throw notFound('Foto no encontrada');
  return ph;
}

/* ------------------------------ Recorte ------------------------------ */

const statusOf = (s: string) => (['pending', 'review', 'approved', 'rejected', 'error'].includes(s) ? s : 'none');

export async function cutout(accountId: string, id: string) {
  const p = await getProduct(accountId, id);
  const c = await motor.getCutout(accountId, p.id);
  await query(`UPDATE creative_products SET cutout_status = $2, cutout_approved = $3 WHERE id = $1`, [p.id, statusOf(c.status), c.status === 'approved']);
  return { status: c.status, hero_photo: heroPhoto(p, c.hero_ref), has_file: !!c.file, error: c.error ?? null };
}

/** El motor dice la foto principal como `refs/<nombre>`: se traduce a la foto de Riverrun. */
function heroPhoto(p: ProductRow, ref: string | null | undefined): string | null {
  const name = ref?.startsWith('refs/') ? ref.slice(5) : null;
  return p.photos.find((ph) => ph.name && ph.name === name)?.id ?? null;
}

export async function cutoutFile(accountId: string, id: string) {
  const p = await getProduct(accountId, id);
  const c = await motor.getCutout(accountId, p.id);
  if (!c.file) throw notFound('Todavía no hay recorte');
  return motor.fetchFile(accountId, p.id, c.file, 20 * 1024 * 1024);
}

export async function reviewCutout(accountId: string, id: string, o: { approve: boolean; photo_id?: string }) {
  let p = await getProduct(accountId, id);
  await assertNoOpenJob(p.id);
  let foto: string | undefined;
  if (o.photo_id) {
    if (!p.photos.some((x) => x.id === o.photo_id)) throw notFound('Foto no encontrada');
    p = await syncProduct(p);
    foto = `refs/${photoFile(p, o.photo_id).name}`;
  }
  const r = await motor.approveCutout(accountId, p.id, { aprobar: o.approve, ...(foto ? { foto } : {}) });
  const status = r.status ?? (foto ? 'review' : o.approve ? 'approved' : 'rejected');
  await query(`UPDATE creative_products SET cutout_status = $2, cutout_approved = $3 WHERE id = $1`, [p.id, statusOf(status), status === 'approved']);
  await logEvent({ level: 'info', source: 'admin', message: `Contenido: recorte ${foto ? 'con otra foto' : o.approve ? 'aprobado' : 'rechazado'} (${p.title.slice(0, 80)})`, accountId });
  return { status, hero_photo: heroPhoto(p, r.hero_ref), has_file: !!r.file, error: r.error ?? null };
}
