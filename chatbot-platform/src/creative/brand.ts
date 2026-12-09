/**
 * Perfil de marca de la cuenta (contrato brand.yaml del motor). Cada campo (con puntos: colors.primary,
 * contact.whatsapp…) está confirmado o no; editar un campo lo confirma. Al motor solo van los confirmados, así nada
 * que no revisó el negocio llega a sus anuncios.
 */
import { z } from 'zod';
import { queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import * as motor from './motor-client.js';

/** Los campos confirmables del motor (brand_dna.FIELDS) más `fonts`, que solo edita el negocio. */
export const BRAND_FIELDS = [
  'name', 'description', 'website', 'logo',
  'colors.primary', 'colors.on_primary', 'colors.accent', 'colors.on_accent', 'colors.text', 'colors.muted',
  'web_fonts', 'fonts',
  'voice.tone', 'voice.words_use', 'voice.words_avoid', 'voice.formality', 'voice.examples',
  'audience.who', 'audience.pains', 'audience.motives', 'audience.objections',
  'offer.value_props', 'offer.guarantees', 'offer.shipping',
  'contact.whatsapp', 'contact.phone', 'contact.email', 'contact.address', 'contact.hours', 'contact.website', 'contact.socials',
] as const;
export type BrandField = (typeof BRAND_FIELDS)[number];
const FIELD_SET = new Set<string>(BRAND_FIELDS);

const Text = (max: number) => z.string().trim().max(max);
const List = z.array(Text(300)).max(30);
const Color = z.string().trim().regex(/^(#[0-9a-fA-F]{6})?$/, 'Usa un color como #1A2B3C');
const Url = z.string().trim().max(300).refine((s) => s === '' || /^https?:\/\/[^\s]+$/i.test(s), 'Usa una dirección que empiece con https://');

export const BrandProfile = z.object({
  name: Text(120), description: Text(1000), website: Url, logo: Text(200),
  colors: z.object({ primary: Color, on_primary: Color, accent: Color, on_accent: Color, text: Color, muted: Color }).partial(),
  web_fonts: z.array(Text(80)).max(10),
  fonts: z.record(z.string().max(40), Text(80)).refine((o) => Object.keys(o).length <= 10, 'Máximo 10 fuentes'),
  voice: z.object({ tone: List, words_use: List, words_avoid: List, formality: Text(80), examples: List }).partial(),
  audience: z.object({ who: Text(500), pains: List, motives: List, objections: List }).partial(),
  offer: z.object({ value_props: List, guarantees: List, shipping: Text(500) }).partial(),
  contact: z.object({
    whatsapp: Text(40), phone: Text(40), email: z.union([z.literal(''), z.string().trim().email().max(200)]), address: Text(300), hours: Text(300), website: Url,
    socials: z.record(z.string().max(40), Url).refine((o) => Object.keys(o).length <= 15, 'Máximo 15 redes'),
  }).partial(),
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
  for (const f of o.confirm ?? []) if (FIELD_SET.has(f)) confirmed[f] = true;
  for (const f of o.unconfirm ?? []) if (FIELD_SET.has(f)) confirmed[f] = false;
  return store({ ...cur, profile, confirmed });
}

export async function setLogo(accountId: string, relPath: string, motorName: string): Promise<BrandRow> {
  const cur = await getBrand(accountId);
  return store({ ...cur, logo_path: relPath, profile: withField(cur.profile, 'logo', motorName), confirmed: { ...cur.confirmed, logo: true } });
}

/** Manda al motor los campos confirmados. Sin ninguno confirmado no hay nada que mandar. */
export async function pushBrand(accountId: string): Promise<boolean> {
  const b = await getBrand(accountId);
  const profile = confirmedProfile(b);
  if (!Object.keys(profile).length) return false;
  await motor.putBrand(accountId, profile);
  return true;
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
  let created = 0;
  for (const item of data.slice(0, 500)) {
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
