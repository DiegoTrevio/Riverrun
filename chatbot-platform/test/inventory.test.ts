/**
 * Inventario de unidades (casas, autos) sobre la lista de precios: estado, ubicación, enlace y fotos reales. Lo apartado
 * o vendido deja de ofrecerse en el chat, y un CSV sin esas columnas no borra lo que ya tenían las unidades.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';
const store = await import('../src/store/quotes.js');
const { parsePriceCsv, priceItemsCsv } = await import('../src/quotes/price-csv.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let agent: Awaited<ReturnType<Awaited<ReturnType<typeof createHarness>>['loginAs']>>;

const unit = (o: Partial<store.PriceItemInput> = {}): store.PriceItemInput => ({
  code: 'CASA-1', name: 'Casa en Cumbres', description: '', unit: 'unidad', price_mode: 'exact', price_min: 350000000, price_max: null,
  iva_mode: 'exempt', active: true, sort: 0, family: '', attributes: {}, ...o,
});
const otherAccount = async (): Promise<string> => (await pool.query(`INSERT INTO accounts (name) VALUES ('Otra inmobiliaria') RETURNING id`)).rows[0].id;
const file = async (accountId: string, kind = 'image', name = 'fachada.jpg'): Promise<string> => (await pool.query(
  `INSERT INTO attachments (account_id, name, mime, kind, size_bytes, file_path) VALUES ($1, $2, $3, $4, 10, 'x') RETURNING id`,
  [accountId, name, kind === 'image' ? 'image/jpeg' : 'application/pdf', kind],
)).rows[0].id;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot({});
  await h.addUser({ account_id: h.accountId, name: 'Asesor', email: 'asesor@inventario.test', password: 'Pz-101-Qx-301-Kv', role: 'agent' });
  agent = await h.loginAs('asesor@inventario.test', 'Pz-101-Qx-301-Kv');
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

test('CSV: lee estado, ubicación y enlace; vacío no cambia nada; explica lo que no sirve', () => {
  const csv = 'clave,nombre,precio,estado,ubicacion,enlace\n'
    + 'CASA-1,Casa Cumbres,3500000,apartada,Cumbres MTY,https://ejemplo.mx/casa-1\n'
    + 'AUTO-7,Sedán 2022,289000,,,\n';
  const { items, errors } = parsePriceCsv(csv, { iva_mode: 'plus' });
  assert.deepEqual(errors, []);
  assert.equal(items[0].status, 'reserved');
  assert.equal(items[0].location, 'Cumbres MTY');
  assert.equal(items[0].listing_url, 'https://ejemplo.mx/casa-1');
  assert.equal(items[1].status, undefined, 'vacío = conservar el estado que ya tenía');
  assert.equal(items[1].location, undefined);

  const bad = parsePriceCsv('clave,nombre,precio,estado,enlace\nA,A,1,regalada,\nB,B,1,,javascript:alert(1)\n', { iva_mode: 'plus' });
  assert.match(bad.errors[0].message, /disponible, apartada o vendida/);
  assert.match(bad.errors[1].message, /https:\/\//);
});

test('CSV: al bajar, las columnas de inventario solo salen si la lista se usa como inventario', () => {
  const base = { id: '1', account_id: 'a', ...unit(), status: 'available' as const, location: '', listing_url: '', status_changed_at: null, photos: [] };
  assert.doesNotMatch(priceItemsCsv([base]), /estado/);
  const out = priceItemsCsv([{ ...base, status: 'sold', location: 'Cumbres' }]);
  assert.match(out, /orden,estado,ubicacion,enlace/);
  assert.match(out, /,vendida,Cumbres,/);
  const again = parsePriceCsv(out.replace(/^﻿/, ''), { iva_mode: 'plus' });
  assert.equal(again.items[0].status, 'sold', 'lo que se baja se puede volver a subir');
});

t('estado: lo apartado o vendido deja de ofrecerse; el cambio queda fechado', async () => {
  const casa = await store.createPriceItem(h.accountId, unit({ location: 'Cumbres', listing_url: 'https://ejemplo.mx/c1' }));
  assert.equal(casa.status, 'available');
  assert.equal(casa.status_changed_at, null);
  await store.createPriceItem(h.accountId, unit({ code: 'AUTO-1', name: 'Sedán 2022', status: 'sold' }));
  const offered = await store.listPriceItems(h.accountId, { activeOnly: true });
  assert.deepEqual(offered.map((i) => i.code), ['CASA-1'], 'la vendida no se ofrece');
  assert.equal((await store.listPriceItems(h.accountId)).length, 2, 'en el panel se ven todas');

  const reserved = await store.updatePriceItem(h.accountId, casa.id, unit({ status: 'reserved' }));
  assert.equal(reserved?.status, 'reserved');
  assert.ok(reserved?.status_changed_at, 'se anota cuándo cambió');
  assert.equal(reserved?.location, 'Cumbres', 'lo que no se manda se conserva');
  assert.equal((await store.listPriceItems(h.accountId, { activeOnly: true })).length, 0);
  for (const bad of ['http://sin-candado.mx', 'https://', 'https://localhost', 'https://yo:clave@ejemplo.mx', 'https://ejemplo.mx/"><script>']) {
    await assert.rejects(store.updatePriceItem(h.accountId, casa.id, unit({ listing_url: bad })), /https:\/\//, bad);
  }
  const fresh = await store.createPriceItem(h.accountId, unit({ code: 'AUTO-2', name: 'Hatchback', status: 'reserved' }));
  assert.ok(fresh.status_changed_at, 'nace apartada: también se fecha');
  await store.deletePriceItem(h.accountId, fresh.id);
});

t('CSV de precios sin columnas de inventario no borra estado, ubicación ni enlace', async () => {
  const before = (await store.listPriceItems(h.accountId)).find((i) => i.code === 'CASA-1')!;
  const done = await store.importPriceItems(h.accountId, [unit({ price_min: 340000000 })]);
  assert.deepEqual(done, { created: 0, updated: 1 });
  const after = (await store.getPriceItem(h.accountId, before.id))!;
  assert.equal(after.price_min, 340000000);
  assert.equal(after.status, 'reserved');
  assert.equal(after.location, 'Cumbres');
  assert.equal(after.listing_url, 'https://ejemplo.mx/c1');
  assert.equal(after.status_changed_at, before.status_changed_at, 'sin cambio de estado no se mueve la fecha');
});

t('fotos: en orden, solo imágenes de la misma cuenta, hasta 20; al borrar el archivo se quita', async () => {
  const casa = (await store.listPriceItems(h.accountId)).find((i) => i.code === 'CASA-1')!;
  const [a, b] = [await file(h.accountId), await file(h.accountId, 'image', 'cocina.jpg')];
  const saved = await store.setPriceItemPhotos(h.accountId, casa.id, [b, a, b.toUpperCase()]);
  assert.deepEqual(saved?.photos, [b, a]);
  assert.deepEqual((await store.listPriceItems(h.accountId)).find((i) => i.id === casa.id)?.photos, [b, a]);

  const pdf = await file(h.accountId, 'document', 'escrituras.pdf');
  await assert.rejects(store.setPriceItemPhotos(h.accountId, casa.id, [pdf]), /Solo se pueden agregar imágenes/);
  const other = await otherAccount();
  await assert.rejects(store.setPriceItemPhotos(h.accountId, casa.id, [await file(other)]), /no existe/);
  assert.equal(await store.setPriceItemPhotos(other, casa.id, [a]), null, 'otra cuenta no puede tocarla');
  await assert.rejects(store.setPriceItemPhotos(h.accountId, casa.id, Array.from({ length: 21 }, () => crypto.randomUUID())), /hasta 20/);
  assert.deepEqual((await store.getPriceItem(h.accountId, casa.id))?.photos, [b, a], 'un intento fallido no cambia nada');

  await pool.query('DELETE FROM attachments WHERE id = $1', [b]);
  assert.deepEqual((await store.getPriceItem(h.accountId, casa.id))?.photos, [a]);
});

t('rutas: el administrador cambia estado y fotos; el asesor solo consulta', async () => {
  const acct = `?account_id=${h.accountId}`;
  const made = await h.authed('POST', `/api/price-items${acct}`, { code: 'AUTO-9', name: 'SUV 2023', price_mode: 'exact', price_min: 45000000, location: 'Sucursal Valle' });
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(made.json().status, 'available');
  const id = made.json().id;

  const sold = await h.authed('PUT', `/api/price-items/${id}`, { status: 'sold' });
  assert.equal(sold.statusCode, 200, sold.body);
  assert.equal(sold.json().status, 'sold');
  assert.equal(sold.json().location, 'Sucursal Valle');
  assert.equal((await h.authed('PUT', `/api/price-items/${id}`, { status: 'regalada' })).statusCode, 400);

  const photo = await file(h.accountId);
  const put = await h.authed('PUT', `/api/price-items/${id}/photos`, { photos: [photo] });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(put.json().photos, [photo]);
  assert.equal((await h.authed('PUT', `/api/price-items/${id}/photos`, { photos: ['no-es-id'] })).statusCode, 400);
  assert.equal((await agent('PUT', `/api/price-items/${id}/photos`, { photos: [] })).statusCode, 403);
  assert.equal((await agent('GET', '/api/price-items?active=1')).json().some((i: { id: string }) => i.id === id), false, 'vendida: no se ofrece');
});
