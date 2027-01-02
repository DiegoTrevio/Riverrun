/** Contenido (motor creativo): acceso por cuenta, complemento, validación, productos, recorte, piezas y errores del motor. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl, multipart, PNG } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let a: { id: string }, b: { id: string };
let adminA: Session, adminB: Session, agentA: Session;

const upload = (who: Session, url: string, buffer: Buffer) => {
  const m = multipart(buffer);
  return h.app.inject({ method: 'POST', url, payload: m.payload, headers: { cookie: who.cookie, 'content-type': m['content-type'] } });
};
const enable = (accountId: string, enabled = true, monthly_usd: number | null = null) => pool.query(`UPDATE accounts SET creative_enabled = $2, creative_monthly_usd = $3 WHERE id = $1`, [accountId, enabled, monthly_usd]);

before(async () => {
  if (!ok) return;
  h = await createHarness();
  a = await h.addAccount({ name: 'Tenis Monterrey', admin: { email: 'admin@tenis.test', password: 'Pz-106-Qx-306-Kv' } });
  b = await h.addAccount({ name: 'Relojes Saltillo', admin: { email: 'admin@relojes.test', password: 'Pz-107-Qx-307-Kv' } });
  await h.addUser({ account_id: a.id, email: 'agente@tenis.test', password: 'Pz-108-Qx-308-Kv', role: 'agent' });
  adminA = await h.loginAs('admin@tenis.test', 'Pz-106-Qx-306-Kv');
  adminB = await h.loginAs('admin@relojes.test', 'Pz-107-Qx-307-Kv');
  agentA = await h.loginAs('agente@tenis.test', 'Pz-108-Qx-308-Kv');
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('sin el complemento: crear productos responde 402 y explica que es un complemento', async () => {
  fake.reset();
  const r = await adminA('POST', '/api/creative/products', { title: 'Tenis Modelo 2' });
  assert.equal(r.statusCode, 402, r.body);
  assert.equal(r.json().code, 'creative_disabled');
  assert.match(r.json().error, /complemento de pago/);
  assert.equal(fake.requests.length, 0, 'no se habló con el motor');
  const s = (await adminA('GET', '/api/creative/addon')).json();
  assert.deepEqual([s.configured, s.enabled, s.monthly_usd], [true, false, null]);
});

t('solo el superadmin enciende el complemento y fija su tope', async () => {
  const denied = await adminA('PUT', '/api/creative/addon', { account_id: a.id, enabled: true });
  assert.equal(denied.statusCode, 403);
  const r = await h.authed('PUT', '/api/creative/addon', { account_id: a.id, enabled: true, monthly_usd: 25 });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().enabled, r.json().monthly_usd], [true, 25]);
  await enable(b.id);
});

let productA = '';
t('productos: Zod valida, se crea, se copia al motor con el token y sin inventar precio', async () => {
  fake.reset();
  const bad = await adminA('POST', '/api/creative/products', { title: '', currency: 'pesos', specs: 'no' });
  assert.equal(bad.statusCode, 400);
  assert.ok(bad.json().issues.some((i: string) => i.startsWith('title')));
  assert.ok(bad.json().issues.some((i: string) => i.startsWith('currency')));
  const r = await adminA('POST', '/api/creative/products', { title: 'Tenis Modelo 2', description: 'Piel genuina', price: '$899 MXN', currency: 'MXN' });
  assert.equal(r.statusCode, 200, r.body);
  productA = r.json().id;
  assert.equal(r.json().synced, true);
  const put = fake.requests.find((x) => x.method === 'PUT' && x.path === `/cuentas/${a.id}/productos/${productA}`)!;
  assert.equal(put.auth, `Bearer ${fake.token}`);
  assert.deepEqual((put.body as any).price, '$899 MXN');
  assert.equal((put.body as any).price_before, '');
});

t('un agente ve los productos pero no los edita ni gasta', async () => {
  assert.equal((await agentA('GET', '/api/creative/products')).statusCode, 200);
  assert.equal((await agentA('POST', '/api/creative/products', { title: 'X' })).statusCode, 403);
  assert.equal((await agentA('POST', '/api/creative/estimate', { kind: 'recorte', product_id: productA })).statusCode, 403);
  assert.equal((await agentA('POST', '/api/creative/jobs', { kind: 'recorte', product_id: productA, confirm_usd: 0, idempotency_key: 'agente-0001' })).statusCode, 403);
});

t('fotos: se guarda en Riverrun, se copia al motor y se rechaza lo que no es foto', async () => {
  fake.reset();
  const html = await upload(adminA, `/api/creative/products/${productA}/photos`, Buffer.from('<html><script>alert(1)</script></html>'));
  assert.equal(html.statusCode, 400, html.body);
  const r = await upload(adminA, `/api/creative/products/${productA}/photos`, PNG);
  assert.equal(r.statusCode, 200, r.body);
  const ph = r.json().photos[0];
  assert.equal(ph.synced, true);
  assert.ok(fake.requests.some((x) => x.method === 'POST' && x.path.endsWith('/fotos')));
  const file = await adminA('GET', ph.url);
  assert.equal(file.statusCode, 200);
  assert.ok(file.rawPayload.equals(PNG));
  assert.equal(file.headers['x-content-type-options'], 'nosniff');
  const dup = await upload(adminA, `/api/creative/products/${productA}/photos`, PNG);
  assert.equal(dup.statusCode, 409);
});

t('aislamiento: otra cuenta no ve ni toca productos, trabajos ni piezas ajenos', async () => {
  fake.reset();
  assert.equal((await adminB('GET', `/api/creative/products/${productA}`)).statusCode, 404);
  assert.equal((await adminB('PUT', `/api/creative/products/${productA}`, { title: 'Robado' })).statusCode, 404);
  assert.equal((await adminB('DELETE', `/api/creative/products/${productA}`)).statusCode, 404);
  assert.equal((await adminB('GET', `/api/creative/products/${productA}/cutout`)).statusCode, 404);
  assert.equal((await upload(adminB, `/api/creative/products/${productA}/photos`, PNG)).statusCode, 404);
  const est = await adminB('POST', '/api/creative/estimate', { kind: 'recorte', product_id: productA });
  assert.equal(est.statusCode, 404);
  // Un admin no puede elegir otra cuenta con account_id.
  const other = await adminB('GET', `/api/creative/products?account_id=${a.id}`);
  assert.deepEqual(other.json(), []);
  assert.equal(fake.requests.length, 0, 'el motor nunca recibió nada de la otra cuenta');
  // Trabajo y pieza de A
  fake.estimate = { ...fake.estimate, usd: 0, worst_usd: 0, free: true };
  const job = await adminA('POST', '/api/creative/jobs', { kind: 'recorte', product_id: productA, confirm_usd: 0, idempotency_key: 'aislar-0001' });
  assert.equal(job.statusCode, 202, job.body);
  fake.finish([...fake.jobs.keys()][0], { spent: 0, outputs: [{ path: 'output/cutouts/hero.png', kind: 'image', data: PNG }] });
  await h.fastForward();
  // Al terminar el recorte, el producto queda por revisar sin que nadie lo pregunte: si no, el panel nunca ofrece aprobarlo.
  assert.equal((await adminA('GET', `/api/creative/products/${productA}`)).json().cutout_status, 'review');
  const assets = (await adminA('GET', `/api/creative/assets?job_id=${job.json().id}`)).json();
  assert.equal(assets.length, 1);
  assert.equal((await adminB('GET', `/api/creative/jobs/${job.json().id}`)).statusCode, 404);
  assert.equal((await adminB('POST', `/api/creative/jobs/${job.json().id}/cancel`)).statusCode, 404);
  assert.equal((await adminB('GET', `/api/creative/assets/${assets[0].id}/file`)).statusCode, 404);
  assert.deepEqual((await adminB('GET', `/api/creative/assets?job_id=${job.json().id}`)).json(), []);
  const mine = await agentA('GET', `/api/creative/assets/${assets[0].id}/file`);
  assert.equal(mine.statusCode, 200);
  assert.ok(mine.rawPayload.equals(PNG));
});

t('recorte: se consulta, se aprueba y se cambia de foto (vuelve a revisión)', async () => {
  fake.reset();
  const g = await adminA('GET', `/api/creative/products/${productA}/cutout`);
  assert.equal(g.statusCode, 200, g.body);
  assert.equal(g.json().status, 'review');
  const ap = await adminA('POST', `/api/creative/products/${productA}/cutout`, { approve: true });
  assert.equal(ap.json().status, 'approved');
  assert.equal((await pool.query(`SELECT cutout_approved FROM creative_products WHERE id = $1`, [productA])).rows[0].cutout_approved, true);
  const photo = (await adminA('GET', `/api/creative/products/${productA}`)).json().photos[0];
  const ch = await adminA('POST', `/api/creative/products/${productA}/cutout`, { approve: true, photo_id: photo.id });
  assert.equal(ch.json().status, 'review');
  const sent = fake.requests.filter((x) => x.path.endsWith('/recorte/aprobar')).at(-1)!;
  assert.match((sent.body as any).foto, /^refs\/\d\d-foto\.jpg$/);
  assert.equal((await adminA('POST', `/api/creative/products/${productA}/cutout`, { approve: 'sí' })).statusCode, 400);
});

t('errores del motor: recorte sin aprobar, presupuesto excedido y sin saldo en Higgsfield', async () => {
  fake.reset();
  fake.estimate = { ...fake.estimate, blocked: { code: 'blocked_cutout', message: 'Aprueba el recorte del producto antes de generar.' } };
  const blocked = await adminA('POST', '/api/creative/jobs', { kind: 'imagenes', product_id: productA, confirm_usd: 1, idempotency_key: 'bloqueado-01' });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().code, 'blocked_cutout');
  assert.match(blocked.json().error, /Aprueba el recorte/);
  fake.reset();
  fake.failNext('POST /trabajos', { status: 402, code: 'budget_exceeded', message: 'El trabajo costaría más que el presupuesto' });
  const over = await adminA('POST', '/api/creative/jobs', { kind: 'imagenes', product_id: productA, confirm_usd: 0.32, idempotency_key: 'excedido-01' });
  assert.equal(over.statusCode, 402, over.body);
  assert.equal(over.json().code, 'budget_exceeded');
  const row = (await pool.query(`SELECT j.status, j.charged_usd, s.state FROM creative_jobs j JOIN ai_spend s ON s.id = j.ai_spend_id WHERE j.idempotency_key = 'excedido-01'`)).rows[0];
  assert.deepEqual([row.status, Number(row.charged_usd), row.state], ['error', 0, 'rejected'], 'no se cobró nada y la reserva se liberó');
  fake.failNext('POST /estimar', { status: 502, code: 'higgsfield_balance', message: 'Sin saldo en Higgsfield (cuenta de la plataforma)' });
  const bal = await adminA('POST', '/api/creative/estimate', { kind: 'imagenes', product_id: productA });
  assert.equal(bal.statusCode, 503);
  assert.equal(bal.json().code, 'higgsfield_balance');
  assert.doesNotMatch(bal.json().error, /Higgsfield/, 'no revela el proveedor ni el saldo de la plataforma');
  fake.failNext('POST /estimar', { status: 401, code: 'auth', message: 'token' });
  const auth = await adminA('POST', '/api/creative/estimate', { kind: 'imagenes', product_id: productA });
  assert.equal(auth.statusCode, 503);
  assert.doesNotMatch(auth.body, new RegExp(fake.token));
});

t('validación de opciones por tipo de trabajo', async () => {
  const r1 = await adminA('POST', '/api/advertising/estimate', { kind: 'anuncios', product_id: productA, options: { plataformas: ['myspace'], objetivo: 'whatsapp' } });
  assert.equal(r1.statusCode, 400);
  const r2 = await adminA('POST', '/api/creative/estimate', { kind: 'comercial', product_id: productA, options: { calidad: 'hd' } });
  assert.equal(r2.statusCode, 400);
  const r3 = await adminA('POST', '/api/creative/brand/import', { url: 'http://localhost:3000/admin', confirm_usd: 1, idempotency_key: 'marca-local-1' });
  assert.equal(r3.statusCode, 400, 'no se importa una dirección interna');
  const r4 = await adminA('POST', '/api/advertising/estimate', { kind: 'anuncios', product_id: productA, options: { plataformas: ['meta'], objetivo: 'whatsapp', ruta: '../../etc' } });
  assert.equal(r4.statusCode, 400, 'opciones desconocidas no pasan');
});

t('pedido del negocio (brief): se guarda, va al motor con el producto y un trabajo puede traer el suyo', async () => {
  fake.reset();
  const brief = 'En una terraza al atardecer, para Día de las Madres, ambiente cálido con flores';
  const r = await adminA('PUT', `/api/creative/products/${productA}`, { brief });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().brief, brief);
  const put = fake.requests.filter((x) => x.method === 'PUT' && x.path === `/cuentas/${a.id}/productos/${productA}`).at(-1)!;
  assert.equal((put.body as any).brief, brief);
  const long = await adminA('PUT', `/api/creative/products/${productA}`, { brief: 'x'.repeat(1501) });
  assert.equal(long.statusCode, 400);
  assert.equal((await adminA('GET', `/api/creative/products/${productA}`)).json().brief, brief, 'lo inválido no se guarda');
  const title = await adminA('PUT', `/api/creative/products/${productA}`, { title: 'Tenis Modelo 2 (nuevo)' });
  assert.equal(title.json().brief, brief, 'cambiar solo el nombre no borra el pedido');
  assert.equal(title.json().description, 'Piel genuina', 'ni la descripción');
  assert.equal(title.json().price, '$899 MXN', 'ni el precio');
  await adminA('PUT', `/api/creative/products/${productA}`, { title: 'Tenis Modelo 2' });

  fake.reset();
  const est = await adminA('POST', '/api/creative/estimate', { kind: 'imagenes', product_id: productA, options: { brief: 'Fondo de playa con arena blanca' } });
  assert.equal(est.statusCode, 200, est.body);
  const sent = fake.requests.find((x) => x.method === 'POST' && x.path === '/estimar')!;
  assert.deepEqual((sent.body as any).options, { brief: 'Fondo de playa con arena blanca' });
  const real = await adminA('POST', '/api/creative/estimate', { kind: 'comercial', product_id: productA, options: { calidad: 'realista' } });
  assert.equal(real.statusCode, 200, 'la calidad realista (producto real + Seedance 2.5) se puede pedir');
  const tooLong = await adminA('POST', '/api/creative/estimate', { kind: 'imagenes', product_id: productA, options: { brief: 'y'.repeat(1501) } });
  assert.equal(tooLong.statusCode, 400);
});

t('Publicidad es un apartado aparte: Contenido no pide anuncios y Publicidad no pide lo demás', async () => {
  fake.reset();
  const ad = await adminA('POST', '/api/creative/estimate', { kind: 'anuncios', product_id: productA, options: { plataformas: ['meta'], objetivo: 'whatsapp' } });
  assert.equal(ad.statusCode, 400, ad.body);
  assert.equal(ad.json().code, 'use_advertising');
  assert.match(ad.json().error, /Publicidad/);
  const video = await adminA('POST', '/api/creative/jobs', { kind: 'video_anuncio', product_id: productA, confirm_usd: 0, idempotency_key: 'video-en-contenido' });
  assert.equal(video.json().code, 'use_advertising');
  const photos = await adminA('POST', '/api/advertising/estimate', { kind: 'imagenes', product_id: productA });
  assert.equal(photos.json().code, 'use_creative');
  assert.equal(fake.requests.filter((x) => x.path === '/estimar').length, 0, 'nada llegó al motor');
  const ok = await adminA('POST', '/api/advertising/estimate', { kind: 'anuncios', product_id: productA, options: { plataformas: ['meta'], objetivo: 'whatsapp' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await agentA('POST', '/api/advertising/estimate', { kind: 'anuncios', product_id: productA, options: { plataformas: ['meta'], objetivo: 'whatsapp' } })).statusCode, 403);
  assert.equal((await agentA('GET', '/api/advertising/jobs')).statusCode, 200, 'cualquiera de la cuenta ve los trabajos');
});

t('marca: editar confirma el campo y al motor solo van los confirmados; importación entra por revisar', async () => {
  fake.reset();
  const r = await adminA('PUT', '/api/creative/brand', { profile: { name: 'Tenis Monterrey', colors: { primary: '#112233' } } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().confirmed.name, true);
  // Un campo traído por la importación, sin confirmar, no viaja al motor.
  await pool.query(`UPDATE creative_brand SET profile = jsonb_set(profile, '{description}', '"Inventado por la importación"'), confirmed = confirmed || '{"description": false}' WHERE account_id = $1`, [a.id]);
  await adminA('PUT', '/api/creative/brand', { profile: {} });
  const sent = fake.requests.filter((x) => x.method === 'PUT' && x.path.endsWith('/marca')).at(-1)!;
  assert.deepEqual(sent.body, { name: 'Tenis Monterrey', colors: { primary: '#112233' }, logo: '' }, 'sin logo confirmado se manda vacío para que el motor no conserve uno viejo');
  const c = await adminA('PUT', '/api/creative/brand', { confirm: ['description'] });
  assert.equal(c.json().confirmed.description, true);
  assert.equal((fake.requests.filter((x) => x.path.endsWith('/marca')).at(-1)!.body as any).description, 'Inventado por la importación');
  const bad = await adminA('PUT', '/api/creative/brand', { profile: { colors: { primary: 'rojo' } } });
  assert.equal(bad.statusCode, 400);
});

t('borrar un producto con un trabajo en curso no se puede; sin trabajos, borra en el motor y sus piezas', async () => {
  fake.reset();
  fake.estimate = { ...fake.estimate, usd: 0, worst_usd: 0, free: true };
  const job = await adminA('POST', '/api/creative/jobs', { kind: 'recorte', product_id: productA, confirm_usd: 0, idempotency_key: 'borrar-0001' });
  assert.equal(job.statusCode, 202, job.body);
  assert.equal((await adminA('DELETE', `/api/creative/products/${productA}`)).statusCode, 409);
  const busy = await adminA('POST', '/api/creative/jobs', { kind: 'recorte', product_id: productA, confirm_usd: 0, idempotency_key: 'borrar-0002' });
  assert.equal(busy.statusCode, 409);
  assert.equal(busy.json().code, 'busy');
  fake.finish([...fake.jobs.keys()][0], { spent: 0 });
  await h.fastForward();
  const del = await adminA('DELETE', `/api/creative/products/${productA}`);
  assert.equal(del.statusCode, 200, del.body);
  assert.ok(fake.requests.some((x) => x.method === 'DELETE' && x.path === `/cuentas/${a.id}/productos/${productA}`));
  assert.equal((await pool.query(`SELECT count(*)::int n FROM creative_assets WHERE product_id = $1`, [productA])).rows[0].n, 0);
});

t('importar la marca: perfil.json entra por revisar (sin pisar lo confirmado) y crea los productos de la tienda', async () => {
  fake.reset();
  fake.estimate = { ...fake.estimate, usd: 0.02, worst_usd: 0.05 };
  const r = await adminA('POST', '/api/creative/brand/import', { url: 'https://tenis-monterrey.example.com', confirm_usd: 0.05, idempotency_key: 'importar-marca-1' });
  assert.equal(r.statusCode, 200, r.body);
  const mj = [...fake.jobs.values()][0];
  assert.deepEqual([mj.kind, mj.product_id, (mj.options as any).url], ['marca', null, 'https://tenis-monterrey.example.com']);
  const perfil = {
    profile: { name: 'Otro nombre', description: 'Otra descripción', offer: { shipping: 'Envíos a todo México' }, confirmed: { name: false, description: false, 'offer.shipping': false }, sources: { 'offer.shipping': { quote: 'Envíos a todo México', url: 'https://tenis-monterrey.example.com' } } },
    products: [{ id: 1, handle: 'tenis-modelo-3', title: 'Tenis Modelo 3', price: '999.00', compare_at_price: '', currency: 'MXN', description_text: 'Piel' }],
  };
  fake.finish(mj.job_id, { spent: 0.02, outputs: [{ path: 'marca_extraida/perfil.json', kind: 'json', data: Buffer.from(JSON.stringify(perfil)), platform: '', format: 'perfil-marca' }] });
  await h.fastForward();
  const brand = (await adminA('GET', '/api/creative/brand')).json();
  assert.equal(brand.profile.name, 'Tenis Monterrey', 'lo confirmado no se pisa');
  assert.equal(brand.profile.description, 'Inventado por la importación', 'ya estaba confirmado: no se pisa');
  assert.equal(brand.profile.offer.shipping, 'Envíos a todo México');
  assert.equal(brand.confirmed['offer.shipping'], false);
  assert.ok(brand.pending.includes('offer.shipping'));
  assert.equal(brand.sources['offer.shipping'].quote, 'Envíos a todo México');
  const list = (await adminA('GET', '/api/creative/products')).json();
  const imported = list.find((p: any) => p.source_ref === 'tenis-modelo-3');
  assert.deepEqual([imported.title, imported.price, imported.source], ['Tenis Modelo 3', '999.00', 'shopify']);
  // Importar otra vez no duplica.
  assert.equal((await pool.query(`SELECT count(*)::int n FROM creative_products WHERE account_id = $1 AND source_ref = 'tenis-modelo-3'`, [a.id])).rows[0].n, 1);
});

t('anuncios sin generar sin fondos: el motor lo bloquea como inválido y no se aparta nada', async () => {
  fake.reset();
  const p = await adminA('POST', '/api/creative/products', { title: 'Tenis Modelo 4' });
  fake.estimate = { ...fake.estimate, blocked: { code: 'invalid', message: 'sin_generar: faltan fondos; genera los diseños primero' } };
  const r = await adminA('POST', '/api/advertising/jobs', { kind: 'anuncios', product_id: p.json().id, options: { plataformas: ['meta'], objetivo: 'whatsapp', sin_generar: true }, confirm_usd: 1, idempotency_key: 'sin-fondos-01' });
  assert.equal(r.statusCode, 400, r.body);
  assert.equal(r.json().code, 'invalid');
  assert.equal((await pool.query(`SELECT count(*)::int n FROM creative_jobs WHERE idempotency_key = 'sin-fondos-01'`)).rows[0].n, 0);
});

const lastBrandPut = () => fake.requests.filter((x) => x.method === 'PUT' && x.path === `/cuentas/${a.id}/marca`).at(-1)?.body as Record<string, any> | undefined;

t('marca hacia el motor: solo campos que el motor acepta (las fuentes van en `fonts`) y nunca más de sus topes', async () => {
  fake.reset();
  const r = await adminA('PUT', '/api/creative/brand', { profile: { web_fonts: ['Figtree', 'Inter'], fonts: { titulos: 'Playfair Display' } } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().synced, true, r.body);
  const sent = lastBrandPut()!;
  assert.equal('web_fonts' in sent, false, 'el motor rechaza campos desconocidos');
  assert.deepEqual(sent.fonts, ['Playfair Display', 'Figtree', 'Inter']);
  // Más de lo que el motor acepta: se rechaza al guardar, en español, en lugar de guardarse y fallar al copiarse.
  for (const profile of [
    { voice: { tone: Array.from({ length: 13 }, (_, i) => `tono ${i}`) } },
    { voice: { formality: 'x'.repeat(41) } },
    { contact: { hours: 'x'.repeat(201) } },
    { offer: { shipping: 'x'.repeat(301) } },
    { web_fonts: Array.from({ length: 9 }, (_, i) => `Fuente ${i}`) },
    { contact: { socials: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`red${i}`, `https://red${i}.example.com`])) } },
  ]) {
    const bad = await adminA('PUT', '/api/creative/brand', { profile });
    assert.equal(bad.statusCode, 400, JSON.stringify(profile));
  }
  // Fuentes repartidas entre `fonts` y `web_fonts` que juntas pasan de 8: tampoco se guardan.
  const mixed = await adminA('PUT', '/api/creative/brand', { profile: { web_fonts: Array.from({ length: 5 }, (_, i) => `Web ${i}`), fonts: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}`, `Propia ${i}`])) } });
  assert.equal(mixed.statusCode, 400, mixed.body);
});

t('logo: subirlo lo manda al motor por su nombre; quitarlo manda `logo: ""` y borra la copia de Riverrun', async () => {
  fake.reset();
  const up = await upload(adminA, '/api/creative/brand/logo', PNG);
  assert.equal(up.statusCode, 200, up.body);
  assert.equal(up.json().has_logo, true);
  await adminA('PUT', '/api/creative/brand', { profile: {} });
  assert.equal(lastBrandPut()!.logo, 'logo.png');
  const path = (await pool.query(`SELECT logo_path FROM creative_brand WHERE account_id = $1`, [a.id])).rows[0].logo_path;
  const del = await adminA('DELETE', '/api/creative/brand/logo');
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(del.json().has_logo, false);
  assert.equal(lastBrandPut()!.logo, '', 'el motor quita su logo');
  assert.equal((await adminA('GET', '/api/creative/brand/logo')).statusCode, 404);
  const { attachmentAbsolutePath } = await import('../src/attachments.js');
  const fs = await import('node:fs');
  assert.equal(fs.existsSync(attachmentAbsolutePath(path)), false, 'la copia del logo se borró');
  // Un agente no puede quitarlo.
  assert.equal((await agentA('DELETE', '/api/creative/brand/logo')).statusCode, 403);
});

t('producto hacia el motor: especificaciones y textos dentro de los topes del motor', async () => {
  fake.reset();
  const spec = (label: string, value: string) => ({ label, value });
  for (const body of [
    { title: 'Tenis', specs: Array.from({ length: 9 }, (_, i) => spec(`Dato ${i}`, 'Sí')) },
    { title: 'Tenis', specs: [spec('x'.repeat(41), 'Sí')] },
    { title: 'Tenis', specs: [spec('Material', 'x'.repeat(61))] },
    { title: 'Tenis', copy: { subtitle: 'x'.repeat(201) } },
  ]) {
    const r = await adminA('POST', '/api/creative/products', body);
    assert.equal(r.statusCode, 400, JSON.stringify(body).slice(0, 120));
  }
  const ok8 = await adminA('POST', '/api/creative/products', { title: 'Tenis Modelo 5', specs: Array.from({ length: 8 }, (_, i) => spec(`Dato ${i}`, 'Sí')) });
  assert.equal(ok8.statusCode, 200, ok8.body);
  assert.equal(ok8.json().synced, true, 'el motor lo aceptó');
});

t('opciones con ids que el motor no acepta (guion bajo) se rechazan antes de hablar con el motor', async () => {
  fake.reset();
  const p = await adminA('POST', '/api/creative/products', { title: 'Tenis Modelo 6' });
  const before = fake.requests.length;
  const r = await adminA('POST', '/api/creative/estimate', { kind: 'disenos', product_id: p.json().id, options: { plantillas: ['post_feed'] } });
  assert.equal(r.statusCode, 400, r.body);
  assert.equal(fake.requests.slice(before).some((x) => x.path === '/estimar'), false);
  const good = await adminA('POST', '/api/creative/estimate', { kind: 'disenos', product_id: p.json().id, options: { plantillas: ['post-feed'] } });
  assert.equal(good.statusCode, 200, good.body);
});

let studioP = '';
t('ideas: el motor las propone, se guardan nuevas, el negocio las guarda o descarta y una guardada pide variaciones', async () => {
  fake.reset();
  studioP = (await adminA('POST', '/api/creative/products', { title: 'Tenis Escolar', description: 'Piel negra' })).json().id;
  fake.estimate = { ...fake.estimate, usd: 0, worst_usd: 0, free: true, items: [] };
  const job = await adminA('POST', '/api/creative/jobs', { kind: 'ideas', product_id: studioP, options: { cantidad: 3, tema: 'Regreso a clases' }, confirm_usd: 0, idempotency_key: 'ideas-00001' });
  assert.equal(job.statusCode, 202, job.body);
  const mj = [...fake.jobs.values()][0];
  assert.deepEqual(mj.options, { cantidad: 3, tema: 'Regreso a clases' });
  const ideas = { ideas: [
    { titulo: 'Para el primer día', angulo: 'Estrenar tenis', pedido: 'En el pasillo de una escuela con luz de mañana', texto: { title: 'Listo para estrenar', cta: 'Pídelos' } },
    { titulo: '', pedido: 'sin título: se omite' },
    { titulo: 'Fin de semana', pedido: 'En un parque con pasto y una mochila', texto: {} },
  ] };
  fake.finish(mj.job_id, { spent: 0, outputs: [{ path: `output/estudio/ideas-${mj.job_id}.json`, kind: 'json', data: Buffer.from(JSON.stringify(ideas)), platform: '', format: 'ideas' }] });
  await h.fastForward();
  const list = (await adminA('GET', `/api/creative/ideas?product_id=${studioP}`)).json();
  assert.deepEqual(list.map((i: any) => [i.title, i.status]).sort(), [['Fin de semana', 'new'], ['Para el primer día', 'new']]);
  const first = list.find((i: any) => i.title === 'Para el primer día');
  assert.deepEqual(first.copy, { title: 'Listo para estrenar', cta: 'Pídelos' });
  assert.equal((await adminB('PATCH', `/api/creative/ideas/${first.id}`, { status: 'saved' })).statusCode, 404, 'otra cuenta no la toca');
  assert.equal((await agentA('PATCH', `/api/creative/ideas/${first.id}`, { status: 'saved' })).statusCode, 403);
  assert.equal((await adminA('PATCH', `/api/creative/ideas/${first.id}`, { status: 'tal vez' })).statusCode, 400);
  const saved = await adminA('PATCH', `/api/creative/ideas/${first.id}`, { status: 'saved' });
  assert.equal(saved.json().status, 'saved');
  assert.equal((await adminA('GET', '/api/creative/ideas?status=saved')).json().length, 1);

  // Una idea guardada se vuelve el pedido de unas variaciones; al motor no le llega idea_id.
  fake.estimate = { ...fake.estimate, usd: 0.08, worst_usd: 0.16, free: false };
  const est = await adminA('POST', '/api/creative/estimate', { kind: 'variaciones', product_id: studioP, options: { cantidad: 2, formato: '9:16', idea_id: first.id } });
  assert.equal(est.statusCode, 200, est.body);
  const sent = fake.requests.filter((x) => x.path === '/estimar').at(-1)!.body as any;
  assert.deepEqual(sent.options, { cantidad: 2, formato: '9:16', nuevas: false, brief: 'En el pasillo de una escuela con luz de mañana' });
  const other = list.find((i: any) => i.title === 'Fin de semana');
  await adminA('PATCH', `/api/creative/ideas/${other.id}`, { status: 'discarded' });
  const discarded = await adminA('POST', '/api/creative/estimate', { kind: 'variaciones', product_id: studioP, options: { idea_id: other.id } });
  assert.equal(discarded.statusCode, 400);
  assert.equal(discarded.json().code, 'idea_discarded');
  const foreign = await adminB('POST', '/api/creative/estimate', { kind: 'variaciones', product_id: studioP, options: { idea_id: first.id } });
  assert.equal(foreign.statusCode, 404);
});

t('estudio: subir referencia para clonar, y opciones de variaciones, clonar, traducir y editar validadas', async () => {
  fake.reset();
  const html = await upload(adminA, `/api/creative/products/${studioP}/style-references`, Buffer.from('<svg onload=alert(1)>'));
  assert.equal(html.statusCode, 400);
  const r = await upload(adminA, `/api/creative/products/${studioP}/style-references`, PNG);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().name, /^[0-9a-f]{8}\.png$/);
  assert.equal((await upload(adminB, `/api/creative/products/${studioP}/style-references`, PNG)).statusCode, 404);
  const est = (body: unknown) => adminA('POST', '/api/creative/estimate', body);
  assert.equal((await est({ kind: 'clonar', product_id: studioP, options: { referencia: r.json().name } })).statusCode, 200);
  assert.equal((await est({ kind: 'clonar', product_id: studioP, options: { referencia: '../refs/x.png' } })).statusCode, 400);
  assert.equal((await est({ kind: 'variaciones', product_id: studioP, options: { formato: '3:2' } })).statusCode, 400);
  assert.equal((await est({ kind: 'variaciones', product_id: studioP, options: { cantidad: 5 } })).statusCode, 400);
  assert.equal((await est({ kind: 'traducir', product_id: studioP, options: { idioma: 'de' } })).statusCode, 400);
  assert.equal((await est({ kind: 'traducir', product_id: studioP, options: { idioma: 'en' } })).statusCode, 200);
  assert.equal((await est({ kind: 'editar', product_id: studioP, options: { pieza: 'post-feed', instruccion: 'ok' } })).statusCode, 400);
  assert.equal((await est({ kind: 'editar', product_id: studioP, options: { pieza: 'Post_Feed', instruccion: 'cambia el título' } })).statusCode, 400);
  const edit = await est({ kind: 'editar', product_id: studioP, options: { pieza: 'post-feed', instruccion: 'cambia el título a Nueva colección' } });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.equal((await adminA('POST', '/api/advertising/estimate', { kind: 'variaciones', product_id: studioP, options: {} })).json().code, 'use_creative');
});

t('variaciones con una idea: reintentar con la misma llave devuelve el trabajo aunque la idea ya se descartó', async () => {
  fake.reset();
  const idea = (await adminA('GET', `/api/creative/ideas?product_id=${studioP}&status=saved`)).json()[0];
  fake.estimate = { ...fake.estimate, usd: 0.04, worst_usd: 0.04, free: false };
  const body = { kind: 'variaciones', product_id: studioP, options: { cantidad: 1, idea_id: idea.id }, confirm_usd: 0.04, idempotency_key: 'variar-idea-1' };
  const first = await adminA('POST', '/api/creative/jobs', body);
  assert.equal(first.statusCode, 202, first.body);
  assert.equal(first.json().options.brief, idea.brief);
  assert.equal('idea_id' in first.json().options, false);
  await adminA('PATCH', `/api/creative/ideas/${idea.id}`, { status: 'discarded' });
  const again = await adminA('POST', '/api/creative/jobs', body);
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual([again.json().id, again.json().replay], [first.json().id, true]);
  fake.finish([...fake.jobs.keys()][0], { spent: 0.04 });
  await h.fastForward();
});
