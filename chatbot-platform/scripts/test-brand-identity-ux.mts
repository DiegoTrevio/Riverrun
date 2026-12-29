/**
 * Prueba en navegador del alta a partir de la página web del negocio: pegar la dirección, revisar logo, colores, trato y
 * contacto, crear el agente, y cambiar la identidad después en Ajustes; accesibilidad (axe) y celular. Las páginas son
 * de mentira (test/site-fixtures.ts) y la IA es la simulada de las pruebas.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import pg from 'pg';
import { chromium } from 'playwright';

import './ux-locale.mts'; // el panel en español (el navegador de pruebas viene en inglés)
const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://chatbot:chatbot@127.0.0.1:5433/chatbot_test');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Solo PostgreSQL local');
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const name = 'identity_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

const { createHarness, pool } = await import('../test/harness.js');
const { png, serveSites } = await import('../test/site-fixtures.js');
const { config } = await import('../src/config.js');
const site = await serveSites();
const h = await createHarness();
config.allowPrivateWebhooks = true; // las páginas de mentira viven en esta máquina
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const checks: string[] = [];
const errors: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
/** Con IDENTITY_SHOTS=carpeta se guardan capturas. */
const shots = process.env.IDENTITY_SHOTS ?? '';
const shot = async (page: import('playwright').Page, name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); } };
const fits = async (page: import('playwright').Page, label: string) => {
  const wide = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).slice(0, 6).map((e) => `${e.tagName}.${e.className}`));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${label}: sin desbordamiento: ${wide.join(', ')}`);
};
const answer = (over: Record<string, unknown> = {}) => JSON.stringify({ description: 'Clínica dental familiar en Monterrey.', catalog: 'Limpieza dental — $600\nOrtodoncia — desde $15,000', hours: 'Lunes a viernes de 9 a 7', location: 'Av. Juárez 123, Monterrey', faq: '', other: '', formality: 'usted', tone: ['cercano'], words: [], business_type: '', ...over });

async function axeClean(page: import('playwright').Page, label: string) {
  await page.evaluate(axe);
  const v = await page.evaluate(async () => (await (window as any).axe.run(document.querySelector('main') ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
    .violations.filter((x: any) => ['serious', 'critical'].includes(x.impact)).map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.target.join(' ')).slice(0, 3).join(', ')}`));
  assert.deepEqual(v, [], label);
}

