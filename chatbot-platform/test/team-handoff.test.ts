/**
 * El trabajo que pasa de un agente a otro en una campaña, con la base: el texto aprobado viaja con la pieza, nadie usa
 * uno que el Revisor no aprobó, el encargo del dueño llega hasta Campaña, lo vendido no se anuncia y ningún dictamen se
 * pierde. El modelo es un guion: lo que se prueba es lo que el servidor deja pasar.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, type Req as AiReq, type CopilotOut } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { teamContentFinished, teamPiecesConfirmed } = await import('../src/team/content.js');
const { confirmFaithful } = await import('../src/creative/fidelity.js');
const { checkApproval, checkToolUse, originOf } = await import('../src/team/handoff.js');
const ts = await import('../src/team/store.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
let deps: import('../src/team/runner.js').TeamDeps;
let other = '', userId = '';
let plans: Record<string, (req: AiReq, step: number) => CopilotOut> = {};
const free = { product: '', asset: '' };
const sold = { product: '', asset: '' };
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const userText = (req: AiReq) => String(req.messages.find((m) => m.role === 'user')?.content ?? '');
const lastTool = (req: AiReq) => String(req.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
const call = (name: string, args: Record<string, unknown>): CopilotOut => ({ tool_calls: [{ name, arguments: args }] });
const pass = (para: string, tipo: string, datos: Record<string, unknown>) => call('pasar_tarea', { para, tipo, titulo: `${tipo} de prueba`, datos });
const deliver = (resultado: Record<string, unknown>) => call('entregar_tarea', { resultado });
const only = async (...roles: string[]) => {
  await pool.query(`UPDATE team_agents SET enabled = false WHERE account_id = $1`, [h.accountId]);
  for (const role of roles) await ts.updateAgent(h.accountId, role as any, { enabled: true }, null);
};
const tasks = async (kind: string) => (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND kind = $2 ORDER BY created_at`, [h.accountId, kind])).rows;
const send = (from: string, to: string, kind: string, payload: unknown, parentId?: string) => ts.sendTask({ accountId: h.accountId, from: from as any, to: to as any, kind, title: kind, payload, parentId });

const GOOD = 'Moto libre en $42,500. Escríbenos.';
/** Un texto con su dictamen ya entregado. */
async function verdict(texto: string, dictamen = 'aprobado', parentId?: string, from = 'contenido') {
  const r = await send(from, 'revisor_marca', 'revision_marca', { que: 'Anuncio', texto }, parentId);
  await ts.deliverTask((await ts.claimTask(h.accountId, 'revisor_marca', r.id))!, { dictamen, motivos: [] });
  return r;
}
async function unit(name: string, status: string) {
  const item = (await pool.query(`INSERT INTO price_items (account_id, code, name, price_min, status) VALUES ($1, $2, $3, 4250000, $4) RETURNING id`, [h.accountId, name.replaceAll(' ', '-'), name, status])).rows[0].id;
  const product = (await pool.query(`INSERT INTO creative_products (account_id, title, price, currency, source, source_ref) VALUES ($1, $2, '$42,500.00', 'MXN', 'inventario', $3) RETURNING id`, [h.accountId, name, item])).rows[0].id as string;
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'anuncios', 'done', $3, now()) RETURNING id`, [h.accountId, product, `llave-relevo-${name}`])).rows[0].id;
  const asset = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, 'image', $4, $4, $5, 10) RETURNING id`, [h.accountId, job, product, `out-${name}`, 'd'.repeat(64)])).rows[0].id as string;
  return { product, asset };
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@relevo.mx', name: 'Dueña', password: 'Rl-417-Rv-907-Tz', role: 'admin' });
  userId = (await pool.query(`SELECT id FROM users WHERE email = 'duena@relevo.mx'`)).rows[0].id;
  other = (await h.addAccount({ name: 'Otro relevo', admin: { email: 'b@relevo.mx', name: 'B', password: 'Rl-551-Kq-208-Lm' } })).id;
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setCopilotScript((req) => plans[roleOf(req)]?.(req, stepOf(req)) ?? 'Sin guion.');
  Object.assign(free, await unit('Moto libre', 'available'));
  Object.assign(sold, await unit('Moto vendida', 'sold'));
});
beforeEach(async () => {
  plans = {};
  if (ok) await pool.query(`DELETE FROM team_tasks WHERE account_id = $1`, [h.accountId]);
});
after(async () => { if (ok) await h.app.close(); });

