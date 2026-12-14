/**
 * Importar el inventario desde EasyBroker: la llave se prueba y se guarda cifrada; las propiedades llegan como unidades
 * con precio, ubicación, enlace y fotos reales; lo capturado a mano no se pisa; lo que el proveedor deja de publicar
 * se apaga (pero no por una sola lista vacía); y lo que no cambió no se vuelve a pedir.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHarness, dbAvailable, pool } from './harness.js';
const { config } = await import('../src/config.js');
const { toUnit } = await import('../src/providers/easybroker.js');
const { toPriceItem, runInventorySync } = await import('../src/providers/inventory-sync.js');
const { claimSync, finishSync, renewSync, saveConnection } = await import('../src/providers/connections.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const KEY = 'llave-eb-de-prueba-1234';

/** EasyBroker de mentira: lista paginada, detalle y fotos; cuenta las consultas de detalle. */
const eb = { props: new Map<string, any>(), details: 0, fail: 0, flakyPhotoOk: false, server: null as http.Server | null, base: '' };

function property(id: string, o: Record<string, unknown> = {}) {
  return {
    public_id: id, updated_at: '2026-12-01T10:00:00-06:00', title: `Casa ${id}`, description: 'Casa con jardín', property_type: 'Casa',
    bedrooms: 3, bathrooms: 2, location: { name: 'Cumbres, Monterrey, Nuevo León' }, public_url: `https://www.easybroker.com/mx/listings/${id}`,
    operations: [{ type: 'rental', amount: 25000, currency: 'MXN' }, { type: 'sale', amount: 3500000, currency: 'MXN' }],
    property_images: [{ url: `${eb.base}/fotos/${id}-1.png` }, { url: `${eb.base}/fotos/${id}-2.png` }],
    ...o,
  };
}

before(async () => {
  eb.server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/fotos/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
    if (url.pathname.startsWith('/no-existe/')) { res.writeHead(404); return res.end(); }
    if (url.pathname.startsWith('/inestable/')) {
      if (!eb.flakyPhotoOk) { res.writeHead(503); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG);
    }
    if (req.headers['x-authorization'] !== KEY || eb.fail === 401) { res.writeHead(401); return res.end('{}'); }
    if (url.pathname === '/v1/properties') {
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const all = [...eb.props.values()];
      const content = all.slice((page - 1) * limit, page * limit).map((p) => ({ public_id: p.public_id, updated_at: p.updated_at, title: p.title }));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ pagination: { next_page: page * limit < all.length ? `x?page=${page + 1}` : null }, content }));
    }
    eb.details++;
    const p = eb.props.get(decodeURIComponent(url.pathname.replace('/v1/properties/', '')));
    res.writeHead(p ? 200 : 404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(p ?? {}));
  });
  await new Promise<void>((r) => eb.server!.listen(0, '127.0.0.1', r));
  eb.base = `http://127.0.0.1:${(eb.server.address() as AddressInfo).port}`;
  process.env.EASYBROKER_API_URL = `${eb.base}/v1`;
});
after(async () => {
  eb.server?.close();
  if (ok) await pool.end();
});

test('EasyBroker → unidad: prefiere venta, montos en centavos, enlaces solo https y fotos solo http(s), datos para buscar', () => {
  const u = toUnit(property('EB-1', { property_images: [{ url: 'https://img.eb/1.jpg' }, { url: 'http://img.eb/2.jpg' }, { url: 'javascript:x' }] }) as any);
  assert.equal(u.operation, 'sale');
  assert.equal(u.priceCents, 350_000_000);
  assert.equal(u.currency, 'MXN');
  assert.equal(u.location, 'Cumbres, Monterrey, Nuevo León');
  assert.equal(u.listingUrl, 'https://www.easybroker.com/mx/listings/EB-1');
  assert.deepEqual(u.photoUrls, ['https://img.eb/1.jpg', 'http://img.eb/2.jpg']);
  assert.deepEqual(u.attributes, { operacion: 'venta', tipo: 'casa', recamaras: '3', banos: '2' });

  const rent = toUnit(property('EB-2', { operations: [{ type: 'rental', amount: 18000.5, currency: 'mxn' }], public_url: 'http://inseguro.mx/x', location: { city_area: 'Centro', city: 'Puebla' } }) as any);
  assert.equal(rent.operation, 'rental');
  assert.equal(rent.priceCents, 1_800_050);
  assert.equal(rent.listingUrl, '', 'un enlace sin https no se guarda');
  assert.equal(rent.location, 'Centro, Puebla');
  assert.equal(toUnit(property('EB-3', { operations: [] }) as any).priceCents, null);
});

