/**
 * Equipo de agentes de punta a punta, solo con vueltas del planificador (`tickTeam`), como en producción: la dueña manda
 * una meta al Jefe, que reparte al Estratega; el Estratega pide una pieza a Contenido; Contenido la manda al Revisor de
 * marca, que pide cambios una vez y luego la aprueba; Contenido deja el pedido al motor creativo pendiente de la
 * aprobación de la dueña (nunca gasta solo); los resultados suben por la cadena. A la mitad se apaga un agente: su tarea
 * espera hasta que lo encienden. Luego, un brief del Estratega pasa por Contenido, el Revisor, el Probador de creativos y
 * Campaña, y la campaña lista le llega a la dueña en el resumen diario del Jefe (nada se aprueba solo). El lunes, el Jefe
 * hace el reporte de la semana con cifras reales. Al final, una venta de un chat que llegó por un anuncio: el Vendedor la
 * anota con su anuncio y se la pasa al Auditor, que la mide contra el revisor de campañas (reglas, sin IA ni mensajes a
 * clientes); y una campaña pausada por gastar de más le llega a la dueña en el momento.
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
let cascoId = '';
/** Un lunes al mediodía en Ciudad de México: el Jefe hace el reporte de la semana. */
const MONDAY = new Date('2026-12-21T18:00:00Z');
const CASCO_TEXT = 'Casco certificado a $1,200. Envío el mismo día en Monterrey.';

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
    if (u.includes('revisión de horario')) {
      // Un día cualquiera: su revisión (el resumen diario ya salió al empezar el turno, sin pasar por el modelo).
      if (!u.includes('Hoy es lunes')) return 'Revisé el equipo: nada nuevo que repartir.';
      if (step === 0) return { tool_calls: [{ name: 'estadisticas', arguments: { periodo: '7' } }] };
      if (step === 1) {
        const nuevas = /"new_conversations":\s*(\d+)/.exec(toolResults(req).join('\n'))?.[1];
        assert.ok(nuevas !== undefined, 'estadisticas sin conversaciones nuevas');
        return { tool_calls: [pass('dueno', 'reporte', 'Reporte de la semana', { periodo: 'Últimos 7 días', resumen: 'Semana con chats nuevos; falta marcar ventas.', cifras: [`Conversaciones nuevas: ${nuevas}`], recomendaciones: ['Configura tus metas de costo por chat'] })] };
      }
      return 'Reporte enviado.';
    }
    if (step === 0 && u.includes('Partes que ya pasaste')) return { tool_calls: [deliver({ resumen: 'El Estratega eligió la moto y Contenido dejó el pedido de imágenes esperando tu aprobación.', plan: ['Brief de la moto 150cc', 'Piezas aprobadas por marca', 'Pedido al motor por aprobar'] })] };
    if (step === 0) return { tool_calls: [{ name: 'guardar_nota', arguments: { nota: 'nota-secreta-del-jefe: la dueña quiere vender motos' } }, pass('estratega', 'plan', 'Plan para vender motos', { objetivo: 'Vender 3 motos 150cc esta semana', pasos: ['Elegir producto y ángulo', 'Pedir la pieza a Contenido'] })] };
    return 'Repartí el trabajo; espero al Estratega.';
  },
  estratega(req, step) {
    const u = userText(req);
    if (step === 0 && u.includes('Partes que ya pasaste')) return { tool_calls: [deliver({ resumen: 'Brief entregado: moto 150cc, ángulo rendimiento; piezas listas por aprobar.', hecho: ['Brief creativo a Contenido'] })] };
    if (step === 0 && u.includes('casco')) return { tool_calls: [pass('contenido', 'brief_creativo', 'Anuncio del casco', { producto_id: cascoId, mensaje: 'Casco certificado con envío el mismo día', publico: 'Motociclistas en Monterrey', canal: 'anuncio_whatsapp' })] };
    if (step === 0) return { tool_calls: [pass('contenido', 'brief_creativo', 'Imágenes de la moto 150cc', { producto_id: productId, mensaje: 'Rinde 45 km por litro y se entrega hoy', publico: 'Repartidores en Monterrey', canal: 'anuncio_whatsapp', formato: '4:5' })] };
    return 'Esperando a Contenido.';
  },
  contenido(req, step) {
    const u = userText(req);
    const results = toolResults(req).join('\n');
    if (u.includes('Anuncio del casco')) {
      if (step > 0) return 'Esperando.';
      if (u.includes('"tipo":"pieza_lista"')) return { tool_calls: [deliver({ resumen: 'Texto del casco aprobado por marca y en prueba con el Probador de creativos.' })] };
      if (u.includes('"dictamen":"aprobado"')) return { tool_calls: [pass('probador', 'pieza_lista', 'Texto del casco aprobado', { que: 'Texto del anuncio', texto: CASCO_TEXT, producto_id: cascoId })] };
      return { tool_calls: [pass('revisor_marca', 'revision_marca', 'Texto del casco', { que: 'Texto del anuncio', texto: CASCO_TEXT, producto_id: cascoId })] };
    }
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
  probador(req, step) {
    const u = userText(req);
    if (step > 0) return 'Esperando a Campaña.';
    if (u.includes('"tipo":"variantes"')) return { tool_calls: [deliver({ resumen: 'Campaña armó las dos variantes; la ganadora sale con las cifras del revisor de campañas.' })] };
    // Los ganchos son textos nuevos: primero los aprueba el Revisor.
    if (!u.includes('texto_revisado')) return { tool_calls: [`Tu cabeza vale más. ${CASCO_TEXT}`, `Hoy mismo en tu casa. ${CASCO_TEXT}`].map((texto, i) => pass('revisor_marca', 'revision_marca', `Gancho ${i + 1} del casco`, { que: 'Variante del anuncio', texto, producto_id: cascoId })) };
    return {
      tool_calls: [pass('campana', 'variantes', 'Prueba de gancho del casco', {
        prueba: 'Gancho del casco', producto_id: cascoId, variable: 'gancho', metrica: 'costo_por_chat',
        variantes: [
          { nombre: 'Seguridad', texto: `Tu cabeza vale más. ${CASCO_TEXT}`, cambio: 'Gancho de seguridad' },
          { nombre: 'Envío', texto: `Hoy mismo en tu casa. ${CASCO_TEXT}`, cambio: 'Gancho de envío' },
        ],
      })],
    };
  },
  campana(req, step) {
    if (step === 0) return { tool_calls: [pass('dueno', 'campana_lista', 'Campaña del casco lista', { resumen: 'Dos variantes del casco (seguridad y envío) a $150 al día cada una, para comparar costo por chat.', presupuesto_diario: 300, pendiente_de_aprobar: ['Borrador «Seguridad»', 'Borrador «Envío»'] })] };
    if (step === 1) return { tool_calls: [deliver({ resumen: 'Campaña del casco lista; espera la aprobación de la dueña.', borradores: [] })] };
    return 'Listo.';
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
  cascoId = (await pool.query(`INSERT INTO creative_products (account_id, title, price, currency) VALUES ($1, 'Casco certificado', '1200', 'MXN') RETURNING id`, [h.accountId])).rows[0].id;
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

t('una meta de la dueña recorre el equipo solo con el planificador y termina en una propuesta que espera a la dueña', async () => {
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
  // No se le avisa aviso por aviso: queda para el resumen diario del Jefe.
  const { rows: alert } = await pool.query(`SELECT title FROM notifications WHERE account_id = $1 AND title = 'Contenido espera tu aprobación'`, [h.accountId]);
  assert.equal(alert.length, 0);
  const { rows: queued } = await pool.query(`SELECT kind, source, sent_at FROM team_digest_items WHERE account_id = $1 AND title = 'Contenido espera tu aprobación'`, [h.accountId]);
  assert.deepEqual(queued, [{ kind: 'aprobacion', source: 'contenido', sent_at: null }]);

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

t('un brief del Estratega pasa por Contenido, el Revisor, el Probador y Campaña, y la campaña lista llega en el resumen del Jefe', async () => {
  for (const role of ['probador', 'campana']) {
    const r = await owner('PUT', `/api/team/agents/${role}`, { enabled: true });
    assert.equal(r.statusCode, 200, r.body);
  }
  const plan = await owner('POST', '/api/team/tasks', { to: 'estratega', kind: 'plan', title: 'Lanzar el casco', payload: { objetivo: 'Vender el casco certificado con anuncios a WhatsApp', pasos: ['Brief del casco a Contenido'] } });
  assert.equal(plan.statusCode, 200, plan.body);

  // Estratega → Contenido → Revisor (aprueba) → Contenido → Probador → Revisor (los dos ganchos) → Probador → Campaña.
  for (let i = 0; i < 9; i++) assert.equal((await tickTeam(deps)).started, 1, `vuelta ${i + 1}`);
  // Los resultados suben: Probador, Contenido y Estratega entregan.
  for (let i = 0; i < 3; i++) assert.equal((await tickTeam(deps)).started, 1, `vuelta ${i + 10}`);
  assert.equal((await tickTeam(deps)).started, 0, 'nada pendiente');

  const all = await tasks();
  const casco = all.filter((x: any) => x.created_at >= all.find((p: any) => p.title === 'Lanzar el casco').created_at);
  assert.deepEqual(casco.map((x: any) => [x.kind, x.from_agent, x.to_agent, x.status]), [
    ['plan', 'owner', 'estratega', 'done'],
    ['brief_creativo', 'estratega', 'contenido', 'done'],
    ['revision_marca', 'contenido', 'revisor_marca', 'done'],
    ['pieza_lista', 'contenido', 'probador', 'done'],
    ['revision_marca', 'probador', 'revisor_marca', 'done'],
    ['revision_marca', 'probador', 'revisor_marca', 'done'],
    ['variantes', 'probador', 'campana', 'done'],
    ['campana_lista', 'campana', 'owner', 'done'],
  ]);
  const variantes = casco.find((x: any) => x.kind === 'variantes');
  assert.equal(variantes.payload.variantes.length, 2);
  assert.deepEqual([variantes.payload.dias_minimos, variantes.payload.chats_minimos], [3, 10], 'con sus mínimos antes de declarar ganadora');

  // La campaña lista no se lanza ni avisa sola: espera en la cola del resumen diario.
  const { rows: before } = await pool.query(`SELECT kind, source, sent_at FROM team_digest_items WHERE account_id = $1 AND kind = 'campana_lista'`, [h.accountId]);
  assert.deepEqual(before, [{ kind: 'campana_lista', source: 'campana', sent_at: null }]);
  const digests = async () => (await pool.query(`SELECT title, body, link FROM notifications WHERE account_id = $1 AND title LIKE 'Resumen del día%'`, [h.accountId])).rows;
  assert.equal((await digests()).length, 0);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ad_whatsapp_drafts WHERE account_id = $1`, [h.accountId])).rows[0].n, 0, 'ningún anuncio armado ni lanzado');

  // El turno de horario del Jefe (encendido hace días: ya le tocó) manda un solo resumen con todo lo que espera.
  await pool.query(`UPDATE team_agents SET enabled_at = now() - interval '9 days' WHERE account_id = $1 AND role = 'jefe'`, [h.accountId]);
  // Un martes fijo: con el reloj real, esta prueba fallaba si se corría en lunes.
  const tuesday = { ...deps, now: () => new Date(MONDAY.getTime() + 86400_000) };
  assert.equal((await tickTeam(tuesday)).started, 1);
  const [digest, ...more] = await digests();
  assert.equal(more.length, 0);
  assert.equal(digest.title, 'Resumen del día: 2 cosas esperan tu revisión');
  assert.equal(digest.link, '#/equipo?aprobar=1');
  assert.match(digest.body, /Contenido \(1\)/);
  assert.match(digest.body, /Campaña: Campaña del casco lista/);
  assert.match(digest.body, /Nada se aprueba solo/);
  const { rows: pending } = await pool.query(`SELECT count(*)::int AS n FROM team_digest_items WHERE account_id = $1 AND sent_at IS NULL`, [h.accountId]);
  assert.equal(pending[0].n, 0, 'todo lo que estaba en cola salió en el resumen');
  // La propuesta sigue esperando a la dueña: el resumen no aprueba nada.
  const { rows: [proposal] } = await pool.query(`SELECT status FROM copilot_actions WHERE account_id = $1 AND tool = 'pedir_contenido'`, [h.accountId]);
  assert.equal(proposal.status, 'proposed');
  assert.equal(fake.jobs.size, 0);
  // No es lunes para este turno: no hay reporte. Ya corrió por este horario: no vuelve ni repite el resumen.
  assert.equal((await tasks()).filter((x: any) => x.kind === 'reporte').length, 0);
  assert.equal((await tickTeam(tuesday)).started, 0);
  assert.equal((await digests()).length, 1);
});

t('el lunes, el Jefe hace el reporte de la semana con cifras reales y se lo manda a la dueña', async () => {
  // El siguiente día del Jefe cae en lunes (en la zona del negocio).
  await pool.query(`UPDATE team_runs SET started_at = started_at - interval '2 days' WHERE account_id = $1 AND role = 'jefe' AND trigger = 'horario'`, [h.accountId]);
  const monday = { ...deps, now: () => MONDAY };
  assert.equal((await tickTeam(monday)).started, 1);
  const report = await byTitle('Reporte de la semana');
  assert.ok(report, 'no hay reporte');
  assert.deepEqual([report.from_agent, report.to_agent, report.status], ['jefe', 'owner', 'done']);
  const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM conversations WHERE account_id = $1`, [h.accountId]);
  assert.ok(n >= 1);
  assert.deepEqual(report.payload.cifras, [`Conversaciones nuevas: ${n}`]);
  // El reporte le llega en el momento (es para leerse ese día); el resumen no se repite en el mismo día.
  const { rows: alert } = await pool.query(`SELECT body, link FROM notifications WHERE account_id = $1 AND title = 'Jefe: Reporte de la semana'`, [h.accountId]);
  assert.equal(alert.length, 1);
  assert.match(alert[0].body, /Conversaciones nuevas/);
  assert.equal(alert[0].link, '#/equipo');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE account_id = $1 AND title LIKE 'Resumen del día%'`, [h.accountId])).rows[0].n, 1);
  assert.equal((await tickTeam(monday)).started, 0);
});

t('una venta de un chat que llegó por un anuncio: el Vendedor la anota con su anuncio y el Auditor la mide (sin IA ni mensajes)', async () => {
  // Solo los agentes de reglas (y el Jefe, que ya corrió hoy).
  for (const role of ['estratega', 'contenido', 'revisor_marca', 'probador', 'campana']) {
    assert.equal((await owner('PUT', `/api/team/agents/${role}`, { enabled: false })).statusCode, 200);
  }
  const conn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name, synced_at) VALUES ($1, 'e2e_equipo_meta', 'meta', 'metaads', 'Motos Ads', now()) RETURNING id`, [h.accountId])).rows[0].id;
  const draft = (await pool.query(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, headline, body, daily_budget, currency, status, platform_campaign_id, platform_ad_id, launched_at)
     VALUES ($1, $2, 'act_e2e', 'Casco seguro', 'Casco certificado', 'Escríbenos', 150, 'MXN', 'launched', 'cmp_casco', 'pad_casco', now() - interval '3 days') RETURNING id`,
    [h.accountId, conn])).rows[0].id;
  const judgment = (await pool.query(
    `INSERT INTO ad_judgments (account_id, draft_id, verdict, rule, reason, metrics, decided_at) VALUES ($1, $2, 'seguir', 'costo_ok', 'Cuesta menos que la meta por chat.', '{"spend": 300, "chats": 6, "currency": "MXN"}', now() - interval '1 hour') RETURNING id`,
    [h.accountId, draft])).rows[0].id;
  // Un cliente escribe tocando el anuncio (como lo manda Evolution: contextInfo.externalAdReply).
  const r = await h.app.inject({
    method: 'POST', url: `/webhook/${h.token}`,
    payload: {
      event: 'messages.upsert', instance: 'palmas',
      data: {
        key: { remoteJid: '5215533334444@s.whatsapp.net', fromMe: false, id: `AD-E2E-${Date.now()}` }, pushName: 'Cliente',
        message: { extendedTextMessage: { text: 'Hola, vi el casco', contextInfo: { externalAdReply: { sourceType: 'ad', sourceId: 'pad_casco', sourceUrl: 'https://fb.me/casco', title: 'Casco certificado', ctwaClid: 'Clk_e2e' } } } },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    },
  });
  assert.equal(r.statusCode, 200, r.body);
  await h.idle();
  const conv = (await pool.query(`SELECT c.id FROM conversations c JOIN contacts k ON k.id = c.contact_id WHERE k.phone = '5215533334444' AND c.account_id = $1`, [h.accountId])).rows[0].id;
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ad_referrals WHERE conversation_id = $1 AND platform_ad_id = 'pad_casco'`, [conv])).rows[0].n, 1);
  // La venta: la tarjeta de ese chat entra a «ganado».
  const stages = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }]);
  const pipeline = (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas', $2, 'MXN') RETURNING id`, [h.accountId, stages])).rows[0].id;
  const card = String((await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value) VALUES ($1, $2, $3, 'ganado', 1200) RETURNING id`, [h.accountId, pipeline, conv])).rows[0].id);

  for (const role of ['vendedor', 'auditor']) assert.equal((await owner('PUT', `/api/team/agents/${role}`, { enabled: true })).statusCode, 200);
  // Al Vendedor (cada hora) ya le tocó; al Auditor no: trabaja cuando le llega la venta.
  await pool.query(`UPDATE team_agents SET enabled_at = now() - interval '2 days' WHERE account_id = $1 AND role = 'vendedor'`, [h.accountId]);
  const sentBefore = h.sent.length;
  const aiBefore = h.copilotCalls.length;

  assert.equal((await tickTeam(deps)).started, 1, 'el Vendedor');
  const { rows: sales } = await pool.query(`SELECT * FROM team_sales WHERE account_id = $1`, [h.accountId]);
  assert.equal(sales.length, 1);
  const sale = sales[0];
  assert.deepEqual([String(sale.card_id), sale.conversation_id, Number(sale.value), sale.currency, sale.platform_ad_id, sale.draft_id, sale.ad_name],
    [card, conv, 1200, 'MXN', 'pad_casco', draft, 'Casco seguro']);
  const venta = (await tasks()).find((x: any) => x.kind === 'venta');
  assert.deepEqual([venta.from_agent, venta.to_agent, venta.status, venta.id], ['vendedor', 'auditor', 'open', sale.task_id]);
  assert.deepEqual([venta.payload.anuncio_id, venta.payload.borrador_id, venta.payload.tarjeta_id, venta.payload.valor], ['pad_casco', draft, card, 1200]);

  assert.equal((await tickTeam(deps)).started, 1, 'el Auditor');
  const measured = await byTitle(venta.title);
  assert.equal(measured.status, 'done');
  assert.equal(measured.result.registrada, true);
  assert.match(measured.result.resumen, /«Casco seguro».*«seguir» \(regla costo_ok\)/);
  const { rows: [after] } = await pool.query(`SELECT judgment_id, measured_at FROM team_sales WHERE id = $1`, [sale.id]);
  assert.equal(String(after.judgment_id), String(judgment));
  assert.ok(after.measured_at);
  assert.equal((await tickTeam(deps)).started, 0);
  // La misma venta no se anota dos veces aunque el Vendedor vuelva a correr.
  await pool.query(`UPDATE team_runs SET started_at = started_at - interval '2 hours' WHERE account_id = $1 AND role = 'vendedor'`, [h.accountId]);
  assert.equal((await tickTeam(deps)).started, 1);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_sales WHERE account_id = $1`, [h.accountId])).rows[0].n, 1);
  assert.equal((await tasks()).filter((x: any) => x.kind === 'venta').length, 1);

  // Una campaña pausada por gastar de más: le llega a la dueña en el momento, una sola vez.
  await pool.query(
    `INSERT INTO ad_judgments (account_id, draft_id, verdict, rule, reason, action, decided_at) VALUES ($1, $2, 'pausar', 'gasto_sin_chats', 'Gastó tres veces la meta sin chats.', 'paused', now())`,
    [h.accountId, draft]);
  await pool.query(`UPDATE team_agents SET enabled_at = now() - interval '2 days' WHERE account_id = $1 AND role = 'auditor'`, [h.accountId]);
  assert.equal((await tickTeam(deps)).started, 1, 'el Auditor, por horario');
  const urgent = async () => (await pool.query(`SELECT title, body, link FROM notifications WHERE account_id = $1 AND title LIKE 'Urgente:%'`, [h.accountId])).rows;
  const [alert, ...extra] = await urgent();
  assert.equal(extra.length, 0);
  assert.equal(alert.title, 'Urgente: Se pausó la campaña «Casco seguro» por gastar de más');
  assert.equal(alert.link, '#/equipo');
  assert.match(alert.body, /Reanudarla la decides tú/);
  assert.equal((await pool.query(`SELECT status FROM ad_whatsapp_drafts WHERE id = $1`, [draft])).rows[0].status, 'launched', 'el Auditor no toca la campaña');
  assert.equal((await tickTeam(deps)).started, 0);
  assert.equal((await urgent()).length, 1);

  // Reglas: ni una llamada al modelo ni un mensaje a clientes.
  assert.equal(h.copilotCalls.length, aiBefore);
  assert.equal(h.sent.length, sentBefore);
});
