/**
 * Lo que los clientes preguntan y el agente no supo contestar. El motor lo anota, el panel lo junta por pregunta y el
 * negocio escribe la respuesta: queda en la información del agente y la usa desde el siguiente mensaje.
 */
import { query, withTransaction } from '../db.js';
import * as store from '../store/index.js';
import type { KnowledgeItem } from '../types.js';
import { keywords, normalize } from './text.js';

export const QUESTION_MAX = 200;
/** Lo que nadie contestó en este tiempo deja de mostrarse. */
export const UNANSWERED_DAYS = 60;
const FAQ_CATEGORY = 'preguntas_frecuentes';
const MAX_ROWS = 1000;
const MAX_CONVERSATIONS = 3;

export type UnansweredReason = 'sin_dato' | 'bloqueada';

export interface UnansweredGroup {
  key: string;
  question: string;
  times: number;
  last_at: Date;
  reason: UnansweredReason;
  conversations: { id: string; name: string }[];
}

/** Verbos con los que se pregunta por lo mismo («¿tienen…?», «¿manejan…?»): no distinguen una pregunta de otra. */
const ASKING_WORDS = new Set(keywords('tienen tienes cuentan manejan ofrecen disponen existe pueden decirme dime oye disculpa pregunta'));

/** Estas sí distinguen una pregunta de otra («¿dónde es el curso?» y «¿cuándo es el curso?»), igual que las cifras. */
const DISTINCT_WORD = /^(?:donde|cuando|cuant[oa]s?|quien(?:es)?|como|where|when|who|how|.*\d.*)$/;

/** Llave de la pregunta: sus palabras con significado, sin orden. «¿Tienen estacionamiento?» y «hay estacionamiento» son la misma. */
export function questionKey(question: string): string {
  const distinct = normalize(question).split(/[^a-z0-9ñ]+/).filter((w) => DISTINCT_WORD.test(w));
  const words = [...new Set([...keywords(question), ...distinct])].filter((w) => !ASKING_WORDS.has(w)).sort();
  return (words.join(' ') || normalize(question)).slice(0, QUESTION_MAX);
}

/** La pregunta en un renglón, sin correos, teléfonos ni enlaces: la verá el equipo y puede quedar en la información. */
export function cleanQuestion(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, '…')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '…')
    .replace(/\+?\d(?:[\s().-]?\d){7,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, QUESTION_MAX)
    .trim();
}

/**
 * El título de lo que se enseña: siempre una pregunta. Así lo que solo dijo el cliente («me lo dejas en $500») no cuenta
 * como dato del negocio al revisar respuestas (ver knowledge-facts.ts).
 */
export function questionTitle(question: string): string {
  const clean = cleanQuestion(question);
  return /[?¿]/.test(clean) ? clean : `${clean.replace(/[\s.!]+$/, '').slice(0, QUESTION_MAX - 1)}?`;
}

/**
 * Qué anotar de un turno: la pregunta que resumió la IA o, si no la dio, lo que escribió el cliente. Una respuesta
 * bloqueada solo cuenta si el cliente preguntó algo (la IA también puede inventar al contestar un «gracias»).
 */
export function unansweredFrom(o: { infoNotFound: boolean; blocked: boolean; missingQuestion: string; customerText: string }): { question: string; reason: UnansweredReason } | null {
  if (!o.infoNotFound && !o.blocked) return null;
  const summarized = cleanQuestion(o.missingQuestion);
  if (!o.infoNotFound && !summarized && !/[?¿]/.test(o.customerText)) return null;
  const question = summarized || cleanQuestion(o.customerText);
  if (!/\p{L}/u.test(question)) return null;
  return { question, reason: o.blocked ? 'bloqueada' : 'sin_dato' };
}

export async function recordUnanswered(o: { messageId: number; chatbotId: string; conversationId: string; question: string; reason: UnansweredReason }): Promise<void> {
  await query(
    `INSERT INTO unanswered_questions (message_id, chatbot_id, conversation_id, question, question_key, reason)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (message_id) DO NOTHING`,
    [o.messageId, o.chatbotId, o.conversationId, o.question, questionKey(o.question), o.reason],
  );
}

