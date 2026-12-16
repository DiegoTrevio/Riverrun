/**
 * Medir y calificar al equipo (etapa 2 de docs/equipo-de-agentes.md, pasos 1 y 2).
 *
 * 1. Anotar: cada decisión que se puede seguir queda en `team_decisions` (una sola vez por origen):
 *    - Auditor: cada decisión del revisor de campañas de pausar, seguir o escalar un anuncio (solo cuando cambia: un
 *      juicio igual al anterior es la misma decisión repetida, no una nueva).
 *    - Seguimiento: cada interesado sin cierre que recibió y anotó.
 *    - Probador de creativos: cada ganadora que declaró.
 *    - Calidad de chats: cada conversación que calificó (de `calificacion_chats.calificadas`).
 *    - Cualquier agente: cada propuesta que dejó para la aprobación del dueño (riesgo confirmar o con código).
 *    - Solo se anotan, sin medir (todavía no hay nada medible): el plan del Jefe, los briefs del Estratega, las piezas
 *      de Contenido, las campañas listas de Campaña, las revisiones que pide Orgánico, los hallazgos de Inventario,
 *      las variantes del Probador y los dictámenes del Revisor de marca.
 * 2. Medir: con reglas fijas (abajo, cada una con su ventana mínima), sin IA y sin escribirle a nadie. Lo que no se puede
 *    medir todavía queda vacío; nunca se inventa un resultado.
 * 3. Calificar: aciertos ÷ (aciertos + errores) de los últimos 30 días; con menos de 20 decisiones medidas, «sin datos
 *    suficientes».
 *
 * Lo corre el Auditor en su revisión de cada hora (anotar y medir) y el Entrenador en su turno diario (anotar, medir,
 * guardar la calificación del día y avisarle al Jefe de lo notable). Todo es de la cuenta: cada consulta va por `account_id`.
 */
import { query, queryOne } from '../db.js';
import { adResults, judge, judgeSettings, STALE_HOURS, type AdMetrics, type Verdict } from '../ads/judge.js';
import { CATALOG, ROLES, type Role } from './catalog.js';

/** Días de la calificación. */
export const SCORE_DAYS = 30;
/** Decisiones medidas (aciertos + errores) mínimas para mostrar un porcentaje. */
export const MIN_MEASURED = 20;
/** Una caída de más de estos puntos en un día se le avisa al Jefe. */
export const DROP_POINTS = 15;
/** Hasta cuántos días atrás se anotan decisiones (un poco más que la calificación, para medir las de la orilla). */
export const RECORD_DAYS = 35;
/** Lo más que se espera un resultado: pasado esto, lo que sigue sin resultado claro cuenta como neutral. */
export const GIVE_UP_DAYS = 30;
/** Ventana de la ganadora del Probador: días corriendo después de declararla. */
export const WINNER_DAYS = 7;
/** Con una diferencia de costo menor a esta (20 %), es empate (la misma regla que usa el Probador). */
export const TIE_FACTOR = 1.2;
/** Ventana de un chat calificado: días para ver si terminó en venta. */
export const CHAT_DAYS = 14;
/** Una calificación desde esta nota es «buena»; por debajo de BAD_GRADE (o reprobada), «mala». */
export const GOOD_GRADE = 70;
export const BAD_GRADE = 50;
/** Ventana de una propuesta aprobada: días para ver si algo medido después la contradice. */
export const PROPOSAL_DAYS = 7;
/** Decisiones que se miden por pasada. */
const MEASURE_PER_PASS = 500;

export type Outcome = 'acierto' | 'error' | 'neutral';
/** Solo cifras, ids y valores de listas cerradas (nunca texto de chats, correos o tareas). */
export type Evidence = Record<string, number | string | boolean | null | string[]>;
export interface Measured { outcome: Outcome; rule: string; by: string; evidence: Evidence }

const DAY = 86400_000;
const days = (from: Date, to: Date) => (to.getTime() - new Date(from).getTime()) / DAY;
const round2 = (n: number) => Math.round(n * 100) / 100;
const neutral = (rule: string, by = 'regla', evidence: Evidence = {}): Measured => ({ outcome: 'neutral', rule, by, evidence });

// --- Reglas de medición (puras) ------------------------------------------------------------------------------------

