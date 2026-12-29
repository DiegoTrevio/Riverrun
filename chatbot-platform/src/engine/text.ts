/** Utilidades de texto: normalización, extracción de datos verificables, formato WhatsApp. */
import { fixArithmetic } from './arithmetic.js';
import { derivedAmounts } from './derived-amounts.js';

export function normalize(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  ...'a al algo alguna alguno algunos ante antes asi aun bien cada como con contra cual cuales cuando de del desde donde dos el ella ellas ellos en entre era es esa ese eso esta estan este esto estos fue ha hay la las le les lo los mas me mi mis mucho muy nada ni no nos o otra otro para pero poco por porque que quien se sea si sin sobre solo su sus tal tambien te tengo ti tiene tu tus un una uno unos y ya yo hola buenas buenos dias tardes noches gracias favor quiero quisiera saber puedo puede podria info informacion'.split(' '),
  // En inglés (negocios de Estados Unidos): sin ellas, "for" o "the" bastaban para que dos frases "hablaran de lo mismo".
  ...'the and for with you your yours our ours are was were has have had this that these those from they them their there here what when where which who will would can could should about into over just than then also its not but all any some more most very been being does did how why get got hello thanks thank please want like know tell'.split(' '),
]);

export function keywords(s: string): string[] {
  return normalize(s)
    .replace(/[^a-z0-9ñ ]/g, ' ')
    .split(' ')
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .map(stem);
}

/** Stemming muy simple para español (plural/género). */
function stem(w: string) {
  if (w.length > 5 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 4 && (w.endsWith('s') || w.endsWith('a') || w.endsWith('o'))) return w.slice(0, -1);
  return w;
}

const NUMBER_WORDS: Record<string, number> = {
  un: 1, uno: 1, una: 1, dos: 2, par: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, cien: 100,
  // En inglés (negocios de Estados Unidos): "there are two of us", "a dozen".
  one: 1, two: 2, couple: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, hundred: 100,
};

/** Números que dice un texto: cifras (sin separadores de miles), palabras ("dos", "docena") y "mil". */
export function spokenNumbers(text: string): number[] {
  const ws = normalize(text).replace(/(\d)[.,](?=\d{3}(?!\d))/g, '$1').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out: number[] = [];
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (w === 'docena' || w === 'dozen') {
      // "media docena" = 6, "dos docenas" = 24, "docena" = 12 (también "half a dozen", "two dozen").
      const prev = NUMBER_WORDS[ws[i - 1]];
      if (prev !== undefined && out.length) out.pop();
      out.push(ws[i - 1] === 'media' || (ws[i - 1] === 'a' && ws[i - 2] === 'half') ? 6 : (prev ?? 1) * 12);
      continue;
    }
    let n = /^\d+$/.test(w) ? Number(w) : NUMBER_WORDS[w];
    if (n === undefined) continue;
    if (ws[i + 1] === 'mil' || ws[i + 1] === 'thousand') n *= 1000;
    out.push(n);
  }
  return out;
}

const EMOJI_RE = /(\p{Extended_Pictographic}|\p{Emoji_Presentation}|[\u{1F1E6}-\u{1F1FF}]|‍|️)/gu;

export function stripEmojis(s: string) {
  return s.replace(EMOJI_RE, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?])/g, '$1').trim();
}

const graphemes = new Intl.Segmenter('es', { granularity: 'grapheme' });

export function countEmojis(s: string) {
  let n = 0;
  for (const { segment } of graphemes.segment(s)) if (/\p{Extended_Pictographic}/u.test(segment)) n++;
  return n;
}


/** Deja solo los primeros `max` emojis del conjunto de mensajes (cuenta 👍🏽 o 👨‍👩‍👧 como uno). */
export function limitEmojis(messages: string[], max: number): string[] {
  let seen = 0;
  return messages
    .map((m) => {
      let out = '';
      for (const { segment } of graphemes.segment(m)) {
        if (/\p{Extended_Pictographic}/u.test(segment) && ++seen > max) continue;
        out += segment;
      }
      return out.replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?])/g, '$1').trim();
    })
    .filter(Boolean);
}

