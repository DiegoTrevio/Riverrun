import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../access.js';
import { ATTACHMENT_MAX_BYTES, attachmentAbsolutePath, identifyAttachment } from '../attachments.js';
import { clientForAccount } from '../channels/zernio.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { hmac, safeEqual } from '../secret.js';

/**
 * Fotos y videos de las publicaciones. Zernio borra a los 7 días lo que se sube y no se publica, así que Riverrun guarda
 * su copia: antes de mandar una publicación, lo que ya está por vencer se vuelve a subir. La publicación conserva siempre
 * la dirección con que se guardó (y su firma); la vigente se busca al mandarla.
 */

/** Un video se sube entero a la red; más que esto tarda demasiado. */
export const MEDIA_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
const DAY_MS = 86400_000;
/** Zernio borra a los 7 días: se renueva antes, con margen. */
export const MEDIA_MAX_AGE_MS = 5 * DAY_MS;
/** Un reenvío lleva la misma llave de idempotencia, así que manda lo mismo mientras siga vigente. */
const MEDIA_RESEND_AGE_MS = 6.5 * DAY_MS;
/** Lo que nadie llegó a usar se borra pronto; la copia de lo ya publicado se guarda un tiempo para poder duplicarlo. */
const UNUSED_DAYS = 7;
const PUBLISHED_DAYS = 90;
const PRUNE_BATCH = 200;

export type PostMedia = { url: string; type: string };

/** El tope de una foto o un video de publicación, con el aviso que ve el negocio. */
export function assertMediaSize(type: string, bytes: number) {
  const max = type === 'video' ? MEDIA_VIDEO_MAX_BYTES : ATTACHMENT_MAX_BYTES;
  const mb = Math.round(max / 1024 / 1024);
  if (bytes > max) throw new HttpError(400, type === 'video' ? `El video supera ${mb} MB` : `La foto supera ${mb} MB`);
}

const mediaToken = (accountId: string, url: string, type: string) => hmac(`social-media:${accountId}:${url}:${type}`);
export const validMediaToken = (accountId: string, m: { url: string; type: string; token: string }) => safeEqual(m.token, mediaToken(accountId, m.url, m.type));

export function identifyMedia(buffer: Buffer, fileName: string) {
  const type = identifyAttachment(buffer, fileName);
  // HEIC y AVIF también empiezan con "ftyp": no son video, y las redes no los aceptan.
  const brand = buffer.subarray(8, 12).toString('latin1');
  const okVideo = !!type && ['video/mp4', 'video/quicktime'].includes(type.mime) && !/^(heic|heix|hevc|mif1|msf1|avif|avis)$/.test(brand);
  if (!type || !(['image/jpeg', 'image/png', 'image/webp'].includes(type.mime) || okVideo)) throw new HttpError(400, 'Sube una foto (JPG, PNG o WEBP) o un video (MP4 o MOV)');
  return { ...type, kind: type.kind as 'image' | 'video' };
}

const sendToZernio = (accountId: string, buffer: Buffer, ext: string, mime: string) =>
  clientForAccount(accountId).upload(buffer, `publicacion-${crypto.randomUUID()}${ext}`, mime);

/** Sube una foto o un video a Zernio (con la extensión de su tipo real) y devuelve su dirección firmada para este negocio. */
export async function uploadMedia(accountId: string, buffer: Buffer, fileName: string) {
  const type = identifyMedia(buffer, fileName);
  const url = await sendToZernio(accountId, buffer, type.ext, type.mime);
  return { url, type: type.kind, name: fileName.slice(0, 200), size: buffer.length, token: mediaToken(accountId, url, type.kind) };
}

/** Una pieza que ya se usó en otra publicación: su misma copia, sin subirla otra vez. */
export async function mediaOfAsset(accountId: string, assetId: string) {
  const r = await queryOne<{ url: string; mime: string; file_path: string; size_bytes: string }>(
    `SELECT url, mime, file_path, size_bytes FROM social_media_files WHERE account_id = $1 AND asset_id = $2 AND file_path <> '' ORDER BY created_at DESC LIMIT 1`, [accountId, assetId]);
  if (!r) return null;
  const type = r.mime.startsWith('video/') ? 'video' as const : 'image' as const;
  return { url: r.url, type, name: path.posix.basename(r.file_path), size: Number(r.size_bytes), token: mediaToken(accountId, r.url, type) };
}

/**
 * Igual, y guarda la copia propia. `asset`: la pieza de Contenido o Publicidad de donde salió; se comparte el mismo
 * archivo (sin ocupar más disco) y su espacio lo cuenta la pieza mientras exista.
 */
