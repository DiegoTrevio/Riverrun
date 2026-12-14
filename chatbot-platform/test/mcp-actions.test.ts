/**
 * Asistentes de IA externos (MCP), etapa 2: llaves con autonomía. Lo que cambia algo pasa por las reglas del Copiloto:
 * con «approve» todo queda pendiente de aprobación; con «reversible» lo que se puede deshacer se aplica solo y lo que
 * llega a clientes sigue esperando. Solo una persona confirma, desde el panel.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, waitFor } from './harness.js';

const { riskForKey } = await import('../src/mcp/actions.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
type Req = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Req;
let contactId = '';
let n = 0;

async function call(key: string, method: string, params?: Record<string, unknown>) {
  const r = await h.app.inject({
    method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, ...(params ? { params } : {}) }),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
async function tool(key: string, name: string, args: Record<string, unknown> = {}) {
  const res = (await call(key, 'tools/call', { name, arguments: args })).result as { content: { text: string }[]; isError: boolean };
  let data: any = null;
  try { data = JSON.parse(res.content[0].text.split('\n\n').pop()!); } catch { /* mensaje de error en texto */ }
  return { ...res, data };
}
async function newKey(autonomy: string, areas = ['contactos', 'conversaciones']) {
  const r = await owner('POST', '/api/mcp-keys', { name: `Grok ${autonomy}`, areas, autonomy });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as { id: string; key: string };
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  h.setScript(() => ({ messages: ['Con gusto.'] }));
  await h.addUser({ account_id: h.accountId, email: 'duena@mcp2.mx', name: 'Dueña', password: 'Pz-217-Qx-417-Kv', role: 'admin' });
  owner = await h.loginAs('duena@mcp2.mx', 'Pz-217-Qx-417-Kv');
  await h.webhook('Hola, quiero informes', { phone: '5215511130001' });
  await waitFor(async () => !!(await h.conversationFor('5215511130001')), 8000);
  await h.idle();
  contactId = ((await h.conversationFor('5215511130001')) as { contact_id: string }).contact_id;
});

after(async () => {
  if (ok) await h.app.close();
});

test('con «approve» lo reversible también se aprueba; lo demás no cambia', () => {
  assert.equal(riskForKey({ level: 'reversible', reasons: [] }, { autonomy: 'approve' }).level, 'confirm');
  assert.equal(riskForKey({ level: 'reversible', reasons: [] }, { autonomy: 'reversible' }).level, 'reversible');
  assert.equal(riskForKey({ level: 'code', reasons: [] }, { autonomy: 'approve' }).level, 'code');
});

t('una llave de solo consulta no ve ni usa las herramientas que cambian algo', async () => {
  const k = await newKey('read');
  const names = (await call(k.key, 'tools/list')).result.tools.map((x: { name: string }) => x.name);
  assert.ok(names.includes('buscar_contactos'));
  assert.ok(!names.includes('crear_tarea') && !names.includes('ver_aprobaciones'));
  const r = await tool(k.key, 'crear_tarea', { contacto_id: contactId, texto: 'Llamar' });
  assert.equal(r.isError, true);
});

