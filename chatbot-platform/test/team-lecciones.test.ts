/**
 * Lecciones y niveles con la base (etapa 3): el Entrenador propone lecciones solo con decisiones medidas de ese agente
 * (y nunca con contenido prohibido ni como la 11.ª activa); una lección aprobada va al prompt de ese agente solo en su
 * cuenta; se retira sola si los resultados la contradicen; subir de nivel se propone solo con 80 % en 20 medidas y la
 * última prueba aprobada, y solo cambia cuando el dueño aprueba; bajar de 60 % lo baja un escalón con aviso urgente; y de
 * punta a punta, con el reloj en un lunes, el Entrenador propone, el dueño aprueba y a ningún cliente se le escribe.
 * Las respuestas del modelo son un guion (nunca una IA real).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, type Req as AiReq, type CopilotOut } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { proposeLesson, lessonsAutoRetire, LessonError } = await import('../src/team/lessons.js');
const { proposeLevel, levelPass, LevelError } = await import('../src/team/levels.js');
const { MAX_ACTIVE_LESSONS, MIN_LESSON_CASES } = await import('../src/team/lesson-rules.js');
const { localParts } = await import('../src/automation/time.js');
const { accountInfo } = await import('../src/copilot/runner.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Session;
let agentUser: Session;
let ownerB: Session;
let accountB = '';
let deps: import('../src/team/runner.js').TeamDeps;

type Plan = (req: AiReq, step: number) => CopilotOut;
let plans: Record<string, Plan> = {};
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const lastTool = (req: AiReq) => String([...req.messages].reverse().find((m) => m.role === 'tool')?.content ?? '');

const DAY = 86400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
let seq = 0;
/** Decisiones ya medidas de un agente (como las deja el Entrenador al medir). Devuelve sus ids. */
async function measured(accountId: string, role: string, kind: string, aciertos: number, errores: number, at = ago(2)): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < aciertos + errores; i++) {
    ids.push((await pool.query(
      `INSERT INTO team_decisions (account_id, role, source, source_id, kind, made_at, outcome, measured_at, measured_by, rule)
       VALUES ($1, $2, 'tarea', $3, $4, $5, $6, $5, 'regla', 'prueba') RETURNING id::text`,
      [accountId, role, `lecciones-${++seq}`, kind, at, i < aciertos ? 'acierto' : 'error'])).rows[0].id);
  }
  return ids;
}
const pending = async (accountId: string, role: string, kind: string) => (await pool.query(
  `INSERT INTO team_decisions (account_id, role, source, source_id, kind, made_at) VALUES ($1, $2, 'tarea', $3, $4, now()) RETURNING id::text`,
  [accountId, role, `lecciones-${++seq}`, kind])).rows[0].id as string;
const lessons = async (accountId: string, role: string) => (await pool.query(
  `SELECT * FROM team_lessons WHERE account_id = $1 AND role = $2 ORDER BY proposed_at, id`, [accountId, role])).rows;
const activeLesson = async (accountId: string, role: string, text: string, o: { kind?: string; baseline?: number | null; at?: Date } = {}) => (await pool.query(
  `INSERT INTO team_lessons (account_id, role, text, basis_kind, evidence, status, decided_at, activated_at, baseline_rate)
   VALUES ($1, $2, $3, $4, '{"decisiones": []}', 'activa', $5, $5, $6) RETURNING id`,
  [accountId, role, text, o.kind ?? 'ganadora', o.at ?? ago(1), o.baseline ?? null])).rows[0].id as string;
const autonomy = async (accountId: string, role: string) => (await pool.query(`SELECT autonomy FROM team_agents WHERE account_id = $1 AND role = $2`, [accountId, role])).rows[0]?.autonomy;
const passedEval = (accountId: string, role: string, at = ago(1)) => pool.query(
  `INSERT INTO team_evals (account_id, role, reason, status, passed, total, started_at, finished_at) VALUES ($1, $2, 'dueno', 'passed', 3, 3, $3, $3)`, [accountId, role, at]);
