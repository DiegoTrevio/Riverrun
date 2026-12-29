/**
 * Cierra el lazo del Equipo con el motor creativo: el agente propone un pedido (pedir_contenido), el dueño lo aprueba,
 * el motor tarda minutos u horas y, al terminar, la pieza vuelve al agente que la pidió como tarea `pieza_terminada`
 * con los ids de las piezas y su encargo original. Así Contenido avisa con pieza_lista (con pieza_ids) al Probador, a
 * Campaña o a Orgánico, sin que nadie tenga que acordarse de revisar.
 */
import { queryOne, query, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { fidelityHold } from '../creative/fidelity.js';
import { isRole } from './catalog.js';
import { approvedTextOf } from './handoff.js';
import { getTask, sendSystemTask } from './store.js';

interface FinishedJob { id: string; account_id: string; kind: string; product_id: string | null }
const MAX_PIECES = 20;
const MAX_RETRIES = 10;

/** El encargo de un pedido. Si Contenido lo repitió desde el aviso de un trabajo que falló, es el del aviso, no el aviso. */
async function orderOf(accountId: string, taskId: string): Promise<{ id: string; payload: Record<string, unknown> } | null> {
  let task = await getTask(accountId, taskId);
  for (let i = 0; task?.kind === 'pieza_terminada' && i < MAX_RETRIES; i++) {
    const from = (task.payload.encargo as { tarea_id?: string } | undefined)?.tarea_id;
    const before = from ? await getTask(accountId, from) : null;
    if (!before) break;
    task = before;
  }
  return task;
}

/**
 * El dueño confirmó una pieza que esperaba su visto bueno (creative/fidelity.ts). Cuando ya no queda ninguna del trabajo
 * por confirmar, el agente que la pidió recibe otra vez pieza_terminada: con el primer aviso no podía pasarlas.
 */
export async function teamPiecesConfirmed(accountId: string, jobId: string): Promise<void> {
  const job = await queryOne<FinishedJob & { status: 'done' | 'error' | 'canceled' }>(`SELECT id, account_id, kind, product_id, status FROM creative_jobs WHERE id = $1 AND account_id = $2 AND status IN ('done', 'error', 'canceled')`, [jobId, accountId]);
  if (!job) return;
  const pieces = await query<{ meta: unknown }>(`SELECT meta FROM creative_assets WHERE job_id = $1 AND account_id = $2`, [jobId, accountId]);
  if (!pieces.some((p) => fidelityHold(p.meta))) await teamContentFinished(job, job.status, null, { confirmed: true });
}

type JobEnd = 'done' | 'error' | 'canceled';
type JobError = { code: string; message: string } | null;

export async function teamContentFinished(job: FinishedJob, status: JobEnd, error: JobError, o: { confirmed?: boolean } = {}): Promise<void> {
  try {
    // De uno en uno por trabajo: dos confirmaciones a la vez (o una mientras sale el primer aviso) no duplican ni pierden el aviso.
    await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`pieza_terminada:${job.id}`]);
      await tell(job, status, error, Boolean(o.confirmed));
    });
  } catch (e: unknown) {
    // Nunca tumba el cierre del trabajo: el dueño ve la pieza en Contenido igual.
    await logEvent({ level: 'error', source: 'system', message: `Equipo: no pude avisar que terminó el trabajo de contenido: ${e instanceof Error ? e.message : String(e)}`, accountId: job.account_id, details: { creative_job_id: job.id } }).catch(() => undefined);
  }
}

async function tell(job: FinishedJob, status: JobEnd, error: JobError, confirmed: boolean): Promise<void> {
  // La propuesta aprobada que creó este trabajo, si la hizo un agente del Equipo (su preview guarda quién y para qué tarea).
  const action = await queryOne<{ role: string | null; task_id: string | null; title: string }>(
    `SELECT preview->'meta'->>'team_role' AS role, preview->'meta'->>'team_task_id' AS task_id, title FROM copilot_actions
      WHERE account_id = $1 AND tool = 'pedir_contenido' AND status = 'done' AND result->>'trabajo_id' = $2
        AND preview->'meta' ? 'team_role' LIMIT 1`,
    [job.account_id, job.id],
  );
  if (!action?.role || !isRole(action.role)) return;
  // Un solo aviso por trabajo y estado (un trabajo «sin respuesta» que después sí termina avisa las dos cosas), y uno
  // más cuando el dueño confirma las piezas que el primer aviso trajo por confirmar.
  const told = await query<{ payload: { piezas?: { por_confirmar?: boolean }[] } }>(`SELECT payload FROM team_tasks WHERE account_id = $1 AND kind = 'pieza_terminada' AND payload->>'trabajo_id' = $2 AND payload->>'estado' = $3`, [job.account_id, job.id, status]);
  if (confirmed ? told.length !== 1 || !told[0].payload.piezas?.some((p) => p.por_confirmar) : told.length) return;
  const brief = action.task_id ? await orderOf(job.account_id, action.task_id) : null;
  const pieces = await query<{ id: string; kind: string; format: string; platform: string; meta: unknown }>(
    `SELECT id, kind, format, platform, meta FROM creative_assets WHERE job_id = $1 AND account_id = $2 AND kind IN ('image', 'video') ORDER BY created_at LIMIT $3`,
    [job.id, job.account_id, MAX_PIECES],
  );
  // El texto que aprobó el Revisor viaja con la pieza: sin él, Contenido tenía que escribir otro que nadie había revisado.
  const approved = brief ? await approvedTextOf(job.account_id, action.task_id!) ?? await approvedTextOf(job.account_id, brief.id) : null;
  const label = confirmed ? `${pieces.length} pieza(s) confirmada(s) por el dueño` : status === 'done' ? (pieces.length ? `${pieces.length} pieza(s) lista(s)` : 'terminó sin piezas') : status === 'canceled' ? 'se canceló' : 'falló';
  await sendSystemTask(job.account_id, action.role, 'pieza_terminada', `Contenido: ${job.kind} ${label}`, {
    trabajo_id: job.id, tipo: job.kind, estado: status,
    piezas: pieces.map((p) => ({ id: p.id, tipo: p.kind, formato: p.format.slice(0, 80), red: p.platform.slice(0, 40), ...(fidelityHold(p.meta) ? { por_confirmar: true } : {}) })),
    ...(error?.message?.trim() ? { error: error.message.trim().slice(0, 500) } : {}),
    ...(brief ? { encargo: { ...brief.payload, tarea_id: brief.id, ...(approved ? { texto_aprobado: approved } : {}) } } : {}),
  });
}