/** Convierte Markdown típico de LLM al formato de WhatsApp. */
export function toWhatsappFormat(s: string): string {
  return s
    .replace(/\r/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1: $2')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Texto plano para plataformas sin formato (Telegram sin parse_mode, Messenger, Instagram, chat web). */
export function toPlainText(s: string): string {
  return s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2').replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1$2').replace(/(^|\s)~([^~\n]+)~(?=\s|$)/g, '$1$2');
}

/* ---------------- Extracción de "hechos verificables" ---------------- */

// Cualquier terminación de 2 a 24 letras (mpago.la, linktr.ee, forms.gle): con una lista fija, un enlace con otra
// terminación no se reconocía como enlace y pasaba sin revisarse.
// Todas las repeticiones van acotadas (etiquetas de 63, correos de 64@253, rutas de 2 000): sin tope, un texto como
// «a.a.a.…» o «a-a-a-…» hacía retroceder a cada posición hasta el final (17 s con 65 000 caracteres).
const URL_RE = /\b((?:https?:\/\/|www\.)[^\s<>"')]{1,2000}|[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63}){0,8}\.[a-z]{2,24}\b(?:\/[^\s<>"')]{0,2000})?)/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/gi;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/g;
const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
/** "15 mil", "15k", "2 millones": la cifra completa (15000), para que no se verifique solo el 15. */
const SCALED_RE = /(\d+(?:[.,]\d+)?)\s?(mil|k|mill[oó]n|millones|thousand|million|millions)(?![\p{L}\d])/giu;
const scaled = (n: string, unit: string) => {
  const v = Number(canonicalNumber(n)) * (/^(?:mil|k|thousand)$/i.test(unit) ? 1000 : 1_000_000);
  return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : n;
};

export interface Facts {
  urls: string[];
  emails: string[];
  phones: string[];
  numbers: string[];
}

function cleanUrl(u: string) {
  return u.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[.,;:!?]+$/, '').replace(/\/$/, '');
}

/** Número canónico: "1,500.00" -> "1500"; "10:00" se trata como "10" y "00". */
export function canonicalNumber(n: string) {
  let s = n.replace(/[.,]0{1,2}$/, ''); // quita decimales .00 / ,0
  s = s.replace(/[.,](?=\d{3}(\D|$))/g, ''); // separadores de miles
  s = s.replace(/,/g, '.');
  // "99.50" y "99.5" son la misma cifra.
  return s.includes('.') ? s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : s;
}

export function extractFacts(text: string): Facts {
  let rest = text;
  const emails = (rest.match(EMAIL_RE) || []).map((e) => e.toLowerCase());
  rest = rest.replace(EMAIL_RE, ' ');
  const urls = (rest.match(URL_RE) || []).map(cleanUrl);
  rest = rest.replace(URL_RE, ' ');
  const phones: string[] = [];
  rest = rest.replace(PHONE_RE, (m) => {
    const d = m.replace(/\D/g, '');
    // Solo tratar como teléfono si tiene 8+ dígitos y no parece precio con separadores de miles
    if (d.length >= 8 && !/^\d{1,3}([.,]\d{3})+([.,]\d{2})?$/.test(m.trim())) {
      phones.push(d);
      return ' ';
    }
    return m;
  });
  rest = rest.replace(SCALED_RE, (_m, n: string, unit: string) => scaled(n, unit));
  const numbers = (rest.match(NUMBER_RE) || []).map(canonicalNumber);
  return { urls, emails, phones, numbers };
}

/** Minúsculas y sin acentos, conservando saltos de línea y signos (para buscar frases y separar oraciones). */
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’‘]/g, "'");

// Moneda antes ("$", "US$", "USD", "MXN", "€", "EUR") o después ("pesos", "dlls", "MN", "varos"…) de la cifra; la cifra
// puede venir abreviada ("15 mil", "15k").
const AMOUNT = String.raw`\d[\d.,]{0,24}(?:\s?(?:mil|k|mill[oó]n|millones|thousand|million|millions)(?![\p{L}\d]))?`;
const MONEY_RE = new RegExp(
  String.raw`(?<![\p{L}\d])(?:us\$|\$|usd|mxn|eur|€)\s?${AMOUNT}|${AMOUNT}\s?(?:pesos|mxn|m\.?\s?n\.?|usd|d[oó]lares|dollars?|bucks|dlls?\.?|dls\.?|varos|euros|eur|€)(?![\p{L}])`,
  'giu',
);

/**
 * Montos tapados: «$XX,XXX», «$###», «$__», «[precio]», «{total}». La IA los usa para esquivar la revisión de precios;
 * nunca son algo que el cliente deba recibir (en ninguna cuenta).
 */
export const MASKED_MONEY_RE = /(?:us\$|\$)\s?[xX#?*_]+(?:[.,\s]?[xX#?*_\d]+)*|\[\s*(?:precio|monto|total|importe|costo|cantidad|price|amount|cost)[^\]\n]{0,40}\]|\{\s*(?:precio|monto|total|importe|costo|price|amount|cost)[^}\n]{0,40}\}/i;

/** Montos de dinero mencionados ("$1,650", "350 pesos", "USD 1200", "15 mil pesos"), en forma canónica. */
export function extractMoney(text: string): string[] {
  return (text.match(MONEY_RE) || []).map((m) => {
    const n = canonicalNumber((m.match(/\d[\d.,]*/) || [''])[0].replace(/[.,]$/, ''));
    const unit = /\d\s?(mil|k|mill[oó]n|millones|thousand|million|millions)(?![\p{L}\d])/iu.exec(m);
    return unit && n ? scaled(n, unit[1]) : n;
  }).filter(Boolean);
}

const MONTHS = '(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)';
const MONTHS_EN = '(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\.?';
/** Números que no son un precio: fechas, horas, porcentajes y cantidades con unidad ("3 noches", "20 min"). */
const NOT_PRICE_RE = new RegExp(
  String.raw`(?<![\d.,])(?:${[
    String.raw`\d{4}-\d{2}-\d{2}(?:t\d{2}:\d{2}(?::\d{2})?)?`,
    // "15/10", "15/10/2026", "15-10-2026"; no "$20-30" (un rango de precios).
    String.raw`\d{1,2}/\d{1,2}(?:/\d{2,4})?(?!\d)`,
    String.raw`\d{1,2}-\d{1,2}-\d{2,4}(?!\d)`,
    String.raw`\d{1,2}[:h]\d{2}(?::\d{2})?(?!\d)`,
    String.raw`\d{1,2}\s+de\s+${MONTHS}(?:\s+(?:de|del)\s+\d{4})?`,
    String.raw`${MONTHS}\s+(?:de\s+|del\s+)?\d{4}`,
    // En inglés: "October 20", "Oct 20th, 2026", "20th of October", "October 2026".
    String.raw`${MONTHS_EN}\s+\d{1,2}(?:st|nd|rd|th)?(?![\d\p{L}])(?:,?\s+\d{4})?`,
    String.raw`\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTHS_EN}(?![\p{L}])(?:,?\s+\d{4})?`,
    String.raw`${MONTHS_EN}\s+\d{4}`,
    String.raw`\d+(?:[.,]\d+)?\s?(?:%|por\s?ciento|per\s?cent|percent)`,
    String.raw`\d+\s?(?:personas?|pax|adultos?|ninos?|noches?|dias?|horas?|hrs?|min(?:utos)?|anos?|meses|semanas?|km|kms|metros?|m2|kg|kilos?|gr|ml|lts?|litros?|piezas?|pzas?|estrellas?)(?![\p{L}])`,
    String.raw`\d+\s?(?:people|persons?|guests?|adults?|kids?|children|nights?|days?|hours?|minutes?|mins?|years?|months?|weeks?|miles?|mi|feet|foot|ft|sq\s?ft|lbs?|pounds?|oz|ounces?|gallons?|pieces?|pcs|stars?|rooms?|seats?)(?![\p{L}])`,
  ].join('|')})`,
  'giu',
);