test('unidad → concepto: otra moneda o sin precio queda «por confirmar» (no se convierte); la renta es por mes', () => {
  const base = toUnit(property('EB-1') as any);
  assert.equal(toPriceItem(base, 'MXN').price_mode, 'exact');
  assert.equal(toPriceItem(base, 'MXN').price_min, 350_000_000);
  assert.equal(toPriceItem(base, 'MXN').iva_mode, 'included', 'al precio publicado no se le suma IVA');
  const usd = toPriceItem({ ...base, currency: 'USD' }, 'MXN');
  assert.equal(usd.price_mode, 'tbd');
  assert.equal(usd.price_min, null);
  assert.equal(toPriceItem({ ...base, priceCents: null }, 'MXN').price_mode, 'tbd');
  assert.equal(toPriceItem({ ...base, operation: 'rental' }, 'MXN').unit, 'mes');
  assert.equal(toPriceItem({ ...base, externalId: 'EB 12/3' }, 'MXN').code, 'EB123', 'la clave solo lleva letras, números y guiones');
});

let h: Awaited<ReturnType<typeof createHarness>>;
const items = async () => (await pool.query(`SELECT * FROM price_items WHERE account_id = $1 ORDER BY code`, [h.accountId])).rows;
const conn = async () => (await pool.query(`SELECT * FROM provider_connections WHERE account_id = $1`, [h.accountId])).rows[0];
const photos = async (code: string) => (await pool.query(
  `SELECT ph.source_url, a.kind, a.account_id FROM price_item_photos ph JOIN price_items i ON i.id = ph.item_id JOIN attachments a ON a.id = ph.attachment_id
    WHERE i.account_id = $1 AND i.code = $2 ORDER BY ph.sort`, [h.accountId, code])).rows;
