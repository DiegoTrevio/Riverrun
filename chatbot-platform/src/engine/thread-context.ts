import type { ImageAsset, Message } from '../types.js';

/**
 * Lo que ayuda al asistente a no perder el hilo: a qué mensaje responde el cliente, cuánto tiempo pasó y si atendió
 * una persona.
 */

const HOUR = 3600_000;
/** Desde esta pausa se marca la fecha en el historial y se le dice a la IA que el cliente volvió. */
const LONG_GAP_HOURS = 6;
/** Una solicitud a medias se retoma si el cliente vuelve dentro de estos días; después empieza otra. */
export const RESUME_UNFINISHED_DAYS = 7;
/** Tope de mensajes sin resumir que recibe la IA cuando el resumen no se pudo poner al día. */
export const MAX_UNSUMMARIZED = 120;
const QUOTE_MAX = 300;

/** El mensaje al que el cliente respondió («Responder» en WhatsApp, Telegram, Messenger o Instagram). */
export interface QuotedMessage {
  text: string;
  /** Quién lo escribió. `otro`: no está en esta conversación (solo se conoce el texto que mandó la plataforma). */
  from: 'negocio' | 'cliente' | 'otro';
}

const oneLine = (s: string, max: number) => {
  const x = s.replace(/\s+/g, ' ').trim();
  return x.length > max ? `${x.slice(0, max)}…` : x;
};

/** Lo que se guarda en el mensaje del cliente sobre el mensaje al que responde. */
export function quotedMeta(found: (Pick<Message, 'content' | 'direction'> & { meta?: Record<string, unknown> }) | null, image: Pick<ImageAsset, 'name'> | null, fallback = ''): QuotedMessage | null {
  // Un archivo sin texto (el PDF de una cotización) se reconoce por su nombre.
  const file = image?.name || (typeof found?.meta?.file_name === 'string' ? found.meta.file_name : '');
  const own = found ? oneLine([file ? `[archivo: ${file}]` : '', found.content].filter(Boolean).join(' '), QUOTE_MAX) : '';
  if (found && own) return { text: own, from: found.direction === 'out' ? 'negocio' : 'cliente' };
  const text = oneLine(fallback, QUOTE_MAX);
  return text ? { text, from: 'otro' } : null;
}

/** El mensaje que citó el cliente, si se conoce. */
export function quotedOf(m: Pick<Message, 'meta'>): QuotedMessage | null {
  const q = m.meta?.quoted as QuotedMessage | undefined;
  return q && typeof q.text === 'string' && q.text ? q : null;
}

const QUOTED_LABEL: Record<QuotedMessage['from'], string> = { negocio: 'este mensaje tuyo', cliente: 'este mensaje suyo', otro: 'este mensaje' };

/** Renglón que antecede al mensaje del cliente cuando responde a otro. */
export function quotedLine(m: Message): string {
  const q = quotedOf(m);
  return q ? `[Responde a ${QUOTED_LABEL[q.from] ?? QUOTED_LABEL.otro}: «${q.text}»]\n` : '';
}

/** Opciones que el cliente vio como botones: sin ellas, «la segunda» no se entiende. */
export function buttonsLine(m: Message): string {
  const buttons = m.direction === 'out' && Array.isArray(m.meta?.buttons) ? (m.meta.buttons as { label?: unknown }[]) : [];
  const labels = buttons.map((b) => (typeof b?.label === 'string' ? b.label : '')).filter(Boolean);
  return labels.length ? `\n(opciones: ${labels.join(' · ')})` : '';
}

const at = (m: Message) => new Date(m.created_at).getTime();

/**
 * Mensajes del cliente que llevan su fecha en el historial: los que llegan después de una pausa larga y el primero si
 * la plática abarca más que eso. La fecha es fija (no «hace 3 días») para que el historial no cambie en cada turno.
 */
export function datedMessages(history: Message[]): Set<number> {
  const inbound = history.filter((m) => m.direction === 'in');
  const out = new Set<number>();
  for (const [i, m] of inbound.entries()) if (i > 0 && at(m) - at(inbound[i - 1]) >= LONG_GAP_HOURS * HOUR) out.add(m.id);
  if (out.size) out.add(inbound[0].id);
  return out;
}

/** «7 horas», «3 días». */
function span(ms: number): string {
  const hours = Math.round(ms / HOUR);
  if (hours < 24) return `${hours} horas`;
  const days = Math.round(hours / 24);
  return days === 1 ? '1 día' : `${days} días`;
}

/** Cómo retomar: el cliente volvió después de una pausa o lo último lo dijo una persona del equipo. */
export function resumeLines(history: Message[], pending: Message[], o: { newRequest: boolean }): string[] {
  const first = pending[0];
  if (!first) return [];
  const before = history.filter((m) => m.id < first.id && m.sender !== 'system');
  const last = before.at(-1);
  if (!last) return [];
  const lines: string[] = [];
  const gap = at(first) - at(last);
  if (gap >= LONG_GAP_HOURS * HOUR) {
    lines.push(
      `El cliente vuelve a escribir después de ${span(gap)}.${o.newRequest ? '' : ' Si sigue con lo mismo, retoma donde se quedaron con lo que ya dijo, sin empezar de cero; si pide otra cosa, atiende eso.'} «Hoy» o «mañana» en mensajes anteriores cuentan desde el día en que se escribieron: si ya pasó, confirma la fecha.`,
    );
  }
  if (before.filter((m) => m.direction === 'out').at(-1)?.sender === 'human') {
    lines.push('Lo último lo atendió una persona del equipo: sigue desde ahí, respeta lo que acordó con el cliente y no lo contradigas ni vuelvas a preguntar lo que ya le contestaron. Si en esa plática el cliente dio datos que faltan, guárdalos en save_data.');
  }
  return lines;
}
