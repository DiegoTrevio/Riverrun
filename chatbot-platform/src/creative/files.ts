/**
 * Archivos del módulo Contenido del lado de Riverrun, dentro de la carpeta de subidas de la cuenta (se borran con ella):
 *   <cuenta>/creative/products/<producto>/<id>.<ext>   fotos que sube el negocio
 *   <cuenta>/creative/brand/logo-<id>.<ext>            logo de la marca
 *   <cuenta>/creative/jobs/<trabajo>/<pieza>.<ext>     piezas que produjo el motor
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attachmentAbsolutePath } from '../attachments.js';
import { HttpError } from '../access.js';
import { completeImage } from '../files.js';

export const PHOTO_MAX_BYTES = 15 * 1024 * 1024;
export const LOGO_MAX_BYTES = 5 * 1024 * 1024;
export const PHOTOS_PER_PRODUCT = 12;
/** Video de referencia del estudio de video (el motor además pide que dure 30 s o menos). */
export const REFERENCE_VIDEO_MAX_BYTES = 50 * 1000 * 1000;

export interface PhotoType { mime: string; ext: string }

/** Foto de producto por su firma: JPG, PNG, WEBP o HEIC (fotos de iPhone). HTML, SVG y lo demás se rechaza. */
export function identifyPhoto(b: Buffer, allowHeic = true): PhotoType | null {
  const ascii = (from: number, to: number) => b.subarray(from, to).toString('latin1');
  let t: PhotoType | null = null;
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) t = { mime: 'image/jpeg', ext: '.jpg' };
  else if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) t = { mime: 'image/png', ext: '.png' };
  else if (b.length > 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') t = { mime: 'image/webp', ext: '.webp' };
  else if (allowHeic && b.length > 12 && ascii(4, 8) === 'ftyp' && /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(ascii(8, 12))) return { mime: 'image/heic', ext: '.heic' };
  if (!t) return null;
  return completeImage(b, t.mime) ? t : null;
}

/** Video de referencia por su firma: MP4 o MOV (caja `ftyp`, sin las de HEIC ni las de solo audio) o WebM. */
export function referenceVideoType(b: Buffer): PhotoType | null {
  const ascii = (from: number, to: number) => b.subarray(from, to).toString('latin1');
  if (b.length > 12 && ascii(4, 8) === 'ftyp' && !/^(heic|heix|hevc|heim|heis|mif1|msf1|avif|M4A |M4B |M4P )$/.test(ascii(8, 12))) {
    return ascii(8, 10) === 'qt' ? { mime: 'video/quicktime', ext: '.mov' } : { mime: 'video/mp4', ext: '.mp4' };
  }
  if (b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { mime: 'video/webm', ext: '.webm' };
  return null;
}

export function photoTypeOrThrow(b: Buffer, what: 'photo' | 'logo'): PhotoType {
  const max = what === 'photo' ? PHOTO_MAX_BYTES : LOGO_MAX_BYTES;
  if (b.length > max) throw new HttpError(400, what === 'photo' ? 'La foto supera 15 MB' : 'El logo supera 5 MB');
  const t = identifyPhoto(b, what === 'photo');
  if (!t) throw new HttpError(400, what === 'photo' ? 'Formato no válido o foto dañada: usa una foto JPG, PNG, WEBP o HEIC completa' : 'Formato no válido o imagen dañada: usa un logo PNG, JPG o WEBP');
  return t;
}

const rel = (...parts: string[]) => path.posix.join(...parts);
export const productPhotoPath = (accountId: string, productId: string, ext: string) => rel(accountId, 'creative', 'products', productId, `${crypto.randomUUID()}${ext}`);
export const productDir = (accountId: string, productId: string) => rel(accountId, 'creative', 'products', productId);
export const logoPath = (accountId: string, ext: string) => rel(accountId, 'creative', 'brand', `logo-${crypto.randomUUID()}${ext}`);
export const assetPath = (accountId: string, jobId: string, assetId: string, ext: string) => rel(accountId, 'creative', 'jobs', jobId, `${assetId}${ext}`);
export const jobDir = (accountId: string, jobId: string) => rel(accountId, 'creative', 'jobs', jobId);

export async function writeNew(relPath: string, buffer: Buffer): Promise<void> {
  const abs = attachmentAbsolutePath(relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, buffer, { flag: 'wx' });
}

export async function prepareDest(relPath: string): Promise<string> {
  const abs = attachmentAbsolutePath(relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  return abs;
}

export async function removeRel(relPath: string, recursive = false): Promise<void> {
  if (!relPath) return;
  await fs.rm(attachmentAbsolutePath(relPath), { force: true, recursive }).catch(() => undefined);
}

/** Extensiones aceptadas por tipo de pieza (sin SVG ni HTML: se sirven desde el dominio del panel). */
const ASSET_EXT: Record<string, Record<string, string>> = {
  image: { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' },
  video: { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' },
  zip: { '.zip': 'application/zip' },
  csv: { '.csv': 'text/csv; charset=utf-8' },
  json: { '.json': 'application/json; charset=utf-8' },
};
export const ASSET_MAX_BYTES: Record<string, number> = { image: 50 * 1024 * 1024, video: 500 * 1024 * 1024, zip: 500 * 1024 * 1024, csv: 10 * 1024 * 1024, json: 10 * 1024 * 1024 };

/** Extensión segura de una pieza según su tipo y la ruta que dio el motor; null si no corresponde. */
export function assetExt(kind: string, motorPath: string): string | null {
  const ext = path.posix.extname(motorPath).toLowerCase();
  return ASSET_EXT[kind]?.[ext] ? ext : null;
}

export function assetMime(relPath: string): string {
  const ext = path.posix.extname(relPath).toLowerCase();
  for (const m of Object.values(ASSET_EXT)) if (m[ext]) return m[ext];
  return 'application/octet-stream';
}
