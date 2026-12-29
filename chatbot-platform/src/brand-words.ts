import { normalize } from './engine/text.js';

/**
 * Palabras que un negocio no usa, buscadas en un texto: sin acentos ni mayúsculas, como palabra completa y también en
 * plural o femenino («barato» encuentra «Baratos» y «barata»). Una frase se busca completa y un símbolo, tal cual.
 * El motor creativo hace lo mismo en motor-creativo/vidios/voice.py.
 */
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Solo adjetivos: «caro» no debe encontrar «cara», ni «caso» «casa».
const ADJECTIVE = /(?:isimo|oso|ado|ivo|ico|ito)$|^(?:barato|unico|perfecto|viejo|nuevo|rapido|feo|falso|loco)$/;

function pattern(word: string): RegExp | null {
  const plain = normalize(word);
  if (!plain) return null;
  if (!/[\p{L}\p{N}]/u.test(plain)) return new RegExp(escape(plain), 'u');
  const stem = ADJECTIVE.test(plain) ? `${escape(plain.slice(0, -1))}[oa]` : escape(plain);
  return new RegExp(`(?<![\\p{L}\\p{N}])${stem}(?:e?s)?(?![\\p{L}\\p{N}])`, 'u');
}

/** Las palabras de la lista que aparecen en el texto. */
export function avoidedIn(text: string, words: string[]): string[] {
  const said = normalize(text);
  return words.filter((w) => pattern(w)?.test(said));
}
