/** Navegador: enseñarle al agente con archivos, lo que no supo contestar y las preguntas rápidas del chat web (base sintética local). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { chromium, type Route } from 'playwright';
import { docx, p, xlsx } from '../test/office-files.js';
import './ux-locale.mts'; // el panel en español (el navegador de pruebas viene en inglés)

const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://chatbot:chatbot@127.0.0.1:5433/chatbot_test');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Solo PostgreSQL local sintético');
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const name = `teach_ux_${randomUUID().replaceAll('-', '')}`;
await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
url.pathname = `/${name}`;
process.env.TEST_DATABASE_URL = url.href;
const { createHarness, pool, store, waitFor } = await import('../test/harness.js');
const h = await createHarness();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const checks: string[] = [];
const errors: string[] = [];
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.env.UX_SHOTS_DIR; // opcional: guarda capturas de cada pantalla
try {
  await h.createBot({ personality: { emojis: 'none' } });
  const missing = { messages: ['Ese dato no lo tengo confirmado.'], info_not_found: true };
  const ask = async (text: string, phone: string, reply: Record<string, unknown> = missing) => {
    h.setScript(() => reply);
    await h.webhook(text, { phone });
    await waitFor(() => h.sent.some((x) => x.to === phone));
    await h.idle();
  };
  await ask('¿Tienen estacionamiento?', '5215500000201', { ...missing, missing_question: '¿Tienen estacionamiento?' });
  await ask('Hola, hay estacionamiento', '5215500000202');
  await ask('¿Aceptan mascotas?', '5215500000203');

  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as { port: number }).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 1000 }, deviceScaleFactor: shots ? 2 : 1 });
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = async (file: string, p = page) => { if (shots) await p.screenshot({ path: path.join(shots, `${file}.png`) }); };
  const accessible = async (where: string) => {
    for (const width of [1366, 768, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(axe);
      const violations = await page.evaluate(async () => (await (window as any).axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations.filter((v: any) => ['serious', 'critical'].includes(v.impact)).map((v: any) => `${v.id}: ${v.nodes[0]?.html}`));
      assert.deepEqual(violations, [], `${where} a ${width}px`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${where}: sin desbordamiento a ${width}`);
      if (width === 390) await shot(`${where}-celular`);
    }
    await page.setViewportSize({ width: 1366, height: 1000 });
  };
  const teach = async (answer: string) => {
    const dialog = page.getByRole('dialog', { name: 'Enséñale la respuesta' });
    await dialog.getByLabel('Qué debe contestar').fill(answer);
    await dialog.getByRole('button', { name: 'Enseñar', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  };

  // Agentes → Información.
  await page.goto(`${base}/#/agentes`);
  await page.getByText('Hay 2 preguntas de tus clientes que no supo contestar.').waitFor();
  await shot('agentes');
  await page.getByRole('link', { name: 'Enseñarle la respuesta' }).click();
  await page.getByRole('heading', { name: 'Lo que no supo contestar' }).waitFor();
  await page.getByText('La hicieron 2 veces').waitFor();
  await shot('informacion');
  checks.push('El aviso en Agentes lleva a las preguntas pendientes, juntas y con su cuenta');
  await accessible('informacion');

  // El diálogo no deja enseñar una respuesta vacía.
  await page.getByRole('button', { name: 'Enseñar la respuesta a: ¿Tienen estacionamiento?' }).click();
  const dialog = page.getByRole('dialog', { name: 'Enséñale la respuesta' });
  assert.equal(await dialog.getByLabel('Pregunta del cliente').inputValue(), '¿Tienen estacionamiento?');
  await dialog.getByRole('button', { name: 'Enseñar', exact: true }).click();
  await dialog.getByText('Escribe qué debe contestar.').waitFor();
  await shot('ensenar');
  await teach('Sí, gratis para huéspedes.');
  await page.getByText('Sí, gratis para huéspedes.').first().waitFor();
  assert.equal(await page.getByRole('button', { name: 'Enseñar la respuesta a: ¿Tienen estacionamiento?' }).count(), 0);
  checks.push('Enseñar la respuesta la guarda en Información y la quita de pendientes');
  await page.getByRole('button', { name: 'No hace falta contestar: ¿Aceptan mascotas?' }).click();
  await page.getByRole('heading', { name: 'Lo que no supo contestar' }).waitFor({ state: 'detached' });
  checks.push('«No hace falta» vacía la lista');

  // Probar: enseñar sin salir de la conversación.
  h.setScript(() => ({ ...missing, missing_question: '¿Tienen alberca?' }));
  await page.goto(`${base}/#/bot/${h.botId}/probar`);
  // El chat vacío invita a empezar con un toque; en el celular la pestaña abierta queda a la vista.
  await page.locator('.chat-start').getByRole('button', { name: '¿Cuánto cuesta?' }).waitFor();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.reload();
  await page.locator('.chat-start').waitFor();
  assert.ok(await page.evaluate(() => { const a = document.querySelector('.agent-tabs .active')!.getBoundingClientRect(); return a.left >= 0 && a.right <= innerWidth; }), 'la pestaña abierta se ve en el celular');
  await page.setViewportSize({ width: 1366, height: 1000 });
  checks.push('Probar: el chat vacío ofrece preguntas de un toque y la pestaña abierta se ve en el celular');
  await page.getByLabel('Mensaje de prueba').fill('y alberca?');
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();
  await page.getByText('No tiene ese dato en su información.').waitFor();
  await shot('probar');
  await accessible('probar');
  await page.getByRole('button', { name: 'Enseñarle la respuesta' }).click();
  await teach('Sí, techada y climatizada.');
  h.setScript(() => ({ messages: ['Sí, tenemos alberca techada y climatizada.'] }));
  await page.getByRole('button', { name: 'Preguntar otra vez' }).click();
  await page.getByText('Sí, tenemos alberca techada y climatizada.').waitFor();
  assert.ok((await store.listKnowledge(h.botId)).some((k) => k.title === '¿Tienen alberca?'));
  checks.push('En Probar se enseña la respuesta y se vuelve a preguntar ahí mismo');

  // Conversaciones: lo que contestó una persona se le enseña al agente.
  const conv = (await h.conversationFor('5215500000203'))!;
  await h.authed('POST', `/api/conversations/${conv.id}/send`, { text: 'Sí, aceptamos mascotas pequeñas sin costo.' });
  await page.goto(`${base}/#/conversation/${conv.id}`);
  await page.getByRole('button', { name: 'Enseñárselo al agente' }).click();
  assert.equal(await dialog.getByLabel('Pregunta del cliente').inputValue(), '¿Aceptan mascotas?');
  assert.equal(await dialog.getByLabel('Qué debe contestar').inputValue(), 'Sí, aceptamos mascotas pequeñas sin costo.');
  await shot('conversacion');
  const saved = page.waitForResponse((r) => r.url().endsWith('/unanswered/teach'));
  await dialog.getByRole('button', { name: 'Enseñar', exact: true }).click();
  assert.equal((await saved).status(), 200);
  assert.ok((await store.listKnowledge(h.botId)).some((k) => /mascotas pequeñas/.test(k.content)));
  checks.push('Lo que contestó una persona se enseña desde el chat');

  // Información: varios archivos a la vez, revisados juntos antes de guardar.
  const OFFICE = 'application/vnd.openxmlformats-officedocument';
  const price = (n: number) => ({ v: n, s: 1 });
  const listFile = (cafe: number) => ({ name: 'lista de precios.xlsx', mimeType: `${OFFICE}.spreadsheetml.sheet`, buffer: xlsx([{ name: 'Precios', rows: [['Producto', 'Precio', 'Costo'], ['Desayuno buffet', price(cafe), price(90)], ['Masaje relajante', price(850), price(300)], ['Traslado al aeropuerto', price(400), price(250)]] }]) });
  const wordFile = { name: 'politicas.docx', mimeType: `${OFFICE}.wordprocessingml.document`, buffer: docx(p('Políticas del hotel') + p('Desayuno buffet: $220') + p('Entrada 3 pm, salida 12 pm. Cancelación gratis hasta 48 horas antes.')) };
  h.setScript(() => ({ description: 'Hotel', catalog: 'Desayuno buffet: $220', hours: '', location: '', faq: '', other: 'Entrada 3 pm, salida 12 pm. Cancelación gratis hasta 48 horas antes.' }));
  await page.goto(`${base}/#/bot/${h.botId}/conocimiento`);
  await page.getByRole('heading', { name: 'Enséñale a tu agente' }).waitFor();
  await page.getByRole('heading', { name: 'Le falta saber' }).waitFor();
  const files = page.locator('.import-card input[type=file]');
  await files.setInputFiles([listFile(180), wordFile, { name: 'roto.docx', mimeType: `${OFFICE}.wordprocessingml.document`, buffer: Buffer.from('esto no es un Word') }]);
  await shot('archivos-elegidos');
  await page.getByRole('button', { name: 'Leer mi información' }).click();
  await page.getByRole('heading', { name: 'Revisa lo que aprendió' }).waitFor();
  await page.locator('.teach-list .is-error', { hasText: 'roto.docx' }).waitFor();
  assert.equal(await page.locator('.teach-list li').count(), 1, 'solo se queda el que falló, con su motivo');
  await page.getByText('Hay un precio que no coincide').waitFor();
  await page.getByText('¿Tus clientes pueden saber esto? Costo').waitFor();
  await shot('revisar');
  await accessible('revisar');
  // Cambiar de sección no borra lo que se está revisando.
  await page.goto(`${base}/#/bot/${h.botId}/probar`);
  await page.getByLabel('Mensaje de prueba').waitFor();
  await page.goto(`${base}/#/bot/${h.botId}/conocimiento`);
  await page.locator('.teach-doc', { hasText: 'politicas.docx' }).waitFor();
  await page.getByRole('button', { name: 'Quitar esas columnas' }).click();
  await page.getByText('¿Tus clientes pueden saber esto?', { exact: false }).waitFor({ state: 'detached' });
  const word = page.locator('.teach-doc', { hasText: 'politicas.docx' });
  await word.locator('summary').click();
  await word.getByLabel('Productos o servicios con precios').fill('Desayuno buffet: $180');
  await word.getByLabel('Otra información').click();
  await page.getByText('Hay un precio que no coincide').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Guardar y enseñar' }).click();
  await page.getByRole('heading', { name: 'De dónde aprendió' }).waitFor();
  const learned = async (source: string) => (await store.listKnowledge(h.botId)).filter((k) => k.source_name === source).map((k) => k.content).join('\n');
  assert.match(await learned('lista de precios.xlsx'), /Desayuno buffet.*180/);
  assert.doesNotMatch(await learned('lista de precios.xlsx'), /Costo/);
  assert.match(await learned('politicas.docx'), /Cancelación gratis/);
  await shot('fuentes');
  await accessible('fuentes');
  checks.push('Varios archivos (Excel y Word) se leen y revisan juntos: avisa de precios que no coinciden, de columnas privadas y del que no se pudo leer');

  // Una lista nueva con el mismo nombre reemplaza solo lo suyo.
  await files.setInputFiles([listFile(200)]);
  await page.getByRole('button', { name: 'Leer mi información' }).click();
  await page.getByText('Ya se lo habías enseñado: esto reemplaza lo que aprendió de ahí.').waitFor();
  await page.getByRole('button', { name: 'Guardar y enseñar' }).click();
  await page.getByRole('heading', { name: 'Revisa lo que aprendió' }).waitFor({ state: 'detached' });
  await waitFor(async () => /200/.test(await learned('lista de precios.xlsx')));
  assert.doesNotMatch(await learned('lista de precios.xlsx'), /180/);
  assert.match(await learned('politicas.docx'), /Cancelación gratis/, 'lo del otro archivo sigue');
  await page.getByRole('button', { name: 'Quitar politicas.docx' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Quitar', exact: true }).click();
  await page.getByRole('button', { name: 'Quitar politicas.docx' }).waitFor({ state: 'detached' });
  assert.equal(await learned('politicas.docx'), '');
  assert.ok((await store.listKnowledge(h.botId)).some((k) => /mascotas pequeñas/.test(k.content)), 'lo enseñado a mano se conserva');
  checks.push('Volver a subir un archivo reemplaza solo lo suyo y se puede quitar completo');

  // «Le falta saber»: se contesta en una línea y deja de pedirse.
  await page.getByRole('button', { name: 'Contestar: ¿Qué formas de pago aceptan?' }).click();
  await teach('Efectivo, tarjeta y transferencia.');
  await page.getByRole('button', { name: 'Contestar: ¿Qué formas de pago aceptan?' }).waitFor({ state: 'detached' });
  checks.push('«Le falta saber» se contesta ahí mismo');

  // Lo escrito y los archivos elegidos siguen ahí al usar otro botón de la pantalla o cambiar de sección.
  const box = page.locator('.import-card');
  const note = box.getByLabel('O pega un enlace o escribe lo que deba saber');
  const NOTE = 'El desayuno se sirve de 7 a 11 en la terraza y se puede pedir a la habitación.';
  const kept = async (after: string) => {
    assert.equal(await note.inputValue(), NOTE, `lo escrito sigue tras ${after}`);
    assert.equal(await page.locator('.teach-list li', { hasText: 'politicas.docx' }).count(), 1, `el archivo elegido sigue tras ${after}`);
  };
  await box.getByRole('button', { name: 'Quitar roto.docx' }).click(); // el que falló arriba sigue con su motivo hasta quitarlo
  await note.fill(NOTE);
  await files.setInputFiles([wordFile]);
  await page.getByRole('button', { name: 'Contestar: ¿Dónde están ubicados?' }).click();
  await teach('Calle Palma 10, Cancún.');
  await page.getByRole('button', { name: 'Contestar: ¿Dónde están ubicados?' }).waitFor({ state: 'detached' });
  await note.waitFor();
  await kept('contestar lo que le falta saber');
  await page.goto(`${base}/#/bot/${h.botId}/probar`);
  await page.getByLabel('Mensaje de prueba').waitFor();
  await page.goto(`${base}/#/bot/${h.botId}/conocimiento`);
  await note.waitFor();
  await kept('cambiar de sección');
  // Si la pantalla se redibuja mientras lee, lo leído llega a la revisión y la tarjeta queda vacía.
  let release = () => undefined as void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/knowledge/import', async (route) => { await held; await route.continue(); });
  await box.getByRole('button', { name: 'Leer mi información' }).click();
  await page.getByLabel('Tema', { exact: true }).fill('Alberca');
  await page.getByLabel('Contenido', { exact: true }).fill('Abre de 9 a 20 horas todos los días.');
  await page.getByRole('button', { name: 'Agregar', exact: true }).click();
  await page.getByText('Alberca', { exact: true }).first().waitFor();
  assert.equal(await box.getByRole('button', { name: 'Leer mi información' }).isDisabled(), true, 'no se lee dos veces lo mismo');
  release();
  await page.getByRole('heading', { name: 'Revisa lo que aprendió' }).waitFor();
  await page.unroute('**/knowledge/import');
  assert.equal(await note.inputValue(), '');
  assert.deepEqual(await page.locator('.teach-list li').allTextContents(), []);
  await page.getByRole('button', { name: 'Descartar', exact: true }).click();
  // Al cerrar sesión, quien entre después en la misma pestaña no ve lo que dejó la anterior.
  await note.fill(NOTE);
  await page.evaluate(async (path) => { const { state } = await import(path); window.dispatchEvent(new Event('sessionended')); state.me = null; }, '/js/core.js');
  await page.goto(`${base}/#/bot/${h.botId}/probar`);
  await page.getByLabel('Mensaje de prueba').waitFor();
  await page.goto(`${base}/#/bot/${h.botId}/conocimiento`);
  await note.waitFor();
  assert.equal(await note.inputValue(), '', 'cerrar sesión borra lo escrito');
  checks.push('Lo escrito y los archivos elegidos en «Enséñale a tu agente» no se pierden al usar otro botón, cambiar de sección o mientras lee');

  // Al crear un agente: varios archivos, y si uno falla se sigue con los demás.
  await page.goto(`${base}/#/agentes/nuevo`);
  await page.getByText('Mis archivos', { exact: true }).click();
  await page.locator('main').getByLabel('Archivos', { exact: true }).setInputFiles([listFile(180), wordFile, { name: 'roto.docx', mimeType: `${OFFICE}.wordprocessingml.document`, buffer: Buffer.from('esto no es un Word') }]);
  await shot('crear-archivos');
  await page.getByRole('button', { name: 'Siguiente →' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Seguir' }).click();
  await page.waitForURL('**/#/agentes/nuevo?paso=2');
  await page.getByText('Hay un precio que no coincide').waitFor({ state: 'attached' });
  await page.getByRole('button', { name: 'Quitar esas columnas' }).click();
  await page.getByText('Revisar o corregir lo que aprendió').click();
  await page.locator('.teach-doc', { hasText: 'politicas.docx' }).waitFor();
  await shot('crear-revisar');
  await accessible('crear-revisar');
  await page.getByRole('button', { name: 'Crear mi agente' }).click();
  await page.waitForURL(/#\/bot\/[0-9a-f-]+\/empezar$/);
  const created = page.url().split('/bot/')[1].split('/')[0];
  const names = new Set((await store.listKnowledge(created)).map((k) => k.source_name).filter(Boolean));
  assert.deepEqual([...names].sort(), ['lista de precios.xlsx', 'politicas.docx']);
  assert.ok((await store.listKnowledge(created)).every((k) => !/Costo/.test(k.content)), 'lo privado no se guardó');
  checks.push('Un agente nuevo aprende de varios archivos y cada uno guarda lo suyo');

  // Si se va a otra sección mientras se lee o se crea, al terminar no la regresa ni le redibuja la pantalla; lo leído queda guardado.
  const reading = { description: 'Hotel frente al mar.', sections: { catalog: 'Habitación doble — $1,800 por noche con desayuno', hours: '', location: 'Av. del Mar 100', faq: '', other: '' }, source: 'hotelpalmas.mx', truncated: false };
  const slow = async (target: string, answer: (route: Route) => Promise<void>) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let arrived = () => {};
    const started = new Promise<void>((resolve) => { arrived = resolve; });
    await page.route(target, async (route) => { arrived(); await gate; await answer(route); });
    return { started, release };
  };
  /** Se va a Agentes con la petición en camino, la deja terminar y comprueba que sigue ahí, con la misma pantalla. */
  const leaveMeanwhile = async (target: string, answer: (route: Route) => Promise<void>, start: () => Promise<void>, notice: string, redraws = false) => {
    const request = await slow(target, answer);
    await start();
    await request.started;
    await page.evaluate(() => { location.hash = '#/agentes'; });
    await page.getByRole('heading', { name: 'Agentes', level: 1 }).waitFor();
    await page.locator('main h1').evaluate((title) => { title.setAttribute('data-same-screen', ''); });
    request.release();
    await page.waitForFunction((said) => location.hash !== '#/agentes' || !!document.querySelector('dialog[open]') || [...document.querySelectorAll('#toast, #toast-alert')].some((t) => t.textContent?.includes(said)), notice);
    assert.equal(new URL(page.url()).hash, '#/agentes', 'sigue en la sección que eligió');
    if (!redraws) assert.equal(await page.locator('[data-same-screen]').count(), 1, 'la pantalla no se volvió a dibujar');
    assert.equal(await page.getByRole('dialog').count(), 0, 'sin preguntas de otra sección');
    await page.unroute(target);
  };
  const IMPORT = '**/api/onboarding/import**';
  const next = page.getByRole('button', { name: 'Siguiente →' });
  const openWizard = async () => { await page.evaluate(() => { location.hash = '#/agentes/nuevo'; }); await next.waitFor(); };
  await openWizard();
  await page.getByText('Mi página web', { exact: true }).click();
  await page.getByLabel('Dirección de tu página').fill('https://hotelpalmas.mx');
  await leaveMeanwhile(IMPORT, (route) => route.fulfill({ json: { needs_text: true, sections: reading.sections, source: 'hotelpalmas.mx' } }), () => next.click(), 'escribe ahí la información de tu negocio');
  await openWizard();
  assert.equal(await page.getByLabel('Lo escribo yo').isChecked(), true, 'al volver le pide escribirlo');
  await page.getByText('Mi página web', { exact: true }).click();
  await leaveMeanwhile(IMPORT, (route) => route.fulfill({ json: reading }), () => next.click(), 'Ya leímos tu información');
  await openWizard();
  await next.click();
  await page.waitForURL('**/#/agentes/nuevo?paso=2');
  checks.push('Irse a otra sección mientras lee su página no la regresa; al volver, sigue con lo leído');

  // Si vuelve antes de que termine, tampoco salta: está viendo otra vez el primer paso.
  await openWizard();
  await page.getByLabel('Dirección de tu página').fill('https://hotelpalmas.mx/precios');
  const early = await slow(IMPORT, (route) => route.fulfill({ json: reading }));
  await next.click();
  await early.started;
  await page.evaluate(() => { location.hash = '#/agentes'; });
  await page.getByRole('heading', { name: 'Agentes', level: 1 }).waitFor();
  await openWizard();
  early.release();
  await page.locator('#toast').filter({ hasText: 'Ya leímos tu información' }).waitFor();
  assert.equal(new URL(page.url()).hash, '#/agentes/nuevo');
  await page.unroute(IMPORT);
  await next.click();
  await page.waitForURL('**/#/agentes/nuevo?paso=2');

  // «Agregar más» en el segundo paso.
  await page.getByText('Revisar o corregir lo que aprendió').click();
  await page.getByLabel('O pega un enlace o escribe lo que deba saber').fill('Aceptamos mascotas pequeñas sin costo.');
  await leaveMeanwhile(IMPORT, (route) => route.fulfill({ json: { ...reading, source: 'Lo que escribiste', sections: { ...reading.sections, catalog: '', other: 'Aceptamos mascotas pequeñas.' } } }), () => page.getByRole('button', { name: 'Leer y agregar' }).click(), 'lo agregamos a lo que ya sabía');

  // Varios archivos y uno falla: sin nadie que conteste, sigue con los demás y lo dice al volver.
  await openWizard();
  await page.getByText('Mis archivos', { exact: true }).click();
  await page.locator('main').getByLabel('Archivos', { exact: true }).setInputFiles([listFile(180), { name: 'roto.docx', mimeType: `${OFFICE}.wordprocessingml.document`, buffer: Buffer.from('esto no es un Word') }]);
  await leaveMeanwhile(IMPORT, (route) => route.continue(), () => next.click(), 'Ya leímos tu información');
  await openWizard();
  await next.click();
  await page.waitForURL('**/#/agentes/nuevo?paso=2');
  await page.getByText('Esto no se agregó').waitFor();
  await page.getByText('roto.docx').first().waitFor();
  checks.push('También con «Agregar más» y con un archivo que no se pudo leer, que se avisa al volver');

  await leaveMeanwhile('**/api/chatbots/wizard', (route) => route.continue(), () => page.getByRole('button', { name: 'Crear mi agente' }).click(), 'Tu agente quedó creado', true);
  await waitFor(async () => await page.locator('main').getByRole('link', { name: /Asistente de Cuenta de pruebas/ }).count() >= 2 || await page.locator('main').getByText('Asistente de Cuenta de pruebas').count() >= 2);
  checks.push('Irse mientras se crea el agente tampoco la regresa');

  // Chat web: el visitante toca una pregunta rápida; al volver a abrir la página ya no estorban.
  const ch = await store.createChannel({ account_id: h.accountId, chatbot_id: h.botId, type: 'webchat', name: 'Sitio', config: { title: 'Hotel Palmas', welcome_message: '¡Hola! ¿Qué necesitas?', color: '#128c7e', quick_replies: ['¿Qué horario tienen?', 'Quiero reservar'] } });
  await page.goto(`${base}/#/channel/${ch.id}`);
  await page.getByLabel('Preguntas rápidas (opcional)').waitFor();
  assert.equal(await page.getByLabel('Preguntas rápidas (opcional)').inputValue(), '¿Qué horario tienen?\nQuiero reservar');
  h.setScript(() => ({ messages: ['Con gusto, ¿para qué fecha?'] }));
  const visitor = await browser.newPage({ viewport: { width: 390, height: 800 }, deviceScaleFactor: shots ? 2 : 1 });
  visitor.on('pageerror', (e) => errors.push(e.message));
  await visitor.goto(`${base}/webchat-demo.html?channel=${ch.webhook_token}`);
  await visitor.getByRole('button', { name: 'Chatea con nosotros' }).click();
  const quick = visitor.getByRole('button', { name: 'Quiero reservar' });
  await quick.waitFor();
  await shot('chat-web', visitor);
  await quick.click();
  await visitor.getByText('Con gusto, ¿para qué fecha?').waitFor({ timeout: 15_000 });
  assert.equal(await quick.isDisabled(), true);
  // En el celular el chat ocupa toda la pantalla, y leer un mensaje de arriba no lo regresa al final en cada consulta.
  const inChat = <T,>(fn: (root: ShadowRoot) => T) => visitor.evaluate(`(${fn})([...document.querySelectorAll('div')].find((d) => d.shadowRoot).shadowRoot)`) as Promise<T>;
  assert.deepEqual(await inChat((r) => { const b = r.querySelector('.panel')!.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; }), [0, 0, 390, 800]);
  assert.equal(await visitor.getByRole('button', { name: /Chatea con nosotros/ }).isVisible(), false);
  h.setScript(() => ({ messages: ['Con gusto. ¿A qué hora llegan?'] }));
  await visitor.getByLabel('Mensaje', { exact: true }).fill(`${'Llegamos por la noche y queremos cenar.\n'.repeat(40)}¿Nos esperan?`);
  await visitor.getByRole('button', { name: 'Enviar', exact: true }).click();
  await visitor.getByText('Con gusto. ¿A qué hora llegan?').waitFor({ timeout: 15_000 });
  await shot('chat-web-celular', visitor);
  await inChat((r) => { r.querySelector('.list')!.scrollTop = 0; });
  await visitor.waitForTimeout(3500);
  assert.equal(await inChat((r) => r.querySelector('.list')!.scrollTop), 0);
  checks.push('Chat web en el celular: pantalla completa y se puede leer hacia arriba sin que salte');
  await visitor.reload();
  await visitor.getByRole('button', { name: /Chatea con nosotros/ }).click();
  await visitor.getByText('Con gusto, ¿para qué fecha?').waitFor();
  assert.equal(await quick.count(), 0);
  checks.push('Chat web: la pregunta rápida se envía con un toque y no reaparece en una conversación empezada');

  assert.deepEqual(errors, []);
  process.stdout.write(`${JSON.stringify({ checks, errors }, null, 2)}\n`);
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
}
