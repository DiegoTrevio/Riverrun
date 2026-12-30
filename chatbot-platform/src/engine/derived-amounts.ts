/**
 * Montos que la respuesta calcula en una frase normal, sin escribir la operación: «con 20% de descuento la arrachera de
 * $340 te queda en $272», «el enganche es del 10%: $385,000 de $3,850,000», «una arrachera de $340 y dos cervezas de $60,
 * en total $460».
 *
 * Es estrecho a propósito: un monto que no sigue una de estas formas se revisa como cualquier otro (y la IA puede escribir
 * la operación, que revisa arithmetic.ts). Cada parte debe estar a la vista y ligada a lo suyo:
 * - el precio base es del negocio y está en la misma oración o en la anterior;
 * - el porcentaje es del negocio y se usa para lo mismo: un anticipo del 30% no sirve de descuento;
 * - si el negocio dice de qué producto es («10% en faciales») o con qué condición («los martes», «en efectivo»), el precio
 *   es de ese producto y la respuesta dice la condición;
 * - en una suma, cada precio va con la cantidad escrita junto a él, que el cliente dijo;
 * - el IVA solo se agrega si el negocio dice que sus precios van más IVA.
 */
import { moneyIn, percentsIn, spokenNumbers } from './text.js';

export interface AmountSources {
  /** Información del negocio, en minúsculas y sin acentos. */
  business: string;
  ivaRate: number | null;
  isPrice: (amount: string) => boolean;
  /** ¿El cliente dijo esa cantidad? */
  customerSaid: (quantity: number) => boolean;
}

const word = (alternatives: string) => new RegExp(String.raw`(?<![\p{L}])(?:${alternatives})(?![\p{L}])`, 'u');
const DISCOUNT = word(String.raw`descuentos?|rebaja\p{L}*|off|discounts?`);
/** Una parte del precio que se paga antes. */
const DEPOSIT = word(String.raw`anticipos?|adelantos?|enganches?|apart\p{L}+|agend\p{L}+|reserv\p{L}+|deposit\p{L}*|down\s+payments?`);
const CLOSING_COSTS = word(String.raw`escritur\p{L}+|closing\s+costs?`);
const HALF = word(String.raw`la\s+mitad|half`);
const TOTAL = word(String.raw`total|serian|suman|juntos|juntas|together`);
const IVA = word('iva');
const IVA_ADDED = /(?:mas|\+)\s*(?:el\s+)?iva(?!\p{L})|(?:sin|no\s+incluyen?)\s+(?:el\s+)?iva(?!\p{L})|iva\s+no\s+incluido/u;
const IVA_NOT_ADDED = /(?<!no\s)(?:incluyen?|incluido|con)\s+(?:el\s+|ya\s+)?iva(?!\p{L})|iva\s+(?:ya\s+)?incluido|exent\p{L}*|no\s+(?:se\s+)?(?:cobr|manej|aplic)\p{L}*\s+(?:el\s+)?iva(?!\p{L})/u;
const NEGATED = word(String.raw`no|nunca|tampoco|sin|not|never|don't|doesn't`);

const same = (a: number, b: number) => Math.abs(a - b) < 0.011;
const sentencesOf = (text: string) => text.split(/[.!?](?=\s|$)|\n+/).filter((s) => s.trim());

/** «faciales» y «facial», «tintes» y «tinte»: la misma palabra. */
const rootOf = (w: string) => w.replace(/(?:es|s)$/, '').replace(/[aeo]$/, '');
/** Palabras que acompañan a un precio o a una oferta sin nombrar un producto. */
const FILLER = new Set(`con por los las una uno unas unos del que sus tus mas sin hay sea son van the and for our off you your with all any every each from get on
  para este esta estos estas ese esa cada solo desde hasta entre como cuando tambien todo todos toda todas cualquier cualquiera nuestro nuestra nuestros nuestras
  precio precios costo costos cuesta cuestan cuestas sale salen tiene tienen tienes tenemos manejamos ofrecemos damos hacemos hacer pedimos pide piden incluye incluyen
  queda quedan quedaria seria serian total pesos mxn usd iva price prices cost costs have has offer give
  hora horas noche noches dia dias mes meses persona personas pieza piezas unidad unidades minutos hour hours night nights day days person people
  servicio servicios producto productos articulo articulos cita citas visita visitas sesion sesiones compra compras cliente clientes pago pagos pagar pagando minimo minima
  service services product products item items appointment appointments visit purchase customer customers payment`.split(/\s+/));