/** La primera importación corre sin esperar a la respuesta: se espera a que termine. */
async function settled() {
  for (let i = 0; i < 200; i++) {
    const c = await conn();
    if (c && !c.sync_started_at && c.last_sync_at) return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('la importación no terminó');
}
const sync = async () => runInventorySync((await conn()).id);

t('conectar: una llave mala no se guarda; la buena se guarda cifrada, no vuelve al panel e importa todo', async () => {
  h = await createHarness();
  await h.createBot({});
  config.allowPrivateWebhooks = true; // las fotos de mentira están en 127.0.0.1
  eb.props.set('EB-A1', property('EB-A1'));
  eb.props.set('EB-A2', property('EB-A2', { operations: [{ type: 'sale', amount: 250000, currency: 'USD' }] }));
  eb.props.set('MANUAL-1', property('MANUAL-1'));
  // Un concepto capturado a mano con la misma clave que una propiedad: nunca se pisa.
  const manualRes = await h.authed('POST', `/api/price-items?account_id=${h.accountId}`, { code: 'MANUAL-1', name: 'Mi concepto', unit: 'servicio', price_mode: 'exact', price_min: 100, iva_mode: 'plus' });
  assert.equal(manualRes.statusCode, 200, manualRes.body);

  const bad = await h.authed('PUT', `/api/provider-connections/easybroker?account_id=${h.accountId}`, { secret: 'llave-equivocada' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /no aceptó la llave/);
  assert.equal(await conn(), undefined);

  const res = await h.authed('PUT', `/api/provider-connections/easybroker?account_id=${h.accountId}`, { secret: KEY });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().secret_hint, '…1234');
  assert.equal(res.json().secret, undefined);
  assert.doesNotMatch(res.body, new RegExp(KEY));
  const stored = await settled();
  assert.notEqual(stored.secret, KEY, 'la llave se guarda cifrada');
  assert.equal(stored.status, 'ok', stored.last_error);
  assert.equal(stored.last_result.created, 2);
  assert.deepEqual(stored.last_result.skipped, ['MANUAL-1']);
  assert.equal(stored.last_result.photos, 4);

  const [a1, a2, manual] = await items();
  assert.equal(a1.code, 'EB-A1');
  assert.equal(a1.source, 'easybroker');
  assert.equal(a1.price_mode, 'exact');
  assert.equal(Number(a1.price_min), 350_000_000);
  assert.equal(a1.location, 'Cumbres, Monterrey, Nuevo León');
  assert.equal(a1.listing_url, 'https://www.easybroker.com/mx/listings/EB-A1');
  assert.equal(a1.attributes.recamaras, '3');
  assert.equal(a2.price_mode, 'tbd', 'precio en dólares: por confirmar');
  assert.equal(manual.name, 'Mi concepto');
  assert.equal(manual.source, '');
  const ph = await photos('EB-A1');
  assert.equal(ph.length, 2);
  assert.ok(ph.every((p) => p.kind === 'image' && p.account_id === h.accountId));

  const list = (await h.authed('GET', `/api/provider-connections?account_id=${h.accountId}`)).json();
  assert.equal(list[0].id, 'easybroker');
  assert.equal(list[0].connection.status, 'ok');
  assert.doesNotMatch(JSON.stringify(list), new RegExp(KEY));
});

t('sincronizar: lo que no cambió no se vuelve a pedir; lo que ya no se publica se apaga; lo apartado en Riverrun se respeta', async () => {
  const [a1] = await items();
  assert.equal((await h.authed('PUT', `/api/price-items/${a1.id}`, { status: 'reserved' })).statusCode, 200);
  eb.details = 0;
  eb.props.delete('EB-A2');
  eb.props.set('EB-A1', property('EB-A1', { title: 'Casa EB-A1 remodelada', updated_at: '2026-12-10T10:00:00-06:00' }));
  const r = await sync();
  assert.equal(eb.details, 1, 'solo se pidió el detalle de la que cambió');
  assert.equal(r!.updated, 1);
  assert.equal(r!.deactivated, 1);
  assert.equal(r!.photos, 0, 'las fotos ya estaban: no se bajan otra vez');
  const [b1, b2, manual] = await items();
  assert.equal(b1.name, 'Casa EB-A1 remodelada');
  assert.equal(b1.status, 'reserved', 'la disponibilidad que cambió el negocio se respeta');
  assert.equal(b2.active, false, 'EB-A2 ya no se publica: se apaga, no se borra');
  assert.equal(manual.active, true, 'lo capturado a mano no se toca');

  eb.details = 0;
  const again = await sync();
  assert.equal(eb.details, 0);
  assert.equal(again!.unchanged, 1);

  // Vuelve a publicarse sin cambios: se vuelve a ofrecer sin pedir su detalle.
  eb.props.set('EB-A2', property('EB-A2', { operations: [{ type: 'sale', amount: 250000, currency: 'USD' }] }));
  await sync();
  assert.equal(eb.details, 0);
  assert.equal((await items())[1].active, true);
});

t('una lista vacía de golpe no apaga todo; si se repite, sí', async () => {
  const saved = new Map(eb.props);
  eb.props.clear();
  const first = await sync();
  assert.equal(first!.deactivated, 0);
  assert.equal((await items()).filter((i) => i.source === 'easybroker' && i.active).length, 2);
  const second = await sync();
  assert.equal(second!.deactivated, 2);
  for (const [k, v] of saved) eb.props.set(k, v);
  await sync();
  assert.equal((await items()).filter((i) => i.source === 'easybroker' && i.active).length, 2);
});

t('una unidad importada que el negocio apagó a mano se queda apagada, cambie o no en EasyBroker', async () => {
  const a1 = (await items()).find((i) => i.code === 'EB-A1');
  assert.equal((await h.authed('PUT', `/api/price-items/${a1.id}`, { active: false })).statusCode, 200);
  await sync();
  assert.equal((await items()).find((i) => i.code === 'EB-A1').active, false, 'sin cambios en EasyBroker');
  eb.props.set('EB-A1', property('EB-A1', { title: 'Casa EB-A1 otra vez', updated_at: '2026-12-11T10:00:00-06:00' }));
  await sync();
  const after = (await items()).find((i) => i.code === 'EB-A1');
  assert.equal(after.name, 'Casa EB-A1 otra vez', 'los datos sí se actualizan');
  assert.equal(after.active, false, 'con cambios en EasyBroker');
  assert.equal((await h.authed('PUT', `/api/price-items/${a1.id}`, { active: true })).statusCode, 200);
});

t('fotos: una que no existe se cuenta y no se reintenta; una que falla por algo pasajero se reintenta en la siguiente vuelta', async () => {
  eb.flakyPhotoOk = false;
  eb.props.set('EB-F1', property('EB-F1', { property_images: [{ url: `${eb.base}/no-existe/1.png` }, { url: `${eb.base}/inestable/2.png` }, { url: `${eb.base}/fotos/EB-F1-3.png` }] }));
  const first = await sync();
  assert.equal(first!.created, 1);
  assert.equal(first!.photos, 1);
  assert.equal(first!.photos_failed, 2);
  assert.equal(first!.pending, true, 'queda pendiente la foto pasajera');
  assert.equal((await items()).find((i) => i.code === 'EB-F1').source_version, '', 'la versión no se guarda hasta tener las fotos');

  eb.flakyPhotoOk = true;
  eb.details = 0;
  const second = await sync();
  assert.equal(eb.details, 1, 'se vuelve a pedir la unidad con fotos pendientes');
  assert.equal(second!.photos, 1, 'solo se baja la que faltaba');
  assert.equal(second!.photos_failed, 1, 'la que no existe se intenta una vez por cambio');
  assert.equal(second!.pending, undefined);
  assert.deepEqual((await photos('EB-F1')).map((p) => p.source_url.split('/').slice(-2).join('/')), ['fotos/EB-F1-3.png', 'inestable/2.png']);
  assert.notEqual((await items()).find((i) => i.code === 'EB-F1').source_version, '');
});

t('fallas: llave revocada queda como error visible; una sola sincronización a la vez; importar a mano tiene pausa', async () => {
  eb.fail = 401;
  await sync();
  const c = await conn();
  assert.equal(c.status, 'error');
  assert.match(c.last_error, /no aceptó la llave/);
  eb.fail = 0;

  const claimed = await claimSync(c.id);
  assert.ok(claimed?.sync_token);
  assert.equal(await claimSync(c.id), null, 'otra instancia no la toma mientras corre');
  assert.equal(await renewSync(c.id, claimed.sync_token), true);
  assert.equal(await runInventorySync(c.id), null);
  const busy = await h.authed('POST', `/api/provider-connections/easybroker/sync?account_id=${h.accountId}`);
  assert.equal(busy.statusCode, 409);
  // Cambiar la llave a media corrida: la corrida vieja pierde su reserva y ya no escribe su resultado.
  await saveConnection(h.accountId, 'inventory', 'easybroker', KEY, true);
  assert.equal(await renewSync(c.id, claimed.sync_token), false);
  assert.equal(await finishSync(c.id, claimed.sync_token, { ok: true, result: {} }), false);
  assert.equal((await conn()).status, 'pending');
  await pool.query(`UPDATE provider_connections SET sync_started_at = NULL, last_sync_at = now() WHERE id = $1`, [c.id]);
  const soon = await h.authed('POST', `/api/provider-connections/easybroker/sync?account_id=${h.accountId}`);
  assert.equal(soon.statusCode, 429);
});

t('permisos y desconectar: un asesor no ve ni cambia la conexión; al desconectar se borra la llave y las unidades se quedan', async () => {
  await h.addUser({ account_id: h.accountId, name: 'Asesor', email: 'asesor@proveedores.test', password: 'Pz-101-Qx-301-Kv', role: 'agent' });
  const agent = await h.loginAs('asesor@proveedores.test', 'Pz-101-Qx-301-Kv');
  assert.equal((await agent('GET', '/api/provider-connections')).statusCode, 403);
  assert.equal((await agent('PUT', '/api/provider-connections/easybroker', { secret: KEY })).statusCode, 403);
  assert.equal((await h.authed('PUT', `/api/provider-connections/otro?account_id=${h.accountId}`, { secret: KEY })).statusCode, 404);

  const before = (await items()).length;
  assert.equal((await h.authed('DELETE', `/api/provider-connections/easybroker?account_id=${h.accountId}`)).statusCode, 200);
  assert.equal(await conn(), undefined);
  assert.equal((await items()).length, before);
  await h.app.close();
});
