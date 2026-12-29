import { z } from 'zod';
import { HttpError } from '../access.js';
import { accountAi } from '../ai/budget.js';
import type { AiProvider, CompletionResult } from '../ai/provider.js';
import { getSettings } from '../automation/store.js';
import { config } from '../config.js';
import { unsupportedClaims } from '../engine/claims.js';
import { hoursText } from '../engine/context.js';
import { selectKnowledge } from '../engine/knowledge-search.js';
import { semanticKnowledge } from '../engine/knowledge.js';
import { extractMoney, FactCorpus } from '../engine/text.js';
import { brandVoice } from '../brand-identity.js';
import { logEvent } from '../logs.js';
import * as store from '../store/index.js';
import { unbackedOffers } from './offer-checks.js';
import { guideOf, guideText, reviewGuidelines, ruleProblems, NOT_REVIEWED, withEmojis, type CampaignGuide } from './campaign-guidelines.js';
import { cleanPost, openingOf, placeholderIn, spokenDates, unbackedPromises } from './text-checks.js';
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
/** Cuántos datos sin respaldo se le señalan a la IA al pedirle que reescriba (a la persona se le muestran todos). */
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

type Fixes = Map<number, Omit<Written, 'number'> & { problems: string[] }>;
interface Checked { post: Written; rules: string[] }
export interface CampaignBrief { name: string; goal: string; offer: string; starts_on: string; ends_on: string; guidelines?: string }
/** `review`: datos sin respaldo. `rules`: lineamientos del negocio que no cumple, ya corregida una vez. */
export interface CampaignPost { text: string; short_text: string; title: string; visual: string; review: string[]; rules: string[] }
/** `avoid`: lo que inventó el primer intento y no debe repetir el segundo. */
interface Angle { number: number; angle: string; avoid?: string[] }