t('el texto aprobado viaja con la pieza terminada, y Contenido no puede cambiarlo por otro sin revisión', async () => {
  await only('contenido', 'revisor_marca', 'campana');
  const brief = await send('estratega', 'contenido', 'brief_creativo', { producto_id: free.product, mensaje: 'm', publico: 'p', canal: 'anuncio_whatsapp' });
  await verdict('Versión vieja en $42,500.', 'cambios', brief.id);
  await verdict(GOOD, 'aprobado', brief.id);
  await ts.deliverTask((await ts.claimTask(h.accountId, 'contenido', brief.id))!, { resumen: 'Pedido.' });
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'imagenes', 'done', 'llave-relevo-1', now()) RETURNING id`, [h.accountId, free.product])).rows[0].id;
  const thread = (await pool.query(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, 'x') RETURNING id`, [h.accountId, userId])).rows[0].id;
  const turn = (await pool.query(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status) VALUES ($1, $2, $3, 'done') RETURNING id`, [thread, h.accountId, userId])).rows[0].id;
  await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, args, risk, status, title, preview, result) VALUES ($1, $2, $3, $4, 'pedir_contenido', '{}', 'confirm', 'done', 'x', $5, $6)`,
    [thread, turn, h.accountId, userId, JSON.stringify({ title: 'x', lines: [], meta: { team_role: 'contenido', team_task_id: brief.id } }), JSON.stringify({ trabajo_id: job })]);
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'imagenes', product_id: free.product }, 'done', null);
  assert.equal((await tasks('pieza_terminada'))[0].payload.encargo.texto_aprobado, GOOD);
  // Si el trabajo falla y Contenido lo repite desde ese aviso, el encargo y el texto aprobado siguen completos.
  const failed = (await tasks('pieza_terminada'))[0];
  const retry = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'imagenes', 'done', 'llave-relevo-2', now()) RETURNING id`, [h.accountId, free.product])).rows[0].id;
  await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, args, risk, status, title, preview, result) VALUES ($1, $2, $3, $4, 'pedir_contenido', '{}', 'confirm', 'done', 'x', $5, $6)`,
    [thread, turn, h.accountId, userId, JSON.stringify({ title: 'x', lines: [], meta: { team_role: 'contenido', team_task_id: failed.id } }), JSON.stringify({ trabajo_id: retry })]);
  await teamContentFinished({ id: retry, account_id: h.accountId, kind: 'imagenes', product_id: free.product }, 'done', null);
  const { encargo } = (await tasks('pieza_terminada'))[1].payload;
  assert.deepEqual([encargo.texto_aprobado, encargo.producto_id, encargo.tarea_id], [GOOD, free.product, brief.id]);
  await pool.query(`UPDATE team_tasks SET status = 'cancelled' WHERE id = $1`, [failed.id]);


  let refused = '';
  plans.contenido = (req, step) => {
    if (step === 0) return pass('campana', 'pieza_lista', { que: 'Anuncio', texto: 'Moto libre en $42,500 con casco de regalo.' });
    if (step === 1) { refused = lastTool(req); return pass('campana', 'pieza_lista', { que: 'Anuncio', texto: GOOD }); }
    return step === 2 ? deliver({ resumen: 'Pasada.' }) : 'Listo.';
  };
  await runAgent(deps, h.accountId, 'contenido', 'tarea');
  assert.match(refused, /no ha aprobado el texto/);
  assert.deepEqual((await tasks('pieza_lista')).map((p) => p.payload.texto), [GOOD]);
});

