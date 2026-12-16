/**
 * Del inventario a Contenido: los conceptos que vende el bot (lista de precios con sus fotos) pasan a productos de
 * Contenido con el precio como lo ve el cliente y sus fotos, sin duplicarse al traerlos otra vez, sin gastar y sin tocar
 * lo que el negocio editó. Lo vendido, lo desactivado y lo de otra cuenta no pasa. El Copiloto y los asistentes externos
 * lo hacen con «Deshacer».
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl, PNG } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { saveAttachment } = await import('../src/attachments.js');
const store = await import('../src/store/quotes.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Session, agent: Session;
let casa = '', vendida = '', inactiva = '';

const unit = (o: Partial<import('../src/store/quotes.js').PriceItemInput>): import('../src/store/quotes.js').PriceItemInput => ({
  code: 'X', name: 'X', description: '', unit: 'unidad', price_mode: 'exact', price_min: 100, price_max: null, iva_mode: 'exempt',
  active: true, sort: 0, family: '', attributes: {}, ...o,
});
/** Un archivo de la cuenta guardado de verdad (como los que sube el negocio al inventario). */
async function picture(accountId: string, bytes: Buffer, name = 'fachada.png'): Promise<string> {
  const id = crypto.randomUUID();
  const rel = await saveAttachment(accountId, id, bytes, { mime: 'image/png', kind: 'image', ext: '.png' });
  await pool.query(`INSERT INTO attachments (id, account_id, name, mime, kind, size_bytes, file_path) VALUES ($1, $2, $3, 'image/png', 'image', $4, $5)`,
    [id, accountId, name, bytes.length, rel]);
  return id;
}
const fromInventory = (who: Session, body: Record<string, unknown> = {}) => who('POST', '/api/creative/products/from-inventory', body);
const products = async () => (await owner('GET', '/api/creative/products')).json() as any[];

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@inventario-contenido.mx', name: 'Dueña', password: 'Pz-161-Qx-361-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@inventario-contenido.mx', name: 'Agente', password: 'Pz-161-Qx-361-Kv', role: 'agent' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@inventario-contenido.mx', 'Pz-161-Qx-361-Kv');
  agent = await h.loginAs('agente@inventario-contenido.mx', 'Pz-161-Qx-361-Kv');
  const a = h.accountId;
  casa = (await store.createPriceItem(a, unit({ code: 'CASA-1', name: 'Casa en Cumbres', description: 'Tres recámaras y jardín', price_min: 350000000 }))).id;
  await store.createPriceItem(a, unit({ code: 'AUTO-2', name: 'SUV 2023', price_mode: 'tbd', price_min: null }));
  vendida = (await store.createPriceItem(a, unit({ code: 'CASA-3', name: 'Casa vendida' }))).id;
  await pool.query(`UPDATE price_items SET status = 'sold' WHERE id = $1`, [vendida]);
  inactiva = (await store.createPriceItem(a, unit({ code: 'CASA-4', name: 'Casa en pausa', active: false }))).id;
  const cut = PNG.subarray(0, PNG.length - 1); // Imagen cortada: no se copia.
  await store.setPriceItemPhotos(a, casa, [await picture(a, PNG), await picture(a, cut, 'cortada.png')]);
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('sin el complemento responde 402; un agente no puede traerlo', async () => {
  fake.reset();
  const r = await fromInventory(owner);
  assert.equal(r.statusCode, 402, r.body);
  assert.equal(fake.requests.length, 0);
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [h.accountId]);
  assert.equal((await fromInventory(agent)).statusCode, 403);
});

t('trae lo disponible con su precio como lo ve el cliente y sus fotos, y lo copia al motor sin gastar', async () => {
  fake.reset();
  const r = await fromInventory(owner);
  assert.equal(r.statusCode, 200, r.body);
  const out = r.json();
  assert.deepEqual([out.created, out.updated, out.photos_added, out.sync_errors], [2, 0, 1, 0]);
  assert.deepEqual(out.skipped.map((x: any) => [x.name, x.reason.split(' (')[0]]), [['Casa en Cumbres', 'Algunas fotos no se copiaron']]);
  const list = await products();
  const p = list.find((x) => x.title === 'Casa en Cumbres');
  assert.deepEqual([p.source, p.source_ref, p.price, p.currency, p.description, p.photos.length, p.synced], ['inventario', casa, '$3,500,000.00', 'MXN', 'Tres recámaras y jardín', 1, true]);
  assert.equal(list.find((x) => x.title === 'SUV 2023').price, '', 'sin precio fijo no se inventa uno');
  assert.ok(!list.some((x) => /vendida|pausa/.test(x.title)), 'lo vendido y lo desactivado no pasa');
  const photo = await owner('GET', p.photos[0].url);
  assert.ok(photo.rawPayload.equals(PNG), 'la foto es la misma del inventario');
  const put = fake.requests.find((x) => x.method === 'PUT' && x.path === `/cuentas/${h.accountId}/productos/${p.id}`)!;
  assert.equal((put.body as any).price, '$3,500,000.00');
  assert.ok(!fake.requests.some((x) => x.path.startsWith('/trabajos') || x.path.startsWith('/estimar')), 'no pide ni cotiza trabajos');
});

