/**
 * Cantidades en lo que escribe el cliente: cifras («1,500», «2.5», «2 1/2») y palabras («ciento cincuenta», «dos docenas»,
 * «una hora y media», «eighty guests»). Con esto el validador comprueba que cada cantidad de una cotización salió del
 * cliente, y que la IA no usó una que él ya cambió.
 */
import { normalize } from '../engine/text.js';

const UNITS: Record<string, number> = {
  un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
};
const TEENS: Record<string, number> = {
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veintiun: 21, veintiuno: 21, veintiuna: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26,
  veintisiete: 27, veintiocho: 28, veintinueve: 29,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const HUNDREDS: Record<string, number> = {
  cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300, cuatrocientos: 400, cuatrocientas: 400,
  quinientos: 500, quinientas: 500, seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800,
  ochocientas: 800, novecientos: 900, novecientas: 900,
};
const AND = new Set(['y', 'and']);
const THOUSAND = new Set(['mil', 'k', 'thousand']);
const HALF = new Set(['media', 'medio', 'half']);
const DOZEN = new Set(['docena', 'docenas', 'dozen', 'dozens']);
const PAIR = new Set(['par', 'pares', 'pair', 'pairs']);
/** Medidas que se parten a la mitad: «2 horas y media», «metro y medio» (pero no «80 personas y media hora»). */
const MEASURE = /^(?:horas?|dias?|semanas?|mes(?:es)?|anos?|metros?|mts?|m|km|kilometros?|kilos?|kg|litros?|toneladas?|pulgadas?|hours?|days?|weeks?|months?|years?|meters?|yards?|miles?|pounds?|tons?|gallons?)$/;

interface Quantity {
  /** Lecturas posibles: «3 docenas» son 36 piezas o 3 docenas (si así se vende); «1.500» es 1.5 o 1500. */
  values: number[];
  /** Palabras que siguen («80 personas adultas» → personas, adultas). */
  after: string[];
  /** «ya no 80», «en vez de 80»: el cliente la descarta. */
  dropped: boolean;
  /** «otras 20», «20 más»: se agrega a lo que ya pidió. */
  added: boolean;
  /** «que sean 100», «ahora somos 100». */
  stated: boolean;
}

const ADDED_BEFORE = /(?:^| )(?:otr[oa]s?|another|agreg\w*|add)$/;
const ADDED_AFTER = /^(?:mas|adicional(?:es)?|extras?|more|additional)$/;
const DROPPED_BEFORE = /(?:^| )(?:ya no(?: son| somos| seran)?|no son|no somos|no seran|en vez de|en lugar de|instead of|not)$/;
const STATED_BEFORE = /(?:^| )(?:sean|son|somos|seran|fueran|seriamos|serian|make it|be)$/;

/** Una cifra escrita: la coma separa miles si agrupa de tres en tres; si no, es decimal. */
function digits(raw: string): number[] {
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw)) return [Number(raw.replace(/,/g, ''))];
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/.test(raw)) {
    const grouped = Number(raw.replace(/\./g, '').replace(',', '.'));
    return /^\d+\.\d{3}$/.test(raw) ? [Number(raw), grouped] : [grouped];
  }
  const n = Number(raw.replace(',', '.'));
  return Number.isFinite(n) ? [n] : [];
}

const FRACTION: Record<string, number> = { '1/2': 0.5, '1/4': 0.25, '3/4': 0.75 };

