import { z } from 'zod';
import type { AiProvider, CompletionResult } from '../ai/provider.js';
import type { BrandVoice } from '../brand-identity.js';
import { avoidedIn } from '../brand-words.js';
import { countEmojis, limitEmojis, stripEmojis } from '../engine/text.js';
import type { Chatbot } from '../types.js';

/**
 * Los lineamientos de una campaña de redes: la voz y los lineamientos de Identidad, las reglas del agente y lo que se
 * pidió para esta campaña. Primero se le dicen a la IA; después se revisa lo que escribió: con reglas fijas (palabras que
 * el negocio no usa, trato) y, si hay lineamientos escritos con sus palabras, con una segunda lectura.
 */
export interface CampaignGuide {
  formality: string; tone: string[]; emojis: Chatbot['personality']['emojis']; words_use: string[]; words_avoid: string[]; topics: string[];
  /** De la marca (Identidad): valen para todo. */
  brand: string;
  /** De esta campaña: si se contradicen con los de la marca, mandan estas. */
  campaign: string;
  spanish: boolean;
  /** Nombres propios, que no cuentan al revisar el trato («Tu Casa Inmobiliaria»). */
  names: string[];
}

export function guideOf(bot: Chatbot, voice: BrandVoice, campaign: string, names: string[]): CampaignGuide {
  const p = bot.personality;
  return {
    formality: voice.formality || p.formality, tone: voice.tone.length ? voice.tone : p.tone, emojis: p.emojis,
    words_use: voice.words_use, words_avoid: [...new Set([...voice.words_avoid, ...bot.rules.banned_phrases])], topics: bot.rules.forbidden_topics,
    brand: voice.guidelines, campaign, spanish: /^es/i.test(p.language), names: [...names, voice.name].filter(Boolean),
  };
}

const written = (g: CampaignGuide) => [g.brand && `Lineamientos de la marca:\n${g.brand}`, g.campaign && `Indicaciones de esta campaña (si se contradicen con lo demás, mandan estas):\n${g.campaign}`].filter(Boolean).join('\n\n');

/** Lo que el negocio pide, para quien escribe. */
export function guideText(g: CampaignGuide): string {
  const emojis = g.emojis === 'none' ? 'sin emojis' : g.emojis === 'few' ? 'como máximo un emoji por publicación' : 'emojis con moderación';
  return [
    `Trato: ${g.formality === 'usted' ? 'de usted' : g.formality === 'tu' ? 'de tú' : g.formality}. Tono: ${g.tone.join(', ')}. ${emojis}.`,
    g.words_use.length ? `Palabras propias de la marca (úsalas cuando queden naturales): ${g.words_use.join(', ')}.` : '',
    g.words_avoid.length ? `Palabras y frases que el negocio nunca usa: ${g.words_avoid.join(', ')}.` : '',
    written(g) ? `${written(g)}\nCúmplelos en text, short_text, title y visual. No son una fuente de precios ni de datos nuevos.` : '',
  ].filter(Boolean).join('\n');
}

export interface GuidedPost { number: number; text: string; short_text: string; title: string; visual: string }
const fields = (p: GuidedPost) => [p.text, p.short_text, p.title].filter(Boolean);

/** Los emojis se ajustan sin volver a escribir, salvo que los lineamientos digan otra cosa sobre ellos. */
export function withEmojis<T extends GuidedPost>(post: T, g: CampaignGuide): T {
  if (g.emojis === 'normal' || /emoji/i.test(`${g.brand} ${g.campaign}`)) return post;
  const fix = (s: string) => (!countEmojis(s) ? s : g.emojis === 'none' ? stripEmojis(s) : limitEmojis([s], 1)[0] ?? s);
  return { ...post, text: fix(post.text), short_text: fix(post.short_text), title: fix(post.title) };
}

