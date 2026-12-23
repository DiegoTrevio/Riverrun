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
 *    - Calidad de chats e Inventario y precios: cada aviso al Vendedor que propusieron (src/team/seller-notices.ts).
 *    - El plan del Jefe, los briefs del Estratega, las piezas de Contenido, las campañas listas de Campaña, las
 *      revisiones que pide Orgánico, los hallazgos de Inventario, las variantes del Probador y los dictámenes del
 *      Revisor de marca. Todos se miden con resultados reales (workResults): cómo les fue a los anuncios que salieron
 *      de ese trabajo, las ventas antes y después del plan, si la prueba dio ganadora, el dictamen del Revisor.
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

/** Días que tiene un plan del Jefe para mostrar resultado (ventas antes contra ventas después). */
export const PLAN_DAYS = 14;

/** Cómo le fue a un anuncio (borrador) hasta la medición: si se publicó, ventas anotadas y el último juicio del revisor. */
export interface AdFate { launched: boolean; sales: number; verdict: 'pausar' | 'seguir' | 'escalar' | null }

const adCounts = (ads: AdFate[], discarded = 0) => {
  const launched = ads.filter((a) => a.launched);
  const good = launched.filter((a) => a.sales > 0 || a.verdict === 'seguir' || a.verdict === 'escalar').length;
  const paused = launched.filter((a) => a.sales === 0 && a.verdict === 'pausar').length;
  const evidence: Evidence = { anuncios: ads.length, publicados: launched.length, funcionaron: good, pausados: paused, ventas: ads.reduce((n, a) => n + a.sales, 0) };
  if (discarded) evidence.deshechos = discarded;
  return { launched: launched.length, good, bad: paused + discarded, evidence };
};

/**
 * Lo que terminó en anuncios (piezas de Contenido, briefs del Estratega, campañas de Campaña, piezas aprobadas por el
 * Revisor de marca), medido por cómo les fue a esos anuncios (lo mide el Auditor con el revisor de campañas y las
 * ventas que anota el Vendedor):
 *  - Más anuncios que funcionaron (con ventas, o que el revisor decidió seguir o escalar) que pausados → acierto.
 *  - Más pausados sin ventas (o borradores que el dueño deshizo, `discarded`) que los que funcionaron → error.
 *  - Lo demás espera; a los 30 días, neutral (tantos funcionaron como se pausaron, sin resultado, no se publicó o no hubo anuncio).
 */
export function measureByAds(o: { ads: AdFate[]; ageDays: number; discarded?: number }, rules = { good: 'anuncio_funciono', bad: 'anuncio_pausado' }): Measured | null {
  const c = adCounts(o.ads, o.discarded);
  if (c.good > c.bad) return { outcome: 'acierto', rule: rules.good, by: 'auditor', evidence: c.evidence };
  if (c.bad > c.good) return { outcome: 'error', rule: rules.bad, by: 'auditor', evidence: c.evidence };
  if (o.ageDays < GIVE_UP_DAYS) return null;
  return neutral(c.good ? 'anuncios_mixtos' : c.launched ? 'sin_resultado_claro' : o.ads.length ? 'no_se_publico' : 'sin_anuncios', 'regla', c.evidence);
}

/**
 * Dictamen del Revisor de marca, por lo que pasó con las piezas que revisó:
 *  - Aprobado: como measureByAds (funcionó → acierto; pausado sin ventas → error).
 *  - Cambios o bloquear: si de todos modos se publicaron y funcionaron → error; si se publicaron y se pausaron sin
 *    ventas → acierto. Si no se publicaron, a los 30 días, neutral (no hay con qué medir).
 */
export function measureBrandVerdict(o: { dictamen: string | null; ads: AdFate[]; ageDays: number }): Measured | null {
  if (o.dictamen === 'aprobado') return measureByAds(o, { good: 'aprobada_funciono', bad: 'aprobada_pausada' });
  if (o.dictamen !== 'cambios' && o.dictamen !== 'bloquear') return neutral('sin_dictamen');
  const c = adCounts(o.ads);
  const evidence: Evidence = { ...c.evidence, dictamen: o.dictamen };
  if (c.good > c.bad) return { outcome: 'error', rule: 'detenida_funciono', by: 'auditor', evidence };
  if (c.bad > c.good) return { outcome: 'acierto', rule: 'detenida_fallo', by: 'auditor', evidence };
  return o.ageDays >= GIVE_UP_DAYS ? neutral(c.launched ? 'sin_resultado_claro' : 'no_se_publico', 'regla', evidence) : null;
}