function readQuantities(text: string): Quantity[] {
  const t = normalize(text).replace(/½/g, ' 1/2 ').replace(/¼/g, ' 1/4 ').replace(/¾/g, ' 3/4 ')
    .replace(/(?<=(?:^|[\s\d])(?:m|mts?|cm|km|metros?))[23](?![\p{L}\p{N}])/gu, ''); // «40 m2» son 40
  const tokens = t.match(/\d+\/\d+|\d[\d.,]*\d|\d|\p{L}+/gu) ?? [];
  const out: Quantity[] = [];

  /** Número en palabras desde `i` (sin miles): «ciento cincuenta y dos», «one hundred and twenty». */
  const words = (i: number): { n: number; next: number } | null => {
    let n = 0;
    let j = i;
    if (HUNDREDS[tokens[j]] !== undefined) n = HUNDREDS[tokens[j++]];
    else if (UNITS[tokens[j]] !== undefined && tokens[j + 1] === 'hundred') { n = UNITS[tokens[j]] * 100; j += 2; }
    else if (tokens[j] === 'hundred') { n = 100; j++; }
    const k = n && tokens[j] === 'and' ? j + 1 : j;
    if (TENS[tokens[k]] !== undefined) {
      n += TENS[tokens[k]];
      j = k + 1;
      const u = AND.has(tokens[j]) ? j + 1 : j;
      if (UNITS[tokens[u]] !== undefined) { n += UNITS[tokens[u]]; j = u + 1; }
    } else if (TEENS[tokens[k]] !== undefined) { n += TEENS[tokens[k]]; j = k + 1; }
    else if (UNITS[tokens[k]] !== undefined) { n += UNITS[tokens[k]]; j = k + 1; }
    return j > i ? { n, next: j } : null;
  };

  let i = 0;
  while (i < tokens.length) {
    const w = tokens[i];
    let values: number[];
    let next = i + 1;
    if (FRACTION[w] !== undefined) values = [FRACTION[w]];
    else if (/^\d+\/\d+$/.test(w)) values = w.split('/').map(Number); // una fecha u otra cosa: cada número por su lado
    else if (/^\d/.test(w)) values = digits(w);
    else if (HALF.has(w)) {
      values = [0.5];
      if (tokens[next] === 'a') next++; // «half a dozen»
    } else if (DOZEN.has(w) || (MEASURE.test(w) && AND.has(tokens[next]) && HALF.has(tokens[next + 1]) && !MEASURE.test(tokens[next + 2] ?? ''))) {
      values = [1]; next = i; // «docena y media», «a dozen roses», «metro y medio»
    } else if (THOUSAND.has(w) && w !== 'k') { values = [1]; next = i; }
    else {
      const r = words(i);
      if (!r) { i++; continue; }
      values = [r.n];
      next = r.next;
    }
    if (THOUSAND.has(tokens[next])) {
      next++;
      const rest = words(next) ?? (/^\d{3}$/.test(tokens[next] ?? '') ? { n: Number(tokens[next]), next: next + 1 } : null);
      values = values.map((v) => v * 1000 + (rest?.n ?? 0));
      next = rest?.next ?? next;
    }
    if (FRACTION[tokens[next]] !== undefined) values = values.map((v) => v + FRACTION[tokens[next]]), next++;
    // «dos y media», «2 horas y media», «two and a half hours».
    const halfAt = (at: number): number => {
      if (!AND.has(tokens[at])) return -1;
      const half = tokens[at + 1] === 'a' ? at + 2 : at + 1;
      return HALF.has(tokens[half]) ? half : -1;
    };
    const dozen = DOZEN.has(tokens[next]);
    if (dozen || PAIR.has(tokens[next])) {
      const size = dozen ? 12 : 2;
      next++;
      const half = dozen ? halfAt(next) : -1;
      const extra = half > 0 && !MEASURE.test(tokens[half + 1] ?? '') ? 0.5 : 0;
      if (extra) next = half + 1;
      values = [...values.map((v) => (v + extra) * size), ...values.map((v) => v + extra)];
    } else if (halfAt(next) > 0 && !DOZEN.has(tokens[halfAt(next) + 1])) {
      values = values.map((v) => v + 0.5);
      next = halfAt(next) + 1;
    } else if (MEASURE.test(tokens[next] ?? '') && halfAt(next + 1) > 0) {
      const half = halfAt(next + 1);
      if (!DOZEN.has(tokens[half + 1]) && !MEASURE.test(tokens[half + 1] ?? '')) {
        values = values.map((v) => v + 0.5);
        tokens.splice(half + 1, 0, tokens[next]); // la medida sigue nombrando lo que se cuenta
        next = half + 1;
      }
    }
    const before = tokens.slice(Math.max(0, i - 3), i).join(' ');
    const following = tokens.slice(next, next + 3);
    const stop = following.findIndex((x) => /^\d/.test(x) || AND.has(x));
    const near = stop < 0 ? following : following.slice(0, stop);
    out.push({
      values, after: near.filter((x) => x.length > 3), dropped: DROPPED_BEFORE.test(before),
      added: ADDED_BEFORE.test(before) || near.some((x) => ADDED_AFTER.test(x)), stated: STATED_BEFORE.test(before),
    });
    i = next;
  }
  return out;
}