export async function uploadPostMedia(accountId: string, buffer: Buffer, fileName: string, o: { asset?: { id: string; file: string } } = {}) {
  const type = identifyMedia(buffer, fileName);
  assertMediaSize(type.kind, buffer.length);
  const media = await uploadMedia(accountId, buffer, fileName);
  const rel = path.posix.join(accountId, 'social', `${crypto.randomUUID()}${type.ext}`);
  const abs = attachmentAbsolutePath(rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const linked = o.asset ? await fs.link(o.asset.file, abs).then(() => true, () => false) : false;
  try {
    if (!linked) await fs.writeFile(abs, buffer, { flag: 'wx' });
    await query(`INSERT INTO social_media_files (account_id, url, current_url, mime, file_path, size_bytes, asset_id) VALUES ($1, $2, $2, $3, $4, $5, $6)`,
      [accountId, media.url, type.mime, rel, buffer.length, linked ? o.asset!.id : null]);
  } catch (e) {
    await fs.rm(abs, { force: true });
    throw e;
  }
  return media;
}

interface FileRow { id: string; url: string; current_url: string; mime: string; file_path: string; uploaded_at: string | null; shared: boolean }

/**
 * Los archivos de una publicación con una dirección que Zernio todavía tiene: se vuelve a subir lo que está por vencer y
 * lo que otra publicación viva en Zernio también usa (un duplicado), porque al cancelar una Zernio borra sus archivos.
 */
export async function freshMedia(accountId: string, pubId: string, media: PostMedia[], o: { resend?: boolean } = {}): Promise<PostMedia[]> {
  if (!media.length) return [];
  const rows = await query<FileRow>(
    `SELECT f.id, f.url, f.current_url, f.mime, f.file_path, f.uploaded_at,
            f.file_path <> '' AND EXISTS (
              SELECT 1 FROM social_publications p WHERE p.account_id = $1 AND p.id <> $3 AND p.media @> jsonb_build_array(jsonb_build_object('url', f.url))
                 AND (p.status IN ('programada', 'enviando', 'publicando') OR (p.status = 'borrador' AND p.zernio_post_id IS NOT NULL))) AS shared
       FROM social_media_files f WHERE f.account_id = $1 AND f.url = ANY($2::text[])`,
    [accountId, media.map((m) => m.url), pubId]);
  const maxAge = o.resend ? MEDIA_RESEND_AGE_MS : MEDIA_MAX_AGE_MS;
  const current = new Map<string, string>();
  for (const r of rows) {
    const fresh = !!r.uploaded_at && Date.now() - new Date(r.uploaded_at).getTime() < maxAge && (o.resend || !r.shared);
    current.set(r.url, fresh ? r.current_url : await renew(accountId, r));
  }
  // Lo subido antes de que hubiera copia se manda con su dirección de siempre.
  return media.map((m) => ({ url: current.get(m.url) ?? m.url, type: m.type }));
}

async function renew(accountId: string, r: FileRow): Promise<string> {
  const buffer = r.file_path ? await fs.readFile(attachmentAbsolutePath(r.file_path)).catch(() => null) : null;
  if (!buffer) throw new HttpError(400, 'Una foto o un video de esta publicación ya no está guardado: quítalo y vuelve a subirlo');
  const url = await sendToZernio(accountId, buffer, path.posix.extname(r.file_path), r.mime).catch(async (e: unknown) => {
    if (e instanceof ZernioBusyError) throw e;
    await logEvent({ level: 'warn', source: 'channel', message: `No se pudo volver a subir un archivo de una publicación: ${(e as Error)?.message ?? e}`, accountId });
    throw new HttpError(502, 'No se pudo volver a subir una foto o un video a la red; inténtalo de nuevo en un momento.');
  });
  await query(`UPDATE social_media_files SET current_url = $2, uploaded_at = now() WHERE id = $1`, [r.id, url]);
  return url;
}

/** Zernio borra los archivos de una publicación cancelada: si otra los usa (un duplicado), se vuelven a subir. */
export async function mediaGone(accountId: string, media: PostMedia[]) {
  await query(`UPDATE social_media_files SET uploaded_at = NULL WHERE account_id = $1 AND url = ANY($2::text[])`, [accountId, media.map((m) => m.url)]);
}

/** Lo que tarda Meta en descargar un archivo, con margen para los reintentos. */
const LINK_TTL_S = 6 * 3600;
const linkSig = (id: string, exp: string, format: string) => hmac(`social-media-link:${id}:${exp}:${format}`);

/**
 * Direcciones públicas, firmadas y que vencen, de la copia propia de cada archivo: Meta los descarga de ahí al publicar
 * directo. Facebook no acepta WEBP e Instagram solo acepta JPG (`onlyJpeg`): esas fotos se entregan convertidas.
 */
export async function publicMedia(accountId: string, media: PostMedia[], o: { onlyJpeg: boolean }): Promise<PostMedia[]> {
  if (!media.length) return [];
  const rows = await query<{ id: string; url: string; mime: string }>(
    `SELECT id, url, mime FROM social_media_files WHERE account_id = $1 AND url = ANY($2::text[]) AND file_path <> ''`, [accountId, media.map((m) => m.url)]);
  const exp = String(Math.floor(Date.now() / 1000) + LINK_TTL_S);
  return media.map((m) => {
    const f = rows.find((r) => r.url === m.url);
    // Lo subido antes de que hubiera copia se manda con su dirección de siempre.
    if (!f) return { url: m.url, type: m.type };
    const convert = f.mime === 'image/webp' || (o.onlyJpeg && f.mime.startsWith('image/') && f.mime !== 'image/jpeg');
    const format = convert ? 'jpg' : '';
    return { url: `${config.publicBaseUrl}/social-media/${f.id}?e=${exp}${format ? `&f=${format}` : ''}&s=${linkSig(f.id, exp, format)}`, type: m.type };
  });
}

/** El archivo de un enlace firmado vigente, o null. */
export async function mediaByLink(id: string, exp: string, format: string, sig: string): Promise<{ path: string; mime: string } | null> {
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000 || !safeEqual(sig, linkSig(id, exp, format))) return null;
  const r = await queryOne<{ file_path: string; mime: string }>(`SELECT file_path, mime FROM social_media_files WHERE id = $1 AND file_path <> ''`, [id]);
  return r ? { path: attachmentAbsolutePath(r.file_path), mime: r.mime } : null;
}