/**
 * Decisión del revisor de campañas (Auditor) sobre un anuncio. Ventana: los días mínimos del revisor (`min_days`, los
 * mismos que espera antes de juzgar un anuncio nuevo). Después se vuelve a juzgar el anuncio con sus cifras de ahora y
 * las mismas metas del negocio (src/ads/judge.ts), y se compara:
 *  - Sin gasto nuevo desde la decisión (se pausó o se apagó): no hay con qué medir → neutral «sin_cifras_nuevas».
 *  - El juicio de ahora es «esperar» (datos viejos, sin meta): todavía no se sabe; a los 30 días, neutral.
 *  - Dijo pausar y ahora también diría pausar → acierto. Dijo pausar y ahora diría seguir o escalar → error.
 *  - Dijo seguir o escalar y ahora diría seguir o escalar → acierto. Ahora diría pausar → error.
 *  - Ahora diría vigilar o revisar: si llegaron ventas registradas de ese anuncio después de la decisión, cuentan
 *    (las ventas que anota el Vendedor con su anuncio): con seguir/escalar es acierto «vendio»; con pausar, error
 *    «vendio_despues». Sin ventas nuevas, neutral.
 */
export function measureAd(o: {
  verdict: Verdict; ageDays: number; minDays: number;
  before: { spend: number; chats: number; sales: number };
  now: { metrics: AdMetrics; verdict: Verdict } | null;
  salesAfter: number;
}): Measured | null {
  if (o.ageDays < o.minDays) return null;
  if (!o.now) return o.ageDays >= GIVE_UP_DAYS ? neutral('sin_anuncio') : null;
  const m = o.now.metrics;
  const evidence: Evidence = {
    gasto_antes: round2(o.before.spend), gasto_ahora: round2(m.spend), chats_antes: o.before.chats, chats_ahora: m.chats,
    ventas_antes: o.before.sales, ventas_ahora: m.sales, ventas_registradas_despues: o.salesAfter, veredicto_ahora: o.now.verdict,
  };
  if (m.spend <= o.before.spend + 0.005) return neutral('sin_cifras_nuevas', 'auditor', evidence);
  const later = o.now.verdict;
  if (later === 'esperar') return o.ageDays >= GIVE_UP_DAYS ? neutral('sin_juicio', 'auditor', evidence) : null;
  const kept = later === 'seguir' || later === 'escalar';
  const out = (outcome: Outcome, rule: string): Measured => ({ outcome, rule, by: 'auditor', evidence });
  if (o.verdict === 'pausar') {
    if (later === 'pausar') return out('acierto', 'sigue_mal');
    if (kept) return out('error', 'mejoro');
    return o.salesAfter > 0 ? out('error', 'vendio_despues') : out('neutral', 'sin_resultado_claro');
  }
  if (kept) return out('acierto', 'sigue_bien');
  if (later === 'pausar') return out('error', 'empeoro');
  return o.salesAfter > 0 ? out('acierto', 'vendio') : out('neutral', 'sin_resultado_claro');
}

export type CardState = 'won' | 'lost' | 'open';

/**
 * Interesado sin cierre que anotó Seguimiento (se lo pasó el Vendedor). Sin ventana para lo que ya se cerró:
 *  - La tarjeta llegó a «ganado» → acierto (lo midió el Vendedor, que anota las ventas).
 *  - La tarjeta llegó a «perdido» → error.
 *  - Sigue abierta a los 30 días → neutral. La tarjeta ya no existe → neutral.
 */
export function measureLead(o: { state: CardState | null; ageDays: number }): Measured | null {
  if (o.state === 'won') return { outcome: 'acierto', rule: 'cerro', by: 'vendedor', evidence: { estado_tarjeta: 'ganado' } };
  if (o.state === 'lost') return { outcome: 'error', rule: 'perdido', by: 'regla', evidence: { estado_tarjeta: 'perdido' } };
  if (o.state === null) return neutral('sin_tarjeta');
  return o.ageDays >= GIVE_UP_DAYS ? neutral('sigue_abierto', 'regla', { estado_tarjeta: 'abierto' }) : null;
}

export interface VariantNumbers { spend: number; chats: number; sales: number; fresh: boolean }

/**
 * Ganadora del Probador de creativos. Ventana: 7 días después de declararla. Con las cifras de 30 días de cada borrador
 * (frescas: conexión activa y traídas en las últimas STALE_HOURS horas), el costo por chat (o por venta, según la
 * métrica de la prueba) de la ganadora contra la mejor perdedora:
 *  - igual o menor → acierto; más de 20 % mayor → error; en medio → neutral «empate».
 *  - Sin borradores en la ganadora → neutral. Sin cifras frescas → se espera; a los 30 días, neutral.
 *  - Ninguna variante tiene chats (o ventas) → neutral «sin_resultados».
 */
