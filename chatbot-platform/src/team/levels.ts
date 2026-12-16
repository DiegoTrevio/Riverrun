/**
 * Niveles (autonomía) de los agentes (etapa 3, paso 6 de docs/equipo-de-agentes.md).
 *
 * - Subir: el Entrenador lo propone (herramienta `proponer_nivel`) solo si el agente tiene LEVEL_UP_RATE % o más de
 *   aciertos en LEVEL_MIN_MEASURED decisiones medidas o más (30 días) y su última prueba fija pasó. Es un escalón
 *   (solo consultas → con aprobación → reversible) y nunca más que el máximo del catálogo. Solo el dueño lo aprueba en el
 *   panel; hasta entonces la autonomía no cambia. Nunca sube solo.
 * - Bajar solo: si su calificación cae debajo de DEMOTE_BELOW % (con LEVEL_MIN_MEASURED medidas o más), el sistema lo baja
 *   un escalón, le avisa al dueño en el momento (urgente `agente_bajo_nivel`) y al Jefe con un hallazgo.
 * - Cada cambio queda en `team_level_history` con quién y por qué.
 *
 * Ningún nivel cambia lo que siempre aprueba el dueño (gastar, publicar, escribir a clientes, cambiar precios, reanudar
 * o subir presupuestos): eso lo decide `riskForAgent` en src/team/runner.ts para cualquier autonomía.
 */
import type pg from 'pg';
import { query, queryOne, withTransaction } from '../db.js';
import { AUTONOMIES, CATALOG, autonomyRank, type Autonomy, type Role } from './catalog.js';
import { tellOwner } from './digest.js';
import { evalSummary, hasEvals, type EvalRow } from './evals.js';
import { MIN_MEASURED, SCORE_DAYS, agentScores, type Score } from './measure.js';
import { ensureAgent, getAgent } from './store.js';

/** Para proponer subir: este porcentaje de aciertos o más… */
export const LEVEL_UP_RATE = 80;
/** …en al menos estas decisiones medidas (las mismas que pide la calificación). */
export const LEVEL_MIN_MEASURED = MIN_MEASURED;
/** Baja sola un escalón con menos de este porcentaje. */
export const DEMOTE_BELOW = 60;
/** Después de bajar solo, no vuelve a bajar ni se propone subir en estos días (que se junten decisiones nuevas). */
export const DEMOTE_COOLDOWN_DAYS = 7;
/** Si el dueño rechazó subirlo, el Entrenador no lo vuelve a proponer en estos días. */
export const LEVEL_RETRY_DAYS = 7;
/** Una propuesta que el dueño no decide en estos días caduca. */
export const LEVEL_PROPOSAL_DAYS = 14;

export class LevelError extends Error {
  constructor(public code: 'no_cumple' | 'no_encontrada' | 'ya_decidida' | 'caducada' | 'repetida', message: string) {
    super(message);
  }
}

export interface LevelProposalRow {
  id: string; account_id: string; role: string; from_autonomy: Autonomy; to_autonomy: Autonomy;
  status: 'propuesta' | 'aprobada' | 'rechazada' | 'caducada'; evidence: Record<string, unknown>; run_id: string | null;
  proposed_at: Date; decided_at: Date | null; decided_by: string | null;
}
export interface LevelHistoryRow {
  id: string; role: string; from_autonomy: Autonomy; to_autonomy: Autonomy; changed_by: 'dueno' | 'sistema'; user_id: string | null;
  reason: string; evidence: Record<string, unknown>; proposal_id: string | null; changed_at: Date;
}

export const AUTONOMY_NAME: Record<Autonomy, string> = { read: 'solo consultas', approve: 'con aprobación', reversible: 'reversible' };

/** Un escalón arriba (nunca más que el máximo del catálogo); vacío si ya está en su máximo. */
export function stepUp(current: Autonomy, max: Autonomy): Autonomy | null {
  const r = autonomyRank(current);
  return r < autonomyRank(max) ? AUTONOMIES[r + 1] : null;
}
/** Un escalón abajo; vacío si ya está en solo consultas. */
export function stepDown(current: Autonomy): Autonomy | null {
  const r = autonomyRank(current);
  return r > 0 ? AUTONOMIES[r - 1] : null;
}

/**
 * ¿Se puede proponer subirlo? Puro (para probarlo sin base): calificación de 30 días con LEVEL_MIN_MEASURED medidas o
 * más y LEVEL_UP_RATE % o más, última prueba fija aprobada y sin otra pendiente, y que no esté ya en su máximo.
 */
