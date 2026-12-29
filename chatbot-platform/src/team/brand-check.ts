/**
 * Revisión automática de un texto antes de que el Revisor de marca dictamine: reglas fijas, sin IA. Tres cosas que un
 * modelo puede pasar por alto y que cuestan caro: un precio que no existe en el negocio (art. 7 LFPC: lo anunciado se
 * respeta), una oferta que el negocio no dijo (meses sin intereses, sin enganche, a mitad de precio) y una promesa de
 * resultado garantizado. Lo que encuentra va al prompt del Revisor y, además, con algo
 * pendiente el dictamen «aprobado» no se acepta (src/team/tools.ts): puede pedir cambios o bloquear.
 *
 * No juzga lo que no puede saber: si el negocio no tiene ningún precio registrado en el inventario ni en Contenido, los
 * montos no se revisan aquí. Todo va por `account_id`.
 */
import { brandVoice } from '../brand-identity.js';
import { avoidedIn } from '../brand-words.js';
import { query } from '../db.js';
import { FactCorpus } from '../engine/text.js';
import { unbackedOffers } from '../social/offer-checks.js';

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

/** Un porcentaje es una oferta si baja el precio («20 % menos»); «100 % seguro» o «10 % más ligera», no. */
const PERCENT_OFF = /\d\s?(?:%|por\s?ciento)\s+(?:de\s+)?(?:descuento|rebaja|menos|off|discount)|(?:descuento|rebaja|ahorra|discount|save)\s+(?:\p{L}+\s+){0,2}\d+\s?(?:%|por\s?ciento)/iu;
/** En inglés «free» no siempre es gratis: «gluten free», «sugar-free», «feel free». */
const NOT_A_GIFT = /(?<![\p{L}])(?:\p{L}{1,30}-free|(?:gluten|sugar|dairy|lactose|fat|cruelty|smoke|stress|hands|feel) free)(?![\p{L}])/giu;
/** Ofertas que el negocio no dijo: con cifra o regalo (20 % menos, 2x1, envío gratis) y sin cifra (sin enganche). */
function offersNotGiven(text: string, sources: string[]): string[] {
  const figures = new FactCorpus(sources).unsupportedOffers((text ?? '').replace(NOT_A_GIFT, ' ')).filter((o) => !/^[\d.]+%$/.test(o) || PERCENT_OFF.test(text)).map((o) => (o.startsWith('«') ? o : `«${o}»`));
  return [...new Set([...figures, ...unbackedOffers(text, sources)])];
}

export interface BrandIssue { regla: 'precio' | 'oferta' | 'promesa' | 'palabra'; detalle: string }

/**
 * Lo que no cuadra en un texto, dados los precios registrados del negocio (vacío: no hay con qué comparar montos).
 * `before`: precios anteriores, que solo valen si el texto los dice como tales. `sources`: lo que el negocio dice de sí
 * mismo, de donde salen sus ofertas (sin ella, las ofertas no se revisan).
 */
export function brandIssues(text: string, known: number[], before: number[] = [], sources?: string[]): BrandIssue[] {
  const out: BrandIssue[] = [];
  if (known.length) {
    const seen = new Set<number>();
    for (const a of amountsIn(text)) {
      if (seen.has(a.value) || isKnownPrice(a.value, known) || (a.before && isKnownPrice(a.value, before))) continue;
      seen.add(a.value);
      out.push({ regla: 'precio', detalle: `El texto dice «${a.shown}» y ese monto no es el precio de nada en el inventario ni en Contenido.` });
    }
  }
  for (const offer of sources ? offersNotGiven(text, sources) : []) {
    out.push({ regla: 'oferta', detalle: `El texto ofrece ${offer} y eso no está en la información del negocio.` });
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

/**
 * Dónde dice el negocio qué ofrece: su información y la de su asistente, su inventario, sus productos de Contenido y lo que el dueño le pidió
 * al Equipo. No cuenta lo que escriben los agentes, ni un texto que el dueño solo mandó a revisar.
 */
export async function offerSources(accountId: string): Promise<string[]> {
  const rows = await query<{ said: string }>(
    `SELECT concat_ws(E'\\n', k.title, k.content) AS said FROM knowledge_items k JOIN chatbots b ON b.id = k.chatbot_id WHERE b.account_id = $1 AND b.active AND k.active
     UNION ALL SELECT concat_ws(E'\\n', name, personality->>'prompt') FROM chatbots WHERE account_id = $1 AND active
     UNION ALL SELECT concat_ws(E'\\n', name, description) FROM price_items WHERE account_id = $1 AND active
     UNION ALL SELECT concat_ws(E'\\n', title, description, price, copy->>'title', copy->>'subtitle', copy->>'cta', specs::text) FROM creative_products WHERE account_id = $1
     UNION ALL SELECT concat_ws(E'\\n', title, payload::text) FROM team_tasks
                WHERE account_id = $1 AND from_agent = 'owner' AND kind <> 'revision_marca' AND created_at > now() - interval '90 days'`, [accountId]);
  return rows.map((r) => r.said);
}

/** La revisión automática del texto de una tarea `revision_marca` o de un anuncio. */
export async function checkBrandText(accountId: string, text: string): Promise<BrandIssue[]> {
  const [{ now, before }, sources, voice] = await Promise.all([knownPrices(accountId), offerSources(accountId), brandVoice(accountId)]);
  const words = avoidedIn(text, voice.words_avoid);
  return [...brandIssues(text, now, before, sources), ...(words.length ? [{ regla: 'palabra' as const, detalle: `El texto usa palabras que el negocio no quiere usar: ${words.map((w) => `«${w}»`).join(', ')}.` }] : [])];
}