/** Un texto que cabe en `max` sin partir una palabra. */
export function fit(text: string, max: number): string {
  const chars = [...text.trim()];
  if (chars.length <= max) return chars.join('');
  const cut = chars.slice(0, max - 1).join('');
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), Math.floor(cut.length / 2))).trimEnd()}…`;
}

function systemPrompt(bot: Chatbot, guide: CampaignGuide, networks: string[], knowledge: string, hours: string) {
  const p = bot.personality;
  return [
    `Escribes las publicaciones de redes sociales de ${bot.name} para ${networks.join(', ')}.`,
    p.prompt ? `Sobre el negocio y cómo habla:\n${p.prompt}` : '',
    `Idioma: ${p.language}.\nLo que pide el negocio:\n${guideText(guide)}`,
    'Reglas:',
    '- Usa solo la información del negocio y los datos de la campaña. No inventes precios, descuentos, horarios, fechas, teléfonos, enlaces, testimonios, premios ni cifras. Si un dato no está, escribe sin él.',
    '- Cada publicación se entiende sola y dice algo distinto a las demás. La primera línea engancha; la última invita a una sola acción.',
    '- Frases cortas y naturales, sin mayúsculas sostenidas. De cero a tres etiquetas (#) al final.',
    '- Texto listo para publicar: sin negritas ni títulos con #, sin escribir el número de la publicación y sin espacios por llenar como [enlace] o [precio].',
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

/** Las publicaciones que sirven: con texto, sin espacios por llenar y (salvo en el último intento) sin empezar igual que otra. */
function usable(posts: Written[], kept: Map<number, Written>, o: { last?: boolean } = {}): Map<number, Written> {
  const out = new Map(kept);
  for (const raw of posts) {
    const post = { ...raw, text: cleanPost(raw.text), short_text: cleanPost(raw.short_text), title: cleanPost(raw.title) };
    if (!post.text || out.has(post.number) || [post.text, post.short_text, post.title].some(placeholderIn)) continue;
    if (!o.last && [...out.values()].some((x) => openingOf(x.text) === openingOf(post.text))) continue;
    out.set(post.number, post);
  }
  return out;
}

/** Los precios y las ofertas de un texto que el negocio no dio. Una cuenta explicada («$1,000 más IVA (16 %): $1,160») no es un precio inventado. */
const offersIn = (text: string, trusted: FactCorpus, sources: string[]) => [
  ...extractMoney(text).filter((m) => trusted.unverified(text, trusted).includes(m)), ...trusted.unsupportedOffers(text), ...unbackedOffers(text, sources),
];
const inventsOffer = (p: Written, trusted: FactCorpus, sources: string[]) => [p.text, p.short_text, p.title].some((t) => offersIn(t, trusted, sources).length > 0);

const longDate = (day: string) => new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));

/**
 * Escribe las `n` publicaciones, en su orden. Las que salen mal (cortadas, repetidas o con espacios por llenar) se piden
 * una vez más, solo esas; que dos empiecen parecido ya no detiene la campaña. Si aun así falta alguna, no se guarda a medias.
 */
export async function writeCampaign(ai: AiProvider, accountId: string, brief: CampaignBrief, n: number, networks: string[]): Promise<CampaignPost[]> {
  const bot = (await store.listChatbots(accountId)).find((b) => b.active);
  if (!bot) throw new HttpError(409, 'Crea un agente con la información de tu negocio para que la IA pueda escribir la campaña.');
  const topic = [brief.name, brief.goal, brief.offer].filter(Boolean).join('\n');
  const { chosen, hours } = await businessFacts(ai, bot, topic);
  const guidelines = (brief.guidelines ?? '').trim();
  const guide = guideOf(bot, await brandVoice(accountId), guidelines, [bot.name, brief.name]);
  const system = systemPrompt(bot, guide, networks, chosen.map((k) => `### ${k.title}\n${k.content}`).join('\n\n'), hours);
  const data = [
    `Campaña: ${brief.name}`, `Objetivo: ${brief.goal}`,
    brief.offer ? `Oferta o mensaje principal: ${brief.offer}` : 'Sin oferta: no menciones descuentos ni promociones.',
    `Fechas: del ${longDate(brief.starts_on)} al ${longDate(brief.ends_on)}`,
  ].join('\n');

  const angles = anglesFor(n).map((angle, i): Angle => ({ number: i + 1, angle }));
  const provider = accountAi(ai, accountId, bot.id, 'social_campaign');
  const plan = angles.map((a) => `- Publicación ${a.number}: ${a.angle}`).join('\n');
  const spent = async (completion: CompletionResult) => {
    await store.insertAiRun({
      account_id: accountId, chatbot_id: bot.id, conversation_id: null, kind: 'social_campaign', model: completion.model,
      input_tokens: completion.usage.input_tokens, cached_tokens: completion.usage.cached_tokens, output_tokens: completion.usage.output_tokens,
      latency_ms: completion.latency_ms, cost_usd: completion.cost_usd,
    });
  };
  /** `fixes`: las que no cumplieron los lineamientos, con lo que hay que corregir. */
  const writeBatch = async (batch: typeof angles, written: Written[], fixes?: Fixes): Promise<Written[]> => {
    const done = written.map((p) => `- ${fit(p.text.split('\n')[0], 120)}`).join('\n');
    const completion = await provider.complete({
      model: bot.ai.model || config.openai.defaultModel, fallback_models: bot.ai.fallback_models, temperature: 0.7, max_tokens: MAX_TOKENS,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: [
          data, `Plan completo de la campaña (para no repetir ideas):\n${plan}`,
          done ? `Ya están escritas y empiezan así; no las repitas:\n${done}` : '',
          `Escribe solo estas publicaciones de la campaña de ${n}:\n${batch.map((a) => `${a.number}. ${a.angle}${a.avoid?.length ? ` Sin decir ${a.avoid.join(', ')}: el negocio no ha dado ese dato.` : ''}`).join('\n')}`,
          fixes?.size ? `Ya habías escrito estas y no cumplen lo que pidió el negocio. Corrige esto y conserva lo demás:\n${JSON.stringify(batch.filter((a) => fixes.has(a.number)).map((a) => ({ number: a.number, ...fixes.get(a.number) })))}` : '',
        ].filter(Boolean).join('\n\n') },
      ],
      json_schema: { name: 'social_campaign', schema: SCHEMA },
    });
    await spent(completion);
    try {
      return ResultSchema.parse(JSON.parse(completion.content)).posts;
    } catch {
      // Respuesta cortada o mal formada: abajo se nota qué publicaciones faltan y se piden otra vez.
      return [];
    }
  };
  const writeAll = async (wanted: typeof angles, written: Written[], fixes?: Fixes) => {
    const batches = Array.from({ length: Math.ceil(wanted.length / PER_CALL) }, (_, i) => wanted.slice(i * PER_CALL, (i + 1) * PER_CALL));
    return (await Promise.all(batches.map((b) => writeBatch(b, written, fixes)))).flat();
  };
  let written = usable(await writeAll(angles, []), new Map());
  const missing = angles.filter((a) => !written.has(a.number));
  if (missing.length) written = usable(await writeAll(missing, [...written.values()]), written, { last: true });
  const complete = angles.map((a) => written.get(a.number)).filter((p): p is Written => !!p);
  if (complete.length !== n) throw new HttpError(502, 'La IA no terminó de escribir la campaña. Inténtalo de nuevo o pide menos publicaciones.');

  const model = { model: bot.ai.model || config.openai.defaultModel, fallback_models: bot.ai.fallback_models };
  const failed = async (e: unknown) => {
    await logEvent({ level: 'warn', source: 'system', message: `Campaña de redes: no se pudo revisar contra los lineamientos: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500), accountId });
  };
  const problemsOf = async (list: Written[]): Promise<Checked[]> => {
    const reviewed = await reviewGuidelines(provider, model, guide, list, { spent, failed });
    return list.map((post) => ({ post, rules: [...ruleProblems(post, guide), ...(reviewed.get(post.number) ?? [])] }));
  };
  // Lo que el negocio escribió en la campaña (su oferta y sus fechas) también cuenta como información suya. Los lineamientos no.
  const sources = [...chosen.map((k) => `${k.title}\n${k.content}`), bot.personality.prompt, bot.name, hours, topic, ...spokenDates(brief.starts_on), ...spokenDates(brief.ends_on)];
  const trusted = new FactCorpus(sources);
  const reviewOf = (p: Written) => [...new Set([p.text, p.short_text, p.title].filter(Boolean)
    .flatMap((t) => [...trusted.unverified(t, trusted), ...unbackedOffers(t, sources), ...unsupportedClaims(t, sources), ...unbackedPromises(t, sources)]))];

  // Lo que trae un precio o una oferta que el negocio no dio, o no sigue sus lineamientos, se escribe otra vez: una sola,
  // con todo lo que hay que corregir junto.
  const first = await problemsOf(complete.map((p) => withEmojis(p, guide)));
  const invented = new Set(first.filter((c) => inventsOffer(c.post, trusted, sources)).map((c) => c.post.number));
  const fixes: Fixes = new Map(first.filter((c) => c.rules.some((r) => r !== NOT_REVIEWED))
    .map(({ post, rules }) => [post.number, { text: post.text, short_text: post.short_text, title: post.title, visual: post.visual, problems: rules }]));
  const again = first.filter((c) => invented.has(c.post.number) || fixes.has(c.post.number));
  const second = new Map<number, Checked>();
  if (again.length) {
    const wanted = again.map(({ post }): Angle => ({ ...angles[post.number - 1], ...(invented.has(post.number) ? { avoid: reviewOf(post).slice(0, MAX_REVIEW) } : {}) }));
    // Si no se pudo reescribir, se conserva lo que ya había, con lo que no cumple a la vista.
    const written = await writeAll(wanted, first.filter((c) => !again.includes(c)).map((c) => c.post), fixes).catch(async (e: unknown) => { await failed(e); return [] as Written[]; });
    const rewritten = usable(written.filter((p) => again.some((c) => c.post.number === p.number)), new Map(), { last: true });
    for (const c of await problemsOf([...rewritten.values()].map((p) => withEmojis(p, guide)))) second.set(c.post.number, c);
  }
  /** Primero, que no invente: una con precio inventado solo se cambia por otra limpia. Después, que siga los lineamientos sin sumar datos dudosos. */
  const better = (now: Checked, next: Checked) => (invented.has(now.post.number)
    ? !reviewOf(next.post).length
    : next.rules.length <= now.rules.length && reviewOf(next.post).length <= reviewOf(now.post).length);
  return first.map((c) => {
    const next = second.get(c.post.number);
    const { post: p, rules } = next && better(c, next) ? next : c;
    // La idea de foto no se publica, pero un letrero con «50 %» acabaría dentro de la imagen.
    const visual = offersIn(p.visual, trusted, sources).length ? '' : p.visual;
    return { text: p.text, short_text: fit(p.short_text || p.text, SHORT_MAX), title: p.title, visual, review: reviewOf(p), rules };
  });
}
