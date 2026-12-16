/**
 * Planificador del equipo: cada minuto caduca lo que nadie tomó, devuelve a la bandeja lo que quedó trabado y despierta
 * a cada agente encendido que tiene tareas o al que ya le tocó por horario. Cada agente corre por su cuenta (con su
 * propio turno en la base): si uno falla, se apaga o se queda sin presupuesto, los demás siguen.
 *
 * Reparto justo entre clientes: los lugares (`config.team.maxConcurrent` en total y `maxPerAccount` por cuenta) se dan
 * por vueltas, empezando por la cuenta que lleva más tiempo sin turno; así una cuenta con sus 13 agentes pendientes no
 * deja esperando al único agente pendiente de otra.
 */
import { config } from '../config.js';
import { query } from '../db.js';
import { logEvent } from '../logs.js';
import { localParts, zonedToUtc, addDays } from '../automation/time.js';
import { DAY_KEYS, type Role, type Schedule } from './catalog.js';
import { runAgent, type TeamDeps } from './runner.js';
import * as ts from './store.js';

/** Turnos corriendo en este proceso, por `cuenta:rol`. */
const running = new Set<string>();
/** Cuándo se le dio turno por última vez a cada cuenta (contador creciente; más bajo = lleva más esperando). */
const lastServed = new Map<string, number>();
let served = 0;
const markServed = (accountId: string) => { lastServed.set(accountId, ++served); };
const runningIn = (accountId: string) => [...running].filter((k) => k.startsWith(`${accountId}:`)).length;

export interface Candidate { account_id: string; role: string; trigger: 'tarea' | 'horario' }

/**
 * Elige qué turnos arrancar: por vueltas entre cuentas (primero la que lleva más sin turno; una cuenta que nunca tuvo
 * va antes que todas), un turno por cuenta en cada vuelta, sin pasar del tope por cuenta (contando los que ya corren)
 * ni del total. Dentro de una cuenta, primero los que tienen tareas. Pura, para poder probar el reparto sin base.
 */
export function pickFair(candidates: Candidate[], o: { maxConcurrent: number; maxPerAccount: number; running: Iterable<string>; lastServed: ReadonlyMap<string, number> }): Candidate[] {
  const busy = [...o.running];
  const perAccount = new Map<string, number>();
  for (const k of busy) {
    const acc = k.slice(0, k.indexOf(':'));
    perAccount.set(acc, (perAccount.get(acc) ?? 0) + 1);
  }
  let total = busy.length;
  const queues = new Map<string, Candidate[]>();
  for (const c of candidates) {
    if (busy.includes(`${c.account_id}:${c.role}`)) continue;
    const q = queues.get(c.account_id) ?? [];
    q.push(c);
    queues.set(c.account_id, q);
  }
  for (const q of queues.values()) q.sort((a, b) => (a.trigger === b.trigger ? 0 : a.trigger === 'tarea' ? -1 : 1));
  // Orden estable: sin turno previo (0) primero; empates, en el orden en que llegaron.
  const order = [...queues.keys()].sort((a, b) => (o.lastServed.get(a) ?? 0) - (o.lastServed.get(b) ?? 0));
  const picked: Candidate[] = [];
  for (let progress = true; progress && total < o.maxConcurrent;) {
    progress = false;
    for (const acc of order) {
      if (total >= o.maxConcurrent) break;
      const q = queues.get(acc)!;
      if (!q.length || (perAccount.get(acc) ?? 0) >= o.maxPerAccount) continue;
      picked.push(q.shift()!);
      perAccount.set(acc, (perAccount.get(acc) ?? 0) + 1);
      total++;
      progress = true;
    }
  }
  return picked;
}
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

  const candidates: Candidate[] = [];
  for (const a of agents) {
    const key = `${a.account_id}:${a.role}`;
    if (running.has(key)) continue;
    if (withTasks.has(key)) candidates.push({ account_id: a.account_id, role: a.role, trigger: 'tarea' });
    else if (scheduleDue(a.schedule, tz.get(a.account_id) ?? 'America/Mexico_City', now, last.get(key) ?? null, a.enabled_at)) candidates.push({ account_id: a.account_id, role: a.role, trigger: 'horario' });
  }
  const picks = pickFair(candidates, { maxConcurrent: config.team.maxConcurrent, maxPerAccount: config.team.maxPerAccount, running, lastServed });
  const started: Promise<unknown>[] = [];
  for (const c of picks) {
    markServed(c.account_id);
    started.push(launch(deps, c.account_id, c.role as Role, c.trigger));
  }
  await Promise.allSettled(started);
  return { started: started.length };
}

function launch(deps: TeamDeps, accountId: string, role: Role, trigger: 'tarea' | 'horario' | 'manual'): Promise<unknown> {
  const key = `${accountId}:${role}`;
  running.add(key);
  const p: Promise<unknown> = runAgent(deps, accountId, role, trigger)
    .catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: el turno de ${role} falló: ${e?.message ?? e}`, accountId }))
    .finally(() => { running.delete(key); inflight.delete(p); });
  inflight.add(p);
  return p;
}

/**
 * «Correr ahora» desde el panel: arranca el turno sin esperarlo. `running`: ese agente ya está trabajando. `account_busy`:
 * la cuenta ya tiene su tope de turnos a la vez (se puede volver a pedir cuando termine alguno). No cuenta el tope total: lo
 * pidió una persona y es un solo turno.
 */
export function runNow(deps: TeamDeps, accountId: string, role: Role): 'started' | 'running' | 'account_busy' {
  if (running.has(`${accountId}:${role}`)) return 'running';
  if (runningIn(accountId) >= config.team.maxPerAccount) return 'account_busy';
  markServed(accountId);
  void launch(deps, accountId, role, 'manual');
  return 'started';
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