const namesIn = (text: string) => (text.match(/\p{L}{3,}/gu) ?? [])
  .filter((w) => !FILLER.has(w) && ![DISCOUNT, DEPOSIT, CLOSING_COSTS, ...CONDITIONS.flat()].some((p) => p.test(w))).map(rootOf);

/** Condiciones de una oferta, por grupos. Las palabras de un mismo renglón son la misma condición. */
const DAYS = ['lunes|mondays?', 'martes|tuesdays?', 'miercoles|wednesdays?', 'jueves|thursdays?', 'viernes|fridays?', 'sabados?|saturdays?', 'domingos?|sundays?'].map(word);
const CONDITIONS = [
  DAYS,
  [word('efectivo|contado|cash'), word('tarjetas?|cards?'), word('transferencias?|transfers?')],
  [word(String.raw`primera?|nuev[oa]s?|first|new`), word(String.raw`cumplean\p{L}*|birthdays?`), word(String.raw`estudiantes?|students?`),
    word('mayores|jubilad[oa]s?|seniors?'), word('soci[oa]s?|miembros?|members?'), word('grupos?|groups?'), word('mayoreo|wholesale')],
];
const DAY_RANGE = new RegExp(String.raw`(${DAYS.map((d) => d.source).join('|')})\s+(?:al?|to|through)\s+(${DAYS.map((d) => d.source).join('|')})`, 'u');
const WORKWEEK = word(String.raw`entre\s+semana|weekdays?`);

/** Los días que dice un texto, con los de en medio: «de lunes a viernes» son cinco. */
function daysIn(text: string): Set<number> {
  const days = new Set(DAYS.flatMap((d, i) => (d.test(text) ? [i] : [])));
  if (WORKWEEK.test(text)) for (let i = 0; i < 5; i++) days.add(i);
  const range = DAY_RANGE.exec(text);
  if (range) {
    const to = DAYS.findIndex((d) => d.test(range[2]));
    for (let i = DAYS.findIndex((d) => d.test(range[1])); i !== to; i = (i + 1) % 7) days.add(i);
  }
  return days;
}

/** Si el negocio pone una condición, la respuesta también la dice (y no otro día). */
function saysConditions(offer: string, reply: string): boolean {
  const [asked, said] = [daysIn(offer), daysIn(reply)];
  if (asked.size && ![...said].some((d) => asked.has(d))) return false;
  return CONDITIONS.slice(1).every((group) => {
    const wanted = group.filter((c) => c.test(offer));
    return !wanted.length || wanted.some((c) => c.test(reply));
  });
}

/** Lo que el negocio vende con precio: «Masaje $600» → 600, «masaj». */
interface Item { price: number; names: string[] }
function itemsOf(business: string[]): Item[] {
  return business.flatMap((s) => {
    const money = moneyIn(s);
    // «$600 masaje, $500 facial»: el nombre va después del precio.
    const after = money.length > 0 && !namesIn(s.slice(0, money[0].start)).length;
    let last: string[] = [];
    return money.map((m, i): Item => {
      const names = namesIn(after ? s.slice(m.end, money[i + 1]?.start) : s.slice(money[i - 1]?.end ?? 0, m.start));
      // «Tapete | $77 | $88»: el segundo precio es de lo mismo.
      last = names.length ? names : last;
      return { price: Number(m.value), names: last };
    });
  });
}

/** Las palabras de producto junto al precio que empieza en `start`. */
function productOf(sentence: string, start: number, end: number, previous: string, names: Set<string>): string[] {
  const before = sentence.slice(Math.max(0, ...moneyIn(sentence).filter((m) => m.end <= start).map((m) => m.end)), start);
  // Lo más pegado al precio manda: en «10% en faciales, el masaje de $600» el precio es del masaje.
  for (const text of [before.split(/[,;:]/).at(-1)!, before, sentence.slice(end).split(/[,;:]|\d/)[0], previous]) {
    const found = namesIn(text).filter((n) => names.has(n));
    if (found.length) return found;
  }
  return [];
}

interface Base { price: number; product: string[] }

