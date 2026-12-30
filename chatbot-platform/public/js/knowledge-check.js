/* Revisión de lo que aprende el agente (sin pantalla ni red: también lo usan las pruebas). */

const MONEY = /(?:\$|\b(?:mxn|usd)\b)\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?(?:mxn|usd|pesos|d[oó]lares)\b/gi;
const NUMBER = /^(?:\$|mxn|usd)?\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:mxn|usd|pesos))?$/i;
/** Solos no dicen de qué es el precio. */
const VAGUE = new Set(['precio', 'precios', 'costo', 'total', 'desde', 'chico', 'mediano', 'grande', 'chica', 'mediana', 'individual', 'sencillo', 'doble', 'envio', 'promocion', 'oferta', 'subtotal', 'anticipo']);
const PRIVATE = /^(?:costos?|margen(?:es)?|utilidad(?:es)?|ganancias?|proveedor(?:es)?|precio de compra|comisi[oó]n|honorarios?|candidat[oa]s?|curp|nss|rfc|reclutador(?:es|as?)?|(?:notas?|comentarios?|observaciones) intern[oa]s?|cost|margin|profit|supplier)\b/i;
const GENERIC_PRICE = /preci|price|tarifa/i;

const normal = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const amount = (s) => Number(s.replace(/[^\d.]/g, ''));

/** Los renglones de una tabla se guardan como «columna: valor · columna: valor». */
const cellsOf = (line) => {
  const cells = line.split(' · ').map((c) => { const at = c.indexOf(': '); return at < 1 ? null : { head: c.slice(0, at).trim(), value: c.slice(at + 2).trim() }; });
  return cells.length > 1 && cells.every(Boolean) ? cells : null;
};

/** Qué cuesta cada cosa según un texto. Si el mismo nombre trae dos precios en la misma fuente, no se puede comparar. */
export function pricesIn(text) {
  const prices = new Map();
  const add = (label, extra, shown) => {
    const name = normal(label);
    if (name.replace(/[^\p{L}]/gu, '').length < 3 || VAGUE.has(name)) return;
    const key = `${name}|${normal(extra)}`;
    const known = prices.get(key);
    if (!known) prices.set(key, { label: extra ? `${label} (${extra})` : label, shown, value: amount(shown) });
    else if (known.value !== amount(shown)) prices.set(key, { ...known, value: NaN });
  };
  for (const line of String(text || '').split('\n')) {
    const cells = cellsOf(line);
    if (cells) {
      const name = cells.filter((c) => !NUMBER.test(c.value) && /\p{L}/u.test(c.value)).map((c) => c.value).join(' ');
const costs = cells.filter((c) => NUMBER.test(c.value) && !PRIVATE.test(c.head) && (/\$|mxn|usd|pesos/i.test(c.value) || GENERIC_PRICE.test(c.head)));
      // Con una sola columna «Precio», es el precio de esa cosa: se compara también con lo escrito en texto.
      costs.forEach((c) => add(name, costs.length === 1 && GENERIC_PRICE.test(c.head) ? '' : c.head, c.value));
      continue;
    }
    const found = line.match(MONEY);
    if (found?.length === 1) add(line.slice(0, line.indexOf(found[0])).replace(/^[\s\-•*]+|[\s:—–\-=.]+$/g, ''), '', found[0].trim());
  }
  return new Map([...prices].filter(([, p]) => !Number.isNaN(p.value)));
}

/**
 * La misma cosa con precios distintos entre fuentes: el agente no sabría cuál decir.
 * `sources`: [{ name, text }]. Devuelve [{ label, values: [{ source, price }] }].
 */
export function priceConflicts(sources) {
  const seen = new Map();
  for (const source of sources) {
    for (const [key, price] of pricesIn(source.text)) {
      const list = seen.get(key) || [];
      if (!list.some((x) => x.value === price.value)) seen.set(key, [...list, { ...price, source: source.name }]);
    }
  }
  return [...seen.values()].filter((list) => list.length > 1).map((list) => ({ label: list[0].label, values: list.map((x) => ({ source: x.source, price: x.shown })) }));
}

/** Columnas que suelen ser solo del negocio (costo, margen, proveedor) o de una persona (candidato, CURP) y que el agente podría decirle a un cliente. */
export function privateColumns(text) {
  const heads = new Set();
  for (const line of String(text || '').split('\n')) for (const cell of cellsOf(line) || []) if (PRIVATE.test(cell.head)) heads.add(cell.head);
  return [...heads];
}