export function levelUpCheck(o: { current: Autonomy; max: Autonomy; score: Score; lastEval: Pick<EvalRow, 'status'> | null; evalPending: boolean; withEvals: boolean }):
  { ok: true; to: Autonomy } | { ok: false; motivo: string } {
  const to = stepUp(o.current, o.max);
  if (!to) return { ok: false, motivo: 'ya está en la autonomía más alta que permite su ficha' };
  if (o.score.medidas < LEVEL_MIN_MEASURED || o.score.rate === null) {
    return { ok: false, motivo: `necesita al menos ${LEVEL_MIN_MEASURED} decisiones medidas en ${SCORE_DAYS} días (tiene ${o.score.medidas})` };
  }
  if (o.score.rate < LEVEL_UP_RATE) return { ok: false, motivo: `necesita ${LEVEL_UP_RATE} % de aciertos o más (tiene ${o.score.rate} %)` };
  if (!o.withEvals) return { ok: false, motivo: 'no tiene pruebas fijas' };
  if (!o.lastEval || o.lastEval.status !== 'passed') return { ok: false, motivo: 'su última prueba fija no pasó (o todavía no tiene)' };
  if (o.evalPending) return { ok: false, motivo: 'tiene pruebas pendientes de correr' };
  return { ok: true, to };
}

type Db = Pick<pg.PoolClient, 'query'>;

async function addHistory(db: Db, h: {
  accountId: string; role: Role; from: Autonomy; to: Autonomy; by: 'dueno' | 'sistema'; userId: string | null; reason: string;
  evidence?: Record<string, unknown>; proposalId?: string | null; at: Date;
}): Promise<void> {
  await db.query(
    `INSERT INTO team_level_history (account_id, role, from_autonomy, to_autonomy, changed_by, user_id, reason, evidence, proposal_id, changed_at)
     VALUES ($1, $2, $3, $4, $5, $6, left($7, 300), $8::jsonb, $9, $10)`,
    [h.accountId, h.role, h.from, h.to, h.by, h.userId, h.reason, JSON.stringify(h.evidence ?? {}), h.proposalId ?? null, h.at],
  );
}

/** Caduca la propuesta pendiente de un agente (su nivel cambió por otro lado). */
async function expirePending(db: Db, accountId: string, role: Role, at: Date): Promise<void> {
  await db.query(`UPDATE team_level_proposals SET status = 'caducada', decided_at = $3 WHERE account_id = $1 AND role = $2 AND status = 'propuesta'`, [accountId, role, at]);
}

/**
 * El Entrenador propone subir un escalón. El servidor revisa las cifras (no las que diga el agente); con la propuesta,
 * al dueño le llega en el resumen diario (nunca urgente). La autonomía no cambia hasta que el dueño la apruebe.
 */
export async function proposeLevel(accountId: string, role: Role, o: { runId: string | null; now?: Date }): Promise<LevelProposalRow> {
  const now = o.now ?? new Date();
  const def = CATALOG[role];
  const [agent, scores, evals] = await Promise.all([getAgent(accountId, role), agentScores(accountId, now), evalSummary(accountId)]);
  const e = evals.get(role);
  const check = levelUpCheck({ current: agent.autonomy, max: def.autonomy, score: scores.get(role)!, lastEval: e?.last ?? null, evalPending: !!e?.pending, withEvals: hasEvals(role) });
  if (!check.ok) throw new LevelError('no_cumple', `${def.title} no se puede proponer: ${check.motivo}.`);
  const recent = await queryOne<{ why: string }>(
    `SELECT 'rechazada' AS why FROM team_level_proposals WHERE account_id = $1 AND role = $2 AND status = 'rechazada' AND decided_at > $3::timestamptz - make_interval(days => $4)
     UNION ALL
     SELECT 'bajo' FROM team_level_history WHERE account_id = $1 AND role = $2 AND changed_by = 'sistema' AND changed_at > $3::timestamptz - make_interval(days => $5)
     LIMIT 1`,
    [accountId, role, now, LEVEL_RETRY_DAYS, DEMOTE_COOLDOWN_DAYS],
  );
  if (recent) {
    throw new LevelError('no_cumple', recent.why === 'rechazada'
      ? `El dueño rechazó subir a ${def.title} hace menos de ${LEVEL_RETRY_DAYS} días.`
      : `${def.title} bajó de nivel hace menos de ${DEMOTE_COOLDOWN_DAYS} días.`);
  }
  const s = scores.get(role)!;
  const evidence = {
    porcentaje: s.rate, aciertos: s.aciertos, errores: s.errores, medidas: s.medidas, dias: SCORE_DAYS,
    ultima_prueba: e?.last ? { pasaron: e.last.passed, de: e.last.total, fecha: e.last.finished_at } : null,
  };
  let row: LevelProposalRow | null;
  try {
    row = await queryOne<LevelProposalRow>(
      `INSERT INTO team_level_proposals (account_id, role, from_autonomy, to_autonomy, evidence, run_id, proposed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING *`,
      [accountId, role, agent.autonomy, check.to, JSON.stringify(evidence), o.runId, now],
    );
  } catch (err: any) {
    if (err?.code === '23505') throw new LevelError('repetida', `Ya hay una propuesta de nivel de ${def.title} esperando al dueño.`);
    throw err;
  }
  await tellOwner(accountId, {
    source: 'entrenador', kind: 'aprobacion', title: `Subir de nivel a ${def.title}`,
    body: `El Entrenador propone pasarlo de «${AUTONOMY_NAME[agent.autonomy]}» a «${AUTONOMY_NAME[check.to]}»: ${s.rate} % de aciertos en ${s.medidas} decisiones medidas (${SCORE_DAYS} días) y su última prueba pasó. No cambia nada hasta que lo apruebes en el Equipo. Gastar, publicar, escribir a clientes y cambiar precios siguen esperando tu aprobación en cualquier nivel.`,
  });
  return row!;
}

