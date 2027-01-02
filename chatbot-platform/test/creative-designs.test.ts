/** Pedir un diseño (Contenido): textos propios, vista previa gratis, cuentas separadas y las bases del panel contra el motor. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fake, fakeUrl } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { DesignTexts } = await import('../src/creative/jobs.js');
const { BASES, FIELDS, collectTexts, designName, missingField, valuesFromJob } = await import('../public/js/creative-designs-catalog.js' as string);

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let adminA: Session, adminB: Session, agentA: Session;
let accountA = '', product = '';

before(async () => {
  if (!ok) return;
  h = await createHarness();
  const a = await h.addAccount({ name: 'Perfumes Centro', admin: { email: 'admin@perfumes.test', password: 'Pz-116-Qx-316-Kv' } });
  const b = await h.addAccount({ name: 'Personal Norte', admin: { email: 'admin@personal.test', password: 'Pz-117-Qx-317-Kv' } });
  accountA = a.id;
  await h.addUser({ account_id: a.id, email: 'agente@perfumes.test', password: 'Pz-118-Qx-318-Kv', role: 'agent' });
  adminA = await h.loginAs('admin@perfumes.test', 'Pz-116-Qx-316-Kv');
  adminB = await h.loginAs('admin@personal.test', 'Pz-117-Qx-317-Kv');
  agentA = await h.loginAs('agente@perfumes.test', 'Pz-118-Qx-318-Kv');
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = ANY($1::uuid[])`, [[a.id, b.id]]);
  fake.reset();
  product = (await adminA('POST', '/api/creative/products', { title: 'Perfume Noir', price: '$899 MXN' })).json().id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

const preview = (id: string) => `/api/creative/products/${id}/design-preview`;
const TEXTS = { titulo: 'Ya llegó Noir', boton: 'Pídelo hoy' };

t('la vista previa manda los textos al motor, no crea trabajos ni aparta dinero', async () => {
  fake.reset();
  const r = await adminA('POST', preview(product), { plantilla: 'novedad', textos: TEXTS, con_precio: false });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().images.length, 1);
  const sent = fake.requests.find((x) => x.path === `/cuentas/${accountA}/productos/${product}/disenos/vista`)!;
  assert.deepEqual(sent.body, { plantilla: 'novedad', textos: TEXTS, con_precio: false });
  assert.equal(fake.jobs.size, 0);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM creative_jobs WHERE account_id = $1`, [accountA])).rows[0].n, 0);
});

t('la vista previa respeta cuentas y permisos', async () => {
  fake.reset();
  assert.equal((await adminB('POST', preview(product), { plantilla: 'novedad', textos: TEXTS })).statusCode, 404);
  assert.equal((await agentA('POST', preview(product), { plantilla: 'novedad', textos: TEXTS })).statusCode, 403);
  assert.equal(fake.requests.length, 0, 'no se habló con el motor');
});

t('textos fuera de tope o desconocidos se rechazan antes de hablar con el motor', async () => {
  fake.reset();
  for (const textos of [{ titulo: 'x'.repeat(91) }, { precio: '$1' }, { datos: [{ label: 'Sueldo', value: '' }] }]) {
    assert.equal((await adminA('POST', preview(product), { plantilla: 'novedad', textos })).statusCode, 400, JSON.stringify(textos));
  }
  assert.equal((await adminA('POST', preview(product), { plantilla: '../x', textos: {} })).statusCode, 400);
  assert.equal(fake.requests.length, 0);
});

t('una respuesta rara del motor no llega al panel', async () => {
  fake.reset();
  fake.preview = { images: ['"><script>'], problem: '', sample_background: true };
  assert.equal((await adminA('POST', preview(product), { plantilla: 'novedad', textos: TEXTS })).statusCode, 502);
});

t('el trabajo lleva los textos tal cual; el Copiloto y el Equipo no pueden escribirlos', async () => {
  fake.reset();
  const input = { kind: 'disenos', product_id: product, options: { plantillas: ['novedad'], textos: TEXTS, con_precio: false } };
  const r = await adminA('POST', '/api/creative/jobs', { ...input, confirm_usd: 0.32, idempotency_key: 'diseno-00001' });
  assert.equal(r.statusCode, 202, r.body);
  assert.deepEqual([...fake.jobs.values()][0].options, { ...input.options, sin_generar: false });
  const copilot = await h.app.inject({ method: 'POST', url: '/api/creative/estimate', payload: input, headers: { cookie: adminA.cookie, 'x-copilot': '1' } });
  assert.equal(copilot.statusCode, 400, copilot.body);
  assert.match(copilot.json().error, /los escribe una persona/);
});

/* ------------------------------ Las bases del panel contra las plantillas del motor ------------------------------ */