t('un anuncio o una publicación con un texto sin aprobar se rechaza; con el aprobado pasa', async () => {
  await only('revisor_marca');
  const ad = (texto: string, titulo = 'Moto') => checkToolUse(h.accountId, null, 'preparar_anuncio_whatsapp', { texto, titulo, pieza_id: free.asset });
  await assert.rejects(ad(GOOD), /no ha aprobado/);
  await assert.rejects(checkToolUse(h.accountId, null, 'publicar', { texto: GOOD, piezas: [] }), /no ha aprobado/);
  await assert.rejects(checkToolUse(h.accountId, null, 'meta_mcp_ejecutar', { argumentos: { message: GOOD } }), /no ha aprobado/);
  await verdict(GOOD);
  await ad(GOOD);
  await checkToolUse(h.accountId, null, 'publicar', { texto: GOOD, piezas: [free.asset] });
  await checkToolUse(h.accountId, null, 'meta_mcp_ejecutar', { argumentos: { message: GOOD } });
  await assert.rejects(ad(GOOD, 'Desde $9,999'), /9,999/, 'el título también se revisa');
  // El precio cambió después del dictamen: el texto aprobado ya no es cierto.
  await pool.query(`UPDATE price_items SET price_min = 4400000 WHERE account_id = $1`, [h.accountId]);
  try { await assert.rejects(ad(GOOD), /42,500/); } finally { await pool.query(`UPDATE price_items SET price_min = 4250000 WHERE account_id = $1`, [h.accountId]); }
  await verdict(GOOD, 'bloquear');
  await assert.rejects(ad(GOOD), /«bloquear»/);
});

t('un dictamen de otra cuenta no cuenta; con el Revisor apagado queda la revisión automática', async () => {
  await only('revisor_marca');
  await pool.query(`INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, status, result, finished_at) VALUES ($1, 'revision_marca', 'contenido', 'revisor_marca', 'x', $2, 'done', '{"dictamen":"aprobado"}', now())`, [other, JSON.stringify({ texto: GOOD })]);
  await assert.rejects(checkToolUse(h.accountId, null, 'publicar', { texto: GOOD }), /no ha aprobado/);
  await only();
  await checkToolUse(h.accountId, null, 'publicar', { texto: GOOD });
  await assert.rejects(checkToolUse(h.accountId, null, 'publicar', { texto: 'Moto libre en $19,999' }), /19,999/);
});

t('Probador: una variante con un texto nuevo espera el dictamen; con el visto bueno llega a Campaña', async () => {
  await only('probador', 'revisor_marca', 'campana');
  await verdict(GOOD);
  const second = `¿Listo para rodar? ${GOOD}`;
  const parent = await send('contenido', 'probador', 'pieza_lista', { que: 'Anuncio', texto: GOOD });
  const variants = { prueba: 'Gancho', variable: 'gancho', metrica: 'costo_por_chat', variantes: [{ nombre: 'A', texto: GOOD, cambio: 'original' }, { nombre: 'B', texto: second, cambio: 'pregunta' }] };
  let refused = '', early = '';
  plans.probador = (req, step) => {
    if (/texto_revisado/.test(userText(req))) return step === 0 ? pass('campana', 'variantes', variants) : 'Espero a Campaña.';
    if (step === 0) return pass('campana', 'variantes', variants);
    if (step === 1) { refused = lastTool(req); return pass('revisor_marca', 'revision_marca', { que: 'Variante B', texto: second }); }
    if (step === 2) return deliver({ resumen: 'Ya.' });
    early = lastTool(req);
    return 'Espero el dictamen.';
  };
  plans.revisor_marca = (_r, step) => step ? 'Listo.' : deliver({ dictamen: 'aprobado', motivos: [] });
  await runAgent(deps, h.accountId, 'probador', 'tarea');
  assert.match(refused, /no ha aprobado/);
  assert.match(early, /falta el dictamen/, 'no entrega con un texto en revisión: el dictamen se perdería');
  assert.equal((await ts.getTask(h.accountId, parent.id))!.status, 'waiting');
  await runAgent(deps, h.accountId, 'revisor_marca', 'tarea');
  await runAgent(deps, h.accountId, 'probador', 'tarea');
  assert.equal((await tasks('variantes')).length, 1);
});

