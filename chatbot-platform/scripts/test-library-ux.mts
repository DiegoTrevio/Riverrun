/**
 * Prueba en navegador de «Tus piezas» sin el motor creativo: guardar una foto propia en Contenido y en Publicidad,
 * programarla desde ahí, ver en la pieza cuándo sale, filtrar y borrar; accesibilidad (axe) y celular.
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
const name = 'library_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

delete process.env.MOTOR_TOKEN;
const { createHarness, pool, zer } = await import('../test/harness.js');
const h = await createHarness();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const checks: string[] = [];
const errors: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

async function axeClean(page: import('playwright').Page, label: string) {
  await page.evaluate(axe);
  const v = await page.evaluate(async () => (await (window as any).axe.run(document.querySelector('main') ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
    .violations.filter((x: any) => ['serious', 'critical'].includes(x.impact)).map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.target.join(' ')).slice(0, 3).join(', ')}`));
  assert.deepEqual(v, [], label);
}

try {
  await h.createBot({});
  await pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, platform, username, display_name) VALUES ($1, 'ux_facebook', 'facebook', 'hotelpalmas', 'Hotel Palmas')`, [h.accountId]);
  zer.accounts.set('ux_facebook', { _id: 'ux_facebook', platform: 'facebook', profileId: 'p', username: 'hotelpalmas', displayName: 'Hotel Palmas', isActive: true });
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 2 });
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  /** Una foto de verdad (PNG) dibujada en el navegador, para que la captura se entienda. */
  const photo = async (color: string) => Buffer.from(await page.evaluate((c) => {
    const el = Object.assign(document.createElement('canvas'), { width: 600, height: 600 });
    const g = el.getContext('2d')!;
    const sky = g.createLinearGradient(0, 0, 0, 600); sky.addColorStop(0, '#fbe3c0'); sky.addColorStop(1, c);
    g.fillStyle = sky; g.fillRect(0, 0, 600, 600);
    g.fillStyle = '#ffffffcc'; g.beginPath(); g.arc(420, 180, 70, 0, 7); g.fill();
    g.fillStyle = '#2b3a42'; g.fillRect(0, 440, 600, 160);
    return el.toDataURL('image/png').split(',')[1];
  }, color), 'base64');

  for (const [section, label] of [['contenido', 'Contenido'], ['publicidad', 'Publicidad']] as const) {
    await page.goto(`${base}/#/${section}`);
    await page.getByRole('heading', { name: label, exact: true }).waitFor();
    await page.getByText('Crear fotos y videos con IA todavía no está activo', { exact: false }).waitFor();
    await page.getByText('Todavía no hay piezas.', { exact: false }).waitFor();
    await page.getByLabel('+ Subir foto o video').setInputFiles([
      { name: `alberca-${section}.png`, mimeType: 'image/png', buffer: await photo('#e58f65') },
      { name: `terraza-${section}.png`, mimeType: 'image/png', buffer: await photo('#4f8a8b') },
      { name: 'notas.png', mimeType: 'image/png', buffer: Buffer.from('esto no es una foto') },
    ]);
    await page.getByText('2 piezas guardadas').waitFor();
    await page.getByRole('alert').filter({ hasText: 'notas.png' }).getByText(/Formato no válido/).waitFor(); // dice cuál faltó

    // «Programar» trae la pieza, deja elegida la fecha y regresa al apartado.
    await page.getByRole('link', { name: `Programar: alberca-${section}.png` }).click();
    await page.getByRole('heading', { name: 'Nueva publicación' }).waitFor();
    assert.ok(await page.getByRole('radio', { name: 'Programar' }).isChecked(), 'llega con «Programar» elegido');
    await page.getByRole('button', { name: /^Quitar / }).waitFor(); // la pieza ya está puesta
    await page.getByLabel('Texto', { exact: true }).fill('Este fin de semana, la alberca es tuya.');
    await page.getByLabel(/^Hora/).fill('18:30');
    await page.getByRole('button', { name: 'Programar', exact: true }).click();
    await page.getByRole('heading', { name: label, exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, `#/${section}`);
    await page.getByRole('link', { name: /^Programada .*6:30|^Programada .*18:30/ }).waitFor();
    await axeClean(page, `${section} con piezas`);
    if (process.env.LIBRARY_UX_SHOTS) await page.screenshot({ path: `${process.env.LIBRARY_UX_SHOTS}/${section}.png`, fullPage: true });

    await page.getByRole('button', { name: 'Programadas', exact: true }).click();
    assert.equal(await page.locator('.cr-piece').count(), 1);
    await page.getByRole('button', { name: 'Sin programar', exact: true }).click();
    await page.getByText(`terraza-${section}.png`).waitFor();
    assert.equal(await page.locator('.cr-piece').count(), 1);
    checks.push(`${label} sin motor: se guardan piezas propias, se programa una y se ve cuándo sale; los filtros las separan`);
  }

  await page.getByRole('button', { name: 'Borrar terraza-publicidad.png' }).click();
  await page.locator('dialog').getByRole('button', { name: 'Borrar' }).click();
  await page.getByText('No hay piezas así.').waitFor();
  const rows = (await pool.query(`SELECT status, count(*)::int AS n FROM social_publications WHERE account_id = $1 GROUP BY status`, [h.accountId])).rows;
  assert.deepEqual(rows, [{ status: 'programada', n: 2 }]);
  checks.push('Borrar una pieza la quita y no toca lo programado');

  // Lo que la red canceló vuelve a borrador con su fecha: se dice que no va a salir y «Editar» abre en «Programar», no en «Publicar ahora».
  await pool.query(`UPDATE social_publications SET status = 'borrador', error = 'La red canceló esta publicación antes de que saliera.' WHERE id = (SELECT id FROM social_publications WHERE account_id = $1 LIMIT 1)`, [h.accountId]);
  await page.goto(`${base}/#/publicaciones`);
  const draft = page.locator('.social-publication').filter({ hasText: 'La red canceló esta publicación' });
  await draft.getByText('no saldrá a esa hora hasta que la programes', { exact: false }).waitFor();
  await axeClean(page, 'publicaciones con un borrador con fecha');
  await draft.getByRole('link', { name: 'Editar' }).click();
  await page.getByRole('heading', { name: 'Editar publicación' }).waitFor();
  assert.ok(await page.getByRole('radio', { name: 'Programar' }).isChecked(), 'abre en «Programar»');
  assert.equal(await page.getByLabel(/^Hora/).inputValue(), '18:30');
  await page.getByRole('button', { name: 'Programar', exact: true }).click();
  await page.getByRole('heading', { name: 'Publicaciones', exact: true }).waitFor();
  await draft.waitFor({ state: 'detached' });
  checks.push('Un borrador con fecha avisa que no va a salir y se vuelve a programar a su misma hora');

  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${base}/#/contenido`);
  await page.getByText('alberca-contenido.png').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'sin desbordamiento a 390 px');
  if (process.env.LIBRARY_UX_SHOTS) await page.screenshot({ path: `${process.env.LIBRARY_UX_SHOTS}/celular.png`, fullPage: true });
  checks.push('En el celular (390 px) cabe sin desbordarse');

  // Con más piezas de las que caben, «Ver más piezas» enseña las que faltan y luego se quita.
  await pool.query(`INSERT INTO creative_assets (id, account_id, kind, platform, format, motor_output_id, motor_path, file_path, sha256, bytes, meta)
    SELECT u.id, a.account_id, a.kind, a.platform, a.format, 'manual-' || u.id, a.motor_path, a.file_path, a.sha256, a.bytes, a.meta
      FROM (SELECT * FROM creative_assets WHERE account_id = $1 AND meta->>'section' = 'creative' LIMIT 1) a,
           (SELECT gen_random_uuid() AS id FROM generate_series(1, 30)) u`, [h.accountId]);
  await page.reload();
  const more = page.getByRole('button', { name: 'Ver más piezas' });
  await more.waitFor();
  const firstPage = await page.locator('.cr-piece').count();
  await more.click();
  await page.waitForFunction((n) => document.querySelectorAll('.cr-piece').length > n, firstPage);
  while (await more.count()) await more.click();
  assert.equal(await page.locator('.cr-piece').count(), 32);
  checks.push('Con muchas piezas, «Ver más piezas» las enseña todas');

  assert.deepEqual(errors, [], 'sin errores de JavaScript en la página');
  process.stdout.write(JSON.stringify({ checks, errors }, null, 2) + '\n');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