/** Porcentajes ("15%", "15 por ciento"). */
const PERCENT_RE = /(\d+(?:[.,]\d+)?)\s?(?:%|por\s?ciento|per\s?cent|percent)/giu;
const percentsIn = (folded: string) => [...folded.matchAll(PERCENT_RE)].map((m) => canonicalNumber(m[1]));

/** Promociones "2x1", "3 x 2", "2 por 1", "dos por uno" (la primera cifra mayor: no son medidas como "4x4"). */
// Al final puede ir un punto o una coma ("2x1."), pero no una cifra ("2x1.5", "3x2:30") ni un porcentaje.
// «6 × 2 = 12 abrazaderas» es una cuenta, no un «6x2»: después del segundo número no puede venir «=».
const PROMO_RE = /(?<![\d.,$])([2-9])\s?(?:x|×|por)\s?([1-8])(?!\d|[.,:]\d|\s?%)(?!\s*=)(?!\s?(?:m|cm|mts?|metros|pulgadas)(?![\p{L}]))|(?<![\p{L}])(dos|tres|cuatro)\s+por\s+(uno|dos|tres)(?![\p{L}])/giu;
const SMALL: Record<string, number> = { uno: 1, dos: 2, tres: 3, cuatro: 4, one: 1, two: 2, three: 3, four: 4 };
/** En inglés: "buy one get one free" = 2x1, "buy 2, get 1 free" = 3x2, "BOGO" = 2x1. */
const PROMO_EN_RE = /(?<![\p{L}])buy\s+(one|two|three|[1-4])\s*,?\s+get\s+(one|two|[1-3])(?:\s+(?:free|for\s+free|half\s+off))?(?![\p{L}])|(?<![\p{L}])bogo(?![\p{L}])|(?<![\p{L}\d])(two|three|four|[2-5])[\s-]*for[\s-]*(?:the\s+price\s+of\s+)?(one|two|three|[1-4])(?![\p{L}\d])(?!\s*(?:people|persons?|guests?|nights?|hours?|days?|adults?|kids?|children|rooms?|minutes?|weeks?)(?![\p{L}]))/gu;
/** "half off", "half price" = 50 %. */
const HALF_RE = /(?<![\p{L}])half[\s-]+(?:off|price)(?![\p{L}])/gu;
/**
 * Escribe las promociones en inglés como "2x1" antes de partir el texto en cláusulas: "buy 3, get 1 free" no se parte en
 * la coma, y su "free" no se revisa como un regalo aparte.
 */
function promosAsNx(folded: string): string {
  return folded.replace(PROMO_EN_RE, (_m, a?: string, b?: string, n?: string, m?: string) => {
    // "3 for 2", "three for the price of two": se lleva n y paga m.
    if (n && m) return `${SMALL[n] ?? Number(n)}x${SMALL[m] ?? Number(m)}`;
    if (!a || !b) return '2x1';
    const buy = SMALL[a] ?? Number(a);
    return `${buy + (SMALL[b] ?? Number(b))}x${buy}`;
  }).replace(HALF_RE, '50%');
}
function promosIn(folded: string): string[] {
  const out: string[] = [];
  for (const m of folded.matchAll(PROMO_RE)) {
    const a = m[1] ? Number(m[1]) : SMALL[m[3]];
    const b = m[2] ? Number(m[2]) : SMALL[m[4]];
    if (a > b) out.push(`${a}x${b}`);
  }
  return out;
}

/** Algo "sin costo": "gratis", "de cortesía", "no se cobra", "no tiene costo"… En la información también cuenta "incluido". */
const GIFT = String.raw`gratis|gratuit[oa]s?|sin\s+(?:ningun\s+)?(?:costo|cargo)(?:\s+(?:extra|adicional))?|libre\s+de\s+(?:costo|cargo)|de\s+cortesia|cortesia|de\s+regalo|obsequi(?:o|os|a|amos)|regalamos|te\s+regalo|le\s+regalo|bonificacion(?:es)?|bonificamos`
  // En inglés: "free", "complimentary", "on the house", "at no cost", "no charge", "free of charge".
  + String.raw`|free(?:\s+of\s+charge)?|complimentary|on\s+the\s+house|(?:at|with|for)\s+no\s+(?:extra\s+|additional\s+)?(?:cost|charge)|no\s+(?:extra\s+|additional\s+)?(?:cost|charge|fee)|costs?\s+nothing|we\s+throw\s+in`;
const FREE_NO = String.raw`no\s+(?:se\s+)?(?:paga|pagas|pagan|cobra|cobran|cobramos|cuesta|cuestan|tiene\s+costo|tienen\s+costo)`
  + String.raw`|(?:doesn't|does\s+not|don't|do\s+not|won't|will\s+not)\s+(?:cost|charge)(?:\s+(?:you|anything|extra))?|you\s+(?:don't|do\s+not|won't)\s+(?:pay|be\s+charged)|(?:isn't|is\s+not|aren't|are\s+not)\s+charged`;
