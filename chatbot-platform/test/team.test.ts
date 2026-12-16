/**
 * Equipo de agentes con la base: cada agente es independiente (su bandeja, su memoria, sus herramientas, su tope y su
 * turno) y nada de un negocio se ve desde otro. Las respuestas del modelo son un guion (nunca una IA real).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, sleep, type Req as AiReq, type CopilotOut } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { tickTeam } = await import('../src/team/scheduler.js');
const ts = await import('../src/team/store.js');
const { flushDigest } = await import('../src/team/digest.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Session;
let otherOwner: Session;
let accountB = '';
let deps: import('../src/team/runner.js').TeamDeps;

/** Guion por agente: cada uno responde según su paso en el turno (cuántas veces ya pidió herramientas). */
type Plan = (req: AiReq, step: number) => CopilotOut | Promise<CopilotOut>;
let plans: Record<string, Plan> = {};
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const toolResults = (req: AiReq) => req.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const deliver = (resultado: Record<string, unknown>) => ({ tool_calls: [{ name: 'entregar_tarea', arguments: { resultado } }] });

async function enable(who: Session, role: string, patch: Record<string, unknown> = {}) {
  const r = await who('PUT', `/api/team/agents/${role}`, { enabled: true, ...patch });
  assert.equal(r.statusCode, 200, r.body);
}
async function ownerTask(who: Session, body: Record<string, unknown>) {
  const r = await who('POST', '/api/team/tasks', body);
  assert.equal(r.statusCode, 200, r.body);
  return r.json().task as { id: string; status: string };
}
const task = async (id: string) => (await pool.query(`SELECT * FROM team_tasks WHERE id = $1`, [id])).rows[0];

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@equipo.mx', name: 'Dueña', password: 'Eq-417-Rv-907-Tz', role: 'admin' });
  owner = await h.loginAs('duena@equipo.mx', 'Eq-417-Rv-907-Tz');
  const b = await h.addAccount({ name: 'Otro negocio', admin: { email: 'dueno@otro.mx', name: 'Dueño B', password: 'Ot-551-Kq-208-Lm' } });
  accountB = b.id;
  otherOwner = await h.loginAs('dueno@otro.mx', 'Ot-551-Kq-208-Lm');
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setCopilotScript((req, i) => {
    const plan = plans[roleOf(req)];
    return plan ? plan(req, stepOf(req)) : (void i, 'Sin guion.');
  });
});

after(async () => {
  if (ok) await h.app.close();
});

t('solo administradores: una persona que atiende recibe 403 en todo el equipo', async () => {
  await h.addUser({ account_id: h.accountId, email: 'atiende@equipo.mx', name: 'Atiende', password: 'At-118-Nb-662-Wc', role: 'agent' });
  const agent = await h.loginAs('atiende@equipo.mx', 'At-118-Nb-662-Wc');
  for (const [method, url, body] of [
    ['GET', '/api/team'], ['PUT', '/api/team/agents/jefe', { enabled: true }], ['POST', '/api/team/agents/jefe/run'],
    ['POST', '/api/team/tasks', { to: 'jefe', kind: 'objetivo', title: 'x', payload: { objetivo: 'x' } }], ['GET', '/api/team/agents/jefe/notes'], ['DELETE', '/api/team/agents/jefe/notes'],
  ] as const) {
    const r = await agent(method, url, body);
    assert.equal(r.statusCode, 403, `${method} ${url}: ${r.body}`);
  }
});