/** El dueño aprueba subirlo: solo ahora cambia la autonomía (si sigue en el nivel con el que se propuso). */
export async function approveLevel(accountId: string, id: string, userId: string, now = new Date()): Promise<LevelProposalRow> {
  const first = await queryOne<LevelProposalRow>(`SELECT * FROM team_level_proposals WHERE account_id = $1 AND id = $2`, [accountId, id]);
  if (!first) throw new LevelError('no_encontrada', 'No existe esa propuesta.');
  const role = first.role as Role;
  if (!(role in CATALOG)) throw new LevelError('no_encontrada', 'No existe esa propuesta.');
  await ensureAgent(accountId, role);
  return withTransaction(async (c) => {
    const agent = (await c.query<{ autonomy: Autonomy }>(`SELECT autonomy FROM team_agents WHERE account_id = $1 AND role = $2 FOR UPDATE`, [accountId, role])).rows[0];
    const p = (await c.query<LevelProposalRow>(`SELECT * FROM team_level_proposals WHERE account_id = $1 AND id = $2 FOR UPDATE`, [accountId, id])).rows[0];
    if (p.status !== 'propuesta') throw new LevelError('ya_decidida', 'Esa propuesta ya se decidió.');
    const max = CATALOG[role].autonomy;
    const current = autonomyRank(agent.autonomy) <= autonomyRank(max) ? agent.autonomy : max;
    if (current !== p.from_autonomy || autonomyRank(p.to_autonomy) > autonomyRank(max) || autonomyRank(p.to_autonomy) !== autonomyRank(current) + 1) {
      await c.query(`UPDATE team_level_proposals SET status = 'caducada', decided_at = $3 WHERE account_id = $1 AND id = $2`, [accountId, id, now]);
      throw new LevelError('caducada', 'El nivel del agente cambió desde que se propuso: la propuesta caducó.');
    }
    await c.query(`UPDATE team_agents SET autonomy = $3, updated_by = $4, updated_at = now() WHERE account_id = $1 AND role = $2`, [accountId, role, p.to_autonomy, userId]);
    await addHistory(c, {
      accountId, role, from: p.from_autonomy, to: p.to_autonomy, by: 'dueno', userId, reason: 'Aprobaste la propuesta del Entrenador.',
      evidence: p.evidence, proposalId: p.id, at: now,
    });
    return (await c.query<LevelProposalRow>(
      `UPDATE team_level_proposals SET status = 'aprobada', decided_at = $3, decided_by = $4 WHERE account_id = $1 AND id = $2 RETURNING *`,
      [accountId, id, now, userId],
    )).rows[0];
  });
}

/** El dueño rechaza subirlo: la autonomía no cambia. */
export async function rejectLevel(accountId: string, id: string, userId: string, now = new Date()): Promise<LevelProposalRow> {
  const row = await queryOne<LevelProposalRow>(
    `UPDATE team_level_proposals SET status = 'rechazada', decided_at = $3, decided_by = $4 WHERE account_id = $1 AND id = $2 AND status = 'propuesta' RETURNING *`,
    [accountId, id, now, userId],
  );
  if (row) return row;
  const exists = await queryOne(`SELECT 1 FROM team_level_proposals WHERE account_id = $1 AND id = $2`, [accountId, id]);
  throw exists ? new LevelError('ya_decidida', 'Esa propuesta ya se decidió.') : new LevelError('no_encontrada', 'No existe esa propuesta.');
}

/** El dueño cambió la autonomía en el panel: queda en el historial y caduca la propuesta pendiente. */
export async function recordOwnerChange(accountId: string, role: Role, from: Autonomy, to: Autonomy, userId: string, now = new Date()): Promise<void> {
  if (from === to) return;
  await withTransaction(async (c) => {
    await addHistory(c, { accountId, role, from, to, by: 'dueno', userId, reason: 'Lo cambiaste en el panel.', at: now });
    await expirePending(c, accountId, role, now);
  });
}

