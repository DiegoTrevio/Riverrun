import { normalize } from '../engine/text.js';

/**
 * Revisión de los textos que se publican: espacios que nadie llenó («[enlace]», «{{precio}}»), adornos de formato que
 * las redes muestran tal cual y promesas de anuncio que necesitan respaldo (testimonios, garantías, escasez).
 */

const PLACEHOLDER = /\{\{[^{}\n]{0,60}\}\}|\[(?:(?:el|la|tu|su|un|una|your|the|insert(?:a|ar|e)?|agrega|añade|add|pon) )*(?:enlace|link|liga|url|nombre|precio|tel[eé]fono|n[uú]mero|fecha|hora|horario|direcci[oó]n|ciudad|correo|whatsapp|sitio web|p[aá]gina web|negocio|producto|descuento|name|price|phone|number|date|time|address|city|email|website|business|product|discount)(?: (?:aqu[ií]|here|de(?:l)? [^\]\n]{1,40}))?\]/iu;

/** El primer espacio sin llenar del texto («[enlace]»), o null. */
export const placeholderIn = (text: string): string | null => PLACEHOLDER.exec(text)?.[0] ?? null;

/** Sin las negritas, títulos ni «Publicación 3:» que a veces agrega la IA: las redes los muestran tal cual. */
export function cleanPost(text: string): string {
  return text
    .replace(/^\s*(?:\*\*)?(?:publicaci[oó]n|post)\s*(?:#|n[.º°]*\s*)?\d+\s*(?:\*\*)?\s*[:.\-–—]\s*(?:\*\*)?\s*/iu, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^#{1,6} +/gm, '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1: $2')
    .trim();
}

/**
 * Lo primero que se lee: dos publicaciones que empiezan igual se sienten repetidas. Un saludo o unos emojis («¡Hola!»)
 * no bastan para compararlas: se sigue con la frase siguiente hasta tener tres palabras.
 */
export function openingOf(text: string): string {
  let opening = '';
  for (const part of text.trim().split(/\n|(?<=[.!?…])\s/)) {
    opening = `${opening} ${normalize(part).replace(/[^\p{L}\p{N} ]/gu, '')}`.replace(/ +/g, ' ').trim();
    if (opening.split(' ').length >= 3) break;
  }
  return opening;
}

/**
 * Promesas que hay que poder sostener y no se ven como precio ni como «tenemos…»: cada una con lo que la respalda en la
 * información del negocio.
 */
const PROMISES: { says: RegExp; backed: RegExp }[] = [
  { says: /[«"“][^«»"“”\n]{8,200}[»"”][,.]?\s*(?:[-–—]\s*)?(?:dice|dijo|cuenta(?! con\b)|nos (?:cuenta|dijo|escribio)|comenta|says|said)\b/u, backed: /testimoni|opinion|resen|review/ },
  { says: /\b(?:garantia (?:de satisfaccion|total)|garantizad[oa]s?|te (?:lo )?garantizamos|(?:te )?devolvemos (?:tu|el) dinero|satisfaccion garantizada|money.back|guaranteed?)\b/, backed: /garanti|devol|reembols|guarantee|refund/ },
  { says: /\b(?:quedan|solo quedan|ultim[oa]s|only|last) (?:pocos |pocas |\d+ )?(?:lugares|cupos|piezas|unidades|espacios|boletos|habitaciones|spots|seats|units|left)\b/, backed: /cupo|lugares|limitad|ultim[oa]s|piezas|existencia|limited/ },
  { says: /\b(?:certificad[oa]s?|premiad[oa]s?|galardonad[oa]s?|numero uno|(?:el|la|los|las) mejor(?:es)? (?:de|del|en) (?!tu|tus|mi|tod[oa]s? tu)[a-zñ]+|award.winning|certified)\b/, backed: /certific|premi|galard|numero uno|mejor|award/ },
  { says: /\b\d+ anos de experiencia\b|\b\d+ years of experience\b/, backed: /experiencia|desde (?:19|20)\d\d|experience|since/ },
];

/** Las promesas del texto que la información del negocio no respalda, con las palabras que las dicen. */
export function unbackedPromises(text: string, sources: string[]): string[] {
  const known = normalize(sources.join('\n'));
  const said = normalize(text);
  return [...new Set(PROMISES.filter((p) => !p.backed.test(known)).map((p) => p.says.exec(said)?.[0]).filter((x): x is string => !!x).map((x) => `«${[...x].slice(0, 60).join('')}»`))];
}

/** Una fecha (AAAA-MM-DD) como la escribe la gente, para reconocerla en un texto. */
export function spokenDates(day: string, locales = ['es-MX', 'en-US']): string[] {
  const [y, m, d] = day.split('-');
  const date = new Date(`${day}T12:00:00Z`);
  const [dd, mm] = [String(Number(d)), String(Number(m))];
  return [
    ...locales.map((l) => new Intl.DateTimeFormat(l, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)),
    `${d}/${m}/${y}`, `${dd}/${mm}/${y}`, `${d}/${m}`, `${dd}/${mm}`,
  ];
}
