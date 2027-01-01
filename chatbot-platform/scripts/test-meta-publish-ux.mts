/**
 * Prueba en navegador de publicar directo en Facebook e Instagram: la tarjeta del superadministrador, elegir las páginas al
 * volver de Facebook, la red marcada como directa y el aviso cuando falla; accesibilidad (axe).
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
const name = 'meta_publish_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

const { createHarness, pool } = await import('../test/harness.js');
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
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  // Facebook regresa con el código; la cookie es de https://bot.test, así que el regreso se pide con ella a mano.
  let back = '';
  await context.route('**/dialog/oauth?**', async (r) => {
    const state = new URL(r.request().url()).searchParams.get('state')!;
    const nonce = (await context.cookies(`${base}/meta/publish/callback`)).find((c) => c.name === 'meta_publish_nonce')?.value ?? '';
    const res = await h.app.inject({ method: 'GET', url: `/meta/publish/callback?code=ok&state=${state}`, headers: { cookie: `meta_publish_nonce=${nonce}` } });
    back = String(res.headers.location).replace('https://bot.test', base);
    await r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Facebook</p>' });
  });

  await page.goto(`${base}/#/redes`);
  const connect = page.getByRole('button', { name: 'Conectar directo con Facebook' });
  await connect.waitFor();
  await axeClean(page, 'tarjeta para conectar');
  await shot(page, 'directo-conectar');
  await connect.click();
  await page.getByText('Facebook', { exact: true }).waitFor();
  assert.match(back, /directo=/);

  await page.goto(back);
  await page.getByRole('group', { name: 'Hotel Palmas' }).getByLabel('Página de Facebook').check();
  await page.getByLabel('Instagram @hotelpalmas').check();
  await axeClean(page, 'elegir páginas');
  await shot(page, 'directo-elegir');
  await page.getByRole('button', { name: 'Conectar lo elegido' }).click();
  await page.getByText('Publica directo, sin Zernio').first().waitFor();
  assert.equal(await page.getByText('Publica directo, sin Zernio').count(), 2);
  assert.match(page.url(), /#\/redes$/);
  await page.getByText('Facebook · Publica directo').waitFor();
  await shot(page, 'directo-conectado');

  await page.goto(`${base}/#/redes?directo_error=cancelado`);
  await page.getByRole('alert').filter({ hasText: 'Se canceló la conexión con Facebook' }).waitFor();

  await page.goto(`${base}/#/publicaciones/nueva`);
  await page.getByText('· directo').first().waitFor();
  await shot(page, 'directo-publicar');
  assert.deepEqual(errors, []);
  console.log('Publicar directo: conexión, elección de páginas y avisos correctos.');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
}
