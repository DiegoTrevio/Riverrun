/**
 * El lazo del Equipo con el motor creativo: Contenido propone un pedido, el dueño lo aprueba y, cuando el motor termina,
 * las piezas vuelven a Contenido (`pieza_terminada`) con sus ids y el encargo original; Contenido avisa con pieza_lista
 * (con pieza_ids) para que Campaña o el Probador usen la pieza correcta. Lo que pidió el Copiloto (no el Equipo) no
 * crea tareas. El modelo es un guion.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, type Req as AiReq } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { teamContentFinished } = await import('../src/team/content.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
let deps: import('../src/team/runner.js').TeamDeps;
let userId = '';
let productId = '';
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const userText = (req: AiReq) => String(req.messages.find((m) => m.role === 'user')?.content ?? '');

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@lazo.mx', name: 'Dueña', password: 'Lz-417-Rv-907-Tz', role: 'admin' });
  const owner = await h.loginAs('duena@lazo.mx', 'Lz-417-Rv-907-Tz');
  for (const role of ['contenido', 'probador']) {
    const r = await owner('PUT', `/api/team/agents/${role}`, { enabled: true });
    assert.equal(r.statusCode, 200, r.body);
  }
  userId = (await pool.query(`SELECT id FROM users WHERE email = 'duena@lazo.mx'`)).rows[0].id;
  productId = (await pool.query(`INSERT INTO creative_products (account_id, title, photos) VALUES ($1, 'Pastel de chocolate', '[]') RETURNING id`, [h.accountId])).rows[0].id;
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
});

after(async () => {
  if (ok) await h.app.close();
});

/** Un trabajo de contenido con sus piezas y la propuesta aprobada que lo pidió (del Equipo si trae `meta`). */
async function approvedJob(meta: Record<string, unknown> | null, withPieces = true) {
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'comercial', 'done', $3, now()) RETURNING id`,
    [h.accountId, productId, `llave-${Math.random().toString(36).slice(2, 12)}`])).rows[0].id as string;
  const pieces: string[] = [];
  for (const [kind, n] of withPieces ? [['video', 1], ['image', 2]] as const : []) {
    pieces.push((await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, format, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 10) RETURNING id`,
      [h.accountId, job, productId, kind, kind === 'video' ? 'comercial-9x16' : 'portada', `out-${job}-${n}`, `${h.accountId}/x/${job}-${n}`, 'c'.repeat(64)])).rows[0].id);
  }
  const thread = (await pool.query(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, 'Equipo: Contenido') RETURNING id`, [h.accountId, userId])).rows[0].id;
  const turn = (await pool.query(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status) VALUES ($1, $2, $3, 'done') RETURNING id`, [thread, h.accountId, userId])).rows[0].id;
  await pool.query(
    `INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, args, risk, status, title, preview, result)
     VALUES ($1, $2, $3, $4, 'pedir_contenido', '{}', 'confirm', 'done', 'Pedir comercial', $5, $6)`,
    [thread, turn, h.accountId, userId, JSON.stringify({ title: 'Pedir comercial', lines: [], ...(meta ? { meta } : {}) }), JSON.stringify({ trabajo_id: job })],
  );
  return { job, pieces };
}

t('el trabajo aprobado vuelve a Contenido con sus piezas y su encargo, y Contenido pasa la pieza correcta', async () => {
  const brief = (await pool.query(
    `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, status) VALUES ($1, 'brief_creativo', 'estratega', 'contenido', 'Pastel para Día de las Madres', $2, 'done') RETURNING id`,
    [h.accountId, JSON.stringify({ producto_id: productId, mensaje: 'Regala dulzura', publico: 'Hijos en Monterrey', canal: 'anuncio_whatsapp', pieza: 'video', estilo_visual: 'caricatura', pedido: 'un video animado tipo caricatura' })],
  )).rows[0].id;
  const { job, pieces } = await approvedJob({ team_role: 'contenido', team_task_id: brief });
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'comercial', product_id: productId }, 'done', null);

  const { rows: [done] } = await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND kind = 'pieza_terminada'`, [h.accountId]);
  assert.equal(done.to_agent, 'contenido');
  assert.equal(done.from_agent, 'sistema');
  assert.equal(done.status, 'open');
  assert.deepEqual(done.payload.piezas.map((p: any) => p.id), pieces);
  assert.equal(done.payload.encargo.tarea_id, brief);
  assert.equal(done.payload.encargo.estilo_visual, 'caricatura');

  h.setCopilotScript((req) => {
    if (roleOf(req) !== 'contenido') return 'Sin guion.';
    const u = userText(req);
    assert.match(u, /pieza_terminada/);
    assert.ok(pieces.every((id) => u.includes(id)), 'Contenido ve los ids de las piezas');
    if (stepOf(req) === 0) {
      return { tool_calls: [{ name: 'pasar_tarea', arguments: { para: 'probador', tipo: 'pieza_lista', titulo: 'Video del pastel listo', datos: { que: 'Video caricatura del pastel', texto: 'Regala dulzura este 10 de mayo.', producto_id: productId, pieza_ids: [pieces[0]] } } }] };
    }
    if (stepOf(req) === 1) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Pasé el video al Probador.' } } }] };
    return 'Listo.';
  });
  const out = await runAgent(deps, h.accountId, 'contenido', 'tarea');
  assert.equal(out.status, 'ok', JSON.stringify(out));
  const { rows: [ready] } = await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND kind = 'pieza_lista'`, [h.accountId]);
  assert.equal(ready.to_agent, 'probador');
  assert.deepEqual(ready.payload.pieza_ids, [pieces[0]]);
  assert.equal((await pool.query(`SELECT status FROM team_tasks WHERE id = $1`, [done.id])).rows[0].status, 'done');
});

t('lo que pidió el Copiloto (sin agente del Equipo) no crea tareas del Equipo', async () => {
  const count = async () => (await pool.query(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1`, [h.accountId])).rows[0].n;
  const before = await count();
  const { job } = await approvedJob(null);
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'comercial', product_id: productId }, 'done', null);
  assert.equal(await count(), before);
});

t('un trabajo del Equipo que falla también vuelve, con el motivo', async () => {
  const { job } = await approvedJob({ team_role: 'contenido' }, false);
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'comercial', product_id: productId }, 'error', { code: 'motor', message: 'Higgsfield rechazó la toma' });
  const { rows: [failed] } = await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND kind = 'pieza_terminada' AND payload->>'trabajo_id' = $2`, [h.accountId, job]);
  assert.equal(failed.payload.estado, 'error');
  assert.equal(failed.payload.error, 'Higgsfield rechazó la toma');
  assert.deepEqual(failed.payload.piezas, []);
  assert.match(failed.title, /falló/);
});

t('el mismo cierre no avisa dos veces al agente', async () => {
  const { job } = await approvedJob({ team_role: 'contenido' }, false);
  const n = async () => (await pool.query(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1 AND payload->>'trabajo_id' = $2`, [h.accountId, job])).rows[0].n;
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'comercial', product_id: productId }, 'error', { code: 'motor_unreachable', message: 'Sin respuesta' });
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'comercial', product_id: productId }, 'error', { code: 'motor_unreachable', message: 'Sin respuesta' });
  assert.equal(await n(), 1);
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'comercial', product_id: productId }, 'done', null);
  assert.equal(await n(), 2, 'si después sí termina, también se avisa');
});