t('el panel lista los 13 agentes apagados; encenderlos respeta la autonomía máxima y valida el horario', async () => {
  const r = await owner('GET', '/api/team');
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.agents.length, 13);
  assert.ok(body.agents.every((a: any) => a.enabled === false));
  assert.ok(body.owner_kinds.some((k: any) => k.kind === 'objetivo' && k.to.includes('jefe')));
  assert.ok(body.agents.some((a: any) => a.role === 'entrenador') && !body.agents.some((a: any) => a.role === 'reporte'));
  assert.equal(body.retired_roles.reporte, 'Reporte semanal (ahora lo hace el Jefe)');
  assert.deepEqual(body.approvals.urgent.map((u: any) => u.key), ['campana_pausada', 'pago_o_precio', 'agente_sin_presupuesto', 'agente_bajo_nivel']);
  const raise = await owner('PUT', '/api/team/agents/entrenador', { autonomy: 'reversible' });
  assert.equal(raise.statusCode, 400, raise.body);
  assert.equal((await owner('PUT', '/api/team/agents/reporte', { enabled: true })).statusCode, 400, 'el Reporte ya no es un agente');
  const bad = await owner('PUT', '/api/team/agents/entrenador', { schedule: { kind: 'weekly', day: 'lunes', hour: 8 } });
  assert.equal(bad.statusCode, 400, bad.body);
  const unknown = await owner('PUT', '/api/team/agents/hermes', { enabled: true });
  assert.equal(unknown.statusCode, 400, unknown.body);
  const lower = await owner('PUT', '/api/team/agents/campana', { autonomy: 'approve', monthly_budget_usd: 3 });
  assert.equal(lower.statusCode, 200, lower.body);
  assert.equal(lower.json().autonomy, 'approve');
  // Contratos: el dueño no manda reportes, y lo que manda cumple su contrato.
  assert.equal((await owner('POST', '/api/team/tasks', { to: 'jefe', kind: 'reporte', title: 'x', payload: {} })).statusCode, 400);
  // Las ventas solo las anota el Vendedor (de las tarjetas reales del embudo), nunca el dueño ni otro agente.
  const sale = { venta_id: '11111111-2222-4333-8444-555555555555', conversacion_id: '11111111-2222-4333-8444-555555555555', tarjeta_id: '1', valor: 10, moneda: 'MXN', ganada_en: new Date().toISOString(), anuncio_id: null, borrador_id: null, anuncio: null };
  assert.equal((await owner('POST', '/api/team/tasks', { to: 'auditor', kind: 'venta', title: 'x', payload: sale })).statusCode, 400);
  await assert.rejects(ts.sendTask({ accountId: h.accountId, from: 'campana', to: 'auditor', kind: 'venta', title: 'x', payload: sale }), /no puede mandar/);
  await assert.rejects(ts.sendTask({ accountId: h.accountId, from: 'vendedor', to: 'auditor', kind: 'venta', title: 'x', payload: sale }), /conversación no existe/);
  assert.equal((await owner('POST', '/api/team/tasks', { to: 'jefe', kind: 'objetivo', title: 'x', payload: {} })).statusCode, 400);
  assert.equal((await owner('POST', '/api/team/tasks', { to: 'vendedor', kind: 'plan', title: 'x', payload: { objetivo: 'x', pasos: ['a'] } })).statusCode, 400, 'los de reglas no reciben tareas');
  const fake = await owner('POST', '/api/team/tasks', { to: 'contenido', kind: 'brief_creativo', title: 'x', payload: { producto_id: '11111111-2222-4333-8444-555555555555', mensaje: 'm', publico: 'p', canal: 'redes' } });
  assert.equal(fake.statusCode, 400, 'un producto que no existe en el catálogo');
  assert.match(fake.json().error, /producto_id no existe/);
});

t('aislamiento: un negocio no ve, no cancela ni corre las tareas de otro', async () => {
  const mine = await ownerTask(owner, { to: 'jefe', kind: 'objetivo', title: 'Vender las motos', payload: { objetivo: 'Vender 3 motos esta semana' } });
  const theirs = (await otherOwner('GET', '/api/team')).json();
  assert.equal(theirs.tasks.length, 0);
  assert.equal((await otherOwner('POST', `/api/team/tasks/${mine.id}/cancel`)).statusCode, 404);
  // El jefe del otro negocio no encuentra nada en su bandeja.
  await enable(otherOwner, 'jefe');
  assert.equal((await runAgent(deps, accountB, 'jefe', 'tarea')).status, 'idle');
  assert.equal((await task(mine.id)).status, 'open');
  const cancel = await owner('POST', `/api/team/tasks/${mine.id}/cancel`);
  assert.equal(cancel.statusCode, 200, cancel.body);
  assert.equal((await task(mine.id)).status, 'cancelled');
  assert.equal((await owner('POST', `/api/team/tasks/${mine.id}/cancel`)).statusCode, 409);
});