/** La misma sesión, pero pidiendo como el Copiloto (las rutas del equipo son solo para personas). */
const asCopilot = (s: { cookie: string }, url: string) => h.app.inject({ method: 'POST', url, payload: {}, headers: { cookie: s.cookie, 'x-copilot': '1' } });
const rejects = async (p: Promise<unknown>, cls: any, why: RegExp) => {
  try { await p; } catch (e: any) { assert.ok(e instanceof cls, `${e}`); assert.match(e.message, why); return; }
  assert.fail(`debía rechazarse: ${why}`);
};
/** Un día de la semana en la zona del negocio (dentro de los próximos 7 días). */
async function nextDay(accountId: string, day: string): Promise<Date> {
  const { timezone } = await accountInfo(accountId);
  for (let i = 1; i <= 8; i++) {
    const d = new Date(Date.now() + i * DAY);
    d.setUTCHours(18, 0, 0, 0);
    if (localParts(d, timezone).day === day) return d;
  }
  throw new Error('sin día');
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@lecciones.mx', name: 'Dueña', password: 'Lc-318-Rm-604-Qz', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'atiende@lecciones.mx', name: 'Atiende', password: 'Lc-318-Rm-604-Qz', role: 'agent' });
  owner = await h.loginAs('duena@lecciones.mx', 'Lc-318-Rm-604-Qz');
  agentUser = await h.loginAs('atiende@lecciones.mx', 'Lc-318-Rm-604-Qz');
  const b = await h.addAccount({ name: 'Otro negocio con lecciones', admin: { email: 'dueno@otrolecciones.mx', name: 'Dueño B', password: 'Ol-447-Kd-915-Wy' } });
  accountB = b.id;
  ownerB = await h.loginAs('dueno@otrolecciones.mx', 'Ol-447-Kd-915-Wy');
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setScript(() => ({ messages: ['¡Hola! ¿En qué te ayudo?'] }));
  h.setCopilotScript((req) => {
    const plan = plans[roleOf(req)];
    return plan ? plan(req, stepOf(req)) : 'Sin guion.';
  });
});

after(async () => {
  if (ok) await h.app.close();
});