t('lo que pidió el dueño, el público y el presupuesto llegan hasta Campaña, también después del motor', async () => {
  await only('campana');
  const goal = await send('owner', 'jefe', 'objetivo', { objetivo: 'Vender la moto', presupuesto_usd: 77 });
  const plan = await send('jefe', 'estratega', 'plan', { objetivo: 'Moto', pasos: ['Brief'] }, goal.id);
  const brief = await send('estratega', 'contenido', 'brief_creativo', { producto_id: free.product, mensaje: 'm', publico: 'Repartidores de Monterrey', canal: 'anuncio_whatsapp', pedido: 'que no parezca de lujo', presupuesto_diario: 150, moneda: 'MXN' }, plan.id);
  const done = (await ts.sendSystemTask(h.accountId, 'contenido', 'pieza_terminada', 'x', { trabajo_id: brief.id, tipo: 'imagenes', estado: 'done', encargo: { tarea_id: brief.id } }))!;
  const ready = await send('contenido', 'campana', 'pieza_lista', { que: 'Anuncio', texto: GOOD }, done.id);
  let prompt = '';
  plans.campana = (req, step) => { prompt = userText(req); return step ? 'Listo.' : deliver({ resumen: 'Visto.' }); };
  await runAgent(deps, h.accountId, 'campana', 'tarea');
  for (const s of ['Encargo original', 'Repartidores de Monterrey', 'que no parezca de lujo', '"presupuesto_diario":150', '"presupuesto_usd":77']) assert.ok(prompt.includes(s), s);
  assert.deepEqual(Object.keys(await originOf(other, { ...ready, payload: {} })), [], 'otra cuenta no lo ve');

  // El encargo también limita el anuncio: ni más presupuesto ni la pieza de otro producto.
  const conn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'z_relevo', 'meta', 'metaads', 'x') RETURNING id`, [h.accountId])).rows[0].id;
  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_1', 'x', 'MXN')`, [conn, h.accountId]);
  const ad = (o: Record<string, unknown>) => checkToolUse(h.accountId, ready, 'preparar_anuncio_whatsapp', { texto: GOOD, pieza_id: free.asset, conexion_id: conn, cuenta_id: 'act_1', presupuesto_diario: 150, ...o });
  await ad({});
  await assert.rejects(ad({ presupuesto_diario: 400 }), /máximo 150 MXN/);
  const helmet = await unit('Casco', 'available');
  await assert.rejects(ad({ pieza_id: helmet.asset }), /otro producto/);
});

t('lo vendido no se encarga, no se pide al motor ni se anuncia', async () => {
  await only('estratega', 'contenido');
  let refused = '';
  plans.estratega = (req, step) => {
    if (step === 0) return pass('contenido', 'brief_creativo', { producto_id: sold.product, mensaje: 'm', publico: 'p', canal: 'redes' });
    refused = lastTool(req);
    return 'No hay.';
  };
  await runAgent(deps, h.accountId, 'estratega', 'horario');
  assert.match(refused, /«Moto vendida» ya se vendió/);
  assert.equal((await tasks('brief_creativo')).length, 0);
  await assert.rejects(checkToolUse(h.accountId, null, 'pedir_contenido', { producto_id: sold.product }), /ya se vendió/);
  await assert.rejects(checkToolUse(h.accountId, null, 'publicar', { texto: '', piezas: [sold.asset] }), /ya se vendió/);
  await checkToolUse(h.accountId, null, 'pedir_contenido', { producto_id: free.product });
});