t('una herramienta fuera de su lista se rechaza; con su tarea entregada queda el resultado', async () => {
  await enable(owner, 'jefe');
  const tk = await ownerTask(owner, { to: 'jefe', kind: 'objetivo', title: 'Llenar la agenda', payload: { objetivo: 'Llenar la agenda de diciembre' } });
  let sawRefusal = '';
  plans.jefe = (req, step) => {
    if (step === 0) return { tool_calls: [{ name: 'enviar_mensaje', arguments: { conversacion_id: '11111111-2222-4333-8444-555555555555', texto: 'Hola' } }, { name: 'crear_cobro', arguments: {} }] };
    if (step === 1) { sawRefusal = toolResults(req).join('\n'); return deliver({ resumen: 'Revisé la agenda; sin cambios.' }); }
    return 'Entregado.';
  };
  const out = await runAgent(deps, h.accountId, 'jefe', 'tarea');
  assert.equal(out.status, 'ok', JSON.stringify(out));
  assert.equal((sawRefusal.match(/no_permitida/g) ?? []).length, 2, sawRefusal);
  const { rows } = await pool.query(`SELECT tool FROM copilot_actions WHERE account_id = $1 AND tool IN ('enviar_mensaje', 'crear_cobro')`, [h.accountId]);
  assert.equal(rows.length, 0);
  const done = await task(tk.id);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, { resumen: 'Revisé la agenda; sin cambios.' });
  // Solo le llegaron sus herramientas (y las del equipo).
  const call = h.copilotCalls.at(-1)!;
  const names = call.tools!.map((x) => x.name);
  assert.ok(names.includes('pasar_tarea') && names.includes('ver_inventario'));
  assert.ok(!names.includes('enviar_mensaje') && !names.includes('crear_cobro') && !names.includes('usar_herramientas'));
  const run = (await pool.query(`SELECT * FROM team_runs WHERE id = $1`, [out.runId])).rows[0];
  assert.equal(run.status, 'ok');
  assert.equal(run.trigger, 'tarea');
  assert.equal(run.task_id, tk.id);
});

t('la memoria es de cada agente: el estratega no ve las notas del jefe', async () => {
  plans.jefe = (_req, step) => (step === 0 ? { tool_calls: [{ name: 'guardar_nota', arguments: { nota: 'El dueño prefiere motos de 150cc' } }] } : 'Anotado.');
  assert.equal((await runAgent(deps, h.accountId, 'jefe', 'horario')).status, 'ok');
  let notesSeen = '';
  plans.estratega = (req, step) => {
    if (step === 0) return { tool_calls: [{ name: 'ver_notas', arguments: {} }] };
    notesSeen = toolResults(req).join('\n');
    return 'Nada que hacer.';
  };
  await enable(owner, 'estratega');
  assert.equal((await runAgent(deps, h.accountId, 'estratega', 'horario')).status, 'ok');
  assert.match(notesSeen, /"notas":\[\]/);
  const estrategaCalls = h.copilotCalls.filter((r) => roleOf(r) === 'estratega');
  assert.ok(estrategaCalls.length);
  for (const r of estrategaCalls) assert.ok(!JSON.stringify(r.messages).includes('150cc'), 'la nota del jefe llegó al estratega');
  const jefeLater = h.copilotCalls.filter((r) => roleOf(r) === 'jefe');
  plans.jefe = () => 'Ok.';
  await runAgent(deps, h.accountId, 'jefe', 'horario');
  assert.ok(String(h.copilotCalls.filter((r) => roleOf(r) === 'jefe').at(-1)!.messages[0].content).includes('150cc'), 'el jefe sí recuerda su nota');
  void jefeLater;
  const notes = await owner('GET', '/api/team/agents/jefe/notes');
  assert.equal(notes.json().notes.length, 1);
  assert.equal((await owner('GET', '/api/team/agents/estratega/notes')).json().notes.length, 0);
  assert.equal((await otherOwner('GET', '/api/team/agents/jefe/notes')).json().notes.length, 0);
  assert.equal((await owner('DELETE', '/api/team/agents/jefe/notes')).json().deleted, 1);
});