/**
 * Variantes que propuso el Probador de creativos: la prueba sirve si llegó a una ganadora.
 *  - Declaró ganadora de esa prueba → acierto.
 *  - A los 30 días sin ganadora: si se publicaron al menos dos variantes → error (la prueba no decidió nada); si no, neutral.
 */
export function measureVariants(o: { winner: boolean; launched: number; ageDays: number }): Measured | null {
  const evidence: Evidence = { ganadora: o.winner, variantes_publicadas: o.launched };
  if (o.winner) return { outcome: 'acierto', rule: 'dio_ganadora', by: 'probador', evidence };
  if (o.ageDays < GIVE_UP_DAYS) return null;
  return o.launched >= 2 ? { outcome: 'error', rule: 'sin_ganadora', by: 'regla', evidence } : neutral('no_se_probo', 'regla', evidence);
}

export type TaskStatus = 'open' | 'claimed' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'expired';

/**
 * Lo que Orgánico manda a revisar al Revisor de marca, por su dictamen: aprobado → acierto; bloquear → error; cambios →
 * neutral. Sin dictamen (caducó, falló o se canceló) → neutral; pendiente → se espera hasta 30 días.
 */
export function measureReviewed(o: { status: TaskStatus | null; dictamen: string | null; ageDays: number }): Measured | null {
  if (o.status === 'done') {
    if (o.dictamen === 'aprobado') return { outcome: 'acierto', rule: 'revisor_aprobo', by: 'revisor_marca', evidence: { dictamen: 'aprobado' } };
    if (o.dictamen === 'bloquear') return { outcome: 'error', rule: 'revisor_bloqueo', by: 'revisor_marca', evidence: { dictamen: 'bloquear' } };
    if (o.dictamen === 'cambios') return neutral('revisor_pidio_cambios', 'revisor_marca', { dictamen: 'cambios' });
    return neutral('sin_dictamen');
  }
  if (o.status === null || ['failed', 'expired', 'cancelled'].includes(o.status)) return neutral('sin_dictamen', 'regla', { estado: o.status ?? 'sin_tarea' });
  return o.ageDays >= GIVE_UP_DAYS ? neutral('sin_dictamen', 'regla', { estado: o.status }) : null;
}

/**
 * Plan del Jefe: ventas anotadas en los 14 días después del plan contra los 14 días antes (lo que anota el Vendedor).
 *  - Más → acierto; menos → error; iguales → neutral. Se mide a los 14 días.
 *  - El plan caducó, falló o se canceló sin hacerse → neutral «no_se_hizo».
 */
export function measurePlan(o: { status: TaskStatus | null; before: number; after: number; ageDays: number }): Measured | null {
  if (o.status !== null && ['failed', 'expired', 'cancelled'].includes(o.status)) return neutral('no_se_hizo', 'regla', { estado: o.status });
  if (o.ageDays < PLAN_DAYS) return null;
  const evidence: Evidence = { ventas_14d_antes: o.before, ventas_14d_despues: o.after };
  if (o.after > o.before) return { outcome: 'acierto', rule: 'mas_ventas', by: 'vendedor', evidence };
  if (o.after < o.before) return { outcome: 'error', rule: 'menos_ventas', by: 'vendedor', evidence };
  return neutral('mismas_ventas', 'vendedor', evidence);
}

/**
 * Aviso al Vendedor que propuso Calidad de chats o Inventario y precios (src/team/seller-notices.ts); lo mide el dueño:
 * aprobado (aunque después lo retire o caduque) → acierto; rechazado → error; a los 30 días sin decidir → neutral.
 */
export function measureNotice(o: { status: string | null; activated: boolean; ageDays: number }): Measured | null {
  if (o.activated) return { outcome: 'acierto', rule: 'aviso_aprobado', by: 'dueno', evidence: { estado: 'aprobado' } };
  if (o.status === 'rechazado') return { outcome: 'error', rule: 'aviso_rechazado', by: 'dueno', evidence: { estado: 'rechazado' } };
  if (o.status === null) return neutral('sin_aviso');
  if (o.status === 'retirado') return neutral('retirado_sin_aprobar', 'regla', { estado: 'retirado' });
  return o.ageDays >= GIVE_UP_DAYS ? neutral('aviso_sin_decidir', 'regla', { estado: o.status }) : null;
}

