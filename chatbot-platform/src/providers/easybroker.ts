/**
 * EasyBroker (inmobiliarias): trae las propiedades publicadas del negocio con su llave de API.
 * API: https://api.easybroker.com/v1, encabezado X-Authorization. Lista paginada en /properties y detalle (fotos,
 * descripción, enlace público) en /properties/{public_id}. Todo lo que responde se revisa antes de usarlo.
 */
import { z } from 'zod';
import { ProviderError, type ExternalUnit, type FetchContext, type InventoryProvider } from './types.js';

const PAGE_SIZE = 50;
/** Tope de páginas por sincronización (10,000 propiedades): una respuesta que nunca termina no cuelga la sincronización. */
const MAX_PAGES = 200;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORTED_PHOTOS = 10;

const baseUrl = () => (process.env.EASYBROKER_API_URL || 'https://api.easybroker.com/v1').replace(/\/+$/, '');

const Operation = z.object({ type: z.string().optional(), amount: z.number().nullable().optional(), currency: z.string().nullable().optional() }).passthrough();
const Location = z.union([
  z.string(),
  z.object({ name: z.string().nullish(), city_area: z.string().nullish(), city: z.string().nullish(), region: z.string().nullish() }).passthrough(),
]).nullish();
const ListItem = z.object({ public_id: z.string(), updated_at: z.string().nullish() }).passthrough();
const ListPage = z.object({
  pagination: z.object({ next_page: z.string().nullish() }).passthrough().nullish(),
  content: z.array(ListItem),
}).passthrough();
const Detail = z.object({
  public_id: z.string(),
  updated_at: z.string().nullish(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  property_type: z.string().nullish(),
  bedrooms: z.number().nullish(),
  bathrooms: z.number().nullish(),
  parking_spaces: z.number().nullish(),
  construction_size: z.number().nullish(),
  lot_size: z.number().nullish(),
  location: Location,
  public_url: z.string().nullish(),
  url: z.string().nullish(),
  operations: z.array(Operation).nullish(),
  property_images: z.array(z.object({ url: z.string().nullish() }).passthrough()).nullish(),
}).passthrough();
export type EasyBrokerDetail = z.infer<typeof Detail>;

async function call(ctx: FetchContext, path: string): Promise<unknown> {
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { 'X-Authorization': ctx.secret, accept: 'application/json' }, signal, redirect: 'error' });
  } catch {
    throw new ProviderError('EasyBroker no respondió. Se vuelve a intentar en la siguiente sincronización.');
  }
  if (res.status === 401 || res.status === 403) throw new ProviderError('EasyBroker no aceptó la llave. Revisa que sea la llave de API de tu cuenta.', 'auth');
  if (res.status === 429) throw new ProviderError('EasyBroker pidió esperar (demasiadas consultas). Se vuelve a intentar más tarde.', 'limit');
  if (res.status === 404) throw new ProviderError('EasyBroker no encontró esa propiedad.', 'invalid');
  if (!res.ok) throw new ProviderError(`EasyBroker respondió con un error (${res.status}). Se vuelve a intentar más tarde.`);
  // Una respuesta enorme no es de EasyBroker: no se lee.
  if (Number(res.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) throw new ProviderError('EasyBroker respondió algo demasiado grande.', 'invalid');
  try {
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error('grande');
    return JSON.parse(text);
  } catch {
    throw new ProviderError('EasyBroker respondió algo que no se pudo leer.');
  }
}

function parsed<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new ProviderError('EasyBroker respondió en un formato que Riverrun no reconoce.', 'invalid');
  return r.data;
}

const clip = (s: string | null | undefined, n: number) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const attr = (v: unknown) => clip(v == null ? '' : String(v).toLowerCase(), 60);

function locationText(l: z.infer<typeof Location>): string {
  if (!l) return '';
  if (typeof l === 'string') return clip(l, 200);
  const parts = l.name ? [l.name] : [l.city_area, l.city, l.region];
  return clip(parts.filter(Boolean).join(', '), 200);
}

/** Venta antes que renta; montos en pesos (o la moneda que diga) → centavos. */
function pickOperation(ops: z.infer<typeof Operation>[]): { operation: 'sale' | 'rental'; priceCents: number | null; currency: string } {
  const valid = ops.filter((o) => o.type === 'sale' || o.type === 'rental');
  const op = valid.find((o) => o.type === 'sale') ?? valid[0];
  if (!op) return { operation: 'sale', priceCents: null, currency: '' };
  const amount = typeof op.amount === 'number' && Number.isFinite(op.amount) && op.amount > 0 ? Math.round(op.amount * 100) : null;
  return { operation: op.type === 'rental' ? 'rental' : 'sale', priceCents: amount, currency: clip(op.currency, 3).toUpperCase() };
}

export function toUnit(d: EasyBrokerDetail): ExternalUnit {
  const op = pickOperation(d.operations ?? []);
  const attributes: Record<string, string> = { operacion: op.operation === 'sale' ? 'venta' : 'renta' };
  if (d.property_type) attributes.tipo = attr(d.property_type);
  if (d.bedrooms != null) attributes.recamaras = attr(d.bedrooms);
  if (d.bathrooms != null) attributes.banos = attr(d.bathrooms);
  if (d.parking_spaces != null) attributes.estacionamientos = attr(d.parking_spaces);
  if (d.construction_size != null) attributes.construccion_m2 = attr(d.construction_size);
  if (d.lot_size != null) attributes.terreno_m2 = attr(d.lot_size);
  const link = d.public_url || d.url || '';
  return {
    externalId: d.public_id,
    version: d.updated_at ?? '',
    title: clip(d.title, 200) || d.public_id,
    description: (d.description ?? '').trim().slice(0, 1000),
    ...op,
    location: locationText(d.location),
    listingUrl: /^https:\/\//.test(link) ? link.slice(0, 500) : '',
    // Las fotos se bajan y se guardan en Riverrun (nunca se muestran como enlace): basta con que sean http(s) públicas.
    photoUrls: (d.property_images ?? []).map((p) => p.url ?? '').filter((u) => /^https?:\/\//.test(u)).slice(0, MAX_IMPORTED_PHOTOS),
    attributes,
  };
}

export const easybroker: InventoryProvider = {
  id: 'easybroker',
  function: 'inventory',
  name: 'EasyBroker',
  secretHelp: 'Copia la llave de API de tu cuenta de EasyBroker. Si no la encuentras, pídesela al soporte de EasyBroker.',

  async check(ctx) {
    parsed(ListPage, await call(ctx, `/properties?page=1&limit=1`));
  },

  async list(ctx) {
    const out: { externalId: string; version: string }[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = parsed(ListPage, await call(ctx, `/properties?page=${page}&limit=${PAGE_SIZE}`));
      for (const p of data.content) out.push({ externalId: p.public_id, version: p.updated_at ?? '' });
      if (!data.pagination?.next_page || data.content.length === 0) return out;
    }
    throw new ProviderError(`EasyBroker tiene más de ${MAX_PAGES * PAGE_SIZE} propiedades; escríbenos para ampliarlo.`, 'limit');
  },

  async detail(ctx, externalId) {
    return toUnit(parsed(Detail, await call(ctx, `/properties/${encodeURIComponent(externalId)}`)));
  },
};
