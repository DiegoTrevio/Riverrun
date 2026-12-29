/**
 * Montos que la respuesta calcula en una frase normal, sin escribir la operación: «con 20% de descuento la arrachera de
 * $340 te queda en $272», «el enganche es del 10%: $385,000 de $3,850,000», «una arrachera de $340 y dos cervezas de $60,
 * en total $460».
 *
 * Es estrecho a propósito: un monto que no sigue una de estas formas se revisa como cualquier otro (y la IA puede escribir
 * la operación, que revisa arithmetic.ts). Cada parte debe estar a la vista y ligada a lo suyo:
 * - el precio base es del negocio y está en la misma oración o en la anterior;
 * - el porcentaje es del negocio y se usa para lo mismo: un anticipo del 30% no sirve de descuento;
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

/** ¿El negocio usa ese porcentaje para lo mismo que la respuesta? */
const usedFor = (percent: string, purpose: RegExp, business: string[]) =>
  business.some((s) => percentsIn(s).includes(percent) && purpose.test(s) && !NEGATED.test(s));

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
  const found = new Set<string>();
  const sentences = sentencesOf(reply);
  sentences.forEach((sentence, i) => {
    const previous = i ? sentences[i - 1] : '';
    const here = moneyIn(sentence);
    const prices = here.filter((m) => sources.isPrice(m.value));
    const nearby = prices.length ? prices : moneyIn(previous).filter((m) => sources.isPrice(m.value));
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
      const bases = nearby.map((m) => Number(m.value));
      const ok = totals.some((t) => same(amount, t))
        || bases.some((b) => discounts.some((p) => same(amount, b * (1 - Number(p) / 100)) && usedFor(p, DISCOUNT, business)))
        || bases.some((b) => shares.some((p) => same(amount, b * Number(p) / 100) && purposes.some((purpose) => usedFor(p, purpose, business))))
        || (addsIva && IVA.test(sentence) && [...prices.map((m) => Number(m.value)), ...totals].some((b) => same(amount, b * (1 + sources.ivaRate!)) || same(amount, b * sources.ivaRate!)));
      if (ok) found.add(value);
    }
  });
  return found;
}
