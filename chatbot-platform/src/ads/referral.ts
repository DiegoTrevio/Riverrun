import type { AdReferral } from '../channels/types.js';

/**
 * De qué anuncio vino un chat. Meta lo dice en el primer mensaje que el cliente escribe al tocar un anuncio que abre
 * WhatsApp, Messenger o Instagram:
 *  - WhatsApp por Evolution (Baileys): `contextInfo.externalAdReply` con `sourceType: 'ad'`, `sourceId` (el id del anuncio),
 *    `sourceUrl`, `title` y `ctwaClid`; a veces solo `conversionSource`/`entryPointConversionSource` dicen que fue un anuncio.
 *  - Zernio reenvía el objeto `referral` de Meta en `metadata.referral`: el de Messenger/Instagram (`ad_id`, `source: 'ADS'`,
 *    `referer_uri`, `ads_context_data.ad_title`) o el de la API de WhatsApp Cloud (`source_id`, `source_type: 'ad'`,
 *    `source_url`, `headline`, `ctwa_clid`).
 *
 * Funciones puras: todo lo que llega es de la plataforma, así que solo se acepta lo que claramente es un anuncio, con un
 * id con forma de id, enlaces https cortos y textos recortados. Nunca fallan: lo que no se reconoce devuelve null.
 */

const AD_ID = /^[\w.:-]{1,80}$/;
const CLICK_ID = /^[\w.:=+/-]{1,200}$/;
const MAX_URL = 500;
const MAX_HEADLINE = 200;

const obj = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null);
const scalar = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** El id del anuncio, solo si tiene forma de id (sin espacios, rutas ni nada raro). */
export function adIdOf(v: unknown): string {
  const s = scalar(v);
  return AD_ID.test(s) ? s : '';
}

/** Solo enlaces https sin usuario ni contraseña y de largo razonable. */
export function safeAdUrl(v: unknown): string {
  const s = scalar(v);
  if (!s || s.length > MAX_URL) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? s : '';
  } catch {
    return '';
  }
}

/** Texto visible del anuncio: sin caracteres de control ni mitades de emoji, hasta 200 caracteres. */
export function clipHeadline(v: unknown): string {
  const s = typeof v === 'string' ? v : '';
  const clean = s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, MAX_HEADLINE).join('').replace(/[\uD800-\uDFFF]/gu, '').trim();
}

function build(adId: string, url: unknown, headline: unknown, click: unknown): AdReferral {
  const out: AdReferral = { adId };
  const sourceUrl = safeAdUrl(url);
  if (sourceUrl) out.sourceUrl = sourceUrl;
  const h = clipHeadline(headline);
  if (h) out.headline = h;
  const c = scalar(click);
  if (CLICK_ID.test(c)) out.clickId = c;
  return out;
}

/** «Vino de un anuncio» según lo que WhatsApp anota en `conversionSource` o `entryPointConversionSource` (ctwa_ad, FB_Ads…). */
const looksLikeAdSource = (...vals: unknown[]) => vals.some((v) => /(^|[^a-z])ads?([^a-z]|$)|ctwa/i.test(scalar(v)));

/**
 * `externalAdReply` de Evolution/Baileys. `hints` son los campos de su `contextInfo` (conversionSource,
 * entryPointConversionSource) que dicen si el chat empezó en un anuncio cuando `sourceType` no viene.
 */
export function fromExternalAdReply(e: unknown, hints: { conversionSource?: unknown; entryPointConversionSource?: unknown } = {}): AdReferral | null {
  try {
    const r = obj(e);
    if (!r) return null;
    const type = scalar(r.sourceType ?? r.source_type).toLowerCase();
    const isAd = type === 'ad' || (!type && looksLikeAdSource(hints.conversionSource, hints.entryPointConversionSource));
    if (!isAd) return null;
    const adId = adIdOf(r.sourceId ?? r.source_id ?? r.adId ?? r.ad_id);
    if (!adId) return null;
    return build(adId, r.sourceUrl ?? r.source_url, r.title ?? r.headline, r.ctwaClid ?? r.ctwa_clid);
  } catch {
    return null;
  }
}

/** Un `contextInfo` completo de Baileys (de cualquier tipo de mensaje). */
export function fromContextInfo(ci: unknown): AdReferral | null {
  const c = obj(ci);
  if (!c) return null;
  return fromExternalAdReply(c.externalAdReply, { conversionSource: c.conversionSource, entryPointConversionSource: c.entryPointConversionSource });
}

/**
 * El `referral` de Meta tal como lo reenvía Zernio: Messenger/Instagram (`ad_id`) o WhatsApp Cloud (`source_type: 'ad'`
 * con `source_id`). También acepta las mismas claves en camelCase.
 */
export function fromMetaReferral(ref: unknown): AdReferral | null {
  try {
    const r = obj(ref);
    if (!r) return null;
    const ctx = obj(r.ads_context_data) ?? obj(r.adsContextData) ?? {};
    const direct = adIdOf(r.ad_id ?? r.adId);
    if (direct) return build(direct, r.referer_uri ?? r.refererUri ?? r.source_url ?? r.sourceUrl, ctx.ad_title ?? ctx.adTitle ?? r.headline, r.ctwa_clid ?? r.ctwaClid);
    const type = scalar(r.source_type ?? r.sourceType).toLowerCase();
    if (type !== 'ad') return null;
    const adId = adIdOf(r.source_id ?? r.sourceId);
    if (!adId) return null;
    return build(adId, r.source_url ?? r.sourceUrl, r.headline ?? ctx.ad_title, r.ctwa_clid ?? r.ctwaClid);
  } catch {
    return null;
  }
}
