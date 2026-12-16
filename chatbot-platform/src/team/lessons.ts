/**
 * Lecciones del equipo (etapa 3, pasos 4 y 5 de docs/equipo-de-agentes.md).
 *
 * - El Entrenador las propone (herramienta `proponer_leccion`, los lunes) con evidencia medida: cita decisiones de
 *   `team_decisions` de ese agente y ese tipo que ya tienen resultado (acierto o error). Las cifras las saca el servidor;
 *   de lo que escribió el agente solo se guarda el texto de la lección, revisado con src/team/lesson-rules.ts.
 * - Al dueño le llegan en el resumen diario (nunca urgentes) y las aprueba, rechaza o retira en el panel.
 * - Cada agente lleva hasta MAX_ACTIVE_LESSONS activas; aprobar otra pide retirar una antes.
 * - El Entrenador revisa cada día las activas: si con ella el agente acierta menos que antes (por RETIRE_MARGIN_POINTS
 *   puntos, en al menos MIN_RETIRE_CASES decisiones nuevas), se retira sola y el Jefe se entera.
 * - Cambiar las lecciones activas deja pendientes las pruebas del agente (las corre el Entrenador en su siguiente turno).
 *
 * Todo es de la cuenta: cada consulta va por `account_id` y una lección nunca pasa a otro negocio.
 */
import { query, queryOne, withTransaction } from '../db.js';
import { CATALOG, type Role } from './catalog.js';
import { tellOwner } from './digest.js';
import { requestEval } from './evals.js';
import {
  MAX_ACTIVE_LESSONS, MAX_LESSON_CASES, MAX_PROPOSED_LESSONS, MIN_LESSON_CASES, MIN_RETIRE_CASES, RETIRE_MARGIN_POINTS,
  checkLessonText, takesLessons,
} from './lesson-rules.js';
import { SCORE_DAYS } from './measure.js';

export class LessonError extends Error {
  constructor(public code: 'datos_invalidos' | 'sin_evidencia' | 'no_encontrada' | 'ya_decidida' | 'lleno' | 'limite' | 'repetida', message: string) {
    super(message);
  }
}

export type LessonStatus = 'propuesta' | 'activa' | 'rechazada' | 'retirada';
export interface LessonRow {
  id: string; account_id: string; role: string; text: string; status: LessonStatus; basis_kind: string;
  evidence: { decisiones: string[]; aciertos: number; errores: number; porcentaje: number };
  basis: Record<string, unknown>; baseline_rate: string | null; run_id: string | null;
  proposed_at: Date; decided_at: Date | null; decided_by: string | null; activated_at: Date | null;
  retired_at: Date | null; retired_by: string | null; retire_reason: string;
}

const pct = (a: number, e: number) => (a + e ? Math.round((a / (a + e)) * 1000) / 10 : null);

// --- Lo que lee el Entrenador ----------------------------------------------------------------------------------------

export interface KindBasis { tipo: string; aciertos: number; errores: number; porcentaje: number | null; decisiones: string[] }

/**
 * Las decisiones medidas de un agente en los últimos SCORE_DAYS días, por tipo: cifras e ids (nunca su resumen ni el
 * texto de lo que decidió). Es lo único con lo que el Entrenador puede apoyar una lección.
 */
export async function measuredBasis(accountId: string, role: Role, now = new Date()): Promise<KindBasis[]> {
  const rows = await query<{ kind: string; a: number; e: number; ids: string[] }>(
    `SELECT kind, count(*) FILTER (WHERE outcome = 'acierto')::int AS a, count(*) FILTER (WHERE outcome = 'error')::int AS e,
            (array_agg(id::text ORDER BY made_at DESC))[1:$4::int] AS ids
       FROM team_decisions
      WHERE account_id = $1 AND role = $2 AND outcome IN ('acierto', 'error')
        AND made_at > $3::timestamptz - make_interval(days => $5) AND made_at <= $3
      GROUP BY kind ORDER BY count(*) DESC, kind`,
    [accountId, role, now, MAX_LESSON_CASES, SCORE_DAYS],
  );
  return rows.map((r) => ({ tipo: r.kind, aciertos: r.a, errores: r.e, porcentaje: pct(r.a, r.e), decisiones: r.ids }));
}

