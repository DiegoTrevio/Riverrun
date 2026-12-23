/**
 * La identidad de un negocio a partir del HTML y el CSS de su página: nombre, descripción, logo, colores, letra,
 * contacto y redes. Todo sale de lo que la página dice; lo que no está queda vacío (nunca se completa ni se supone).
 */
import { BrandProfile, type BrandProfileT } from '../creative/brand.js';
import { decodeEntities } from '../knowledge-import.js';
import { brandColors } from './colors.js';
import { closeOf, innerOf, jsonLdNodes, metaContent, readTags, type Tag } from './html.js';

export interface SitePage { url: string; html: string }
export interface LogoCandidate { url?: string; svg?: string; score: number }
export interface SiteIdentity { profile: BrandProfileT; logos: LogoCandidate[] }

const ORG = /^(?:organization|corporation|localbusiness|store|onlinestore|restaurant|website|professionalservice|medicalbusiness|dentist|hotel|lodgingbusiness|autodealer|realestateagent|beautysalon|hairsalon|foodestablishment|healthandbeautybusiness|automotivebusiness|medicalclinic|physician)$/i;
const SOCIAL: Record<string, string[]> = {
  instagram: ['instagram.com'], facebook: ['facebook.com', 'fb.com'], tiktok: ['tiktok.com'], youtube: ['youtube.com', 'youtu.be'],
  x: ['twitter.com', 'x.com'], linkedin: ['linkedin.com'], pinterest: ['pinterest.com', 'pinterest.com.mx'], threads: ['threads.net', 'threads.com'],
};
const SHARE = /sharer|\/share|intent\/|pin\/create|\/plugins\/|\/(?:p|reel|video|watch|status|hashtag)\//i;
const GENERIC_FONT = /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-.*|inherit|initial|unset|revert|-apple-system|blinkmacsystemfont|segoe ui.*|helvetica.*|arial.*|roboto|times.*|courier.*|georgia|verdana|tahoma|trebuchet ms|apple color emoji|noto color emoji|emoji|math|var\(.*|\$.*)$/i;
const ICON_FONT = /awesome|icon|dashicons|swiper|slick|woocommerce|star$|glyph|themify|linea|feather|symbols|revicons|etmodules|^fa[brs]?$/i;
/** Logos que no son del negocio: formas de pago, clientes, socios, redes. */
const OTHERS_LOGO = /visa|master-?card|amex|paypal|mercado-?pago|oxxo|stripe|openpay|client|partner|socio|aliad|sponsor|patrocin|certific|whatsapp|facebook|instagram|google|youtube|tiktok|footer/i;

const clean = (s: unknown, max: number) => decodeEntities(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);
const digits = (s: string) => s.replace(/\D/g, '');
export const siteHost = (u: string) => { try { return new URL(u).hostname.toLowerCase().replace(/^(?:www|m)\./, ''); } catch { return ''; } };
/** Una dirección más larga que esto no lleva a ninguna página de verdad. */
const MAX_HREF = 2000;
/** Dibujos incrustados que se revisan como posible logo (cada uno puede costar recorrer 200 KB). */
const MAX_SVGS = 5;
/** Sin las diagonales del final. Con un ciclo: una expresión regular se traba con miles de diagonales. */
export const trimSlashes = (s: string): string => { let n = s.length; while (n > 0 && s[n - 1] === '/') n--; return s.slice(0, n); };
export const absolute = (href: string, base: string): string => {
  if (href.length > MAX_HREF) return '';
  try { const u = new URL(href, base); return /^https?:$/.test(u.protocol) ? u.toString() : ''; } catch { return ''; }
};
const isOrg = (n: Record<string, any>) => [n['@type']].flat().some((t) => ORG.test(String(t ?? '')));

interface Parsed extends SitePage { tags: Tag[]; nodes: Record<string, any>[] }

function identityText(home: Parsed): { name: string; description: string } {
  const org = home.nodes.find((n) => isOrg(n) && typeof n.name === 'string' && n.name.trim());
  const title = home.tags.find((t) => t.name === 'title');
  const titleText = title ? clean(innerOf(home.html, title, 1000), 300) : '';
  const name = metaContent(home.tags, 'og:site_name', 'application-name') || clean(org?.name, 120) || titleText.split(/\s+[|\-–—·:]\s+/)[0] || '';
  return { name: clean(name, 120), description: clean(metaContent(home.tags, 'description', 'og:description'), 1000) };
}

