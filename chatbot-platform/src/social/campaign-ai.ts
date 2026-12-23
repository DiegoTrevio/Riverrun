import { z } from 'zod';
import { HttpError } from '../access.js';
import { accountAi } from '../ai/budget.js';
import type { AiProvider } from '../ai/provider.js';
import { getSettings } from '../automation/store.js';
import { config } from '../config.js';
import { unsupportedClaims } from '../engine/claims.js';
import { hoursText, selectKnowledge } from '../engine/context.js';
import { semanticKnowledge } from '../engine/knowledge.js';
import { FactCorpus } from '../engine/text.js';
import * as store from '../store/index.js';
import type { Chatbot } from '../types.js';

/**
 * Textos de una campaña de redes: cada publicación con un enfoque distinto, escrita con la información del negocio. Lo
 * que traiga y no esté ahí (un precio, un descuento, un horario, un enlace) se marca y una persona lo revisa antes de
 * programarla.
 */

/** Cada publicación cuenta algo distinto: la primera presenta, la última cierra y las de en medio siguen este orden. */
const OPENING = 'Presenta la propuesta: qué es, para quién y por qué ahora.';
const CLOSING = 'Cierra la campaña: recuerda la propuesta e invita a dar el paso hoy. Solo menciona una fecha límite si está en los datos de la campaña.';
const MIDDLE = [
  'Un beneficio concreto y cómo cambia el día del cliente.',
  'Responde una duda que suelen tener los clientes, con la información del negocio.',
  'Explica cómo comprar, reservar o empezar, paso a paso.',
  'Haz una pregunta sencilla para que la gente comente.',
  'Muestra un detalle que casi nadie nota.',
  'Describe para quién es ideal y para qué ocasión.',
  'Da un consejo útil relacionado, sin vender de más.',
  'Muestra a las personas o el trabajo que hay detrás.',
  'Da ideas de cómo usarlo o disfrutarlo.',
  'Recuerda la propuesta con otras palabras y un tono más directo.',
];
export const MAX_CAMPAIGN_POSTS = MIDDLE.length + 2;
export const anglesFor = (n: number): string[] => (n <= 1 ? [OPENING] : [OPENING, ...MIDDLE.slice(0, n - 2), CLOSING]);

/** Publicaciones por llamada: caben en el tope de respuesta de una cuenta con presupuesto de IA. */
const PER_CALL = 4;
const MAX_TOKENS = 2048;
/** Texto que cabe en las redes cortas (X sin plan de pago, Bluesky). */
const SHORT_MAX = 270;
const MAX_REVIEW = 10;

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['posts'],
  properties: {
    posts: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['number', 'text', 'short_text', 'title', 'visual'],
        properties: {
          number: { type: 'integer', description: 'Número de la publicación que se pidió' },
          text: { type: 'string', description: 'Texto de la publicación, de 40 a 100 palabras' },
          short_text: { type: 'string', description: `La misma idea en menos de ${SHORT_MAX} caracteres` },
          title: { type: 'string', description: 'Título de menos de 90 caracteres' },
          visual: { type: 'string', description: 'Qué debe mostrar la foto o el video, en una oración' },
        },
      },
    },
  },
};
const clip = (max: number) => z.string().default('').transform((s) => [...s.trim()].slice(0, max).join(''));
const ResultSchema = z.object({ posts: z.array(z.object({ number: z.number().int(), text: clip(2000), short_text: clip(1000), title: clip(100), visual: clip(300) })) });
type Written = z.infer<typeof ResultSchema>['posts'][number];

export interface CampaignBrief { name: string; goal: string; offer: string; starts_on: string; ends_on: string }
export interface CampaignPost { text: string; short_text: string; title: string; visual: string; review: string[] }