export interface Demotion { role: Role; from: Autonomy; to: Autonomy; rate: number; medidas: number }

/**
 * La revisión diaria (turno de reglas del Entrenador): caduca las propuestas viejas y baja un escalón a cada agente con
 * menos de DEMOTE_BELOW % de aciertos (con LEVEL_MIN_MEASURED medidas o más), salvo que ya haya bajado solo en los
 * últimos DEMOTE_COOLDOWN_DAYS días. Al dueño le avisa en el momento (urgente). Nunca sube a nadie.
 */
export async function levelPass(accountId: string, now = new Date()): Promise<Demotion[]> {
  await query(
    `UPDATE team_level_proposals SET status = 'caducada', decided_at = $2
      WHERE account_id = $1 AND status = 'propuesta' AND proposed_at < $2::timestamptz - make_interval(days => $3)`,
    [accountId, now, LEVEL_PROPOSAL_DAYS],
  );
  const scores = await agentScores(accountId, now);
  const out: Demotion[] = [];
  for (const [role, s] of scores) {
    if (!s.enough || s.rate === null || s.rate >= DEMOTE_BELOW) continue;
    const agent = await getAgent(accountId, role);
    const to = stepDown(agent.autonomy);
    if (!to) continue;
    const recent = await queryOne(
      `SELECT 1 FROM team_level_history WHERE account_id = $1 AND role = $2 AND changed_by = 'sistema' AND changed_at > $3::timestamptz - make_interval(days => $4)`,
      [accountId, role, now, DEMOTE_COOLDOWN_DAYS],
    );
    if (recent) continue;
    await ensureAgent(accountId, role);
    const changed = await withTransaction(async (c) => {
      // Solo si sigue en el nivel que se leyó (otro proceso o el dueño pudo cambiarlo a la vez).
      const r = await c.query(
        `UPDATE team_agents SET autonomy = $4, updated_at = now() WHERE account_id = $1 AND role = $2 AND autonomy = $3 RETURNING 1`,
        [accountId, role, agent.autonomy, to],
      );
      if (!r.rowCount) return false;
      await addHistory(c, {
        accountId, role, from: agent.autonomy, to, by: 'sistema', userId: null,
        reason: `Bajó solo: ${s.rate} % de aciertos en ${s.medidas} decisiones medidas (${SCORE_DAYS} días), menos de ${DEMOTE_BELOW} %.`,
        evidence: { porcentaje: s.rate, aciertos: s.aciertos, errores: s.errores, medidas: s.medidas, dias: SCORE_DAYS }, at: now,
      });
      await expirePending(c, accountId, role, now);
      return true;
    });
    if (!changed) continue;
    out.push({ role, from: agent.autonomy, to, rate: s.rate, medidas: s.medidas });
    await tellOwner(accountId, {
      source: 'entrenador', kind: 'hallazgo', urgency: 'agente_bajo_nivel', dedupeKey: `bajo_nivel:${role}:${to}`,
      title: `${CATALOG[role].title} bajó a «${AUTONOMY_NAME[to]}»`,
      body: `Su calificación cayó a ${s.rate} % de aciertos en ${s.medidas} decisiones medidas (${SCORE_DAYS} días), menos de ${DEMOTE_BELOW} %: pasó de «${AUTONOMY_NAME[agent.autonomy]}» a «${AUTONOMY_NAME[to]}». Revisa sus decisiones en el Equipo; subirlo otra vez es decisión tuya.`,
    });
  }
  return out;
}

/** Para el panel: la propuesta pendiente y los últimos cambios de nivel de cada agente. */
export async function levelsByRole(accountId: string): Promise<Map<string, { pending: LevelProposalRow | null; history: LevelHistoryRow[] }>> {
  const [pending, history] = await Promise.all([
    query<LevelProposalRow>(`SELECT * FROM team_level_proposals WHERE account_id = $1 AND status = 'propuesta'`, [accountId]),
    query<LevelHistoryRow>(
      `SELECT id::text, role, from_autonomy, to_autonomy, changed_by, user_id, reason, evidence, proposal_id, changed_at FROM (
         SELECT *, row_number() OVER (PARTITION BY role ORDER BY changed_at DESC, id DESC) AS n FROM team_level_history WHERE account_id = $1
       ) h WHERE n <= 5 ORDER BY role, changed_at DESC, id DESC`,
      [accountId],
    ),
  ]);
  const out = new Map<string, { pending: LevelProposalRow | null; history: LevelHistoryRow[] }>();
  const get = (r: string) => { const g = out.get(r) ?? { pending: null, history: [] }; out.set(r, g); return g; };
  for (const p of pending) get(p.role).pending = p;
  for (const h of history) get(h.role).history.push(h);
  return out;
}
