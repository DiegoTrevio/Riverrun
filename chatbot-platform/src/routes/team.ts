import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireRole, targetAccount } from '../access.js';
import { platformAiCap } from '../ai/budget.js';
import { getPlan, getSubscription } from '../billing/service.js';
import { chargeWithExtras, offersTeam, setTeamAddon, teamAddonBlocker } from '../billing/social-extras.js';
import { taxPercent, teamChargeCents } from '../billing/tax.js';
import { ProviderError } from '../billing/types.js';
import { query } from '../db.js';
import { ownerStepUp } from '../identity/ownership.js';
import { limited } from '../identity/rate-limit.js';
import { teamAccess } from '../team/access.js';
import { enableRecommended, teamSetup } from '../team/setup.js';
import { providerFailure } from './billing.js';
import { AUTONOMIES, CATALOG, RETIRED_ROLES, ROLES, ScheduleSchema, autonomyRank, type Role } from '../team/catalog.js';
import { CONTRACTS, TASK_KINDS, URGENT } from '../team/contracts.js';
import { digestActive, pendingApprovals, queuedItems } from '../team/digest.js';
import { EVAL_CASES, evalSummary, hasEvals, requestEval } from '../team/evals.js';
import { MAX_ACTIVE_LESSONS, takesLessons } from '../team/lesson-rules.js';
import { LessonError, approveLesson, lessonsByRole, rejectLesson, retireLesson } from '../team/lessons.js';
import { MAX_ACTIVE_NOTICES, NoticeError, approveNotice, listNotices, rejectNotice, retireNotice } from '../team/seller-notices.js';
import { AUTONOMY_NAME, LevelError, approveLevel, levelsByRole, recordOwnerChange, rejectLevel } from '../team/levels.js';
import { MIN_MEASURED, SCORE_DAYS, agentScores, listDecisions } from '../team/measure.js';
import type { TeamDeps } from '../team/runner.js';
import { runNow } from '../team/scheduler.js';
import * as ts from '../team/store.js';
import { parse } from './util.js';

/**
 * Equipo de agentes (src/team/): ver a los 13 agentes, encenderlos, cambiar su horario, autonomía y tope del mes,
 * correrlos a mano, mandarles tareas, cancelar tareas, ver o borrar la memoria de cada uno y ver su calificación, sus
 * pruebas y sus decisiones medidas. Solo dueño y
 * administradores. El Copiloto, MCP y los propios agentes no usan estas rutas (no pueden cambiar al equipo).
 *
 * Se vende como complemento (src/team/access.ts): encender o apagar el complemento es del dueño con verificación
 * reciente, como cambiar de plan; «Primeros pasos» dice qué falta y enciende los agentes recomendados que ya pueden.
 */

const accountQuery = z.object({ account_id: z.string().uuid().optional() });
const accountOf = (req: any) => targetAccount(req.user, parse(accountQuery, { account_id: req.body?.account_id ?? req.query?.account_id }).account_id);
const roleParam = (req: any) => parse(z.object({ role: z.enum(ROLES) }), req.params).role as Role;
const idParam = (req: any) => parse(z.object({ id: z.string().uuid() }), req.params).id;

/** Un agente (o el Copiloto) nunca cambia la configuración del equipo ni se manda tareas por el panel. */
function humansOnly(req: any) {
  if (req.headers['x-copilot']) throw new HttpError(403, 'El equipo de agentes solo lo maneja una persona desde el panel.');
}

const AgentPatch = z.object({
  account_id: z.string().uuid().optional(),
  enabled: z.boolean().optional(),
  schedule: ScheduleSchema.optional(),
  autonomy: z.enum(AUTONOMIES).optional(),
  monthly_budget_usd: z.number().min(0).max(10000).optional(),
  model: z.string().trim().min(2).max(120).regex(/^[\w./:-]+$/).nullable().optional(),
}).strict();

const NewTaskBody = z.object({
  account_id: z.string().uuid().optional(),
  to: z.enum(ROLES),
  kind: z.enum(TASK_KINDS),
  title: z.string().trim().min(1).max(200),
  payload: z.record(z.string(), z.unknown()).default({}),
}).strict();