const designs = path.resolve(import.meta.dirname, '../../motor-creativo/config/designs');
const samples = path.resolve(import.meta.dirname, '../public/img/disenos');
type Base = { key: string; formats: [string, string][]; fields: string[]; required: string[]; product: boolean };
const bases = BASES as Base[];

test('cada formato de cada base existe en el motor, trae su muestra y coincide en si lleva producto', () => {
  for (const b of bases) for (const [id] of b.formats) {
    const yaml = fs.readFileSync(path.join(designs, `${id}.yaml`), 'utf8');
    assert.equal(!/^ {2}product: false/m.test(yaml), b.product, `${id}: producto`);
    assert.ok(designName(id), `${id}: nombre en la galería`);
    assert.ok(fs.statSync(path.join(samples, `${id}.jpg`)).size < 60_000, `${id}: muestra ligera`);
  }
});

test('los campos de cada base existen y caben en lo que acepta el servidor', () => {
  for (const b of bases) {
    for (const key of b.required) assert.ok(b.fields.includes(key), `${b.key}: ${key} se pide y no se muestra`);
    const values: Record<string, unknown> = {};
    for (const key of b.fields) {
      const f = FIELDS[key];
      assert.ok(f, `${b.key}: campo ${key}`);
      values[key] = key === 'datos' ? [{ label: 'Sueldo', value: '$10,000' }] : key === 'beneficios' ? [{ titulo: 'Uno', texto: '' }, { titulo: 'Dos', texto: '' }] : 'x'.repeat(f.max);
    }
    const parsed = DesignTexts.safeParse(collectTexts(b, values));
    assert.ok(parsed.success, `${b.key}: ${JSON.stringify(parsed.error?.issues)}`);
  }
});

test('lo que falta se dice en palabras y los renglones vacíos no se mandan', () => {
  const vacante = bases.find((b) => b.key === 'vacante')!;
  assert.deepEqual(missingField(vacante, {}), ['titulo', 'Escribe el puesto.']);
  assert.equal(missingField(vacante, { titulo: 'Chofer', datos: [{ label: 'Sueldo', value: ' ' }] })?.[0], 'datos');
  assert.equal(missingField(vacante, { titulo: 'Chofer', datos: [{ label: 'Sueldo', value: '$9,000' }] }), null);
  assert.deepEqual(collectTexts(vacante, { titulo: ' Chofer ', pie: '', oculto: 'x', datos: [{ label: 'Lugar', value: '' }, { label: ' Sueldo', value: '$9,000' }] }), { titulo: 'Chofer', datos: [{ label: 'Sueldo', value: '$9,000' }] });
});

test('un diseño hecho se vuelve a abrir con sus textos', () => {
  const v = valuesFromJob({ kind: 'disenos', product_id: 'p1', options: { plantillas: ['vacante-historia'], con_precio: false, brief: 'oficina', textos: { titulo: 'Chofer' } } });
  assert.deepEqual([v.base.key, v.formats, v.withPrice, v.brief, v.texts.titulo], ['vacante', ['vacante-historia'], false, 'oficina', 'Chofer']);
  assert.equal(valuesFromJob({ kind: 'disenos', options: { plantillas: ['novedad'] } }), null, 'sin textos propios no hay qué abrir');
  assert.equal(valuesFromJob({ kind: 'imagenes', options: {} }), null);
});
