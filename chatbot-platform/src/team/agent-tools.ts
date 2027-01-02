/**
 * Lo propio del oficio de cada agente que un modelo no debe calcular a ojo: la muestra de chats de Calidad de chats, los
 * resultados de las publicaciones de Orgánico y los mínimos de una ganadora del Probador. Solo lee, sin IA y por cuenta.
 */
import { query, queryOne } from '../db.js';
import { adResults, STALE_HOURS } from '../ads/judge.js';
import { socialStats } from '../social/stats.js';
import { conversationStates } from './measure.js';

// --- Calidad de chats: qué chats calificar --------------------------------------------------------------------------

/** Mensajes del cliente para que un chat diga algo de cómo atiende el Vendedor. */
export const SAMPLE_MIN_MESSAGES = 2;
const SAMPLE_CANDIDATES = 80;
/** Un chat calificado no se vuelve a calificar en estos días. */
const REGRADE_DAYS = 30;

export interface SampleChat { conversacion_id: string; resultado: 'perdido' | 'sin venta' | 'vendido'; mensajes_cliente: number; mensajes_vendedor: number; paso_a_persona: boolean; ultimo_mensaje: Date }

/**
 * Chats recientes que atendió el Vendedor, ya quietos (1 hora sin mensajes) y sin calificar: primero los perdidos, luego
 * los que siguen sin venta y al final los vendidos. Sin texto de clientes: solo ids, cuentas y cómo terminaron.
 */
export async function chatSample(accountId: string, days: number, limit: number): Promise<{ chats: SampleChat[]; pendientes: string }> {
  const rows = await query<{ id: string; inn: number; bot: number; human: boolean; at: Date }>(
    `SELECT c.id::text AS id, m.inn, m.bot, (c.status = 'human' OR m.human > 0) AS human, c.last_message_at AS at
       FROM conversations c
       JOIN LATERAL (SELECT count(*) FILTER (WHERE sender = 'customer')::int AS inn, count(*) FILTER (WHERE sender = 'bot')::int AS bot,
                            count(*) FILTER (WHERE sender = 'human')::int AS human
                       FROM messages WHERE conversation_id = c.id) m ON true
      WHERE c.account_id = $1 AND c.last_message_at > now() - make_interval(days => $2) AND c.last_message_at < now() - interval '1 hour'
        AND m.inn >= $3 AND m.bot >= 1
        AND NOT EXISTS (SELECT 1 FROM team_tasks t WHERE t.account_id = $1 AND t.from_agent = 'calidad_chats' AND t.kind = 'calificacion_chats' AND t.created_at > now() - make_interval(days => $4)
                         AND t.payload->'calificadas' @> jsonb_build_array(jsonb_build_object('conversacion_id', c.id::text)))
      ORDER BY EXISTS (SELECT 1 FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
                         WHERE pc.conversation_id = c.id AND pc.account_id = $1 AND pc.closed_at IS NOT NULL
                           AND p.stages @> jsonb_build_array(jsonb_build_object('id', pc.stage_id, 'kind', 'lost'))) DESC,
               c.last_message_at DESC LIMIT $5`,
    [accountId, days, SAMPLE_MIN_MESSAGES, REGRADE_DAYS, SAMPLE_CANDIDATES],
  );
  const states = await conversationStates(accountId, rows.map((r) => r.id));
  const order = { perdido: 0, 'sin venta': 1, vendido: 2 } as const;
  const chats = rows.map((r): SampleChat => {
    const s = states.get(r.id);
    return {
      conversacion_id: r.id, resultado: s === 'won' ? 'vendido' : s === 'lost' ? 'perdido' : 'sin venta',
      mensajes_cliente: r.inn, mensajes_vendedor: r.bot, paso_a_persona: r.human, ultimo_mensaje: r.at,
    };
  }).sort((a, b) => order[a.resultado] - order[b.resultado]);
  return { chats: chats.slice(0, limit), pendientes: rows.length === SAMPLE_CANDIDATES ? `${SAMPLE_CANDIDATES} o más` : String(rows.length) };
}

// --- Orgánico: qué publicaciones funcionaron ------------------------------------------------------------------------

/** Una publicación «destaca» si la interacción del día en que salió es al menos esto por el promedio diario de esa red. */
export const STANDOUT_FACTOR = 1.5;
/** Días con cifras para que el promedio signifique algo. */
export const MIN_STAT_DAYS = 7;

const mean = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
const round = (n: number) => Math.round(n * 10) / 10;

