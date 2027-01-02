/**
 * Prueba en navegador de «Pedir un diseño» (Contenido): elegir una base con su muestra, recortar y aprobar el producto ahí
 * mismo, ver gratis cómo queda, crearlo confirmando el máximo, volver a abrirlo para cambiar los textos, y una vacante sin
 * producto; accesibilidad (axe) y celular. El motor es el simulado de las pruebas: no se gasta nada.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { chromium } from 'playwright';

import './ux-locale.mts'; // el panel en español (el navegador de pruebas viene en inglés)
const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://chatbot:chatbot@127.0.0.1:5433/chatbot_test');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Solo PostgreSQL local');
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const name = 'designs_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

const { fake, fakeUrl } = await import('../test/creative-fake.js');
process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, pool } = await import('../test/harness.js');
const h = await createHarness();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const checks: string[] = [];
const errors: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const shots = process.env.DESIGNS_UX_SHOTS;
type Page = import('playwright').Page;

const shot = async (page: Page, file: string) => { if (shots) await page.screenshot({ path: path.join(shots, file), fullPage: true }); };
const lastJob = () => [...fake.jobs.values()].at(-1)!;
let seen = 0;
async function newJob() {
  for (let i = 0; i < 100 && fake.jobs.size <= seen; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.jobs.size, seen + 1, 'el motor recibió el trabajo');
  seen = fake.jobs.size;
  return lastJob();
}
async function axeClean(page: Page, label: string) {
  await page.evaluate(axe);
  const v = await page.evaluate(async () => (await (window as any).axe.run(document.querySelector('main') ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
    .violations.filter((x: any) => ['serious', 'critical'].includes(x.impact)).map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.target.join(' ')).slice(0, 3).join(', ')}`));
  assert.deepEqual(v, [], label);
}
async function fits(page: Page, label: string) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `sin desbordamiento: ${label}`);
}

try {
  await h.createBot({});
  await pool.query(`UPDATE accounts SET creative_enabled = true, creative_monthly_usd = 50 WHERE id = $1`, [h.accountId]);
  fake.reset();
  fake.cutout.status = 'pending';
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.status() >= 400 && r.url().includes('/img/')) errors.push(`${r.status()} ${r.url()}`); });

  // Sin productos: la base dice qué falta y qué se puede pedir igual.
  await page.goto(`${base}/#/contenido`);
  await page.getByRole('heading', { name: 'Pide un diseño' }).waitFor();
  await axeClean(page, 'entrada de Contenido');
  await shot(page, '1-contenido.png');
  await page.getByRole('link', { name: 'Pedir un diseño', exact: true }).click();
  await page.getByRole('heading', { name: 'Pedir un diseño' }).waitFor();
  await page.getByText('Esta base usa la foto real de un producto y todavía no tienes ninguno.', { exact: false }).waitFor();
  checks.push('Contenido ofrece «Pedir un diseño» con las muestras, y sin productos explica qué hacer');

  // Una novedad con producto: recorte ahí mismo.
  const product = (await h.authed('POST', `/api/creative/products?account_id=${h.accountId}`, { title: 'Perfume Noir', price: '$899 MXN' })).json();
  await page.goto(`${base}/#/contenido/${product.id}`);
  await page.locator('#cr-photo-input').setInputFiles({ name: 'frasco.png', mimeType: 'image/png', buffer: PNG_1PX });
  await page.getByText('Fotos subidas', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Pedir un diseño', exact: true }).click();
  await page.getByRole('radio', { name: /^Novedad/ }).check();
  await page.getByLabel('Título', { exact: true }).fill('Ya llegó Noir');
  fake.estimate = { usd: 0, worst_usd: 0, free: true, items: [], blocked: null };
  await page.getByRole('button', { name: 'Recortar el producto' }).click();
  const cut = await newJob();
  assert.equal(cut.kind, 'recorte');
  await page.getByText('puede tardar un par de minutos', { exact: false }).waitFor();
  fake.cutout.status = 'review';
  fake.files.set(`${h.accountId}/${product.id}/${fake.cutout.file}`, PNG_1PX);
  fake.finish(cut.job_id, { spent: 0 });
  await h.fastForward();
  await page.getByText('¿Tu producto quedó bien recortado?').waitFor();
  // Se descarta y se vuelve a recortar: también se puede.
  await page.getByRole('button', { name: 'Descartar recorte' }).click();
  await page.getByText('El recorte anterior no sirvió.', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Recortar el producto' }).click();
  const recut = await newJob();
  assert.equal(recut.kind, 'recorte');
  fake.cutout.status = 'review';
  fake.finish(recut.job_id, { spent: 0 });
  await h.fastForward();
  await page.getByRole('button', { name: 'Aprobar recorte' }).click();
  await page.getByText('Producto listo', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Título', { exact: true }).inputValue(), 'Ya llegó Noir', 'lo escrito no se pierde');
  checks.push('El producto se recorta y se aprueba sin salir de la pantalla ni perder lo escrito');

  // Ver gratis cómo queda en los dos formatos.
  await page.getByLabel('Texto del botón (opcional)', { exact: true }).fill('Pídelo hoy');
  await page.getByLabel('9:16 (historia)').check();
  await page.getByRole('button', { name: 'Ver cómo queda (gratis)' }).click();
  await page.getByText('Así quedan tus textos. No se cobró nada.').waitFor();
  assert.equal(await page.locator('.cr-previews img').count(), 2);
  assert.equal(fake.jobs.size, seen, 'la vista previa no crea trabajos');
  await axeClean(page, 'vista previa');
  await shot(page, '2-vista-previa.png');
  await page.getByLabel('Título', { exact: true }).fill('Ya llegó Noir 50 ml');
  assert.equal(await page.locator('.cr-previews img').count(), 0, 'al cambiar un texto la vista anterior ya no vale');
  fake.preview = { ...fake.preview, problem: '«Título» es muy largo para esta plantilla: acórtalo.' };
  await page.getByRole('button', { name: 'Ver cómo queda (gratis)' }).click();
  await page.getByText('es muy largo para esta plantilla', { exact: false }).waitFor();
  fake.preview = { ...fake.preview, problem: '' };
  // Cambiar algo mientras llega la vista previa: la respuesta vieja no se muestra, y el botón no pierde el foco.
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/design-preview*', async (route) => { await held; await route.continue(); });
  await page.getByRole('button', { name: 'Ver cómo queda (gratis)' }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('Preparando la vista previa…').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Ver cómo queda (gratis)');
  await page.getByLabel('Texto del botón (opcional)', { exact: true }).fill('Pídelo ya');
  release();
  await page.locator('button[aria-disabled="true"]').first().waitFor({ state: 'detached' });
  assert.equal(await page.locator('.cr-previews img').count(), 0, 'una respuesta vieja no se muestra');
  await page.unroute('**/design-preview*');
  await page.getByLabel('Texto del botón (opcional)', { exact: true }).fill('Pídelo hoy');
  // Salir a ver el producto y volver no borra lo escrito.
  await page.getByRole('link', { name: 'Cambiar el precio en los datos del producto' }).click();
  await page.getByRole('heading', { name: 'Contenido · Perfume Noir' }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: 'Pedir un diseño' }).waitFor();
  assert.equal(await page.getByLabel('Título', { exact: true }).inputValue(), 'Ya llegó Noir 50 ml');
  assert.ok(await page.getByRole('radio', { name: /^Novedad/ }).isChecked());
  assert.ok(await page.getByLabel('9:16 (historia)').isChecked());
  checks.push('La vista previa es gratis, en cada formato, avisa lo que no cabe, y lo escrito no se pierde al salir y volver');

  // Crear: se confirma el máximo y el motor recibe los textos tal cual.
  fake.estimate = { usd: 0.06, worst_usd: 0.12, free: false, items: [{ what: 'fondo novedad', usd: 0.03 }], blocked: null };
  await page.getByRole('button', { name: 'Crear diseño' }).click();
  await page.locator('dialog').getByText(/Lo máximo que puede costar.*USD 0\.12/).waitFor();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  const made = await newJob();
  assert.deepEqual(made.options, { plantillas: ['novedad', 'novedad-historia'], sin_generar: false, textos: { titulo: 'Ya llegó Noir 50 ml', boton: 'Pídelo hoy' }, estilo_visual: 'realista' });
  await page.getByRole('heading', { name: 'Contenido · Perfume Noir' }).waitFor();
  fake.finish(made.job_id, { spent: 0.06, outputs: [{ path: 'output/designs/novedad.png', kind: 'image', data: PNG_1PX, platform: '', format: 'novedad', copy: { title: 'Ya llegó Noir 50 ml' } }] });
  await h.fastForward();
  await page.reload();
  await page.getByRole('link', { name: /^Cambiar los textos: Diseños para redes/ }).click();
  await page.getByRole('heading', { name: 'Cambiar los textos del diseño' }).waitFor();
  assert.equal(await page.getByLabel('Título', { exact: true }).inputValue(), 'Ya llegó Noir 50 ml');
  assert.ok(await page.getByRole('radio', { name: /^Novedad/ }).isChecked());
  assert.ok(await page.getByLabel('9:16 (historia)').isChecked());
  checks.push('El diseño se crea confirmando el máximo y se vuelve a abrir con sus textos para cambiarlos');

  // Una oferta sin descuento calculable la explica el motor antes de cobrar.
  await page.getByRole('radio', { name: /^Oferta/ }).check();
  fake.estimate = { usd: 0, worst_usd: 0, free: false, items: [], blocked: { code: 'invalid', message: 'Escribe el descuento (por ejemplo 20% o 2x1).' } };
  await page.getByRole('button', { name: 'Crear diseño' }).click();
  await page.getByText('Escribe el descuento', { exact: false }).waitFor();
  assert.equal(fake.jobs.size, seen);

  // Cambiar de producto con el teclado: el selector sigue con el foco y el paso del recorte es el del otro producto.
  const other = (await h.authed('POST', `/api/creative/products?account_id=${h.accountId}`, { title: 'Crema Sol', price: '$199' })).json();
  await page.goto(`${base}/#/contenido/disenar?producto=${product.id}&base=novedad`);
  const picker = page.getByLabel('¿De qué producto?');
  await picker.focus();
  await picker.selectOption(other.id);
  await page.getByText('Este producto no tiene fotos.', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLSelectElement)?.name), 'producto');
  await picker.selectOption(product.id);
  await page.getByText('Producto listo', { exact: true }).waitFor();
  await page.getByLabel('Mostrar el precio').uncheck();
  await page.getByLabel('Título', { exact: true }).fill('Sin precio');
  const asked = page.waitForRequest((r) => r.url().includes('/design-preview'));
  await page.getByRole('button', { name: 'Ver cómo queda (gratis)' }).click();
  assert.equal((await asked).postDataJSON().con_precio, false, 'sin «Mostrar el precio» el diseño no lo lleva');

  // Una vacante: sin producto. Falta el dato → se dice; luego se crea en «Avisos y vacantes».
  await page.goto(`${base}/#/contenido/disenar?base=vacante`);
  await page.getByLabel('Puesto', { exact: true }).fill('Auxiliar de ventas');
  await page.getByRole('button', { name: 'Ver cómo queda (gratis)' }).click();
  await page.getByText('Escribe al menos un dato con su valor.').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Valor del dato 1', 'el foco va al dato que falta');
  await page.getByLabel('Valor del dato 1', { exact: true }).fill('$10,000 al mes');
  await page.getByRole('button', { name: 'Quitar el dato 2' }).click();
  await page.getByRole('button', { name: '+ Agregar dato' }).click();
  await page.getByLabel('Nombre del dato 3', { exact: true }).fill('Lugar');
  await page.getByLabel('Valor del dato 3', { exact: true }).fill('Centro');
  await axeClean(page, 'vacante');
  await shot(page, '3-vacante.png');
  fake.estimate = { usd: 0.03, worst_usd: 0.03, free: false, items: [{ what: 'fondo vacante', usd: 0.03 }], blocked: null };
  await page.getByRole('button', { name: 'Crear diseño' }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  const job = await newJob();
  assert.deepEqual(job.options, { plantillas: ['vacante'], sin_generar: false, textos: { titulo: 'Auxiliar de ventas', datos: [{ label: 'Sueldo', value: '$10,000 al mes' }, { label: 'Lugar', value: 'Centro' }] }, con_precio: false, estilo_visual: 'realista' });
  await page.getByRole('heading', { name: 'Contenido · Avisos y vacantes' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Fotos del producto' }).count(), 0);
  const kept = await pool.query(`SELECT title, subject_type FROM creative_products WHERE account_id = $1 AND subject_type = 'negocio'`, [h.accountId]);
  assert.equal(kept.rows.length, 1);
  await axeClean(page, 'avisos y vacantes');
  await page.goto(`${base}/#/contenido`);
  await page.getByRole('link', { name: 'Ver tus avisos y vacantes' }).waitFor();
  assert.equal(await page.locator('a.cr-product', { hasText: 'Mi negocio' }).count(), 0, '«Mi negocio» no es un producto');
  checks.push('Una vacante se pide sin producto, dice lo que falta y queda en «Avisos y vacantes»');

  // Celular.
  await page.setViewportSize({ width: 390, height: 900 });
  await fits(page, 'entrada');
  await page.goto(`${base}/#/contenido/disenar?base=vacante`);
  await page.getByLabel('Puesto', { exact: true }).waitFor();
  await fits(page, 'pedir un diseño');
  await shot(page, '4-celular.png');
  checks.push('En el celular (390 px) cabe sin desbordarse');

  assert.deepEqual(errors, [], 'sin errores en la página');
  process.stdout.write(JSON.stringify({ checks, errors }, null, 2) + '\n');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