/** El logo del negocio, del mejor candidato al peor. La foto para compartir (`og:image`) solo si dice ser el logo. */
function logoCandidates(pages: Parsed[], name: string): LogoCandidate[] {
  const out = new Map<string, LogoCandidate>();
  const add = (key: string, c: LogoCandidate) => { const old = out.get(key); if (key && (!old || old.score < c.score)) out.set(key, c); };
  const own = name.toLowerCase();
  for (const [n, p] of pages.entries()) {
    const later = n ? 20 : 0; // la portada manda
    for (const node of p.nodes) {
      if (!isOrg(node)) continue;
      const raw = typeof node.logo === 'string' ? node.logo : Array.isArray(node.logo) ? node.logo[0]?.url ?? node.logo[0] : node.logo?.url ?? node.logo?.contentUrl;
      const url = typeof raw === 'string' ? absolute(raw, p.url) : '';
      if (url) add(url, { url, score: 90 - later });
    }
    const header = p.tags.find((t) => t.name === 'header');
    const headerEnd = header ? closeOf(p.html, 'header', header.end) : -1;
    const inHeader = (t: Tag) => !!header && t.start > header.start && t.start < headerEnd;
    const footer = p.tags.find((t) => t.name === 'footer')?.start ?? Infinity;
    let svgs = 0;
    for (const [i, t] of p.tags.entries()) {
      const a = t.attrs;
      if (t.name === 'img') {
        const src = [a.src, a['data-src'], a['data-lazy-src'], a.srcset?.split(/[\s,]/)[0]].find((s) => s && !s.startsWith('data:')) ?? '';
        const url = absolute(src, p.url);
        const says = `${a.class ?? ''} ${a.id ?? ''} ${a.alt ?? ''} ${src}`;
        const parent = p.tags[i - 1];
        const linked = parent?.name === 'a' && t.start - parent.end < 400 ? `${parent.attrs.class ?? ''} ${parent.attrs.rel ?? ''}` : '';
        const isLogo = /logo|\bbrand\b/i.test(says) || /logo|brand/i.test(linked) || (inHeader(t) && !!own && (a.alt ?? '').toLowerCase().includes(own));
        if (!url || !isLogo) continue;
        const score = 60 + (inHeader(t) ? 35 : 0) + (own && (a.alt ?? '').toLowerCase().includes(own) ? 8 : 0) - (OTHERS_LOGO.test(says) ? 50 : 0) - (t.start > footer ? 25 : 0) - later;
        if (score > 0) add(url, { url, score });
      } else if (t.name === 'svg' && n === 0) {
        const parent = p.tags[i - 1];
        const near = parent && t.start - parent.end < 400 ? `${parent.attrs.class ?? ''} ${parent.attrs['aria-label'] ?? ''} ${parent.attrs.id ?? ''}` : '';
        if (!/logo|brand/i.test(`${a.class ?? ''} ${a.id ?? ''} ${a['aria-label'] ?? ''} ${near}`)) continue;
        if (++svgs > MAX_SVGS) continue;
        const part = p.html.slice(t.start, t.start + 200_000);
        const end = closeOf(part, 'svg', 0);
        const svg = end < 0 ? '' : `${part.slice(0, end)}</svg>`;
        // Un dibujo que apunta a otra parte de la página (<use>) no se puede sacar solo.
        if (svg && !/<use\b/i.test(svg)) add(svg.slice(0, 300), { svg, score: inHeader(t) ? 92 : 58 });
      } else if (t.name === 'link' && a.href) {
        const rel = (a.rel ?? '').toLowerCase();
        const url = absolute(a.href, p.url);
        if (url && rel.includes('apple-touch-icon')) add(url, { url, score: 40 - later });
        else if (url && rel.split(/\s+/).includes('icon')) add(url, { url, score: 25 + Math.min(10, parseInt(a.sizes ?? '0', 10) / 32 || 0) - later });
      }
    }
    const share = metaContent(p.tags, 'og:image');
    if (/logo/i.test(share)) { const url = absolute(share, p.url); add(url, { url, score: 45 - later }); }
  }
  return [...out.values()].sort((x, y) => y.score - x.score).slice(0, 8);
}

function fontsOf(pages: Parsed[], css: string[]): string[] {
  const count = new Map<string, number>();
  const add = (raw: string, n: number) => {
    const f = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\s*!important$/i, '').trim();
    if (f && f.length <= 60 && !GENERIC_FONT.test(f) && !ICON_FONT.test(f) && /^[\p{L}\d][\p{L}\d &'._-]*$/u.test(f)) count.set(f, (count.get(f) ?? 0) + n);
  };
  for (const p of pages) for (const t of p.tags) {
    if (t.name !== 'link' || !/fonts\.(?:googleapis|bunny)\.(?:com|net)/i.test(t.attrs.href ?? '')) continue;
    try { for (const fam of new URL(t.attrs.href, p.url).searchParams.getAll('family')) for (const f of fam.split('|')) add(f.split(':')[0], 20); } catch { /* dirección mal escrita */ }
  }
  for (const text of css) for (const m of text.matchAll(/font-family\s*:\s*([^;}{,]{1,80})/gi)) add(m[1], 1);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f]) => f);
}

const DAYS: Record<string, string> = { mo: 'lunes', tu: 'martes', we: 'miércoles', th: 'jueves', fr: 'viernes', sa: 'sábado', su: 'domingo' };
const day = (s: unknown) => DAYS[String(s ?? '').split('/').pop()!.slice(0, 2).toLowerCase()] ?? '';

