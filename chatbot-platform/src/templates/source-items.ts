/** Cómo se guarda lo que se leyó de una fuente: en temas de buen tamaño y cuáles lleva el agente siempre presentes. */
import { KNOWLEDGE_TITLES, type KnowledgeSection } from './agent-builder.js';

/**
 * Un tema más grande se guarda en partes: el agente usa la parte que corresponde a la pregunta en lugar de cargar (o
 * dejar fuera) el documento completo en cada respuesta.
 */
export const ITEM_CHARS = 4000;
/** Lo que se lleva siempre presente entre todas las fuentes; de ahí en adelante se busca según la pregunta. */
const ALWAYS_CHARS = 12_000;

export const SOURCE_NAME_MAX = 120;
export const cleanSourceName = (raw: string | null | undefined): string | null =>
  (raw ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, SOURCE_NAME_MAX).trim() || null;

export type Sections = Partial<Record<KnowledgeSection, string>>;
export interface SourceItem { category: string; title: string; content: string; always_include: boolean }

/** Un renglón más largo que el tope se corta en un espacio. */
function shortLines(line: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > max) {
    const space = rest.lastIndexOf(' ', max);
    const at = space > max / 2 ? space : max;
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  return [...pieces, rest];
}

/** Parte un texto en renglones completos; una pregunta nunca queda en una parte y su respuesta en otra. */
export function splitContent(text: string, max = ITEM_CHARS): string[] {
  const parts: string[] = [];
  let part: string[] = [];
  let size = 0;
  for (const line of text.trim().split('\n').flatMap((l) => shortLines(l, max))) {
    if (part.length && size + line.length + 1 > max) {
      const last = part.at(-1)!;
      const carry = part.length > 1 && last.trim().endsWith('?') && last.length + line.length + 1 <= max ? [last] : [];
      parts.push(part.slice(0, part.length - carry.length).join('\n').trim());
      part = carry;
      size = carry.reduce((n, l) => n + l.length + 1, 0);
    }
    part = [...part, line];
    size += line.length + 1;
  }
  return [...parts, part.join('\n').trim()].filter(Boolean);
}

/** Los temas de una fuente. `alwaysUsed`: lo que el agente ya lleva siempre presente de otras. */
export function sourceItems(sections: Sections, alwaysUsed = 0): SourceItem[] {
  let used = alwaysUsed;
  return (Object.keys(KNOWLEDGE_TITLES) as KnowledgeSection[]).flatMap((key) => {
    const content = (sections[key] ?? '').trim();
    if (!content) return [];
    const [category, title] = KNOWLEDGE_TITLES[key];
    const parts = splitContent(content);
    // El horario y la ubicación siempre se necesitan; lo demás, mientras quepa.
    const basic = key === 'hours' || key === 'location';
    const always = key !== 'faq' && parts.length === 1 && (basic || used + content.length <= ALWAYS_CHARS);
    if (always) used += content.length;
    return parts.map((part) => ({ category, title, content: part, always_include: always }));
  });
}