t('una propuesta que esperó aprobación no sale si la unidad se vendió o el precio cambió', async () => {
  await only('revisor_marca');
  const post = { texto: GOOD, piezas: [free.asset] };
  await checkApproval(h.accountId, 'publicar', post);
  await assert.rejects(checkApproval(h.accountId, 'publicar', { texto: '', piezas: [sold.asset] }), /No se hizo nada: «Moto vendida» ya se vendió/);
  await assert.rejects(checkApproval(h.accountId, 'pedir_contenido', { producto_id: sold.product }), /ya se vendió/);
  await assert.rejects(checkApproval(h.accountId, 'publicar', { ...post, texto: 'Moto libre en $19,999' }), /ya no coincide con tus datos.*19,999/);
  // Por la tarjeta de verdad: queda sin aplicar y dice por qué.
  const { confirmAction } = await import('../src/copilot/actions.js');
  const user = (await pool.query(`SELECT * FROM users WHERE id = $1`, [userId])).rows[0];
  const thread = (await pool.query(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, 'y') RETURNING id`, [h.accountId, userId])).rows[0].id;
  const turn = (await pool.query(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status) VALUES ($1, $2, $3, 'done') RETURNING id`, [thread, h.accountId, userId])).rows[0].id;
  let ran = 0;
  const real = COPILOT_TOOLS.find((x) => x.name === 'pedir_contenido')!;
  const card = async (meta: object) => (await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, args, args_hash, risk, status, title, preview, expires_at) VALUES ($1, $2, $3, $4, 'pedir_contenido', $5, 'h', 'confirm', 'proposed', 'x', $6, now() + interval '1 day') RETURNING *`,
    [thread, turn, h.accountId, userId, JSON.stringify({ producto_id: sold.product }), JSON.stringify({ title: 'x', lines: [], meta })])).rows[0];
  const tools = [{ ...real, schema: { safeParse: (data: unknown) => ({ success: true, data }) }, execute: async () => { ran++; return { data: {} }; } }] as any;
  const confirm = async (meta: object) => confirmAction({ ...deps, tools } as any, { action: await card(meta), user, cookie: '', seenHash: 'h' });
  const out = await confirm({ team_role: 'contenido' });
  assert.deepEqual([out.status, ran], ['failed', 0]);
  assert.match(out.error ?? '', /ya se vendió/);
  assert.equal((await confirm({})).status, 'done', 'lo que pide el dueño por el Copiloto no cambia');
});

t('Meta: no se crea un anuncio nuevo de lo vendido, pero sí se puede pausar el que ya existe', async () => {
  await only('campana', 'revisor_marca');
  await verdict(GOOD);
  const order = await send('estratega', 'contenido', 'brief_creativo', { producto_id: sold.product, mensaje: 'm', publico: 'p', canal: 'anuncio_whatsapp' });
  await assert.rejects(checkToolUse(h.accountId, order, 'meta_mcp_ejecutar', { argumentos: { message: GOOD } }), /ya se vendió/);
  await checkToolUse(h.accountId, order, 'meta_mcp_ejecutar', { argumentos: { ad_id: '1', status: 'PAUSED' } });
});

t('una respuesta que llega durante el turno no gasta un intento de la tarea', async () => {
  await only('probador', 'revisor_marca');
  const parent = await send('contenido', 'probador', 'pieza_lista', { que: 'Anuncio', texto: GOOD });
  const claimed = (await ts.claimTask(h.accountId, 'probador', parent.id))!;
  await verdict(GOOD, 'aprobado', parent.id, 'probador');
  assert.equal(await ts.releaseTask(claimed, ''), 'open');
  assert.equal((await ts.getTask(h.accountId, parent.id))!.attempts, 0);
  const again = (await ts.claimTask(h.accountId, 'probador', parent.id))!;
  await ts.releaseTask(again, '');
  assert.equal((await ts.getTask(h.accountId, parent.id))!.attempts, 1, 'un turno sin avance sí cuenta');
});

t('una parte que falla le llega una sola vez a quien la pasó: en su tarea si sigue con ella, como aviso si ya la entregó', async () => {
  await only('jefe', 'estratega');
  const goal = await send('owner', 'jefe', 'objetivo', { objetivo: 'Vender' });
  const claimed = (await ts.claimTask(h.accountId, 'jefe', goal.id))!;
  const plan = await send('jefe', 'estratega', 'plan', { objetivo: 'x', pasos: ['y'] }, goal.id);
  await ts.releaseTask(claimed, '');
  await ts.failTask(plan, 'No se pudo.');
  assert.equal((await ts.getTask(h.accountId, goal.id))!.status, 'open');
  assert.equal((await tasks('aviso')).length, 0);
  const again = (await ts.claimTask(h.accountId, 'jefe', goal.id))!;
  const late = await send('jefe', 'estratega', 'plan', { objetivo: 'x', pasos: ['z'] }, goal.id);
  await ts.deliverTask(again, { resumen: 'Repartido.' });
  await ts.failTask(late, 'No se pudo.');
  assert.equal((await tasks('aviso')).length, 1);
});

t('con el Revisor apagado, una oferta que el negocio no dio o una palabra que no usa también frenan el anuncio', async () => {
  await only();
  const post = (texto: string) => checkToolUse(h.accountId, null, 'publicar', { texto });
  await assert.rejects(post('Llévate tu moto sin enganche. Escríbenos.'), /sin enganche/);
  await pool.query(`UPDATE creative_products SET description = 'Se entrega sin enganche' WHERE id = $1`, [free.product]);
  try { await post('Llévate tu moto sin enganche. Escríbenos.'); } finally { await pool.query(`UPDATE creative_products SET description = '' WHERE id = $1`, [free.product]); }
  await h.authed('PUT', `/api/brand-identity?account_id=${h.accountId}`, { profile: { voice: { words_avoid: ['barato'] } } });
  await assert.rejects(post('La moto más barata. Escríbenos.'), /barato/);
});

t('una pieza por confirmar no pasa a Campaña; al confirmarla, el aviso trae otra vez el texto aprobado y el encargo', async () => {
  await only('contenido', 'revisor_marca', 'campana');
  const brief = await send('estratega', 'contenido', 'brief_creativo', { producto_id: free.product, mensaje: 'm', publico: 'p', canal: 'anuncio_whatsapp' });
  await verdict(GOOD, 'aprobado', brief.id);
  await ts.deliverTask((await ts.claimTask(h.accountId, 'contenido', brief.id))!, { resumen: 'Pedido.' });
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'imagenes', 'done', 'llave-relevo-conf', now()) RETURNING id`, [h.accountId, free.product])).rows[0].id;
  const asset = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes, meta) VALUES ($1, $2, $3, 'image', 'out-conf', 'out-conf', $4, 10, $5) RETURNING id`,
    [h.accountId, job, free.product, 'e'.repeat(64), JSON.stringify({ copy: { revision: { ok: true, problemas: [], revisada: false, producto: 'redibujado' } } })])).rows[0].id;
  const thread = (await pool.query(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, 'x') RETURNING id`, [h.accountId, userId])).rows[0].id;
  const turn = (await pool.query(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status) VALUES ($1, $2, $3, 'done') RETURNING id`, [thread, h.accountId, userId])).rows[0].id;
  await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, args, risk, status, title, preview, result) VALUES ($1, $2, $3, $4, 'pedir_contenido', '{}', 'confirm', 'done', 'x', $5, $6)`,
    [thread, turn, h.accountId, userId, JSON.stringify({ title: 'x', lines: [], meta: { team_role: 'contenido', team_task_id: brief.id } }), JSON.stringify({ trabajo_id: job })]);
  await teamContentFinished({ id: job, account_id: h.accountId, kind: 'imagenes', product_id: free.product }, 'done', null);
  assert.equal((await tasks('pieza_terminada'))[0].payload.piezas[0].por_confirmar, true);
  await assert.rejects(send('contenido', 'campana', 'pieza_lista', { que: 'Anuncio', texto: GOOD, pieza_ids: [asset] }), /compare con la foto real/);

  await confirmFaithful(h.accountId, asset, userId);
  await teamPiecesConfirmed(h.accountId, job);
  const [, again] = await tasks('pieza_terminada');
  assert.deepEqual([again.payload.piezas[0].por_confirmar, again.payload.encargo.texto_aprobado, again.payload.encargo.tarea_id], [undefined, GOOD, brief.id]);
  await send('contenido', 'campana', 'pieza_lista', { que: 'Anuncio', texto: GOOD, pieza_ids: [asset] });
});