/** Un texto que cabe en `max` sin partir una palabra. */
export function fit(text: string, max: number): string {
  const chars = [...text.trim()];
  if (chars.length <= max) return chars.join('');
  const cut = chars.slice(0, max - 1).join('');
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), Math.floor(cut.length / 2))).trimEnd()}…`;
}

function systemPrompt(bot: Chatbot, networks: string[], knowledge: string, hours: string) {
  const p = bot.personality;
  const emojis = p.emojis === 'none' ? 'sin emojis' : p.emojis === 'few' ? 'como máximo un emoji por publicación' : 'emojis con moderación';
  return [
    `Escribes las publicaciones de redes sociales de ${bot.name} para ${networks.join(', ')}.`,
    p.prompt ? `Sobre el negocio y cómo habla:\n${p.prompt}` : '',
    `Idioma: ${p.language}. Trato: ${p.formality === 'usted' ? 'de usted' : 'de tú'}. Tono: ${p.tone.join(', ')}. ${emojis}.`,
    'Reglas:',
    '- Usa solo la información del negocio y los datos de la campaña. No inventes precios, descuentos, horarios, fechas, teléfonos, enlaces, testimonios, premios ni cifras. Si un dato no está, escribe sin él.',
    '- Cada publicación se entiende sola y dice algo distinto a las demás. La primera línea engancha; la última invita a una sola acción.',
    '- Frases cortas y naturales, sin mayúsculas sostenidas. De cero a tres etiquetas (#) al final.',
    '- short_text no es un recorte: es la misma idea escrita para una red de textos cortos.',
    bot.rules.forbidden_topics.length ? `- No hables de: ${bot.rules.forbidden_topics.join(', ')}.` : '',
    ...bot.rules.custom_rules.map((r) => `- ${r}`),
    knowledge ? `\nInformación del negocio:\n${knowledge}` : '\n(No hay información del negocio cargada: no des datos concretos.)',
    hours ? `\nHorario de atención:\n${hours}` : '',
  ].filter(Boolean).join('\n');
}

/** Lo que sabe el negocio sobre el tema de la campaña: su conocimiento y su horario. */
async function businessFacts(ai: AiProvider, bot: Chatbot, topic: string) {
  const items = await store.listKnowledge(bot.id, true);
  // Sin búsqueda por significado se elige por palabras, como en las conversaciones.
  const chosen = (await semanticKnowledge(bot, items, topic, ai).catch(() => null)) ?? selectKnowledge(items, topic, bot.ai.knowledge_char_budget);
  const st = await getSettings(bot.account_id);
  const hours = Object.values(st.business_hours).some((w) => w.length > 0) ? hoursText({ timezone: st.timezone, hours: st.business_hours, holidays: st.holidays, openNow: false }) : '';
  return { chosen, hours };
}

/** Escribe las `n` publicaciones, en su orden. Si la IA no entrega alguna, no se guarda una campaña a medias. */
export async function writeCampaign(ai: AiProvider, accountId: string, brief: CampaignBrief, n: number, networks: string[]): Promise<CampaignPost[]> {
  const bot = (await store.listChatbots(accountId)).find((b) => b.active);
  if (!bot) throw new HttpError(409, 'Crea un agente con la información de tu negocio para que la IA pueda escribir la campaña.');
  const topic = [brief.name, brief.goal, brief.offer].filter(Boolean).join('\n');
  const { chosen, hours } = await businessFacts(ai, bot, topic);
  const system = systemPrompt(bot, networks, chosen.map((k) => `### ${k.title}\n${k.content}`).join('\n\n'), hours);
  const data = [
    `Campaña: ${brief.name}`, `Objetivo: ${brief.goal}`,
    brief.offer ? `Oferta o mensaje principal: ${brief.offer}` : 'Sin oferta: no menciones descuentos ni promociones.',
    `Fechas: del ${brief.starts_on} al ${brief.ends_on}`,
  ].join('\n');

  const angles = anglesFor(n).map((angle, i) => ({ number: i + 1, angle }));
  const provider = accountAi(ai, accountId, bot.id, 'social_campaign');
  const writeBatch = async (batch: typeof angles): Promise<Written[]> => {
    const completion = await provider.complete({
      model: bot.ai.model || config.openai.defaultModel, fallback_models: bot.ai.fallback_models, temperature: 0.7, max_tokens: MAX_TOKENS,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: `${data}\n\nEscribe estas publicaciones de una campaña de ${n}:\n${batch.map((a) => `${a.number}. ${a.angle}`).join('\n')}` },
      ],
      json_schema: { name: 'social_campaign', schema: SCHEMA },
    });
    await store.insertAiRun({
      account_id: accountId, chatbot_id: bot.id, conversation_id: null, kind: 'social_campaign', model: completion.model,
      input_tokens: completion.usage.input_tokens, cached_tokens: completion.usage.cached_tokens, output_tokens: completion.usage.output_tokens,
      latency_ms: completion.latency_ms, cost_usd: completion.cost_usd,
    });
    try {
      return ResultSchema.parse(JSON.parse(completion.content)).posts;
    } catch {
      // Respuesta cortada o mal formada: abajo se nota que faltan publicaciones y se le dice a la persona.
      return [];
    }
  };
  const batches = Array.from({ length: Math.ceil(n / PER_CALL) }, (_, i) => angles.slice(i * PER_CALL, (i + 1) * PER_CALL));
  const written = new Map((await Promise.all(batches.map(writeBatch))).flat().filter((p) => p.text).map((p) => [p.number, p]));
  const posts = angles.map((a) => written.get(a.number)).filter((p): p is Written => !!p);
  if (posts.length !== n) throw new HttpError(502, 'La IA no terminó de escribir la campaña. Inténtalo de nuevo o pide menos publicaciones.');

  // Lo que el negocio escribió en la campaña (su oferta y sus fechas) también cuenta como información suya.
  const sources = [...chosen.map((k) => `${k.title}\n${k.content}`), bot.personality.prompt, bot.name, hours, topic, `${brief.starts_on} ${brief.ends_on}`];
  const trusted = new FactCorpus(sources);
  return posts.map((p) => {
    const review = [p.text, p.short_text, p.title].filter(Boolean).flatMap((t) => [...trusted.unverified(t, trusted), ...unsupportedClaims(t, sources)]);
    return { text: p.text, short_text: fit(p.short_text || p.text, SHORT_MAX), title: p.title, visual: p.visual, review: [...new Set(review)].slice(0, MAX_REVIEW) };
  });
}
