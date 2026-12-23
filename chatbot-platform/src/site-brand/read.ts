/**
 * Lee la página web de un negocio: la portada, hasta cinco páginas internas que suelen traer lo importante (precios,
 * servicios, contacto, preguntas…) y sus hojas de estilo. De ahí salen el texto con que aprende el agente y su
 * identidad. Cada dirección pasa por `fetchPublic`, que no deja llegar a la red interna.
 */
import { decodeText, fetchPublic, htmlToText, MAX_TEXT_CHARS, type Source } from '../knowledge-import.js';
import { sniffMime } from '../files.js';
import { logEvent } from '../logs.js';
import { HttpError } from '../access.js';
import { absolute, extractIdentity, siteHost, trimSlashes, type LogoCandidate, type SiteIdentity, type SitePage } from './extract.js';
import { innerOf, metaContent, readTags } from './html.js';

const MAX_INNER_PAGES = 5;
const MAX_STYLESHEETS = 5;
/** Entre todas las páginas, lo que la IA lee de una vez (el mismo tope que cualquier otra fuente). */
const HOME_CHARS = 14_000;
const PAGE_CHARS = 12_000;
const LOGO_MAX_BYTES = 1_500_000;
const LOGO_TRIES = 4;
/** Menos texto que esto no describe un negocio. */
const MIN_TEXT = 40;

/** Qué páginas internas conviene leer, de la más útil a la menos. */
const USEFUL: [RegExp, number][] = [
  [/precio|tarifa|price|pricing|\bmenu\b|menú|carta|paquete/i, 10],
  [/servicio|service|tratamiento|especialidad/i, 9],
  [/producto|product|tienda|shop|catalog|catálogo|collections|habitacion|rooms/i, 8],
  [/contact|ubicaci|sucursal|location|horario/i, 8],
  [/preguntas|faq|ayuda|help/i, 7],
  [/nosotros|about|quienes|quiénes|empresa|historia/i, 6],
  [/envio|envío|shipping|devolucion|garant/i, 4],
];
const USELESS = /privac|cookie|terminos|términos|terms|legal|login|account|cuenta|carrito|\bcart\b|checkout|wp-admin|\/tag\/|\/author\/|\/feed|\.(?:jpe?g|png|webp|gif|svg|zip|mp4|docx?|xlsx?|pdf)$/i;

export interface SiteLogo { mime: string; data: Buffer }
export interface SiteReading {
  /** Texto para el agente; null si la página casi no trae texto (por ejemplo, se dibuja con JavaScript). */
  source: Extract<Source, { kind: 'text' }> | null;
  identity: SiteIdentity['profile'];
  logo: SiteLogo | null;
  pages: string[];
  truncated: boolean;
}

/** Páginas internas del mismo sitio que valen la pena, sin repetir. */
export function usefulLinks(home: SitePage): string[] {
  const host = siteHost(home.url);
  const bare = (u: string) => { const x = new URL(u); return `${siteHost(u)}${trimSlashes(x.pathname)}${x.search}`; };
  const seen = new Set([bare(home.url)]);
  const found: { url: string; score: number; at: number }[] = [];
  for (const [at, t] of readTags(home.html).entries()) {
    if (t.name !== 'a' || !t.attrs.href) continue;
    const url = absolute(t.attrs.href, home.url).split('#')[0];
    if (!url || siteHost(url) !== host || seen.has(bare(url))) continue;
    const u = new URL(url);
    // Solo la ruta: un negocio puede llamarse «abogadoslegal.mx».
    if (USELESS.test(u.pathname) || USELESS.test(u.search)) continue;
    const label = htmlToText(innerOf(home.html, t, 300)).slice(0, 80);
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* se usa tal cual */ }
    const score = Math.max(0, ...USEFUL.filter(([re]) => re.test(path) || re.test(label)).map(([, n]) => n));
    if (!score) continue;
    seen.add(bare(url));
    // Una ficha muy adentro (un solo producto) dice menos que la página que las junta.
    found.push({ url, score: score - Math.max(0, path.split('/').filter(Boolean).length - 1), at });
  }
  return found.sort((a, b) => b.score - a.score || a.at - b.at).slice(0, MAX_INNER_PAGES).map((x) => x.url);
}

/** Quita lo que una página interna repite de la portada al inicio (menú) y al final (pie); lo de en medio no se toca. */
export function withoutChrome(text: string, home: string): string {
  const a = text.split('\n'), b = home.split('\n');
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let end = 0;
  while (end < a.length - top && end < b.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return a.slice(top, a.length - end).join('\n');
}

const isHtml = (mime: string, text: string) => mime.includes('html') || /^\s*<(?:!doctype|html)/i.test(text);

/** Abre la portada. Quien no escribió «https://» pudo tener un sitio que solo abre con http. */
async function openHome(raw: string) {
  try {
    return await fetchPublic(raw, { deadlineMs: 25_000 });
  } catch (e) {
    const bare = raw.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(bare) || !(e instanceof HttpError) || !e.message.startsWith('No se pudo abrir')) throw e;
    return fetchPublic(`http://${bare}`, { deadlineMs: 20_000 });
  }
}