const GIFT_RE = new RegExp(String.raw`(?<![\p{L}])(?:${GIFT}|${FREE_NO})(?![\p{L}])`, 'u');
const GIFT_G = new RegExp(GIFT_RE.source, 'gu');
/** "No se cobra" dice que algo es gratis: no es una negación de la oferta. */
const FREE_NO_G = new RegExp(String.raw`(?<![\p{L}])${FREE_NO}(?![\p{L}])`, 'gu');
const GIFT_SOURCE_RE = new RegExp(String.raw`(?<![\p{L}])(?:${GIFT}|${FREE_NO}|incluid[oa]s?|incluye|incluyen|included|includes)(?![\p{L}])`, 'u');
/** Las palabras de una misma familia ("envío", "envíos"; "reservar", "reservación") se comparan por sus primeras letras. */
const giftKey = (w: string) => w.slice(0, 4);
/** Palabras de relleno que no dicen QUÉ es gratis ("hoy", "aprovecha", "también"). */
const GIFT_FILLER = new Set(
  keywords('hoy mañana ahora aprovecha aprovechar también además siempre todo toda todos todas completamente totalmente claro queda quedan sale salen aplica aplican tienes tiene tienen puedes puede pueden hay son está están será sería serían vez parte nuestro nuestra nuestros nuestras usted ustedes cliente clientes'
    + ' today now also always totally completely course was will would its that this there here our your get gets enjoy plus include includes included customer customers guest guests'),
);

/**
 * Cláusulas: lo que se niega en una ("no manejamos 2x1", "ese 20% no lo tenemos") no es una oferta, ni lo que una regla
 * prohíbe ("nunca prometas envío gratis"). Solo cuenta un "no" pegado a tener, haber, ofrecer, aplicar, ser…: en
 * "no olvides que tienes 30%" sí hay una oferta.
 */
const CLAUSE_SPLIT = /[;!?¿¡\n()]+|[.:,](?=\s|$)|\s(?:y|e|o|u|pero|aunque|mientras|sino|and|or|but|although|though|while|whereas|if|when|whenever|since|unless|because|who|as\s+long\s+as)\s/;
const NEG_VERBS = 'tenemos|tengo|tiene|tienen|manejamos|maneja|manejan|hay|habra|aplica|aplican|aplicamos|ofrecemos|ofrece|ofrecen|damos|da|dan|incluye|incluyen|es|son|esta|estan|contamos|cuenta|cuentan|existe|existen|prometas|prometer|prometemos|ofrezcas|des|dar|menciones|mencionar|digas|decir|inventes|inventar|uses|usar|regales|regalar';
/**
 * En inglés: "isn't", "aren't" ya niegan; "don't/never/not" solo antes de tener, ofrecer, incluir, dar… (en "don't miss our
 * 30% off" sí hay una oferta).
 */
const NEG_VERBS_EN = 'have|has|offer|offers|include|includes|give|gives|apply|applies|carry|sell|sells|provide|provides|charge|promise|mention|invent';
/** "is not / isn't" solo niegan la oferta si van con lo que la anula ("isn't free", "is not included"), no "we are not busy". */
const NEG_STATE_EN = 'free|included|available|offered|valid|applicable|possible|given|an?\\s+option|part';
const NEGATION_EN = String.raw`(?:isn't|aren't|wasn't|weren't|(?:is|are|was|were)\s+not)\s+(?:\p{L}+\s+){0,1}(?:${NEG_STATE_EN})|(?:don't|doesn't|didn't|do\s+not|does\s+not|never|won't|will\s+not|can't|cannot|not|no\s+longer)\s+(?:\p{L}+\s+){0,2}(?:${NEG_VERBS_EN})|nor`;
const NEGATION_RE = new RegExp(String.raw`(?<![\p{L}'])(?:(?:no|nunca|tampoco|jamas)\s+(?:\p{L}+\s+){0,2}(?:${NEG_VERBS})|ni|${NEGATION_EN})(?![\p{L}'])`, 'u');
const negated = (clause: string) => NEGATION_RE.test(clause.replace(FREE_NO_G, ' '));

