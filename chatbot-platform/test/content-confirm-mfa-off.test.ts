/**
 * Sin verificación en dos pasos (como Diego la tiene hoy), pedir contenido desde el Copiloto o el Equipo se aprueba en la
 * tarjeta viendo el costo: la aprobación da el permiso de un solo uso para POST /api/creative/jobs y el motor recibe UN
 * trabajo, con el estilo visual pedido. Antes la tarjeta acababa en «COPILOT_BLOCKED». El modelo es un guion; el motor,
 * un servidor falso.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl } from './creative-fake.js';

process.env.MFA_REQUIRED = 'false';
process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { config } = await import('../src/config.js');
const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { pollJob } = await import('../src/creative/jobs.js');

type AiReq = import('./harness.js').Req;
const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;

let h: Awaited<ReturnType<typeof createHarness>>;
let owner: (method: string, url: string, payload?: unknown) => Promise<any>;
let productId = '';

before(async () => {
  if (!ok) return;
  fake.reset();
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@sinmfa.mx', name: 'Dueña', password: 'Sm-528-Qa-719-Vx', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@sinmfa.mx', 'Sm-528-Qa-719-Vx');
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [h.accountId]);
  productId = (await pool.query(`INSERT INTO creative_products (account_id, title, price, currency) VALUES ($1, 'Pastel de chocolate', '450', 'MXN') RETURNING id`, [h.accountId])).rows[0].id;
  assert.equal((await owner('PUT', '/api/team/agents/contenido', { enabled: true })).statusCode, 200);
});

after(async () => {
  if (h) await h.app.close();
});

t('sin verificación en dos pasos, la dueña aprueba el pedido del Equipo en la tarjeta y el motor recibe un solo trabajo', async () => {
  assert.equal(config.copilot.codeActions, false);
  const task = await owner('POST', '/api/team/tasks', {
    to: 'contenido', kind: 'brief_creativo', title: 'Video animado del pastel',
    payload: { producto_id: productId, mensaje: 'Regala dulzura', publico: 'Hijos en Monterrey', canal: 'anuncio_whatsapp', pieza: 'video', estilo_visual: 'caricatura' },
  });
  assert.ok([200, 201].includes(task.statusCode), task.body);

  h.setCopilotScript((req: AiReq) => {
    if (stepOf(req) === 0) {
      return { tool_calls: [{ name: 'pedir_contenido', arguments: { apartado: 'contenido', tipo: 'comercial', producto_id: productId, opciones: { calidad: 'final', estilo_visual: 'caricatura', brief: 'El pastel de chocolate como personaje de caricatura que saluda.' } } }] };
    }
    if (stepOf(req) === 1) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Pedí el video; espera tu aprobación.' } } }] };
    return 'Listo.';
  });
  const deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o: any) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  const out = await runAgent(deps, h.accountId, 'contenido', 'tarea');
  assert.equal(out.status, "ok", JSON.stringify(out));

  const { rows: [proposal] } = await pool.query(`SELECT id, risk, status, args_hash FROM copilot_actions WHERE account_id = $1 AND tool = 'pedir_contenido'`, [h.accountId]);
  assert.equal(proposal.risk, 'confirm', 'sin verificación en dos pasos no pide código');
  assert.equal(proposal.status, 'proposed', 'nada se pide sin la aprobación de la dueña');
  assert.equal(fake.jobs.size, 0);

  const r = await owner('POST', `/api/copilot/actions/${proposal.id}/confirm`, { seen_hash: proposal.args_hash });
  assert.equal(r.statusCode, 200, r.body);
  const { rows: [done] } = await pool.query(`SELECT status, result, error FROM copilot_actions WHERE id = $1`, [proposal.id]);
  assert.equal(done.status, 'done', JSON.stringify(done.error));
  assert.equal(fake.jobs.size, 1, 'el motor recibió el trabajo (antes: COPILOT_BLOCKED)');
  const sent = [...fake.jobs.values()][0];
  assert.equal((sent.options as any).estilo_visual, 'caricatura');

  // El permiso era de un solo uso: confirmar otra vez no pide un segundo trabajo.
  await owner('POST', `/api/copilot/actions/${proposal.id}/confirm`, { seen_hash: proposal.args_hash });
  assert.equal(fake.jobs.size, 1);

  // Si el motor pierde el trabajo (no se liquida: queda en revisión), Contenido igual se entera, una sola vez.
  const jobId = done.result.trabajo_id as string;
  fake.failNext('GET /trabajos/:job', { status: 404, code: 'not_found', message: 'no existe' });
  await pollJob(jobId);
  const told = await pool.query(`SELECT payload FROM team_tasks WHERE account_id = $1 AND kind = 'pieza_terminada'`, [h.accountId]);
  assert.equal(told.rows.length, 1, 'Contenido sabe que el trabajo falló');
  assert.equal(told.rows[0].payload.estado, 'error');
  assert.equal(told.rows[0].payload.encargo.estilo_visual, 'caricatura');
});
