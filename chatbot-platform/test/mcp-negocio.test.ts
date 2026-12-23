/**
 * Asistentes de IA externos (MCP), etapa 3, y Copiloto: inventario, contenido y publicaciones. Cambiar una unidad es
 * reversible (con «Deshacer»), publicar espera aprobación y pedir contenido nunca gasta sin el código de la persona.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { packOf } = await import('../src/copilot/registry.js');
const { config } = await import('../src/config.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
type Req = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Req;
let key = '';
let unitId = '';
let n = 0;

async function tool(name: string, args: Record<string, unknown> = {}) {
  const r = await h.app.inject({
    method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
  });
  assert.equal(r.statusCode, 200, r.body);
  const res = r.json().result as { content: { text: string }[]; isError: boolean };
  let data: any = null;
  try { data = JSON.parse(res.content[0].text.split('\n\n').pop()!); } catch { /* error en texto */ }
  return { ...res, data };
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@mcp3.mx', name: 'Dueña', password: 'Pz-317-Qx-517-Kv', role: 'admin' });
  owner = await h.loginAs('duena@mcp3.mx', 'Pz-317-Qx-517-Kv');
  const made = await owner('POST', '/api/price-items', { code: 'CASA-7', name: 'Casa en Cumbres', price_mode: 'exact', price_min: 350000000, location: 'Cumbres, Monterrey' });
  assert.equal(made.statusCode, 200, made.body);
  unitId = made.json().id;
  const k = await owner('POST', '/api/mcp-keys', { name: 'Grok inventario', areas: ['inventario', 'contenido', 'publicaciones'], autonomy: 'reversible' });
  assert.equal(k.statusCode, 200, k.body);
  key = k.json().key;
});

after(async () => {
  if (ok) await h.app.close();
});

test('las herramientas nuevas tienen su paquete y nombres únicos', () => {
  const names = COPILOT_TOOLS.map((x) => x.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of ['ver_inventario', 'cambiar_unidad', 'ver_contenido', 'pedir_contenido', 'cancelar_contenido', 'ver_publicaciones', 'publicar']) {
    const def = COPILOT_TOOLS.find((x) => x.name === name);
    assert.ok(def, name);
    assert.ok(['inventario', 'contenido', 'publicaciones'].includes(packOf(def!)), name);
  }
});

t('ver_inventario encuentra la unidad con su precio, estado y ubicación', async () => {
  const r = await tool('ver_inventario', { texto: 'cumbres' });
  assert.equal(r.isError, false, r.content[0].text);
  assert.equal(r.data.encontradas, 1);
  assert.deepEqual({ ...r.data.unidades[0], id: undefined, estado_desde: undefined, descripcion: undefined },
    { id: undefined, codigo: 'CASA-7', nombre: 'Casa en Cumbres', descripcion: undefined, unidad: 'servicio', precio: 3500000, precio_maximo: null, estado: 'disponible', ubicacion: 'Cumbres, Monterrey', enlace: '', familia: '', atributos: {}, fotos: 0, activo: true, estado_desde: undefined });
});

t('cambiar_unidad la aparta al momento (reversible) y «Deshacer» la regresa', async () => {
  const r = await tool('cambiar_unidad', { unidad_id: unitId, estado: 'apartada' });
  assert.equal(r.data?.estado, 'hecho', r.content[0].text);
  assert.equal((await pool.query(`SELECT status FROM price_items WHERE id = $1`, [unitId])).rows[0].status, 'reserved');
  const { rows: [a] } = await pool.query(`SELECT id FROM copilot_actions WHERE tool = 'cambiar_unidad' AND status = 'done' ORDER BY created_at DESC LIMIT 1`);
  const undo = await owner('POST', `/api/copilot/actions/${a.id}/undo`);
  assert.equal(undo.statusCode, 200, undo.body);
  assert.equal((await pool.query(`SELECT status FROM price_items WHERE id = $1`, [unitId])).rows[0].status, 'available');
});