/** Aciertos y errores de un tipo de decisión del agente en una ventana de tiempo. */
async function kindCounts(accountId: string, role: string, kind: string, from: Date | null, to: Date): Promise<{ aciertos: number; errores: number }> {
  const r = await queryOne<{ a: number; e: number }>(
    `SELECT count(*) FILTER (WHERE outcome = 'acierto')::int AS a, count(*) FILTER (WHERE outcome = 'error')::int AS e
       FROM team_decisions WHERE account_id = $1 AND role = $2 AND kind = $3 AND outcome IN ('acierto', 'error')
        AND ($4::timestamptz IS NULL OR made_at > $4) AND made_at <= $5`,
    [accountId, role, kind, from, to],
  );
  return { aciertos: r?.a ?? 0, errores: r?.e ?? 0 };
}

// --- Proponer ---------------------------------------------------------------------------------------------------------

export interface LessonProposal { accountId: string; role: Role; text: string; kind: string; decisionIds: string[]; runId: string | null; now?: Date }

/**
 * Guarda una lección propuesta y se la manda al dueño (resumen diario). Rechaza:
 * - un agente sin lecciones (los de reglas y el propio Entrenador);
 * - un texto con enlaces, teléfonos, precios, citas, o que pida escribir a clientes, gastar, publicar, cambiar precios o
 *   saltarse reglas;
 * - evidencia con menos de MIN_LESSON_CASES decisiones, o con alguna que no sea una decisión medida de ese agente, de
 *   ese tipo, de esta cuenta y de los últimos SCORE_DAYS días.
 */
