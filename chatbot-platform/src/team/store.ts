/**
 * Datos del equipo de agentes: configuración de cada agente, la bandeja de tareas (con plazos, reintentos y caducidad),
 * la memoria de cada agente y su historial. Todo filtra por cuenta: un negocio nunca ve ni toca lo de otro.
 */
import { query, queryOne, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { accountOwner } from '../identity/ownership.js';
import { notifyUsers } from '../automation/store.js';
import { CATALOG, isRole, type Autonomy, type Role, type RoleDef, type Schedule, ScheduleSchema } from './catalog.js';
import { CONTRACTS, checkPayload, isTaskKind, issues, type TaskKind, type UrgentKind } from './contracts.js';
import { tellOwner } from './digest.js';

/** Lo que dura tomada una tarea sin señales de vida antes de volver a la bandeja. */
export const TASK_LEASE_MS = 10 * 60_000;
/** Lo que dura el turno de un agente sin señales de vida (si el proceso se cae, otro lo puede correr). */
export const AGENT_LEASE_MS = 15 * 60_000;
/** Una tarea sin tomar caduca a los 7 días. */
export const TASK_TTL_DAYS = 7;
/** Tareas que un agente puede mandar por hora (un agente en bucle no llena la bandeja). */
export const TASKS_PER_HOUR = 30;
/** Largo máximo de una cadena de tareas (dueño → jefe → estratega → …): corta ciclos entre agentes. */
export const MAX_CHAIN = 8;
/** Notas que guarda cada agente (las más nuevas). */
export const MAX_NOTES = 50;
/** Tareas abiertas por agente: más que esto, la bandeja de ese agente no recibe más hasta que avance. */
export const MAX_OPEN_PER_AGENT = 50;

export const TERMINAL = ['done', 'failed', 'cancelled', 'expired'] as const;
export type TaskStatus = 'open' | 'claimed' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'expired';

export interface AgentRow {
  account_id: string; role: Role; enabled: boolean; enabled_at: Date | null; model: string | null; schedule: Schedule;
  monthly_budget_usd: number; autonomy: Autonomy; thread_id: string | null; running_until: Date | null; updated_at: Date | null;
}

export interface TaskRow {
  id: string; account_id: string; kind: TaskKind; from_agent: string; to_agent: string; title: string; payload: Record<string, unknown>;
  status: TaskStatus; attempts: number; max_attempts: number; lease_until: Date | null; due_at: Date | null; expires_at: Date | null;
  parent_id: string | null; result: Record<string, unknown> | null; error: string; created_by: string | null; created_at: Date; updated_at: Date;
  finished_at: Date | null;
}

export interface RunRow {
  id: string; account_id: string; role: string; task_id: string | null; trigger: 'horario' | 'tarea' | 'manual';
  status: 'running' | 'ok' | 'error' | 'skipped'; cost_usd: string; tokens: number; steps: number; summary: string; error: string;
  started_at: Date; finished_at: Date | null;
}

/** Error al mandar una tarea: el mensaje lo ve el agente (o el dueño) tal cual. */
export class TaskError extends Error {
  constructor(public code: 'datos_invalidos' | 'sin_permiso' | 'limite' | 'no_encontrado', message: string) {
    super(message);
  }
}

// --- Agentes ---------------------------------------------------------------------------------------------------------

/** La configuración de un agente: la de su fila o, si no tiene, la del catálogo (apagado). */
function withDefaults(accountId: string, role: Role, row: Partial<AgentRow> | null): AgentRow {
  const def = CATALOG[role];
  const schedule = ScheduleSchema.safeParse(row?.schedule);
  return {
    account_id: accountId, role,
    enabled: row?.enabled ?? false,
    enabled_at: row?.enabled_at ?? null,
    model: row?.model ?? null,
    schedule: schedule.success ? schedule.data : def.schedule,
    monthly_budget_usd: row?.monthly_budget_usd !== undefined ? Number(row.monthly_budget_usd) : def.budgetUsd,
    // Nunca más que la del catálogo, aunque la fila diga otra cosa. Sin fila, el nivel con que empieza.
    autonomy: row?.autonomy && rank(row.autonomy) <= rank(def.autonomy) ? row.autonomy : startAutonomy(role),
    thread_id: row?.thread_id ?? null,
    running_until: row?.running_until ?? null,
    updated_at: row?.updated_at ?? null,
  };
}
const rank = (a: Autonomy) => ['read', 'approve', 'reversible'].indexOf(a);
/**
 * Nivel con que empieza un agente nuevo: el máximo del catálogo, salvo «reversible», que se gana. Quien puede llegar a
 * hacer cambios sin preguntar (Campaña) empieza pidiendo aprobación y sube cuando el Entrenador lo propone con buena
 * calificación (80 % en 20 decisiones medidas) y el dueño lo aprueba (src/team/levels.ts).
 */
export function startAutonomy(role: Role): Autonomy {
  const max = CATALOG[role].autonomy;
  return max === 'reversible' ? 'approve' : max;
}

export async function getAgent(accountId: string, role: Role): Promise<AgentRow> {
  const row = await queryOne<AgentRow>(`SELECT * FROM team_agents WHERE account_id = $1 AND role = $2`, [accountId, role]);
  return withDefaults(accountId, role, row);
}

export async function listAgents(accountId: string): Promise<AgentRow[]> {
  const rows = await query<AgentRow>(`SELECT * FROM team_agents WHERE account_id = $1`, [accountId]);
  const byRole = new Map(rows.filter((r) => isRole(r.role)).map((r) => [r.role, r]));
  return (Object.keys(CATALOG) as Role[]).map((role) => withDefaults(accountId, role, byRole.get(role) ?? null));
}

/** Fila con los valores del catálogo, para poder tomar el turno o guardar su hilo aunque nunca se haya configurado. */
export async function ensureAgent(accountId: string, role: Role): Promise<void> {
  const def = CATALOG[role];
  await query(
    `INSERT INTO team_agents (account_id, role, schedule, monthly_budget_usd, autonomy) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [accountId, role, JSON.stringify(def.schedule), def.budgetUsd, startAutonomy(role)],
  );
}

export async function updateAgent(accountId: string, role: Role, patch: {
  enabled?: boolean; model?: string | null; schedule?: Schedule; monthly_budget_usd?: number; autonomy?: Autonomy;
}, userId: string | null): Promise<AgentRow> {
  const def = CATALOG[role];
  if (patch.autonomy && rank(patch.autonomy) > rank(def.autonomy)) {
    throw new TaskError('sin_permiso', `${def.title} puede tener como máximo la autonomía «${def.autonomy}».`);
  }
  await ensureAgent(accountId, role);
  const row = await queryOne<AgentRow>(
    `UPDATE team_agents SET
        enabled = coalesce($3, enabled),
        enabled_at = CASE WHEN $3 IS TRUE AND NOT enabled THEN now() ELSE enabled_at END,
        model = CASE WHEN $4::boolean THEN $5 ELSE model END,
        schedule = coalesce($6::jsonb, schedule),
        monthly_budget_usd = coalesce($7, monthly_budget_usd),
        autonomy = coalesce($8, autonomy),
        updated_by = $9, updated_at = now()
      WHERE account_id = $1 AND role = $2 RETURNING *`,
    [accountId, role, patch.enabled ?? null, patch.model !== undefined, patch.model ?? null,
      patch.schedule ? JSON.stringify(patch.schedule) : null, patch.monthly_budget_usd ?? null, patch.autonomy ?? null, userId],
  );
  return withDefaults(accountId, role, row);
}

/** Toma el turno del agente: el mismo agente nunca corre dos veces a la vez (en este ni en otro proceso). */
export async function leaseAgent(accountId: string, role: Role): Promise<boolean> {
  await ensureAgent(accountId, role);
  const row = await queryOne(
    `UPDATE team_agents SET running_until = now() + make_interval(secs => $3)
      WHERE account_id = $1 AND role = $2 AND (running_until IS NULL OR running_until < now()) RETURNING role`,
    [accountId, role, AGENT_LEASE_MS / 1000],
  );
  return !!row;
}

export async function renewAgentLease(accountId: string, role: Role): Promise<void> {
  await query(`UPDATE team_agents SET running_until = now() + make_interval(secs => $3) WHERE account_id = $1 AND role = $2 AND running_until IS NOT NULL`, [accountId, role, AGENT_LEASE_MS / 1000]);
}

export async function releaseAgent(accountId: string, role: Role): Promise<void> {
  await query(`UPDATE team_agents SET running_until = NULL WHERE account_id = $1 AND role = $2`, [accountId, role]);
}

export async function setAgentThread(accountId: string, role: Role, threadId: string): Promise<void> {
  await query(`UPDATE team_agents SET thread_id = $3 WHERE account_id = $1 AND role = $2`, [accountId, role, threadId]);
}

// --- Bandeja ---------------------------------------------------------------------------------------------------------

export interface NewTask {
  accountId: string;
  /** 'owner' (el dueño, desde el panel) o la clave del agente que la manda. */
  from: 'owner' | Role;
  /** 'owner' o la clave del agente que la recibe. */
  to: 'owner' | Role;
  kind: string;
  title: string;
  payload: unknown;
  parentId?: string | null;
  createdBy?: string | null;
  dueAt?: Date | null;
}

/**
 * Quién quiere enterarse de que llegó una tarea nueva a la bandeja de un agente. El planificador la usa para despertar al
 * que la recibe en ese momento (src/team/scheduler.ts, `enableInstantWake`); sin nadie suscrito, la recoge la vuelta de
 * cada minuto.
 */
export type TaskSentListener = (accountId: string, to: Role) => void;
let taskSentListener: TaskSentListener | null = null;
export function onTaskSent(fn: TaskSentListener | null): void { taskSentListener = fn; }

/**
 * Manda una tarea revisando su contrato: el que la manda puede mandar ese tipo, el que la recibe lo acepta, los datos
 * cumplen el contrato y existen en la cuenta, la cadena no es demasiado larga y el que la manda no está en bucle. Una
 * tarea al dueño queda entregada al momento: el reporte y lo urgente le llegan en el momento; lo demás, en el resumen
 * diario del Jefe (src/team/digest.ts).
 */
export async function sendTask(t: NewTask): Promise<TaskRow> {
  if (!isTaskKind(t.kind)) throw new TaskError('datos_invalidos', `No existe el tipo de tarea «${t.kind}».`);
  const kind = t.kind;
  const contract = CONTRACTS[kind];
  if (contract.systemOnly) throw new TaskError('sin_permiso', 'Ese tipo de tarea solo lo crea el sistema.');
  if (t.from === 'owner') {
    if (!contract.fromOwner) throw new TaskError('sin_permiso', `El dueño no manda tareas de tipo «${kind}».`);
  } else if (!CATALOG[t.from].sends.includes(kind)) {
    throw new TaskError('sin_permiso', `${CATALOG[t.from].title} no puede mandar tareas de tipo «${kind}». Puede mandar: ${CATALOG[t.from].sends.join(', ') || 'ninguna'}.`);
  }
  if (t.to === 'owner') {
    if (!contract.toOwner) throw new TaskError('sin_permiso', `Las tareas de tipo «${kind}» no van al dueño.`);
  } else {
    const target = CATALOG[t.to];
    // Los de reglas también tienen bandeja, pero solo para los tipos de su contrato (el Auditor recibe ventas; Seguimiento,
    // interesados sin cierre) y los procesan con reglas fijas, sin IA.
    if (!target.accepts.includes(kind)) {
      throw new TaskError('sin_permiso', target.accepts.length
        ? `${target.title} no recibe tareas de tipo «${kind}». Recibe: ${target.accepts.join(', ')}.`
        : `${target.title} trabaja con reglas fijas y no recibe tareas.`);
    }
    if (t.to === t.from) throw new TaskError('sin_permiso', 'Un agente no se manda tareas a sí mismo.');
  }
  const title = String(t.title ?? '').trim().slice(0, 200);
  if (!title) throw new TaskError('datos_invalidos', 'La tarea necesita un título.');
  const parsed = contract.payload.safeParse(t.payload ?? {});
  if (!parsed.success) throw new TaskError('datos_invalidos', `Los datos no cumplen el contrato de «${kind}»: ${issues(parsed.error)}`);
  const payload = parsed.data as Record<string, unknown>;
  const wrong = await checkPayload(t.accountId, kind, payload);
  if (wrong) throw new TaskError('datos_invalidos', wrong);

  if (t.parentId) {
    const depth = (await queryOne<{ n: number }>(
      `WITH RECURSIVE chain AS (SELECT id, parent_id, 1 AS n FROM team_tasks WHERE id = $1 AND account_id = $2
        UNION ALL SELECT p.id, p.parent_id, c.n + 1 FROM team_tasks p JOIN chain c ON p.id = c.parent_id WHERE c.n < 20)
       SELECT max(n)::int AS n FROM chain`,
      [t.parentId, t.accountId],
    ))?.n ?? 0;
    if (!depth) throw new TaskError('no_encontrado', 'La tarea de origen no existe.');
    if (depth >= MAX_CHAIN) throw new TaskError('limite', `Esta cadena de tareas ya tiene ${depth} pasos: entrega tu resultado en lugar de pasar otra.`);
  }
  if (t.from !== 'owner') {
    const sent = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1 AND from_agent = $2 AND created_at > now() - interval '1 hour'`, [t.accountId, t.from]))?.n ?? 0;
    if (sent >= TASKS_PER_HOUR) throw new TaskError('limite', 'Ya mandaste muchas tareas en la última hora; entrega lo que tienes.');
  }
  if (t.to !== 'owner') {
    const open = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1 AND to_agent = $2 AND status IN ('open', 'claimed', 'waiting')`, [t.accountId, t.to]))?.n ?? 0;
    if (open >= MAX_OPEN_PER_AGENT) throw new TaskError('limite', `${CATALOG[t.to].title} ya tiene ${open} tareas pendientes.`);
  }

  const toOwner = t.to === 'owner';
  const row = (await queryOne<TaskRow>(
    `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, status, parent_id, created_by, due_at, expires_at, finished_at, result)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $7 = 'open' THEN now() + make_interval(days => $11) END,
             CASE WHEN $7 = 'done' THEN now() END, CASE WHEN $7 = 'done' THEN '{"entregado_al_dueno": true}'::jsonb END)
     RETURNING *`,
    [t.accountId, kind, t.from, t.to, title, JSON.stringify(payload), toOwner ? 'done' : 'open', t.parentId ?? null, t.createdBy ?? null, t.dueAt ?? null, TASK_TTL_DAYS],
  ))!;
  if (toOwner) {
    const who = t.from === 'owner' ? 'Tu equipo' : CATALOG[t.from].title;
    const body = ownerBody(kind, payload);
    if (kind === 'reporte') {
      // El reporte del lunes es para leerse ese día: le llega en el momento.
      await notifyOwner(t.accountId, `${who}: ${title}`, body);
    } else {
      // Campañas listas y hallazgos: al resumen diario del Jefe, salvo los urgentes (lista cerrada URGENT).
      const urgency = kind === 'hallazgo' && typeof payload.urgencia === 'string' ? payload.urgencia as UrgentKind : null;
      await tellOwner(t.accountId, {
        source: t.from === 'owner' ? 'sistema' : t.from, kind: kind === 'campana_lista' ? 'campana_lista' : 'hallazgo',
        title: urgency ? title : `${who}: ${title}`, body, urgency, dedupeKey: urgency ? `${urgency}:${t.from}:${title}` : null,
      });
    }
  } else if (row.status === 'open' && taskSentListener) {
    // Despierta al que la recibe al instante; si algo falla, la vuelta de cada minuto la recoge igual.
    try { taskSentListener(t.accountId, t.to as Role); } catch { /* nunca tumba el envío */ }
  }
  return row;
}

function ownerBody(kind: TaskKind, p: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const key of ['resumen', 'hallazgo', 'periodo'] as const) if (typeof p[key] === 'string') lines.push(p[key] as string);
  for (const key of ['cifras', 'evidencia', 'recomendaciones', 'pendiente_de_aprobar'] as const) {
    if (Array.isArray(p[key]) && (p[key] as unknown[]).length) lines.push((p[key] as string[]).map((x) => `• ${x}`).join('\n'));
  }
  if (typeof p.sugerencia === 'string') lines.push(`Sugerencia: ${p.sugerencia}`);
  if (kind === 'campana_lista') lines.push('Revísala en Equipo (si hay propuestas pendientes en el Copiloto) y en Anuncios: no se lanza ni gasta hasta que la apruebes.');
  return lines.join('\n\n').slice(0, 2000) || 'Revisa el equipo en el panel.';
}

/**
 * Tarea que crea el sistema (no un agente): avisos y piezas terminadas. Se salta los permisos de quién manda qué, pero
 * revisa su contrato igual que las demás y despierta al agente que la recibe.
 */
export async function sendSystemTask(accountId: string, to: Role, kind: TaskKind, title: string, payload: unknown): Promise<TaskRow | null> {
  const contract = CONTRACTS[kind];
  if (!contract.systemOnly) throw new TaskError('sin_permiso', `Las tareas de tipo «${kind}» las manda un agente.`);
  const parsed = contract.payload.safeParse(payload ?? {});
  if (!parsed.success) throw new TaskError('datos_invalidos', `Los datos no cumplen el contrato de «${kind}»: ${issues(parsed.error)}`);
  const row = await queryOne<TaskRow>(
    `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, expires_at)
     VALUES ($1, $2, 'sistema', $3, $4, $5, now() + make_interval(days => $6)) RETURNING *`,
    [accountId, kind, to, title.trim().slice(0, 200) || kind, JSON.stringify(parsed.data), TASK_TTL_DAYS],
  );
  if (row && taskSentListener) {
    try { taskSentListener(accountId, to); } catch { /* nunca tumba el envío */ }
  }
  return row;
}

/** Persona a la que se avisa: el dueño de la cuenta (la regla única de src/identity/ownership.ts). */
export async function ownerIds(accountId: string): Promise<string[]> {
  const owner = await accountOwner(accountId);
  return owner ? [owner.id] : [];
}

export async function notifyOwner(accountId: string, title: string, body: string): Promise<void> {
  const ids = await ownerIds(accountId);
  if (!ids.length) return;
  await notifyUsers(accountId, ids, { kind: 'alert', title: title.slice(0, 200), body, link: '#/equipo' })
    .catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: no se pudo avisar al dueño: ${e?.message ?? e}`, accountId }));
}

