import { normalize } from '../engine/text.js';

/**
 * Ofertas que un anuncio o una publicación promete sin escribir una cifra: «a meses sin intereses», «sin enganche», «a
 * mitad de precio», «el más barato», «$4,999 al mes». Las cifras ya se comparan con la información del negocio
 * (FactCorpus, brand-check); esto cubre lo que no lleva cifra o le cambia el sentido a un precio real. Cada familia dice
 * cómo se promete y qué debe decir la información del negocio para poder prometerlo.
 *
 * El motor creativo tiene las mismas familias en `motor-creativo/vidios/offers.py`. Las dos se prueban con los mismos
 * textos (`motor-creativo/tests/ofertas.json`): lo que cambies aquí, cámbialo allá.
 */

const DISCOUNT = String.raw`descuentos?|rebajas?|rebajad[oa]s?|cupon(?:es)?|liquidacion(?:es)?(?! del? (?:saldo|adeudo|deuda|pago|cuenta|nomina))|(?:en|de|gran|por) remate|remates? de|ofertas?(?! (?:educativa|academica|gastronomica|cultural|laboral|turistica|de (?:trabajo|empleo|servicios)))|promocion(?:es)?|promos?|discounts?|coupons?|clearance|on sale|special offers?|llevat?e? \d y pag[a-z]+ \d`;
const SALE_DAYS = String.raw`(?:el|del|al|en|este|por|oferta|promo) buen fin(?! de)|black friday|cyber monday|hot sale`;
/** Lo que respalda decir que algo cuesta menos: que el negocio tenga un descuento o una promoción. */
const REAL_DISCOUNT = String.raw`${DISCOUNT}|${SALE_DAYS}|mitad del? precio|half (?:off|price)|\d+ ?(?:%|por ciento) (?:off|menos)|\b[2-9] ?x ?[1-8]\b`;
/** «Promoción» y «oferta» también sirven para algo gratis; un descuento, no: «wifi gratis» no lo respalda. */
const ANY_OFFER = String.raw`${REAL_DISCOUNT}|gratis|de regalo|sin costo|\bfree\b`;
const MONEY = String.raw`(?:\$ ?\d[\d.,]*(?: ?(?:mil|k))?(?: ?(?:mxn|usd|pesos|dolares))?|\d[\d.,]*(?: mil)? ?(?:mxn|usd|pesos|dolares|dollars))`;
const PER_TIME = String.raw`(?:al|por|cada|a la|per|a|/) ?(?:mes|semana|quincena|month|week)|mensual(?:es)?|quincenal(?:es)?|semanal(?:es)?|monthly|weekly`;
const NUM_WORD = String.raw`(?:un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci[a-z]+|veinte|veinti[a-z]+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos|ochocientos|novecientos|mil|millon|millones|y)`;

