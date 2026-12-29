/**
 * Perfil de marca de la cuenta (contrato brand.yaml del motor). Cada campo (con puntos: colors.primary,
 * contact.whatsapp…) está confirmado o no; editar un campo lo confirma. Al motor solo van los confirmados, así nada
 * que no revisó el negocio llega a sus anuncios.
 */
import fs from 'node:fs/promises';
import { z } from 'zod';
import { HttpError } from '../access.js';
import { attachmentAbsolutePath } from '../attachments.js';
import { queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { photoTypeOrThrow } from './files.js';
import * as motor from './motor-client.js';
import { PRODUCTS_PER_ACCOUNT } from './service.js';

/** Los campos confirmables del motor (brand_dna.FIELDS) más `fonts`, que solo edita el negocio. */
export const BRAND_FIELDS = [
  'name', 'description', 'website', 'logo',
  'colors.primary', 'colors.on_primary', 'colors.accent', 'colors.on_accent', 'colors.text', 'colors.muted',
  'web_fonts', 'fonts',
  'voice.tone', 'voice.words_use', 'voice.words_avoid', 'voice.formality', 'voice.examples',
  'audience.who', 'audience.pains', 'audience.motives', 'audience.objections',
  'offer.value_props', 'offer.guarantees', 'offer.shipping',
  'contact.whatsapp', 'contact.phone', 'contact.email', 'contact.address', 'contact.hours', 'contact.website', 'contact.socials',
  'guidelines',
] as const;
export type BrandField = (typeof BRAND_FIELDS)[number];
const FIELD_SET = new Set<string>(BRAND_FIELDS);

/**
 * Topes del motor (vidios/service_models.py, pydantic con `extra="forbid"`): lo que se guarda aquí siempre se puede
 * mandar al motor, así un perfil guardado nunca falla después al copiarse.
 */
export const MOTOR_BRAND_LIMITS = { fonts: 8, socials: 12 } as const;
const Text = (max: number) => z.string().trim().max(max);
const List = (max: number) => z.array(Text(300)).max(max);
const Color = z.string().trim().regex(/^(#[0-9a-fA-F]{6})?$/, 'Usa un color como #1A2B3C');
const Url = z.string().trim().max(300).refine((s) => s === '' || /^https?:\/\/[^\s]+$/i.test(s), 'Usa una dirección que empiece con https://');
const FONTS_MAX = 'Máximo 8 fuentes';

export const BrandProfile = z.object({
  name: Text(120), description: Text(1000), website: Url, logo: Text(120),
  colors: z.object({ primary: Color, on_primary: Color, accent: Color, on_accent: Color, text: Color, muted: Color }).partial(),
  web_fonts: z.array(Text(80)).max(MOTOR_BRAND_LIMITS.fonts, FONTS_MAX),
  fonts: z.record(z.string().max(40), Text(80)).refine((o) => Object.keys(o).length <= MOTOR_BRAND_LIMITS.fonts, FONTS_MAX),
  voice: z.object({ tone: List(12), words_use: List(30), words_avoid: List(30), formality: Text(40), examples: List(10) }).partial(),
  audience: z.object({ who: Text(500), pains: List(12), motives: List(12), objections: List(12) }).partial(),
  offer: z.object({ value_props: List(12), guarantees: List(12), shipping: Text(300) }).partial(),
  contact: z.object({
    whatsapp: Text(40), phone: Text(40), email: z.union([z.literal(''), z.string().trim().email().max(200)]), address: Text(300), hours: Text(200), website: Url,
    socials: z.record(z.string().max(40), Url).refine((o) => Object.keys(o).length <= MOTOR_BRAND_LIMITS.socials, 'Máximo 12 redes'),
  }).partial(),
  /** Lo que siempre y lo que nunca, para todos los textos, fotos y videos. */
  guidelines: Text(1000),
}).partial();
export type BrandProfileT = z.infer<typeof BrandProfile>;

export interface BrandRow {
  account_id: string;
  profile: Record<string, unknown>;
  confirmed: Record<string, boolean>;
  sources: Record<string, unknown>;
  logo_path: string;
  updated_at: Date | null;
}

export function getField(data: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = data;
  for (const part of dotted.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Copia con el campo cambiado (no modifica el original). */
export function withField(data: Record<string, unknown>, dotted: string, value: unknown): Record<string, unknown> {
  const [head, ...rest] = dotted.split('.');
  if (!rest.length) return { ...data, [head]: value };
  const child = data[head] && typeof data[head] === 'object' && !Array.isArray(data[head]) ? (data[head] as Record<string, unknown>) : {};
  return { ...data, [head]: withField(child, rest.join('.'), value) };
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length);

/** Lo que se manda al motor: solo los campos confirmados y con valor. */
export function confirmedProfile(row: Pick<BrandRow, 'profile' | 'confirmed'>): Record<string, unknown> {
  let out: Record<string, unknown> = {};
  for (const f of BRAND_FIELDS) {
    if (row.confirmed[f] !== true) continue;
    const v = getField(row.profile, f);
    if (!empty(v)) out = withField(out, f, v);
  }
  return out;
}

/** Las fuentes del perfil (las del sitio y las que eligió el negocio), sin repetir. */
function fontNames(fonts: unknown, webFonts: unknown): string[] {
  const own = fonts && typeof fonts === 'object' && !Array.isArray(fonts) ? Object.values(fonts as Record<string, unknown>) : [];
  const web = Array.isArray(webFonts) ? webFonts : [];
  return [...new Set([...own, ...web].map((v) => String(v).trim()).filter(Boolean))];
}

/**
 * El cuerpo de `PUT /cuentas/{id}/marca`: solo los campos confirmados, con las fuentes juntas en `fonts` (el motor no
 * conoce `web_fonts`) y siempre con `logo` (vacío si no hay uno confirmado: así el motor no conserva un logo viejo).
 */
export function motorBrand(row: Pick<BrandRow, 'profile' | 'confirmed'>): Record<string, unknown> {
  const { web_fonts: webFonts, fonts, logo, ...rest } = confirmedProfile(row);
  const names = fontNames(fonts, webFonts);
  // Una importación puede traer fuentes del sitio que, junto con las del negocio, pasan del tope: van las primeras.
  return { ...rest, ...(names.length ? { fonts: names.slice(0, MOTOR_BRAND_LIMITS.fonts) } : {}), logo: typeof logo === 'string' ? logo : '' };
}

export async function getBrand(accountId: string): Promise<BrandRow> {
  const row = await queryOne<BrandRow>(`SELECT * FROM creative_brand WHERE account_id = $1`, [accountId]);
  return row ?? { account_id: accountId, profile: {}, confirmed: {}, sources: {}, logo_path: '', updated_at: null };
}

export const publicBrand = (b: BrandRow) => ({
  profile: b.profile, confirmed: b.confirmed, sources: b.sources, has_logo: !!b.logo_path, updated_at: b.updated_at,
  fields: BRAND_FIELDS, pending: BRAND_FIELDS.filter((f) => !empty(getField(b.profile, f)) && b.confirmed[f] !== true),
});

async function store(b: BrandRow): Promise<BrandRow> {
  return (await queryOne<BrandRow>(
    `INSERT INTO creative_brand (account_id, profile, confirmed, sources, logo_path, updated_at) VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (account_id) DO UPDATE SET profile = EXCLUDED.profile, confirmed = EXCLUDED.confirmed, sources = EXCLUDED.sources, logo_path = EXCLUDED.logo_path, updated_at = now()
     RETURNING *`,
    [b.account_id, JSON.stringify(b.profile), JSON.stringify(b.confirmed), JSON.stringify(b.sources), b.logo_path],
  ))!;
}

/**
 * Guarda lo que editó el negocio: cada campo que cambia queda confirmado. `confirm` confirma campos sin editarlos
 * (los que trajo la importación); `unconfirm` los regresa a «por revisar».
 */
export async function saveBrand(accountId: string, patch: BrandProfileT, o: { confirm?: string[]; unconfirm?: string[] } = {}): Promise<BrandRow> {
  const cur = await getBrand(accountId);
  let profile = cur.profile;
  const confirmed = { ...cur.confirmed };
  for (const f of BRAND_FIELDS) {
    if (f === 'logo') continue; // el logo cambia solo al subirlo
    const v = getField(patch as Record<string, unknown>, f);
    if (v === undefined) continue;
    if (JSON.stringify(v) !== JSON.stringify(getField(profile, f) ?? null)) profile = withField(profile, f, v);
    confirmed[f] = true;
  }
  if (fontNames(profile.fonts, profile.web_fonts).length > MOTOR_BRAND_LIMITS.fonts) throw new HttpError(400, 'Máximo 8 fuentes en total (las del sitio y las tuyas)');
  for (const f of o.confirm ?? []) if (FIELD_SET.has(f)) confirmed[f] = true;
  for (const f of o.unconfirm ?? []) if (FIELD_SET.has(f)) confirmed[f] = false;
  return store({ ...cur, profile, confirmed });
}

/** `pending`: el motor todavía no tiene el archivo (se guardó sin él); se le manda antes del siguiente envío de la marca. */
export async function setLogo(accountId: string, relPath: string, motorName: string, pending = false): Promise<BrandRow> {
  const cur = await getBrand(accountId);
  const { logo_pending: _was, ...sources } = cur.sources;
  return store({ ...cur, sources: pending ? { ...sources, logo_pending: true } : sources, logo_path: relPath, profile: withField(cur.profile, 'logo', motorName), confirmed: { ...cur.confirmed, logo: true } });
}

/** Quita el logo: el perfil queda sin logo (y el motor lo quita en el siguiente envío). Devuelve el archivo que tenía. */
export async function clearLogo(accountId: string): Promise<{ brand: BrandRow; previous: string }> {
  const cur = await getBrand(accountId);
  const { logo: _drop, ...profile } = cur.profile;
  const { logo: _was, ...confirmed } = cur.confirmed;
  return { brand: await store({ ...cur, logo_path: '', profile, confirmed }), previous: cur.logo_path };
}

/**
 * Manda al motor el perfil confirmado. Se manda siempre (aunque no haya nada confirmado): el motor reemplaza su perfil
 * con lo que recibe, así nada que el negocio dejó de confirmar se queda en sus anuncios.
 */
export async function pushBrand(accountId: string): Promise<void> {
  let brand = await getBrand(accountId);
  if (brand.sources.logo_pending && brand.logo_path && brand.confirmed.logo) {
    const buffer = await fs.readFile(attachmentAbsolutePath(brand.logo_path)).catch(() => null);
    if (buffer) {
      const type = photoTypeOrThrow(buffer, 'logo');
      const r = await motor.uploadBrandLogo(accountId, { buffer, filename: `logo${type.ext}`, mime: type.mime });
      brand = await setLogo(accountId, brand.logo_path, r.name || `logo${type.ext}`);
    }
  }
  await motor.putBrand(accountId, motorBrand(brand));
}

/** Lo que trae el trabajo `marca` (brand.yaml del motor): entra como «por revisar», sin pisar lo ya confirmado. */
const Imported = z.object({
  confirmed: z.record(z.string(), z.boolean()).optional(),
  sources: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export async function applyImportedBrand(accountId: string, data: unknown): Promise<boolean> {
  const r = Imported.safeParse(data);
  if (!r.success || !r.data.confirmed) return false;
  const cur = await getBrand(accountId);
  let profile = cur.profile;
  const sources = { ...cur.sources };
  const confirmed = { ...cur.confirmed };
  for (const f of BRAND_FIELDS) {
    if (f === 'logo' || confirmed[f] === true) continue;
    const v = getField(r.data as Record<string, unknown>, f);
    const one = BrandProfile.safeParse(withField({}, f, v));
    if (empty(v) || !one.success) continue;
    profile = withField(profile, f, getField(one.data as Record<string, unknown>, f));
    confirmed[f] = false;
    if (r.data.sources?.[f] !== undefined) sources[f] = r.data.sources[f];
  }
  await store({ ...cur, profile, confirmed, sources });
  return true;
}

/** Productos de la tienda que trajo el trabajo `marca` (productos.json): se crean una vez, sin fotos. */
const ImportedProduct = z.object({
  id: z.union([z.string(), z.number()]).nullable().optional(),
  handle: z.string().max(200).default(''),
  title: z.string().trim().min(1).max(200),
  price: z.string().max(60).default(''),
  compare_at_price: z.string().max(60).default(''),
  currency: z.string().default(''),
  description_text: z.string().default(''),
});

export async function importStoreProducts(accountId: string, data: unknown): Promise<number> {
  if (!Array.isArray(data)) return 0;
  // Respeta el tope de productos por cuenta (el mismo que al crearlos a mano).
  const have = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM creative_products WHERE account_id = $1`, [accountId]))?.n ?? 0;
  const room = Math.max(0, PRODUCTS_PER_ACCOUNT - have);
  let created = 0;
  for (const item of data.slice(0, PRODUCTS_PER_ACCOUNT)) {
    if (created >= room) break;
    const p = ImportedProduct.safeParse(item);
    if (!p.success) continue;
    const ref = (p.data.handle || String(p.data.id ?? '')).slice(0, 300);
    if (!ref) continue;
    const currency = /^[A-Z]{3}$/.test(p.data.currency) ? p.data.currency : '';
    const row = await queryOne(
      `INSERT INTO creative_products (account_id, title, description, price, price_before, currency, source, source_ref) VALUES ($1, $2, $3, $4, $5, $6, 'shopify', $7)
       ON CONFLICT (account_id, source, source_ref) WHERE source_ref <> '' DO NOTHING RETURNING id`,
      [accountId, p.data.title, p.data.description_text.slice(0, 5000), p.data.price, p.data.compare_at_price, currency, ref],
    );
    if (row) created++;
  }
  if (created) await logEvent({ level: 'info', source: 'admin', message: `Contenido: ${created} producto(s) importados de la tienda`, accountId });
  return created;
}
