/**
 * Lectura de las etiquetas de una página en una sola pasada, sin expresiones que retrocedan: el HTML lo escribe
 * cualquiera y una página rota a propósito no debe detener el proceso. Solo separa etiquetas y atributos; el texto
 * visible lo saca `htmlToText`.
 */
import { decodeEntities } from '../knowledge-import.js';

export interface Tag {
  name: string;
  attrs: Record<string, string>;
  /** Posición de la etiqueta y del texto que sigue. */
  start: number;
  end: number;
}

/** Una etiqueta más larga que esto no es de una página normal (las imágenes en línea se descartan). */
const MAX_TAG = 20_000;
/** Etiquetas sin cerrar que se toleran antes de dejar de leer. */
const MAX_BROKEN = 100;
const NAMES = new Set(['a', 'link', 'meta', 'img', 'svg', 'style', 'script', 'title', 'header', 'footer', 'body', 'button', 'html', 'source']);

const ATTR = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function attributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR)) {
    const key = m[1].toLowerCase();
    if (!(key in out)) out[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  return out;
}

/** Una página real no pasa de unos miles; con esto una hecha a propósito no llena la memoria. */
const MAX_TAGS = 20_000;
/** Cajas de la página: solo dicen algo de la marca si traen su propio estilo. */
const BOXES = new Set(['div', 'section', 'td', 'tr', 'table', 'main', 'aside', 'span', 'ul', 'li', 'h1', 'h2', 'h3', 'p']);

/** Fin de la etiqueta que abre en `lt`: el primer «>» fuera de comillas. -1 si no cierra dentro del tope. */
function tagEnd(html: string, lt: number): number {
  const limit = Math.min(html.length, lt + MAX_TAG);
  let quote = '';
  for (let i = lt + 1; i < limit; i++) {
    const c = html[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '>') return i;
    if ((c === '"' || c === "'") && /[=\s]/.test(html[i - 1])) quote = c;
  }
  return -1;
}

/** Las etiquetas que importan para la identidad, en orden de aparición (sin las que van dentro de comentarios o scripts). */
export function readTags(html: string): Tag[] {
  const out: Tag[] = [];
  let broken = 0;
  let i = 0;
  while (i < html.length && broken < MAX_BROKEN && out.length < MAX_TAGS) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const name = /^<([a-z][a-z0-9]*)/i.exec(html.slice(lt, lt + 20))?.[1]?.toLowerCase() ?? '';
    const box = BOXES.has(name);
    if (!box && !NAMES.has(name)) { i = lt + 1; continue; }
    const gt = tagEnd(html, lt);
    if (gt < 0) { broken++; i = lt + 1; continue; }
    if (box && !/\sstyle\s*=/i.test(html.slice(lt, gt))) { i = gt + 1; continue; }
    out.push({ name, attrs: attributes(html.slice(lt + 1 + name.length, gt)), start: lt, end: gt + 1 });
    i = gt + 1;
    // Lo de adentro de un script no son etiquetas de la página.
    if (name === 'script' || name === 'style') {
      const close = closeOf(html, name, i);
      if (close < 0) break; // sin cierre, el resto de la página es ese script
      i = close;
    }
  }
  return out;
}

/** Posición del cierre `</name` a partir de `from`, o -1. */
export function closeOf(html: string, name: string, from: number): number {
  const re = new RegExp(`</${name}(?![a-z0-9-])`, 'gi');
  re.lastIndex = from;
  return re.exec(html)?.index ?? -1;
}

/**
 * El contenido de una etiqueta con cierre (`<style>…</style>`), hasta `max` letras. El cierre solo se busca en ese tramo:
 * miles de etiquetas sin cerrar no obligan a recorrer la página completa cada vez.
 */
export function innerOf(html: string, tag: Tag, max = 500_000): string {
  const part = html.slice(tag.end, tag.end + max);
  const close = closeOf(part, tag.name, 0);
  return close < 0 ? part : part.slice(0, close);
}

/** El primer `<meta>` con contenido entre los nombres dados, en orden de preferencia. */
export function metaContent(tags: Tag[], ...names: string[]): string {
  for (const want of names) {
    const hit = tags.find((t) => t.name === 'meta' && [t.attrs.property, t.attrs.name, t.attrs.itemprop].some((v) => v?.toLowerCase() === want) && t.attrs.content);
    if (hit) return hit.attrs.content.replace(/\s+/g, ' ').trim();
  }
  return '';
}

/** Todos los objetos de los datos estructurados (JSON-LD) de la página, incluidos los anidados. */
export function jsonLdNodes(html: string, tags: Tag[]): Record<string, any>[] {
  const nodes: Record<string, any>[] = [];
  const walk = (x: unknown, depth: number) => {
    if (depth > 8 || nodes.length > 500 || !x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const v of x) walk(v, depth + 1); return; }
    nodes.push(x as Record<string, any>);
    for (const v of Object.values(x)) walk(v, depth + 1);
  };
  for (const t of tags) {
    if (t.name !== 'script' || !/ld\+json/i.test(t.attrs.type ?? '')) continue;
    try { walk(JSON.parse(innerOf(html, t).trim()), 0); } catch { /* datos mal escritos: se siguen leyendo los demás */ }
  }
  return nodes;
}