t('publicar ahora espera aprobación; nada sale a las redes', async () => {
  const r = await tool('publicar', { texto: 'Casa en Cumbres, 3 recámaras', redes: ['00000000-0000-4000-8000-000000000001'], modo: 'ahora' });
  assert.equal(r.data?.estado, 'pendiente_de_aprobacion', r.content[0].text);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_publications`)).rows[0].n, 0);
});

t('un borrador de publicación se deshace desde el Copiloto; si ya se programó, no se borra', async () => {
  const { rows: [sa] } = await pool.query(
    `INSERT INTO social_accounts (account_id, zernio_account_id, platform, username, status) VALUES ($1, 'zer_undo', 'facebook', 'casas', 'active') RETURNING id`, [h.accountId]);
  const undoLast = async () => {
    const { rows: [a] } = await pool.query(`SELECT id FROM copilot_actions WHERE tool = 'publicar' AND status = 'done' ORDER BY created_at DESC LIMIT 1`);
    return owner('POST', `/api/copilot/actions/${a.id}/undo`);
  };
  const first = await tool('publicar', { texto: 'Casa en Cumbres', redes: [sa.id], modo: 'borrador' });
  assert.equal(first.data?.estado, 'hecho', first.content[0].text);
  const undo = await undoLast();
  assert.equal(undo.statusCode, 200, undo.body);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_publications`)).rows[0].n, 0);
  await tool('publicar', { texto: 'Otra casa', redes: [sa.id], modo: 'borrador' });
  await pool.query(`UPDATE social_publications SET status = 'programada'`);
  assert.notEqual((await undoLast()).statusCode, 200);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_publications`)).rows[0].n, 1);
});

t('un trabajo de contenido no se pide desde el Copiloto sin el código; el estimado sí pasa esa revisión', async () => {
  // Con el motor «configurado» (sin motor real): la revisión del Copiloto va antes que hablar con él.
  const token = config.motor.token;
  (config.motor as { token: string }).token = 'prueba';
  after(() => { (config.motor as { token: string }).token = token; });
  const jobs = await h.app.inject({ method: 'POST', url: '/api/creative/jobs', payload: { kind: 'imagenes', product_id: unitId, options: {}, confirm_usd: 1, idempotency_key: 'prueba-123456' }, headers: { cookie: owner.cookie, 'x-copilot': '1' } });
  assert.equal(jobs.statusCode, 403);
  assert.match(jobs.body, /Copiloto/);
  const est = await h.app.inject({ method: 'POST', url: '/api/creative/estimate', payload: { kind: 'imagenes', product_id: unitId, options: {} }, headers: { cookie: owner.cookie, 'x-copilot': '1' } });
  assert.doesNotMatch(est.body, /El Copiloto no hace esta acción/);
});

t('webhook content.finished: avisa cuando termina un trabajo de Contenido, sin datos de clientes', async () => {
  const { contentFinished } = await import('../src/mcp/events.js');
  const ep = await owner('POST', '/api/webhook-endpoints', { url: 'http://127.0.0.1:9/grok', description: 'Rutina de Grok Bot', events: ['content.finished'] });
  assert.equal(ep.statusCode, 200, ep.body);
  const jobId = '00000000-0000-4000-8000-0000000000aa';
  await contentFinished({ id: jobId, account_id: h.accountId, kind: 'fotos', product_id: null }, 'error', { code: 'motor', message: 'El motor no respondió' });
  const { rows } = await pool.query(`SELECT body FROM webhook_events WHERE account_id = $1 AND type = 'content.finished'`, [h.accountId]);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0].body.data.job, url: undefined }, { id: jobId, kind: 'fotos', status: 'error', product_id: null, assets: 0, error: 'El motor no respondió', url: undefined });
  assert.match(rows[0].body.data.job.url, /#\/contenido$/);
});
