/**
 * Planificador del equipo: cada minuto caduca lo que nadie tomó, devuelve a la bandeja lo que quedó trabado y despierta
 * a cada agente encendido que tiene tareas o al que ya le tocó por horario. Cada agente corre por su cuenta (con su
 * propio turno en la base): si uno falla, se apaga o se queda sin presupuesto, los demás siguen.
 */
import { query } from '../db.js';
import { logEvent } from '../logs.js';
import { localParts, zonedToUtc, addDays } from '../automation/time.js';
import { DAY_KEYS, type Role, type Schedule } from './catalog.js';
import { runAgent, type TeamDeps } from './runner.js';
import * as ts from './store.js';

/** Agentes corriendo a la vez en este proceso (todas las cuentas). */
export const MAX_CONCURRENT = 4;
const running = new Set<string>();
/** El proceso se está cerrando: el planificador ya no arranca turnos. */
let closing = false;
const inflight = new Set<Promise<unknown>>();

/** El último momento (UTC) en que le tocaba correr según su horario, o null si no tiene horario. */
export function lastSlot(schedule: Schedule, timezone: string, now: Date): Date | null {
  if (schedule.kind === 'off') return null;
  const local = localParts(now, timezone);
  if (schedule.kind === 'hourly') return zonedToUtc(local.date, `${local.time.slice(0, 2)}:00`, timezone);
  const hh = `${String(schedule.hour).padStart(2, '0')}:00`;
  for (let back = 0; back <= 7; back++) {
    const date = addDays(local.date, -back);
    const at = zonedToUtc(date, hh, timezone);
    if (at.getTime() > now.getTime()) continue;
    if (schedule.kind === 'daily') return at;
    const day = DAY_KEYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];
    if (day === schedule.day) return at;
  }
  return null;
}

/** ¿Ya le toca? Solo cuenta un horario posterior a su último turno por horario y a cuando lo encendieron. */
export function scheduleDue(schedule: Schedule, timezone: string, now: Date, lastRun: Date | null, enabledAt: Date | null): boolean {
  const slot = lastSlot(schedule, timezone, now);
  if (!slot) return false;
  const since = Math.max(lastRun ? new Date(lastRun).getTime() : 0, enabledAt ? new Date(enabledAt).getTime() : 0);
  return slot.getTime() > since;
}

/**
 * Una vuelta del planificador. Devuelve cuántos turnos arrancó y espera a que terminen (el intervalo no la espera; las
 * pruebas sí, para avanzar paso a paso).
 */
export async function tickTeam(deps: TeamDeps, now = new Date()): Promise<{ started: number }> {
  await ts.expireTasks();
  await ts.reclaimTasks();
  const agents = await ts.enabledAgents();
  if (!agents.length) return { started: 0 };
  const accounts = [...new Set(agents.map((a) => a.account_id))];
  const [zones, lastRuns, inboxes] = await Promise.all([
    query<{ id: string; timezone: string }>(`SELECT id, coalesce(settings->>'timezone', 'America/Mexico_City') AS timezone FROM accounts WHERE id = ANY($1::uuid[])`, [accounts]),
    query<{ account_id: string; role: string; at: Date }>(
      `SELECT account_id, role, max(started_at) AS at FROM team_runs WHERE account_id = ANY($1::uuid[]) AND trigger = 'horario' AND status <> 'skipped' GROUP BY account_id, role`,
      [accounts],
    ),
    ts.openInboxes(),
  ]);
  const tz = new Map(zones.map((z) => [z.id, z.timezone]));
  const last = new Map(lastRuns.map((r) => [`${r.account_id}:${r.role}`, r.at]));
  const withTasks = new Set(inboxes.map((i) => `${i.account_id}:${i.to_agent}`));

  const started: Promise<unknown>[] = [];
  for (const a of agents) {
    if (running.size >= MAX_CONCURRENT) break;
    const key = `${a.account_id}:${a.role}`;
    if (running.has(key)) continue;
    let trigger: 'tarea' | 'horario' | null = null;
    if (withTasks.has(key)) trigger = 'tarea';
    else if (scheduleDue(a.schedule, tz.get(a.account_id) ?? 'America/Mexico_City', now, last.get(key) ?? null, a.enabled_at)) trigger = 'horario';
    if (!trigger) continue;
    running.add(key);
    const p = runAgent(deps, a.account_id, a.role as Role, trigger)
      .catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: el turno de ${a.role} falló: ${e?.message ?? e}`, accountId: a.account_id }))
      .finally(() => { running.delete(key); inflight.delete(p); });
    inflight.add(p);
    started.push(p);
  }
  await Promise.allSettled(started);
  return { started: started.length };
}

/** «Correr ahora» desde el panel: arranca el turno sin esperarlo (si ya corre, no hace nada). */
export function runNow(deps: TeamDeps, accountId: string, role: Role): boolean {
  const key = `${accountId}:${role}`;
  if (running.has(key)) return false;
  running.add(key);
  const p = runAgent(deps, accountId, role, 'manual')
    .catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: el turno de ${role} falló: ${e?.message ?? e}`, accountId }))
    .finally(() => { running.delete(key); inflight.delete(p); });
  inflight.add(p);
  return true;
}

/** Arranca el planificador (cada minuto). Devuelve con qué detenerlo. */
export function startTeam(deps: TeamDeps, everyMs = 60_000): () => void {
  let stopped = false;
  const tick = () => {
    if (stopped || closing) return;
    void tickTeam(deps).catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: falló el planificador: ${e?.message ?? e}` }));
  };
  const first = setTimeout(tick, 15_000);
  const timer = setInterval(tick, everyMs);
  first.unref?.();
  timer.unref?.();
  return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
}

/** Al apagar el proceso: espera (con tope) a que terminen los turnos en curso; los demás vuelven a la bandeja solos. */
export async function settleTeam(ms = 20_000): Promise<void> {
  closing = true;
  if (!inflight.size) return;
  await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, ms))]);
}