export function measureWinner(o: {
  ageDays: number; metric: 'costo_por_chat' | 'costo_por_venta';
  winner: VariantNumbers | null; losers: (VariantNumbers | null)[]; hasDrafts: boolean;
}): Measured | null {
  if (o.ageDays < WINNER_DAYS) return null;
  if (!o.hasDrafts) return neutral('sin_borradores');
  const all = [o.winner, ...o.losers];
  if (!o.winner || !o.losers.length || all.some((v) => !v || !v.fresh)) return o.ageDays >= GIVE_UP_DAYS ? neutral('sin_cifras') : null;
  const cost = (v: VariantNumbers) => {
    const n = o.metric === 'costo_por_venta' ? v.sales : v.chats;
    return n > 0 ? v.spend / n : Infinity;
  };
  const w = cost(o.winner);
  const best = Math.min(...o.losers.map((l) => cost(l!)));
  const evidence: Evidence = { metrica: o.metric, costo_ganadora: Number.isFinite(w) ? round2(w) : null, costo_mejor_perdedora: Number.isFinite(best) ? round2(best) : null };
  if (!Number.isFinite(w) && !Number.isFinite(best)) return neutral('sin_resultados', 'auditor', evidence);
  if (w <= best) return { outcome: 'acierto', rule: 'siguio_ganando', by: 'auditor', evidence };
  if (w > best * TIE_FACTOR) return { outcome: 'error', rule: 'perdio', by: 'auditor', evidence };
  return neutral('empate', 'auditor', evidence);
}

/**
 * Chat calificado por Calidad de chats contra cómo terminó (lo anota el Vendedor: tarjeta en «ganado» o venta anotada).
 * Mala = reprobada o nota < 50; buena = nota ≥ 70 sin reprobar. Ventana: 14 días para lo que sigue abierto.
 *  - Mala y vendió → error. Buena y vendió → acierto. Buena y se perdió → error. Mala y se perdió → acierto.
 *  - A los 14 días sin venta: mala → acierto; buena → neutral. Nota en medio (50–69) → neutral.
 */
export function measureChatGrade(o: { grade: number; failed: boolean; state: CardState | null; ageDays: number }): Measured | null {
  const bad = o.failed || o.grade < BAD_GRADE;
  const good = !bad && o.grade >= GOOD_GRADE;
  const evidence: Evidence = { calificacion: o.grade, reprobada: o.failed, estado_tarjeta: o.state === 'won' ? 'ganado' : o.state === 'lost' ? 'perdido' : o.state ? 'abierto' : null };
  const out = (outcome: Outcome, rule: string): Measured => ({ outcome, rule, by: 'vendedor', evidence });
  if (o.state === 'won') return bad ? out('error', 'mala_y_vendio') : good ? out('acierto', 'buena_y_vendio') : out('neutral', 'nota_media');
  if (o.state === 'lost') return bad ? out('acierto', 'mala_y_perdio') : good ? out('error', 'buena_y_perdio') : out('neutral', 'nota_media');
  if (o.ageDays < CHAT_DAYS) return null;
  return bad ? out('acierto', 'mala_sin_venta') : out('neutral', good ? 'buena_sin_venta' : 'nota_media');
}

export type ProposalStatus = 'proposed' | 'executing' | 'done' | 'failed' | 'declined' | 'expired' | 'undoing' | 'undone' | 'unknown';

/**
 * Propuesta de un agente al dueño (lo que espera su aprobación). El dueño es quien mide:
 *  - Rechazada → error.
 *  - Aprobada: después de 7 días, acierto, salvo que algo medido después la contradiga (hoy: una pausa de anuncio
 *    aprobada y el revisor de campañas, después, decidió seguir o escalar ese anuncio) → neutral «contradicha».
 *  - Caducó, falló, se deshizo o quedó en duda → neutral (el dueño no dio un veredicto claro). Pendiente → vacío.
 */
export function measureProposal(o: { status: ProposalStatus | null; ageDays: number; contradicted: boolean }): Measured | null {
  if (o.status === 'declined') return { outcome: 'error', rule: 'rechazada', by: 'dueno', evidence: { estado: 'rechazada' } };
  if (o.status === 'done') {
    if (o.contradicted) return neutral('contradicha', 'regla', { estado: 'aprobada' });
    return o.ageDays >= PROPOSAL_DAYS ? { outcome: 'acierto', rule: 'aprobada', by: 'dueno', evidence: { estado: 'aprobada' } } : null;
  }
  if (o.status === null) return neutral('sin_propuesta');
  if (o.status === 'failed' || o.status === 'expired' || o.status === 'undone' || o.status === 'unknown') return neutral('sin_veredicto', 'regla', { estado: o.status });
  return null;
}

// --- Calificación ----------------------------------------------------------------------------------------------------