/** Toma la tarea abierta más antigua del agente (si dos procesos la quieren, solo uno la obtiene). */
export async function claimTask(accountId: string, role: Role, taskId?: string): Promise<TaskRow | null> {
  return queryOne<TaskRow>(
    `UPDATE team_tasks SET status = 'claimed', attempts = attempts + 1, lease_until = now() + make_interval(secs => $3), updated_at = now()
      WHERE id = (SELECT id FROM team_tasks WHERE account_id = $1 AND to_agent = $2 AND status = 'open' AND (due_at IS NULL OR due_at <= now())
                    AND ($4::uuid IS NULL OR id = $4) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [accountId, role, TASK_LEASE_MS / 1000, taskId ?? null],
  );
}

export async function renewTaskLease(id: string): Promise<void> {
  await query(`UPDATE team_tasks SET lease_until = now() + make_interval(secs => $2) WHERE id = $1 AND status = 'claimed'`, [id, TASK_LEASE_MS / 1000]);
}

export async function getTask(accountId: string, id: string): Promise<TaskRow | null> {
  return queryOne<TaskRow>(`SELECT * FROM team_tasks WHERE id = $1 AND account_id = $2`, [id, accountId]);
}

/** Tareas que pasó esta tarea (sus partes), con lo que devolvieron. */
export async function childTasks(accountId: string, parentId: string): Promise<TaskRow[]> {
  return query<TaskRow>(`SELECT * FROM team_tasks WHERE account_id = $1 AND parent_id = $2 ORDER BY created_at`, [accountId, parentId]);
}

/** Entrega la tarea con su resultado (solo si sigue tomada por quien la entrega). */
export async function deliverTask(task: TaskRow, result: Record<string, unknown>): Promise<boolean> {
  const row = await queryOne<TaskRow>(
    `UPDATE team_tasks SET status = 'done', result = $2, lease_until = NULL, finished_at = now(), updated_at = now(), error = ''
      WHERE id = $1 AND status = 'claimed' RETURNING *`,
    [task.id, JSON.stringify(result)],
  );
  if (row) {
    await wakeParent(row);
    await returnVerdict(row).catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: no se pudo devolver el dictamen: ${e?.message ?? e}`, accountId: row.account_id }).catch(() => undefined));
  }
  return !!row;
}

