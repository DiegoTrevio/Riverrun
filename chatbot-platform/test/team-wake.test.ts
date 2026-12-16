/**
 * Despertar al instante: al dejarle trabajo en la bandeja, el agente que lo recibe arranca en ese momento (sin esperar la
 * vuelta de cada minuto), con los mismos topes del planificador y un tope de despertares al día por cuenta.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, sleep, type Req as AiReq, type CopilotOut } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { config } = await import('../src/config.js');
const { enableInstantWake, wakeAgent, teamIdle, resetWakes, tickTeam } = await import('../src/team/scheduler.js');
const ts = await import('../src/team/store.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let deps: import('../src/team/runner.js').TeamDeps;
let stopWake: (() => void) | null = null;
const originalWakes = config.team.wakesPerDay;

type Plan = (req: AiReq, step: number) => CopilotOut | Promise<CopilotOut>;
const plans: Record<string, Plan> = {};
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;

async function enable(role: string) {
  const r = await owner('PUT', `/api/team/agents/${role}`, { enabled: true });
  assert.equal(r.statusCode, 200, r.body);
}
async function planForEstratega(title: string) {
  const r = await owner('POST', '/api/team/tasks', { to: 'estratega', kind: 'plan', title, payload: { objetivo: 'Vender cascos', pasos: ['Elegir modelo'] } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().task as { id: string };
}
const runs = async (role: string) =>
  (await pool.query(`SELECT trigger, status FROM team_runs WHERE account_id = $1 AND role = $2 ORDER BY started_at`, [h.accountId, role])).rows;
const taskStatus = async (id: string) => (await pool.query(`SELECT status FROM team_tasks WHERE id = $1`, [id])).rows[0]?.status;

/** Espera a que arranque el turno que despertó la tarea (el aviso consulta la base antes de lanzarlo) y a que termine. */
async function settle(role: string, count: number) {
  for (let i = 0; i < 100 && (await runs(role)).length < count; i++) await sleep(20);
  await teamIdle();
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@despertar.mx', name: 'Dueña', password: 'Dp-417-Rv-907-Tz', role: 'admin' });
  owner = await h.loginAs('duena@despertar.mx', 'Dp-417-Rv-907-Tz');
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setCopilotScript((req) => {
    const plan = plans[roleOf(req)];
    return plan ? plan(req, stepOf(req)) : 'Sin guion.';
  });
  plans.estratega = () => ({ tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Listo el plan.' } } }] });
});

after(async () => {
  config.team.wakesPerDay = originalWakes;
  stopWake?.();
  ts.onTaskSent(null);
  if (ok) await h.app.close();
});

t('sin despertar al instante, la tarea espera la vuelta del planificador', async () => {
  await enable('estratega');
  const tk = await planForEstratega('Plan sin despertar');
  await sleep(150);
  assert.equal((await runs('estratega')).length, 0, 'nadie lo despertó');
  assert.equal(await taskStatus(tk.id), 'open');
  await tickTeam(deps);
  assert.equal(await taskStatus(tk.id), 'done');
});

t('con despertar al instante, el que recibe la tarea arranca en ese momento, sin vuelta del planificador', async () => {
  stopWake = enableInstantWake(deps);
  resetWakes();
  config.team.wakesPerDay = 60;
  const start = (await runs('estratega')).length;
  const tk = await planForEstratega('Plan al instante');
  await settle('estratega', start + 1);
  const now = await runs('estratega');
  assert.equal(now.length, start + 1);
  assert.equal(now.at(-1).trigger, 'tarea');
  assert.equal(await taskStatus(tk.id), 'done', 'la entregó sin que corriera el planificador');
});

t('un agente apagado no se despierta; con el tope en 0 nunca se despierta al instante', async () => {
  await pool.query(`UPDATE team_agents SET enabled = false WHERE account_id = $1 AND role = 'contenido'`, [h.accountId]);
  assert.equal(await wakeAgent(h.accountId, 'contenido'), 'off');
  config.team.wakesPerDay = 0;
  assert.equal(await wakeAgent(h.accountId, 'estratega'), 'off');
  config.team.wakesPerDay = 60;
});

t('al llegar al tope del día, el siguiente espera la vuelta del planificador y queda anotado una vez', async () => {
  resetWakes();
  config.team.wakesPerDay = 1;
  const start = (await runs('estratega')).length;
  const first = await planForEstratega('Primero del día');
  await settle('estratega', start + 1);
  assert.equal(await taskStatus(first.id), 'done');

  const second = await planForEstratega('Segundo del día');
  await sleep(150);
  await teamIdle();
  assert.equal((await runs('estratega')).length, start + 1, 'el segundo no despertó a nadie');
  assert.equal(await taskStatus(second.id), 'open', 'queda en la bandeja');
  assert.equal(await wakeAgent(h.accountId, 'estratega'), 'limit');
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM event_logs WHERE account_id = $1 AND message LIKE '%despertares al instante%'`, [h.accountId],
  );
  assert.equal(rows[0].n, 1, 'se anota una sola vez');

  // La vuelta del planificador recoge lo que quedó.
  await tickTeam(deps);
  assert.equal(await taskStatus(second.id), 'done');
  config.team.wakesPerDay = 60;
});

t('las tareas al dueño no despiertan a nadie', async () => {
  stopWake?.();
  stopWake = null;
  let called = 0;
  ts.onTaskSent(() => { called++; });
  const r = await owner('POST', '/api/team/tasks', { to: 'estratega', kind: 'plan', title: 'Cuenta avisos', payload: { objetivo: 'x', pasos: ['y'] } });
  assert.equal(r.statusCode, 200, r.body);
  await ts.sendTask({ accountId: h.accountId, from: 'estratega', to: 'owner', kind: 'hallazgo', title: 'Algo para el dueño', payload: { hallazgo: 'Se acabó el casco rojo.' } });
  assert.equal(called, 1, 'solo la tarea a un agente avisa');
  ts.onTaskSent(null);
  await tickTeam(deps);
});