t('el tope del mes detiene al agente (queda anotado una vez por hora) sin tocar a los demás', async () => {
  await enable(owner, 'entrenador', { monthly_budget_usd: 0.05 });
  plans.entrenador = () => ({ content: 'Revisión lista.', cost_usd: 0.06 });
  const first = await runAgent(deps, h.accountId, 'entrenador', 'horario');
  assert.equal(first.status, 'ok');
  const spent = (await pool.query(`SELECT cost_usd FROM team_runs WHERE id = $1`, [first.runId])).rows[0];
  assert.equal(Number(spent.cost_usd), 0.06);
  const before = h.copilotCalls.length;
  const second = await runAgent(deps, h.accountId, 'entrenador', 'horario');
  assert.equal(second.status, 'skipped');
  assert.match(second.reason!, /tope del mes/);
  assert.equal(h.copilotCalls.length, before, 'no llamó a la IA');
  const third = await runAgent(deps, h.accountId, 'entrenador', 'horario');
  assert.equal(third.status, 'skipped');
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM team_runs WHERE account_id = $1 AND role = 'entrenador' AND status = 'skipped'`, [h.accountId]);
  assert.equal(rows[0].n, 1);
  // Urgente (lista cerrada): al dueño le llega en el momento, una sola vez aunque se vuelva a intentar.
  const { rows: urgent } = await pool.query(`SELECT title, link FROM notifications WHERE account_id = $1 AND title = 'Urgente: Entrenador se detuvo por su tope del mes'`, [h.accountId]);
  assert.deepEqual(urgent, [{ title: 'Urgente: Entrenador se detuvo por su tope del mes', link: '#/equipo' }]);
  // Otro agente sigue trabajando.
  plans.estratega = () => 'Revisé.';
  assert.equal((await runAgent(deps, h.accountId, 'estratega', 'horario')).status, 'ok');
  // Con más tope, vuelve.
  await enable(owner, 'entrenador', { monthly_budget_usd: 5 });
  plans.entrenador = () => 'Ok.';
  assert.equal((await runAgent(deps, h.accountId, 'entrenador', 'horario')).status, 'ok');
});

t('el mismo agente nunca corre dos veces a la vez; dos agentes distintos sí', async () => {
  const windows: Record<string, [number, number][]> = { jefe: [], estratega: [] };
  const slow = (role: string): Plan => async () => {
    const start = Date.now();
    await sleep(250);
    windows[role].push([start, Date.now()]);
    return 'Listo.';
  };
  plans.jefe = slow('jefe');
  plans.estratega = slow('estratega');
  const [a, b, c] = await Promise.all([
    runAgent(deps, h.accountId, 'jefe', 'manual'),
    runAgent(deps, h.accountId, 'jefe', 'manual'),
    runAgent(deps, h.accountId, 'estratega', 'manual'),
  ]);
  assert.deepEqual([a.status, b.status].sort(), ['busy', 'ok']);
  assert.equal(c.status, 'ok');
  assert.equal(windows.jefe.length, 1);
  const [[js, je]] = windows.jefe;
  const [[es, ee]] = windows.estratega;
  assert.ok(js < ee && es < je, 'jefe y estratega trabajaron al mismo tiempo');
  // Al terminar, el turno se suelta.
  const { rows } = await pool.query(`SELECT running_until FROM team_agents WHERE account_id = $1 AND role = 'jefe'`, [h.accountId]);
  assert.equal(rows[0].running_until, null);
});

t('una tarea trabada (su plazo venció) vuelve a la bandeja y cuenta como intento', async () => {
  await pool.query(`UPDATE team_agents SET enabled = false WHERE account_id = $1 AND role = 'estratega'`, [h.accountId]);
  const tk = await ownerTask(owner, { to: 'estratega', kind: 'plan', title: 'Plan de motos', payload: { objetivo: 'Vender motos', pasos: ['Elegir modelo'] } });
  const claimed = await ts.claimTask(h.accountId, 'estratega');
  assert.equal(claimed?.id, tk.id);
  await pool.query(`UPDATE team_tasks SET lease_until = now() - interval '1 minute' WHERE id = $1`, [tk.id]);
  await tickTeam(deps);
  const back = await task(tk.id);
  assert.equal(back.status, 'open');
  assert.equal(back.attempts, 1);
  assert.equal(back.lease_until, null);
  assert.match(back.error, /se reintenta/);
  await owner('POST', `/api/team/tasks/${tk.id}/cancel`);
});

t('tras agotar sus intentos la tarea falla y quien la mandó se entera (agente: aviso; dueño: notificación)', async () => {
  await enable(owner, 'estratega');
  plans.estratega = () => 'No supe cómo hacerlo.';
  // Del dueño: 3 intentos sin entregar → falla → notificación.
  const tk = await ownerTask(owner, { to: 'estratega', kind: 'plan', title: 'Plan imposible', payload: { objetivo: 'x', pasos: ['y'] } });
  for (let i = 1; i <= 3; i++) {
    const out = await runAgent(deps, h.accountId, 'estratega', 'tarea');
    assert.equal(out.status, 'ok');
    assert.equal((await task(tk.id)).status, i < 3 ? 'open' : 'failed', `intento ${i}`);
  }
  const { rows: notes } = await pool.query(`SELECT title FROM notifications WHERE account_id = $1 AND title LIKE '%Plan imposible%'`, [h.accountId]);
  assert.equal(notes.length, 1);
  // De un agente (jefe → estratega): el jefe recibe un aviso en su bandeja.
  const parent = await ownerTask(owner, { to: 'jefe', kind: 'objetivo', title: 'Meta del mes', payload: { objetivo: 'Vender más' } });
  const child = await ts.sendTask({ accountId: h.accountId, from: 'jefe', to: 'estratega', kind: 'plan', title: 'Parte del jefe', payload: { objetivo: 'x', pasos: ['y'] }, parentId: parent.id });
  await pool.query(`UPDATE team_tasks SET max_attempts = 1 WHERE id = $1`, [child.id]);
  await runAgent(deps, h.accountId, 'estratega', 'tarea');
  assert.equal((await task(child.id)).status, 'failed');
  const { rows: avisos } = await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND kind = 'aviso' AND to_agent = 'jefe'`, [h.accountId]);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].payload.tarea_id, child.id);
  assert.equal(avisos[0].payload.estado, 'failed');
  await owner('POST', `/api/team/tasks/${parent.id}/cancel`);
  await pool.query(`UPDATE team_tasks SET status = 'cancelled' WHERE id = $1`, [avisos[0].id]);
});