/**
 * Un texto que un agente mandó a revisión sin estar en una tarea (Orgánico, en su revisión diaria): sin tarea que
 * despertar, el dictamen se quedaba guardado y la publicación nunca se preparaba. Vuelve como aviso, con el mismo texto.
 */
async function returnVerdict(task: TaskRow): Promise<void> {
  if (task.kind !== 'revision_marca' || task.parent_id || !isRole(task.from_agent) || CATALOG[task.from_agent].kind !== 'ia') return;
  if (!(await getAgent(task.account_id, task.from_agent)).enabled) return;
  const { que, texto, producto_id, pieza_ids } = task.payload as Record<string, unknown>;
  const { dictamen, motivos } = (task.result ?? {}) as Record<string, unknown>;
  await sendSystemTask(task.account_id, task.from_agent, 'aviso', `Dictamen «${dictamen}»: ${task.title}`, {
    tarea_id: task.id, estado: 'done', titulo: task.title, dictamen, motivos, que, texto, producto_id, pieza_ids,
  });
}

/**
 * El agente terminó su turno sin entregar: si pasó partes a otros que siguen abiertas, la tarea espera sus resultados;
 * si no, vuelve a la bandeja (o falla si ya agotó sus intentos).
 */
export async function releaseTask(task: TaskRow, reason: string): Promise<TaskStatus> {
  const pending = (await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM team_tasks WHERE parent_id = $1 AND status NOT IN ('done', 'failed', 'cancelled', 'expired')`,
    [task.id],
  ))?.n ?? 0;
  if (pending) {
    // Esperar no gasta intento: el que se gastó fue el de este turno, que sí avanzó (repartió el trabajo).
    await query(`UPDATE team_tasks SET status = 'waiting', lease_until = NULL, attempts = greatest(attempts - 1, 0), updated_at = now() WHERE id = $1 AND status = 'claimed'`, [task.id]);
    // La última parte pudo terminar justo antes de ponerla en espera: sin esto, nadie la despertaría.
    return (await wakeParent({ parent_id: task.id })) ? 'open' : 'waiting';
  }
  const current = await queryOne<TaskRow>(`SELECT * FROM team_tasks WHERE id = $1`, [task.id]);
  if (!current || current.status !== 'claimed') return (current?.status ?? 'cancelled') as TaskStatus;
  // Si una parte terminó durante este turno (el Revisor contestó enseguida), el turno avanzó: tampoco gasta intento.
  const advanced = await queryOne(`SELECT 1 FROM team_tasks WHERE parent_id = $1 AND finished_at > $2 LIMIT 1`, [task.id, task.updated_at]);
  if (advanced) {
    await query(`UPDATE team_tasks SET status = 'open', lease_until = NULL, attempts = greatest(attempts - 1, 0), updated_at = now() WHERE id = $1 AND status = 'claimed'`, [task.id]);
    return 'open';
  }
  if (current.attempts >= current.max_attempts) {
    await failTask(current, reason || 'El agente no la terminó después de varios intentos.');
    return 'failed';
  }
  await query(`UPDATE team_tasks SET status = 'open', lease_until = NULL, error = $2, updated_at = now() WHERE id = $1 AND status = 'claimed'`, [task.id, reason.slice(0, 500)]);
  return 'open';
}

export async function failTask(task: TaskRow, reason: string): Promise<void> {
  const row = await queryOne<TaskRow>(
    `UPDATE team_tasks SET status = 'failed', error = $2, lease_until = NULL, finished_at = now(), updated_at = now()
      WHERE id = $1 AND status IN ('open', 'claimed', 'waiting') RETURNING *`,
    [task.id, reason.slice(0, 500)],
  );
  if (row) await afterEnd(row, reason);
}

/** Cancela una tarea y las partes que pasó (que todavía no terminan). */
export async function cancelTask(accountId: string, id: string): Promise<TaskRow | null> {
  const rows = await query<TaskRow>(
    `WITH RECURSIVE tree AS (SELECT id FROM team_tasks WHERE id = $1 AND account_id = $2
        UNION ALL SELECT c.id FROM team_tasks c JOIN tree t ON c.parent_id = t.id WHERE c.account_id = $2)
     UPDATE team_tasks SET status = 'cancelled', lease_until = NULL, finished_at = now(), updated_at = now(), error = 'Cancelada por el dueño.'
      WHERE id IN (SELECT id FROM tree) AND status IN ('open', 'claimed', 'waiting') RETURNING *`,
    [id, accountId],
  );
  const own = rows.find((r) => r.id === id) ?? null;
  if (own) await wakeParent(own);
  return own;
}

/** Al terminar todas sus partes, la tarea que esperaba vuelve a la bandeja de su agente para que junte los resultados. */
async function wakeParent(task: Pick<TaskRow, 'parent_id'>): Promise<boolean> {
  if (!task.parent_id) return false;
  const parent = await queryOne<{ account_id: string; to_agent: string }>(
    `UPDATE team_tasks p SET status = 'open', updated_at = now()
      WHERE p.id = $1 AND p.status = 'waiting'
        AND NOT EXISTS (SELECT 1 FROM team_tasks c WHERE c.parent_id = p.id AND c.status NOT IN ('done', 'failed', 'cancelled', 'expired'))
      RETURNING p.account_id, p.to_agent`,
    [task.parent_id],
  );
  if (parent && isRole(parent.to_agent) && taskSentListener) {
    try { taskSentListener(parent.account_id, parent.to_agent); } catch { /* nunca tumba la entrega */ }
  }
  return !!parent;
}

/**
 * Una tarea que falló o caducó: quien la mandó se entera (un agente recibe un aviso en su bandeja; el dueño, una
 * notificación) y la tarea que la esperaba sigue.
 */
async function afterEnd(task: TaskRow, reason: string): Promise<void> {
  const woke = await wakeParent(task);
  if (task.kind === 'aviso') return;
  // Si la tarea de origen espera sus partes, quien la pasó vuelve a ella con esta falla a la vista: un aviso aparte lo
  // pondría a resolver lo mismo dos veces. Si está a la mitad de su turno sí se le avisa, porque puede entregar sin verla.
  if (woke || (task.parent_id && await queryOne(`SELECT 1 FROM team_tasks WHERE id = $1 AND account_id = $2 AND status = 'waiting'`, [task.parent_id, task.account_id]))) return;
  const label = task.status === 'expired' ? 'caducó' : 'no se pudo terminar';
  const target = CATALOG[task.to_agent as Role]?.title ?? task.to_agent;
  if (isRole(task.from_agent) && CATALOG[task.from_agent].kind === 'ia') {
    await query(
      `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, expires_at) VALUES ($1, 'aviso', 'sistema', $2, $3, $4, now() + make_interval(days => $5))`,
      [task.account_id, task.from_agent, `La tarea «${task.title}» ${label}`.slice(0, 200),
        JSON.stringify({ tarea_id: task.id, estado: task.status, titulo: task.title, motivo: reason.slice(0, 500) }), TASK_TTL_DAYS],
    );
  } else {
    await notifyOwner(task.account_id, `Equipo: la tarea «${task.title}» ${label}`, `${target} no la terminó. ${reason}`.slice(0, 2000));
  }
  await logEvent({ level: 'warn', source: 'system', message: `Equipo: la tarea «${task.title}» (${task.kind}) ${label}`, accountId: task.account_id, details: { team_task_id: task.id, to: task.to_agent, reason: reason.slice(0, 300) } }).catch(() => undefined);
}

/** Tareas que nadie tomó a tiempo: caducan y su remitente se entera. */
export async function expireTasks(): Promise<number> {
  const rows = await query<TaskRow>(
    `UPDATE team_tasks SET status = 'expired', lease_until = NULL, finished_at = now(), updated_at = now(), error = 'Nadie la tomó a tiempo.'
      WHERE id IN (SELECT id FROM team_tasks WHERE status IN ('open', 'waiting') AND expires_at < now() LIMIT 200) RETURNING *`,
  );
  for (const r of rows) await afterEnd(r, 'Nadie la tomó a tiempo (¿el agente está apagado?).');
  return rows.length;
}

/** Tareas tomadas cuyo plazo venció (el proceso se cayó o se trabó): vuelven a la bandeja o fallan si agotaron intentos. */
export async function reclaimTasks(): Promise<number> {
  const rows = await query<TaskRow>(
    `SELECT * FROM team_tasks WHERE status = 'claimed' AND lease_until < now() ORDER BY lease_until LIMIT 200`,
  );
  for (const r of rows) {
    if (r.attempts >= r.max_attempts) await failTask(r, 'El agente se detuvo varias veces sin terminarla.');
    else await query(`UPDATE team_tasks SET status = 'open', lease_until = NULL, error = 'El agente se detuvo sin terminarla; se reintenta.', updated_at = now() WHERE id = $1 AND status = 'claimed' AND lease_until < now()`, [r.id]);
  }
  return rows.length;
}

export async function listTasks(accountId: string, o: { role?: string; limit?: number } = {}): Promise<TaskRow[]> {
  return query<TaskRow>(
    `SELECT * FROM team_tasks WHERE account_id = $1 AND ($2::text IS NULL OR to_agent = $2 OR from_agent = $2)
      ORDER BY (status IN ('open', 'claimed', 'waiting')) DESC, updated_at DESC LIMIT $3`,
    [accountId, o.role ?? null, Math.min(o.limit ?? 50, 200)],
  );
}

/** Cuántas tareas abiertas tiene cada agente de la cuenta (para el planificador). */
export async function openInboxes(): Promise<{ account_id: string; to_agent: string }[]> {
  return query(
    `SELECT DISTINCT t.account_id, t.to_agent FROM team_tasks t JOIN team_agents a ON a.account_id = t.account_id AND a.role = t.to_agent AND a.enabled
       JOIN accounts acc ON acc.id = t.account_id AND acc.active
      WHERE t.status = 'open' AND (t.due_at IS NULL OR t.due_at <= now()) LIMIT 500`,
  );
}

// --- Memoria ---------------------------------------------------------------------------------------------------------

export async function addNote(accountId: string, role: Role, note: string): Promise<void> {
  await withTransaction(async (c) => {
    await c.query(`INSERT INTO team_memory (account_id, role, note) VALUES ($1, $2, $3)`, [accountId, role, note.slice(0, 500)]);
    await c.query(
      `DELETE FROM team_memory WHERE id IN (SELECT id FROM team_memory WHERE account_id = $1 AND role = $2 ORDER BY created_at DESC, id DESC OFFSET $3)`,
      [accountId, role, MAX_NOTES],
    );
  });
}

export async function listNotes(accountId: string, role: Role, limit = MAX_NOTES): Promise<{ id: string; note: string; created_at: Date }[]> {
  return query(`SELECT id::text AS id, note, created_at FROM team_memory WHERE account_id = $1 AND role = $2 ORDER BY created_at DESC, id DESC LIMIT $3`, [accountId, role, limit]);
}

export async function clearNotes(accountId: string, role: Role): Promise<number> {
  return (await query(`DELETE FROM team_memory WHERE account_id = $1 AND role = $2 RETURNING id`, [accountId, role])).length;
}

// --- Historial -------------------------------------------------------------------------------------------------------

export async function startRun(accountId: string, role: Role, trigger: RunRow['trigger'], taskId: string | null): Promise<RunRow> {
  return (await queryOne<RunRow>(`INSERT INTO team_runs (account_id, role, trigger, task_id) VALUES ($1, $2, $3, $4) RETURNING *`, [accountId, role, trigger, taskId]))!;
}

export async function finishRun(id: string, o: { status: 'ok' | 'error' | 'skipped'; cost?: number; tokens?: number; steps?: number; summary?: string; error?: string; taskId?: string | null }): Promise<void> {
  await query(
    `UPDATE team_runs SET status = $2, cost_usd = $3, tokens = $4, steps = $5, summary = $6, error = $7, task_id = coalesce($8, task_id), finished_at = now() WHERE id = $1`,
    [id, o.status, Math.max(0, o.cost ?? 0), Math.max(0, Math.round(o.tokens ?? 0)), o.steps ?? 0, (o.summary ?? '').slice(0, 1000), (o.error ?? '').slice(0, 500), o.taskId ?? null],
  );
}

/** Una vez por hora como mucho se anota que el agente se saltó su turno por el mismo motivo (no llena el historial). */
export async function recordSkip(accountId: string, role: Role, trigger: RunRow['trigger'], reason: string): Promise<string | null> {
  const recent = await queryOne(`SELECT 1 FROM team_runs WHERE account_id = $1 AND role = $2 AND status = 'skipped' AND error = $3 AND started_at > now() - interval '1 hour'`, [accountId, role, reason.slice(0, 500)]);
  if (recent) return null;
  const row = await queryOne<{ id: string }>(
    `INSERT INTO team_runs (account_id, role, trigger, status, error, finished_at) VALUES ($1, $2, $3, 'skipped', $4, now()) RETURNING id`,
    [accountId, role, trigger, reason.slice(0, 500)],
  );
  return row?.id ?? null;
}

/** Lo que gastó el agente este mes (UTC). */
export async function monthSpend(accountId: string, role: Role): Promise<number> {
  const row = await queryOne<{ usd: number }>(
    `SELECT coalesce(sum(cost_usd), 0)::float8 AS usd FROM team_runs WHERE account_id = $1 AND role = $2 AND started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [accountId, role],
  );
  return Number(row?.usd ?? 0);
}