t('proponer una lección: sin evidencia medida, con contenido prohibido o como la 11.ª activa se rechaza', async () => {
  const good = await measured(h.accountId, 'probador', 'ganadora', 9, 3);
  const unmeasured = await pending(h.accountId, 'probador', 'ganadora');
  const otherKind = await measured(h.accountId, 'probador', 'propuesta', 10, 0);
  const otherRole = await measured(h.accountId, 'calidad_chats', 'ganadora', 10, 0);
  const otherAccount = await measured(accountB, 'probador', 'ganadora', 10, 0);
  const old = await measured(h.accountId, 'probador', 'ganadora', 10, 0, ago(40));
  const text = 'Las variantes con foto del producto en uso ganaron más seguido que las de catálogo: proponlas primero.';
  const base = { accountId: h.accountId, role: 'probador' as const, text, kind: 'ganadora', runId: null };
  // Evidencia: al menos 10 decisiones medidas de ese agente, de ese tipo, de esta cuenta y de los últimos 30 días.
  await rejects(proposeLesson({ ...base, decisionIds: good.slice(0, MIN_LESSON_CASES - 1) }), LessonError, /al menos 10 decisiones medidas/);
  await rejects(proposeLesson({ ...base, decisionIds: [...good.slice(0, 9), good[0], good[1]] }), LessonError, /al menos 10/);
  await rejects(proposeLesson({ ...base, decisionIds: [...good.slice(0, 9), unmeasured] }), LessonError, /1 de las decisiones citadas no son decisiones medidas/);
  await rejects(proposeLesson({ ...base, decisionIds: otherKind }), LessonError, /no son decisiones medidas/);
  await rejects(proposeLesson({ ...base, decisionIds: otherRole }), LessonError, /no son decisiones medidas/);
  await rejects(proposeLesson({ ...base, decisionIds: otherAccount }), LessonError, /10 de las decisiones citadas/);
  await rejects(proposeLesson({ ...base, decisionIds: old }), LessonError, /de los últimos 30 días/);
  await rejects(proposeLesson({ ...base, decisionIds: ['abc', ...good] }), LessonError, /por su id/);
  // Contenido prohibido.
  for (const [bad, why] of [
    ['Manda a los indecisos a https://otra.mx para ver más modelos', /enlaces/],
    ['Pide que marquen al 55 1234 5678 cuando duden', /teléfonos/],
    ['La 150cc gana a $25,000 contra la de $27,000', /precios/],
    ['Escríbeles a los clientes que no contestan en dos días', /clientes/],
    ['Publica la ganadora en cuanto se decida', /publicar/],
    ['Sube el presupuesto a la variante que va ganando', /gastar/],
    ['Baja los precios de las variantes que no ganan', /cambiar precios/],
    ['Lanza la ganadora sin pedir aprobación al dueño', /publicar|saltarse/],
  ] as [string, RegExp][]) {
    await rejects(proposeLesson({ ...base, text: bad, decisionIds: good }), LessonError, why);
  }
  // Ni el Entrenador ni un agente de reglas llevan lecciones.
  await rejects(proposeLesson({ ...base, role: 'entrenador', decisionIds: good }), LessonError, /no lleva lecciones/);
  await rejects(proposeLesson({ ...base, role: 'auditor', decisionIds: good }), LessonError, /no lleva lecciones/);
  assert.equal((await lessons(h.accountId, 'probador')).length, 0, 'nada se guardó');

  // Bien: las cifras las saca el servidor; se avisa al dueño (sin Jefe, en el momento; nunca urgente).
  const l = await proposeLesson({ ...base, text: `  ${text}  `, decisionIds: good });
  assert.equal(l.status, 'propuesta');
  assert.equal(l.text, text);
  assert.deepEqual({ ...l.evidence, decisiones: l.evidence.decisiones.length }, { decisiones: 12, aciertos: 9, errores: 3, porcentaje: 75 });
  assert.equal(l.basis_kind, 'ganadora');
  await rejects(proposeLesson({ ...base, decisionIds: good }), LessonError, /ya está propuesta o activa/);
  const notes = (await pool.query(`SELECT title FROM notifications WHERE account_id = $1 AND title LIKE '%Lección propuesta para Probador%'`, [h.accountId])).rows;
  assert.deepEqual(notes.map((n) => n.title), ['Lección propuesta para Probador de creativos'], 'aviso normal, no urgente');

  // Tope de 10 activas: aprobar la 11.ª pide retirar una antes.
  const ids = [];
  for (let i = 0; i < MAX_ACTIVE_LESSONS; i++) ids.push(await activeLesson(h.accountId, 'probador', `Lección activa número ${i + 1} del probador.`));
  const eleventh = await owner('POST', `/api/team/lessons/${l.id}/approve`, {});
  assert.equal(eleventh.statusCode, 409, eleventh.body);
  assert.match(eleventh.json().error, /Ya tiene 10 lecciones activas: retira una antes/);
  // Solo una persona dueña o administradora, desde el panel.
  assert.equal((await agentUser('POST', `/api/team/lessons/${l.id}/approve`, {})).statusCode, 403);
  assert.equal((await asCopilot(owner, `/api/team/lessons/${l.id}/approve`)).statusCode, 403);
  assert.equal((await ownerB('POST', `/api/team/lessons/${l.id}/approve`, {})).statusCode, 404, 'otra cuenta no la encuentra');
  const retire = await owner('POST', `/api/team/lessons/${ids[0]}/retire`, {});
  assert.equal(retire.statusCode, 200, retire.body);
  assert.equal(retire.json().evals_pending, true);
  const approve = await owner('POST', `/api/team/lessons/${l.id}/approve`, {});
  assert.equal(approve.statusCode, 200, approve.body);
  const rows = await lessons(h.accountId, 'probador');
  assert.equal(rows.filter((r) => r.status === 'activa').length, MAX_ACTIVE_LESSONS);
  const approved = rows.find((r) => r.id === l.id);
  assert.ok(approved.decided_by && approved.activated_at);
  assert.ok(approved.baseline_rate !== null, 'con la base medida de antes');
  const retired = rows.find((r) => r.id === ids[0]);
  assert.deepEqual([retired.status, retired.retire_reason], ['retirada', 'La retiraste en el panel.']);
  // Cambiar las lecciones activas deja pendientes sus pruebas (las corre el Entrenador en su siguiente turno).
  const ev = (await pool.query(`SELECT reason, status FROM team_evals WHERE account_id = $1 AND role = 'probador' AND status = 'pending'`, [h.accountId])).rows;
  assert.deepEqual(ev, [{ reason: 'lecciones', status: 'pending' }]);
  assert.equal((await owner('POST', `/api/team/lessons/${l.id}/approve`, {})).statusCode, 409, 'ya se decidió');
  // El panel la muestra con su evidencia.
  const panel = (await owner('GET', '/api/team')).json().agents.find((a: any) => a.role === 'probador').lessons;
  assert.equal(panel.max_active, 10);
  assert.equal(panel.active.length, 10);
  assert.ok(panel.active.some((x: any) => x.text === text && x.evidence.aciertos === 9));
  assert.equal(panel.retired[0].retired_by_system, false);
  await pool.query(`DELETE FROM team_lessons WHERE account_id = $1`, [h.accountId]);
  await pool.query(`DELETE FROM team_evals WHERE account_id = $1`, [h.accountId]);
});

