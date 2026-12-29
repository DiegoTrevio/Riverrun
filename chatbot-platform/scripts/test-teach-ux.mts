/** Navegador: enseñarle al agente lo que no supo contestar y las preguntas rápidas del chat web (base sintética local). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { chromium } from 'playwright';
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