/** Las redes del negocio con su interacción promedio y, por publicación, cómo le fue a esa red el día en que salió. */
export async function socialResults(accountId: string, days: number) {
  const [stats, posts] = await Promise.all([
    socialStats(accountId, days),
    query<{ id: string; social_account_id: string; text: string; day: string }>(
      `SELECT p.id::text, t.social_account_id::text, left(coalesce(t.text_override, p.text), 200) AS text,
              to_char(coalesce(t.published_at, p.published_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
         FROM social_publications p JOIN social_publication_targets t ON t.publication_id = p.id AND t.account_id = p.account_id
        WHERE p.account_id = $1 AND t.status = 'publicada' AND t.social_account_id IS NOT NULL
          AND coalesce(t.published_at, p.published_at) > now() - make_interval(days => $2)
        ORDER BY coalesce(t.published_at, p.published_at) DESC LIMIT 60`,
      [accountId, days],
    ),
  ]);
  const redes = stats.accounts.map((a) => {
    const measured = a.series.filter((s) => s.engagement !== null);
    return { id: a.id, red: a.platform, usuario: a.username, seguidores: a.followers, cambio_seguidores: a.followers_change, dias_con_cifras: measured.length, interaccion_promedio_diaria: measured.length ? round(mean(measured.map((s) => s.engagement!))) : null };
  });
  const publicaciones = posts.map((p) => {
    const account = stats.accounts.find((a) => a.id === p.social_account_id);
    const red = redes.find((r) => r.id === p.social_account_id);
    const value = account?.series.find((s) => s.day === p.day)?.engagement ?? null;
    const enough = !!red && red.dias_con_cifras >= MIN_STAT_DAYS && !!red.interaccion_promedio_diaria;
    const ratio = enough && value !== null ? value / red!.interaccion_promedio_diaria! : null;
    return {
      publicacion_id: p.id, red: red?.red ?? null, texto: p.text, dia: p.day, interaccion_del_dia: value,
      ...(ratio === null ? { comparacion: 'sin cifras suficientes' } : { veces_el_promedio: round(ratio), destaca: ratio >= STANDOUT_FACTOR }),
    };
  });
  return { hay_estadisticas: redes.some((r) => r.dias_con_cifras > 0), redes, publicaciones };
}

// --- Probador de creativos: cuándo hay ganadora ---------------------------------------------------------------------

/** Una diferencia de costo menor a esto (20 %) es empate. */
export const WINNER_MARGIN = 1.2;
const DEFAULT_MIN_CHATS = 10;
const DEFAULT_MIN_DAYS = 3;

export interface VariantStats { nombre: string; spend: number; chats: number; sales: number; days: number; fresh: boolean; currency: string }

/** Por qué todavía no hay ganadora (vacío: sí la hay). Pura, para probarla sin base. */
export function winnerProblem(winner: VariantStats, losers: VariantStats[], o: { metric: 'costo_por_chat' | 'costo_por_venta'; minChats: number; minDays: number }): string {
  const all = [winner, ...losers];
  const stale = all.find((v) => !v.fresh);
  if (stale) return `Las cifras de «${stale.nombre}» no están al día: espera a que Meta las actualice.`;
  if (new Set(all.map((v) => v.currency)).size > 1) return 'Las variantes gastan en monedas distintas: no se pueden comparar.';
  const young = all.find((v) => v.days < o.minDays);
  if (young) return `«${young.nombre}» lleva ${Math.floor(young.days)} días y el mínimo de la prueba es ${o.minDays}.`;
  const few = all.find((v) => v.chats < o.minChats);
  if (few) return `«${few.nombre}» tiene ${few.chats} chats y el mínimo de la prueba es ${o.minChats}.`;
  const cost = (v: VariantStats) => { const n = o.metric === 'costo_por_venta' ? v.sales : v.chats; return n > 0 ? v.spend / n : Infinity; };
  const w = cost(winner);
  const best = Math.min(...losers.map(cost));
  if (!Number.isFinite(w)) return `«${winner.nombre}» no tiene ventas: no se puede declarar ganadora por costo por venta.`;
  if (best < w * WINNER_MARGIN) return `La diferencia no llega al 20 % (${round(w)} contra ${round(best)}): es empate, sigue corriendo.`;
  return '';
}

/**
 * Revisa con las cifras reales la ganadora que declara el Probador, si dijo sus borradores (sin ellos, como en una prueba
 * que solo existe en Meta, no hay con qué comparar). Usa los mínimos con que se armó la prueba. Vacío: puede mandarla.
 */
export async function checkWinner(accountId: string, d: Record<string, unknown>): Promise<string> {
  const losers = Array.isArray(d.borradores_perdedores) ? d.borradores_perdedores.filter((x): x is string => typeof x === 'string') : [];
  if (typeof d.borrador_ganadora !== 'string' || !losers.length) return '';
  const results = new Map((await adResults(accountId, [d.borrador_ganadora, ...losers])).map((r) => [r.draft_id, r]));
  const stats = [d.borrador_ganadora, ...losers].map((id): VariantStats | null => {
    const r = results.get(id);
    if (!r) return null;
    const m = r.metrics;
    return { nombre: r.name, spend: m.spend, chats: m.chats, sales: m.sales, days: m.days, currency: m.currency, fresh: m.connection_active && m.has_campaign && m.sync_age_hours !== null && m.sync_age_hours <= STALE_HOURS };
  });
  if (stats.some((s) => !s)) return 'Alguno de esos anuncios no se ha publicado o lleva a una página web: no hay chats con que declarar ganadora.';
  const test = await queryOne<{ dias: string | null; chats: string | null }>(
    `SELECT payload->>'dias_minimos' AS dias, payload->>'chats_minimos' AS chats FROM team_tasks
      WHERE account_id = $1 AND from_agent = 'probador' AND kind = 'variantes' AND lower(trim(payload->>'prueba')) = lower(trim($2)) ORDER BY created_at DESC LIMIT 1`,
    [accountId, String(d.prueba ?? '')],
  );
  const [winner, ...rest] = stats as VariantStats[];
  return winnerProblem(winner, rest, {
    metric: d.metrica === 'costo_por_venta' ? 'costo_por_venta' : 'costo_por_chat',
    minChats: Number(test?.chats) || DEFAULT_MIN_CHATS, minDays: Number(test?.dias) || DEFAULT_MIN_DAYS,
  });
}