t('un cambio que llega a clientes o pide aprobación queda pendiente (no se ejecuta) y el dueño lo aprueba', async () => {
  const unit = await owner('POST', '/api/price-items', { code: 'MOTO-1', name: 'Moto 150cc', price_mode: 'exact', price_min: 4250000 });
  assert.equal(unit.statusCode, 200, unit.body);
  const unitId = unit.json().id;
  await enable(owner, 'inventario_precios');
  let result = '';
  plans.inventario_precios = (req, step) => {
    if (step === 0) return { tool_calls: [{ name: 'cambiar_unidad', arguments: { unidad_id: unitId, estado: 'apartada' } }] };
    result = toolResults(req).join('\n');
    return 'Propuse apartarla.';
  };
  const out = await runAgent(deps, h.accountId, 'inventario_precios', 'horario');
  assert.equal(out.status, 'ok');
  assert.match(result, /pendiente_de_aprobacion/);
  assert.equal((await pool.query(`SELECT status FROM price_items WHERE id = $1`, [unitId])).rows[0].status, 'available', 'no se aplicó');
  const { rows: [action] } = await pool.query(`SELECT a.*, t.title AS thread FROM copilot_actions a JOIN copilot_threads t ON t.id = a.thread_id WHERE a.tool = 'cambiar_unidad' AND a.account_id = $1`, [h.accountId]);
  assert.equal(action.status, 'proposed');
  assert.equal(action.thread, 'Equipo: Inventario y precios');
  // Con el Jefe encendido no le llega en el momento: va al resumen del día (nada se aprueba solo).
  const { rows: alerts } = await pool.query(`SELECT title FROM notifications WHERE account_id = $1 AND title = 'Inventario y precios espera tu aprobación'`, [h.accountId]);
  assert.equal(alerts.length, 0);
  const { rows: queued } = await pool.query(`SELECT kind, source FROM team_digest_items WHERE account_id = $1 AND sent_at IS NULL`, [h.accountId]);
  assert.deepEqual(queued, [{ kind: 'aprobacion', source: 'inventario_precios' }]);
  const panel = (await owner('GET', '/api/team')).json().approvals;
  assert.equal(panel.digest, true);
  assert.deepEqual(panel.proposals.map((p: any) => [p.role, p.count]), [['inventario_precios', 1]]);
  assert.ok(panel.proposals[0].thread_id);
  assert.equal((await otherOwner('GET', '/api/team')).json().approvals.proposals.length, 0, 'el otro negocio no las ve');
  assert.equal(await flushDigest(h.accountId), 1);
  const { rows: digest } = await pool.query(`SELECT title, body, link FROM notifications WHERE account_id = $1 AND title LIKE 'Resumen del día%'`, [h.accountId]);
  assert.equal(digest.length, 1);
  assert.equal(digest[0].link, '#/equipo?aprobar=1');
  assert.match(digest[0].body, /Inventario y precios \(1\)/);
  assert.equal(await flushDigest(h.accountId), 0, 'un resumen al día');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE account_id = $1 AND title LIKE 'Resumen del día%'`, [h.accountId])).rows[0].n, 1);
  // Solo la dueña lo aprueba, en su Copiloto.
  const confirm = await owner('POST', `/api/copilot/actions/${action.id}/confirm`, { seen_hash: action.args_hash });
  assert.equal(confirm.statusCode, 200, confirm.body);
  assert.equal((await pool.query(`SELECT status FROM price_items WHERE id = $1`, [unitId])).rows[0].status, 'reserved');
  // Con autonomía de solo consulta, ni siquiera queda propuesta.
  let readOnly = '';
  plans.entrenador = (req, step) => {
    if (step === 0) return { tool_calls: [{ name: 'pasar_tarea', arguments: { para: 'dueno', tipo: 'hallazgo', titulo: 'Semana', datos: { hallazgo: 'Todo bien' } } }, { name: 'cambiar_unidad', arguments: { unidad_id: unitId, estado: 'disponible' } }] };
    readOnly = toolResults(req).join('\n');
    return 'Listo.';
  };
  await runAgent(deps, h.accountId, 'entrenador', 'horario');
  assert.match(readOnly, /no_permitida/);
  assert.match(readOnly, /entregada_al_dueno/);
});

t('el Copiloto y MCP no reciben las herramientas del equipo, y las rutas del equipo rechazan al Copiloto', async () => {
  const names = new Set(COPILOT_TOOLS.map((x) => x.name));
  for (const n of ['pasar_tarea', 'entregar_tarea', 'guardar_nota', 'ver_notas', 'ver_tareas']) assert.ok(!names.has(n), n);
  const r = await h.app.inject({ method: 'PUT', url: '/api/team/agents/jefe', payload: { enabled: false }, headers: { cookie: owner.cookie, 'x-copilot': '1' } });
  assert.equal(r.statusCode, 403, r.body);
});
