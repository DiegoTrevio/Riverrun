/**
 * Renglones de una lista (precios, vacantes, planes): lo que un renglón dice es solo de ese renglón. Una cifra correcta en
 * el producto equivocado pasa cualquier revisión de cifras, y al cliente le cuesta lo mismo que una inventada.
 */
import { isGenericWord, sourceKey } from './claims.js';
import { canonicalNumber, moneyIn, normalize } from './text.js';

interface ListRow { text: string; keys: string[]; numbers: Set<string> }

export interface Lists {
  rows: ListRow[];
  /** Oraciones del negocio que no son renglones de una lista. */
  prose: string[];
  /** De qué renglones habla un texto. */
  named: (text: string) => ListRow[];
}

const NAME_COLUMN = /^(?:puesto|vacante|cargo|producto|servicio|nombre|descripcion|concepto|modelo|articulo|plan|paquete|curso|position|job|product|service|name|item)\b/;
const cellsOf = (line: string): string[] | null => {
  const cells = line.includes(' · ') ? line.split(' · ') : line.split('|');
  return cells.length >= 3 ? cells.map((c) => c.trim()).filter(Boolean) : null;
};
const wordsOf = (text: string) => normalize(text).split(/[^a-z0-9ñ]+/).filter(Boolean);
/** Palabras con las que se reconoce un nombre; «de», «la» no cuentan. */
const keysOf = (text: string) => [...new Set(wordsOf(text).filter((w) => /\d/.test(w) || w.length > 2).map(sourceKey))];
const numbersIn = (text: string) => new Set([...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => canonicalNumber(m[0])));

/** El nombre del renglón: su columna «Puesto» o «Producto», o la primera celda con una palabra. */
function rowName(cells: string[], header: string[] | null): string {
  const pairs = cells.map((c, i) => {
    const m = /^([^:]{2,40}):\s*(.+)$/.exec(c);
    return m ? { label: normalize(m[1]), value: m[2] } : { label: normalize(header?.[i] ?? ''), value: c };
  });
  const isName = (v: string) => /\p{L}{4}/u.test(v);
  return (pairs.find((p) => NAME_COLUMN.test(p.label) && isName(p.value)) ?? pairs.find((p) => isName(p.value)))?.value ?? '';
}

export function listsIn(sources: string[]): Lists {
  const rows: ListRow[] = [];
  const prose: string[] = [];
  for (const source of sources) {
    let header: string[] | null = null;
    for (const line of source.split('\n')) {
      const cells = cellsOf(line);
      if (!cells) { header = null; prose.push(...line.split(/(?<=[.!?])\s+/).map((x) => normalize(x)).filter(Boolean)); continue; }
      // El primer renglón de una tabla con «|» son los nombres de las columnas.
      if (!header && !line.includes(' · ') && !/\d/.test(line)) { header = cells; continue; }
      header ??= [];
      const keys = keysOf(rowName(cells, header));
      if (keys.length) rows.push({ text: normalize(line), keys, numbers: numbersIn(line) });
    }
  }
  // «Guardia» basta para «Guardia de seguridad» si ningún otro renglón empieza así; «auxiliar» no, si hay dos.
  const starts = new Map<string, Set<string>>();
  for (const r of rows) for (const k of r.keys) starts.set(k, (starts.get(k) ?? new Set()).add(r.keys.join(' ')));
  const named = (text: string): ListRow[] => {
    const present = new Set(keysOf(text));
    const full = rows.filter((r) => r.keys.every((k) => present.has(k)));
    // «Corte de dama con tinte» gana sobre «Corte de dama».
    const best = full.filter((r) => !full.some((o) => o.keys.length > r.keys.length && r.keys.every((k) => o.keys.includes(k))));
    const short = rows.filter((r) => !full.includes(r) && present.has(r.keys[0]) && starts.get(r.keys[0])!.size === 1 && !isGenericWord(r.keys[0]));
    return [...best, ...short];
  };
  return { rows, prose, named };
}

/** Una cuenta (total, descuento, anticipo) puede coincidir con el precio de otro renglón sin ser ese precio. */
const COMPUTED = /[=×]|\d\s?x\s|\b(?:total|serian?|suman?|quedan?|iva|descuento|anticipo|enganche|mitad|ahorr\w+|diferencia|tax|discount|deposit|half)\b/;
/** «- Sueldo: $2,400»: sigue hablando de lo que nombró el renglón de arriba. */
const DETAIL = /^\s*(?:[-•*·–]|[^\p{L}\p{N}]*[\p{L} ]{2,25}:)/u;

/** «El ayudante gana $3,200» cuando esos $3,200 son del operador. */
export function swappedAmounts(reply: string, lists: Lists): string[] {
  if (lists.rows.length < 2) return [];
  const bad: string[] = [];
  let above: ListRow[] = [];
  for (const line of reply.split('\n').filter((l) => l.trim())) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const own = lists.named(sentence);
      const about = own.length ? own : DETAIL.test(line) ? above : [];
      if (own.length || !DETAIL.test(line)) above = own;
      if (!about.length || COMPUTED.test(normalize(sentence))) continue;
      const present = new Set(keysOf(sentence));
      for (const { value } of moneyIn(sentence)) {
        const amount = canonicalNumber(value);
        const from = lists.rows.filter((r) => r.numbers.has(amount));
        if (!from.length || from.some((r) => about.includes(r) || r.keys.some((k) => present.has(k) && !about.some((a) => a.keys.includes(k))))) continue;
        if (lists.prose.some((p) => numbersIn(p).has(amount))) continue;
        bad.push(sentence.trim());
      }
    }
  }
  return bad;
}

const ONLY = /\b(?:solo|solamente|unicamente|exclusiv\w+|only)\b/;
const EXCEPT = /\b(?:excepto|salvo|menos|except)\b/;

/**
 * «El guardia tiene comedor» cuando el comedor es de otra vacante, o la información dice que esa no lo tiene. `denied` dice
 * si una oración niega esa palabra. Solo mira cosas que el negocio sí menciona: lo que nunca menciona se revisa aparte.
 */
export function notForThatRow(clause: string, things: string[][], lists: Lists, denied: (sentence: string, key: string) => boolean): boolean {
  const about = lists.named(clause);
  if (about.length !== 1) return false;
  const [row] = about;
  const others = (text: string) => { const n = lists.named(text); return n.length > 0 && !n.includes(row); };
  const backs = (sentence: string, k: string) => {
    if (denied(sentence, k)) return false;
    const [before, after] = sentence.split(EXCEPT);
    if (after && lists.named(after).includes(row)) return false;
    return ONLY.test(sentence) ? !others(sentence) : !others(before);
  };
  return things.some((ws) => {
    const keys = ws.filter((w) => !isGenericWord(w)).map(sourceKey).filter((k) => !row.keys.includes(k));
    const seen = keys.map((k) => {
      const has = (text: string) => wordsOf(text).some((w) => sourceKey(w) === k);
      const rows = lists.rows.filter((r) => has(r.text));
      return { mentioned: rows.length > 0 || lists.prose.some(has), backed: rows.some((r) => r === row && !denied(r.text, k)) || lists.prose.some((p) => has(p) && backs(p, k)) };
    }).filter((x) => x.mentioned);
    // «Transporte de personal»: decide la primera, que nombra la cosa.
    return seen.length > 0 && !seen[0].backed;
  });
}