interface Family { says: string; backed: string }
const FAMILIES: Family[] = [
  { says: String.raw`(?:meses |pagos )?sin intereses|\bmsi\b|cero intereses|interest.free|no interest|0 ?% (?:de )?interes(?:es)?`, backed: String.raw`sin intereses|\bmsi\b|cero intereses|interest.free|no interest|0 ?% (?:de )?interes` },
  {
    says: String.raw`mensualidad(?:es)?|(?:a|en) plazos|pagos (?:chicos|chiquitos|fijos|semanales|quincenales|mensuales)|\d+ (?:pagos|meses|quincenas|semanas) de ${MONEY}|${MONEY},? ?(?:${PER_TIME})|abonos? de ${MONEY}|(?:difier[a-z]+|diferid[oa]s?|diferir[a-z]*) (?:[a-z]+ ){0,3}(?:a|en) \d+ (?:meses|pagos)|(?:monthly|weekly) payments?|installments?`,
    backed: String.raw`mensual|quincenal|semanal|al mes|por mes|a plazos|en plazos|meses sin|\bmsi\b|pagos (?:chicos|fijos)|\d+ (?:pagos|meses|quincenas|semanas) de|abonos?|difier|diferi|financia|/ ?mes|(?:per|a|/) ?month|monthly|weekly|installment`,
  },
  { says: String.raw`(?:sin|cero|0)(?: [a-z]+){0,4} (?:enganche|anticipo|pago inicial)|(?:enganche|anticipo) (?:de )?(?:\$ ?0|0|cero)(?![\d.,]*\d)|(?:no|zero) (?:money down|down ?payment)`, backed: String.raw`(?:sin|cero|0)(?: [a-z]+){0,4} (?:enganche|anticipo|pago inicial)|(?:enganche|anticipo) (?:de )?(?:\$ ?0|0|cero)(?![\d.,]*\d)|(?:no|zero) (?:money down|down ?payment)` },
  { says: String.raw`enganches?|anticipos?|down ?payments?`, backed: String.raw`enganches?|anticipos?|down ?payments?` },
  {
    says: String.raw`financiamientos?|financiacion|(?:te|lo|la|los|las) financiamos|(?:a|tu) credito|credito (?:inmediato|facil|rapido|aprobado|preaprobado|disponible|directo)|financing`,
    backed: String.raw`financia|(?<!tarjeta de )(?<!tarjetas de )credito(?! (?:o|y|e) debito)|financing`,
  },
  { says: String.raw`mitad del? precio|half (?:off|price)`, backed: String.raw`mitad del? precio|half (?:off|price)|50 ?(?:%|por ciento)|\b2 ?x ?1\b` },
  { says: String.raw`descuentos?|rebajas?|rebajad[oa]s?|cupon(?:es)?|liquidacion(?:es)?(?! del? (?:saldo|adeudo|deuda|pago|cuenta|nomina))|(?:en|de|gran|por) remate|remates? de|${SALE_DAYS}|discounts?|coupons?|clearance|on sale`, backed: String.raw`${REAL_DISCOUNT}` },
  { says: String.raw`${DISCOUNT}`, backed: String.raw`${ANY_OFFER}` },
  {
    says: String.raw`precios? (?:especial(?:es)?|de (?:remate|locura|introduccion|lanzamiento|preventa|liquidacion|regalo|promocion)|increibles?|rebajados?|bajos?|(?:mas|muy) bajos?)|(?:mejor(?:es)?|menor) precios?|(?:el|la|los|las|lo) mas (?:barat|economic)[oa]s?|cheapest|(?:lowest|best|special|low) prices?`,
    backed: String.raw`precios? (?:especial|de (?:remate|introduccion|lanzamiento|preventa|liquidacion|promocion)|(?:mas |muy )?bajos?)|(?:mejor(?:es)?|menor) precio|mas (?:barat|economic)|preventa|cheapest|(?:lowest|best|special|low) price|${REAL_DISCOUNT}`,
  },
  {
    says: String.raw`ahorr(?:a|as|e|en|ar|o|os) (?:mucho )?(?:dinero|hasta(?! \d+ ?(?:horas|minutos|dias|semanas|litros|kwh))|en (?:tu|cada|su|esta) (?:proxima )?(?:compra|pedido|mensualidad)|${MONEY}|\d+ ?(?:%|por ciento))|pag(?:a|as|ue|ar) menos|cuesta menos(?! (?:trabajo|tiempo|esfuerzo))|sav(?:e|ing) (?:big|money|up to|\$|\d)|pay less`,
    backed: String.raw`ahorr|pag\w+ menos|cuesta menos|\bsav(?:e|ing)|pay less|${REAL_DISCOUNT}`,
  },
  {
    says: String.raw`(?:por )?tiempo limitado|(?:solo|unicamente) (?:por )?hoy|ultimos dias|hasta agotar existencias|limited time|today only|last days`,
    backed: String.raw`tiempo limitado|solo (?:por )?hoy|ultimos dias|agotar existencias|vigencia|valid[oa] (?:hasta|del|al|solo)|limited time|today only|valid until|${ANY_OFFER}`,
  },
];
const WORD_PRICE = String.raw`(?!desde mil novecientos)(?:solo|solamente|apenas|desde|cuesta|vale) (?:${NUM_WORD} )*(?:mil|cien|[a-z]*cientos|quinientos|millon(?:es)?)(?: ${NUM_WORD})*(?! (?:personas|clientes|familias|metros|gracias|formas|maneras|razones|veces|usos|palabras))`;
const WORD_MONEY = String.raw`${NUM_WORD}(?: ${NUM_WORD}){0,8} (?:de )?(?:pesos|dolares|dollars)`;

const edges = (body: string, flags: string) => new RegExp(String.raw`(?<![a-z0-9])(?:${body})(?![a-z0-9])`, flags);
const RULES = [
  ...FAMILIES.map((f) => ({ says: edges(f.says, 'g'), backed: new RegExp(f.backed, 'g') as RegExp | null })),
  // Un precio con palabras («mil quinientos pesos», «por solo cuatro mil»): vale si la información lo dice igual.
  { says: edges(WORD_PRICE, 'g'), backed: null },
  { says: edges(WORD_MONEY, 'g'), backed: null },
];

/** «No manejamos descuentos», «sin promociones», «nunca prometas mensualidades»: ni prometen ni respaldan. */
const NEGATED = /(?<![a-z])(?:(?:no|nunca|tampoco|jamas) (?:[a-z]+ )?(?:tenemos|tengo|tiene|hay|habra|manejamos|maneja|ofrecemos|ofrece|damos|da|aceptamos|acepta|hacemos|aplicamos|aplican?|incluye|contamos con|existen?|es|son|pedimos|pide|vendemos|menciones|mencionar|prometas|prometer|inventes|inventar|ofrezcas|digas|uses|have|offer|accept|do|mention|promise) (?:[a-z]+ ){0,2}|(?:ni|sin|no|without) (?:(?:el|la|los|las|un|una|ningun|ninguna|any) )?)$/;

/** Las oraciones de un texto, sin acentos. Una pregunta que se contesta con «no» no dice que lo haya. */
function sentencesOf(text: string): string[] {
  const parts = text.split(/(?<=[.!?…])\s+|\n+/).map((s) => normalize(s)).filter(Boolean);
  return parts.filter((s, i) => !(s.endsWith('?') && /^[¡"«]?no\b/.test(parts[i + 1] ?? '')));
}

function* affirmed(sentences: string[], re: RegExp): Generator<string> {
  for (const s of sentences) {
    for (const m of s.matchAll(re)) if (!NEGATED.test(s.slice(Math.max(0, m.index - 80), m.index))) yield m[0].trim();
  }
}

/** Lo que el texto promete y la información del negocio (`sources`) no respalda, con las palabras que lo dicen. */
export function unbackedOffers(text: string, sources: string[]): string[] {
  const said = sentencesOf(text ?? '');
  const known = sources.flatMap(sentencesOf);
  const out: string[] = [];
  for (const rule of RULES) {
    const found = [...affirmed(said, rule.says)];
    if (!found.length || (rule.backed && !affirmed(known, rule.backed).next().done)) continue;
    out.push(...found.filter((f) => rule.backed || !known.some((k) => k.includes(f))));
  }
  return [...new Set(out)].map((f) => `«${[...f].slice(0, 60).join('')}»`);
}
