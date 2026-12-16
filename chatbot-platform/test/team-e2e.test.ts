/**
 * Equipo de agentes de punta a punta, solo con vueltas del planificador (`tickTeam`), como en producción: la dueña manda
 * una meta al Jefe, que reparte al Estratega; el Estratega pide una pieza a Contenido; Contenido la manda al Revisor de
 * marca, que pide cambios una vez y luego la aprueba; Contenido deja el pedido al motor creativo pendiente de la
 * aprobación de la dueña (nunca gasta solo); los resultados suben por la cadena; el Reporte semanal arma su reporte con
 * cifras reales y se lo manda a la dueña. A la mitad se apaga un agente: su tarea espera hasta que lo encienden.
 * Cada agente solo ve su ficha, su memoria y su tarea. El modelo es un guion; el motor creativo, un servidor falso.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { tickTeam } = await import('../src/team/scheduler.js');
const { CATALOG, ROLES } = await import('../src/team/catalog.js');

type AiReq = import('./harness.js').Req;
type Out = import('./harness.js').CopilotOut;

const ok: boolean = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: any;
let owner: any;
let deps: import('../src/team/runner.js').TeamDeps;
let productId = '';

const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const userText = (req: AiReq) => String(req.messages.find((m) => m.role === 'user')?.content ?? '');
const toolResults = (req: AiReq) => req.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
const pass = (para: string, tipo: string, titulo: string, datos: Record<string, unknown>) => ({ name: 'pasar_tarea', arguments: { para, tipo, titulo, datos } });
const deliver = (resultado: Record<string, unknown>) => ({ name: 'entregar_tarea', arguments: { resultado } });

/** Qué hace cada agente según lo que trae su tarea (como lo haría un modelo que sigue su ficha). */
const plans: Record<string, (req: AiReq, step: number) => Out> = {
  jefe(req, step) {
    const u = userText(req);
    if (step === 0 && u.includes('Partes que ya pasaste')) return { tool_calls: [deliver({ resumen: 'El Estratega eligió la moto y Contenido dejó el pedido de imágenes esperando tu aprobación.', plan: ['Brief de la moto 150cc', 'Piezas aprobadas por marca', 'Pedido al motor por aprobar'] })] };
    if (step === 0) return { tool_calls: [{ name: 'guardar_nota', arguments: { nota: 'nota-secreta-del-jefe: la dueña quiere vender motos' } }, pass('estratega', 'plan', 'Plan para vender motos', { objetivo: 'Vender 3 motos 150cc esta semana', pasos: ['Elegir producto y ángulo', 'Pedir la pieza a Contenido'] })] };
    return 'Repartí el trabajo; espero al Estratega.';
  },
  estratega(req, step) {
    const u = userText(req);
    if (step === 0 && u.includes('Partes que ya pasaste')) return { tool_calls: [deliver({ resumen: 'Brief entregado: moto 150cc, ángulo rendimiento; piezas listas por aprobar.', hecho: ['Brief creativo a Contenido'] })] };
    if (step === 0) return { tool_calls: [pass('contenido', 'brief_creativo', 'Imágenes de la moto 150cc', { producto_id: productId, mensaje: 'Rinde 45 km por litro y se entrega hoy', publico: 'Repartidores en Monterrey', canal: 'anuncio_whatsapp', formato: '4:5' })] };
    return 'Esperando a Contenido.';
  },
  contenido(req, step) {
    const u = userText(req);
    const results = toolResults(req).join('\n');
    if (step === 0 && u.includes('"dictamen":"aprobado"')) {
      return { tool_calls: [{ name: 'pedir_contenido', arguments: { apartado: 'contenido', tipo: 'imagenes', producto_id: productId, opciones: { brief: 'Moto 150cc para repartidores: rinde 45 km por litro y se entrega hoy. Precio $42,500.' } } }] };
    }
    if (step === 1 && results.includes('pendiente_de_aprobacion')) return { tool_calls: [deliver({ resumen: 'Pedí las imágenes de la moto; el pedido espera la aprobación de la dueña.', trabajo: 'pendiente de aprobación' })] };
    if (step === 0 && u.includes('"dictamen":"cambios"')) return { tool_calls: [pass('revisor_marca', 'revision_marca', 'Texto corregido de la moto', { que: 'Texto del anuncio', texto: 'Moto 150cc a $42,500. Rinde 45 km por litro.', producto_id: productId })] };
    if (step === 0) return { tool_calls: [pass('revisor_marca', 'revision_marca', 'Texto de la moto', { que: 'Texto del anuncio', texto: 'Moto 150cc a $39,900, ¡garantizado!', producto_id: productId })] };
    return 'Esperando el dictamen.';
  },
  revisor_marca(req, step) {
    const u = userText(req);
    if (step > 0) return 'Dictamen entregado.';
    if (u.includes('39,900')) return { tool_calls: [deliver({ dictamen: 'cambios', motivos: ['El precio real es $42,500', 'Quita «garantizado»'] })] };
    return { tool_calls: [deliver({ dictamen: 'aprobado', motivos: [] })] };
  },
  reporte(req, step) {
    if (step === 0) return { tool_calls: [{ name: 'estadisticas', arguments: { periodo: '7' } }] };
    if (step === 1) {
      const nuevas = /"new_conversations":\s*(\d+)/.exec(toolResults(req).join('\n'))?.[1];
      assert.ok(nuevas !== undefined, 'estadisticas sin conversaciones nuevas');
      return { tool_calls: [pass('dueno', 'reporte', 'Reporte de la semana', { periodo: 'Últimos 7 días', resumen: 'Semana con chats nuevos; falta marcar ventas.', cifras: [`Conversaciones nuevas: ${nuevas}`], recomendaciones: ['Configura tus metas de costo por chat'] })] };
    }
    return 'Reporte enviado.';
  },
};

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@motos.mx', name: 'Dueña', password: 'Mt-713-Qa-402-Zx', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@motos.mx', 'Mt-713-Qa-402-Zx');
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [h.accountId]);
  productId = (await pool.query(`INSERT INTO creative_products (account_id, title, price, currency) VALUES ($1, 'Moto 150cc', '42500', 'MXN') RETURNING id`, [h.accountId])).rows[0].id;
  // Un chat real de un cliente: el reporte lo cuenta.
  h.setScript(() => ({ messages: ['¡Hola! ¿En qué te ayudo?'] }));
  await h.webhook('Hola, me interesa la moto');
  await h.idle();
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r: any) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setCopilotScript((req: AiReq) => {
    const plan = plans[roleOf(req)];
    assert.ok(plan, `sin guion para «${roleOf(req)}»`);
    return plan(req, stepOf(req));
  });
});