/** Hallazgo de Inventario y precios para el dueño: se queda informativo (neutral) a los 7 días; lo que lo califica son sus avisos al Vendedor. */
export function measureFinding(o: { ageDays: number }): Measured | null {
  return o.ageDays >= PROPOSAL_DAYS ? neutral('informativo') : null;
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

/** Lo que mandan los agentes que se mide con su resultado (workResults): quién lo manda y de qué tipo. */
const WORK_RECORD: [Role, string][] = [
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
    // Lo que mandan el Jefe, el Estratega, Contenido, Campaña, Orgánico, Inventario y el Probador (se mide en workResults).
    query(
      `${insert}
       SELECT t.account_id, t.from_agent, ${RUN_OF('t.from_agent', 't.created_at')}, 'tarea', t.id::text, t.kind, left(t.title, 200), 'tarea', t.id::text, t.created_at,
              jsonb_build_object('estado', t.status)
         FROM team_tasks t
         JOIN unnest($4::text[], $5::text[]) AS k(role, kind) ON k.role = t.from_agent AND k.kind = t.kind
        WHERE t.account_id = $1 AND t.status <> 'cancelled' AND t.created_at > ${since} AND t.created_at <= $2
       ON CONFLICT (account_id, source, source_id) DO NOTHING RETURNING id`,
      [...params, WORK_RECORD.map((r) => r[0]), WORK_RECORD.map((r) => r[1])],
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
    // Avisos al Vendedor que propusieron Calidad de chats e Inventario y precios (los mide el dueño al aprobarlos o no).
    query(
      `${insert}
       SELECT n.account_id, n.from_role, n.run_id, 'aviso_vendedor', n.id::text, 'aviso_vendedor', left('Aviso al Vendedor: ' || n.text, 200),
              'aviso', n.id::text, n.proposed_at, jsonb_build_object('tipo', n.kind)
         FROM seller_notices n
        WHERE n.account_id = $1 AND n.proposed_at > ${since} AND n.proposed_at <= $2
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
export async function conversationStates(accountId: string, ids: string[]): Promise<Map<string, CardState>> {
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

/** Las decisiones de tareas que se miden con workResults (las demás de `tarea` tienen su propia regla abajo). */
const WORK_KINDS = new Set(['plan', 'brief_creativo', 'pieza_lista', 'campana_lista', 'revision_marca', 'variantes', 'dictamen', 'hallazgo']);
const AD_KINDS = new Set(['brief_creativo', 'pieza_lista', 'campana_lista', 'variantes', 'dictamen']);
const idsIn = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isUuid).map((x) => x.toLowerCase()) : []);
const textKey = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/\s+/g, ' ') : '');

/**
 * Carga lo que hace falta para medir el trabajo del equipo que antes solo se anotaba (el plan del Jefe, los briefs del
 * Estratega, las piezas de Contenido, las campañas de Campaña, las revisiones de Orgánico, las variantes del Probador,
 * los dictámenes del Revisor de marca, los hallazgos y los avisos al Vendedor) y devuelve la regla que mide cada uno
 * (null: no es de este grupo o todavía no se puede medir).
 */
async function workResults(accountId: string, pending: Pending[], now: Date): Promise<(p: Pending, age: number) => Measured | null> {
  const work = pending.filter((p) => (p.source === 'tarea' && WORK_KINDS.has(p.kind)) || p.source === 'aviso_vendedor');
  if (!work.length) return () => null;
  const taskIds = [...new Set(work.filter((p) => p.source === 'tarea').map((p) => p.target_id).filter(isUuid))];
  const needAds = work.some((p) => AD_KINDS.has(p.kind));
  const campaigns = work.filter((p) => p.kind === 'campana_lista');
  const plans = work.filter((p) => p.kind === 'plan');
  const notices = work.filter((p) => p.source === 'aviso_vendedor');

  const [tasks, drafts, campaignDrafts, planSales, winners, noticeRows] = await Promise.all([
    taskIds.length ? query<{ id: string; status: TaskStatus; payload: any; result: any }>(
      `SELECT id::text, status, payload, result FROM team_tasks WHERE account_id = $1 AND id = ANY($2::uuid[])`, [accountId, taskIds],
    ) : Promise.resolve([]),
    // Los anuncios de la cuenta de los últimos días (los que pudieron salir de este trabajo), con cómo les fue hasta `now`.
    needAds ? query<{ id: string; asset_id: string | null; product_id: string | null; created_at: Date; launched: boolean; sales: number; verdict: AdFate['verdict'] }>(
      `SELECT d.id::text, d.asset_id::text, a.product_id::text, d.created_at,
              (d.launched_at IS NOT NULL AND d.launched_at <= $2) AS launched,
              (SELECT count(*)::int FROM team_sales s WHERE s.account_id = $1 AND s.draft_id = d.id AND s.won_at <= $2) AS sales,
              (SELECT j.verdict FROM ad_judgments j WHERE j.account_id = $1 AND j.draft_id = d.id AND j.verdict IN ('pausar', 'seguir', 'escalar')
                  AND j.decided_at <= $2 ORDER BY j.decided_at DESC, j.id DESC LIMIT 1) AS verdict
         FROM ad_whatsapp_drafts d LEFT JOIN creative_assets a ON a.id = d.asset_id AND a.account_id = d.account_id
        WHERE d.account_id = $1 AND d.created_at <= $2 AND d.created_at > $2::timestamptz - make_interval(days => $3)
        ORDER BY d.created_at DESC LIMIT 2000`,
      [accountId, now, RECORD_DAYS + GIVE_UP_DAYS],
    ) : Promise.resolve([]),
    // Los borradores que armó Campaña en el turno en que avisó (o en las 6 horas antes), y si el dueño los deshizo.
    campaigns.length ? query<{ dec_id: string; draft_id: string | null; status: string }>(
      `SELECT d.id::text AS dec_id, coalesce(a.undo->'custom'->'params'->>'id', a.result->>'id') AS draft_id, a.status
         FROM team_decisions d
         LEFT JOIN team_runs r ON r.id = d.run_id AND r.account_id = d.account_id
         JOIN copilot_actions a ON a.account_id = d.account_id AND a.tool = 'preparar_anuncio_whatsapp' AND a.status IN ('done', 'undone')
          AND a.created_at >= coalesce(r.started_at, d.made_at - interval '6 hours') AND a.created_at <= coalesce(r.finished_at, d.made_at) + interval '1 minute'
         JOIN copilot_turns tu ON tu.id = a.turn_id AND tu.account_id = a.account_id AND tu.origin = 'team' AND tu.model = 'team:campana'
        WHERE d.account_id = $1 AND d.id = ANY($2::bigint[])`,
      [accountId, campaigns.map((c) => c.id)],
    ) : Promise.resolve([]),
    plans.length ? query<{ id: string; before: number; after: number }>(
      `SELECT d.id::text,
              (SELECT count(*)::int FROM team_sales s WHERE s.account_id = $1 AND s.won_at >= d.made_at - make_interval(days => $3) AND s.won_at < d.made_at) AS before,
              (SELECT count(*)::int FROM team_sales s WHERE s.account_id = $1 AND s.won_at >= d.made_at AND s.won_at < d.made_at + make_interval(days => $3)
                  AND s.won_at <= $4) AS after
         FROM team_decisions d WHERE d.account_id = $1 AND d.id = ANY($2::bigint[])`,
      [accountId, plans.map((p) => p.id), PLAN_DAYS, now],
    ) : Promise.resolve([]),
    work.some((p) => p.kind === 'variantes') ? query<{ prueba: string; created_at: Date }>(
      `SELECT payload->>'prueba' AS prueba, created_at FROM team_tasks
        WHERE account_id = $1 AND from_agent = 'probador' AND kind = 'ganadora' AND status <> 'cancelled'
          AND created_at <= $2 AND created_at > $2::timestamptz - make_interval(days => $3)`,
      [accountId, now, RECORD_DAYS + GIVE_UP_DAYS],
    ) : Promise.resolve([]),
    notices.length ? query<{ id: string; status: string; activated: boolean }>(
      `SELECT id::text, status, (activated_at IS NOT NULL AND activated_at <= $3) AS activated FROM seller_notices WHERE account_id = $1 AND id = ANY($2::uuid[])`,
      [accountId, notices.map((n) => n.target_id).filter(isUuid), now],
    ) : Promise.resolve([]),
  ]);

  const taskBy = new Map(tasks.map((t) => [t.id, t]));
  const fate = (d: (typeof drafts)[number]): AdFate => ({ launched: d.launched, sales: d.sales, verdict: d.verdict });
  const byAssets = (assets: string[]) => drafts.filter((d) => d.asset_id && assets.includes(d.asset_id.toLowerCase())).map(fate);
  const byProduct = (product: unknown, after: Date) =>
    isUuid(product) ? drafts.filter((d) => d.product_id?.toLowerCase() === product.toLowerCase() && new Date(d.created_at) >= new Date(after)).map(fate) : [];
  const draftBy = new Map(drafts.map((d) => [d.id, d]));
  const campaignBy = new Map<string, { drafts: string[]; undone: number }>();
  for (const c of campaignDrafts) {
    const e = campaignBy.get(c.dec_id) ?? { drafts: [], undone: 0 };
    if (c.status === 'undone') e.undone++;
    else if (isUuid(c.draft_id)) e.drafts.push(c.draft_id.toLowerCase());
    campaignBy.set(c.dec_id, e);
  }
  const salesBy = new Map(planSales.map((s) => [s.id, s]));
  const noticeBy = new Map(noticeRows.map((n) => [n.id, n]));

  return (p, age) => {
    if (p.source === 'aviso_vendedor') {
      const n = noticeBy.get(p.target_id ?? '');
      return measureNotice({ status: n?.status ?? null, activated: !!n?.activated, ageDays: age });
    }
    if (p.source !== 'tarea' || !WORK_KINDS.has(p.kind)) return null;
    const t = taskBy.get(p.target_id ?? '');
    const payload = t?.payload && typeof t.payload === 'object' ? t.payload : {};
    switch (p.kind) {
      case 'hallazgo':
        return measureFinding({ ageDays: age });
      case 'plan': {
        const s = salesBy.get(p.id);
        return measurePlan({ status: t?.status ?? null, before: s?.before ?? 0, after: s?.after ?? 0, ageDays: age });
      }
      case 'revision_marca':
        return measureReviewed({ status: t?.status ?? null, dictamen: typeof t?.result?.dictamen === 'string' ? t.result.dictamen : null, ageDays: age });
      case 'pieza_lista':
        return measureByAds({ ads: byAssets(idsIn(payload.pieza_ids)), ageDays: age });
      case 'brief_creativo':
        if (!isUuid(payload.producto_id)) return neutral('sin_producto');
        return measureByAds({ ads: byProduct(payload.producto_id, p.made_at), ageDays: age });
      case 'campana_lista': {
        const c = campaignBy.get(p.id) ?? { drafts: [], undone: 0 };
        const ads = c.drafts.map((id) => draftBy.get(id)).filter((d): d is (typeof drafts)[number] => !!d).map(fate);
        return measureByAds({ ads, ageDays: age, discarded: c.undone });
      }
      case 'variantes': {
        const key = textKey(payload.prueba);
        const winner = !!key && winners.some((w) => textKey(w.prueba) === key && new Date(w.created_at) >= new Date(p.made_at));
        const pieces = Array.isArray(payload.variantes) ? idsIn(payload.variantes.map((v: any) => v?.pieza_id)) : [];
        return measureVariants({ winner, launched: byAssets(pieces).filter((a) => a.launched).length, ageDays: age });
      }
      case 'dictamen': {
        const pieces = idsIn(payload.pieza_ids);
        const ads = pieces.length ? byAssets(pieces) : byProduct(payload.producto_id, p.made_at);
        return measureBrandVerdict({ dictamen: typeof p.evidence.dictamen === 'string' ? p.evidence.dictamen : null, ads, ageDays: age });
      }
    }
    return null;
  };
}

/**
 * Mide las decisiones pendientes que ya se pueden medir (con `now` como la hora de medición). Devuelve cuántas midió.
 */
export async function measureDecisions(accountId: string, now = new Date()): Promise<number> {
  const pending = await query<Pending>(
    `SELECT id::text, role, source, kind, target_kind, target_id, made_at, evidence FROM team_decisions
      WHERE account_id = $1 AND outcome IS NULL AND made_at <= $2 AND made_at > $2::timestamptz - make_interval(days => $3)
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

  const work = await workResults(accountId, pending, now);

  let measured = 0;
  for (const p of pending) {
    const age = days(p.made_at, now);
    let m: Measured | null = work(p, age);
    if (m) { /* medido arriba (trabajo del equipo que termina en anuncios, planes, revisiones y avisos) */ }
    else if (p.source === 'juicio_anuncio') {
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
