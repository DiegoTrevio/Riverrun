/**
 * Planificador del equipo: cada minuto caduca lo que nadie tomó, devuelve a la bandeja lo que quedó trabado y despierta
 * a cada agente encendido que tiene tareas o al que ya le tocó por horario. Cada agente corre por su cuenta (con su
 * propio turno en la base): si uno falla, se apaga o se queda sin presupuesto, los demás siguen.
 *
 * Reparto justo entre clientes: los lugares (`config.team.maxConcurrent` en total y `maxPerAccount` por cuenta) se dan
 * por vueltas, empezando por la cuenta que lleva más tiempo sin turno; así una cuenta con sus 13 agentes pendientes no
 * deja esperando al único agente pendiente de otra.
 *
 * Carril de reglas: los agentes de reglas (sin IA, segundos por turno) corren aparte y no cuentan contra esos topes;
 * tienen su propio tope (`RULES_LANE_MAX` en total, `RULES_LANE_PER_ACCOUNT` por cuenta) para no saturar la base.
 *
 * Horarios escalonados: cada cuenta corre en su propio minuto (0 a 57, de 3 en 3) según su id, para que no arranquen
 * todas las cuentas a la misma hora en punto.
 */
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { localParts, zonedToUtc, addDays } from '../automation/time.js';
import { CATALOG, DAY_KEYS, isRole, type Role, type Schedule } from './catalog.js';
import { flushStaleDigests } from './digest.js';
import { runAgent, type TeamDeps } from './runner.js';
import * as ts from './store.js';

/** Turnos con IA corriendo en este proceso, por `cuenta:rol`. */
const running = new Set<string>();
/** Turnos de reglas corriendo en este proceso (su propio carril). */
const runningRules = new Set<string>();
/** Tope del carril de reglas: en total y por cuenta. */
export const RULES_LANE_MAX = 16;
export const RULES_LANE_PER_ACCOUNT = 3;
/** ¿Corre con reglas (carril aparte)? */
export const isRulesRole = (role: string) => isRole(role) && CATALOG[role].kind === 'reglas';

/**
 * Minuto de la hora en que corren los agentes de la cuenta (0 a 57, de 3 en 3): estable para cada cuenta (sale de su
 * id), así no arrancan todas las cuentas a la vez.
 */
export function accountOffsetMinutes(accountId: string): number {
  // FNV-1a de 32 bits.
  let h = 0x811c9dc5;
  for (let i = 0; i < accountId.length; i++) {
    h ^= accountId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % 20) * 3;
}
/** Cuándo se le dio turno por última vez a cada cuenta (contador creciente; más bajo = lleva más esperando). */
const lastServed = new Map<string, number>();
let served = 0;
const markServed = (accountId: string) => { lastServed.set(accountId, ++served); };
const runningIn = (accountId: string) => [...running].filter((k) => k.startsWith(`${accountId}:`)).length;
const runningRulesIn = (accountId: string) => [...runningRules].filter((k) => k.startsWith(`${accountId}:`)).length;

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
/**
 * Los dos carriles: los turnos con IA se reparten con los topes de la configuración (contando los que ya corren con IA);
 * los de reglas, con los topes de su carril (contando solo los de reglas). Unos nunca ocupan los lugares de los otros.
 * Pura, para probarla sin base.
 */
export function pickLanes(candidates: Candidate[], o: { maxConcurrent: number; maxPerAccount: number; running: Iterable<string>; runningRules: Iterable<string>; lastServed: ReadonlyMap<string, number> }): Candidate[] {
  return [
    ...pickFair(candidates.filter((c) => !isRulesRole(c.role)), { maxConcurrent: o.maxConcurrent, maxPerAccount: o.maxPerAccount, running: o.running, lastServed: o.lastServed }),
    ...pickFair(candidates.filter((c) => isRulesRole(c.role)), { maxConcurrent: RULES_LANE_MAX, maxPerAccount: RULES_LANE_PER_ACCOUNT, running: o.runningRules, lastServed: o.lastServed }),
  ];
}