after(async () => {
  if (ok) await h.app.close();
});

const tasks = async () => (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 ORDER BY created_at`, [h.accountId])).rows;
const byTitle = async (title: string) => (await tasks()).find((x: any) => x.title === title);

t('una meta de la dueña recorre el equipo solo con el planificador y termina en una aprobación y un reporte', async () => {
  for (const role of ['jefe', 'estratega', 'contenido', 'revisor_marca']) {
    const r = await owner('PUT', `/api/team/agents/${role}`, { enabled: true });
    assert.equal(r.statusCode, 200, r.body);
  }
  const goal = await owner('POST', '/api/team/tasks', { to: 'jefe', kind: 'objetivo', title: 'Vender las motos 150cc', payload: { objetivo: 'Vender 3 motos 150cc esta semana' } });
  assert.equal(goal.statusCode, 200, goal.body);
  const goalId = goal.json().task.id;

  // 1. Jefe reparte; 2. Estratega pide la pieza; 3. Contenido la manda a revisar; 4. Revisor pide cambios.
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await byTitle('Vender las motos 150cc')).status, 'waiting');
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await byTitle('Plan para vender motos')).status, 'waiting');
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await byTitle('Imágenes de la moto 150cc')).status, 'waiting');
  assert.equal((await tickTeam(deps)).started, 1);
  const first = await byTitle('Texto de la moto');
  assert.equal(first.status, 'done');
  assert.equal(first.result.dictamen, 'cambios');
  // 5. Contenido vuelve (la revisión terminó), corrige y manda otra revisión.
  assert.equal((await byTitle('Imágenes de la moto 150cc')).status, 'open');
  assert.equal((await tickTeam(deps)).started, 1);
  const second = await byTitle('Texto corregido de la moto');
  assert.equal(second.status, 'open');

  // A la mitad se apaga el Revisor: su tarea espera en la bandeja; los demás no se traban.
  assert.equal((await owner('PUT', '/api/team/agents/revisor_marca', { enabled: false })).statusCode, 200);
  assert.equal((await tickTeam(deps)).started, 0);
  assert.equal((await tickTeam(deps)).started, 0);
  assert.equal((await byTitle('Texto corregido de la moto')).status, 'open');
  assert.equal((await owner('PUT', '/api/team/agents/revisor_marca', { enabled: true })).statusCode, 200);

  // 6. Revisor aprueba; 7. Contenido pide las imágenes (queda pendiente) y entrega; 8. Estratega entrega; 9. Jefe entrega.
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await byTitle('Texto corregido de la moto')).result.dictamen, 'aprobado');
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await byTitle('Imágenes de la moto 150cc')).status, 'done');
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await byTitle('Plan para vender motos')).status, 'done');
  assert.equal((await tickTeam(deps)).started, 1);
  const goalDone = await byTitle('Vender las motos 150cc');
  assert.equal(goalDone.status, 'done');
  assert.match(goalDone.result.resumen, /esperando tu aprobación/);
  assert.equal((await tickTeam(deps)).started, 0, 'nada pendiente');

  // La cadena: quién mandó qué a quién y de qué tarea salió.
  const all = await tasks();
  const chain = all.filter((x: any) => x.kind !== 'aviso').map((x: any) => [x.kind, x.from_agent, x.to_agent, x.status, all.find((p: any) => p.id === x.parent_id)?.title ?? null]);
  assert.deepEqual(chain, [
    ['objetivo', 'owner', 'jefe', 'done', null],
    ['plan', 'jefe', 'estratega', 'done', 'Vender las motos 150cc'],
    ['brief_creativo', 'estratega', 'contenido', 'done', 'Plan para vender motos'],
    ['revision_marca', 'contenido', 'revisor_marca', 'done', 'Imágenes de la moto 150cc'],
    ['revision_marca', 'contenido', 'revisor_marca', 'done', 'Imágenes de la moto 150cc'],
  ]);
  assert.equal(all.find((x: any) => x.id === goalId).attempts <= 1, true, 'esperar no gasta intentos');

  // El pedido al motor creativo quedó pendiente de la dueña (con código), con su costo: no se pidió ningún trabajo.
  const { rows: proposals } = await pool.query(
    `SELECT a.status, a.risk, a.title, t.title AS thread FROM copilot_actions a JOIN copilot_threads t ON t.id = a.thread_id WHERE a.account_id = $1 AND a.tool = 'pedir_contenido'`,
    [h.accountId],
  );
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, 'proposed');
  assert.equal(proposals[0].risk, 'code');
  assert.equal(proposals[0].thread, 'Equipo: Contenido');
  assert.match(proposals[0].title, /hasta 0\.32 USD/);
  assert.equal(fake.jobs.size, 0, 'el motor no recibió ningún trabajo');
  assert.ok(fake.requests.some((r) => r.path === '/estimar'));
  const { rows: alert } = await pool.query(`SELECT title FROM notifications WHERE account_id = $1 AND title = 'Contenido espera tu aprobación'`, [h.accountId]);
  assert.equal(alert.length, 1);

  // Cada agente solo vio su ficha y su memoria: ni la ficha ni las notas de otro.
  const fichas = Object.fromEntries(ROLES.map((r) => [r, CATALOG[r].ficha.slice(0, 60)]));
  const seen = new Set<string>();
  for (const req of h.copilotCalls as AiReq[]) {
    const role = roleOf(req);
    seen.add(role);
    const text = JSON.stringify(req.messages);
    assert.ok(text.includes(JSON.stringify(fichas[role]).slice(1, -1)), `${role} no tiene su ficha`);
    for (const other of ROLES) if (other !== role) assert.ok(!text.includes(JSON.stringify(fichas[other]).slice(1, -1)), `${role} vio la ficha de ${other}`);
    if (role !== 'jefe') assert.ok(!text.includes('nota-secreta-del-jefe'), `${role} vio la nota del jefe`);
  }
  assert.deepEqual([...seen].sort(), ['contenido', 'estratega', 'jefe', 'revisor_marca']);
});

t('el reporte semanal, por horario, cuenta con cifras reales y se lo manda a la dueña', async () => {
  assert.equal((await owner('PUT', '/api/team/agents/reporte', { enabled: true })).statusCode, 200);
  // Encendido hace semanas: ya le tocó su lunes.
  await pool.query(`UPDATE team_agents SET enabled_at = now() - interval '9 days' WHERE account_id = $1 AND role = 'reporte'`, [h.accountId]);
  assert.equal((await tickTeam(deps)).started, 1);
  const report = await byTitle('Reporte de la semana');
  assert.ok(report, 'no hay reporte');
  assert.equal(report.from_agent, 'reporte');
  assert.equal(report.to_agent, 'owner');
  assert.equal(report.status, 'done');
  const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM conversations WHERE account_id = $1`, [h.accountId]);
  assert.ok(n >= 1);
  assert.deepEqual(report.payload.cifras, [`Conversaciones nuevas: ${n}`]);
  const { rows: alert } = await pool.query(`SELECT body FROM notifications WHERE account_id = $1 AND title = 'Reporte semanal: Reporte de la semana'`, [h.accountId]);
  assert.equal(alert.length, 1);
  assert.match(alert[0].body, /Conversaciones nuevas/);
  // Ya corrió por este horario: no vuelve hasta el siguiente lunes.
  assert.equal((await tickTeam(deps)).started, 0);
  const { rows: runs } = await pool.query(`SELECT trigger, status FROM team_runs WHERE account_id = $1 AND role = 'reporte'`, [h.accountId]);
  assert.deepEqual(runs, [{ trigger: 'horario', status: 'ok' }]);
});
