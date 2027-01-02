/**
 * Prueba en navegador de la cuenta: un administrador que no es dueño ve Mi plan sin botones y no toca al dueño; el dueño
 * invita a un administrador, que se une con el enlace, configura su 2FA y recibe la cuenta con «Hacer dueño»; cambiar el
 * correo desde Mi perfil y confirmarlo con el enlace; la confirmación de «Desactivar» dice qué se va; y el
 * superadministrador, dentro de la cuenta, ve los controles del dueño. Accesible (axe) y sin desbordarse en computadora
 * y en móvil.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import pg from 'pg';
import { chromium, type BrowserContext, type Page } from 'playwright';

import './ux-locale.mts'; // el panel en español (el navegador de pruebas viene en inglés)
const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://chatbot:chatbot@127.0.0.1:5433/chatbot_test');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Solo PostgreSQL local');
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const name = 'account_ux_' + randomUUID().replaceAll('-', '');
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = '/' + name;
process.env.TEST_DATABASE_URL = url.href;

// Orden obligatorio: los proveedores simulados fijan claves y URLs antes de que el arnés cargue la configuración.
await import('../test/billing-fakes.js');
const { createHarness, pool } = await import('../test/harness.js');
const { currentStep, totpAt } = await import('../src/identity/totp.js');
const { outbox } = await import('../src/mailer.js');
const h = await createHarness();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const checks: string[] = [];
const errors: string[] = [];
const cspViolations: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const PASS = 'Pz-959-Qx-960-Kv';
const OWNER_ONLY = (owner: string) => `Solo el dueño de la cuenta (${owner}) puede hacer esto`;

async function accessible(page: Page, label: string) {
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(axe);
    const violations = await page.evaluate(async () => (await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
      .violations.filter((v: any) => ['serious', 'critical'].includes(v.impact)).map((v: any) => v.id));
    assert.deepEqual(violations, [], `${label} a ${width}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${label} sin desbordamiento a ${width}`);
  }
  await page.setViewportSize({ width: 1366, height: 900 });
}
/** El texto de un correo del buzón de pruebas (sale en segundo plano o al momento). */
async function mailTo(to: string, re: RegExp, since: number) {
  for (let i = 0; i < 50; i++) {
    const mail = outbox.slice(since).find((m) => m.to === to && re.test(m.text));
    if (mail) return mail.text;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no llegó el correo a ${to}`);
}

try {
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  await h.createBot();
  // La primera administradora que acepta queda como dueña.
  await h.addUser({ account_id: h.accountId, name: 'Dueña', email: 'duena@cuenta-ux.mx', password: PASS, role: 'admin' });
  await h.addUser({ account_id: h.accountId, name: 'Beto', email: 'beto@cuenta-ux.mx', password: PASS, role: 'admin' });
  for (const email of ['duena@cuenta-ux.mx', 'beto@cuenta-ux.mx']) await h.loginAs(email, PASS); // ya configuraron su app
  assert.equal((await h.authed('POST', '/api/plans', { key: 'pro', name: 'Pro', description: 'Todo incluido', price: 499 })).statusCode, 200);

  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const open = async (): Promise<{ context: BrowserContext; page: Page }> => {
    const context = await browser!.newContext({ viewport: { width: 1366, height: 900 } });
    context.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(`${m.location().url}: ${m.text()}`); });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    return { context, page };
  };
  const enter = async (page: Page, email: string) => {
    await page.goto(`${base}/#/login`);
    await page.getByLabel('Correo').fill(email);
    await page.getByLabel('Contraseña').fill(PASS);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await page.waitForURL(/#\/login\/codigo/);
    await page.getByLabel('Código de 6 dígitos').fill(await h.codeFor(email));
    await page.getByRole('button', { name: 'Entrar' }).click();
    await page.locator('.main h1').first().waitFor();
  };
  const go = async (page: Page, route: string, heading: string | RegExp) => {
    // Ir a la misma ruta no vuelve a dibujar la pantalla: entonces se recarga.
    const target = `${base}/#/${route}`;
    if (page.url() === target) await page.reload();
    else await page.goto(target);
    await page.getByRole('heading', { name: heading, level: 1 }).waitFor();
  };
  const ownerButtons = (page: Page) => page.locator('main button').filter({ hasText: /^(Contratar con|Administrar pago|Cambiar tarjeta|Descargar todos mis datos|Borrar mi cuenta)/ });

  // Un administrador que no es dueño: Mi plan sin botones y el dueño fuera de su alcance.
  const beto = await open();
  await enter(beto.page, 'beto@cuenta-ux.mx');
  await go(beto.page, 'plan', 'Mi plan y pagos');
  await beto.page.getByText(OWNER_ONLY('Dueña')).first().waitFor();
  assert.equal(await ownerButtons(beto.page).count(), 0, 'quien no es dueño no ve los botones del dinero ni de la cuenta');
  await accessible(beto.page, 'Mi plan sin ser dueño');
  await go(beto.page, 'users', 'Usuarios y permisos');
  const ownerRow = beto.page.locator('tr', { hasText: 'duena@cuenta-ux.mx' });
  await ownerRow.getByText('Dueño', { exact: true }).waitFor();
  assert.equal(await ownerRow.getByRole('button').count(), 0, 'no tiene acciones sobre la dueña');
  await ownerRow.getByText(OWNER_ONLY('Dueña')).waitFor();
  assert.equal(await beto.page.getByRole('combobox', { name: 'Rol' }).locator('option[value="admin"]').count(), 0, 'no invita administradores');
  await accessible(beto.page, 'Equipo sin ser dueño');
  checks.push('Un administrador que no es dueño ve Mi plan sin botones y no toca al dueño ni invita administradores (accesible en móvil)');

  // La dueña invita a una administradora; ella se une con el enlace y configura su app.
  const duena = await open();
  await enter(duena.page, 'duena@cuenta-ux.mx');
  await go(duena.page, 'users', 'Usuarios y permisos');
  const card = duena.page.locator('section.card', { hasText: 'Invitar a tu equipo' });
  await card.getByLabel('Correo', { exact: true }).fill('nora@cuenta-ux.mx');
  await card.getByLabel('Nombre (opcional)', { exact: true }).fill('Nora');
  await card.getByRole('combobox', { name: 'Rol' }).selectOption('admin');
  const sent = outbox.length;
  await card.getByRole('button', { name: 'Enviar invitación' }).click();
  await duena.page.getByText('La invitación quedó guardada, pero no se pudo mandar el correo').first().waitFor(); // sin SMTP
  const token = decodeURIComponent(/#\/invitacion\/([^\s]+)/.exec(await mailTo('nora@cuenta-ux.mx', /#\/invitacion\//, sent))![1]);
  const nora = await open();
  await nora.page.goto(`${base}/#/invitacion/${token}`);
  await nora.page.getByRole('heading', { name: /^Únete a / }).waitFor();
  await accessible(nora.page, 'Unirse con la invitación');
  await nora.page.getByLabel('Elige tu contraseña').fill(PASS);
  await nora.page.getByLabel('Repítela').fill(PASS);
  await nora.page.getByRole('checkbox').first().check();
  await nora.page.getByRole('button', { name: 'Unirme al equipo' }).click();
  await nora.page.waitForURL(/#\/login\/configurar/);
  const secret = (await nora.page.locator('[data-totp-secret]').textContent())!.replace(/\s/g, '');
  h.totpSecrets.set('nora@cuenta-ux.mx', secret);
  await nora.page.getByLabel('Código de 6 dígitos').fill(totpAt(secret, currentStep()));
  await nora.page.getByRole('button', { name: 'Activar' }).click();
  await nora.page.getByLabel('Ya los guardé en un lugar seguro').check();
  await nora.page.getByRole('button', { name: 'Continuar' }).click();
  await nora.page.locator('.main h1').first().waitFor();
  checks.push('La dueña invita a una administradora; ella se une con el enlace (#/invitacion/<token>) y configura su app (accesible en móvil)');

  // La dueña le transfiere la cuenta; Nora ve los botones de Mi plan y Dueña ya no.
  await go(duena.page, 'users', 'Usuarios y permisos');
  await duena.page.locator('tr', { hasText: 'nora@cuenta-ux.mx' }).getByRole('button', { name: 'Hacer dueño' }).click();
  await duena.page.locator('dialog').getByText('Será el único que maneja el plan, los pagos y a los administradores. Tú quedas como administrador.').waitFor();
  await duena.page.locator('dialog').getByRole('button', { name: 'Transferir' }).click();
  await duena.page.getByText('Listo: Nora es el dueño de la cuenta').first().waitFor();
  await go(nora.page, 'plan', 'Mi plan y pagos');
  assert.ok((await ownerButtons(nora.page).count()) > 0, 'la nueva dueña ve los botones de Mi plan');
  assert.equal(await nora.page.getByText(OWNER_ONLY('Nora')).count(), 0);
  await go(duena.page, 'plan', 'Mi plan y pagos');
  await duena.page.getByText(OWNER_ONLY('Nora')).first().waitFor();
  assert.equal(await ownerButtons(duena.page).count(), 0, 'la anterior ya no maneja el dinero');
  checks.push('«Hacer dueño» con su confirmación: la nueva dueña ve los botones de Mi plan y la anterior ya no');

  // Cambiar el correo desde Mi perfil y confirmarlo con el enlace que llega al correo nuevo.
  await go(beto.page, 'password', 'Mi perfil');
  // Con la sesión sola no basta: pide su contraseña actual (una equivocada no manda nada).
  const changeEmail = async (current: string) => {
    await beto.page.getByRole('button', { name: 'Cambiar correo' }).click();
    const dialog = beto.page.locator('dialog');
    await dialog.getByLabel('Correo nuevo').fill('beto@nuevo-ux.mx');
    await dialog.getByLabel('Tu contraseña actual').fill(current);
    await dialog.getByRole('button', { name: 'Mandar enlace' }).click();
  };
  await changeEmail('No-Es-Mi-Clave-123');
  await beto.page.locator('#toast, #toast-alert').filter({ hasText: 'La contraseña actual no es correcta' }).first().waitFor();
  const before = outbox.length;
  await changeEmail(PASS);
  await beto.page.getByText('Te mandamos un enlace a beto@nuevo-ux.mx. El cambio se aplica al abrirlo.').first().waitFor();
  const change = /#\/cambiar-correo\/([\w-]+)/.exec(await mailTo('beto@nuevo-ux.mx', /#\/cambiar-correo\//, before))![1];
  const link = await open();
  await link.page.goto(`${base}/#/cambiar-correo/${change}`);
  await link.page.getByText('Tu correo cambió. Entra con tu correo nuevo.').waitFor();
  await accessible(link.page, 'Correo cambiado');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM users WHERE email = 'beto@nuevo-ux.mx' AND email_verified_at IS NOT NULL`)).rows[0].n, 1);
  checks.push('Cambiar el correo en Mi perfil pide la contraseña actual: llega el enlace al correo nuevo y al abrirlo cambia (accesible en móvil)');

  // Desactivar a Beto dice qué se va con él (su llave y su webhook).
  h.totpSecrets.set('beto@nuevo-ux.mx', h.totpSecrets.get('beto@cuenta-ux.mx')!);
  const betoApi = await h.loginAs('beto@nuevo-ux.mx', PASS);
  assert.equal((await betoApi('POST', '/api/api-keys', { name: 'Llave de Beto', scope: 'read' })).statusCode, 200);
  assert.equal((await betoApi('POST', '/api/webhook-endpoints', { url: 'https://hooks.example.com/beto', events: ['*'] })).statusCode, 200);
  await go(nora.page, 'users', 'Usuarios y permisos');
  await nora.page.locator('tr', { hasText: 'beto@nuevo-ux.mx' }).getByRole('button', { name: 'Desactivar' }).click();
  await nora.page.locator('dialog').getByText('Se revocan 1 llaves de API y 0 invitaciones, y se pausan 1 webhooks que creó.', { exact: false }).waitFor();
  await nora.page.locator('dialog').getByRole('button', { name: 'Desactivar' }).click();
  await nora.page.getByText('Desactivado').first().waitFor();
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM api_keys WHERE name = 'Llave de Beto' AND revoked_at IS NULL`)).rows[0].n, 0);
  checks.push('La confirmación de «Desactivar» dice cuántas llaves y webhooks se van, y se van');

  // El superadministrador dentro de la cuenta ve los controles del dueño (Review Focus 5).
  const sa = await open();
  await sa.context.addInitScript((id: string) => { try { localStorage.setItem('cp-account', id); } catch { /* sin storage */ } }, h.accountId);
  await sa.page.goto(`${base}/#/login`);
  await sa.page.getByLabel('Correo').fill('admin@test.mx');
  await sa.page.getByLabel('Contraseña').fill('secreto123');
  await sa.page.getByRole('button', { name: 'Entrar' }).click();
  await sa.page.waitForURL(/#\/login\/codigo/);
  await sa.page.getByLabel('Código de 6 dígitos').fill(await h.codeFor('admin@test.mx'));
  await sa.page.getByRole('button', { name: 'Entrar' }).click();
  await sa.page.locator('.main h1').first().waitFor();
  await go(sa.page, 'users', 'Usuarios y permisos');
  await sa.page.locator('tr', { hasText: 'nora@cuenta-ux.mx' }).getByText('Dueño', { exact: true }).waitFor();
  await sa.page.locator('tr', { hasText: 'duena@cuenta-ux.mx' }).getByRole('button', { name: 'Hacer dueño' }).waitFor();
  await go(sa.page, 'plan', 'Mi plan y pagos');
  assert.equal(await sa.page.getByText(/Solo el dueño de la cuenta/).count(), 0, 'el superadministrador no ve el aviso de solo lectura');
  checks.push('El superadministrador, dentro de la cuenta, ve al dueño y sus controles');

  // Cambiar de perfil con la búsqueda del menú lateral: aviso de en qué negocio estás, recientes y bitácora del negocio.
  const other = await h.addAccount({ name: 'Taller Ñandú' });
  await sa.page.reload();
  await sa.page.locator('.main h1').first().waitFor();
  const banner = sa.page.locator('.banner.master');
  await banner.getByText('Estás dentro de').waitFor();
  const current = (await pool.query(`SELECT name FROM accounts WHERE id = $1`, [h.accountId])).rows[0].name;
  assert.match(await banner.innerText(), new RegExp(current), 'el aviso dice en qué perfil estás');
  await sa.page.locator('#profile-switch').click();
  const search = sa.page.getByRole('combobox', { name: 'Buscar perfil de negocio' });
  assert.ok(await search.evaluate((el) => el === document.activeElement), 'al abrir, el foco va a la búsqueda');
  await accessible(sa.page, 'Selector de perfil abierto');
  await search.fill('nandu');
  const options = sa.page.locator('.account-switch-panel [role=option]');
  assert.deepEqual(await options.allInnerTexts(), ['Taller Ñandú'], 'busca sin importar acentos ni mayúsculas');
  await search.press('Enter');
  await banner.getByText('Taller Ñandú').waitFor();
  assert.equal(await sa.page.evaluate(() => localStorage.getItem('cp-account')), other.id);
  const entered = (await pool.query(`SELECT email FROM security_events WHERE kind = 'account.entered' AND account_id = $1`, [other.id])).rows;
  assert.deepEqual(entered.map((r) => r.email), ['admin@test.mx'], 'la entrada queda en la bitácora del negocio');
  await sa.page.locator('#profile-switch').click();
  await sa.page.locator('.account-switch-panel [role=option]', { hasText: 'reciente' }).first().waitFor();
  await search.press('Escape');
  assert.ok(await sa.page.locator('#profile-switch').evaluate((el) => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'), 'Escape cierra y regresa al botón');
  // En el teléfono el selector está en el menú plegado: «Cambiar de perfil» del aviso lo abre con la búsqueda lista.
  await sa.page.setViewportSize({ width: 390, height: 900 });
  await banner.getByRole('button', { name: 'Cambiar de perfil' }).click();
  await search.waitFor();
  assert.ok(await search.evaluate((el) => el === document.activeElement), 'en el teléfono, el aviso abre la búsqueda');
  await search.press('Escape');
  await sa.page.keyboard.press('Escape');
  await sa.page.setViewportSize({ width: 1366, height: 900 });
  await banner.getByRole('button', { name: 'Ver todos los perfiles' }).click();
  await banner.waitFor({ state: 'detached' });
  assert.equal(await sa.page.locator('#profile-switch').innerText().then((t) => t.includes('Todos los perfiles')), true);
  checks.push('La cuenta maestra busca un perfil, entra con Intro, ve en qué negocio está y la entrada queda en la bitácora');

  // Darle su propia cuenta a un cliente sin correo configurado: el enlace sale en pantalla y él solo ve su perfil.
  await h.addAccount({ name: 'Taller Ñandú' });
  // El arnés no tiene dirección pública: con ella, el enlace se puede mandar por WhatsApp.
  const { config } = await import('../src/config.js');
  const localUrl = 'http://127.0.0.1:3000';
  await go(sa.page, 'accounts', 'Perfiles de negocio');
  await sa.page.reload();
  await sa.page.getByRole('button', { name: 'Accesos de Taller Ñandú' }).first().click();
  const accesses = sa.page.getByRole('dialog', { name: 'Accesos de Taller Ñandú' });
  const linkBox = sa.page.getByRole('dialog', { name: 'Mándale su enlace de acceso' });
  const give = async (who: string, email: string) => {
    await accesses.getByLabel('Nombre', { exact: true }).fill(who);
    await accesses.getByLabel('Correo', { exact: true }).fill(email);
    // Doble clic: una sola invitación.
    await accesses.getByRole('button', { name: 'Crear acceso' }).evaluate((b: HTMLElement) => { b.click(); b.click(); });
    return linkBox.getByLabel('Enlace de acceso').inputValue();
  };
  await accesses.getByText('Nadie todavía: solo entras tú.').waitFor();
  // Con la red lenta, lo que se aprieta justo después de cerrar el enlace también cuenta (antes se perdía el clic).
  const slowList = /\/api\/invitations\?account_id=/;
  await sa.page.route(slowList, async (route) => {
    if (route.request().method() === 'GET') await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  assert.equal(await accesses.getByLabel('Qué puede hacer').inputValue(), 'admin', 'la primera persona queda como dueña');
  await accessible(sa.page, 'Accesos sin nadie');
  config.publicBaseUrl = 'https://panel.ejemplo.mx';
  const access = await give('Ñico', 'nico@cuenta-ux.mx');
  const share = await linkBox.getByRole('link', { name: 'Mandar por WhatsApp' }).getAttribute('href');
  assert.ok(share!.startsWith('https://wa.me/?text=') && decodeURIComponent(share!).endsWith(access), 'WhatsApp lleva el mismo enlace');
  await accessible(sa.page, 'Enlace de acceso');
  await sa.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await linkBox.getByRole('button', { name: 'Copiar enlace' }).click();
  await sa.page.getByText('Enlace copiado').waitFor();
  assert.equal(await sa.page.evaluate(() => navigator.clipboard.readText()), access, '«Copiar enlace» copia el mismo enlace');
  if (process.env.SHOTS) await sa.page.screenshot({ path: `${process.env.SHOTS}/enlace.png` });
  await linkBox.getByRole('button', { name: 'Listo' }).click();
  // Un enlace nuevo anula el anterior. Sin dirección pública avisa y no ofrece WhatsApp.
  config.publicBaseUrl = localUrl;
  await accesses.getByRole('button', { name: 'Nuevo enlace para nico@cuenta-ux.mx' }).click();
  await sa.page.getByRole('button', { name: 'Crear enlace' }).click();
  await linkBox.getByText('Este enlace solo abre en el propio servidor.', { exact: false }).waitFor();
  assert.equal(await linkBox.getByRole('link', { name: 'Mandar por WhatsApp' }).count(), 0);
  const renewed = await linkBox.getByLabel('Enlace de acceso').inputValue();
  assert.notEqual(renewed.split('#')[1], access.split('#')[1]);
  await linkBox.getByRole('button', { name: 'Listo' }).click();
  // Varias personas del mismo cliente; la invitación equivocada se cancela.
  assert.equal(await accesses.getByLabel('Qué puede hacer').inputValue(), 'agent', 'las siguientes, con lo mínimo');
  await give('Equivocada', 'otra@cuenta-ux.mx');
  await linkBox.getByRole('button', { name: 'Listo' }).click();
  await accesses.getByRole('button', { name: 'Cancelar invitación a otra@cuenta-ux.mx' }).click();
  await sa.page.getByRole('button', { name: 'Cancelar invitación', exact: true }).click();
  await accesses.getByText('otra@cuenta-ux.mx').waitFor({ state: 'detached' });
  await sa.page.unroute(slowList);
  assert.deepEqual((await pool.query(`SELECT email, count(*)::int AS n FROM account_invitations WHERE email IN ('nico@cuenta-ux.mx', 'otra@cuenta-ux.mx') GROUP BY 1 ORDER BY 1`)).rows,
    [{ email: 'nico@cuenta-ux.mx', n: 1 }, { email: 'otra@cuenta-ux.mx', n: 1 }], 'el doble clic no manda dos');
  // Ñico y Lola ya entraron: a Lola se le quita el acceso (sale al momento) y se le devuelve.
  const nandu = (await pool.query(`SELECT account_id FROM account_invitations WHERE email = 'nico@cuenta-ux.mx' LIMIT 1`)).rows[0].account_id;
  await h.addUser({ account_id: nandu, name: 'Lola', email: 'lola@cuenta-ux.mx', password: PASS, role: 'admin' });
  await h.addUser({ account_id: nandu, name: 'Memo', email: 'memo@cuenta-ux.mx', password: PASS, role: 'agent' });
  const memo = await h.loginAs('memo@cuenta-ux.mx', PASS);
  assert.deepEqual((await memo('GET', '/api/accounts')).json().map((a: any) => a.name), ['Taller Ñandú'], 'solo ve su cliente');
  await accesses.getByRole('button', { name: 'Listo' }).click();
  await sa.page.getByRole('button', { name: 'Accesos de Taller Ñandú' }).first().click();
  await accesses.locator('li', { hasText: 'lola@cuenta-ux.mx' }).getByText('Dueño', { exact: true }).waitFor();
  assert.equal(await accesses.getByRole('button', { name: 'Quitar acceso a lola@cuenta-ux.mx' }).count(), 0, 'al dueño no se le quita');
  await accessible(sa.page, 'Accesos con varias personas');
  if (process.env.SHOTS) await sa.page.screenshot({ path: `${process.env.SHOTS}/accesos.png` });
  await accesses.getByRole('button', { name: 'Quitar acceso a memo@cuenta-ux.mx' }).click();
  await sa.page.getByRole('dialog', { name: 'Quitar acceso' }).getByRole('button', { name: 'Quitar acceso' }).click();
  await accesses.getByRole('button', { name: 'Devolver acceso a memo@cuenta-ux.mx' }).waitFor();
  assert.equal((await memo('GET', '/api/me')).statusCode, 401, 'sin acceso sale al momento');
  await accesses.getByRole('button', { name: 'Devolver acceso a memo@cuenta-ux.mx' }).click();
  await accesses.getByRole('button', { name: 'Quitar acceso a memo@cuenta-ux.mx' }).waitFor();
  await accesses.getByRole('button', { name: 'Listo' }).click();
  await sa.page.locator('#profile-switch').click();
  await search.fill('nandu');
  const twins = await sa.page.locator('.account-switch-list .twin').allInnerTexts();
  assert.equal(new Set(twins).size, 2, 'dos perfiles con el mismo nombre se distinguen');
  assert.ok(twins.every((x) => /sin dueño, creado el|lola@cuenta-ux\.mx/.test(x)), twins.join(' | '));
  await accessible(sa.page, 'Perfiles con el mismo nombre');
  if (process.env.SHOTS) await sa.page.screenshot({ path: `${process.env.SHOTS}/selector.png` });
  await search.press('Escape');
  const nico = await open();
  await nico.page.goto(`${base}/${renewed.slice(renewed.indexOf('#'))}`);
  await nico.page.getByRole('heading', { name: 'Únete a Taller Ñandú' }).waitFor();
  checks.push('«Accesos» de un perfil: varias personas, enlace para copiar o mandar por WhatsApp, renovar, cancelar, quitar y devolver el acceso; y los perfiles con el mismo nombre se distinguen');

  // Un cliente nuevo de reclutamiento: el giro que se elige al crear su perfil ya viene puesto en «Crear agente».
  const box = sa.page.locator('dialog');
  await go(sa.page, 'accounts', 'Perfiles de negocio');
  await sa.page.getByLabel('Nombre del cliente').fill('Talento Ñu');
  await sa.page.getByLabel('Tipo de negocio').selectOption({ label: 'Reclutamiento y contratación de personal' });
  await sa.page.getByLabel('Nombre del dueño').fill('Tere');
  await sa.page.getByLabel('Correo').fill('tere@cuenta-ux.mx');
  await accessible(sa.page, 'Nuevo perfil');
  if (process.env.SHOTS) await sa.page.screenshot({ path: `${process.env.SHOTS}/nuevo-perfil.png` });
  await sa.page.getByRole('button', { name: 'Crear perfil' }).click();
  assert.match(await box.getByLabel('Enlace de acceso').inputValue(), /#\/invitacion\//);
  await box.getByRole('button', { name: 'Listo' }).click();
  await sa.page.getByText('Invitación pendiente: tere@cuenta-ux.mx').waitFor();
  await sa.page.goto(`${base}/#/agentes/nuevo`);
  assert.equal(await sa.page.getByLabel('Tipo de negocio').inputValue(), 'reclutamiento');
  if (process.env.SHOTS) await sa.page.screenshot({ path: `${process.env.SHOTS}/crear-agente.png` });
  // Asignarlo a otro perfil trae el nombre y el giro de ese negocio; al regresar, los suyos.
  const assigned = sa.page.getByLabel('Perfil asignado');
  const own = await assigned.inputValue();
  await assigned.selectOption({ index: await assigned.locator('option').evaluateAll((all) => all.findIndex((o) => o.textContent!.includes('Taller Ñandú'))) });
  await sa.page.waitForFunction(() => (document.querySelector('[name=business_type]') as HTMLSelectElement)?.value === 'otro');
  assert.equal(await sa.page.getByLabel('Nombre de tu negocio').inputValue(), 'Taller Ñandú');
  await assigned.selectOption(own);
  await sa.page.waitForFunction(() => (document.querySelector('[name=business_type]') as HTMLSelectElement)?.value === 'reclutamiento');
  assert.equal(await sa.page.getByLabel('Nombre de tu negocio').inputValue(), 'Talento Ñu');
  checks.push('Un perfil nuevo guarda su tipo de negocio y «Crear agente» lo propone, también al asignarlo a otro perfil');

  // Clientes: la cuenta maestra da de alta uno solo con su nombre y ve las cifras de cada uno.
  const wonPipe = (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas', '[{"id":"g","name":"Ganado","kind":"won"}]', 'MXN') RETURNING id`, [h.accountId])).rows[0].id;
  const webchat = (await pool.query(`INSERT INTO channels (account_id, type, name, webhook_token) VALUES ($1, 'webchat', 'Web', 'clientes-ux') RETURNING id`, [h.accountId])).rows[0].id;
  for (const status of ['bot', 'bot', 'human']) {
    const contact = (await pool.query(`INSERT INTO contacts (account_id, channel_id, external_id, name) VALUES ($1, $2, gen_random_uuid()::text, 'Cliente') RETURNING id`, [h.accountId, webchat])).rows[0].id;
    const conv = (await pool.query(`INSERT INTO conversations (account_id, channel_id, contact_id, status) VALUES ($1, $2, $3, $4) RETURNING id`, [h.accountId, webchat, contact, status])).rows[0].id;
    if (status === 'human') await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value) VALUES ($1, $2, $3, 'g', 18500)`, [h.accountId, wonPipe, conv]);
  }
  await sa.page.locator('#profile-switch').click();
  await sa.page.getByRole('link', { name: 'Nuevo cliente' }).click();
  await sa.page.getByRole('heading', { name: 'Nuevo cliente', level: 1 }).waitFor();
  await sa.page.getByLabel('Nombre del cliente').fill('Cafetería Ñam');
  await accessible(sa.page, 'Nuevo cliente');
  if (process.env.SHOTS) await sa.page.screenshot({ path: `${process.env.SHOTS}/nuevo-cliente.png` });
  await sa.page.getByRole('button', { name: 'Crear perfil' }).click();
  const newCard = sa.page.locator('.client-card', { hasText: 'Cafetería Ñam' });
  await newCard.getByText('Todavía no tiene agente.').waitFor();
  // «Accesos» también se abre desde la tarjeta del cliente.
  await newCard.getByRole('button', { name: 'Accesos de Cafetería Ñam' }).click();
  const fromCard = sa.page.getByRole('dialog', { name: 'Accesos de Cafetería Ñam' });
  await fromCard.getByText('Nadie todavía: solo entras tú.').waitFor();
  await fromCard.getByRole('button', { name: 'Listo' }).click();
  const busy = sa.page.locator(`.client-card[data-client="${h.accountId}"]`);
  assert.equal(await sa.page.locator('.client-card').first().getAttribute('data-client'), h.accountId, 'el de más movimiento va primero');
  assert.match((await busy.innerText()).replace(/\s+/g, ' '), /Conversaciones nuevas 3 .*Esperan a una persona 1 .*Ventas 1 \$18,500/);
  await accessible(sa.page, 'Clientes');
  if (process.env.SHOTS) {
    await sa.page.screenshot({ path: `${process.env.SHOTS}/clientes.png`, fullPage: true });
    await sa.page.setViewportSize({ width: 390, height: 844 });
    await sa.page.waitForTimeout(500); // el menú termina de plegarse
    await sa.page.screenshot({ path: `${process.env.SHOTS}/clientes-celular.png`, fullPage: true });
    await sa.page.setViewportSize({ width: 1366, height: 900 });
  }
  // Si un periodo no carga, el selector regresa al de las cifras que siguen en pantalla.
  await sa.page.route('**/api/accounts/stats?range=90', (r) => r.fulfill({ status: 500, json: { error: 'Falla de prueba' } }));
  await sa.page.getByLabel('Periodo').selectOption('90');
  await sa.page.getByText('Falla de prueba').waitFor();
  assert.equal(await sa.page.getByLabel('Periodo').inputValue(), '30');
  const weekly = sa.page.waitForResponse((r) => r.url().endsWith('/api/accounts/stats?range=7'));
  await sa.page.getByLabel('Periodo').selectOption('7');
  assert.equal((await weekly).status(), 200);
  await busy.getByRole('button', { name: /^Ver estadísticas de/ }).click();
  await sa.page.getByRole('heading', { name: 'Estadísticas', level: 1 }).waitFor();
  assert.equal(await sa.page.getByLabel('Periodo').inputValue(), '7', 'los Reportes abren con el mismo periodo');
  assert.equal(await sa.page.evaluate(() => localStorage.getItem('cp-account')), h.accountId, 'entró a ese perfil');
  // Cada botón de la tarjeta abre lo suyo, ya dentro de ese cliente.
  const tile = (name: string) => sa.page.locator('.client-card', { hasText: name }).first();
  const press = async (name: string, button: string) => {
    await go(sa.page, 'clientes', 'Clientes');
    await tile(name).getByRole('button', { name: button }).click();
  };
  await press('nora@cuenta-ux.mx', 'Abrir perfil');
  await sa.page.getByRole('heading', { name: 'Agentes', level: 1 }).waitFor();
  await press('nora@cuenta-ux.mx', 'Atender a quien espera');
  await sa.page.waitForURL(/#\/conversations\?status=human/);
  await press('Cafetería Ñam', 'Crear su agente');
  await sa.page.waitForURL(/#\/agentes\/nuevo/);
  await sa.page.locator('.banner.master').getByText('Cafetería Ñam').waitFor();
  await press('Talento Ñu', 'Accesos');
  const invited = sa.page.getByRole('dialog', { name: 'Accesos de Talento Ñu' });
  await invited.getByRole('button', { name: 'Nuevo enlace para tere@cuenta-ux.mx' }).waitFor();
  await invited.getByRole('button', { name: 'Listo' }).click();
  // El mismo nombre otra vez: pregunta antes, y «Cancelar» no crea nada.
  await go(sa.page, 'clientes/nuevo', 'Nuevo cliente');
  await sa.page.getByLabel('Nombre del cliente').fill(' cafetería ñam ');
  await sa.page.getByRole('button', { name: 'Crear perfil' }).click();
  await sa.page.locator('dialog[open]').getByText('Ya tienes un perfil que se llama').waitFor();
  await sa.page.locator('dialog[open]').getByRole('button', { name: 'Cancelar' }).click();
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM accounts WHERE lower(name) = 'cafetería ñam'`)).rows[0].n, 1);
  // Quien no es la cuenta maestra no tiene la pantalla.
  await nora.page.goto(`${base}/#/clientes`);
  await nora.page.getByText('Página no encontrada').waitFor();
  assert.equal(await nora.page.locator('.sidebar a[href="#/clientes"]').count(), 0);
  checks.push('Clientes: alta solo con el nombre, cifras de cada uno, aviso de nombre repetido y solo para la cuenta maestra (accesible en móvil)');

  assert.deepEqual(errors, []);
  assert.deepEqual(cspViolations, [], 'La CSP bloqueó algo del panel');
  process.stdout.write(JSON.stringify({ checks, errors }, null, 2) + '\n');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
}
