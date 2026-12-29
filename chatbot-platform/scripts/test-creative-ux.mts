/**
 * Prueba en navegador de Contenido y Publicidad: crear un producto, pedir un video desde guion en modo cine (cotizar,
 * confirmar el máximo), ver la revisión en la galería y corregir ese video con un clic; conceptos de anuncio en
 * Publicidad; accesibilidad (axe) y celular sin desbordamiento. El motor es el simulado de las pruebas.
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
const name = 'creative_ux_' + randomUUID().replaceAll('-', '');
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
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const lastMotorJob = () => [...fake.jobs.values()].at(-1)!;
let motorJobs = 0;
/** El panel avisa que creó el trabajo y el motor (simulado) lo recibe; se envía en segundo plano. */
async function createdOnMotor(page?: import('playwright').Page) {
  for (let i = 0; i < 100 && fake.jobs.size <= motorJobs; i++) await new Promise((r) => setTimeout(r, 100));
  const shown = page ? (await page.locator('.form-error, .banner.danger, [role=alert]').allTextContents()).join(' | ') : '';
  assert.equal(fake.jobs.size, motorJobs + 1, `el motor recibió el trabajo ${shown}`);
  motorJobs = fake.jobs.size;
}

async function axeClean(page: import('playwright').Page, label: string) {
  await page.evaluate(axe);
  const v = await page.evaluate(async () => (await (window as any).axe.run(document.querySelector('main') ?? document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }))
    .violations.filter((x: any) => ['serious', 'critical'].includes(x.impact)).map((x: any) => `${x.id}: ${x.nodes.map((n: any) => n.target.join(' ')).slice(0, 3).join(', ')}`));
  assert.deepEqual(v, [], label);
}