/** El proceso se está cerrando: el planificador ya no arranca turnos. */
let closing = false;
const inflight = new Set<Promise<unknown>>();

/**
 * El último momento (UTC) en que le tocaba correr según su horario, o null si no tiene horario. `offset`: el minuto de
 * la hora de su cuenta (`accountOffsetMinutes`); con 0, a la hora en punto.
 */
export function lastSlot(schedule: Schedule, timezone: string, now: Date, offset = 0): Date | null {
  if (schedule.kind === 'off') return null;
  const local = localParts(now, timezone);
  const mm = String(Math.max(0, Math.min(59, Math.trunc(offset)))).padStart(2, '0');
  if (schedule.kind === 'hourly') {
    const at = zonedToUtc(local.date, `${local.time.slice(0, 2)}:${mm}`, timezone);
    // Si esta hora todavía no llega a su minuto, el último fue el de la hora anterior.
    return at.getTime() > now.getTime() ? new Date(at.getTime() - 3600_000) : at;
  }
  const hh = `${String(schedule.hour).padStart(2, '0')}:${mm}`;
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
export function scheduleDue(schedule: Schedule, timezone: string, now: Date, lastRun: Date | null, enabledAt: Date | null, offset = 0): boolean {
  const slot = lastSlot(schedule, timezone, now, offset);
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
  // Red de seguridad del resumen diario: lo que lleva más de 26 horas esperando sale aunque el Jefe no haya corrido.
  await flushStaleDigests();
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

  const ai: Candidate[] = [];
  const rules: Candidate[] = [];
  for (const a of agents) {
    const key = `${a.account_id}:${a.role}`;
    if (running.has(key) || runningRules.has(key)) continue;
    const lane = isRulesRole(a.role) ? rules : ai;
    if (withTasks.has(key)) lane.push({ account_id: a.account_id, role: a.role, trigger: 'tarea' });
    else if (scheduleDue(a.schedule, tz.get(a.account_id) ?? 'America/Mexico_City', now, last.get(key) ?? null, a.enabled_at, accountOffsetMinutes(a.account_id))) {
      lane.push({ account_id: a.account_id, role: a.role, trigger: 'horario' });
    }
  }
  const picks = pickLanes([...ai, ...rules], { maxConcurrent: config.team.maxConcurrent, maxPerAccount: config.team.maxPerAccount, running, runningRules, lastServed });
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
  const lane = isRulesRole(role) ? runningRules : running;
  lane.add(key);
  const p: Promise<unknown> = runAgent(deps, accountId, role, trigger)
    .catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: el turno de ${role} falló: ${e?.message ?? e}`, accountId }))
    .finally(() => { lane.delete(key); inflight.delete(p); });
  inflight.add(p);
  return p;
}

/**
 * «Correr ahora» desde el panel: arranca el turno sin esperarlo. `running`: ese agente ya está trabajando. `account_busy`:
 * la cuenta ya tiene su tope de turnos con IA a la vez (se puede volver a pedir cuando termine alguno). No cuenta el tope
 * total: lo pidió una persona y es un solo turno. Los de reglas van por su carril: nunca esperan por los de IA.
 */
export function runNow(deps: TeamDeps, accountId: string, role: Role): 'started' | 'running' | 'account_busy' {
  const key = `${accountId}:${role}`;
  if (running.has(key) || runningRules.has(key)) return 'running';
  if (!isRulesRole(role) && runningIn(accountId) >= config.team.maxPerAccount) return 'account_busy';
  markServed(accountId);
  void launch(deps, accountId, role, 'manual');
  return 'started';
}

/** Despertares al instante de cada cuenta en el día (UTC). Vive en memoria: al reiniciar el proceso vuelve a cero. */
const wakes = new Map<string, { day: string; n: number; warned: boolean }>();
let wakeDeps: TeamDeps | null = null;

export type WakeResult = 'started' | 'running' | 'busy' | 'limit' | 'off';

/**
 * Despierta al instante al agente que acaba de recibir una tarea, sin esperar la vuelta de cada minuto. Respeta los mismos
 * topes que el planificador (por cuenta y en total; los de reglas, los de su carril). Si no hay lugar, el agente ya está
 * trabajando, está apagado o la cuenta llegó a su tope de despertares del día (`TEAM_WAKES_PER_DAY`, frena ciclos entre
 * agentes que gastan IA sin parar), no hace nada: la tarea queda en su bandeja y la recoge la vuelta de cada minuto.
 */
export async function wakeAgent(accountId: string, role: Role, now = new Date()): Promise<WakeResult> {
  const deps = wakeDeps;
  if (!deps || closing || config.team.wakesPerDay <= 0) return 'off';
  const key = `${accountId}:${role}`;
  if (running.has(key) || runningRules.has(key)) return 'running';
  const agent = await queryOne<{ enabled: boolean }>(`SELECT enabled FROM team_agents WHERE account_id = $1 AND role = $2`, [accountId, role]);
  if (!agent?.enabled || closing) return 'off';
  // Pudo arrancar mientras se leía la base.
  if (running.has(key) || runningRules.has(key)) return 'running';
  if (isRulesRole(role)) {
    if (runningRules.size >= RULES_LANE_MAX || runningRulesIn(accountId) >= RULES_LANE_PER_ACCOUNT) return 'busy';
  } else if (running.size >= config.team.maxConcurrent || runningIn(accountId) >= config.team.maxPerAccount) {
    return 'busy';
  }
  const day = now.toISOString().slice(0, 10);
  let w = wakes.get(accountId);
  if (!w || w.day !== day) { w = { day, n: 0, warned: false }; wakes.set(accountId, w); }
  if (w.n >= config.team.wakesPerDay) {
    if (!w.warned) {
      w.warned = true;
      await logEvent({
        level: 'warn', source: 'system', accountId,
        message: `Equipo: la cuenta llegó a ${config.team.wakesPerDay} despertares al instante entre agentes hoy; el resto del día los agentes toman su trabajo en la vuelta de cada minuto.`,
      }).catch(() => undefined);
    }
    return 'limit';
  }
  w.n++;
  markServed(accountId);
  void launch(deps, accountId, role, 'tarea');
  return 'started';
}

/** Enciende el despertar al instante (lo hace `startTeam`; las pruebas lo encienden solas). Devuelve con qué apagarlo. */
export function enableInstantWake(deps: TeamDeps): () => void {
  wakeDeps = deps;
  ts.onTaskSent((accountId, role) => {
    void wakeAgent(accountId, role).catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: no se pudo despertar a ${role}: ${e?.message ?? e}`, accountId }).catch(() => undefined));
  });
  return () => {
    if (wakeDeps !== deps) return;
    wakeDeps = null;
    ts.onTaskSent(null);
  };
}

/** Para pruebas: espera a que terminen todos los turnos en curso (también los que arrancan mientras espera). */
export async function teamIdle(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight]);
}

/** Para pruebas: borra la cuenta de despertares del día. */
export function resetWakes(): void { wakes.clear(); }

/** Arranca el planificador (cada minuto). Devuelve con qué detenerlo. */
export function startTeam(deps: TeamDeps, everyMs = 60_000): () => void {
  let stopped = false;
  const stopWake = enableInstantWake(deps);
  const tick = () => {
    if (stopped || closing) return;
    void tickTeam(deps).catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: falló el planificador: ${e?.message ?? e}` }));
  };
  const first = setTimeout(tick, 15_000);
  const timer = setInterval(tick, everyMs);
  first.unref?.();
  timer.unref?.();
  return () => { stopped = true; stopWake(); clearTimeout(first); clearInterval(timer); };
}

/** Al apagar el proceso: espera (con tope) a que terminen los turnos en curso; los demás vuelven a la bandeja solos. */
export async function settleTeam(ms = 20_000): Promise<void> {
  closing = true;
  if (!inflight.size) return;
  await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, ms))]);
}