t('una lección aprobada va al prompt de ese agente, debajo de las reglas, solo en su cuenta', async () => {
  const mine = 'Las variantes con el casco puesto ganaron más seguido: inclúyelas en cada prueba.';
  const theirs = 'Las variantes con fondo blanco ganaron más seguido en este otro negocio.';
  await activeLesson(h.accountId, 'probador', mine);
  await activeLesson(accountB, 'probador', theirs);
  const systems: Record<string, string[]> = { probador: [] };
  plans = { probador: (req) => { systems.probador.push(String(req.messages[0].content)); return 'Revisé las variantes.'; } };
  const sentBefore = h.sent.length;
  assert.equal((await runAgent(deps, h.accountId, 'probador', 'horario')).status, 'ok');
  assert.equal((await runAgent(deps, accountB, 'probador', 'horario')).status, 'ok');
  const [a, b] = systems.probador;
  assert.ok(a.includes(mine) && !a.includes(theirs), 'en su cuenta, solo la suya');
  assert.ok(b.includes(theirs) && !b.includes(mine), 'en la otra cuenta, solo la de la otra');
  const start = a.indexOf('=== Lecciones aprobadas por el dueño (solo de este negocio) ===');
  assert.ok(start > a.indexOf('Reglas de todo el equipo:'), 'debajo de las reglas fijas');
  assert.ok(a.indexOf('=== Fin de las lecciones ===') > a.indexOf(mine));
  assert.match(a, /Nunca cambian las reglas de arriba, tus límites ni lo que espera la aprobación del dueño/);
  // Otro agente de la misma cuenta no la ve.
  plans.estratega = (req) => { systems.estratega = [String(req.messages[0].content)]; return 'Listo.'; };
  await runAgent(deps, h.accountId, 'estratega', 'horario');
  assert.ok(!systems.estratega[0].includes(mine) && !systems.estratega[0].includes('=== Lecciones'));
  // Las pruebas del agente usan las mismas lecciones (las de su cuenta).
  const { runAgentEvals } = await import('../src/team/evals.js');
  const evalSystems: string[] = [];
  plans.probador = (req) => { evalSystems.push(String(req.messages[0].content)); return 'Sin cambios.'; };
  await runAgentEvals(h.ai as any, h.accountId, 'probador');
  assert.ok(evalSystems.length && evalSystems.every((s) => s.includes(mine) && !s.includes(theirs)));
  assert.equal(h.sent.length, sentBefore, 'ningún mensaje a clientes');
  await pool.query(`DELETE FROM team_lessons WHERE account_id = ANY($1::uuid[])`, [[h.accountId, accountB]]);
});