/** Cantidades que se pueden leer en un texto. */
export const quantitiesIn = (text: string): number[] => readQuantities(text).flatMap((q) => q.values);

const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;

/**
 * ¿El cliente dijo esa cantidad? La cita debe estar en sus mensajes y contener el número, y ese número debe leerse igual en
 * el mensaje completo: «40» no sale de «140 metros» ni «2» de «2 horas y media».
 */
export function customerSaidQuantity(qty: number, quote: string, sources: string[]): boolean {
  const q = normalize(quote);
  if (!q || !quantitiesIn(quote).some((n) => same(n, qty))) return false;
  return sources.some((s) => normalize(s).includes(q) && quantitiesIn(s).some((n) => same(n, qty)));
}

/** Raíz para comparar «persona» con «personas» o «panel» con «paneles». */
export const wordRoot = (w: string) => w.replace(/(?:es|s)$/, '').replace(/[oae]$/, '');
const roots = (text: string) => new Set((normalize(text).match(/\p{L}{4,}/gu) ?? []).map(wordRoot));
/** Palabras con las que se cambia un pedido. Sin ellas, otro número («¿el precio es por 1 persona?») no cambia nada. */
const CHANGE_RE = /(?<!\p{L})(?:mejor|ahora|cambi\p{L}*|en vez|en lugar|ya no|sino|siempre s[ei]|que sean|si fueran|si son|actually|instead|change|make it)(?!\p{L})/u;

/**
 * La cantidad con la que el cliente parece haber cambiado `qty` para lo mismo: dijo «80 personas» y luego «mejor 100
 * personas». `about` son las palabras que nombran lo que se cuenta. `null` si `qty` sigue siendo lo último que pidió. Es una
 * pista para que la IA lo revise, no una prueba.
 */
export function newerQuantity(qty: number, about: string, sources: string[]): number | null {
  const wanted = roots(about);
  if (!wanted.size) return null;
  for (const s of [...sources].reverse()) {
    const found = readQuantities(s);
    if (CHANGE_RE.test(normalize(s))) {
      const other = found.find((f) => !f.dropped && !f.added && !f.values.some((v) => same(v, qty))
        && (f.after.some((w) => wanted.has(wordRoot(w))) || (f.stated && !f.after.length)));
      if (other && !found.some((f) => !f.dropped && f.values.some((v) => same(v, qty)))) return other.values[0];
    }
    if (found.some((f) => !f.dropped && f.values.some((v) => same(v, qty)))) return null;
  }
  return null;
}

/** Cuántos dijo el cliente, si contó más de uno («80 personas» con la unidad «persona»): cotizar 1 sería un error. */
export function countedByUnit(unit: string, sources: string[]): number | null {
  const wanted = roots(unit);
  if (!wanted.size) return null;
  for (const s of [...sources].reverse()) {
    const hit = readQuantities(s).find((f) => !f.dropped && !f.values.some((v) => same(v, 1)) && f.after.some((w) => wanted.has(wordRoot(w))));
    if (hit) return hit.values[0];
  }
  return null;
}