function asHttp(e: unknown): never {
  if (e instanceof ts.TaskError) throw new HttpError(e.code === 'limite' ? 429 : e.code === 'no_encontrado' ? 404 : 400, e.message);
  if (e instanceof NoticeError) {
    throw new HttpError(e.code === 'no_encontrado' ? 404 : e.code === 'ya_decidido' || e.code === 'lleno' || e.code === 'repetido' ? 409 : 400, e.message);
  }
  if (e instanceof LessonError || e instanceof LevelError) {
    throw new HttpError(e.code === 'no_encontrada' ? 404 : e.code === 'ya_decidida' || e.code === 'lleno' || e.code === 'caducada' || e.code === 'repetida' ? 409 : 400, e.message);
  }
  throw e;
}

const taskOut = (t: ts.TaskRow) => ({
  id: t.id, kind: t.kind, from: t.from_agent, to: t.to_agent, title: t.title, payload: t.payload, status: t.status, attempts: t.attempts,
  max_attempts: t.max_attempts, parent_id: t.parent_id, result: t.result, error: t.error, created_at: t.created_at, updated_at: t.updated_at,
  finished_at: t.finished_at, expires_at: t.expires_at,
});

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** El complemento para el panel: si se puede encender, su precio y el total mensual exacto con y sin él (con IVA). */
async function addonInfo(accountId: string) {
  const sub = await getSubscription(accountId);
  const plan = sub ? await getPlan(sub.plan_key) : null;
  if (!sub || !plan) return { on: false, available: false, blocked: 'Para encender el Equipo de agentes necesitas un plan activo.', price_cents: 0, net_cents: 0, currency: null, tax_percent: 0, ai_usd: 0, total_now_cents: 0, total_on_cents: 0, total_off_cents: 0 };
  const extras = Number(sub.social_extras ?? 0);
  const on = !!sub.team_addon;
  return {
    on,
    available: offersTeam(plan),
    // Apagarlo siempre se puede; encenderlo, solo con una suscripción que se ajuste sola.
    blocked: on ? '' : teamAddonBlocker(sub, plan),
    price_cents: teamChargeCents(plan),
    net_cents: Number(plan.team_addon_cents ?? 0),
    currency: plan.currency,
    tax_percent: taxPercent(plan.currency),
    ai_usd: Number(plan.team_ai_usd_per_month ?? 0),
    // Lo que se cobra hoy y lo que se cobraría desde el siguiente periodo encendiéndolo o apagándolo.
    total_now_cents: chargeWithExtras(plan, extras, !!sub.team_addon_billed),
    total_on_cents: chargeWithExtras(plan, extras, true),
    total_off_cents: chargeWithExtras(plan, extras, false),
  };
}