/** Montos escritos con palabras ("mil quinientos pesos", "diez por ciento"): no se pueden comparar con la información. */
const NUM_WORD = String.raw`(?:un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\p{L}+|veinte|veinti\p{L}+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos|ochocientos|novecientos|mil|millon|millones|medio)`;
const NUM_WORD_EN = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|half)`;
const WORD_AMOUNT_RE = new RegExp(
  // No después de una cifra: "15 mil pesos" ya se revisa como 15000.
  String.raw`(?<![\p{L}\d])(?<!\d\s)${NUM_WORD}(?:\s+(?:y\s+)?${NUM_WORD})*\s+(?:de\s+)?(?:pesos?|dolar(?:es)?|dlls?|euros?|varos|por\s?ciento)(?![\p{L}])`
  + String.raw`|(?<![\p{L}\d])(?<!\d\s)${NUM_WORD_EN}(?:[\s-]+(?:and\s+)?${NUM_WORD_EN})*\s+(?:dollars?|bucks|percent|per\s?cent)(?![\p{L}])`,
  'gu',
);

/**
 * Horas que menciona un texto, como "h:mm" en 12 horas (a las 6 = 18:00: "de 9 a 6" no dice si es de la tarde).
 * Reconoce "10:30", "7 pm", "a las 7", "de las 9 a las 6" y "de 9 a 6" (este último solo si habla de un horario o lleva
 * am/pm, y no "de 2 a 4 personas"). `loose` también toma "17 hrs" (solo para las fuentes: ahí cuenta de más, no de menos).
 */
const TIME_NEXT_OK = new Set(['am', 'pm', 'a', 'hrs', 'hr', 'h', 'horas', 'hora', 'de', 'del', 'y', 'o', 'u', 'e', 'en', 'para', 'por', 'los', 'las', 'todos', 'todas', 'diario', 'hasta', 'que', 'con', 'al', 'como', 'cuando', 'mas', 'aprox', 'te', 'le', 'les', 'nos', 'lo', 'la', 'ya', 'sin', 'se', 'es', 'son', 'pero', 'aunque', 'si',
  // En inglés: "at 8 every day", "at 9 and close at 6", "at 5 o'clock", "until 7 tonight".
  'and', 'or', 'to', 'every', 'daily', 'on', 'in', 'the', 'sharp', 'until', 'till', 'tomorrow', 'today', 'tonight', 'this', 'is', 'are', 'but', 'if', 'when', 'so', 'we', 'you', 'then', 'with', 'at', 'for', 'please', 'ok', 'okay']);
const SCHEDULE_CUE = /(?<![\p{L}])(?:abr\p{L}*|cerr\p{L}*|cierr\p{L}*|horarios?|atend\p{L}*|atencion|abiert[oa]s?|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|diario|entre semana|open\p{L}*|clos\p{L}*|hours|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|daily|weekdays?|weekends?|every\s+day)(?![\p{L}])/u;
const MERIDIEM = String.raw`(a\.?\s?m\.?|p\.?\s?m\.?)`;
/** Cuándo abre o cierra el negocio: esa hora solo puede salir de su horario, nunca de la que propuso el cliente. */
const OPEN_CUE = /(?<![\p{L}])(?:abr\p{L}*|cerr\p{L}*|cierr\p{L}*|horarios?|abiert[oa]s?|open\p{L}*|clos\p{L}*|hours)(?![\p{L}])/u;
/** "9 a 18 hrs", "de 9:00 a 18:00", "9-14 h", "de las 9 a las 6 pm" (en la información del negocio). */
const RANGE_RE = new RegExp(String.raw`(?<![\d:.,$])(\d{1,2})(?:[:h]([0-5]\d))?\s*(?:a|-|–|hasta|to|until|till|through)\s*(?:las?\s+)?(\d{1,2})(?:[:h]([0-5]\d))?(?![\d:])(?:\s?(hrs?|horas|h)\.?(?![\p{L}])|\s?${MERIDIEM}(?![\p{L}]))?`, 'gu');
/** Texto de la cláusula alrededor de una posición (hasta la coma, el punto o el salto de línea más cercanos). */
function clauseAround(t: string, start: number, end: number) {
  const from = Math.max(...[',', ';', '.', '!', '?', '\n'].map((c) => t.lastIndexOf(c, start - 1))) + 1;
  const rest = t.slice(end).search(/[,;.!?\n]/);
  return t.slice(from, rest < 0 ? t.length : end + rest);
}
interface TimeMention { key: string; label: string; hour: string; min: string; open: boolean }
function timesIn(text: string, loose = false): TimeMention[] {
  const t = fold(text);
  const out: TimeMention[] = [];
  const add = (h: string, mm: string | undefined, half: string | undefined, start: number, end: number) => {
    const hour = Number(h);
    const min = mm ?? (half === 'media' ? '30' : half === 'cuarto' ? '15' : '00');
    const key = `${hour % 12}:${min}`;
    if (hour > 24) return;
    const open = OPEN_CUE.test(clauseAround(t, start, end));
    const seen = out.find((x) => x.key === key);
    if (seen) seen.open ||= open;
    // `hour` y `min` como los saca extractFacts, para no volver a revisar esas cifras como números sueltos.
    else out.push({ key, label: `${hour}:${min} h`, hour: canonicalNumber(h), min: canonicalNumber(min), open });
  };
  const nextOk = (end: number) => {
    const next = /^\s*([\p{L}]+)/u.exec(t.slice(end, end + 40));
    return !next || TIME_NEXT_OK.has(next[1].replace(/\./g, ''));
  };
  const span = (m: RegExpMatchArray) => [m.index!, m.index! + m[0].length] as const;
  for (const m of t.matchAll(/(?<![\d:.,$])(\d{1,2})[:h]([0-5]\d)(?!\d)/gu)) add(m[1], m[2], undefined, ...span(m));
  for (const m of t.matchAll(new RegExp(String.raw`(?<![\d:.,$])(\d{1,2})(?::([0-5]\d))?\s?${MERIDIEM}(?![\p{L}])`, 'gu'))) add(m[1], m[2], undefined, ...span(m));
  for (const m of t.matchAll(/(?<![\p{L}])(?:a|de|desde|hasta|para|entre|y|antes de|despues de)\s+las?\s+(\d{1,2})(?:[:h]([0-5]\d)|\s+y\s+(media|cuarto))?(?![\d:])/gu)) {
    if (loose || nextOk(m.index! + m[0].length)) add(m[1], m[2], m[3], ...span(m));
  }
  // En inglés: "at 8", "from 9", "until 6", "before 10:30" (un rango "from 9 to 6" se revisa abajo, como "de 9 a 6").
  for (const m of t.matchAll(/(?<![\p{L}])(?:at|from|until|till|before|after)\s+(\d{1,2})(?:[:h]([0-5]\d))?(?![\d:])/gu)) {
    const end = m.index! + m[0].length;
    if (/^\s*(?:to|-|–|until|till|through)\s*\d/u.test(t.slice(end, end + 24))) continue;
    if (loose || nextOk(end)) add(m[1], m[2], undefined, ...span(m));
  }
  if (loose) {
    // En la información: un rango "9 a 18 hrs" aunque no lleve "de", si dice la unidad, los minutos o habla de horario.
    for (const m of t.matchAll(RANGE_RE)) {
      const line = t.slice(t.lastIndexOf('\n', m.index!) + 1, t.indexOf('\n', m.index!) < 0 ? t.length : t.indexOf('\n', m.index!));
      const afterDe = /(?:^|[^\p{L}])(?:de|from)\s*$/u.test(t.slice(Math.max(0, m.index! - 6), m.index!));
      if (!(m[2] || m[4] || m[5] || m[6] || afterDe || SCHEDULE_CUE.test(line))) continue;
      add(m[1], m[2], undefined, ...span(m));
      add(m[3], m[4], undefined, ...span(m));
    }
    for (const m of t.matchAll(/(?<![\d:.,$])(\d{1,2})\s?(?:hrs?|h)\.?(?![\p{L}\d])/gu)) add(m[1], undefined, undefined, ...span(m));
  } else {
    for (const m of t.matchAll(new RegExp(String.raw`(?<![\p{L}])de\s+(\d{1,2})(?:[:h]([0-5]\d))?\s*(?:a|-|–)\s*(\d{1,2})(?:[:h]([0-5]\d))?(?![\d:])(\s?${MERIDIEM})?`, 'gu'))) {
      const end = m.index! + m[0].length;
      const sentence = t.slice(t.lastIndexOf('\n', m.index!) + 1, end);
      if ((m[5] || SCHEDULE_CUE.test(sentence)) && nextOk(end)) {
        add(m[1], m[2], undefined, ...span(m));
        add(m[3], m[4], undefined, ...span(m));
      }
    }
    // En inglés: "from 9 to 6", "9 to 6", "9-5" (con am/pm o si habla de un horario, y no "2 to 4 people").
    for (const m of t.matchAll(new RegExp(String.raw`(?<![\p{L}\d:.,$])(?:from\s+)?(\d{1,2})(?:[:h]([0-5]\d))?\s*(?:to|-|–|until|till)\s*(\d{1,2})(?:[:h]([0-5]\d))?(?![\d:])(\s?${MERIDIEM})?`, 'gu'))) {
      const end = m.index! + m[0].length;
      const sentence = t.slice(t.lastIndexOf('\n', m.index!) + 1, end);
      if ((m[5] || SCHEDULE_CUE.test(sentence)) && nextOk(end)) {
        add(m[1], m[2], undefined, ...span(m));
        add(m[3], m[4], undefined, ...span(m));
      }
    }
  }
  return out;
}

const HALF_WORD_RE = /(?<![\p{L}])(?:la\s+mitad|half)(?![\p{L}])/u;
const IVA_WORD_RE = /(?<![\p{L}])iva(?![\p{L}])/u;
const DISCOUNT_WORD_RE = /(?<![\p{L}])(?:descuentos?|rebaja\p{L}*|promocion|off|discount\p{L}*)(?![\p{L}])/u;

/** Corpus contra el cual se verifican los hechos de una respuesta. */
export class FactCorpus {
  private text: string;
  /** El mismo texto sin acentos (para buscar frases). */
  private folded: string;
  private digitsJoined: string;
  private phoneDigits: string[];
  /**
   * Cifras que sirven de precio: las escritas como dinero y los números sueltos que no son fecha, hora, porcentaje ni
   * cantidad con unidad. Así "$21" no se valida por el 21 de octubre, ni "$15" por el check-in de las 15:00.
   */
  private priceNumbers: Set<string>;
  /** Cifras escritas como dinero ("$1,650", "1650 MXN"): las únicas que sirven de precio base en una cotización. */
  private moneyAmounts: Set<string>;
  private numbers: Set<string>;
  private urls: string[];
  private emails: Set<string>;
  private percents: Set<string>;
  private promos: Set<string>;
  private times: Set<string>;
  /** Palabras clave de cada oración que dice que algo no cuesta ("envío gratis", "desayuno incluido"). */
  private giftSentences: Set<string>[];
  /**
   * Cantidades dichas: cifras y palabras ("somos dos"), la suma de las de un mismo texto ("2 adultos y 1 niño") y la
   * diferencia entre dos seguidas ("del 20 al 23" = 3 noches).
   */
  private quantities: Set<number>;

  constructor(sources: string[]) {
    const all = sources.join('\n');
    this.text = all.toLowerCase();
    this.folded = fold(all);
    const f = extractFacts(all);
    this.urls = f.urls;
    this.emails = new Set(f.emails);
    this.numbers = new Set(f.numbers);
    for (const p of f.phones) this.numbers.add(p);
    this.digitsJoined = '|' + [...f.phones, ...f.numbers.map((n) => n.replace(/\D/g, ''))].join('|') + '|';
    this.phoneDigits = f.phones;
    this.moneyAmounts = new Set(extractMoney(all));
    // Los teléfonos, correos y enlaces ya se quitaron en extractFacts: "$234" no se valida por el número del cliente.
    const plain = extractFacts(fold(all).replace(NOT_PRICE_RE, ' ')).numbers;
    this.priceNumbers = new Set([...this.moneyAmounts, ...plain]);
    // Ofertas de la información, sin lo que se niega o prohíbe ("nunca prometas envío gratis", "ni descuentos del 20%").
    const offered = promosAsNx(this.folded).split(/[.!?\n;]+/).map((s) => s.split(CLAUSE_SPLIT).filter((c) => c && !negated(c)).join(' '));
    this.percents = new Set(offered.flatMap(percentsIn));
    this.promos = new Set(offered.flatMap(promosIn));
    this.times = new Set(timesIn(all, true).map((x) => x.key));
    this.giftSentences = offered.filter((s) => GIFT_SOURCE_RE.test(s)).map((s) => new Set(keywords(s).map(giftKey)));
    this.quantities = new Set();
    for (const s of sources) {
      const ns = spokenNumbers(s).filter((n) => n > 0 && n <= 1000);
      ns.forEach((n, i) => {
        this.quantities.add(n);
        if (i) this.quantities.add(Math.abs(n - ns[i - 1]));
      });
      if (ns.length > 1) this.quantities.add(ns.reduce((a, b) => a + b, 0));
      // "2 habitaciones por 3 noches" = 6: el producto de dos cantidades de un mismo mensaje.
      const few = ns.slice(0, 8);
      for (let i = 0; i < few.length; i++) for (let j = i + 1; j < few.length; j++) if (few[i] * few[j] <= 60) this.quantities.add(few[i] * few[j]);
    }
  }

  /**
   * Un número debe aparecer completo en las fuentes: "650" no se valida porque exista "1,650" ni porque esté dentro
   * de un teléfono o de la fecha. Única excepción: el número local de un teléfono conocido (7+ dígitos, sin lada).
   */
  hasNumber(n: string) {
    const d = n.replace(/\D/g, '');
    if (d.length < 2) return true; // un dígito suelto no se verifica
    if (this.numbers.has(n) || this.digitsJoined.includes(`|${d}|`)) return true;
    return d.length >= 7 && this.phoneDigits.some((p) => p.endsWith(d));
  }

  /**
   * Montos de dinero: siempre se verifican y deben ser la misma cifra que un precio del negocio (no parte de otra, ni
   * una fecha, una hora o una cantidad).
   */
  hasMoney(n: string) {
    return this.priceNumbers.has(n);
  }

  /**
   * ¿`amount` = precio base × k, con k entre 2 y 60 y k aceptado por `quantityOk`? Los precios base son `bases` (o, sin
   * ella, las cifras del corpus escritas como dinero): con cualquier número, la fecha y la hora de hoy (15:20 → 15 × 20)
   * validarían un "$300" inventado.
   */
  isProductOf(amount: string, quantityOk: (k: number) => boolean, bases: Iterable<string> = this.moneyAmounts): boolean {
    const a = Number(amount);
    if (!Number.isFinite(a) || a <= 0) return false;
    for (const n of bases) {
      const base = Number(n);
      if (!Number.isFinite(base) || base <= 0) continue;
      const k = a / base;
      if (Number.isInteger(k) && k >= 2 && k <= 60 && quantityOk(k)) return true;
    }
    return false;
  }

  /** ¿El negocio menciona este porcentaje ("16" = 16 %) como algo que ofrece o cobra? */
  hasPercent(p: string) {
    return this.percents.has(p);
  }

  /** Tasa de IVA que dice la información ("IVA 16%", "16% de IVA"), o 16 % si solo dice "más IVA". `null` = no habla de IVA. */
  ivaRate(): number | null {
    const m = /iva[^%\n]{0,30}?(\d{1,2}(?:[.,]\d+)?)\s?%|(\d{1,2}(?:[.,]\d+)?)\s?%\s?(?:de\s)?iva/.exec(this.folded);
    if (m) return Number(canonicalNumber(m[1] ?? m[2])) / 100;
    return /(^|[^\p{L}])iva([^\p{L}]|$)/u.test(this.folded) ? 0.16 : null;
  }

  hasPhone(p: string) {
    if (this.numbers.has(p)) return true;
    // Sin la lada de México (52, o 521 en celulares) es el mismo número; con otra lada ("+1") ya es otro.
    const local = (x: string) => x.replace(/^521?(?=\d{10}$)/, '');
    for (const known of this.numbers) {
      if (known.length < 8) continue;
      // Sin lada (10 dígitos o menos) basta con que termine igual; con lada, debe ser el mismo número.
      if (p.length <= 10 ? known.endsWith(p) : local(known) === local(p)) return true;
    }
    return false;
  }

  /**
   * Un enlace debe estar en las fuentes, o ser una parte de uno de ellos (el dominio de una página conocida). No se
   * acepta una ruta inventada sobre un dominio real ("hotel.mx/promo-50") ni un dominio que solo empieza o termina igual.
   */
  hasUrl(u: string) {
    if (this.urls.some((k) => k === u || ['/', '?', '#'].some((c) => k.startsWith(`${u}${c}`)))) return true;
    const esc = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9.@-])(?:https?://)?(?:www\\.)?${esc}(?=$|[/?#\\s"'<>)\\]]|[.,;:!?](?:\\s|$))`).test(this.text);
  }

  hasEmail(e: string) {
    return this.emails.has(e);
  }

  /**
   * Ofertas de la respuesta que la información del negocio no tiene: porcentajes, promociones "2x1", algo gratis y montos
   * escritos con palabras. Lo que la respuesta niega ("no manejamos 2x1") no es una oferta.
   */
  private unsupportedOffers(reply: string): string[] {
    const bad: string[] = [];
    for (const clause of promosAsNx(fold(reply)).split(CLAUSE_SPLIT)) {
      if (!clause?.trim() || negated(clause)) continue;
      for (const p of percentsIn(clause)) if (!this.percents.has(p)) bad.push(`${p}%`);
      for (const p of promosIn(clause)) if (!this.promos.has(p)) bad.push(p);
      const gift = GIFT_RE.exec(clause);
      if (gift) {
        // Qué es gratis: una oración del negocio debe decir que eso no cuesta. Si la respuesta no dice qué ("¡es gratis!"),
        // basta con que el negocio ofrezca algo sin costo.
        const what = keywords(clause.replace(GIFT_G, ' ')).filter((w) => !GIFT_FILLER.has(w)).map(giftKey);
        const ok = what.length ? this.giftSentences.some((s) => what.some((w) => s.has(w))) : this.giftSentences.length > 0;
        if (!ok) bad.push(`«${clause.trim().slice(0, 60)}»`);
      }
    }
    for (const m of fold(reply).matchAll(WORD_AMOUNT_RE)) {
      if (this.folded.includes(m[0])) continue;
      // "cien por ciento", "diez por ciento": un porcentaje como cualquier otro (el 100% también debe estar en la información).
      const percent = /(?:por\s?ciento|per\s?cent|percent)$/.test(m[0]) ? spokenNumbers(m[0]).reduce((a, b) => a + b, 0) : 0;
      if (percent) {
        if (!this.percents.has(String(percent))) bad.push(`${percent}%`);
      } else bad.push(`«${m[0]}» (escribe la cantidad con cifras)`);
    }
    return bad;
  }

  /** Montos de la respuesta que salen de una cuenta que ella misma explica (ver derived-amounts.ts). */
  private explained(foldedReply: string, amounts: string[], shown: Set<string>, customer?: FactCorpus): Set<number> {
    const said = new Set(percentsIn(foldedReply));
    if (HALF_WORD_RE.test(foldedReply)) said.add('50');
    return derivedAmounts(amounts.map(Number), {
      prices: [...shown].map(Number),
      percents: [...said].filter((p) => this.percents.has(p)).map(Number),
      ivaRate: IVA_WORD_RE.test(foldedReply) ? this.ivaRate() : null,
      discount: DISCOUNT_WORD_RE.test(foldedReply),
      quantities: spokenNumbers(foldedReply).filter((q) => q > 1 && q <= 60 && !!customer?.quantities.has(q)),
    });
  }

  /**
   * Devuelve los hechos de `reply` que no aparecen en el corpus.
   * Si se pasa `trusted` (las fuentes del negocio), además: los montos de dinero, las ofertas, las horas y los enlaces
   * deben venir de ahí, para que el cliente no pueda "dictar" un precio, un descuento o un enlace "del negocio".
   * `customer` (lo que dijo el cliente) sirve para la cantidad de una cotización y para la hora que propuso.
   * `plainNumbers: false` no revisa los números sueltos (un plazo como "en 24 horas" en un pendiente del reporte).
   */
  unverified(reply: string, trusted?: FactCorpus, customer?: FactCorpus, opts: { plainNumbers?: boolean; derived?: Iterable<string> } = {}): string[] {
    const f = extractFacts(reply);
    const bad: string[] = [];
    // `derived`: resultados de cuentas ya revisadas fuera de la respuesta (las del razonamiento interno de la IA).
    const computed = new Set<string>(opts.derived ?? []);
    if (trusted) {
      // Cuentas escritas con números del negocio y del cliente (40 ÷ 2.50 = 16, 16 × $1,000 = $16,000, subtotal, IVA,
      // total): sus resultados correctos no son inventos. Las incorrectas las corrige el validador antes de llegar aquí.
      for (const d of fixArithmetic([reply], trusted, customer).derived) computed.add(d);
      const money = extractMoney(reply);
      // Precios del negocio que la respuesta muestra: los únicos que sirven de base para una cotización.
      const shown = new Set(money.filter((m) => trusted.hasMoney(m)));
      for (const m of money) {
        if (trusted.hasMoney(m) || computed.has(m)) {
          computed.add(m);
          continue;
        }
        // Cotización: un precio del negocio que aparece en la misma respuesta × una cantidad que dijo el cliente. Ni la
        // cantidad sale de la propia respuesta ("$3,300 por noche (2 adultos)") ni el precio unitario se queda sin decir.
        if (trusted.isProductOf(m, (k) => !!customer?.quantities.has(k), shown)) computed.add(m);
      }
      const pending = money.filter((m) => !computed.has(m));
      if (pending.length) {
        const derived = trusted.explained(fold(reply), pending, shown, customer);
        for (const m of pending) if (derived.has(Number(m))) computed.add(m); else bad.push(m);
      }
      bad.push(...trusted.unsupportedOffers(reply));
      for (const p of percentsIn(fold(reply))) computed.add(p);
      // Horas: del negocio (horario, agenda, la hora actual) o la que propuso el cliente. Cuándo abre o cierra, solo del
      // horario: "¿abren a las 7?" no hace verdad "sí, abrimos a las 7".
      for (const t of timesIn(reply)) {
        if (!trusted.times.has(t.key) && (t.open || !customer?.times.has(t.key))) bad.push(t.label);
        computed.add(t.hour);
        computed.add(t.min);
      }
    }
    // Un enlace solo puede ser del negocio: el que escribió el cliente no se presenta como si fuera del negocio.
    for (const u of f.urls) if (!(trusted ?? this).hasUrl(u)) bad.push(u);
    for (const e of f.emails) if (!this.hasEmail(e)) bad.push(e);
    for (const p of f.phones) if (!this.hasPhone(p)) bad.push(p);
    // El número local de un teléfono conocido escrito con separadores ("123-4567") se separa en dos números: se valida junto.
    for (const m of reply.matchAll(/(?<![\d])\d{2,4}(?:[\s.-]\d{2,4}){1,2}(?![\d])/g)) {
      const d = m[0].replace(/\D/g, '');
      if (d.length >= 7 && this.phoneDigits.some((p) => p.endsWith(d))) for (const part of m[0].split(/[\s.-]/)) computed.add(canonicalNumber(part));
    }
    if (opts.plainNumbers !== false) for (const n of f.numbers) if (!computed.has(n) && !this.hasNumber(n)) bad.push(n);
    return [...new Set(bad)];
  }
}