const INFORMAL = /(?<![\p{L}\p{N}#@])(?:[Tt]ú|TÚ|[Tt]us?|TUS?|[Tt]e|TE|[Tt]i|[Cc]ontigo)(?![\p{L}\p{N}])/u;
const FORMAL = /(?<![\p{L}\p{N}#@])usted(?![\p{L}\p{N}])/iu;

/** Instrucciones sobre el trato: «háblales de tú», «tutea». «Fotos de tu producto» no lo es. */
const ADDRESS = /(?<!\p{L})(?:h[aá]bl|tr[aá]t|escr[ií]b|dir[ií][gj]|refi)\p{L}*\s+(?:\p{L}+\s+){0,3}(?:de|con)\s+(?:tú|tu|usted)(?!\p{L})(?!\s+\p{L}+(?:o|a|os|as)(?!\p{L}))|(?<!\p{L})tut[eé]/iu;

/** Lo que se ve con reglas fijas, sin IA. */
export function ruleProblems(post: GuidedPost, g: CampaignGuide): string[] {
  const text = fields(post).join('\n');
  const avoided = avoidedIn(text, g.words_avoid);
  const own = g.names.reduce((t, n) => t.split(n).join(' '), text);
  // Si las indicaciones hablan del trato, la segunda lectura decide: aquí no se sabe cuál pidieron.
  const askedOther = ADDRESS.test(`${g.brand} ${g.campaign}`);
  return [
    ...(avoided.length ? [`Usa palabras que tu negocio no usa: ${avoided.join(', ')}`] : []),
    ...(g.spanish && !askedOther && g.formality === 'usted' && INFORMAL.test(own) ? ['Habla de tú y tu negocio habla de usted'] : []),
    ...(g.spanish && !askedOther && g.formality === 'tu' && FORMAL.test(own) ? ['Habla de usted y tu negocio habla de tú'] : []),
  ];
}

const MAX_PROBLEMS = 3;
/** Lo que cabe en la respuesta: hasta tres problemas cortos por publicación. */
const reviewTokens = (posts: number) => 500 + posts * 300;
export const NOT_REVIEWED = 'No pudimos comprobar que cumpla tus lineamientos: léela antes de programarla';

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['posts'],
  properties: {
    posts: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['number', 'problems'],
        properties: {
          number: { type: 'integer', description: 'Número de la publicación' },
          problems: { type: 'array', items: { type: 'string' }, description: 'Cada lineamiento que no cumple, en una frase corta para el dueño del negocio. Vacío si los cumple todos' },
        },
      },
    },
  },
};
const Reviewed = z.object({ posts: z.array(z.object({ number: z.number().int(), problems: z.array(z.string().trim().transform((s) => [...s].slice(0, 200).join(''))).transform((x) => x.filter(Boolean).slice(0, MAX_PROBLEMS)) })) });

/**
 * Segunda lectura contra los lineamientos escritos por el negocio. Sin ellos no se llama a la IA. Una publicación que no
 * se pudo revisar lo dice, en lugar de darse por buena.
 */
export async function reviewGuidelines(
  ai: AiProvider, model: { model: string; fallback_models: string[] }, g: CampaignGuide, posts: GuidedPost[],
  o: { spent: (c: CompletionResult) => Promise<void>; failed: (e: unknown) => Promise<void> },
): Promise<Map<number, string[]>> {
  if (!written(g) || !posts.length) return new Map();
  let found = new Map<number, string[]>();
  const agreed = [
    `Trato y tono acordados (salvo que lo escrito abajo pida otro): ${g.formality === 'usted' ? 'de usted' : g.formality === 'tu' ? 'de tú' : g.formality}; ${g.tone.join(', ')}.`,
    g.topics.length ? `Temas de los que no se habla: ${g.topics.join(', ')}.` : '',
  ].filter(Boolean).join('\n');
  try {
    const completion = await ai.complete({
      ...model, temperature: 0, max_tokens: reviewTokens(posts.length),
      messages: [
        { role: 'system', content: [
          'Revisas publicaciones de redes sociales antes de que salgan. Dices cuáles no cumplen lo que pidió el negocio.',
          '- Marca solo incumplimientos claros de un lineamiento escrito, no tu gusto ni sugerencias.',
          '- Un lineamiento sobre toda la campaña («menciona una vez el taller») no se le exige a cada publicación.',
          '- «visual» describe la foto o el video: revísalo con los lineamientos de imagen.',
          '- Devuelve todas las publicaciones, con problems vacío en las que cumplen.',
        ].join('\n') },
        { role: 'user', content: `${agreed}\n\n${written(g)}\n\nPublicaciones:\n${JSON.stringify(posts.map(({ number, text, short_text, title, visual }) => ({ number, text, short_text, title, visual })))}` },
      ],
      json_schema: { name: 'campaign_guidelines', schema: SCHEMA },
    });
    await o.spent(completion);
    found = new Map(Reviewed.parse(JSON.parse(completion.content)).posts.map((p) => [p.number, p.problems]));
  } catch (e) {
    await o.failed(e);
  }
  return new Map(posts.map((p) => [p.number, found.get(p.number) ?? [NOT_REVIEWED]]));
}