export async function teamRoutes(api: FastifyInstance, deps: TeamDeps) {
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/team', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const [agents, tasks, runs, spend, open, access, addon, cap, approvals, queued, digest, scores, evals] = await Promise.all([
      ts.listAgents(accountId),
      ts.listTasks(accountId, { limit: 60 }),
      ts.listRuns(accountId, { limit: 40 }),
      query<{ role: string; usd: number }>(
        `SELECT role, coalesce(sum(cost_usd), 0)::float8 AS usd FROM team_runs WHERE account_id = $1 AND started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' GROUP BY role`,
        [accountId],
      ),
      query<{ to_agent: string; n: number }>(`SELECT to_agent, count(*)::int AS n FROM team_tasks WHERE account_id = $1 AND status IN ('open', 'claimed', 'waiting') GROUP BY to_agent`, [accountId]),
      teamAccess(accountId),
      addonInfo(accountId),
      platformAiCap(accountId),
      pendingApprovals(accountId),
      queuedItems(accountId, 30),
      digestActive(accountId),
      agentScores(accountId),
      evalSummary(accountId),
    ]);
    const [lessons, levels, notices] = await Promise.all([lessonsByRole(accountId), levelsByRole(accountId), listNotices(accountId)]);
    const monthUsd = spend.reduce((n, s) => n + Number(s.usd), 0);
    const spent = new Map(spend.map((s) => [s.role, Number(s.usd)]));
    const pending = new Map(open.map((o) => [o.to_agent, o.n]));
    const lastRun = new Map<string, ts.RunRow>();
    for (const r of runs) if (!lastRun.has(r.role)) lastRun.set(r.role, r);
    return {
      agents: agents.map((a) => {
        const def = CATALOG[a.role];
        const last = lastRun.get(a.role);
        return {
          role: a.role, title: def.title, summary: def.summary, kind: def.kind, tools: def.tools, accepts: def.accepts, sends: def.sends,
          enabled: a.enabled, schedule: a.schedule, autonomy: a.autonomy, max_autonomy: def.autonomy, monthly_budget_usd: a.monthly_budget_usd,
          spent_month_usd: Math.round((spent.get(a.role) ?? 0) * 10000) / 10000, model: a.model,
          running: !!a.running_until && new Date(a.running_until).getTime() > Date.now(), thread_id: a.thread_id, open_tasks: pending.get(a.role) ?? 0,
          last_run: last ? { status: last.status, trigger: last.trigger, summary: last.summary, error: last.error, started_at: last.started_at } : null,
          // Calificación de 30 días (src/team/measure.ts): sin porcentaje con menos de MIN_MEASURED decisiones medidas.
          score: (() => {
            const sc = scores.get(a.role)!;
            return { rate: sc.rate, enough: sc.enough, aciertos: sc.aciertos, errores: sc.errores, neutrales: sc.neutrales, pendientes: sc.pendientes, days: SCORE_DAYS, min_measured: MIN_MEASURED };
          })(),
          // Pruebas fijas (src/team/evals.ts): la última terminada y si hay una pendiente.
          evals: (() => {
            if (!hasEvals(a.role)) return null;
            const e = evals.get(a.role);
            const l = e?.last;
            return {
              cases: EVAL_CASES[a.role]?.length ?? 0, pending: !!e?.pending,
              last: l ? { status: l.status, passed: l.passed, total: l.total, reason: l.reason, model: l.model, finished_at: l.finished_at, failed: (l.results ?? []).filter((r) => !r.ok).map((r) => ({ caso: r.caso, fallas: r.fallas, error: r.error ?? null })) } : null,
            };
          })(),
          // Lecciones (src/team/lessons.ts): activas, propuestas por el Entrenador y las últimas retiradas. Solo de esta cuenta.
          lessons: takesLessons(a.role) ? { max_active: MAX_ACTIVE_LESSONS, ...(lessons.get(a.role) ?? { active: [], proposed: [], retired: [] }) } : null,
          // Avisos del equipo al Vendedor (src/team/seller-notices.ts): los activos, los que esperan al dueño y los últimos que ya no aplican.
          notices: a.role === 'vendedor' ? { max_active: MAX_ACTIVE_NOTICES, ...notices } : null,
          // Nivel (src/team/levels.ts): la propuesta de subirlo que espera al dueño y los últimos cambios con quién y por qué.
          level: (() => {
            const g = levels.get(a.role);
            const p = g?.pending;
            return {
              pending: p ? { id: p.id, from: p.from_autonomy, to: p.to_autonomy, evidence: p.evidence, proposed_at: p.proposed_at } : null,
              history: (g?.history ?? []).map((x) => ({ from: x.from_autonomy, to: x.to_autonomy, by: x.changed_by, reason: x.reason, changed_at: x.changed_at })),
            };
          })(),
        };
      }),
      // Quién puede usar el Equipo, el complemento y lo que lleva gastado este mes contra la IA que suma el complemento.
      access: { allowed: access.allowed, reason: access.reason, message: access.message },
      addon,
      spend: {
        month_usd: round4(monthUsd),
        allowance_usd: access.addon ? addon.ai_usd : null,
        platform_cap_usd: cap,
        by_agent: spend.map((s) => ({ role: s.role, usd: round4(Number(s.usd)) })).sort((a, b) => b.usd - a.usd),
      },
      tasks: tasks.map(taskOut),
      runs: runs.map((r) => ({ id: r.id, role: r.role, trigger: r.trigger, status: r.status, cost_usd: Number(r.cost_usd), steps: r.steps, summary: r.summary, error: r.error, task_id: r.task_id, started_at: r.started_at, finished_at: r.finished_at })),
      // Lo que el dueño puede mandar y a quién.
      owner_kinds: TASK_KINDS.filter((k) => CONTRACTS[k].fromOwner).map((k) => ({ kind: k, about: CONTRACTS[k].about, to: ROLES.filter((r) => CATALOG[r].kind === 'ia' && CATALOG[r].accepts.includes(k)) })),
      // Lo que espera al dueño: propuestas vigentes de cada agente (se aprueban en su conversación del Copiloto) y lo que
      // va en el próximo resumen del día. `digest`: si hay resumen diario (el Jefe encendido); si no, todo llega al momento.
      approvals: {
        digest,
        proposals: approvals.map((a) => ({ role: a.role, title: a.title, thread_id: a.thread_id, count: a.count })),
        queued: queued.filter((q) => q.kind !== 'aprobacion').map((q) => ({ id: q.id, kind: q.kind, source: q.source, title: q.title, body: q.body, created_at: q.created_at })),
        urgent: Object.entries(URGENT).map(([key, about]) => ({ key, about })),
      },
      // Agentes que ya no existen y siguen en el historial (p. ej. el Reporte semanal, que ahora hace el Jefe).
      retired_roles: RETIRED_ROLES,
    };
  });

  api.put('/api/team/agents/:role', admins, async (req: any) => {
    humansOnly(req);
    const role = roleParam(req);
    const body = parse(AgentPatch, req.body ?? {});
    const accountId = await accountOf(req);
    if (body.autonomy && autonomyRank(body.autonomy) > autonomyRank(CATALOG[role].autonomy)) {
      throw new HttpError(400, `${CATALOG[role].title} puede tener como máximo la autonomía «${CATALOG[role].autonomy}».`);
    }
    const { account_id: _a, ...patch } = body;
    void _a;
    if (patch.enabled) {
      const access = await teamAccess(accountId);
      if (!access.allowed) throw new HttpError(402, access.message, undefined, { code: 'team_addon' });
    }
    try {
      const prev = await ts.getAgent(accountId, role);
      const before = prev.model;
      const a = await ts.updateAgent(accountId, role, patch, req.user.id);
      // Cada cambio de nivel queda en su historial (quién y por qué) y caduca la propuesta de subirlo que esperaba.
      if (patch.autonomy && a.autonomy !== prev.autonomy) await recordOwnerChange(accountId, role, prev.autonomy, a.autonomy, req.user.id);
      // Cambiar el modelo no se bloquea: quedan pendientes sus pruebas y las corre el Entrenador en su siguiente turno.
      const evalsPending = patch.model !== undefined && (patch.model ?? null) !== before && hasEvals(role);
      if (evalsPending) await requestEval(accountId, role, 'modelo', req.user.id);
      return { role, enabled: a.enabled, schedule: a.schedule, autonomy: a.autonomy, monthly_budget_usd: a.monthly_budget_usd, model: a.model, evals_pending: evalsPending };
    } catch (e) { asHttp(e); }
  });

  /** «Correr ahora»: el turno arranca en el servidor y el panel va viendo el historial. */
  api.post('/api/team/agents/:role/run', admins, async (req: any, reply) => {
    humansOnly(req);
    const role = roleParam(req);
    const accountId = await accountOf(req);
    if (await limited(`team-run:${accountId}:${role}`, 5, 10 * 60_000)) throw new HttpError(429, 'Ya lo corriste varias veces; espera unos minutos.');
    const agent = await ts.getAgent(accountId, role);
    if (!agent.enabled) throw new HttpError(409, `Enciende a ${CATALOG[role].title} antes de correrlo.`);
    const result = runNow(deps, accountId, role);
    return reply.code(202).send({ started: result === 'started', running: result === 'running', account_busy: result === 'account_busy' });
  });

  /**
   * Encender o apagar el complemento. Del dueño con verificación reciente (como cambiar de plan): cambia lo que se le
   * cobra. Al apagarlo, si la cuenta ya no tiene acceso por otra razón, se apagan sus agentes (memoria y tareas quedan).
   */
  api.post('/api/team/addon', { ...admins, ...ownerStepUp }, async (req: any) => {
    humansOnly(req);
    const { on } = parse(z.object({ account_id: z.string().uuid().optional(), on: z.boolean() }).strict(), req.body ?? {});
    const accountId = await accountOf(req);
    if (await limited(`team-addon:${accountId}`, 10, 60 * 60_000)) throw new HttpError(429, 'Cambiaste el complemento varias veces; espera un rato.');
    try {
      await setTeamAddon(accountId, on);
    } catch (e) {
      if (e instanceof ProviderError) throw await providerFailure(e, on ? 'encender el Equipo de agentes' : 'apagar el Equipo de agentes');
      throw e;
    }
    let disabled = 0;
    if (!on && !(await teamAccess(accountId)).allowed) {
      disabled = (await query(`UPDATE team_agents SET enabled = false, updated_by = $2, updated_at = now() WHERE account_id = $1 AND enabled RETURNING role`, [accountId, req.user.id])).length;
    }
    return { addon: await addonInfo(accountId), agents_disabled: disabled };
  });

  /** «Primeros pasos»: qué falta para que el equipo trabaje y qué agentes conviene encender primero. */
  api.get('/api/team/setup', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const { access, items, recommended } = await teamSetup(accountId);
    return { access: { allowed: access.allowed, reason: access.reason, message: access.message }, items, recommended };
  });

  /** «Encender los recomendados»: solo los que ya tienen lo que necesitan; dice cuáles se saltó y por qué. */
  api.post('/api/team/recommended', admins, async (req: any) => {
    humansOnly(req);
    const accountId = await accountOf(req);
    const access = await teamAccess(accountId);
    if (!access.allowed) throw new HttpError(402, access.message, undefined, { code: 'team_addon' });
    return enableRecommended(accountId, req.user.id);
  });

  api.post('/api/team/tasks', admins, async (req: any) => {
    humansOnly(req);
    const body = parse(NewTaskBody, req.body ?? {});
    const accountId = await accountOf(req);
    if (await limited(`team-task:${accountId}`, 30, 60 * 60_000)) throw new HttpError(429, 'Mandaste muchas tareas en la última hora.');
    try {
      const task = await ts.sendTask({ accountId, from: 'owner', to: body.to, kind: body.kind, title: body.title, payload: body.payload, createdBy: req.user.id });
      const agent = await ts.getAgent(accountId, body.to);
      return { task: taskOut(task), agent_enabled: agent.enabled };
    } catch (e) { asHttp(e); }
  });

  api.post('/api/team/tasks/:id/cancel', admins, async (req: any) => {
    humansOnly(req);
    const id = parse(z.object({ id: z.string().uuid() }), req.params).id;
    const accountId = await accountOf(req);
    const task = await ts.cancelTask(accountId, id);
    if (!task) {
      const exists = await ts.getTask(accountId, id);
      if (!exists) throw new HttpError(404, 'No existe esa tarea');
      throw new HttpError(409, 'Esa tarea ya terminó');
    }
    return { task: taskOut(task) };
  });

  /** Las decisiones de un agente con su resultado medido (o vacío) y sus cifras, las más nuevas primero. */
  api.get('/api/team/agents/:role/decisions', admins, async (req: any) => {
    const role = roleParam(req);
    const accountId = await accountOf(req);
    const q = parse(z.object({ page: z.coerce.number().int().min(1).max(1000).default(1), limit: z.coerce.number().int().min(1).max(50).default(20) }), {
      page: req.query?.page, limit: req.query?.limit,
    });
    const { decisions, total } = await listDecisions(accountId, role, q.page, q.limit);
    return { decisions, total, page: q.page, limit: q.limit };
  });

  /**
   * Lecciones (etapa 3): el dueño o un administrador aprueba, rechaza o retira lo que propuso el Entrenador. Aprobar la
   * 11.ª activa de un agente se rechaza (409): primero retira una. Cambiar las activas deja pendientes sus pruebas.
   */
  for (const action of ['approve', 'reject', 'retire'] as const) {
    api.post(`/api/team/lessons/:id/${action}`, admins, async (req: any) => {
      humansOnly(req);
      const id = idParam(req);
      const body = parse(z.object({ account_id: z.string().uuid().optional(), reason: z.string().trim().max(300).optional() }).strict(), req.body ?? {});
      const accountId = await accountOf(req);
      if (await limited(`team-lesson:${accountId}`, 60, 60 * 60_000)) throw new HttpError(429, 'Hiciste muchos cambios a las lecciones en la última hora.');
      try {
        const l = action === 'approve' ? await approveLesson(accountId, id, req.user.id)
          : action === 'reject' ? await rejectLesson(accountId, id, req.user.id)
            : await retireLesson(accountId, id, req.user.id, body.reason || 'La retiraste en el panel.');
        return { lesson: { id: l.id, role: l.role, text: l.text, status: l.status }, evals_pending: action !== 'reject' && hasEvals(l.role as Role) };
      } catch (e) { asHttp(e); }
    });
  }

  /**
   * Avisos al Vendedor: el dueño o un administrador aprueba, rechaza o retira lo que propusieron Calidad de chats e
   * Inventario y precios. Aprobar el 11.º activo se rechaza (409): primero retira uno. El Vendedor lo usa (o deja de
   * usarlo) desde su siguiente respuesta.
   */
  for (const action of ['approve', 'reject', 'retire'] as const) {
    api.post(`/api/team/notices/:id/${action}`, admins, async (req: any) => {
      humansOnly(req);
      const id = idParam(req);
      const body = parse(z.object({ account_id: z.string().uuid().optional(), reason: z.string().trim().max(300).optional() }).strict(), req.body ?? {});
      const accountId = await accountOf(req);
      if (await limited(`team-notice:${accountId}`, 60, 60 * 60_000)) throw new HttpError(429, 'Hiciste muchos cambios a los avisos en la última hora.');
      try {
        const n = action === 'approve' ? await approveNotice(accountId, id, req.user.id)
          : action === 'reject' ? await rejectNotice(accountId, id, req.user.id)
            : await retireNotice(accountId, id, req.user.id, body.reason || 'Lo retiraste en el panel.');
        return { notice: { id: n.id, from: n.from_role, text: n.text, status: n.status, expires_at: n.expires_at } };
      } catch (e) { asHttp(e); }
    });
  }

  /**
   * Subir de nivel: solo el dueño o un administrador aprueba lo que propuso el Entrenador (como cambiar la autonomía en
   * el panel). La autonomía cambia solo al aprobar; nunca más que el máximo de su ficha.
   */
  for (const action of ['approve', 'reject'] as const) {
    api.post(`/api/team/levels/:id/${action}`, admins, async (req: any) => {
      humansOnly(req);
      const id = idParam(req);
      parse(z.object({ account_id: z.string().uuid().optional() }).strict(), req.body ?? {});
      const accountId = await accountOf(req);
      if (await limited(`team-level:${accountId}`, 30, 60 * 60_000)) throw new HttpError(429, 'Hiciste muchos cambios de nivel en la última hora.');
      try {
        const p = action === 'approve' ? await approveLevel(accountId, id, req.user.id) : await rejectLevel(accountId, id, req.user.id);
        const agent = await ts.getAgent(accountId, p.role as Role);
        return { proposal: { id: p.id, role: p.role, from: p.from_autonomy, to: p.to_autonomy, status: p.status }, autonomy: agent.autonomy, autonomy_name: AUTONOMY_NAME[agent.autonomy] };
      } catch (e) { asHttp(e); }
    });
  }

  api.get('/api/team/agents/:role/notes', admins, async (req: any) => {
    const role = roleParam(req);
    const accountId = await accountOf(req);
    const notes = await ts.listNotes(accountId, role);
    return { notes: notes.map((n) => ({ id: n.id, note: n.note, created_at: n.created_at })) };
  });

  api.delete('/api/team/agents/:role/notes', admins, async (req: any) => {
    humansOnly(req);
    const role = roleParam(req);
    const accountId = await accountOf(req);
    return { deleted: await ts.clearNotes(accountId, role) };
  });
}
