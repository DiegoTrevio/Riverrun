/**
 * Lo que un agente aprendió de cada fuente (archivo, página o nota). Cada una guarda sus propios temas: volver a subirla
 * reemplaza lo suyo y nada más, y se puede quitar completa.
 */
import crypto from 'node:crypto';
import { withTransaction } from './db.js';
import { cleanSourceUrl, IMPORT_SECTIONS, sheetOf } from './knowledge-import.js';
import * as store from './store/index.js';
import { KNOWLEDGE_TITLES } from './templates/agent-builder.js';
import { cleanSourceName, SOURCE_NAME_MAX, sourceItems, type Sections } from './templates/source-items.js';
import type { KnowledgeItem } from './types.js';

export { cleanSourceName, SOURCE_NAME_MAX };
const NOTE_CHARS = 40;

export interface SourceRef { name?: string | null; url?: string | null }

const TRACKING = /^(?:utm_\w+|fbclid|gclid|igsh|igshid|mc_\w+)$/i;
/** «?a1b2c3»: distingue dos páginas que solo cambian en sus parámetros (menu.php?id=1 y ?id=2) sin guardar lo que dicen. */
function queryMark(raw: string): string {
  const pairs = [...new URL(raw).searchParams].filter(([k]) => !TRACKING.test(k));
  return pairs.length ? `?${crypto.createHash('sha256').update(JSON.stringify(pairs)).digest('hex').slice(0, 6)}` : '';
}

/** Con qué nombre se guarda: la dirección de la página, el nombre del archivo o el inicio de la nota. */
export function sourceName(o: { url?: string | null; file?: string; text?: string }): string {
  const clean = cleanSourceUrl(o.url);
  if (clean) {
    const u = new URL(clean);
    const sheet = sheetOf(u);
    if (sheet) return `Google Sheets · ${sheet.id.slice(0, 8)}${sheet.gid && sheet.gid !== '0' ? ` · ${sheet.gid.slice(0, 20)}` : ''}`;
    const mark = queryMark(o.url!);
    return `${cleanSourceName(`${u.hostname}${u.pathname.replace(/\/+$/, '')}`)!.slice(0, SOURCE_NAME_MAX - mark.length)}${mark}`;
  }
  if (o.file) return cleanSourceName(o.file) ?? 'Archivo';
  const start = (o.text ?? '').replace(/\s+/g, ' ').trim();
  return cleanSourceName(`Nota · ${start.slice(0, NOTE_CHARS)}${start.length > NOTE_CHARS ? '…' : ''}`)!;
}

/** Lo guardado antes de que las fuentes tuvieran nombre solo trae la dirección, sin la pestaña. */
const samePage = (a: string, b: string): boolean => {
  if (a === b) return true;
  const [x, y] = [a, b].map((v) => (URL.canParse(v) ? sheetOf(new URL(v)) : null));
  return !!x && !!y && x.id === y.id && (!x.gid || !y.gid || x.gid === y.gid);
};

const sameSource = (item: KnowledgeItem, name: string | null, url: string | null): boolean =>
  item.source_name ? item.source_name === name : !!url && !!item.source_url && samePage(item.source_url, url);

const KNOWLEDGE_LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/**
 * Guarda lo revisado de una fuente. Con nombre o dirección reemplaza lo que ya se había aprendido de ella; sin ninguno
 * de los dos, los temas del mismo nombre que no son de ninguna fuente. `replaceSame`: también reemplaza esos últimos.
 */
export async function saveSource(botId: string, sections: Sections, ref: SourceRef, replaceSame = false): Promise<string[]> {
  const url = cleanSourceUrl(ref.url);
  const name = cleanSourceName(ref.name) ?? (url ? sourceName({ url }) : null);
  return withTransaction(async (client) => {
    await client.query(KNOWLEDGE_LOCK, [`knowledge:${botId}`]);
    const current = (await client.query<KnowledgeItem>('SELECT * FROM knowledge_items WHERE chatbot_id = $1 ORDER BY sort_order, created_at', [botId])).rows;
    const titles = new Set<string>(IMPORT_SECTIONS.filter((k) => sections[k]?.trim()).map((k) => KNOWLEDGE_TITLES[k][1]));
    const loose = (item: KnowledgeItem) => !item.source_name && !item.source_url && titles.has(item.title);
    const previous = current.filter((item) => sameSource(item, name, url) || ((replaceSame || !name) && loose(item)));
    const kept = current.filter((item) => item.active && item.always_include && !previous.includes(item));
    const items = sourceItems(sections, kept.reduce((n, item) => n + item.content.length, 0));
    // Nada que guardar no borra lo que ya sabía.
    if (!items.length) return [];
    const reusable = [...previous];
    for (const [order, item] of items.entries()) {
      const at = reusable.findIndex((p) => p.title === item.title);
      const id = at < 0 ? undefined : reusable.splice(at, 1)[0].id;
      await store.upsertKnowledge(botId, { ...item, id, sort_order: order, active: true, source_url: url, source_name: name }, client);
    }
    await client.query('DELETE FROM knowledge_items WHERE id = ANY($1::uuid[])', [reusable.map((old) => old.id)]);
    return [...titles];
  });
}

/** Quita todo lo aprendido de una fuente. Devuelve cuántos temas quitó. */
export async function removeSource(botId: string, ref: SourceRef): Promise<number> {
  const name = cleanSourceName(ref.name);
  const url = cleanSourceUrl(ref.url);
  return withTransaction(async (client) => {
    await client.query(KNOWLEDGE_LOCK, [`knowledge:${botId}`]);
    const { rowCount } = await client.query(
      'DELETE FROM knowledge_items WHERE chatbot_id = $1 AND (source_name = $2 OR (source_name IS NULL AND source_url = $3))', [botId, name, url]);
    return rowCount ?? 0;
  });
}