export interface Score {
  aciertos: number; errores: number; neutrales: number; pendientes: number;
  /** aciertos + errores. */
  medidas: number;
  /** Porcentaje de aciertos (0–100, un decimal); vacío sin datos suficientes. */
  rate: number | null;
  enough: boolean;
}

/** aciertos ÷ (aciertos + errores); los neutrales y las pendientes no cuentan. Con menos de MIN_MEASURED, sin porcentaje. */
export function scoreFrom(c: { aciertos: number; errores: number; neutrales?: number; pendientes?: number }): Score {
  const medidas = c.aciertos + c.errores;
  const enough = medidas >= MIN_MEASURED;
  return {
    aciertos: c.aciertos, errores: c.errores, neutrales: c.neutrales ?? 0, pendientes: c.pendientes ?? 0, medidas,
    rate: enough ? Math.round((c.aciertos / medidas) * 1000) / 10 : null, enough,
  };
}

/** La calificación de cada agente en los 30 días hasta `now` (todos los agentes, aunque no tengan decisiones). */
export async function agentScores(accountId: string, now = new Date()): Promise<Map<Role, Score>> {
  const rows = await query<{ role: string; a: number; e: number; n: number; p: number }>(
    `SELECT role, count(*) FILTER (WHERE outcome = 'acierto')::int AS a, count(*) FILTER (WHERE outcome = 'error')::int AS e,
            count(*) FILTER (WHERE outcome = 'neutral')::int AS n, count(*) FILTER (WHERE outcome IS NULL)::int AS p
       FROM team_decisions WHERE account_id = $1 AND made_at > $2::timestamptz - make_interval(days => $3) AND made_at <= $2
      GROUP BY role`,
    [accountId, now, SCORE_DAYS],
  );
  const by = new Map(rows.map((r) => [r.role, r]));
  return new Map(ROLES.map((role) => {
    const r = by.get(role);
    return [role, scoreFrom({ aciertos: r?.a ?? 0, errores: r?.e ?? 0, neutrales: r?.n ?? 0, pendientes: r?.p ?? 0 })];
  }));
}

/** Guarda la foto del día (en la zona del negocio) de cada agente con decisiones; la vuelve a escribir si ya existía. */
export async function saveScores(accountId: string, now: Date, timezone: string): Promise<Map<Role, Score>> {
  const scores = await agentScores(accountId, now);
  for (const [role, s] of scores) {
    if (!s.medidas && !s.neutrales && !s.pendientes) continue;
    await query(
      `INSERT INTO team_scores (account_id, role, day, aciertos, errores, neutrales, pendientes, rate, computed_at)
       VALUES ($1, $2, ($3::timestamptz AT TIME ZONE $4)::date, $5, $6, $7, $8, $9, now())
       ON CONFLICT (account_id, role, day) DO UPDATE SET aciertos = excluded.aciertos, errores = excluded.errores, neutrales = excluded.neutrales,
         pendientes = excluded.pendientes, rate = excluded.rate, computed_at = now()`,
      [accountId, role, now, timezone, s.aciertos, s.errores, s.neutrales, s.pendientes, s.rate],
    );
  }
  return scores;
}

/** Agentes que bajaron más de DROP_POINTS contra su foto anterior (las dos con datos suficientes). */
export async function scoreDrops(accountId: string, now: Date, timezone: string): Promise<{ role: Role; antes: number; ahora: number }[]> {
  const rows = await query<{ role: string; now_rate: string; prev_rate: string }>(
    `SELECT t.role, t.rate::text AS now_rate, p.rate::text AS prev_rate
       FROM team_scores t
       JOIN LATERAL (SELECT rate FROM team_scores p WHERE p.account_id = t.account_id AND p.role = t.role AND p.day < t.day ORDER BY p.day DESC LIMIT 1) p ON true
      WHERE t.account_id = $1 AND t.day = ($2::timestamptz AT TIME ZONE $3)::date AND t.rate IS NOT NULL AND p.rate IS NOT NULL
        AND p.rate - t.rate > $4`,
    [accountId, now, timezone, DROP_POINTS],
  );
  return rows.filter((r) => (ROLES as readonly string[]).includes(r.role)).map((r) => ({ role: r.role as Role, antes: Number(r.prev_rate), ahora: Number(r.now_rate) }));
}

// --- Anotar ----------------------------------------------------------------------------------------------------------

/** Lo que solo se anota (sin medir): quién lo manda y de qué tipo. */
const RECORD_ONLY: [Role, string][] = [
  ['jefe', 'plan'], ['estratega', 'brief_creativo'], ['contenido', 'pieza_lista'], ['campana', 'campana_lista'],
  ['organico', 'revision_marca'], ['inventario_precios', 'hallazgo'], ['probador', 'variantes'],
];

