/**
 * Prueba en navegador de la conexión de WhatsApp oficial: la ventana del panel (agente que contesta y app del celular),
 * el enlace para el cliente que crea el administrador y la página que ve el cliente en su celular; accesibilidad (axe).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import pg from 'pg';
import { chromium, type Page } from 'playwright';

import './ux-locale.mts'; // el panel en español (el navegador de pruebas viene en inglés)
const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://chatbot:chatbot@127.0.0.1:5433/chatbot_test');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Solo PostgreSQL local');
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const name = 'whatsapp_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

const { createHarness, ext, pool } = await import('../test/harness.js');
const h = await createHarness();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const errors: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.env.UX_SHOTS_DIR;
const shot = async (page: Page, file: string) => { if (shots) await page.screenshot({ path: `${shots}/${file}.png`, fullPage: true }); };

async function axeClean(page: Page, label: string) {
  await page.evaluate(axe);
  const v = await page.evaluate(async () => (await (window as any).axe.run(document.querySelector('dialog[open]') ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
    .violations.filter((x: any) => ['serious', 'critical'].includes(x.impact)).map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.target.join(' ')).slice(0, 3).join(', ')}`));
  assert.deepEqual(v, [], label);
}

try {
  await h.createBot({});
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 1100 }, deviceScaleFactor: 2 });
  await context.route('https://zernio.example/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Autoriza tu número</p>' }));
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));

  // Panel: con un solo agente, queda elegido; al continuar, la conexión lo lleva.
  await page.goto(`${base}/#/conexiones`);
  await page.locator('.social-network', { hasText: 'WhatsApp Business' }).click();
  const dialog = page.locator('dialog[open]');
  const agent = dialog.getByLabel('Contesta sus mensajes');
  assert.equal(await agent.inputValue(), h.botId);
  await axeClean(page, 'ventana para conectar WhatsApp');
  await shot(page, 'panel');
  await dialog.locator('input[name="wa-billing"]').check();
  await dialog.getByRole('button', { name: 'Continuar' }).click();
  await page.waitForURL(/zernio\.example/);
  const session = (await pool.query(`SELECT chatbot_id, options FROM zernio_connect_sessions WHERE kind = 'panel' ORDER BY expires_at DESC LIMIT 1`)).rows[0];
  assert.deepEqual([session.chatbot_id, session.options.onboarding], [h.botId, 'business_app']);

  // Motivo claro al volver sin conectar.
  const back = ext.requests.filter((r) => r.path.startsWith('/api/v1/connect/whatsapp')).pop()!.query.get('redirect_url')!;
  const ret = await h.app.inject({ method: 'GET', url: `${new URL(back).pathname}?error=whatsapp_error&platform=whatsapp` });
  await page.goto(`${base}/${String(ret.headers.location).split('/').pop()!.replace(/^/, '#/')}`);
  await page.getByRole('alert').filter({ hasText: 'Meta no aceptó el número' }).waitFor();

  // Administrador: enlace para el cliente con su agente elegido.
  await page.goto(`${base}/#/conexiones/negocios`);
  const box = page.locator('details', { has: page.locator('summary', { hasText: 'Enlace de conexión' }) }).first();
  await box.locator('summary').click();
  await box.getByLabel('Red', { exact: true }).selectOption('whatsapp');
  await box.locator(`option[value="${h.botId}"]`).waitFor({ state: 'attached' });
  assert.equal(await box.getByLabel('Contesta sus mensajes').inputValue(), h.botId);
  await box.getByRole('button', { name: 'Crear enlace' }).click();
  const link = await box.getByLabel('Enlace para el cliente').inputValue();
  assert.equal((await pool.query(`SELECT chatbot_id FROM zernio_connect_sessions WHERE kind = 'link'`)).rows[0].chatbot_id, h.botId);

  // Cliente: abre el enlace en su celular, sin sesión.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'es-MX' });
  await phone.route('https://zernio.example/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Autoriza tu número</p>' }));
  const cp = await phone.newPage();
  await cp.goto(`${base}${new URL(link).pathname}`);
  await axeClean(cp, 'página del enlace');
  assert.ok(await cp.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'cabe en el celular');
  await shot(cp, 'enlace-celular');
  await cp.getByLabel(/No, o es un número nuevo/).check();
  await cp.getByLabel(/Entiendo y acepto/).check();
  await cp.getByRole('button', { name: 'Aceptar y continuar' }).click();
  await cp.waitForURL(/zernio\.example/);
  assert.equal((await pool.query(`SELECT options FROM zernio_connect_sessions WHERE kind = 'link'`)).rows[0].options.onboarding, 'api');
  assert.deepEqual(errors, []);
  console.log('Conexión de WhatsApp OK');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