/** Quita esas columnas de un texto. */
export const withoutColumns = (text, heads) => text.split('\n').map((line) => {
  const cells = cellsOf(line);
  return cells ? cells.filter((c) => !heads.includes(c.head)).map((c) => `${c.head}: ${c.value}`).join(' · ') : line;
}).join('\n');

const has = (items, category, pattern) => items.some((i) => i.active !== false && ((category && i.category === category && i.content?.trim()) || (pattern && pattern.test(`${i.title}\n${i.content}`))));

/** Lo que casi todo cliente pregunta y el agente todavía no sabe. `hoursKnown`: la cuenta ya tiene su horario. */
export function missingTopics(items, { hoursKnown = false } = {}) {
  return [
    !has(items, 'precios', /\$\s?\d|\d\s?(?:mxn|usd|pesos)/i) && { question: '¿Qué productos o servicios tienen y cuánto cuestan?', hint: 'Ej.: Limpieza dental $600; blanqueamiento $3,500' },
    !hoursKnown && !has(items, 'horarios', /\bhorarios?\b|\babrimos\b|\bopening hours\b/i) && { question: '¿Cuál es su horario?', hint: 'Ej.: Lunes a viernes de 9 a 7; sábados de 9 a 2' },
    !has(items, 'ubicaciones', /\b(?:direcci[oó]n|ubicad[oa]s?|ubicaci[oó]n|address|located)\b/i) && { question: '¿Dónde están ubicados?', hint: 'Ej.: Av. Juárez 123, Centro, Monterrey' },
    !has(items, '', /\b(?:efectivo|tarjetas?|transferencias?|formas? de pago|m[eé]todos? de pago|cash|credit cards?|payment)\b/i) && { question: '¿Qué formas de pago aceptan?', hint: 'Ej.: Efectivo, tarjeta y transferencia' },
  ].filter(Boolean);
}

/** Lo aprendido, junto por fuente. Lo escrito a mano no tiene fuente. */
export function groupSources(items) {
  const groups = new Map();
  for (const item of items) {
    const name = item.source_name || item.source_url;
    if (!name) continue;
    const g = groups.get(name) || { name, source_name: item.source_name || null, url: item.source_url || null, topics: 0, updated_at: item.updated_at };
    groups.set(name, { ...g, topics: g.topics + 1, updated_at: item.updated_at > g.updated_at ? item.updated_at : g.updated_at });
  }
  return [...groups.values()];
}

const LINK = /^(?:https?:\/\/\S+|(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?:\/\S*)?)$/iu;
/** Lo que se pegó: enlaces (uno por renglón) o una nota. */
export function parsePasted(raw) {
  const text = raw.trim();
  if (!text) return [];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.every((l) => LINK.test(l)) ? [...new Set(lines)].map((url) => ({ kind: 'url', url, name: url })) : [{ kind: 'text', text, name: 'Lo que escribiste' }];
}

/** Nombres que pone el teléfono («image.jpg») o que salen del inicio de una nota: iguales no quiere decir lo mismo. */
const GENERIC_NAME = /^(?:(?:image|imagen|photo|foto|captura|screenshot|scan|escaneo|documento?|archivo)[\s_-]*\d*\.\w{2,5}|nota · .*)$/iu;
const NAME_MAX = 120;

/**
 * Suma lo recién leído a lo que se está revisando. El mismo archivo leído otra vez se reemplaza; dos distintos con el mismo
 * nombre (dentro de la misma tanda, o con un nombre genérico) se conservan los dos: «image.jpg», «image.jpg (2)».
 * `saved`: nombres de lo ya guardado.
 */
export function mergeDocs(pending, fresh, saved = []) {
  const batch = new Set();
  return fresh.reduce((docs, doc) => {
    const generic = GENERIC_NAME.test(doc.name);
    const taken = (name) => batch.has(name) || (generic && (docs.some((d) => d.name === name) || saved.includes(name)));
    let name = doc.name;
    for (let n = 2; taken(name); n++) name = `${doc.name.slice(0, NAME_MAX - 5)} (${n})`;
    batch.add(name);
    return [...docs.filter((d) => d.name !== name), { ...doc, name }];
  }, pending);
}

/** Lo que ya sabe, junto por fuente, para comparar precios entre fuentes (no entre las partes de un mismo archivo). */
export function knownTexts(items) {
  const groups = new Map();
  for (const i of items.filter((x) => x.active !== false)) {
    const name = i.source_name || i.source_url || i.title;
    groups.set(name, [...(groups.get(name) || []), `${i.title}\n${i.content}`]);
  }
  return [...groups].map(([name, texts]) => ({ name, text: texts.join('\n') }));
}
