/**
 * Prueba en navegador de Anuncios: conectar Google Ads desde el menú (autorizar en Zernio y volver), ver el gasto por
 * moneda sin mezclarlas, los problemas en español, filtrar campañas por red y estado; accesibilidad (axe) y celular sin
 * desbordamiento. Zernio es el simulado de las pruebas.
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
const name = 'ads_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

const { createHarness, ext, pool, zer } = await import('../test/harness.js');
const { syncAdConnection } = await import('../src/ads/ads.js');
const h = await createHarness();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const checks: string[] = [];
const errors: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.env.ADS_UX_SCREENSHOTS ?? '';
const day = (offset: number) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);

async function axeClean(page: import('playwright').Page, label: string) {
  await page.evaluate(axe);
  const v = await page.evaluate(async () => (await (window as any).axe.run(document.querySelector('main') ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
    .violations.filter((x: any) => ['serious', 'critical'].includes(x.impact)).map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.target.join(' ')).slice(0, 3).join(', ')}`));
  assert.deepEqual(v, [], label);
}

try {
  await h.createBot({});
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  // La página de autorización de Zernio (simulada) no existe: el navegador se queda ahí y la prueba vuelve sola.
  await context.route('https://zernio.example/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Autoriza en la red</p>' }));
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));

  // Menú, pantalla vacía y conectar Google Ads.
  await page.goto(`${base}/#/agentes`);
  await page.getByRole('link', { name: 'Anuncios', exact: true }).click();
  await page.getByRole('heading', { name: 'Anuncios', exact: true }).waitFor();
  await page.getByText('Todavía no conectas tus anuncios.', { exact: false }).waitFor();
  await axeClean(page, 'anuncios sin conectar');
  await page.getByLabel('Red de anuncios para conectar').selectOption('google');
  await page.getByRole('button', { name: 'Conectar', exact: true }).click();
  await page.waitForURL(/zernio\.example\/ads-auth\//);
  const q = [...ext.requests].reverse().find((x) => x.path === '/api/v1/connect/googleads/ads')!.query;
  const zid = 'ads_ux_google';
  zer.accounts.set(zid, { _id: zid, platform: 'googleads', profileId: q.get('profileId'), username: 'hotelpalmas', displayName: 'Hotel Palmas', isActive: true });
  // Zernio vuelve a la dirección pública de la instalación (https://bot.test en pruebas): se sigue en este servidor.
  const back = await h.app.inject({ method: 'GET', url: `/zernio/ads-return/${q.get('redirect_url')!.split('/').pop()}?connected=googleads&accountId=${zid}` });
  assert.match(String(back.headers.location), /#\/anuncios\?anuncios=ok$/);
  await page.goto(String(back.headers.location).replace('https://bot.test', base));
  await page.getByText('Listo: los anuncios de esa red quedaron conectados.', { exact: false }).waitFor();
  checks.push('Menú Anuncios, pantalla vacía sin fallas de accesibilidad y conectar Google Ads de ida y vuelta');

  // Cifras de dos redes con monedas distintas.
  const g = (await pool.query(`SELECT id FROM ad_connections WHERE zernio_account_id = $1`, [zid])).rows[0].id;
  zer.adAccounts.set(zid, [{ id: '123-456-7890', name: 'Palmas MX', currency: 'MXN' }]);
  zer.adCampaigns.set(zid, [[
    { platformCampaignId: 'g1', campaignName: 'Búsqueda hotel en Cancún', status: 'active', currency: 'MXN', budget: { amount: 500, type: 'daily' }, platformAdAccountName: 'Palmas MX', metrics: { spend: 1200.5, impressions: 40000, clicks: 900, conversions: 12, costPerConversion: 100.04 } },
    { platformCampaignId: 'g2', campaignName: 'Temporada baja', status: 'paused', currency: 'MXN', metrics: { spend: 0 } },
  ]]);
  zer.adTimeline.set(zid, [{ date: day(0), currency: 'MXN', adAccountId: '123-456-7890', spend: 100 }, { date: day(-3), currency: 'MXN', adAccountId: '123-456-7890', spend: 1100.5 }]);
  zer.adAlerts.set(zid, [{ id: 'a1', kind: 'ad_rejected', severity: 'error', entity: { level: 'ad', name: 'Anuncio suite' } }]);
  const m = (await pool.query(
    `INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'ads_ux_meta', 'meta', 'metaads', 'Palmas US') RETURNING id`, [h.accountId])).rows[0].id;
  zer.accounts.set('ads_ux_meta', { _id: 'ads_ux_meta', platform: 'metaads', profileId: q.get('profileId'), isActive: true });
  zer.adCampaigns.set('ads_ux_meta', [[{ platformCampaignId: 'm1', campaignName: 'Reels verano', status: 'active', currency: 'USD', metrics: { spend: 40, clicks: 70 } }]]);
  zer.adTimeline.set('ads_ux_meta', [{ date: day(0), currency: 'USD', adAccountId: 'act_1', spend: 40 }]);
  await syncAdConnection(g);
  await syncAdConnection(m);
  await page.goto(`${base}/#/anuncios`);
  await page.getByRole('heading', { name: 'Campañas', exact: true }).waitFor();
  const today = await page.locator('.stats-tile', { hasText: 'Gasto de hoy' }).textContent();
  assert.match(today!, /\$100\.00/);
  assert.match(today!, /US\$40\.00|USD\s?40\.00/);
  await page.getByText('La red rechazó un anuncio', { exact: false }).waitFor();
  await page.getByRole('cell', { name: /Búsqueda hotel en Cancún/ }).waitFor();
  assert.equal(await page.getByRole('cell', { name: /Temporada baja/ }).count(), 0, 'las pausadas no salen con el filtro «Activas»');
  await page.getByLabel('Estado', { exact: true }).selectOption('');
  await page.getByRole('cell', { name: /Temporada baja/ }).waitFor();
  await page.getByLabel('Red', { exact: true }).selectOption('meta');
  await page.getByRole('cell', { name: /Reels verano/ }).waitFor();
  assert.equal(await page.getByRole('cell', { name: /Búsqueda hotel/ }).count(), 0);
  await axeClean(page, 'anuncios con cifras');
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.getByLabel('Red', { exact: true }).selectOption(''); await page.screenshot({ path: path.join(shots, 'anuncios-escritorio.png'), fullPage: true }); }
  checks.push('Gasto de hoy por moneda (MXN y USD sin convertir), problemas en español y filtros de campañas por estado y red');

  // Celular: sin desbordamiento (la tabla se desplaza dentro de su caja).
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${base}/#/anuncios`);
  await page.getByRole('heading', { name: 'Campañas', exact: true }).waitFor();
  const wide = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && !e.closest('.table-scroll')).slice(0, 6).map((e) => `${e.tagName}.${e.className}:${Math.round(e.getBoundingClientRect().right)}`));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `sin desbordamiento a 390 px: ${wide.join(', ')}`);
  if (shots) await page.screenshot({ path: path.join(shots, 'anuncios-celular.png'), fullPage: true });
  checks.push('En el celular (390 px) la pantalla de Anuncios cabe sin desbordarse');

  // Actualizar y Desconectar desde la conexión (vuelve a escritorio).
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/#/anuncios`);
  const metaRow = page.locator('li.social-account', { hasText: 'Palmas US' });
  await metaRow.getByRole('button', { name: 'Actualizar', exact: true }).click();
  await page.getByText('Actualizando: las cifras llegan en unos segundos').waitFor();
  await metaRow.getByRole('button', { name: 'Desconectar', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Desconectar', exact: true }).click();
  await page.getByText('Desconectado', { exact: true }).waitFor();
  await page.locator('li.social-account', { hasText: 'Palmas US' }).waitFor({ state: 'detached' });
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ad_connections WHERE id = $1`, [m])).rows[0].n, 0);
  checks.push('Actualizar una conexión y desconectarla (con confirmación) desde la pantalla');

  // Actividad: lo que pasó con los anuncios (conectar Google, desconectar Meta), lo que está en curso, filtros y «Ver más».
  await pool.query(`INSERT INTO ad_events (account_id, network, kind, campaign_id, name, before, after, created_at)
    SELECT $1, 'google', 'status', 'g' || n, 'Campaña vieja ' || n, 'active', 'paused', now() - make_interval(days => 2, mins => n) FROM generate_series(1, 55) n`, [h.accountId]);
  await pool.query(`INSERT INTO ad_events (account_id, network, kind, campaign_id, name, before, after, created_at) VALUES ($1, 'google', 'status', 'gx', 'Búsqueda hotel en Cancún', 'active', 'rejected', now() - interval '5 minutes')`, [h.accountId]);
  await page.goto(`${base}/#/agentes`);
  await page.getByRole('link', { name: 'Actividad', exact: true }).click();
  await page.getByRole('heading', { name: 'Actividad', exact: true }).waitFor();
  await page.getByText('Se conectaron los anuncios de Google Ads').waitFor();
  await page.getByText('Se desconectaron los anuncios de Meta (Facebook e Instagram)').waitFor();
  await page.getByText('Búsqueda hotel en Cancún: pasó de Activa a Rechazada').waitFor();
  await page.getByText(/Gasto en anuncios del día: .*\$100\.00/).first().waitFor();
  await axeClean(page, 'actividad');
  await page.getByLabel('Tipo', { exact: true }).selectOption('publicaciones');
  await page.getByText('Todavía no hay actividad con estos filtros.').waitFor();
  assert.match(page.url(), /#\/actividad\?tipo=publicaciones$/);
  await page.getByLabel('Tipo', { exact: true }).selectOption('anuncios');
  await page.getByText('Búsqueda hotel en Cancún: pasó de Activa a Rechazada').waitFor();
  const before = await page.locator('.activity-item').count();
  await page.getByRole('button', { name: 'Ver más', exact: true }).click();
  await page.waitForFunction((n) => document.querySelectorAll('.activity-item').length > n, before);
  if (shots) await page.screenshot({ path: path.join(shots, 'actividad-escritorio.png'), fullPage: false });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${base}/#/actividad`);
  await page.getByRole('heading', { name: 'En curso ahora', exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Actividad sin desbordamiento a 390 px');
  if (shots) await page.screenshot({ path: path.join(shots, 'actividad-celular.png'), fullPage: false });
  checks.push('Actividad: conectar y desconectar con quién lo hizo, campaña rechazada, gasto del día, filtro por tipo, «Ver más» y celular');

  // Panorama: una unidad vendida que sigue anunciada; se ve, se pausa ahí mismo y deja de salir.
  const item = (await pool.query(`INSERT INTO price_items (account_id, code, name, price_mode, price_min, status, location, status_changed_at) VALUES ($1, 'UX1', 'Casa Olivos', 'exact', 250000000, 'sold', 'Centro', now()) RETURNING id`, [h.accountId])).rows[0].id;
  const product = (await pool.query(`INSERT INTO creative_products (account_id, title, price, currency, source, source_ref) VALUES ($1, 'Casa Olivos', '$2,500,000.00 MXN', 'MXN', 'inventario', $2) RETURNING id`, [h.accountId, item])).rows[0].id;
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key) VALUES ($1, $2, 'anuncios', 'done', 'ux-panorama-1') RETURNING id`, [h.accountId, product])).rows[0].id;
  const piece = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, 'image', 'ux-pano', 'x/creativo/p.png', $4, 10) RETURNING id`, [h.accountId, job, product, 'a'.repeat(64)])).rows[0].id;
  zer.accounts.set('ads_ux_pano', { _id: 'ads_ux_pano', platform: 'metaads', profileId: q.get('profileId'), isActive: true });
  const panoConn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'ads_ux_pano', 'meta', 'metaads', 'Palmas') RETURNING id`, [h.accountId])).rows[0].id;
  await pool.query(`INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, asset_id, name, body, daily_budget, status, version, checked_version, platform_campaign_id, platform_ad_id, launched_at)
    VALUES ($1, $2, 'act_1', $3, 'Casa en el centro', 'Escríbenos', 100, 'launched', 1, 1, 'camp_ux_pano', 'ad_ux_pano', now())`, [h.accountId, panoConn, piece]);
  await pool.query(`INSERT INTO social_publications (account_id, status, text) VALUES ($1, 'borrador', 'Idea para enero')`, [h.accountId]);
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.goto(`${base}/#/agentes`);
  await page.getByRole('link', { name: 'Panorama', exact: true }).click();
  await page.getByRole('heading', { name: 'Panorama', exact: true }).waitFor();
  await page.getByText('Un anuncio sigue gastando en «Casa Olivos», que ya se vendió').waitFor();
  await page.getByText('1 borrador de publicación').waitFor();
  await page.getByRole('row', { name: /Casa Olivos.*Vendida/ }).waitFor();
  await axeClean(page, 'panorama');
  if (shots) await page.screenshot({ path: path.join(shots, 'panorama-escritorio.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Panorama sin desbordamiento a 390 px');
  if (shots) await page.screenshot({ path: path.join(shots, 'panorama-celular.png'), fullPage: true });
  await page.getByRole('button', { name: 'Pausar anuncio: Casa en el centro' }).click();
  await page.getByText('Todo cuadra:', { exact: false }).waitFor();
  assert.equal((await pool.query(`SELECT status FROM ad_whatsapp_drafts WHERE platform_ad_id = 'ad_ux_pano'`)).rows[0].status, 'paused');
  checks.push('Panorama: anuncio de una unidad vendida, pendientes, recorrido del producto, pausar desde ahí y celular');

  // Campaña de redes: de un objetivo a varios borradores, confirmar un dato que no es del negocio, foto de Publicidad y programar.
  await page.setViewportSize({ width: 1366, height: 1000 });
  for (const platform of ['linkedin', 'instagram']) {
    await pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, platform, username, display_name) VALUES ($1, $2, $3, 'hotelpalmas', 'Hotel Palmas')`, [h.accountId, `ux_${platform}`, platform]);
    zer.accounts.set(`ux_${platform}`, { _id: `ux_${platform}`, platform, profileId: 'p', username: 'hotelpalmas', displayName: 'Hotel Palmas', isActive: true });
  }
  h.setScript((req: any) => (req.json_schema?.name === 'campaign_guidelines'
    ? JSON.stringify({ posts: [1, 2, 3].map((number) => ({ number, problems: number === 1 ? ['No habla de la terraza'] : [] })) })
    : JSON.stringify({ posts: [...String(req.messages.at(-1).content).matchAll(/^(\d+)\. /gm)].map((m) => ({
    number: Number(m[1]), text: m[1] === '2' ? 'Reserva la suite hoy por $1,999 MXN.' : m[1] === '3' ? `${'Despierta frente al mar y desayuna sin prisa. '.repeat(8)}Aparta tu fecha.` : 'Despierta frente al mar en nuestra suite. Escríbenos y aparta tu fecha.', short_text: 'Despierta frente al mar.', title: 'La suite', visual: 'La suite al amanecer, con la ventana abierta' })) })));
  // Desde «Campañas» del menú: una sola pregunta obligatoria; las redes ya vienen elegidas.
  await page.goto(`${base}/#/agentes`);
  await page.getByRole('link', { name: 'Campañas', exact: true }).click();
  await page.getByRole('heading', { name: 'Publicar en mis redes' }).waitFor();
  await axeClean(page, 'campañas');
  if (shots) await page.screenshot({ path: path.join(shots, 'campanas-escritorio.png'), fullPage: true });
  await page.getByRole('link', { name: 'Crear campaña' }).click();
  await page.getByLabel('¿Qué quieres lograr?').fill('Que más familias reserven la suite');
  assert.equal(await page.getByLabel(/LinkedIn/).isChecked(), true, 'las redes conectadas vienen elegidas');
  await page.getByLabel(/Instagram/).uncheck();
  await page.getByText(/^6 publicaciones, del /).waitFor();
  // Una fecha a medias no rompe la pantalla.
  await page.getByText('Cambiar fechas, hora, cantidad, indicaciones o nombre').click();
  await page.getByLabel('Indicaciones para esta campaña (opcional)').fill('Habla de la terraza en todas');
  await page.getByLabel('Empieza', { exact: true }).fill('');
  await page.getByText('Elige las fechas.').waitFor();
  await page.getByRole('button', { name: '1 semana' }).click();
  await page.getByText(/^3 publicaciones, del /).waitFor();
  await axeClean(page, 'campaña nueva');
  if (shots) await page.screenshot({ path: path.join(shots, 'campana-nueva.png'), fullPage: true });
  await page.getByRole('button', { name: 'Armar campaña' }).click();
  await page.getByText('Puede que no siga tus lineamientos.', { exact: false }).waitFor();
  await page.getByText('Estos datos no están en la información de tu negocio.', { exact: false }).waitFor();
  // Lo que se aprueba se lee completo, también lo que pasa de 280 letras.
  assert.ok(await page.getByText(/Despierta frente al mar y desayuna.*Aparta tu fecha\.$/).isVisible(), 'texto completo en la campaña');
  await axeClean(page, 'campaña');
  if (shots) await page.screenshot({ path: path.join(shots, 'campana-escritorio.png'), fullPage: true });
  await page.getByRole('button', { name: 'Usarla así' }).click();
  await page.getByRole('button', { name: 'Programar las 2 listas' }).waitFor();
  await page.getByRole('button', { name: 'Son correctos' }).click();
  await page.getByRole('button', { name: 'Programar las 3 listas' }).waitFor();
  // Editar un borrador de la campaña: se guarda sin publicar y regresa a la campaña.
  await page.locator('.social-publication').first().getByRole('link', { name: 'Editar' }).click();
  // La lista también muestra ideas: primero se espera a que abra el editor.
  await page.getByText('Elegir de Contenido o Publicidad').waitFor();
  await page.getByText('Idea para la foto o el video:', { exact: false }).waitFor();
  await page.getByText('Elegir de Contenido o Publicidad').click();
  await page.getByRole('group', { name: 'Piezas de Contenido y Publicidad' }).getByRole('button', { name: 'Foto 1' }).waitFor(); // la pieza que creó el paso de Panorama
  // Su fecha se puede cambiar sin programarla.
  const nextDay = new Date(Date.parse(`${await page.getByLabel('Fecha', { exact: true }).inputValue()}T12:00:00Z`) + 86400_000).toISOString().slice(0, 10);
  await page.getByLabel('Fecha', { exact: true }).fill(nextDay);
  await page.getByRole('button', { name: 'Guardar borrador' }).click();
  await page.getByRole('button', { name: 'Programar las 3 listas' }).waitFor();
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_publications WHERE status = 'borrador' AND campaign_id IS NOT NULL AND to_char(scheduled_for AT TIME ZONE timezone, 'YYYY-MM-DD') = $1`, [nextDay])).rows[0].n, 1, 'cambió su fecha y sigue en borrador');
  // Con fotos y una red con su propio texto se ve lo que sale en cada una. Se programa una sola y luego el resto.
  await pool.query(`UPDATE social_publications SET media = $2 WHERE account_id = $1 AND campaign_id IS NOT NULL AND text LIKE 'Reserva%'`, [h.accountId, JSON.stringify([{ url: 'https://media.zernio.test/suite.png', type: 'image', name: 'suite.png' }, { url: 'https://media.zernio.test/suite.mp4', type: 'video', name: 'suite.mp4' }])]);
  await pool.query(`INSERT INTO social_publication_targets (publication_id, account_id, social_account_id, zernio_account_id, platform, username, text_override)
    SELECT p.id, p.account_id, s.id, s.zernio_account_id, s.platform, s.username, 'Solo para Instagram: la suite te espera.' FROM social_publications p JOIN social_accounts s ON s.account_id = p.account_id AND s.platform = 'instagram'
     WHERE p.account_id = $1 AND p.campaign_id IS NOT NULL AND p.text LIKE 'Reserva%'`, [h.accountId]);
  await page.reload();
  await page.getByText('Así sale en Instagram @hotelpalmas:').waitFor();
  await page.getByText('Solo para Instagram: la suite te espera.').waitFor();
  await page.getByRole('link', { name: 'Abrir el video' }).waitFor();
  await page.getByText('No se pudo mostrar la foto 1', { exact: false }).waitFor();
  await axeClean(page, 'campaña con fotos y texto por red');
  if (shots) await page.screenshot({ path: path.join(shots, 'campana-revision.png'), fullPage: true });
  // De vuelta como estaba: esos archivos no se subieron de verdad.
  await pool.query(`DELETE FROM social_publication_targets WHERE text_override LIKE 'Solo para Instagram%'`);
  await pool.query(`UPDATE social_publications SET media = '[]' WHERE account_id = $1 AND text LIKE 'Reserva%'`, [h.accountId]);
  await page.reload();
  await page.locator('.social-publication').first().getByRole('button', { name: 'Programar solo esta' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Programar', exact: true }).click();
  await page.getByRole('button', { name: 'Programar las 2 listas' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Programar', exact: true }).click();
  await page.getByRole('button', { name: 'Programar las 2 listas' }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Detener campaña' }).waitFor();
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_publications WHERE status = 'programada' AND campaign_id IS NOT NULL`)).rows[0].n, 3);
  await page.setViewportSize({ width: 390, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Campaña sin desbordamiento a 390 px');
  if (shots) await page.screenshot({ path: path.join(shots, 'campana-celular.png'), fullPage: true });
  checks.push('Campaña de redes: armar, confirmar un dato, aceptar una que no sigue los lineamientos, ver completo lo que sale en cada red, editar sin publicar, programar una o todas y celular');

  // Un anuncio listo para publicar se lee completo antes de pagarlo.
  const longAd = `${'Casa con jardín y terraza en el centro. '.repeat(5)}Agenda tu visita.`;
  await pool.query(`INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, headline, body, daily_budget, status, version, checked_version, welcome_text) VALUES ($1, $2, 'act_1', 'Visita la casa', 'Conoce Casa Olivos', $3, 100, 'checked', 1, 1, 'Hola, ¿qué día te queda bien?')`, [h.accountId, panoConn, longAd]);
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.goto(`${base}/#/anuncios?tab=whatsapp`);
  await page.getByText('Ver el anuncio completo').first().waitFor();
  await page.getByText(longAd, { exact: true }).waitFor();
  await page.getByText('Hola, ¿qué día te queda bien?').waitFor();
  await axeClean(page, 'anuncio completo');
  if (shots) await page.screenshot({ path: path.join(shots, 'anuncio-completo.png'), fullPage: true });
  checks.push('Anuncio a WhatsApp: se lee completo antes de publicarlo');

  // Uno que no se sabe si salió: ni publicar, ni editar, ni borrar; lo libera quien ya lo buscó en Meta.
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'unconfirmed', checked_version = NULL, error = 'No sabemos si el anuncio se publicó: puede estar activo y gastando.' WHERE name = 'Visita la casa'`);
  await page.reload();
  const doubt = page.locator('.social-account', { hasText: 'Visita la casa' });
  await doubt.getByText('Sin confirmar', { exact: true }).waitFor();
  for (const name of ['Publicar', 'Revisar', 'Editar', 'Borrar', 'Pausar']) assert.equal(await doubt.getByRole('button', { name, exact: true }).count(), 0, name);
  await axeClean(page, 'anuncio sin confirmar');
  if (shots) await page.screenshot({ path: path.join(shots, 'anuncio-sin-confirmar.png'), fullPage: true });
  await doubt.getByRole('button', { name: 'Sí se publicó' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sí, está publicado' }).click();
  await doubt.getByText('Publicado', { exact: true }).waitFor();
  assert.equal((await pool.query(`SELECT status FROM ad_whatsapp_drafts WHERE name = 'Visita la casa'`)).rows[0].status, 'launched');
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'unconfirmed' WHERE name = 'Visita la casa'`);
  await page.reload();
  await doubt.getByRole('button', { name: 'No se publicó' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Ya revisé, no está' }).click();
  await doubt.getByRole('button', { name: 'Editar' }).waitFor();
  assert.equal((await pool.query(`SELECT status FROM ad_whatsapp_drafts WHERE name = 'Visita la casa'`)).rows[0].status, 'failed');
  checks.push('Anuncio a WhatsApp sin confirmar: no deja publicar otro hasta decir si salió');

  // Anuncio a WhatsApp desde «Campañas»: sin cuenta publicitaria se dice qué falta; con ella, el formulario abre ya listo.
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.goto(`${base}/#/campanas`);
  await page.getByText('Meta ya está conectado y tus cuentas llegan en unos minutos.', { exact: false }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Crear anuncio' }).count(), 0);
  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_1', 'Palmas MX', 'MXN')`, [panoConn, h.accountId]);
  await page.reload();
  await page.getByRole('link', { name: 'Crear anuncio' }).click();
  await page.getByRole('heading', { name: 'Nuevo anuncio' }).waitFor();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.locator('.ad-studio input[type=file]').setInputFiles({ name: 'suite.png', mimeType: 'image/png', buffer: png });
  await page.getByText('Pieza subida').waitFor();
  await page.getByLabel('Título', { exact: true }).fill('Aparta tu suite');
  await page.getByLabel('Texto del anuncio').fill('Escríbenos y aparta tu fecha.');
  assert.equal(await page.getByLabel('Presupuesto diario').inputValue(), '100');
  await page.getByText(/son unos \$3,000\.00 al mes/).waitFor();
  await page.locator('.wa-preview-card', { hasText: 'Aparta tu suite' }).waitFor();
  assert.equal(await page.getByLabel('Cuenta publicitaria de Meta').count(), 0, 'con una sola cuenta no se pregunta');
  await page.getByText('Cambiar edades, mensaje inicial o nombre').click();
  await page.getByLabel('Códigos de país').waitFor({ state: 'hidden' });
  await page.getByLabel('País donde se muestra').selectOption('otros');
  await page.getByLabel('Códigos de país').waitFor();
  await page.getByLabel('País donde se muestra').selectOption('MX');
  await axeClean(page, 'anuncio nuevo');
  if (shots) await page.screenshot({ path: path.join(shots, 'anuncio-escritorio.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Anuncio nuevo sin desbordamiento a 390 px');
  await page.getByRole('button', { name: 'Guardar y revisar' }).click();
  await page.getByText('Meta lo aceptó.', { exact: false }).waitFor();
  const ad = (await pool.query(`SELECT name, status, countries, daily_budget::int AS budget FROM ad_whatsapp_drafts WHERE headline = 'Aparta tu suite'`)).rows;
  assert.deepEqual(ad, [{ name: 'Aparta tu suite', status: 'checked', countries: ['MX'], budget: 100 }]);
  await page.goto(`${base}/#/campanas`);
  await page.getByRole('link', { name: 'Aparta tu suite' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Campañas sin desbordamiento a 390 px');
  if (shots) await page.screenshot({ path: path.join(shots, 'campanas-celular.png'), fullPage: true });
  checks.push('Campañas: qué falta, crear un anuncio a WhatsApp con foto, revisarlo con Meta en un solo paso y celular');

  // Anuncio a una página web: pide la página, cambia la vista previa, lleva fecha final y categoría especial.
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.goto(`${base}/#/anuncios?tab=whatsapp&nuevo=1`);
  await page.getByRole('heading', { name: 'Nuevo anuncio' }).waitFor();
  assert.equal(await page.getByLabel('Página que se abre').isVisible(), false, 'a WhatsApp no se pide página');
  await page.getByLabel('¿Qué pasa cuando alguien toca el anuncio?').selectOption('web');
  await page.getByLabel('Título', { exact: true }).fill('Vacante de recepción');
  await page.getByLabel('Texto del anuncio').fill('Conoce la vacante y postúlate en línea.');
  await page.getByRole('button', { name: 'Guardar y revisar' }).click();
  await page.getByText('Escribe la dirección de la página que se abre', { exact: false }).waitFor();
  await page.getByLabel('Página que se abre').fill('hotelpalmas.mx/vacantes');
  await page.getByLabel('Texto del botón').selectOption('APPLY_NOW');
  await page.locator('.wa-preview-card', { hasText: 'hotelpalmas.mx' }).getByText('Postularme').waitFor();
  await page.getByLabel('Último día (opcional)').fill('2031-01-31');
  await page.getByText(/en total\. Lo pausas cuando quieras/).waitFor();
  await page.getByLabel('¿Anuncias empleo, vivienda o crédito?').selectOption('EMPLOYMENT');
  await page.getByText('Cambiar edades, mensaje inicial o nombre').click();
  await page.getByText('Meta no deja elegir edades', { exact: false }).waitFor();
  assert.equal(await page.locator('.ad-studio input[name=age_min]').isDisabled(), true);
  assert.equal(await page.getByLabel('Texto que el cliente ya trae escrito').isVisible(), false, 'una página web no abre un chat');
  await axeClean(page, 'anuncio a página web');
  if (shots) await page.screenshot({ path: path.join(shots, 'anuncio-web.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Anuncio a página web sin desbordamiento a 390 px');
  await page.getByRole('button', { name: 'Guardar y revisar' }).click();
  await page.getByText('Meta lo aceptó', { exact: false }).first().waitFor();
  const webAd = (await pool.query(`SELECT destination, link_url, cta, special_category, ends_on::text AS ends_on, age_min, age_max, status FROM ad_whatsapp_drafts WHERE headline = 'Vacante de recepción'`)).rows;
  assert.deepEqual(webAd, [{ destination: 'web', link_url: 'https://hotelpalmas.mx/vacantes', cta: 'APPLY_NOW', special_category: 'EMPLOYMENT', ends_on: '2031-01-31', age_min: 18, age_max: 65, status: 'checked' }]);
  const webRow = page.locator('.social-account', { hasText: 'Vacante de recepción' });
  await webRow.getByText('Último día: 31 de enero de 2031').waitFor();
  await webRow.getByText('https://hotelpalmas.mx/vacantes').waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, 'anuncio-web-celular.png'), fullPage: true });
  checks.push('Anuncio a una página web: pide la página, botón, último día y categoría especial, y Meta lo revisa');

  // La próxima publicación se lee en la hora del negocio aunque la computadora esté en otra zona horaria.
  await pool.query(`UPDATE accounts SET settings = settings || '{"timezone":"America/Tijuana"}' WHERE id = $1`, [h.accountId]);
  const campaignId = (await pool.query(`INSERT INTO social_campaigns (account_id, name, goal, starts_on, ends_on) VALUES ($1, 'Suites de enero', 'Vender', '2031-01-10', '2031-01-20') RETURNING id`, [h.accountId])).rows[0].id;
  // 10:30 de la mañana en Tijuana; en Tokio ya es el día siguiente.
  await pool.query(`INSERT INTO social_publications (account_id, campaign_id, status, text, scheduled_for) VALUES ($1, $2, 'programada', 'Aparta tu suite', '2031-01-15T18:30:00Z')`, [h.accountId, campaignId]);
  const abroad = await browser.newContext({ viewport: { width: 1366, height: 1000 }, timezoneId: 'Asia/Tokyo' });
  await abroad.addCookies(await context.cookies());
  await abroad.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const far = await abroad.newPage();
  far.on('pageerror', (e) => errors.push(e.message));
  await far.goto(`${base}/#/campanas`);
  const next = far.locator('.activity-item', { hasText: 'Suites de enero' }).getByText('Próxima publicación:', { exact: false });
  await next.waitFor();
  assert.match(await next.innerText(), /15\/0?1\/(20)?31,? 10:30/, 'la hora del negocio, no la de la computadora');
  await abroad.close();
  checks.push('Campañas: la próxima publicación sale en la hora del negocio desde una computadora en otra zona horaria');

  // Meta termina de actualizar mientras se escribe: la pantalla no se redibuja hasta que la persona acaba.
  await page.setViewportSize({ width: 1366, height: 1000 });
  const setSyncing = (on: boolean) => pool.query(`UPDATE ad_connections SET sync_started_at = CASE WHEN $2 THEN now() ELSE NULL END, synced_at = CASE WHEN $2 THEN NULL ELSE now() END WHERE id = $1`, [panoConn, on]);
  const adsPoll = () => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/ads' && r.request().method() === 'GET', { timeout: 20_000 });
  /** La consulta ya contestó: se deja un momento para que la pantalla se redibuje si iba a hacerlo. */
  const syncFinishes = async () => { const answered = page.waitForResponse(async (r) => new URL(r.url()).pathname === '/api/ads' && !(await r.json()).connections.some((c: any) => c.syncing), { timeout: 20_000 }); await setSyncing(false); await answered; await page.waitForTimeout(1500); };
  await setSyncing(true);
  await page.goto(`${base}/#/anuncios?tab=whatsapp`);
  await page.reload();
  await page.getByRole('button', { name: 'Armar anuncio' }).click();
  await page.getByLabel('Título', { exact: true }).fill('Título a medias');
  await page.getByLabel('Texto del anuncio').fill('Texto que no se debe perder.');
  await syncFinishes();
  assert.equal(await page.getByRole('heading', { name: 'Nuevo anuncio' }).count(), 1, 'el formulario sigue abierto al terminar la actualización');
  assert.equal(await page.getByLabel('Título', { exact: true }).inputValue(), 'Título a medias');
  assert.equal(await page.getByLabel('Texto del anuncio').inputValue(), 'Texto que no se debe perder.');
  // Al cerrar el formulario sí se traen las cifras nuevas.
  const refreshed = adsPoll();
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await refreshed;
  await page.getByRole('button', { name: 'Armar anuncio' }).waitFor();
  // Desde «Usar en anuncio» el formulario abre con la pieza; al cancelarlo, la actualización no lo vuelve a abrir.
  await setSyncing(true);
  await page.goto(`${base}/#/anuncios?tab=whatsapp&asset=${piece}`);
  await page.getByRole('heading', { name: 'Nuevo anuncio' }).waitFor();
  await syncFinishes();
  const refreshedPiece = adsPoll();
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await refreshedPiece;
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Armar anuncio' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Nuevo anuncio' }).count(), 0, 'el formulario cancelado no se vuelve a abrir');
  // Lo mismo con las metas del revisor a medio escribir; al cambiar de pestaña se actualiza.
  await setSyncing(true);
  await page.reload();
  await page.getByRole('tab', { name: /Revisor y ventas/ }).click();
  await page.getByLabel('Meta de costo por chat').fill('37');
  await syncFinishes();
  assert.equal(await page.getByLabel('Meta de costo por chat').inputValue(), '37', 'la meta a medio escribir sigue ahí');
  const refreshedAgain = adsPoll();
  await page.getByRole('tab', { name: /Resumen y campañas/ }).click();
  await refreshedAgain;
  await page.getByRole('heading', { name: 'Campañas', exact: true }).waitFor();
  checks.push('Anuncios: si la red termina de actualizar mientras se escribe, no se pierde el anuncio ni las metas, y las cifras se actualizan después');

  assert.deepEqual(errors, [], 'sin errores de JavaScript en la página');
  process.stdout.write(JSON.stringify({ checks, errors }, null, 2) + '\n');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