/** SVG o una imagen de verdad; un ícono .ico o cualquier otra cosa no sirve de logo. */
export function logoType(data: Buffer, mime: string): string | null {
  const real = sniffMime(data);
  if (['image/png', 'image/jpeg', 'image/webp'].includes(real)) return real;
  const start = data.subarray(0, 2000).toString('utf8');
  return (mime.includes('svg') || /<svg[\s>]/i.test(start)) && /<svg[\s>]/i.test(data.subarray(0, 20_000).toString('utf8')) ? 'image/svg+xml' : null;
}

async function firstLogo(candidates: LogoCandidate[]): Promise<SiteLogo | null> {
  for (const c of candidates.slice(0, LOGO_TRIES)) {
    if (c.svg) {
      const svg = /\sxmlns=/.test(c.svg.slice(0, 1000)) ? c.svg : c.svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
      return { mime: 'image/svg+xml', data: Buffer.from(svg) };
    }
    const r = await fetchPublic(c.url!, { maxBytes: LOGO_MAX_BYTES, accept: 'image/png,image/svg+xml,image/webp,image/jpeg', deadlineMs: 8_000 }).catch(() => null);
    const mime = r && logoType(r.body, r.mime);
    if (r && mime) return { mime, data: r.body };
  }
  return null;
}

async function readStyles(home: SitePage): Promise<string[]> {
  const urls = readTags(home.html).filter((t) => t.name === 'link' && /stylesheet/i.test(t.attrs.rel ?? '') && t.attrs.href && !/fonts\.(?:googleapis|bunny)|font-?awesome/i.test(t.attrs.href))
    .map((t) => absolute(t.attrs.href, home.url)).filter(Boolean);
  // El CSS propio del sitio suele ir al final, después del de sus herramientas.
  const picked = [...new Set(urls)].slice(-MAX_STYLESHEETS);
  const got = await Promise.all(picked.map((u) => fetchPublic(u, { maxBytes: 1_500_000, accept: 'text/css', deadlineMs: 8_000 }).catch(() => null)));
  return got.flatMap((r) => (r && !r.mime.includes('html') ? [decodeText(r.body)] : []));
}

/**
 * Lee el sitio completo. `null` si la dirección no es una página (un PDF, una imagen, una hoja de cálculo): quien llama
 * la lee como cualquier otra fuente.
 */
export async function readSite(raw: string, accountId?: string): Promise<SiteReading | null> {
  const first = await openHome(raw);
  const html = decodeText(first.body);
  if (first.mime.startsWith('image/') || first.mime === 'application/pdf' || !isHtml(first.mime, html)) return null;
  const home: SitePage = { url: first.url.toString(), html };
  const [inner, css] = await Promise.all([
    Promise.all(usefulLinks(home).map((u) => fetchPublic(u, { deadlineMs: 10_000 }).catch(() => null))),
    readStyles(home),
  ]);
  const pages: SitePage[] = [home];
  for (const r of inner) {
    if (!r || siteHost(r.url.toString()) !== siteHost(home.url)) continue;
    const text = decodeText(r.body);
    const url = r.url.toString();
    if (isHtml(r.mime, text) && !pages.some((p) => p.url === url)) pages.push({ url, html: text });
  }
  const { profile, logos } = extractIdentity(pages, css);
  const logo = await firstLogo(logos);

  const homeText = htmlToText(html);
  let truncated = homeText.length > HOME_CHARS && pages.length > 1;
  const about = metaContent(readTags(html), 'description', 'og:description');
  const parts = [[about, pages.length > 1 ? homeText.slice(0, HOME_CHARS) : homeText].filter(Boolean).join('\n')];
  for (const p of pages.slice(1)) {
    const text = withoutChrome(htmlToText(p.html), homeText).trim();
    if (text.length < 20) continue;
    const room = Math.min(PAGE_CHARS, MAX_TEXT_CHARS - parts.join('\n\n').length - 200);
    if (text.length > room) truncated = true;
    if (room < 200) break;
    parts.push(`=== Página ${new URL(p.url).pathname} ===\n${text.slice(0, room)}`);
  }
  const text = parts.join('\n\n').trim();
  if (accountId) await logEvent({ level: 'info', source: 'admin', message: `Página web leída: ${siteHost(home.url)} (${pages.length} página(s))`, accountId });
  return { source: text.length >= MIN_TEXT ? { kind: 'text', text, label: new URL(home.url).hostname } : null, identity: profile, logo, pages: pages.map((p) => p.url), truncated };
}