/** ¿El negocio usa ese porcentaje para lo mismo que la respuesta, para ese producto y con las condiciones que ella dice? */
function usedFor(percent: string, purpose: RegExp, base: Base, o: { business: string[]; items: Item[]; names: Set<string>; reply: string }): boolean {
  // De los que cuestan eso, el que más se parece a como lo nombra la respuesta.
  const overlap = (i: Item) => base.product.filter((n) => i.names.includes(n)).length;
  const priced = o.items.filter((i) => same(i.price, base.price));
  const best = Math.max(0, ...priced.map(overlap));
  const candidates = base.product.length && !best ? [] : priced.filter((i) => overlap(i) === best);
  return o.business.some((s) => {
    if (!percentsIn(s).includes(percent) || !purpose.test(s) || NEGATED.test(s) || !saysConditions(s, o.reply)) return false;
    // «10% en faciales y masajes»: cada parte es un producto. Sin nombrar algo con precio («en todo», «en alimentos») no se
    // sabe que excluya a este.
    const parts = (text: string) => text.split(/[,;/]|\s(?:y|e|o|u|and|or)\s/).map((x) => namesIn(x).filter((n) => o.names.has(n))).filter((x) => x.length);
    const own = parts(s.split(/[,;]/).find((x) => percentsIn(x).includes(percent)) ?? s);
    const only = own.length ? own : parts(s);
    return !only.length || candidates.some((i) => only.some((part) => part.every((n) => i.names.includes(n))));
  });
}

/** Suma de los precios de una oración, cada uno por la cantidad escrita antes de él. `null` = alguna no la dijo el cliente. */
function sumOf(sentence: string, prices: { value: string; start: number; end: number }[], sources: AmountSources): number | null {
  if (prices.length < 2) return null;
  let total = 0;
  for (const p of prices) {
    const before = sentence.slice(0, p.start);
    const from = Math.max(...moneyIn(sentence).filter((m) => m.end <= p.start).map((m) => m.end), before.lastIndexOf(':') + 1, 0);
    const numbers = spokenNumbers(sentence.slice(from, p.start)).filter((n) => n !== 1);
    if (numbers.length > 1 || numbers.some((n) => !sources.customerSaid(n))) return null;
    total += Number(p.value) * (numbers[0] ?? 1);
  }
  return total;
}

/** Los montos de `reply` (en minúsculas y sin acentos) que salen de las cuentas de arriba. */
export function derivedAmounts(reply: string, sources: AmountSources): Set<string> {
  const business = sentencesOf(sources.business);
  const addsIva = sources.ivaRate !== null && IVA_ADDED.test(sources.business) && !IVA_NOT_ADDED.test(sources.business);
  const items = itemsOf(business);
  const names = new Set(items.flatMap((i) => i.names));
  const found = new Set<string>();
  const sentences = sentencesOf(reply);
  sentences.forEach((sentence, i) => {
    const previous = i ? sentences[i - 1] : '';
    const here = moneyIn(sentence);
    const prices = here.filter((m) => sources.isPrice(m.value));
    const nearby = prices.length ? prices : moneyIn(previous).filter((m) => sources.isPrice(m.value));
    const bases = nearby.map((m): Base => ({
      price: Number(m.value),
      product: prices.length ? productOf(sentence, m.start, m.end, previous, names) : productOf(previous, m.start, m.end, sentences[i - 2] ?? '', names),
    }));
    const backed = (percent: string, purpose: RegExp, base: Base) => usedFor(percent, purpose, base, { business, items, names, reply });
    const totals: number[] = [];
    if (TOTAL.test(sentence)) {
      const sum = sumOf(sentence, prices, sources);
      if (sum !== null) totals.push(sum);
    }
    const percents = percentsIn(sentence);
    const shares = HALF.test(sentence) ? [...percents, '50'] : percents;
    // El descuento puede venir en la oración de antes («Hay 20% de descuento. La arrachera baja de $340 a $272»).
    const offer = percents.length ? sentence : previous;
    const discounts = prices.length && DISCOUNT.test(offer) && !NEGATED.test(offer) && !NEGATED.test(sentence) ? percentsIn(offer) : [];
    const purposes = [DEPOSIT, CLOSING_COSTS].filter((p) => p.test(sentence));
    for (const { value } of here) {
      if (sources.isPrice(value)) continue;
      const amount = Number(value);
      const ok = totals.some((t) => same(amount, t))
        || bases.some((b) => discounts.some((p) => same(amount, b.price * (1 - Number(p) / 100)) && backed(p, DISCOUNT, b)))
        || bases.some((b) => shares.some((p) => same(amount, b.price * Number(p) / 100) && purposes.some((purpose) => backed(p, purpose, b))))
        || (addsIva && IVA.test(sentence) && [...prices.map((m) => Number(m.value)), ...totals].some((b) => same(amount, b * (1 + sources.ivaRate!)) || same(amount, b * sources.ivaRate!)));
      if (ok) found.add(value);
    }
  });
  return found;
}