/** El último turno por horario (para saber si ya le tocó). */
export async function lastScheduledRun(accountId: string, role: Role, exceptRunId: string | null = null): Promise<Date | null> {
  const row = await queryOne<{ at: Date | null }>(
    `SELECT max(started_at) AS at FROM team_runs WHERE account_id = $1 AND role = $2 AND trigger = 'horario' AND status <> 'skipped' AND ($3::uuid IS NULL OR id <> $3)`,
    [accountId, role, exceptRunId],
  );
  return row?.at ?? null;
}

export async function listRuns(accountId: string, o: { role?: string; limit?: number } = {}): Promise<RunRow[]> {
  return query<RunRow>(
    `SELECT * FROM team_runs WHERE account_id = $1 AND ($2::text IS NULL OR role = $2) ORDER BY started_at DESC LIMIT $3`,
    [accountId, o.role ?? null, Math.min(o.limit ?? 30, 200)],
  );
}

/** Agentes encendidos de cuentas activas (para el planificador). */
export async function enabledAgents(): Promise<AgentRow[]> {
  const rows = await query<AgentRow>(
    `SELECT t.* FROM team_agents t JOIN accounts a ON a.id = t.account_id AND a.active WHERE t.enabled LIMIT 5000`,
  );
  return rows.filter((r) => isRole(r.role)).map((r) => withDefaults(r.account_id, r.role, r));
}

export type { RoleDef };