/** Más que una foto de 50 megapixeles no se abre (un archivo chico puede pedir muchísima memoria). */
const MAX_PIXELS = 50_000_000;
/** La foto en JPG, derecha y con fondo blanco donde era transparente. */
export async function jpegCopy(file: string): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  return sharp(file, { limitInputPixels: MAX_PIXELS }).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toBuffer();
}

/** La copia propia de un archivo, para verlo en el panel cuando la dirección de la red ya venció. */
export async function mediaFile(accountId: string, url: string): Promise<{ path: string; mime: string } | null> {
  const r = await queryOne<{ file_path: string; mime: string }>(
    `SELECT file_path, mime FROM social_media_files WHERE account_id = $1 AND url = $2 AND file_path <> ''`, [accountId, url]);
  return r ? { path: attachmentAbsolutePath(r.file_path), mime: r.mime } : null;
}

/**
 * Limpieza: lo que se subió y ninguna publicación usa se borra a la semana; de lo que ya salió (o se canceló) hace 90
 * días se borra la copia. Un borrador o algo programado conserva la suya siempre.
 */
export async function pruneMedia(): Promise<number> {
  const uses = `SELECT 1 FROM social_publications p, jsonb_array_elements(p.media) m WHERE p.account_id = f.account_id AND m->>'url' = f.url`;
  const inBatches = async (sql: string, days: number) => {
    let total = 0;
    for (;;) {
      // Cada lote borra sus archivos antes de seguir: si el siguiente falla, no queda en el disco nada sin registro.
      const rows = await query<{ file_path: string }>(sql, [days, PRUNE_BATCH]);
      const files = rows.map((r) => r.file_path).filter(Boolean);
      for (const rel of files) await removeCopy(rel);
      total += files.length;
      if (rows.length < PRUNE_BATCH) return total;
    }
  };
  const unused = await inBatches(
    `DELETE FROM social_media_files WHERE id IN (
       SELECT f.id FROM social_media_files f WHERE f.created_at < now() - make_interval(days => $1) AND NOT EXISTS (${uses}) LIMIT $2) RETURNING file_path`, UNUSED_DAYS);
  const old = await inBatches(
    `WITH gone AS (
       SELECT f.id, f.file_path FROM social_media_files f
        WHERE f.file_path <> '' AND f.created_at < now() - make_interval(days => $1)
          AND NOT EXISTS (${uses} AND (p.status NOT IN ('publicada', 'parcial', 'fallida', 'cancelada') OR p.updated_at > now() - make_interval(days => $1))) LIMIT $2)
     UPDATE social_media_files f SET file_path = '', size_bytes = 0, asset_id = NULL FROM gone WHERE f.id = gone.id RETURNING gone.file_path`, PUBLISHED_DAYS);
  return unused + old;
}

const removeCopy = (rel: string) => fs.rm(attachmentAbsolutePath(rel), { force: true }).catch((e) =>
  logEvent({ level: 'warn', source: 'system', message: `No se pudo borrar una copia de publicaciones (${rel}): ${(e as Error).message}` }));