export async function proposeLesson(p: LessonProposal): Promise<LessonRow> {
  const now = p.now ?? new Date();
  if (!takesLessons(p.role)) throw new LessonError('datos_invalidos', `${CATALOG[p.role].title} no lleva lecciones.`);
  const checked = checkLessonText(p.text);
  if (!checked.ok) throw new LessonError('datos_invalidos', `La lección ${checked.motivo}.`);
  const ids = [...new Set(p.decisionIds.map((d) => String(d).trim()))];
  if (ids.some((d) => !/^\d{1,18}$/.test(d))) throw new LessonError('sin_evidencia', 'Las decisiones se citan por su id (un número).');
  if (ids.length < MIN_LESSON_CASES) {
    throw new LessonError('sin_evidencia', `Hacen falta al menos ${MIN_LESSON_CASES} decisiones medidas distintas de ese agente para proponer una lección.`);
  }
  if (ids.length > MAX_LESSON_CASES) throw new LessonError('datos_invalidos', `Cita como mucho ${MAX_LESSON_CASES} decisiones.`);
  const found = await query<{ id: string; outcome: 'acierto' | 'error' }>(
    `SELECT id::text, outcome FROM team_decisions
      WHERE account_id = $1 AND role = $2 AND kind = $3 AND id = ANY($4::bigint[]) AND outcome IN ('acierto', 'error')
        AND made_at > $5::timestamptz - make_interval(days => $6) AND made_at <= $5`,
    [p.accountId, p.role, p.kind, ids, now, SCORE_DAYS],
  );
  if (found.length !== ids.length) {
    throw new LessonError('sin_evidencia', `${ids.length - found.length} de las decisiones citadas no son decisiones medidas (acierto o error) de ${CATALOG[p.role].title}, de tipo «${p.kind}», de los últimos ${SCORE_DAYS} días. Usa ver_decisiones_medidas.`);
  }
  const aciertos = found.filter((f) => f.outcome === 'acierto').length;
  const errores = found.length - aciertos;
  const window = await kindCounts(p.accountId, p.role, p.kind, new Date(now.getTime() - SCORE_DAYS * 86400_000), now);
  const waiting = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM team_lessons WHERE account_id = $1 AND role = $2 AND status = 'propuesta'`,
    [p.accountId, p.role],
  );
  if ((waiting?.n ?? 0) >= MAX_PROPOSED_LESSONS) {
    throw new LessonError('limite', `${CATALOG[p.role].title} ya tiene ${MAX_PROPOSED_LESSONS} lecciones esperando al dueño.`);
  }
  let row: LessonRow | null;
  try {
    row = await queryOne<LessonRow>(
      `INSERT INTO team_lessons (account_id, role, text, basis_kind, evidence, basis, run_id, proposed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8) RETURNING *`,
      [p.accountId, p.role, checked.text, p.kind,
        JSON.stringify({ decisiones: found.map((f) => f.id), aciertos, errores, porcentaje: pct(aciertos, errores) }),
        JSON.stringify({ tipo: p.kind, dias: SCORE_DAYS, aciertos: window.aciertos, errores: window.errores, porcentaje: pct(window.aciertos, window.errores) }),
        p.runId, now],
    );
  } catch (e: any) {
    if (e?.code === '23505') throw new LessonError('repetida', 'Esa lección ya está propuesta o activa.');
    throw e;
  }
  await tellOwner(p.accountId, {
    source: 'entrenador', kind: 'aprobacion', title: `Lección propuesta para ${CATALOG[p.role].title}`,
    body: `${checked.text}\n\nSe apoya en ${found.length} decisiones medidas de tipo «${p.kind}» (${aciertos} aciertos, ${errores} errores). Apruébala o recházala en el Equipo.`,
  });
  return row!;
}

// --- Lo que decide el dueño -------------------------------------------------------------------------------------------

/** Bloquea las lecciones de un agente durante la transacción (dos aprobaciones a la vez no pasan del tope). */
const lockAgent = (c: { query: (q: string, v: unknown[]) => Promise<unknown> }, accountId: string, role: string) =>
  c.query(`SELECT pg_advisory_xact_lock(hashtext('team_lessons:' || $1 || ':' || $2))`, [accountId, role]);

/**
 * El dueño aprueba una lección propuesta: queda activa desde ya (con la base medida de antes de activarla) y se piden
 * las pruebas del agente. Con MAX_ACTIVE_LESSONS activas, se rechaza: primero retira una.
 */
export async function approveLesson(accountId: string, id: string, userId: string, now = new Date()): Promise<LessonRow> {
  const row = await withTransaction(async (c) => {
    const found = (await c.query<LessonRow>(`SELECT * FROM team_lessons WHERE account_id = $1 AND id = $2`, [accountId, id])).rows[0];
    if (!found) throw new LessonError('no_encontrada', 'No existe esa lección.');
    await lockAgent(c, accountId, found.role);
    const l = (await c.query<LessonRow>(`SELECT * FROM team_lessons WHERE account_id = $1 AND id = $2 FOR UPDATE`, [accountId, id])).rows[0];
    if (l.status !== 'propuesta') throw new LessonError('ya_decidida', 'Esa lección ya se decidió.');
    const active = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM team_lessons WHERE account_id = $1 AND role = $2 AND status = 'activa'`, [accountId, l.role])).rows[0].n;
    if (active >= MAX_ACTIVE_LESSONS) {
      throw new LessonError('lleno', `Ya tiene ${MAX_ACTIVE_LESSONS} lecciones activas: retira una antes de aprobar otra.`);
    }
    const before = await kindCounts(accountId, l.role, l.basis_kind, new Date(now.getTime() - SCORE_DAYS * 86400_000), now);
    const baseline = pct(before.aciertos, before.errores);
    return (await c.query<LessonRow>(
      `UPDATE team_lessons SET status = 'activa', decided_at = $3, decided_by = $4, activated_at = $3, baseline_rate = $5,
              basis = basis || jsonb_build_object('antes', jsonb_build_object('aciertos', $6::int, 'errores', $7::int, 'porcentaje', $5::numeric))
        WHERE account_id = $1 AND id = $2 RETURNING *`,
      [accountId, id, now, userId, baseline, before.aciertos, before.errores],
    )).rows[0];
  });
  await requestEval(accountId, row.role as Role, 'lecciones', userId);
  return row;
}

/** El dueño rechaza una lección propuesta. */
export async function rejectLesson(accountId: string, id: string, userId: string, now = new Date()): Promise<LessonRow> {
  const row = await queryOne<LessonRow>(
    `UPDATE team_lessons SET status = 'rechazada', decided_at = $3, decided_by = $4
      WHERE account_id = $1 AND id = $2 AND status = 'propuesta' RETURNING *`,
    [accountId, id, now, userId],
  );
  if (row) return row;
  const exists = await queryOne(`SELECT 1 FROM team_lessons WHERE account_id = $1 AND id = $2`, [accountId, id]);
  throw exists ? new LessonError('ya_decidida', 'Esa lección ya se decidió.') : new LessonError('no_encontrada', 'No existe esa lección.');
}

/**
 * Retira una lección activa: el dueño (`userId`) o el sistema (`null`, porque los resultados la contradijeron). Se piden
 * las pruebas del agente.
 */