try {
  const account = await h.addAccount({ name: 'Clínica Sonrisa', admin: { email: 'dueno@sonrisa.test', password: 'Pz-106-Qx-306-Kv' } });
  const owner = await h.loginAs('dueno@sonrisa.test', 'Pz-106-Qx-306-Kv');
  h.setScript(() => answer());
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: shots ? 2 : 1 });
  const ix = owner.cookie.indexOf('=');
  await context.addCookies([{ name: owner.cookie.slice(0, ix), value: owner.cookie.slice(ix + 1), url: base }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const brand = async () => (await owner('GET', '/api/brand-identity')).json();

  // 1. Una empresa nueva pega su página: sale lo que vende y su identidad, y todo queda guardado al crear el agente.
  await page.goto(`${base}/#/agentes/nuevo`);
  await page.getByLabel('Dirección de tu página', { exact: true }).fill(`${site.base}/wordpress/`);
  await axeClean(page, 'asistente, pantalla 1');
  await shot(page, '1-pega-tu-pagina');
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByRole('heading', { name: 'Tu identidad', exact: true }).waitFor();
  await page.getByAltText('Logo de tu negocio').waitFor();
  assert.equal(await page.getByLabel('Color principal', { exact: true }).inputValue(), '#7a1fa2');
  assert.equal(await page.getByLabel('Color de acento', { exact: true }).inputValue(), '#ffb300');
  await page.getByText('Revisar cómo hablas y tus datos de contacto').click();
  assert.equal(await page.getByRole('textbox', { name: 'Correo', exact: true }).inputValue(), 'hola@sonrisa.mx');
  await page.getByText('Personalizar (opcional)').click();
  assert.equal(await page.locator('details', { hasText: 'Personalizar (opcional)' }).getByLabel('Trato', { exact: true }).inputValue(), 'usted', 'el agente trata a los clientes como la página');
  assert.match(await page.getByLabel('Dirección o zona del negocio (opcional)').inputValue(), /Av\. Juárez 123/);
  await page.getByText('Personalizar (opcional)').click();
  await axeClean(page, 'asistente, pantalla 2');
  await shot(page, '2-revisa-tu-identidad');
  assert.deepEqual((await brand()).profile, {}, 'nada se guarda antes de crear el agente');
  // Un correo mal escrito se avisa y no se pierde nada.
  await page.getByRole('textbox', { name: 'Correo', exact: true }).fill('hola@');
  await page.getByRole('button', { name: 'Crear mi agente' }).click();
  await page.getByText('Revisa el correo: no parece una dirección completa.').waitFor();
  await page.getByRole('textbox', { name: 'Correo', exact: true }).fill('citas@sonrisa.mx');
  await page.getByRole('button', { name: 'Crear mi agente' }).click();
  await page.waitForURL(/#\/bot\/[0-9a-f-]+\/empezar$/);
  let saved = await brand();
  assert.deepEqual([saved.profile.colors.primary.toLowerCase(), saved.profile.contact.email, saved.has_logo], ['#7a1fa2', 'citas@sonrisa.mx', true]);
  assert.equal((await owner('GET', '/api/brand-identity/logo')).headers['content-type'], 'image/png', 'el SVG se guardó como PNG');
  const bot = (await pool.query(`SELECT * FROM chatbots WHERE account_id = $1`, [account.id])).rows[0];
  assert.match(JSON.stringify(bot), /usted/i);
  checks.push('Con solo pegar su página, la empresa revisa su logo, colores, trato y contacto, y quedan guardados al crear su agente');

  // 2. Otro agente: la identidad que ya tenía no se reemplaza sin pedirlo.
  await page.goto(`${base}/#/agentes/nuevo`);
  await page.getByLabel('Dirección de tu página', { exact: true }).fill(`${site.base}/shopify/`);
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByText('Tu negocio ya tiene una identidad guardada.', { exact: false }).waitFor();
  assert.equal(await page.getByLabel('Usar este logo, colores y datos').isChecked(), false);
  checks.push('Con un segundo agente, la identidad guardada se respeta salvo que se pida reemplazarla');

  // 3. Página hecha con JavaScript: no se queda atorada; toma logo y color y pide escribir lo demás.
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${base}/#/agentes/nuevo`); await page.reload();
  await page.getByLabel('Dirección de tu página', { exact: true }).fill(`${site.base}/javascript/`);
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByText('Ya tomamos tu logo y tus colores.', { exact: false }).waitFor();
  await page.getByLabel('Tu información').fill('Estudio Norte: fotografía de producto desde $1,500 por sesión, en Monterrey.');
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByRole('heading', { name: 'Tu identidad', exact: true }).waitFor();
  await page.getByAltText('Logo de tu negocio').waitFor({ state: 'attached' });
  // Con algo ya aprendido, una página sin información no lo borra.
  await page.goto(`${base}/#/agentes/nuevo`);
  await page.getByText('Mi página web', { exact: true }).click();
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.waitForURL('**/#/agentes/nuevo?paso=2');
  await page.getByText('Seguimos con lo que ya había aprendido.', { exact: false }).waitFor();
  await page.getByText('Revisar o corregir lo que aprendió').click();
  assert.match(await page.getByLabel('Productos o servicios con precios', { exact: true }).inputValue(), /Limpieza dental/, 'lo aprendido sigue ahí');
  checks.push('Una página sin texto (hecha con JavaScript) entrega logo y color, y el asistente pide escribir lo demás');

  // 4. Una dirección que no abre se explica y se puede seguir.
  await page.goto(`${base}/#/agentes/nuevo`);
  await page.getByText('Mi página web', { exact: true }).click();
  await page.getByLabel('Dirección de tu página', { exact: true }).fill(`${site.base}/no-existe`);
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByText(/elige «Lo escribo yo»/).waitFor();
  assert.ok(await page.getByRole('button', { name: 'Siguiente →' }).isEnabled());
  checks.push('Una dirección que no abre se explica y ofrece otra forma de seguir');

  // 5. Ajustes → Identidad: leer otra página propone, y nada cambia hasta guardar; el logo blanco se ve.
  await page.goto(`${base}/#/ajustes`);
  await page.locator('main').getByRole('link', { name: /Identidad/ }).first().click();
  await page.getByRole('heading', { name: 'Identidad de tu negocio' }).waitFor();
  assert.equal(await page.getByLabel('Color principal', { exact: true }).inputValue(), '#7a1fa2');
  await page.getByAltText('Logo de tu negocio').evaluate((img: HTMLImageElement) => img.decode());
  await page.getByLabel('Lineamientos', { exact: true }).fill('Siempre fondos claros. Nunca personas.');
  await axeClean(page, 'Identidad');
  await shot(page, '3-ajustes-identidad');
  await page.getByLabel('Dirección de tu página', { exact: true }).fill(`${site.base}/casera/`);
  await page.getByRole('button', { name: 'Leer mi página' }).click();
  await page.getByText('Leímos tu página. Revisa lo que encontramos y guárdalo.').waitFor();
  assert.equal(await page.getByLabel('Color principal', { exact: true }).inputValue(), '#123c69');
  assert.equal(await page.getByRole('textbox', { name: 'Correo', exact: true }).inputValue(), 'citas@sonrisa.mx', 'lo que la página no dice se conserva');
  const corner = await page.getByAltText('Logo de tu negocio').evaluate(async (img: HTMLImageElement) => { await img.decode(); const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; const x = c.getContext('2d')!; x.drawImage(img, 0, 0); return [...x.getImageData(2, 2, 1, 1).data]; });
  assert.deepEqual(corner, [18, 60, 105, 255], 'un logo blanco se pone sobre el color de la marca');
  assert.equal((await brand()).profile.colors.primary.toLowerCase(), '#7a1fa2', 'leer no guarda');
  // Subir otro logo y guardar.
  await page.getByLabel('Archivo del logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: png(1200, 400, [200, 30, 60, 255]) });
  await page.getByRole('button', { name: 'Guardar identidad' }).click();
  await page.getByText('Identidad guardada').waitFor();
  saved = await brand();
  assert.equal(saved.profile.colors.primary.toLowerCase(), '#123c69');
  assert.equal((await owner('GET', '/api/brand-identity/logo')).rawPayload.readUInt32BE(16), 512, 'un logo grande se reduce');
  await page.getByRole('button', { name: 'Quitar logo' }).click();
  await page.getByRole('button', { name: 'Guardar identidad' }).click();
  await page.getByText('Sin logo').waitFor();
  for (let i = 0; i < 50 && (await brand()).has_logo; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await brand()).has_logo, false);
  checks.push('En Ajustes, Identidad se lee de la página, se corrige, se guarda y se cambia o quita el logo');

  // 6. Celular.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/#/identidad`); await page.reload();
  await page.getByRole('heading', { name: 'Identidad de tu negocio' }).waitFor();
  await fits(page, 'Identidad');
  await page.goto(`${base}/#/agentes/nuevo`);
  await page.getByLabel('Dirección de tu página', { exact: true }).fill(`${site.base}/wordpress/`);
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByRole('heading', { name: 'Tu identidad', exact: true }).waitFor();
  await page.getByLabel('Usar este logo, colores y datos').check();
  await fits(page, 'asistente');
  await axeClean(page, 'asistente en celular');
  await shot(page, '4-celular');
  checks.push('En el celular (390 px) el asistente y la pantalla de Identidad caben sin desbordarse');

  assert.deepEqual(errors, [], 'sin errores de JavaScript en la página');
  process.stdout.write(JSON.stringify({ checks, errors }, null, 2) + '\n');
} finally {
  await browser?.close();
  site.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
