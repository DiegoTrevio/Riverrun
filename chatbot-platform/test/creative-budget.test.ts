/**
 * Contenido: dinero y sondeo. Reserva del peor caso, liquidación exacta con lo que cobró el motor, liberación en error y
 * cancelación, topes (complemento, presupuesto del negocio, plataforma), idempotencia, reinicio y piezas con huella.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl, multipart, PNG } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { ensurePolls, pollJob, MAX_POLL_FAILURES } = await import('../src/creative/jobs.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let admin: Awaited<ReturnType<typeof h.loginAs>>;
let accountId = '';
let n = 0;

const newProduct = async () => {
  const r = await admin('POST', '/api/creative/products', { title: `Producto ${++n}` });
  assert.equal(r.statusCode, 200, r.body);
  const m = multipart(PNG);
  await h.app.inject({ method: 'POST', url: `/api/creative/products/${r.json().id}/photos`, payload: m.payload, headers: { cookie: admin.cookie, 'content-type': m['content-type'] } });
  return r.json().id as string;
};
const spend = async (jobId: string) => (await pool.query(`SELECT s.state, s.reserved_usd::float8 AS reserved, s.charged_usd::float8 AS charged FROM creative_jobs j JOIN ai_spend s ON s.id = j.ai_spend_id WHERE j.id = $1`, [jobId])).rows[0];
const jobRow = async (jobId: string) => (await pool.query(`SELECT * FROM creative_jobs WHERE id = $1`, [jobId])).rows[0];
const motorJob = (jobId: string) => [...fake.jobs.values()].find((j) => j.idempotency_key === jobId)!;
const create = (productId: string, key: string, confirm = 0.32, kind = 'imagenes') => admin('POST', '/api/creative/jobs', { kind, product_id: productId, confirm_usd: confirm, idempotency_key: key });

before(async () => {
  if (!ok) return;
  h = await createHarness();
  const acc = await h.addAccount({ name: 'Perfumes Norte', admin: { email: 'admin@perfumes.test', password: 'Pz-206-Qx-406-Kv' } });
  accountId = acc.id;
  await pool.query(`UPDATE accounts SET creative_enabled = true, status = 'active', ai_usd_override = NULL WHERE id = $1`, [accountId]);
  admin = await h.loginAs('admin@perfumes.test', 'Pz-206-Qx-406-Kv');
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('aparta el peor caso, liquida exactamente lo gastado y libera el resto; las piezas quedan guardadas', async () => {
  fake.reset();
  const pid = await newProduct();
  const r = await create(pid, 'liquidar-0001');
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().id;
  assert.deepEqual(await spend(id), { state: 'reserved', reserved: 0.32, charged: null });
  assert.equal(motorJob(id).budget_usd, 0.32, 'el motor recibe lo apartado como tope');
  assert.equal(motorJob(id).idempotency_key, id);
  // Mientras corre, el sondeo actualiza el avance sin liquidar.
  await h.fastForward();
  assert.equal((await jobRow(id)).status, 'running');
  fake.finish(motorJob(id).job_id, { spent: 0.12, outputs: [{ path: 'output/anuncios/meta/meta-historia-1.png', kind: 'image', data: PNG }, { path: 'output/anuncios/textos.csv', kind: 'csv', data: Buffer.from('titulo\nTenis\n') }] });
  await h.fastForward();
  const j = await jobRow(id);
  assert.deepEqual([j.status, Number(j.spent_usd), Number(j.charged_usd)], ['done', 0.12, 0.12]);
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.12 });
  const assets = (await admin('GET', `/api/creative/assets?job_id=${id}`)).json();
  assert.equal(assets.length, 2);
  const img = assets.find((x: any) => x.kind === 'image');
  assert.deepEqual([img.platform, img.format, img.meta.width, img.meta.copy.headline], ['meta', 'meta-historia', 1440, 'Tenis Modelo 2']);
  const csv = await admin('GET', `/api/creative/assets/${assets.find((x: any) => x.kind === 'csv').id}/file`);
  assert.match(String(csv.headers['content-disposition']), /^attachment;/);
  // Volver a sondear no cobra dos veces.
  await pollJob(id);
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.12 });
});

t('Publicidad tiene sus propios trabajos y piezas; Contenido no los ve', async () => {
  fake.reset();
  const pid = await newProduct();
  const r = await admin('POST', '/api/advertising/jobs', { kind: 'anuncios', product_id: pid, options: { plataformas: ['meta'], objetivo: 'whatsapp' }, confirm_usd: 0.32, idempotency_key: 'publicidad-0001' });
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().id;
  assert.equal(motorJob(id).kind, 'anuncios');
  assert.deepEqual(await spend(id), { state: 'reserved', reserved: 0.32, charged: null }, 'mismo presupuesto que Contenido');
  fake.finish(motorJob(id).job_id, { spent: 0.1, outputs: [{ path: 'output/anuncios/meta/meta-feed-1.png', kind: 'image', data: PNG, platform: 'meta', format: 'meta-feed' }] });
  await h.fastForward();
  assert.equal((await admin('GET', `/api/advertising/jobs/${id}`)).json().status, 'done');
  assert.ok((await admin('GET', '/api/advertising/jobs')).json().some((j: any) => j.id === id));
  assert.ok(!(await admin('GET', '/api/creative/jobs')).json().some((j: any) => j.id === id), 'Contenido no lista anuncios');
  assert.equal((await admin('GET', `/api/creative/jobs/${id}`)).statusCode, 404);
  assert.equal((await admin('POST', `/api/creative/jobs/${id}/cancel`)).statusCode, 404);
  const assets = (await admin('GET', `/api/advertising/assets?job_id=${id}`)).json();
  assert.equal(assets.length, 1);
  assert.match(assets[0].url, /^\/api\/advertising\/assets\//);
  assert.equal((await admin('GET', assets[0].url)).statusCode, 200);
  assert.deepEqual((await admin('GET', `/api/creative/assets?job_id=${id}`)).json(), []);
  assert.equal((await admin('GET', `/api/creative/assets/${assets[0].id}/file`)).statusCode, 404);
  // Y al revés: lo de Contenido no aparece en Publicidad.
  const own = (await create(pid, 'contenido-0001')).json().id;
  assert.equal((await admin('GET', `/api/advertising/jobs/${own}`)).statusCode, 404);
  assert.ok(!(await admin('GET', '/api/advertising/jobs')).json().some((j: any) => j.id === own));
});

t('si el motor informa más de lo apartado, se cobra solo lo apartado', async () => {
  fake.reset();
  const pid = await newProduct();
  const id = (await create(pid, 'demasiado-01')).json().id;
  fake.finish(motorJob(id).job_id, { spent: 5 });
  await h.fastForward();
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.32 });
});

t('error del motor: se cobra lo gastado y se libera el resto; cancelar igual', async () => {
  fake.reset();
  const pid = await newProduct();
  const id = (await create(pid, 'falla-00001')).json().id;
  fake.finish(motorJob(id).job_id, { spent: 0.04, status: 'error', error: { code: 'higgsfield_balance', message: 'Sin saldo' } });
  await h.fastForward();
  const j = await jobRow(id);
  assert.deepEqual([j.status, j.error.code, Number(j.charged_usd)], ['error', 'higgsfield_balance', 0.04]);
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.04 });
  const id2 = (await create(pid, 'cancelar-001')).json().id;
  const c = await admin('POST', `/api/creative/jobs/${id2}/cancel`);
  assert.equal(c.statusCode, 200, c.body);
  motorJob(id2).spent_usd = 0.08;
  await h.fastForward();
  assert.equal((await jobRow(id2)).status, 'canceled');
  assert.deepEqual(await spend(id2), { state: 'settled', reserved: 0.32, charged: 0.08 });
  assert.equal((await admin('POST', `/api/creative/jobs/${id2}/cancel`)).statusCode, 409);
});

t('idempotencia: la misma llave devuelve el mismo trabajo sin apartar otra vez; otra petición con esa llave es 409', async () => {
  fake.reset();
  const pid = await newProduct();
  const first = await create(pid, 'misma-llave-01');
  const again = await create(pid, 'misma-llave-01');
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().id, first.json().id);
  assert.equal(again.json().replay, true);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM ai_spend s JOIN creative_jobs j ON j.ai_spend_id = s.id WHERE j.idempotency_key = 'misma-llave-01'`)).rows[0].n, 1);
  assert.equal(fake.jobs.size, 1);
  const other = await create(pid, 'misma-llave-01', 0.32, 'disenos');
  assert.equal(other.statusCode, 409);
  assert.equal(other.json().code, 'idempotency_conflict');
  fake.finish(motorJob(first.json().id).job_id, { spent: 0 });
  await h.fastForward();
});

t('caída de red al crear: queda en cola y el sondeo lo reenvía con la misma llave (el motor no lo duplica)', async () => {
  fake.reset();
  const pid = await newProduct();
  fake.failNext('POST /trabajos', { status: 0, drop: true });
  const r = await create(pid, 'caida-red-01');
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().id;
  assert.equal((await jobRow(id)).motor_job_id, null);
  await h.fastForward();
  assert.equal((await jobRow(id)).motor_job_id, motorJob(id).job_id);
  assert.equal(fake.jobs.size, 1);
  fake.finish(motorJob(id).job_id, { spent: 0.1 });
  await h.fastForward();
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.1 });
});

t('reinicio: un sondeo que quedó «corriendo» o que se perdió se retoma y liquida', async () => {
  fake.reset();
  const pid = await newProduct();
  const id = (await create(pid, 'reinicio-0001')).json().id;
  // El proceso murió a mitad de una pasada: la tarea quedó «running» hace 10 minutos.
  await pool.query(`UPDATE jobs SET status = 'running', started_at = now() - interval '10 minutes' WHERE type = 'creative_poll' AND payload->>'creative_job_id' = $1`, [id]);
  fake.finish(motorJob(id).job_id, { spent: 0.2 });
  await h.fastForward(); // recoverStaleJobs la devuelve a la cola
  await h.fastForward();
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.2 });
  // Otra: su tarea de sondeo desapareció; la revisión periódica la vuelve a programar.
  const id2 = (await create(pid, 'reinicio-0002')).json().id;
  await pool.query(`DELETE FROM jobs WHERE type = 'creative_poll' AND payload->>'creative_job_id' = $1`, [id2]);
  fake.finish(motorJob(id2).job_id, { spent: 0.05 });
  assert.equal(await ensurePolls(), 1);
  await h.fastForward();
  assert.deepEqual(await spend(id2), { state: 'settled', reserved: 0.32, charged: 0.05 });
  assert.equal(await ensurePolls(), 0);
});

t('una pieza cuya huella no coincide se rechaza; tras los reintentos el trabajo termina en error y se cobra lo gastado', async () => {
  fake.reset();
  const pid = await newProduct();
  const id = (await create(pid, 'huella-mala-1')).json().id;
  fake.finish(motorJob(id).job_id, { spent: 0.3, outputs: [{ path: 'output/imagenes/01-hero.png', kind: 'image', data: PNG, badSha: true }] });
  for (let i = 0; i < 4; i++) await h.fastForward();
  const j = await jobRow(id);
  assert.deepEqual([j.status, j.error?.code], ['error', 'download_failed']);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM creative_assets WHERE job_id = $1`, [id])).rows[0].n, 0);
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.3 });
});

t('motor sin respuesta mucho tiempo: error y la reserva queda en revisión (ni se cobra ni se libera a ciegas)', async () => {
  fake.reset();
  const pid = await newProduct();
  const id = (await create(pid, 'sin-respuesta1')).json().id;
  await pool.query(`UPDATE creative_jobs SET poll_failures = $2 WHERE id = $1`, [id, MAX_POLL_FAILURES - 1]);
  fake.failNext('GET /trabajos/:job', { status: 503 });
  await pollJob(id);
  const j = await jobRow(id);
  assert.deepEqual([j.status, j.error.code], ['error', 'motor_unreachable']);
  assert.deepEqual(await spend(id), { state: 'uncertain', reserved: 0.32, charged: null });
});

t('topes: el del complemento, el presupuesto del negocio y el de la plataforma limitan lo que se aparta', async () => {
  fake.reset();
  const pid = await newProduct();
  const used = (await pool.query(`SELECT coalesce(sum(coalesce(charged_usd, reserved_usd)), 0)::float8 AS u FROM ai_spend WHERE account_id = $1 AND kind = 'creative' AND state <> 'rejected'`, [accountId])).rows[0].u;
  // Complemento: tope del mes justo por debajo de lo usado + 0.32.
  await pool.query(`UPDATE accounts SET creative_monthly_usd = $2 WHERE id = $1`, [accountId, Math.floor((used + 0.3) * 100) / 100]);
  const r1 = await create(pid, 'tope-compl-01');
  assert.equal(r1.statusCode, 402, r1.body);
  assert.equal(r1.json().code, 'creative_limit');
  await pool.query(`UPDATE accounts SET creative_monthly_usd = NULL WHERE id = $1`, [accountId]);
  // Presupuesto de IA del negocio.
  await pool.query(`INSERT INTO ai_budget_settings (account_id, settings) VALUES ($1, $2) ON CONFLICT (account_id) DO UPDATE SET settings = EXCLUDED.settings`, [accountId, JSON.stringify({ monthly_usd: used + 0.1 })]);
  const r2 = await create(pid, 'tope-negocio1');
  assert.equal(r2.statusCode, 409, r2.body);
  assert.match(r2.json().error, /presupuesto de IA/);
  await pool.query(`DELETE FROM ai_budget_settings WHERE account_id = $1`, [accountId]);
  // Tope de la plataforma.
  await pool.query(`UPDATE accounts SET ai_usd_override = $2 WHERE id = $1`, [accountId, used + 0.1]);
  const r3 = await create(pid, 'tope-plataf01');
  assert.equal(r3.statusCode, 409, r3.body);
  assert.equal(r3.json().code, 'platform_cap');
  await pool.query(`UPDATE accounts SET ai_usd_override = NULL WHERE id = $1`, [accountId]);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM creative_jobs WHERE idempotency_key LIKE 'tope-%'`)).rows[0].n, 0, 'sin trabajos ni reservas a medias');
  assert.equal(fake.jobs.size, 0);
});

t('el estimado confirmado manda: si sube, se pide confirmar otra vez; una cuenta en pausa no gasta', async () => {
  fake.reset();
  const pid = await newProduct();
  fake.estimate = { ...fake.estimate, worst_usd: 0.5 };
  const r = await create(pid, 'subio-0000001', 0.32);
  assert.equal(r.statusCode, 409);
  assert.deepEqual([r.json().code, r.json().worst_usd], ['estimate_changed', 0.5]);
  await pool.query(`UPDATE accounts SET status = 'paused' WHERE id = $1`, [accountId]);
  const p = await create(pid, 'pausada-00001', 0.5);
  assert.equal(p.statusCode, 402);
  await pool.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [accountId]);
  assert.equal(fake.jobs.size, 0);
});

t('el complemento apagado bloquea el gasto aunque haya presupuesto; el resumen dice cuánto va del mes', async () => {
  const s = (await admin('GET', '/api/creative/addon')).json();
  assert.equal(s.enabled, true);
  assert.ok(s.used_usd > 0);
  await pool.query(`UPDATE accounts SET creative_enabled = false WHERE id = $1`, [accountId]);
  const pid = (await pool.query(`SELECT id FROM creative_products WHERE account_id = $1 LIMIT 1`, [accountId])).rows[0].id;
  const r = await create(pid, 'apagado-00001');
  assert.equal(r.statusCode, 402);
  assert.equal(r.json().code, 'creative_disabled');
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [accountId]);
});

t('respuesta rara del motor al crear (202 sin job_id): no se libera lo apartado; el sondeo lo reenvía con la misma llave', async () => {
  fake.reset();
  const pid = await newProduct();
  fake.failNext('POST /trabajos', { status: 202 });
  const r = await create(pid, 'rara-al-crear1');
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().id;
  assert.equal((await jobRow(id)).status, 'queued');
  assert.equal((await spend(id)).state, 'reserved', 'el motor pudo haberlo creado: no se descarta');
  await h.fastForward();
  assert.equal((await jobRow(id)).motor_job_id, motorJob(id).job_id);
  fake.finish(motorJob(id).job_id, { spent: 0.05 });
  await h.fastForward();
  assert.deepEqual(await spend(id), { state: 'settled', reserved: 0.32, charged: 0.05 });
});

t('cancelar un trabajo que no se sabe si llegó al motor: se cancela, pero la reserva queda en revisión (no se libera a ciegas)', async () => {
  fake.reset();
  const pid = await newProduct();
  fake.failNext('POST /trabajos', { status: 0, drop: true });
  const id = (await create(pid, 'cancelar-sin-id')).json().id;
  assert.equal((await jobRow(id)).motor_job_id, null);
  const c = await admin('POST', `/api/creative/jobs/${id}/cancel`);
  assert.equal(c.statusCode, 200, c.body);
  assert.equal(c.json().status, 'canceled');
  assert.equal((await spend(id)).state, 'uncertain');
  await h.fastForward();
  assert.equal((await jobRow(id)).motor_job_id, null, 'un trabajo cancelado no se vuelve a mandar');
  // Ya no ocupa el producto.
  assert.equal((await create(pid, 'tras-cancelar1')).statusCode, 202);
});

t('una caída de red al copiar piezas no cuenta como archivo dañado: se reintenta y termina bien', async () => {
  fake.reset();
  const pid = await newProduct();
  const id = (await create(pid, 'red-al-copiar1')).json().id;
  fake.finish(motorJob(id).job_id, { spent: 0.1, outputs: [{ path: 'output/imagenes/01-hero.png', kind: 'image', data: PNG }] });
  for (let i = 0; i < 4; i++) fake.failNext('GET /archivos/:id/:id/output/imagenes/01-hero.png', { status: 0, drop: true });
  for (let i = 0; i < 6; i++) await h.fastForward();
  const j = await jobRow(id);
  assert.equal(j.status, 'done', JSON.stringify(j.error));
  assert.equal((await pool.query(`SELECT count(*)::int n FROM creative_assets WHERE job_id = $1`, [id])).rows[0].n, 1);
});

t('importar la marca: un solo trabajo de marca abierto por cuenta', async () => {
  fake.reset();
  fake.estimate = { ...fake.estimate, usd: 0.02, worst_usd: 0.05 };
  const imp = (key: string) => admin('POST', '/api/creative/brand/import', { url: 'https://perfumes-norte.example.com', confirm_usd: 0.05, idempotency_key: key });
  const first = await imp('marca-una-001');
  assert.equal(first.statusCode, 200, first.body);
  const second = await imp('marca-una-002');
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(second.json().code, 'busy');
  fake.finish(motorJob(first.json().id).job_id, { spent: 0 });
  await h.fastForward();
  assert.equal((await imp('marca-una-003')).statusCode, 200);
  fake.finish(motorJob((await pool.query(`SELECT id FROM creative_jobs WHERE idempotency_key = 'marca-una-003'`)).rows[0].id).job_id, { spent: 0 });
  await h.fastForward();
});

t('la URL de la marca no puede apuntar a la red interna aunque se disfrace', async () => {
  for (const url of ['http://motor.:8790/', 'http://db./', 'http://100.64.0.1/', 'http://198.18.0.1/', 'http://metadata.google.internal/', 'http://tienda.local/', 'http://127.0.0.1.nip.io/', 'https://tienda.example.com:6379/']) {
    const r = await admin('POST', '/api/creative/estimate', { kind: 'marca', options: { url } });
    assert.equal(r.statusCode, 400, `${url}: ${r.body}`);
  }
});