export async function retireLesson(accountId: string, id: string, userId: string | null, reason: string, now = new Date()): Promise<LessonRow> {
  const row = await queryOne<LessonRow>(
    `UPDATE team_lessons SET status = 'retirada', retired_at = $3, retired_by = $4, retire_reason = left($5, 300)
      WHERE account_id = $1 AND id = $2 AND status = 'activa' RETURNING *`,
    [accountId, id, now, userId, reason],
  );
  if (!row) {
    const exists = await queryOne(`SELECT 1 FROM team_lessons WHERE account_id = $1 AND id = $2`, [accountId, id]);
    throw exists ? new LessonError('ya_decidida', 'Esa lección no está activa.') : new LessonError('no_encontrada', 'No existe esa lección.');
  }
  await requestEval(accountId, row.role as Role, 'lecciones', userId);
  return row;
}

// --- Retiro automático -------------------------------------------------------------------------------------------------

export interface Retired { id: string; role: Role; text: string; antes: number; despues: number; medidas: number }

/**
 * La revisión diaria (en el turno de reglas del Entrenador): cada lección activa con su base medida. Si después de
 * activarla su tipo de decisión acierta más de RETIRE_MARGIN_POINTS puntos menos que antes, en al menos
 * MIN_RETIRE_CASES decisiones medidas nuevas, se retira sola con el motivo y las cifras.
 */
export async function lessonsAutoRetire(accountId: string, now = new Date()): Promise<Retired[]> {
  const active = await query<LessonRow>(
    `SELECT * FROM team_lessons WHERE account_id = $1 AND status = 'activa' AND baseline_rate IS NOT NULL ORDER BY activated_at`,
    [accountId],
  );
  const out: Retired[] = [];
  for (const l of active) {
    if (!takesLessons(l.role as Role)) continue;
    const after = await kindCounts(accountId, l.role, l.basis_kind, l.activated_at, now);
    const medidas = after.aciertos + after.errores;
    if (medidas < MIN_RETIRE_CASES) continue;
    const antes = Number(l.baseline_rate);
    const despues = pct(after.aciertos, after.errores)!;
    if (antes - despues <= RETIRE_MARGIN_POINTS) continue;
    const reason = `Los resultados la contradijeron: ${despues} % de aciertos en ${medidas} decisiones medidas desde que se activó, contra ${antes} % antes.`;
    try {
      await retireLesson(accountId, l.id, null, reason, now);
      out.push({ id: l.id, role: l.role as Role, text: l.text, antes, despues, medidas });
    } catch (e) {
      // El dueño la retiró mientras tanto: nada que hacer.
      if (!(e instanceof LessonError)) throw e;
    }
  }
  return out;
}

// --- Para el panel ------------------------------------------------------------------------------------------------------

export interface LessonOut {
  id: string; text: string; status: LessonStatus; basis_kind: string; evidence: LessonRow['evidence']; basis: Record<string, unknown>;
  baseline_rate: number | null; proposed_at: Date; decided_at: Date | null; activated_at: Date | null; retired_at: Date | null;
  retired_by_system: boolean; retire_reason: string;
}

const lessonOut = (l: LessonRow): LessonOut => ({
  id: l.id, text: l.text, status: l.status, basis_kind: l.basis_kind, evidence: l.evidence, basis: l.basis,
  baseline_rate: l.baseline_rate === null ? null : Number(l.baseline_rate), proposed_at: l.proposed_at, decided_at: l.decided_at,
  activated_at: l.activated_at, retired_at: l.retired_at, retired_by_system: l.status === 'retirada' && !l.retired_by, retire_reason: l.retire_reason,
});

/** Las lecciones de cada agente para el panel: activas, propuestas y las últimas retiradas (5 por agente). */
export async function lessonsByRole(accountId: string): Promise<Map<string, { active: LessonOut[]; proposed: LessonOut[]; retired: LessonOut[] }>> {
  const rows = await query<LessonRow>(
    `SELECT * FROM (
       SELECT *, row_number() OVER (PARTITION BY role, status ORDER BY coalesce(retired_at, decided_at, proposed_at) DESC) AS n
         FROM team_lessons WHERE account_id = $1 AND status IN ('activa', 'propuesta', 'retirada')
     ) l WHERE status <> 'retirada' OR n <= 5 ORDER BY role, coalesce(activated_at, proposed_at), id`,
    [accountId],
  );
  const out = new Map<string, { active: LessonOut[]; proposed: LessonOut[]; retired: LessonOut[] }>();
  for (const r of rows) {
    const l = lessonOut(r);
    const g = out.get(r.role) ?? { active: [], proposed: [], retired: [] };
    (l.status === 'activa' ? g.active : l.status === 'propuesta' ? g.proposed : g.retired).push(l);
    out.set(r.role, g);
  }
  return out;
}