/** El turno del agente en el que se tomó la decisión (si lo hubo). */
const RUN_OF = (role: string, at: string) => `(SELECT r.id FROM team_runs r WHERE r.account_id = $1 AND r.role = ${role}
  AND r.started_at <= ${at} AND coalesce(r.finished_at, 'infinity'::timestamptz) >= ${at} - interval '1 second' ORDER BY r.started_at DESC LIMIT 1)`;

/** Anota las decisiones nuevas de los últimos RECORD_DAYS días hasta `now`. Se puede repetir: no duplica. Devuelve las nuevas. */
export async function recordDecisions(accountId: string, now = new Date()): Promise<number> {
  const params = [accountId, now, RECORD_DAYS];
  const since = `$2::timestamptz - make_interval(days => $3)`;
  const insert = `INSERT INTO team_decisions (account_id, role, run_id, source, source_id, kind, summary, target_kind, target_id, made_at, evidence)`;
  const results = await Promise.all([
    // Auditor: decisiones del revisor de campañas (pausar, seguir, escalar) cuando cambian respecto del juicio anterior.
    query(
      `${insert}
       SELECT x.account_id, 'auditor', NULL, 'juicio_anuncio', x.id::text, 'anuncio_' || x.verdict,
              left('Revisor de campañas: ' || x.verdict || ' «' || coalesce(nullif(d.name, ''), 'anuncio sin nombre') || '»', 200),
              'anuncio', x.draft_id::text, x.decided_at,
              jsonb_strip_nulls(jsonb_build_object('gasto', x.metrics->'spend', 'chats', x.metrics->'chats', 'ventas', x.metrics->'sales',
                'costo_por_chat', x.metrics->'cost_per_chat', 'regla_revisor', x.rule))
         FROM (
           SELECT j.*, lag(j.verdict) OVER (PARTITION BY j.draft_id ORDER BY j.decided_at, j.id) AS prev
             FROM ad_judgments j WHERE j.account_id = $1 AND j.decided_at > ${since} - interval '10 days' AND j.decided_at <= $2
         ) x
         JOIN ad_whatsapp_drafts d ON d.id = x.draft_id AND d.account_id = x.account_id
        WHERE x.verdict IN ('pausar', 'seguir', 'escalar') AND (x.prev IS NULL OR x.prev <> x.verdict) AND x.decided_at > ${since}
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      params,
    ),
    // Seguimiento: los interesados sin cierre que anotó.
    query(
      `${insert}
       SELECT t.account_id, 'seguimiento', ${RUN_OF(`'seguimiento'`, 't.finished_at')}, 'tarea', t.id::text, 'seguir_interesado',
              left('Interesado sin cierre: tarjeta #' || (t.payload->>'tarjeta_id'), 200), 'tarjeta', t.payload->>'tarjeta_id', t.finished_at,
              jsonb_strip_nulls(jsonb_build_object('dias_sin_movimiento', t.payload->'dias_sin_movimiento', 'valor', t.payload->'valor'))
         FROM team_tasks t
        WHERE t.account_id = $1 AND t.to_agent = 'seguimiento' AND t.kind = 'interesado_sin_cierre' AND t.status = 'done'
          AND t.finished_at > ${since} AND t.finished_at <= $2 AND t.payload->>'tarjeta_id' ~ '^\\d{1,18}$'
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      params,
    ),
    // Probador de creativos: cada ganadora que declaró (con sus borradores, si los dio).
    query(
      `${insert}
       SELECT t.account_id, 'probador', ${RUN_OF(`'probador'`, 't.created_at')}, 'tarea', t.id::text, 'ganadora', left('Ganadora: ' || t.title, 200),
              CASE WHEN t.payload ? 'borrador_ganadora' THEN 'anuncio' ELSE 'tarea' END,
              coalesce(t.payload->>'borrador_ganadora', t.id::text), t.created_at,
              jsonb_strip_nulls(jsonb_build_object('borrador_ganadora', t.payload->'borrador_ganadora',
                'borradores_perdedores', coalesce(t.payload->'borradores_perdedores', '[]'::jsonb), 'metrica', coalesce(t.payload->>'metrica', 'costo_por_chat')))
         FROM team_tasks t
        WHERE t.account_id = $1 AND t.from_agent = 'probador' AND t.kind = 'ganadora' AND t.status <> 'cancelled'
          AND t.created_at > ${since} AND t.created_at <= $2
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      params,
    ),
    // Calidad de chats: cada conversación calificada (solo su id y su nota).
    query(
      `${insert}
       SELECT t.account_id, 'calidad_chats', ${RUN_OF(`'calidad_chats'`, 't.created_at')}, 'chat_calificado', t.id::text || ':' || (c->>'conversacion_id'),
              'calificar_chat', 'Calificó una conversación', 'conversacion', c->>'conversacion_id', t.created_at,
              jsonb_build_object('calificacion', (c->>'calificacion')::numeric, 'reprobada', coalesce((c->>'reprobada')::boolean, false))
         FROM team_tasks t, jsonb_array_elements(CASE WHEN jsonb_typeof(t.payload->'calificadas') = 'array' THEN t.payload->'calificadas' ELSE '[]'::jsonb END) c
        WHERE t.account_id = $1 AND t.from_agent = 'calidad_chats' AND t.kind = 'calificacion_chats' AND t.status <> 'cancelled'
          AND t.created_at > ${since} AND t.created_at <= $2
          AND c->>'conversacion_id' ~* '^[0-9a-f-]{36}$' AND (c->>'calificacion') ~ '^\\d+(\\.\\d+)?$'
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      params,
    ),
    // Propuestas de cualquier agente al dueño (lo que pide su aprobación).
    query(
      `${insert}
       SELECT a.account_id, substr(tu.model, 6), ${RUN_OF('substr(tu.model, 6)', 'a.created_at')}, 'propuesta', a.id::text, 'propuesta',
              left('Propuso: ' || a.tool, 200), 'accion', a.id::text, a.created_at,
              jsonb_strip_nulls(jsonb_build_object('herramienta', a.tool,
                'borrador_id', CASE WHEN a.tool = 'pausar_anuncio_whatsapp' AND a.args->>'anuncio_id' ~* '^[0-9a-f-]{36}$' THEN a.args->>'anuncio_id' END))
         FROM copilot_actions a
         JOIN copilot_turns tu ON tu.id = a.turn_id AND tu.account_id = a.account_id
        WHERE a.account_id = $1 AND tu.origin = 'team' AND tu.model ~ '^team:[a-z_]{2,40}$' AND a.risk IN ('confirm', 'code')
          AND a.created_at > ${since} AND a.created_at <= $2
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      params,
    ),
    // Solo se anotan: lo que mandan (todavía no hay con qué medirlo).
    query(
      `${insert}
       SELECT t.account_id, t.from_agent, ${RUN_OF('t.from_agent', 't.created_at')}, 'tarea', t.id::text, t.kind, left(t.title, 200), 'tarea', t.id::text, t.created_at,
              jsonb_build_object('estado', t.status)
         FROM team_tasks t
         JOIN unnest($4::text[], $5::text[]) AS k(role, kind) ON k.role = t.from_agent AND k.kind = t.kind
        WHERE t.account_id = $1 AND t.status <> 'cancelled' AND t.created_at > ${since} AND t.created_at <= $2
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      [...params, RECORD_ONLY.map((r) => r[0]), RECORD_ONLY.map((r) => r[1])],
    ),
    // Revisor de marca: cada dictamen que entregó.
    query(
      `${insert}
       SELECT t.account_id, 'revisor_marca', ${RUN_OF(`'revisor_marca'`, 't.finished_at')}, 'tarea', t.id::text || ':dictamen', 'dictamen',
              left('Dictamen: ' || t.title, 200), 'tarea', t.id::text, t.finished_at,
              jsonb_strip_nulls(jsonb_build_object('dictamen', CASE WHEN t.result->>'dictamen' IN ('aprobado', 'cambios', 'bloquear') THEN t.result->>'dictamen' END))
         FROM team_tasks t
        WHERE t.account_id = $1 AND t.to_agent = 'revisor_marca' AND t.kind = 'revision_marca' AND t.status = 'done'
          AND t.finished_at > ${since} AND t.finished_at <= $2
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      params,
    ),
  ]);
  return results.reduce((n, r) => n + r.length, 0);
}

// --- Medir -----------------------------------------------------------------------------------------------------------

interface Pending {
  id: string; role: string; source: string; kind: string; target_kind: string | null; target_id: string | null; made_at: Date; evidence: Record<string, any>;
}

const WON_STAGE = `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.stages) = 'array' THEN p.stages ELSE '[]'::jsonb END) s
                             WHERE s->>'id' = pc.stage_id AND s->>'kind' = 'won')`;
const LOST_STAGE = WON_STAGE.replace(`'won'`, `'lost'`);

/** Cómo está cada tarjeta (por id): ganada (o con venta anotada), perdida o abierta. Las que no existen no vienen. */
async function cardStates(accountId: string, ids: string[]): Promise<Map<string, CardState>> {
  if (!ids.length) return new Map();
  const rows = await query<{ id: string; state: CardState }>(
    `SELECT pc.id::text AS id,
            CASE WHEN ${WON_STAGE} OR EXISTS (SELECT 1 FROM team_sales ts WHERE ts.card_id = pc.id AND ts.account_id = $1) THEN 'won'
                 WHEN ${LOST_STAGE} THEN 'lost' ELSE 'open' END AS state
       FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
      WHERE pc.account_id = $1 AND pc.id = ANY($2::bigint[])`,
    [accountId, ids],
  );
  return new Map(rows.map((r) => [r.id, r.state]));
}

/** Cómo terminó cada conversación: vendió (alguna tarjeta ganada o venta anotada), se perdió, o sigue abierta / sin tarjeta. */
async function conversationStates(accountId: string, ids: string[]): Promise<Map<string, CardState>> {
  if (!ids.length) return new Map();
  const rows = await query<{ id: string; won: boolean; lost: boolean }>(
    `SELECT c.id::text AS id,
            EXISTS (SELECT 1 FROM team_sales ts WHERE ts.account_id = $1 AND ts.conversation_id = c.id)
              OR EXISTS (SELECT 1 FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
                          WHERE pc.account_id = $1 AND pc.conversation_id = c.id AND ${WON_STAGE}) AS won,
            EXISTS (SELECT 1 FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
                     WHERE pc.account_id = $1 AND pc.conversation_id = c.id AND ${LOST_STAGE}) AS lost
       FROM conversations c WHERE c.account_id = $1 AND c.id = ANY($2::uuid[])`,
    [accountId, ids],
  );
  return new Map(rows.map((r) => [r.id, r.won ? 'won' : r.lost ? 'lost' : 'open']));
}

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

/**
 * Mide las decisiones pendientes que ya se pueden medir (con `now` como la hora de medición). Las que solo se anotan
 * nunca se miden aquí. Devuelve cuántas midió.
 */
export async function measureDecisions(accountId: string, now = new Date()): Promise<number> {
  const pending = await query<Pending>(
    `SELECT id::text, role, source, kind, target_kind, target_id, made_at, evidence FROM team_decisions
      WHERE account_id = $1 AND outcome IS NULL AND made_at <= $2 AND made_at > $2::timestamptz - make_interval(days => $3)
        AND (source IN ('juicio_anuncio', 'propuesta', 'chat_calificado') OR kind IN ('seguir_interesado', 'ganadora'))
      ORDER BY made_at LIMIT $4`,
    [accountId, now, RECORD_DAYS, MEASURE_PER_PASS],
  );
  if (!pending.length) return 0;

  const ads = pending.filter((p) => p.source === 'juicio_anuncio');
  const winners = pending.filter((p) => p.kind === 'ganadora');
  const needAds = ads.length || winners.length;
  const [settings, results] = needAds ? await Promise.all([judgeSettings(accountId), adResults(accountId)]) : [null, []];
  const byDraft = new Map(results.map((r) => [r.draft_id, r]));
  const fresh = (m: AdMetrics) => m.connection_active && m.sync_age_hours !== null && m.sync_age_hours <= STALE_HOURS;

  const leads = pending.filter((p) => p.kind === 'seguir_interesado');
  const chats = pending.filter((p) => p.source === 'chat_calificado');
  const proposals = pending.filter((p) => p.source === 'propuesta');
  const [cards, convs, actions, salesAfter] = await Promise.all([
    cardStates(accountId, leads.map((l) => l.target_id!).filter((t) => /^\d{1,18}$/.test(t))),
    conversationStates(accountId, chats.map((c) => c.target_id!).filter(isUuid)),
    proposals.length ? query<{ id: string; status: ProposalStatus; contradicted: boolean }>(
      `SELECT a.id::text, a.status,
              (a.status = 'done' AND a.tool = 'pausar_anuncio_whatsapp' AND a.args->>'anuncio_id' ~* '^[0-9a-f-]{36}$' AND EXISTS (
                 SELECT 1 FROM ad_judgments j WHERE j.account_id = a.account_id AND j.draft_id = (a.args->>'anuncio_id')::uuid
                    AND j.verdict IN ('seguir', 'escalar') AND j.decided_at > coalesce(a.executed_at, a.updated_at) AND j.decided_at <= $3)) AS contradicted
         FROM copilot_actions a WHERE a.account_id = $1 AND a.id = ANY($2::uuid[])`,
      [accountId, proposals.map((p) => p.target_id).filter(isUuid), now],
    ) : Promise.resolve([]),
    ads.length ? query<{ id: string; n: number }>(
      `SELECT d.id::text, (SELECT count(*)::int FROM team_sales s WHERE s.account_id = $1 AND s.draft_id::text = d.target_id AND s.won_at > d.made_at AND s.won_at <= $3) AS n
         FROM team_decisions d WHERE d.account_id = $1 AND d.id = ANY($2::bigint[])`,
      [accountId, ads.map((a) => a.id), now],
    ) : Promise.resolve([]),
  ]);
  const actionBy = new Map(actions.map((a) => [a.id, a]));
  const salesBy = new Map(salesAfter.map((s) => [s.id, s.n]));
  const numbers = (draftId: unknown): VariantNumbers | null => {
    const r = isUuid(draftId) ? byDraft.get(draftId) : undefined;
    return r ? { spend: r.metrics.spend, chats: r.metrics.chats, sales: r.metrics.sales, fresh: fresh(r.metrics) } : null;
  };

  let measured = 0;
  for (const p of pending) {
    const age = days(p.made_at, now);
    let m: Measured | null = null;
    if (p.source === 'juicio_anuncio') {
      const r = p.target_id ? byDraft.get(p.target_id) : undefined;
      m = measureAd({
        verdict: p.kind.replace(/^anuncio_/, '') as Verdict, ageDays: age, minDays: settings!.min_days,
        before: { spend: num(p.evidence.gasto), chats: num(p.evidence.chats), sales: num(p.evidence.ventas) },
        now: r ? { metrics: r.metrics, verdict: judge(r.metrics, settings!).verdict } : null,
        salesAfter: salesBy.get(p.id) ?? 0,
      });
    } else if (p.kind === 'seguir_interesado') {
      m = measureLead({ state: cards.get(p.target_id ?? '') ?? null, ageDays: age });
    } else if (p.kind === 'ganadora') {
      const losers: unknown[] = Array.isArray(p.evidence.borradores_perdedores) ? p.evidence.borradores_perdedores : [];
      m = measureWinner({
        ageDays: age, metric: p.evidence.metrica === 'costo_por_venta' ? 'costo_por_venta' : 'costo_por_chat',
        hasDrafts: isUuid(p.evidence.borrador_ganadora) && losers.some(isUuid),
        winner: numbers(p.evidence.borrador_ganadora), losers: losers.filter(isUuid).map(numbers),
      });
    } else if (p.source === 'chat_calificado') {
      m = measureChatGrade({ grade: num(p.evidence.calificacion), failed: p.evidence.reprobada === true, state: convs.get(p.target_id ?? '') ?? null, ageDays: age });
    } else if (p.source === 'propuesta') {
      const a = actionBy.get(p.target_id ?? '');
      m = measureProposal({ status: a?.status ?? null, ageDays: age, contradicted: !!a?.contradicted });
    }
    if (!m) continue;
    const ok = await queryOne(
      `UPDATE team_decisions SET outcome = $3, measured_at = $4, measured_by = $5, rule = $6, evidence = evidence || $7::jsonb
        WHERE id = $1 AND account_id = $2 AND outcome IS NULL RETURNING id`,
      [p.id, accountId, m.outcome, now, m.by, m.rule, JSON.stringify(m.evidence)],
    );
    if (ok) measured++;
  }
  return measured;
}

/** Anotar y medir (lo que corre el Auditor cada hora). Nunca usa IA ni escribe a nadie. */
export async function measurePass(accountId: string, now = new Date()): Promise<{ recorded: number; measured: number }> {
  const recorded = await recordDecisions(accountId, now);
  const measured = await measureDecisions(accountId, now);
  return { recorded, measured };
}

// --- Para el panel ---------------------------------------------------------------------------------------------------

export interface DecisionOut {
  id: string; kind: string; summary: string; target_kind: string | null; target_id: string | null; made_at: Date;
  outcome: Outcome | null; measured_at: Date | null; measured_by: string | null; rule: string | null; evidence: Record<string, unknown>;
}

/** Las decisiones de un agente, las más nuevas primero (paginadas). */
export async function listDecisions(accountId: string, role: Role, page: number, limit: number): Promise<{ decisions: DecisionOut[]; total: number }> {
  const [rows, total] = await Promise.all([
    query<DecisionOut>(
      `SELECT id::text, kind, summary, target_kind, target_id, made_at, outcome, measured_at, measured_by, rule, evidence
         FROM team_decisions WHERE account_id = $1 AND role = $2 ORDER BY made_at DESC, id DESC LIMIT $3 OFFSET $4`,
      [accountId, role, limit, (page - 1) * limit],
    ),
    queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM team_decisions WHERE account_id = $1 AND role = $2`, [accountId, role]),
  ]);
  return { decisions: rows, total: total?.n ?? 0 };
}

/** Nombre del agente para los avisos. */
export const roleTitle = (r: Role) => CATALOG[r].title;