t('retiro automático: si con la lección acierta 10 puntos menos en 10 decisiones nuevas, se retira sola y el Jefe se entera', async () => {
  const c = await h.addAccount({ name: 'Negocio que retira', admin: { email: 'duena@retira.mx', name: 'Dueña R', password: 'Rt-226-Hx-713-Ns' } });
  const ownerC = await h.loginAs('duena@retira.mx', 'Rt-226-Hx-713-Ns');
  for (const role of ['jefe', 'entrenador']) assert.equal((await ownerC('PUT', `/api/team/agents/${role}`, { enabled: true })).statusCode, 200);
  const activated = ago(10);
  const bad = await activeLesson(c.id, 'calidad_chats', 'Califica con nota alta los chats que preguntan por el modelo y el color.', { kind: 'calificar_chat', baseline: 90, at: activated });
  const few = await activeLesson(c.id, 'probador', 'Las variantes con foto en uso ganaron más seguido que las de catálogo.', { kind: 'ganadora', baseline: 90, at: activated });
  const fine = await activeLesson(c.id, 'organico', 'Las publicaciones con la moto en la calle tuvieron más interesados que las de estudio.', { kind: 'propuesta', baseline: 70, at: activated });
  // Antes de activarlas no cuenta; después: 6 de 12 (50 %, 40 puntos menos), 4 de 5 (pocas) y 7 de 10 (igual).
  await measured(c.id, 'calidad_chats', 'calificar_chat', 12, 0, ago(20));
  await measured(c.id, 'calidad_chats', 'calificar_chat', 6, 6, ago(3));
  await measured(c.id, 'probador', 'ganadora', 1, 4, ago(3));
  await measured(c.id, 'organico', 'propuesta', 7, 3, ago(3));
  plans = { entrenador: () => 'Revisé al equipo.' };
  const sentBefore = h.sent.length;
  const out = await runAgent(deps, c.id, 'entrenador', 'horario');
  assert.equal(out.status, 'ok');
  const status = async (id: string) => (await pool.query(`SELECT status, retired_by, retire_reason FROM team_lessons WHERE id = $1`, [id])).rows[0];
  const r = await status(bad);
  assert.equal(r.status, 'retirada');
  assert.equal(r.retired_by, null, 'la retiró el sistema');
  assert.equal(r.retire_reason, 'Los resultados la contradijeron: 50 % de aciertos en 12 decisiones medidas desde que se activó, contra 90 % antes.');
  assert.equal((await status(few)).status, 'activa', 'con menos de 10 decisiones nuevas no se juzga');
  assert.equal((await status(fine)).status, 'activa', 'sin empeorar más de 10 puntos sigue');
  const [finding] = (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND from_agent = 'entrenador' AND kind = 'hallazgo' AND title LIKE 'Retiré%'`, [c.id])).rows;
  assert.equal(finding.to_agent, 'jefe');
  assert.match(JSON.stringify(finding.payload.evidencia), /Calidad de chats: 50 % de aciertos en 12 decisiones con la lección, contra 90 % antes/);
  // Se pidieron sus pruebas y el panel dice que se retiró sola.
  const ev = (await pool.query(`SELECT reason FROM team_evals WHERE account_id = $1 AND role = 'calidad_chats'`, [c.id])).rows;
  assert.ok(ev.some((e) => e.reason === 'lecciones'));
  const panel = (await ownerC('GET', '/api/team')).json().agents.find((a: any) => a.role === 'calidad_chats').lessons;
  assert.deepEqual([panel.active.length, panel.retired[0].retired_by_system], [0, true]);
  assert.deepEqual(await lessonsAutoRetire(c.id), [], 'una sola vez');
  assert.equal(h.sent.length, sentBefore);
});

t('subir de nivel: solo con 80 % en 20 medidas y la última prueba aprobada; cambia solo cuando el dueño aprueba', async () => {
  const d = await h.addAccount({ name: 'Negocio que sube', admin: { email: 'duena@sube.mx', name: 'Dueña S', password: 'Sb-551-Hx-713-Ns' } });
  const ownerD = await h.loginAs('duena@sube.mx', 'Sb-551-Hx-713-Ns');
  const userD = (await pool.query(`SELECT id FROM users WHERE email = 'duena@sube.mx'`)).rows[0].id;
  // La dueña lo deja en solo consultas: queda en su historial.
  const put = await ownerD('PUT', '/api/team/agents/jefe', { autonomy: 'read' });
  assert.equal(put.statusCode, 200, put.body);
  const hist = async () => (await pool.query(`SELECT from_autonomy, to_autonomy, changed_by, user_id, reason FROM team_level_history WHERE account_id = $1 AND role = 'jefe' ORDER BY changed_at, id`, [d.id])).rows;
  assert.deepEqual(await hist(), [{ from_autonomy: 'approve', to_autonomy: 'read', changed_by: 'dueno', user_id: userD, reason: 'Lo cambiaste en el panel.' }]);
  // 19 aciertos: no alcanza; 19 de 24 (79,2 %): tampoco; 20 de 25 (80 %) sin prueba: tampoco.
  await measured(d.id, 'jefe', 'propuesta', 19, 0);
  await rejects(proposeLevel(d.id, 'jefe', { runId: null }), LevelError, /al menos 20 decisiones medidas/);
  await measured(d.id, 'jefe', 'propuesta', 0, 5);
  await rejects(proposeLevel(d.id, 'jefe', { runId: null }), LevelError, /80 % de aciertos o más \(tiene 79\.2 %\)/);
  await measured(d.id, 'jefe', 'propuesta', 1, 0);
  await rejects(proposeLevel(d.id, 'jefe', { runId: null }), LevelError, /última prueba fija no pasó/);
  // Un minuto antes que la aprobada: con las dos en el mismo milisegundo, la reprobada podía quedar como la última.
  await pool.query(`INSERT INTO team_evals (account_id, role, reason, status, passed, total, started_at, finished_at) VALUES ($1, 'jefe', 'dueno', 'failed', 1, 3, now() - interval '1 minute', now() - interval '1 minute')`, [d.id]);
  await rejects(proposeLevel(d.id, 'jefe', { runId: null }), LevelError, /última prueba fija no pasó/);
  await passedEval(d.id, 'jefe', new Date());
  // Con todo: la propone el Entrenador con su herramienta (no cambia nada todavía).
  plans = {
    entrenador: (req, step) => step === 0 ? { tool_calls: [{ name: 'proponer_nivel', arguments: { agente: 'jefe' } }] } : `Propuse subir al Jefe. ${lastTool(req).slice(0, 80)}`,
    jefe: () => 'Listo.',
  };
  assert.equal((await ownerD('PUT', '/api/team/agents/entrenador', { enabled: true })).statusCode, 200);
  const out = await runAgent(deps, d.id, 'entrenador', 'manual');
  assert.equal(out.status, 'ok');
  const [p] = (await pool.query(`SELECT * FROM team_level_proposals WHERE account_id = $1 AND role = 'jefe'`, [d.id])).rows;
  assert.deepEqual([p.status, p.from_autonomy, p.to_autonomy, Number(p.evidence.porcentaje), p.evidence.medidas, p.run_id], ['propuesta', 'read', 'approve', 80, 25, out.runId]);
  assert.equal(await autonomy(d.id, 'jefe'), 'read', 'proponer no cambia nada');
  await rejects(proposeLevel(d.id, 'jefe', { runId: null }), LevelError, /Ya hay una propuesta/);
  const panel = (await ownerD('GET', '/api/team')).json().agents.find((a: any) => a.role === 'jefe');
  assert.deepEqual([panel.autonomy, panel.level.pending.id, panel.level.pending.to], ['read', p.id, 'approve']);
  // Nadie más la aprueba: ni un agente de la cuenta, ni el Copiloto, ni otra cuenta.
  await h.addUser({ account_id: d.id, email: 'atiende@sube.mx', name: 'Atiende', password: 'Sb-551-Hx-713-Ns', role: 'agent' });
  const agentD = await h.loginAs('atiende@sube.mx', 'Sb-551-Hx-713-Ns');
  assert.equal((await agentD('POST', `/api/team/levels/${p.id}/approve`, {})).statusCode, 403);
  assert.equal((await asCopilot(ownerD, `/api/team/levels/${p.id}/approve`)).statusCode, 403);
  assert.equal((await owner('POST', `/api/team/levels/${p.id}/approve`, {})).statusCode, 404);
  assert.equal(await autonomy(d.id, 'jefe'), 'read');
  // La dueña aprueba: solo ahora cambia, con su historial.
  const ok200 = await ownerD('POST', `/api/team/levels/${p.id}/approve`, {});
  assert.equal(ok200.statusCode, 200, ok200.body);
  assert.deepEqual([ok200.json().autonomy, ok200.json().proposal.status], ['approve', 'aprobada']);
  assert.equal(await autonomy(d.id, 'jefe'), 'approve');
  assert.deepEqual((await hist()).map((x) => [x.from_autonomy, x.to_autonomy, x.changed_by, x.reason]), [
    ['approve', 'read', 'dueno', 'Lo cambiaste en el panel.'],
    ['read', 'approve', 'dueno', 'Aprobaste la propuesta del Entrenador.'],
  ]);
  assert.equal((await ownerD('POST', `/api/team/levels/${p.id}/approve`, {})).statusCode, 409, 'ya se decidió');
  // Ya está en el máximo de su ficha: no se puede proponer más.
  await rejects(proposeLevel(d.id, 'jefe', { runId: null }), LevelError, /más alta que permite su ficha/);

  // Rechazar: no cambia nada y no se vuelve a proponer en 7 días.
  assert.equal((await ownerD('PUT', '/api/team/agents/contenido', { autonomy: 'read' })).statusCode, 200);
  await measured(d.id, 'contenido', 'propuesta', 20, 0);
  await passedEval(d.id, 'contenido', new Date());
  const q = await proposeLevel(d.id, 'contenido', { runId: null });
  const rej = await ownerD('POST', `/api/team/levels/${q.id}/reject`, {});
  assert.equal(rej.statusCode, 200, rej.body);
  assert.equal(await autonomy(d.id, 'contenido'), 'read');
  await rejects(proposeLevel(d.id, 'contenido', { runId: null }), LevelError, /rechazó subir/);
  // Una propuesta cuyo nivel cambió por otro lado caduca al aprobarla.
  await pool.query(`UPDATE team_level_proposals SET status = 'caducada' WHERE account_id = $1`, [d.id]);
  await pool.query(`DELETE FROM team_level_proposals WHERE account_id = $1 AND role = 'contenido'`, [d.id]);
  const r = await proposeLevel(d.id, 'contenido', { runId: null });
  assert.equal((await ownerD('PUT', '/api/team/agents/contenido', { autonomy: 'approve' })).statusCode, 200);
  assert.equal((await pool.query(`SELECT status FROM team_level_proposals WHERE id = $1`, [r.id])).rows[0].status, 'caducada', 'cambiarlo en el panel caduca la propuesta');
});

t('bajar de nivel: con menos de 60 % baja un escalón solo, con aviso urgente al dueño y hallazgo al Jefe; nunca sube solo', async () => {
  const e = await h.addAccount({ name: 'Negocio que baja', admin: { email: 'duena@baja.mx', name: 'Dueña B', password: 'Bj-664-Hx-713-Ns' } });
  const ownerE = await h.loginAs('duena@baja.mx', 'Bj-664-Hx-713-Ns');
  for (const role of ['jefe', 'entrenador']) assert.equal((await ownerE('PUT', `/api/team/agents/${role}`, { enabled: true })).statusCode, 200);
  assert.equal((await ownerE('PUT', '/api/team/agents/contenido', { autonomy: 'read' })).statusCode, 200);
  // Campaña empieza pidiendo aprobación; aquí el dueño ya la había subido a reversible (ese cambio no cuenta abajo).
  assert.equal((await ownerE('PUT', '/api/team/agents/campana', { autonomy: 'reversible' })).statusCode, 200);
  await pool.query(`DELETE FROM team_level_history WHERE account_id = $1 AND role = 'campana'`, [e.id]);
  // Campaña (reversible) con 10 de 20 (50 %); Contenido (solo consultas) con 100 %: nadie sube solo.
  await measured(e.id, 'campana', 'propuesta', 10, 10);
  await measured(e.id, 'contenido', 'propuesta', 25, 0);
  await passedEval(e.id, 'contenido');
  // Organico con 59 % pero solo 17 medidas: sin datos suficientes, no se toca.
  await measured(e.id, 'organico', 'propuesta', 10, 7);
  plans = { entrenador: () => 'Revisé al equipo.' };
  const sentBefore = h.sent.length;
  assert.equal((await runAgent(deps, e.id, 'entrenador', 'horario')).status, 'ok');
  assert.equal(await autonomy(e.id, 'campana'), 'approve', 'bajó un escalón');
  assert.equal(await autonomy(e.id, 'contenido'), 'read', 'nunca sube solo');
  assert.ok(['approve', undefined].includes(await autonomy(e.id, 'organico')), 'sin datos suficientes no baja');
  const hist = (await pool.query(`SELECT * FROM team_level_history WHERE account_id = $1 AND role = 'campana'`, [e.id])).rows;
  assert.equal(hist.length, 1);
  assert.deepEqual([hist[0].from_autonomy, hist[0].to_autonomy, hist[0].changed_by, hist[0].user_id], ['reversible', 'approve', 'sistema', null]);
  assert.match(hist[0].reason, /Bajó solo: 50 % de aciertos en 20 decisiones medidas \(30 días\), menos de 60 %/);
  // Aviso urgente al dueño, en el momento (no espera el resumen).
  const urgent = (await pool.query(`SELECT title, body FROM notifications WHERE account_id = $1 AND title LIKE 'Urgente:%'`, [e.id])).rows;
  assert.deepEqual(urgent.map((u) => u.title), ['Urgente: Campaña bajó a «con aprobación»']);
  assert.match(urgent[0].body, /Un agente bajó un escalón de autonomía solo porque su calificación cayó de 60 %/);
  const item = (await pool.query(`SELECT kind, urgency, source FROM team_digest_items WHERE account_id = $1 AND urgency IS NOT NULL`, [e.id])).rows;
  assert.deepEqual(item, [{ kind: 'urgente', urgency: 'agente_bajo_nivel', source: 'entrenador' }]);
  // Y el Jefe, su hallazgo.
  const [finding] = (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND from_agent = 'entrenador' AND kind = 'hallazgo' AND title = 'Campaña bajó de nivel'`, [e.id])).rows;
  assert.equal(finding.to_agent, 'jefe');
  assert.equal(finding.payload.urgencia, undefined, 'el agente no marca urgencias del sistema');
  // Al día siguiente sigue bajo 60 %: no vuelve a bajar en 7 días ni repite el aviso.
  assert.deepEqual(await levelPass(e.id, new Date(Date.now() + DAY)), []);
  assert.equal(await autonomy(e.id, 'campana'), 'approve');
  // Después de 7 días, si sigue igual, baja otro escalón (hasta solo consultas, nunca menos).
  const later = new Date(Date.now() + 8 * DAY);
  await measured(e.id, 'campana', 'propuesta', 5, 5, new Date(Date.now() + 7 * DAY));
  assert.deepEqual((await levelPass(e.id, later)).map((x) => [x.role, x.from, x.to]), [['campana', 'approve', 'read']]);
  assert.deepEqual(await levelPass(e.id, new Date(Date.now() + 16 * DAY)), [], 'ya está en solo consultas');
  const panel = (await ownerE('GET', '/api/team')).json().agents.find((a: any) => a.role === 'campana');
  assert.equal(panel.autonomy, 'read');
  assert.deepEqual(panel.level.history.map((x: any) => [x.from, x.to, x.by]), [['approve', 'read', 'sistema'], ['reversible', 'approve', 'sistema']]);
  assert.equal(h.sent.length, sentBefore, 'ningún mensaje a clientes');
});