try {
  await h.createBot({});
  // El perfil empieza sin el complemento: la cuenta maestra lo enciende desde Contenido (abajo).
  await pool.query(`UPDATE accounts SET creative_enabled = false, creative_monthly_usd = NULL WHERE id = $1`, [h.accountId]);
  fake.reset();
  await h.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(h.app.server.address() as any).port}`;
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const ix = h.cookie.indexOf('=');
  await context.addCookies([{ name: h.cookie.slice(0, ix), value: h.cookie.slice(ix + 1), url: base }]);
  await context.addInitScript((id) => localStorage.setItem('cp-account', id), h.accountId);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));

  // Menú: la cuenta maestra enciende Contenido y Publicidad en el perfil, con su tope de gasto.
  await page.goto(`${base}/#/agentes`);
  await page.getByRole('link', { name: 'Contenido', exact: true }).click();
  await page.getByRole('heading', { name: 'Activar en este perfil' }).waitFor();
  await page.getByLabel('Tope de gasto al mes (USD)', { exact: true }).fill('50');
  await page.getByRole('button', { name: 'Activar Contenido y Publicidad' }).click();
  await page.getByRole('heading', { name: 'Contenido', exact: true }).waitFor();
  await page.getByText('Este mes llevas USD 0.00 de USD 50.00.', { exact: false }).waitFor();
  const saved = (await pool.query(`SELECT creative_enabled, creative_monthly_usd FROM accounts WHERE id = $1`, [h.accountId])).rows[0];
  assert.deepEqual([saved.creative_enabled, Number(saved.creative_monthly_usd)], [true, 50], 'el complemento quedó encendido con su tope');
  await page.getByLabel('Nombre', { exact: true }).fill('Perfume Noir');
  await page.getByLabel('Precio, tal como lo muestras', { exact: true }).fill('$899 MXN');
  await page.getByLabel('Cómo quieres tus fotos y videos', { exact: true }).fill('Ambiente de noche elegante, luz cálida');
  await page.getByRole('button', { name: 'Crear producto' }).click();
  await page.getByRole('heading', { name: 'Contenido · Perfume Noir' }).waitFor();
  const product = (await pool.query(`SELECT id, brief FROM creative_products WHERE account_id = $1`, [h.accountId])).rows[0];
  assert.equal(product.brief, 'Ambiente de noche elegante, luz cálida');
  await axeClean(page, 'producto');
  checks.push('Menú Contenido, alta de producto con su pedido y pantalla del producto sin fallas de accesibilidad');

  // Video desde guion en modo cine: cotizar y confirmar el máximo.
  fake.estimate = { usd: 2.4, worst_usd: 5.1, free: false, items: [{ what: 'video cine 15 s', usd: 2.4 }], blocked: null };
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('video_guion');
  await page.getByLabel('Título del guion', { exact: true }).fill('Tu noche');
  await page.getByLabel('Lo que se ve en la escena 1', { exact: true }).fill('La botella sobre mármol negro');
  await page.getByLabel('Lo que se dice en la escena 1', { exact: true }).fill('Tu noche empieza aquí.');
  await page.getByLabel(/Usar modo cine/).check();
  await page.getByLabel('Movimiento de cámara', { exact: true }).selectOption('drone-orbit');
  await page.getByLabel('Colores', { exact: true }).selectOption('neon-rain-at-midnight');
  await page.getByRole('button', { name: 'Calcular costo' }).click();
  await page.getByText('Costo estimado USD 2.40 · máximo USD 5.10').waitFor();
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByText(/Lo máximo que puede costar.*USD 5\.10/).waitFor();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  const sent = lastMotorJob();
  assert.equal(sent.kind, 'video_guion');
  assert.deepEqual((sent.options as any).cine, { camara: 'drone-orbit', paleta: 'neon-rain-at-midnight' });
  assert.deepEqual((sent.options as any).guion.escenas, [{ visual: 'La botella sobre mármol negro', voz: 'Tu noche empieza aquí.' }]);
  const job = (await pool.query(`SELECT worst_usd FROM creative_jobs WHERE account_id = $1 AND kind = 'video_guion'`, [h.accountId])).rows[0];
  assert.equal(Number(job.worst_usd), 5.1);
  checks.push('Video desde guion con cámara y colores de cine: se cotiza, se confirma el máximo y el motor recibe solo las escenas con texto');

  // Termina con un video que la revisión marcó; la galería lo dice y «Corregir» llena el formulario.
  fake.finish(sent.job_id, { spent: 2.2, outputs: [{ path: 'output/estudio/videos/v-1a2b3c4d/1.mp4', kind: 'video', data: MP4, platform: '', format: 'v-1a2b3c4d-1',
    copy: { video_id: 'v-1a2b3c4d-1', guion: { titulo: 'Tu noche', escenas: [{ visual: 'La botella', voz: 'Tu noche empieza aquí.' }], cierre: '' }, idioma: 'es', revision: { ok: false, problemas: ['tiene partes en negro'], corregido: false } } }] });
  await h.fastForward();
  await page.reload();
  await page.getByText(/tiene partes en negro/).waitFor();
  await page.getByRole('button', { name: 'Corregir: Tu noche' }).click();
  await page.getByLabel('Qué hay que corregir', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Qué hay que corregir', { exact: true }).inputValue(), 'Arregla esto: tiene partes en negro');
  assert.equal(await page.getByLabel('Video de la galería', { exact: true }).inputValue(), 'v-1a2b3c4d-1');
  fake.estimate = { usd: 3.5, worst_usd: 3.5, free: false, items: [{ what: 'corregir 10 s', usd: 3.5 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  const fix = lastMotorJob();
  assert.equal(fix.kind, 'video_corregir');
  assert.deepEqual(fix.options, { video: 'v-1a2b3c4d-1', instruccion: 'Arregla esto: tiene partes en negro' });
  await page.getByRole('heading', { name: 'Galería' }).waitFor();
  await axeClean(page, 'galería y trabajos');
  if (process.env.CREATIVE_UX_SHOT) await page.screenshot({ path: process.env.CREATIVE_UX_SHOT, fullPage: true });
  checks.push('La galería muestra lo que la revisión encontró y «Corregir» pide el arreglo de ese mismo video');
  // Un trabajo a la vez por producto: termina la corrección antes de pedir en Publicidad.
  fake.finish(fix.job_id, { spent: 3 });
  await h.fastForward();

  // Publicidad: conceptos de anuncio con su formato.
  await page.getByRole('link', { name: 'Ver en Publicidad' }).click();
  await page.getByRole('heading', { name: 'Publicidad · Perfume Noir' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Corregir: Tu noche' }).count(), 0, 'Publicidad no muestra los videos de Contenido');
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('conceptos');
  await page.getByLabel('Formato', { exact: true }).selectOption('9:16');
  await page.getByLabel('Con el título y el botón del producto').check();
  fake.estimate = { usd: 0.48, worst_usd: 0.6, free: false, items: [{ what: '4 conceptos', usd: 0.48 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.deepEqual(lastMotorJob().options, { cantidad: 4, formato: '9:16', con_texto: true, idioma: 'es' });
  checks.push('Publicidad pide conceptos de anuncio (Ads Studio) con formato y texto del producto');
  fake.finish(lastMotorJob().job_id, { spent: 0.4 });
  await h.fastForward();

  // Publicidad: anuncios gráficos (Graphic ads) con estilo y nitidez; el texto del producto viene marcado.
  await page.reload();
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('anuncios_graficos');
  assert.ok(await page.getByLabel('Con el título, subtítulo y botón del producto').isChecked(), 'con texto por omisión');
  await page.getByLabel('Estilo', { exact: true }).selectOption('elegante');
  await page.getByLabel('Nitidez', { exact: true }).selectOption('4k');
  fake.estimate = { usd: 1.6, worst_usd: 1.6, free: false, items: [{ what: 'Anuncios gráficos', usd: 1.6 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.equal(lastMotorJob().kind, 'anuncios_graficos');
  assert.deepEqual(lastMotorJob().options, { estilo: 'elegante', cantidad: 2, formato: '1:1', resolucion: '4k', con_texto: true });
  await axeClean(page, 'anuncios gráficos');
  fake.finish(lastMotorJob().job_id, { spent: 1.5 });
  await h.fastForward();
  checks.push('Publicidad pide anuncios gráficos (Graphic ads) con estilo, nitidez y solo el texto del producto');

  // Publicidad: anuncios con promoción; la galería trae sus textos para copiar y el trabajo se repite con cambios.
  await page.reload();
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('anuncios');
  await page.getByLabel('Promoción (opcional)', { exact: true }).fill('2x1 este sábado');
  fake.estimate = { usd: 0.12, worst_usd: 0.24, free: false, items: [{ what: 'fondos', usd: 0.12 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  const adJob = lastMotorJob();
  const adOptions = { plataformas: ['meta'], objetivo: 'whatsapp', variantes: 3, promocion: '2x1 este sábado' };
  assert.deepEqual({ ...(adJob.options as any), sin_generar: undefined }, { ...adOptions, sin_generar: undefined });
  fake.finish(adJob.job_id, { spent: 0.12, outputs: [{ path: 'output/anuncios/meta/meta-feed-1.jpg', kind: 'image', data: PNG_1PX, platform: 'meta', format: 'meta-feed',
    copy: { headline: 'Huele a ti', encabezado: 'Huele a ti', texto_principal: '2x1 este sábado. Ámbar que se queda.', descripcion: 'Pide el tuyo', angulo: 'beneficio' } }] });
  await h.fastForward();
  await page.reload();
  await page.getByText('Beneficio', { exact: true }).waitFor();
  await page.getByText('Textos del anuncio', { exact: true }).click();
  await page.getByText('2x1 este sábado. Ámbar que se queda.', { exact: true }).waitFor();
  await page.getByRole('img', { name: 'Facebook e Instagram · feed 4:5, Huele a ti', exact: true }).waitFor();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: /^Copiar los textos:/ }).click();
  await page.getByText('Copiado', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Texto principal: 2x1 este sábado. Ámbar que se queda.\nTítulo: Huele a ti\nDescripción: Pide el tuyo');
  await axeClean(page, 'textos del anuncio');
  await page.getByRole('button', { name: /^Repetir con cambios: Anuncios para redes/ }).click();
  assert.equal(await page.getByLabel('Promoción (opcional)', { exact: true }).inputValue(), '2x1 este sábado');
  await page.getByLabel('Escribir textos distintos a los que ya tienes').check();
  if (process.env.ADS_UX_SHOT) await page.screenshot({ path: process.env.ADS_UX_SHOT, fullPage: true });
  checks.push('Los anuncios traen su enfoque y sus textos para copiar, y el trabajo se repite con cambios');

  // Una pieza que no salió igual a la foto: no se ofrece para publicar hasta que alguien la compara y la confirma.
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  fake.finish(lastMotorJob().job_id, { spent: 0.12, outputs: [{ path: 'output/anuncios/meta/meta-feed-9.jpg', kind: 'image', data: PNG_1PX, platform: 'meta', format: 'meta-feed',
    copy: { headline: 'Frasco dudoso', revision: { ok: false, problemas: ['inventado: un moño dorado'], revisada: true, producto: 'redibujado' } } }] });
  await h.fastForward();
  await page.reload();
  const doubtful = page.locator('figure.cr-piece', { hasText: 'un moño dorado' });
  await doubtful.getByText('No pasó la revisión y no se puede publicar todavía.', { exact: true }).waitFor();
  await doubtful.getByText('Tu producto dibujado por IA', { exact: true }).waitFor();
  assert.equal(await doubtful.getByRole('link', { name: /^(Programar|Publicar en redes|Usar en anuncio)/ }).count(), 0);
  await axeClean(page, 'pieza por confirmar');
  await page.locator('#cr-photo-input').setInputFiles({ name: 'frasco.png', mimeType: 'image/png', buffer: PNG_1PX });
  await page.getByText('Fotos subidas', { exact: true }).waitFor();
  await doubtful.getByRole('button', { name: /^Comparar con mi foto:/ }).click();
  await page.getByRole('dialog').getByRole('img', { name: 'Tu foto del producto' }).first().waitFor();
  await axeClean(page, 'comparar con mi foto');
  if (process.env.FIDELITY_UX_SHOT) await page.screenshot({ path: process.env.FIDELITY_UX_SHOT });
  await page.getByRole('dialog').getByRole('button', { name: 'Sí es mi producto' }).click();
  await page.getByText('Confirmada por tu equipo', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Comparar con mi foto:/ }).count(), 0);
  checks.push('Una pieza que no pasó la revisión no se puede publicar hasta compararla con la foto y confirmarla');

  // Contenido: personaje de marca (AI Influencer) y luego un video con ese personaje desde la galería.
  await page.goto(`${base}/#/contenido/${product.id}`);
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('personaje');
  await page.getByLabel('Nombre del personaje', { exact: true }).fill('Luna');
  await page.getByLabel('Cómo es', { exact: true }).fill('Mujer de 30 años, cabello rizado y sonrisa amable');
  await page.getByLabel('Que lleve o use tu producto').check();
  fake.estimate = { usd: 0.05, worst_usd: 0.05, free: false, items: [{ what: 'personaje', usd: 0.05 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  const pj = lastMotorJob();
  assert.deepEqual(pj.options, { nombre: 'Luna', descripcion: 'Mujer de 30 años, cabello rizado y sonrisa amable', tipo: 'persona', voz: 'femenina', con_producto: true });
  fake.finish(pj.job_id, { spent: 0.05, outputs: [{ path: 'output/personajes/pj-1a2b3c4d.png', kind: 'image', data: PNG_1PX, platform: '', format: 'personaje-pj-1a2b3c4d', copy: { personaje: 'pj-1a2b3c4d', nombre: 'Luna' } }] });
  await h.fastForward();
  await page.reload();
  await page.getByRole('button', { name: 'Hacer un video con este personaje: Luna' }).click();
  assert.equal(await page.getByLabel('Presentador', { exact: true }).inputValue(), 'pj-1a2b3c4d');
  await page.getByLabel('Lo que se ve en la escena 1', { exact: true }).fill('Luna muestra el perfume');
  await page.getByLabel('Lo que se dice en la escena 1', { exact: true }).fill('Este es mi favorito.');
  fake.estimate = { usd: 1.2, worst_usd: 2, free: false, items: [{ what: 'video', usd: 1.2 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.equal((lastMotorJob().options as any).presentador, 'pj-1a2b3c4d');
  fake.finish(lastMotorJob().job_id, { spent: 1 });
  await h.fastForward();
  checks.push('El personaje de marca se crea y, desde la galería, presenta un video con un clic');

  // Contenido: desde la galería, cambiar el estilo de un video (Genjutsu Restyle) y que el personaje haga el movimiento
  // de ese video en la versión económica (Genjutsu Light).
  await page.goto(`${base}/#/contenido/${product.id}`);
  await page.getByRole('button', { name: 'Cambiar estilo: Tu noche' }).click();
  await page.getByLabel('Estilo', { exact: true }).selectOption('juguete');
  fake.estimate = { usd: 3.4, worst_usd: 3.4, free: false, items: [{ what: 'Cambiar el estilo de un video (5 s, 720p)', usd: 3.4 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.equal(lastMotorJob().kind, 'video_estilo');
  assert.deepEqual(lastMotorJob().options, { video: 'v-1a2b3c4d-1', estilo: 'juguete', instruccion: '' });
  fake.finish(lastMotorJob().job_id, { spent: 3.4 });
  await h.fastForward();
  await page.reload();
  await page.getByRole('button', { name: 'Copiar movimiento: Tu noche' }).click();
  await page.getByLabel('Quién hace el movimiento', { exact: true }).selectOption('pj-1a2b3c4d');
  await page.getByLabel('Versión económica (la mitad del precio; usa solo los primeros 15 s)').check();
  await axeClean(page, 'copiar movimiento con personaje');
  fake.estimate = { usd: 0.75, worst_usd: 0.75, free: false, items: [{ what: 'Copiar el movimiento (económico)', usd: 0.75 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.equal(lastMotorJob().kind, 'video_mover');
  assert.deepEqual(lastMotorJob().options, { video: 'v-1a2b3c4d-1', presentador: 'pj-1a2b3c4d', economico: true, instruccion: '' });
  fake.finish(lastMotorJob().job_id, { spent: 0.7 });
  await h.fastForward();
  checks.push('Desde la galería: cambiar el estilo de un video y que el personaje de marca copie su movimiento (versión económica)');

  // Contenido: fotos de estudio (Product shots) con estilo, y fotos con un modelo elegido.
  await page.goto(`${base}/#/contenido/${product.id}`);
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('fotos_estudio');
  await page.getByLabel('Estilo', { exact: true }).selectOption('lifestyle');
  await page.getByLabel('Formato', { exact: true }).selectOption('3:4');
  fake.estimate = { usd: 0.96, worst_usd: 0.96, free: false, items: [{ what: 'Fotos de estudio', usd: 0.96 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.deepEqual(lastMotorJob().options, { estilo: 'lifestyle', cantidad: 2, formato: '3:4' });
  fake.finish(lastMotorJob().job_id, { spent: 0.9 });
  await h.fastForward();
  await page.reload();
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('imagenes');
  await page.getByLabel('Modelo para los fondos (tu producto real va encima)', { exact: true }).selectOption('ideogram-4');
  fake.estimate = { usd: 0.3, worst_usd: 0.3, free: false, items: [{ what: 'fotos', usd: 0.3 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.deepEqual(lastMotorJob().options, { modelo_escena: 'ideogram-4' });
  await axeClean(page, 'fotos con modelo elegido');
  fake.finish(lastMotorJob().job_id, { spent: 0.3 });
  await h.fastForward();
  checks.push('Contenido pide fotos de estudio (Product shots) con estilo y fotos con el modelo de Higgsfield que se elija');

  // Ideas de fotos y guiones de video: se ven como tarjetas, se guardan o descartan y abren el formulario ya lleno.
  const freeJob = async (kind: string) => {
    fake.estimate = { usd: 0, worst_usd: 0, free: true, items: [], blocked: null };
    await page.goto(`${base}/#/contenido/${product.id}`);
    await page.reload();
    await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption(kind);
    if (kind === 'video_ideas') await page.getByLabel('Voz', { exact: true }).selectOption('presentador');
    await page.getByRole('button', { name: 'Crear', exact: true }).click();
    await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
    await createdOnMotor(page);
    return lastMotorJob();
  };
  const ideasJob = await freeJob('ideas');
  const proposed = { ideas: [
    { titulo: 'Noche de gala', angulo: 'Elegancia sin esfuerzo', pedido: 'La botella sobre un tocador de mármol con luz cálida' },
    { titulo: 'Mesa de playa', angulo: 'Frescura', pedido: 'La botella sobre arena clara al atardecer' }] };
  fake.finish(ideasJob.job_id, { spent: 0, outputs: [{ path: `output/estudio/ideas-${ideasJob.job_id}.json`, kind: 'json', data: Buffer.from(JSON.stringify(proposed)), platform: '', format: 'ideas' }] });
  await h.fastForward();
  await page.reload();
  await page.getByRole('heading', { name: 'Ideas', exact: true }).waitFor();
  assert.equal(await page.getByText(/Descargar .*JSON/).count(), 0, 'las ideas no se ofrecen como un archivo');
  await page.getByRole('button', { name: 'Guardar la idea: Noche de gala' }).click();
  await page.getByText('Guardada', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Descartar la idea: Mesa de playa' }).click();
  await page.getByText('La botella sobre arena clara al atardecer').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Crear esta foto: Noche de gala' }).click();
  assert.equal(await page.getByLabel('Tipo de trabajo', { exact: true }).inputValue(), 'variaciones');
  assert.equal(await page.getByLabel('Qué quieres en este trabajo (opcional)', { exact: true }).inputValue(), 'La botella sobre un tocador de mármol con luz cálida');
  const scriptsJob = await freeJob('video_ideas');
  const guiones = [{ titulo: 'Tu firma de noche', angulo: 'Seguridad', escenas: [{ visual: 'Manos abren la caja', voz: 'Hay noches que empiezan aquí.' }, { visual: 'La botella brilla', voz: 'Ámbar que se queda.' }], cierre: 'Escríbenos' }];
  fake.finish(scriptsJob.job_id, { spent: 0, outputs: [{ path: 'output/estudio-video/guiones/v-9a9b9c9d.json', kind: 'json', data: Buffer.from(JSON.stringify({ guiones })), platform: '', format: 'guiones', copy: { guiones } }] });
  await h.fastForward();
  await page.reload();
  await page.getByRole('heading', { name: 'Guiones de video' }).waitFor();
  await axeClean(page, 'ideas y guiones');
  if (process.env.IDEAS_UX_SHOT) await page.locator('section[aria-labelledby=cr-ideas]').screenshot({ path: process.env.IDEAS_UX_SHOT });
  await page.getByRole('button', { name: 'Hacer este video: Tu firma de noche' }).click();
  assert.equal(await page.getByLabel('Tipo de trabajo', { exact: true }).inputValue(), 'video_presentador');
  assert.equal(await page.getByLabel('Lo que se dice en la escena 2', { exact: true }).inputValue(), 'Ámbar que se queda.');
  fake.estimate = { usd: 1.2, worst_usd: 2, free: false, items: [{ what: 'video', usd: 1.2 }], blocked: null };
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.locator('dialog').getByRole('button', { name: 'Crear' }).click();
  await createdOnMotor(page);
  assert.equal(lastMotorJob().kind, 'video_presentador');
  assert.deepEqual((lastMotorJob().options as any).guion.escenas, guiones[0].escenas);
  fake.finish(lastMotorJob().job_id, { spent: 1 });
  await h.fastForward();
  checks.push('Las ideas de fotos y los guiones se ven, se guardan o descartan y se vuelven foto o video con el formulario lleno');

  // Navegación rápida: se cierra al cambiar de pantalla (antes se quedaba encima y no dejaba usar nada).
  await page.goto(`${base}/#/contenido`);
  await page.getByRole('heading', { name: 'Tus productos' }).waitFor();
  await page.keyboard.press('Control+k');
  await page.getByRole('dialog', { name: 'Navegación rápida' }).waitFor();
  await page.goBack();
  await page.getByRole('dialog', { name: 'Navegación rápida' }).waitFor({ state: 'detached' });
  checks.push('La navegación rápida se cierra al cambiar de pantalla');

  // Un pedido que el motor bloquea se explica y no se crea.
  fake.estimate = { usd: 0, worst_usd: 0, free: false, items: [], blocked: { code: 'blocked', message: 'resolucion: este modelo acepta 480p, 720p' } };
  const before = fake.jobs.size;
  await page.goto(`${base}/#/contenido/${product.id}`);
  await page.getByLabel('Tipo de trabajo', { exact: true }).selectOption('comercial');
  await page.getByLabel('Calidad', { exact: true }).selectOption('cine');
  await page.getByRole('button', { name: 'Crear', exact: true }).click();
  await page.getByText(/resolucion: este modelo acepta 480p, 720p/).waitFor();
  assert.equal(fake.jobs.size, before);
  checks.push('Un pedido bloqueado por el motor se explica antes de gastar');

  // Celular: sin desbordamiento.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${base}/#/contenido/${product.id}`);
  await page.getByRole('heading', { name: 'Contenido · Perfume Noir' }).waitFor();
  const wide = await page.evaluate(() => [...document.querySelectorAll('main *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1).slice(0, 6).map((e) => `${e.tagName}.${e.className}:${Math.round(e.getBoundingClientRect().right)}`));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `sin desbordamiento a 390 px: ${wide.join(', ')}`);
  checks.push('En el celular (390 px) la pantalla del producto cabe sin desbordarse');

  assert.deepEqual(errors, [], 'sin errores de JavaScript en la página');
  process.stdout.write(JSON.stringify({ checks, errors }, null, 2) + '\n');
} finally {
  await browser?.close();
  await h.app.close();
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}
