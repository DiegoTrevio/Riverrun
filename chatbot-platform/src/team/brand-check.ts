/**
 * Revisión automática de un texto antes de que el Revisor de marca dictamine: reglas fijas, sin IA. Dos cosas que un
 * modelo puede pasar por alto y que cuestan caro: un precio que no existe en el negocio (art. 7 LFPC: lo anunciado se
 * respeta) y una promesa de resultado garantizado. Lo que encuentra va al prompt del Revisor y, además, con algo
 * pendiente el dictamen «aprobado» no se acepta (src/team/tools.ts): puede pedir cambios o bloquear.
 *
 * No juzga lo que no puede saber: si el negocio no tiene ningún precio registrado en el inventario ni en Contenido, los
 * montos no se revisan aquí. Todo va por `account_id`.
 */
import { brandVoice } from '../brand-identity.js';
import { avoidedIn } from '../brand-words.js';
import { query } from '../db.js';

const NUM = String.raw`\d{1,3}(?:[,.]\d{3})+(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const SCALE = String.raw`(?:\s?(millones|mill[oó]n|mdp|mil|k)(?![\p{L}\d])(?:\s(\d{3})(?![\d,.]*\d))?)?`;
/** Un monto se reconoce por su moneda: «$42,500», «42 mil 500 pesos», «MXN 1,200», «90 USD», «42,500 M.N.». */
const AMOUNT = new RegExp(
  String.raw`(?:\$|(?<![\p{L}\d])(?:mxn|usd)\s?\$?)\s?(${NUM})${SCALE}|(?<![\d.,])(${NUM})${SCALE}\s?(?:de\s)?(?:pesos|mxn|usd|d[oó]lares|m\.?\s?n\.?)(?![\p{L}\d])`, 'giu');

/** «42,500.00» → 42500; «42.500» → 42500; «1200» → 1200; «99,50» → 99.5. */
function toNumber(raw: string): number {
  if (/^\d{1,3}(?:[,.]\d{3})+(?:\.\d{1,2})?$/.test(raw)) {
    const cents = /[,.]\d{3}(\.\d{1,2})$/.exec(raw)?.[1] ?? '';
    return Number(raw.slice(0, raw.length - cents.length).replace(/[,.]/g, '') + cents);
  }
  return Number(raw.replace(',', '.'));
}
const factor = (s: string | undefined) => (!s ? 1 : /^(mil|k)$/i.test(s) ? 1000 : 1_000_000);

/** «42 mil 500» → 42500: el resto solo va detrás de «mil». */
const amountOf = (n: string, scale?: string, rest?: string) => toNumber(n) * factor(scale) + (rest && /^mil$/i.test(scale ?? '') ? Number(rest) : 0);

/** `before`: lo dice como precio anterior («antes $50,000», «de $50,000 a $42,500»). */
export interface Amount { shown: string; value: number; before?: boolean }
const SAID_BEFORE = /(?:antes|anterior(?:mente)?|normal(?:mente)?|costaba|val[ií]a)[^.$\d]{0,20}$/iu;

/** Los montos con moneda que dice un texto. */
export function amountsIn(text: string): Amount[] {
  const out: Amount[] = [];
  for (const m of (text ?? '').matchAll(AMOUNT)) {
    const value = m[1] ? amountOf(m[1], m[2], m[3]) : amountOf(m[4], m[5], m[6]);
    const head = text.slice(Math.max(0, m.index - 40), m.index);
    const before = SAID_BEFORE.test(head) || (/(?<!\p{L})de\s*$/iu.test(head) && /^\s*a\s+(?:solo\s+)?\$/iu.test(text.slice(m.index + m[0].length)));
    if (Number.isFinite(value) && value > 0) out.push({ shown: m[0].trim(), value, ...(before ? { before } : {}) });
  }
  return out;
}

/** Las cifras de un precio guardado como texto («$1,200 a $1,500» → [1200, 1500]; «850 mil pesos» → [850000]). */
export const pricesInLabel = (label: string | null | undefined): number[] =>
  [...String(label ?? '').matchAll(new RegExp(`(${NUM})${SCALE}`, 'giu'))].map((m) => amountOf(m[1], m[2], m[3])).filter((n) => n > 0);

/** El inventario guarda el precio con o sin IVA y el anuncio puede decirlo del otro modo: los dos son el precio real. */
const IVA = [1, 1.16, 1.08];
const same = (a: number, b: number) => Math.abs(a - b) < 1;
export const isKnownPrice = (value: number, known: number[]) => known.some((k) => IVA.some((r) => same(value, k * r) || same(value * r, k)));

/** Promesas de resultado que Meta y la ley no permiten. «Garantía de 1 año» es una condición real y no cuenta. */
const PROMISES: RegExp[] = [
  /(?:resultados?|ganancias?|ingresos?|rendimientos?|ventas?|cr[eé]ditos?|aprobaci[oó]n|[eé]xito|plusval[ií]a)\s+(?:\p{L}+\s+)?(?:100\s?%\s+)?(?:garantizad[oa]s?|asegurad[oa]s?)/giu,
  /(?:garantizamos|te aseguramos)\s+(?:\p{L}+\s+)?(?:resultados?|ganancias?|ingresos?|rendimientos?|ventas|cr[eé]dito|aprobaci[oó]n|[eé]xito|plusval[ií]a)/giu,
  /aprobaci[oó]n segura|100\s?%\s+garantizad[oa]/giu,
];
/** Un aviso legal niega la promesa: «Resultados no garantizados», «No garantizamos resultados». */
const NEGATED = /(?<!\p{L})(?:no|ni|sin|nunca)\s+(?:(?:hay|existen|ofrecemos|prometemos|damos|son|est[aá]n)\s+)?$/iu;
const denied = (text: string, m: RegExpExecArray) => /\s(?:no|ni|nunca)\s/iu.test(m[0]) || NEGATED.test(text.slice(Math.max(0, m.index - 30), m.index));

export interface BrandIssue { regla: 'precio' | 'promesa' | 'palabra'; detalle: string }

/**
 * Lo que no cuadra en un texto, dados los precios registrados del negocio (vacío: no hay con qué comparar montos).
 * `before`: precios anteriores, que solo valen si el texto los dice como tales.
 */
export function brandIssues(text: string, known: number[], before: number[] = []): BrandIssue[] {
  const out: BrandIssue[] = [];
  if (known.length) {
    const seen = new Set<number>();
    for (const a of amountsIn(text)) {
      if (seen.has(a.value) || isKnownPrice(a.value, known) || (a.before && isKnownPrice(a.value, before))) continue;
      seen.add(a.value);
      out.push({ regla: 'precio', detalle: `El texto dice «${a.shown}» y ese monto no es el precio de nada en el inventario ni en Contenido.` });
    }
  }
  for (const re of PROMISES) {
    const m = [...(text ?? '').matchAll(re)].find((x) => !denied(text, x));
    if (m) { out.push({ regla: 'promesa', detalle: `El texto promete un resultado: «${m[0]}».` }); break; }
  }
  return out;
}

/**
 * Los precios registrados del negocio: el inventario activo y los productos de Contenido. Un producto copiado del
 * inventario conserva el precio de cuando se copió: para esos manda el inventario.
 */
export async function knownPrices(accountId: string): Promise<{ now: number[]; before: number[] }> {
  const [items, products] = await Promise.all([
    query<{ price_min: string | null; price_max: string | null }>(
      `SELECT price_min::text, price_max::text FROM price_items WHERE account_id = $1 AND active AND price_mode <> 'tbd'`, [accountId]),
    query<{ price: string | null; price_before: string | null; source: string }>(`SELECT price, price_before, source FROM creative_products WHERE account_id = $1`, [accountId]),
  ]);
  const now = [
    ...items.flatMap((i) => [i.price_min, i.price_max]).filter((v) => v !== null).map((v) => Number(v) / 100),
    ...products.flatMap((p) => [...(p.source === 'inventario' ? [] : pricesInLabel(p.price))]),
  ];
  return { now: [...new Set(now)].filter((n) => n > 0), before: products.flatMap((p) => pricesInLabel(p.price_before)) };
}

/** La revisión automática del texto de una tarea `revision_marca`. */
export async function checkBrandText(accountId: string, text: string): Promise<BrandIssue[]> {
  const [{ now, before }, voice] = await Promise.all([knownPrices(accountId), brandVoice(accountId)]);
  const words = avoidedIn(text, voice.words_avoid);
  return [...brandIssues(text, now, before), ...(words.length ? [{ regla: 'palabra' as const, detalle: `El texto usa palabras que el negocio no quiere usar: ${words.map((w) => `«${w}»`).join(', ')}.` }] : [])];
}