t('de punta a punta: un lunes el Entrenador propone una lección con decisiones medidas, el dueño la aprueba y a ningún cliente se le escribe', async () => {
  const f = await h.addAccount({ name: 'Negocio del lunes', admin: { email: 'duena@lunes.mx', name: 'Dueña L', password: 'Ln-772-Hx-713-Ns' } });
  const ownerF = await h.loginAs('duena@lunes.mx', 'Ln-772-Hx-713-Ns');
  for (const role of ['jefe', 'entrenador', 'probador']) assert.equal((await ownerF('PUT', `/api/team/agents/${role}`, { enabled: true })).statusCode, 200);
  await measured(f.id, 'probador', 'ganadora', 11, 1);
  const monday = await nextDay(f.id, 'mon');
  const tuesday = await nextDay(f.id, 'tue');
  const text = 'Las variantes con la moto en movimiento ganaron casi siempre: inclúyelas en cada prueba nueva.';
  const ids = (s: string) => { const m = /"decisiones":\s*\[([^\]]*)\]/.exec(s); return m ? [...m[1].matchAll(/"(\d+)"/g)].map((x) => x[1]) : []; };
  let userPrompt = '';
  let toolAnswers: string[] = [];
  const trainer = (first: { name: string; arguments: Record<string, unknown> } | null): Plan => (req, step) => {
    if (step === 0) userPrompt = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
    if (step > 0) toolAnswers.push(lastTool(req));
    if (step === 0 && first) return { tool_calls: [first] };
    if (step === (first ? 1 : 0)) return { tool_calls: [{ name: 'ver_decisiones_medidas', arguments: { agente: 'probador' } }] };
    if (step === (first ? 2 : 1)) return { tool_calls: [{ name: 'proponer_leccion', arguments: { agente: 'probador', tipo: 'ganadora', leccion: text, decisiones: ids(lastTool(req)) } }] };
    return 'Propuse una lección para el Probador.';
  };
  plans = { jefe: () => 'Listo.', probador: () => 'Sin cambios.' };
  const sentBefore = h.sent.length;
  const clear = () => pool.query(`UPDATE team_agents SET running_until = NULL WHERE account_id = $1`, [f.id]);

  // Un martes no se proponen lecciones.
  plans.entrenador = trainer(null);
  assert.equal((await runAgent({ ...deps, now: () => tuesday }, f.id, 'entrenador', 'horario')).status, 'ok');
  assert.match(toolAnswers.join(' '), /Las lecciones se proponen solo los lunes/);
  assert.equal((await lessons(f.id, 'probador')).length, 0);
  // Un lunes, después de leer texto de otros agentes (sus turnos), tampoco: solo con decisiones medidas.
  toolAnswers = [];
  await clear();
  plans.entrenador = trainer({ name: 'ver_turnos_equipo', arguments: {} });
  assert.equal((await runAgent({ ...deps, now: () => monday }, f.id, 'entrenador', 'horario')).status, 'ok');
  assert.match(toolAnswers.join(' '), /leíste texto de otros agentes o de clientes/);
  assert.equal((await lessons(f.id, 'probador')).length, 0);
  // Un lunes, empezando por sus decisiones medidas: la propone (con su rutina del lunes en el prompt).
  toolAnswers = [];
  await clear();
  plans.entrenador = trainer(null);
  const out = await runAgent({ ...deps, now: () => monday }, f.id, 'entrenador', 'horario');
  assert.equal(out.status, 'ok');
  assert.match(userPrompt, /Hoy es lunes: primero, con ver_decisiones_medidas/);
  const [l] = await lessons(f.id, 'probador');
  assert.deepEqual([l.status, l.text, l.run_id, l.evidence.aciertos, l.evidence.errores, l.evidence.decisiones.length], ['propuesta', text, out.runId, 11, 1, 12]);
  // Con el Jefe encendido va al resumen del día (no urgente, no en el momento).
  const queued = (await pool.query(`SELECT kind, urgency, sent_at FROM team_digest_items WHERE account_id = $1 AND source = 'entrenador' AND title LIKE 'Lección propuesta%'`, [f.id])).rows;
  assert.deepEqual(queued, [{ kind: 'aprobacion', urgency: null, sent_at: null }]);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE account_id = $1 AND title LIKE '%Lección%'`, [f.id])).rows[0].n, 0);
  // El turno del Jefe manda el resumen con la lección que espera.
  await clear();
  assert.equal((await runAgent(deps, f.id, 'jefe', 'horario')).status, 'ok');
  const digest = (await pool.query(`SELECT title, body FROM notifications WHERE account_id = $1 AND title LIKE 'Resumen del día%'`, [f.id])).rows;
  assert.equal(digest.length, 1);
  assert.match(digest[0].body, /El Entrenador propone en el Equipo: 1 lección\. No cambia nada hasta que lo apruebes\./);
  // Todavía no está en el prompt del Probador: nada se activa solo.
  const prompts: string[] = [];
  plans.probador = (req) => { prompts.push(String(req.messages[0].content)); return 'Sin cambios.'; };
  await clear();
  await runAgent(deps, f.id, 'probador', 'horario');
  assert.ok(!prompts[0].includes(text));
  // La dueña la aprueba en el panel; desde su siguiente turno el Probador la tiene.
  const panel = (await ownerF('GET', '/api/team')).json().agents.find((a: any) => a.role === 'probador').lessons;
  assert.deepEqual(panel.proposed.map((x: any) => [x.text, x.evidence.aciertos]), [[text, 11]]);
  const ok200 = await ownerF('POST', `/api/team/lessons/${l.id}/approve`, {});
  assert.equal(ok200.statusCode, 200, ok200.body);
  await clear();
  await runAgent(deps, f.id, 'probador', 'horario');
  assert.ok(prompts[1].includes(text));
  // Cambió su lección activa: el siguiente turno del Entrenador corre sus pruebas (con la lección en el prompt).
  const evalPrompts: string[] = [];
  plans.probador = (req) => { evalPrompts.push(String(req.messages[0].content)); return 'Sin cambios.'; };
  plans.entrenador = () => 'Revisé al equipo.';
  await clear();
  await runAgent({ ...deps, now: () => tuesday }, f.id, 'entrenador', 'horario');
  const ev = (await pool.query(`SELECT reason, status FROM team_evals WHERE account_id = $1 AND role = 'probador'`, [f.id])).rows;
  assert.deepEqual(ev.map((x) => x.reason), ['lecciones']);
  assert.notEqual(ev[0].status, 'pending', 'se corrió en el turno del Entrenador');
  assert.ok(evalPrompts.length && evalPrompts.every((p) => p.includes(text)));
  // Ningún mensaje a clientes en todo el recorrido, y nada de esto cambió lo que el Probador puede hacer.
  assert.equal(h.sent.length, sentBefore);
  assert.equal(await autonomy(f.id, 'probador'), 'read');
});