/**
 * PostgreSQL no admite el carácter NUL (\u0000) en texto ni en jsonb, y un "surrogate" suelto no es texto válido.
 * Se guardan como texto visible en vez de romper la inserción (y con ella, el mensaje).
 */
export function cleanText(s: string): string {
  return s.replace(/\u0000/g, '\\u0000').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/** Limpia recursivamente todas las cadenas de un valor (también las claves de los objetos). */
export function deepClean<T>(v: T): T {
  if (typeof v === 'string') return cleanText(v) as T;
  if (Array.isArray(v)) return v.map((x) => deepClean(x)) as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k), deepClean(x)])) as T;
  }
  return v;
}

/** Recorta por caracteres, no por unidades de código: nunca parte un emoji en dos. */
export function truncateChars(s: string, max: number): string {
  return Array.from(s).slice(0, max).join('');
}

/** Lo más largo que se guarda y se pasa a la IA de un mensaje que llega (WhatsApp admite 65 000; un correo, megas). */
export const MAX_INBOUND_TEXT = 8000;

/** Un mensaje entrante con tope: lo de más se corta y se dice, para que el equipo sepa que hubo más. */
export function clampInbound(text: string): string {
  if (text.length <= MAX_INBOUND_TEXT) return text;
  let cut = MAX_INBOUND_TEXT;
  // Sin partir un emoji: si el último es la primera mitad de un par, se queda fuera.
  if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
  return `${text.slice(0, cut)}\n…[mensaje recortado]`;
}