/** El horario de los datos estructurados, en palabras («lunes, martes 09:00 a 18:00»). */
function hoursOf(node: Record<string, any>): string {
  const spec = [node.openingHoursSpecification].flat().filter((x) => x && typeof x === 'object').map((x: any) => {
    const days = [x.dayOfWeek].flat().map(day).filter(Boolean);
    const time = (v: unknown) => /^\d{1,2}:\d{2}/.exec(String(v ?? ''))?.[0] ?? '';
    return days.length && time(x.opens) && time(x.closes) ? `${days.join(', ')} de ${time(x.opens)} a ${time(x.closes)}` : '';
  }).filter(Boolean);
  if (spec.length) return clean(spec.join('; '), 200);
  return clean([node.openingHours].flat().filter((x) => typeof x === 'string').join('; ')
    .replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su)\b/g, (d) => day(d)).replace(/([a-záéíóú])-([a-záéíóú])/g, '$1 a $2').replace(/(\d)-(\d)/g, '$1 a $2'), 200);
}

function addressOf(node: Record<string, any>): string {
  const a = Array.isArray(node.address) ? node.address[0] : node.address;
  if (typeof a === 'string') return clean(a, 300);
  if (!a || typeof a !== 'object') return '';
  const parts = ['streetAddress', 'addressLocality', 'addressRegion', 'postalCode'].map((k) => clean(a[k], 120)).filter(Boolean);
  return clean(parts.join(', '), 300);
}

function contactOf(pages: Parsed[], root: string): NonNullable<BrandProfileT['contact']> {
  const c = { whatsapp: '', phone: '', email: '', address: '', hours: '' };
  const socials: Record<string, string> = {};
  const social = (href: string) => {
    const host = siteHost(href);
    const net = Object.keys(SOCIAL).find((k) => SOCIAL[k].includes(host));
    if (!net || socials[net] || SHARE.test(href)) return;
    const u = new URL(href);
    if (u.pathname.replace(/\//g, '') || u.searchParams.get('id')) socials[net] = href.slice(0, 300);
  };
  for (const p of pages) {
    for (const t of p.tags) {
      const href = t.name === 'a' ? t.attrs.href ?? '' : '';
      if (/^tel:/i.test(href)) { if (!c.phone && digits(href).length >= 7) c.phone = clean(decodeURIComponentSafe(href.slice(4)), 40); }
      else if (/^mailto:/i.test(href)) {
        const mail = decodeURIComponentSafe(href.slice(7).split('?')[0]).trim();
        if (!c.email && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(mail)) c.email = mail;
      } else if (/wa\.me\/|whatsapp\.com\/send|^whatsapp:/i.test(href)) {
        const num = digits(/[?&]phone=([^&]+)/i.exec(href)?.[1] ?? /wa\.me\/([+\d]+)/i.exec(href)?.[1] ?? '');
        if (!c.whatsapp && num.length >= 10 && num.length <= 15) c.whatsapp = `+${num}`;
      } else if (/^https?:|^\/\//i.test(href)) { const u = absolute(href, p.url); if (u) social(u); }
    }
    for (const n of p.nodes) {
      if (!isOrg(n) && !n.address) continue;
      c.address ||= addressOf(n);
      c.phone ||= clean(n.telephone, 40);
      const mail = clean(n.email, 200).replace(/^mailto:/i, '');
      if (!c.email && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(mail)) c.email = mail;
      c.hours ||= hoursOf(n);
      for (const s of [n.sameAs].flat()) if (typeof s === 'string' && absolute(s, p.url)) social(absolute(s, p.url));
    }
  }
  return { ...c, website: root, socials };
}

function decodeURIComponentSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Solo lo que el perfil de marca acepta: un campo que no pasa su validación se descarta, no tumba lo demás. */
function valid(profile: BrandProfileT): BrandProfileT {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(profile)) {
    const one = BrandProfile.safeParse({ [k]: v });
    if (one.success) { out[k] = (one.data as Record<string, unknown>)[k]; continue; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[k] = Object.fromEntries(Object.entries(v).filter(([sub, x]) => BrandProfile.safeParse({ [k]: { [sub]: x } }).success));
  }
  return out as BrandProfileT;
}

/** La primera página es la portada. `css`: las hojas de estilo enlazadas que se pudieron leer. */
export function extractIdentity(input: SitePage[], css: string[]): SiteIdentity {
  const pages: Parsed[] = input.map((p) => { const tags = readTags(p.html); return { ...p, tags, nodes: jsonLdNodes(p.html, tags) }; });
  const home = pages[0];
  // Con su ruta: en Wix o Google Sites el negocio vive en una carpeta, no en la raíz del dominio.
  const root = trimSlashes(home.url.split(/[?#]/)[0]);
  const { name, description } = identityText(home);
  const styles = [...css, ...pages.flatMap((p) => p.tags.filter((t) => t.name === 'style').map((t) => innerOf(p.html, t)))];
  const inline = pages.flatMap((p) => p.tags.map((t) => t.attrs.style ?? '').filter(Boolean));
  const themeColor = metaContent(home.tags, 'theme-color', 'msapplication-tilecolor');
  return {
    profile: valid({
      name, description, website: root,
      colors: brandColors({ css: styles, inline, themeColor }),
      web_fonts: fontsOf(pages, styles),
      contact: contactOf(pages, root),
    }),
    logos: logoCandidates(pages, name),
  };
}