t('«approve»: el cambio queda pendiente en el Copiloto de la persona, con aviso, y se hace al confirmarlo en el panel', async () => {
  const k = await newKey('approve');
  const list = (await call(k.key, 'tools/list')).result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  assert.equal(list.find((x) => x.name === 'crear_tarea')?.annotations.readOnlyHint, false);
  assert.ok(list.some((x) => x.name === 'ver_aprobaciones'));
  assert.ok(!list.some((x) => x.name === 'subir_foto' || x.name === 'usar_herramientas'), 'ni archivos ni las del propio Copiloto');

  const r = await tool(k.key, 'crear_tarea', { contacto_id: contactId, texto: 'Llamar el lunes' });
  assert.equal(r.isError, false, r.content[0].text);
  assert.equal(r.data.estado, 'pendiente_de_aprobacion');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM contact_tasks WHERE contact_id = $1`, [contactId])).rows[0].n, 0, 'todavía no se hizo');

  const { rows: [key] } = await pool.query(`SELECT thread_id FROM mcp_keys WHERE id = $1`, [k.id]);
  const { rows: [action] } = await pool.query(`SELECT id, status, args_hash, user_id FROM copilot_actions WHERE thread_id = $1 AND tool = 'crear_tarea'`, [key.thread_id]);
  assert.equal(action.status, 'proposed');
  const { rows: [turn] } = await pool.query(`SELECT origin, status FROM copilot_turns WHERE thread_id = $1 LIMIT 1`, [key.thread_id]);
  assert.deepEqual(turn, { origin: 'mcp', status: 'done' });
  assert.ok((await pool.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND title LIKE '%espera tu aprobación%'`, [action.user_id])).rowCount);

  const threads = (await owner('GET', '/api/copilot/threads')).json();
  assert.ok(JSON.stringify(threads).includes('Grok approve (asistente de IA)'), 'la persona ve el hilo en su Copiloto');

  const confirmed = await owner('POST', `/api/copilot/actions/${action.id}/confirm`, { seen_hash: action.args_hash });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM contact_tasks WHERE contact_id = $1`, [contactId])).rows[0].n, 1);
  const status = await tool(k.key, 'ver_aprobaciones');
  assert.equal(status.data.acciones[0].estado, 'hecho');
});

t('«reversible»: lo que se puede deshacer se aplica solo; un mensaje al cliente espera aprobación', async () => {
  const k = await newKey('reversible');
  const done = await tool(k.key, 'crear_tarea', { contacto_id: contactId, texto: 'Mandar catálogo', tipo: 'nota' });
  assert.equal(done.data.estado, 'hecho', done.content[0].text);
  const { rows: [a] } = await pool.query(`SELECT status, undo IS NOT NULL AS can_undo FROM copilot_actions WHERE tool = 'crear_tarea' AND status = 'done' ORDER BY created_at DESC LIMIT 1`);
  assert.deepEqual(a, { status: 'done', can_undo: true });

  const conv = (await h.conversationFor('5215511130001')) as { id: string };
  const before = (await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1`, [conv.id])).rows[0].n;
  const msg = await tool(k.key, 'enviar_mensaje', { conversacion_id: conv.id, texto: 'Hola, te mando el catálogo' });
  assert.equal(msg.data.estado, 'pendiente_de_aprobacion', msg.content[0].text);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1`, [conv.id])).rows[0].n, before, 'no se mandó nada');
});

t('la autonomía se valida al crear la llave', async () => {
  const r = await owner('POST', '/api/mcp-keys', { name: 'Mala', areas: ['contactos'], autonomy: 'todo' });
  assert.equal(r.statusCode, 400);
});

t('«reversible» tras leer una conversación (texto de clientes): lo reversible vuelve a pedir aprobación', async () => {
  const k = await newKey('reversible');
  const conv = (await h.conversationFor('5215511130001')) as { id: string };
  assert.equal((await tool(k.key, 'leer_conversacion', { conversacion_id: conv.id })).isError, false);
  const r = await tool(k.key, 'crear_tarea', { contacto_id: contactId, texto: 'Lo que pidió el cliente' });
  assert.equal(r.data.estado, 'pendiente_de_aprobacion', r.content[0].text);
});

t('un llamado automático (encabezado del Copiloto) no confirma ni deshace propuestas', async () => {
  const { rows: [a] } = await pool.query(`SELECT id, args_hash FROM copilot_actions WHERE status = 'proposed' LIMIT 1`);
  const r = await h.app.inject({ method: 'POST', url: `/api/copilot/actions/${a.id}/confirm`, payload: { seen_hash: a.args_hash }, headers: { cookie: owner.cookie, 'x-copilot': '1' } });
  assert.equal(r.statusCode, 403);
});

t('los cambios de un asistente no gastan los pedidos por hora del Copiloto de la persona', async () => {
  const { rows: [u] } = await pool.query(`SELECT id FROM users WHERE email = 'duena@mcp2.mx'`);
  const { rows: [c] } = await pool.query(`SELECT count(*)::int AS n FROM copilot_turns WHERE user_id = $1 AND origin = 'mcp'`, [u.id]);
  assert.ok(c.n > 0);
  const store = await import('../src/copilot/store.js');
  assert.equal((await store.recentTurns(u.id, h.accountId)).user_hour, 0);
});


t('webhook ai.approval_resolved: avisa a la rutina del asistente al aprobar o descartar lo que pidió', async () => {
  const ep = await owner('POST', '/api/webhook-endpoints', { url: 'http://127.0.0.1:9/grok', description: 'Rutina de Grok Bot', events: ['ai.approval_resolved'] });
  assert.equal(ep.statusCode, 200, ep.body);
  const k = await newKey('approve');
  for (const texto of ['Mandar catálogo', 'Llamar el martes']) assert.equal((await tool(k.key, 'crear_tarea', { contacto_id: contactId, texto })).isError, false);
  const { rows: [key] } = await pool.query(`SELECT thread_id FROM mcp_keys WHERE id = $1`, [k.id]);
  const { rows: actions } = await pool.query(`SELECT id, args_hash FROM copilot_actions WHERE thread_id = $1 AND tool = 'crear_tarea' ORDER BY created_at`, [key.thread_id]);
  assert.equal((await owner('POST', `/api/copilot/actions/${actions[0].id}/confirm`, { seen_hash: actions[0].args_hash })).statusCode, 200);
  assert.equal((await owner('POST', `/api/copilot/actions/${actions[1].id}/decline`)).statusCode, 200);
  const { rows } = await pool.query(`SELECT body FROM webhook_events WHERE account_id = $1 AND type = 'ai.approval_resolved' ORDER BY created_at`, [h.accountId]);
  assert.deepEqual(rows.map((r) => [r.body.data.approval.id, r.body.data.approval.status, r.body.data.approval.key.name]), [
    [actions[0].id, 'done', 'Grok approve'], [actions[1].id, 'declined', 'Grok approve'],
  ]);
  assert.equal(JSON.stringify(rows).includes('5215511130001'), false, 'sin datos del cliente');
});
