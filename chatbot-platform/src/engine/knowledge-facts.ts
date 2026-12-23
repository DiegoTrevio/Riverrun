/**
 * Qué afirma el negocio en un elemento de su información. Un título en forma de pregunta («¿Tienen envío gratis?») es
 * lo que dice el cliente, no el negocio: solo vale como dato si la respuesta lo confirma.
 */
import type { KnowledgeItem } from '../types.js';
import { normalize } from './text.js';

type Item = Pick<KnowledgeItem, 'title' | 'content' | 'source_url'>;

/** «Si reservas antes…» es una condición: sin acento solo cuenta si va solo o seguido de puntuación. */
const AFFIRMS = /^[^\p{L}\p{N}]*(?:sí(?!\p{L})|si(?=\s*(?:[,.;:!]|$))|(?:claro|por supuesto|as[ií] es|correcto|exacto|desde luego|yes|sure|of course|correct|absolutely)(?!\p{L}))/iu;
const NEGATES = /\b(?:no|nunca|tampoco|ningun[ao]?|not|never|none)\b|n['’]t\b/;

const isQuestion = (title: string) => /[?¿]/.test(title);
const join = (k: Item, withTitle: boolean) => [withTitle ? k.title : '', k.content, k.source_url ?? ''].filter(Boolean).join('\n');

/** Para revisar cifras, ofertas, horas y enlaces: la pregunta cuenta solo con un «sí» sin peros. */
export function factText(k: Item): string {
  return join(k, !isQuestion(k.title) || (AFFIRMS.test(k.content) && !NEGATES.test(normalize(k.content))));
}

/** Para revisar «tenemos X»: la pregunta cuenta mientras la respuesta no la niegue («¿Tienen alberca?» «De 9 a 5»). */
export function claimText(k: Item): string {
  return join(k, !isQuestion(k.title) || AFFIRMS.test(k.content) || !NEGATES.test(normalize(k.content)));
}

/** El elemento completo, con su pregunta: para quien lee y entiende el contexto (la IA que verifica). */
export function fullText(k: Item): string {
  return join(k, true);
}