t('traerlo otra vez no duplica: actualiza nombre y precio, no repite fotos y respeta lo que el negocio editó', async () => {
  const again = (await fromInventory(owner)).json();
  assert.deepEqual([again.created, again.updated, again.photos_added], [0, 0, 0]);
  const p = (await products()).find((x) => x.source_ref === casa);
  assert.equal((await owner('PUT', `/api/creative/products/${p.id}`, { description: 'Escrita para anuncios', brief: 'Luz de tarde' })).statusCode, 200);
  await store.updatePriceItem(h.accountId, casa, unit({ code: 'CASA-1', name: 'Casa en Cumbres (remodelada)', description: 'Otra', price_min: 330000000 }));
  const photos = (await store.getPriceItem(h.accountId, casa))!.photos;
  await store.setPriceItemPhotos(h.accountId, casa, [...photos, await picture(h.accountId, PNG, 'repetida.png')]);
  const r = (await fromInventory(owner, { item_ids: [casa] })).json();
  assert.deepEqual([r.created, r.updated, r.photos_added], [0, 1, 0], 'la misma foto con otro nombre no se repite');
  const now = (await products()).find((x) => x.id === p.id);
  assert.deepEqual([now.title, now.price, now.description, now.brief, now.photos.length], ['Casa en Cumbres (remodelada)', '$3,300,000.00', 'Escrita para anuncios', 'Luz de tarde', 1]);
  assert.equal((await products()).filter((x) => x.source_ref === casa).length, 1);
});

t('con ids: lo vendido, lo desactivado y lo que no es de su inventario se dice y no pasa', async () => {
  const other = (await h.authed('POST', '/api/accounts', { name: 'Otra inmobiliaria' })).json().id;
  const ajena = (await store.createPriceItem(other, unit({ code: 'AJENA-1', name: 'Casa ajena' }))).id;
  const r = await fromInventory(owner, { item_ids: [vendida, inactiva, ajena] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().skipped.map((x: any) => x.reason).sort(), ['Está desactivado en el inventario', 'No está en el inventario', 'Ya está vendido']);
  assert.equal(r.json().created, 0);
  assert.ok(!(await products()).some((x) => x.title === 'Casa ajena'));
  assert.equal((await fromInventory(owner, { item_ids: ['no-es-id'] })).statusCode, 400);
});

t('Copiloto y asistentes externos: traen el inventario (no gasta) y «Deshacer» quita solo lo que se creó', async () => {
  const k = await owner('POST', '/api/mcp-keys', { name: 'Hermes diseño', areas: ['inventario', 'contenido'], autonomy: 'reversible' });
  assert.equal(k.statusCode, 200, k.body);
  let n = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await h.app.inject({ method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${k.json().key}` } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().result;
  };
  const nueva = (await store.createPriceItem(h.accountId, unit({ code: 'DEPA-5', name: 'Depa en San Pedro', price_min: 250000000 }))).id;
  const res = await rpc('tools/call', { name: 'traer_inventario_a_contenido', arguments: {} });
  assert.equal(res.isError, false, res.content[0].text);
  const data = JSON.parse(res.content[0].text.split('\n\n').pop()).resultado;
  assert.equal(data.nuevos, 1);
  const made = (await products()).find((x) => x.source_ref === nueva);
  assert.ok(data.producto_ids.includes(made.id));

  const count = (await products()).length;
  const { rows: [action] } = await pool.query(`SELECT id FROM copilot_actions WHERE tool = 'traer_inventario_a_contenido' AND status = 'done' ORDER BY created_at DESC LIMIT 1`);
  assert.equal((await owner('POST', `/api/copilot/actions/${action.id}/undo`)).statusCode, 200);
  const left = await products();
  assert.equal(left.length, count - 1);
  assert.ok(!left.some((x) => x.source_ref === nueva) && left.some((x) => x.source_ref === casa), 'lo que ya estaba se queda');
});