/** Preguntas pendientes del agente, juntas por pregunta: primero la que más se repite. */
export async function listUnanswered(chatbotId: string): Promise<UnansweredGroup[]> {
  const rows = await query<{ question: string; question_key: string; reason: UnansweredReason; created_at: Date; conversation_id: string; name: string }>(
    `SELECT u.question, u.question_key, u.reason, u.created_at, u.conversation_id, COALESCE(NULLIF(ct.name, ''), NULLIF(ct.push_name, ''), '') AS name
       FROM unanswered_questions u JOIN conversations c ON c.id = u.conversation_id JOIN contacts ct ON ct.id = c.contact_id
      WHERE u.chatbot_id = $1 AND u.status = 'pendiente' AND u.created_at > now() - make_interval(days => $2)
      ORDER BY u.created_at DESC, u.message_id DESC LIMIT ${MAX_ROWS}`,
    [chatbotId, UNANSWERED_DAYS],
  );
  const groups = new Map<string, UnansweredGroup>();
  for (const r of rows) {
    const g = groups.get(r.question_key) ?? { key: r.question_key, question: r.question, times: 0, last_at: r.created_at, reason: r.reason, conversations: [] };
    const known = g.conversations.some((c) => c.id === r.conversation_id);
    groups.set(r.question_key, {
      ...g,
      // Se lee mejor la que está escrita como pregunta («¿Tienen gimnasio?» antes que «hola hay gimnasio»).
      question: g.question.includes('?') || !r.question.includes('?') ? g.question : r.question,
      times: g.times + 1,
      conversations: known || g.conversations.length >= MAX_CONVERSATIONS ? g.conversations : [...g.conversations, { id: r.conversation_id, name: r.name }],
    });
  }
  return [...groups.values()].sort((a, b) => b.times - a.times || b.last_at.getTime() - a.last_at.getTime());
}

/**
 * Enseña una respuesta: queda como pregunta frecuente del agente (si ya había una con ese mismo título, se actualiza) y
 * la pregunta deja de estar pendiente. `key`: la del grupo que se contestó, aunque se haya corregido el texto.
 */
export async function teachAnswer(chatbotId: string, o: { question: string; answer: string; key?: string }): Promise<{ item: KnowledgeItem; updated: boolean }> {
  const title = questionTitle(o.question);
  return withTransaction(async (client) => {
    // Dos personas enseñando lo mismo a la vez no dejan la pregunta duplicada.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`knowledge:${chatbotId}`]);
    const existing = (await client.query(
      `SELECT id FROM knowledge_items WHERE chatbot_id = $1 AND category = $2 AND lower(title) = lower($3) ORDER BY created_at LIMIT 1`,
      [chatbotId, FAQ_CATEGORY, title],
    )).rows[0] as { id: string } | undefined;
    const item = await store.upsertKnowledge(chatbotId, { ...(existing ? { id: existing.id } : {}), category: FAQ_CATEGORY, title, content: o.answer, active: true }, client);
    const keys = [...new Set([questionKey(cleanQuestion(o.question)), ...(o.key ? [o.key] : [])])];
    await client.query(
      `UPDATE unanswered_questions SET status = 'ensenada', knowledge_item_id = $3, resolved_at = now()
        WHERE chatbot_id = $1 AND question_key = ANY($2::text[]) AND status = 'pendiente'`,
      [chatbotId, keys, item.id],
    );
    return { item, updated: !!existing };
  });
}

/** «No hace falta contestarla»: deja de mostrarse (si la vuelven a hacer, aparece de nuevo). */
export async function dismissUnanswered(chatbotId: string, key: string): Promise<number> {
  const rows = await query(
    `UPDATE unanswered_questions SET status = 'descartada', resolved_at = now()
      WHERE chatbot_id = $1 AND question_key = $2 AND status = 'pendiente' RETURNING message_id`,
    [chatbotId, key],
  );
  return rows.length;
}
