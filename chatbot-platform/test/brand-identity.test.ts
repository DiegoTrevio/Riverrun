/**
 * La identidad de cada negocio: se propone al leer su página, se guarda sin el complemento de Contenido ni el motor y se
 * aplica a su chat web, su página de reservas, sus cotizaciones, su equipo de agentes y (si lo tiene) al motor.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import PizZip from 'pizzip';
import { fake, fakeUrl, multipart } from './creative-fake.js';
import { png, serveSites, SVG_LOGO } from './site-fixtures.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { config } = await import('../src/config.js');
const { inspectTemplate, exampleTemplate } = await import('../src/quotes/template.js');
const { brandVoiceSection, quoteLook } = await import('../src/brand-identity.js');
const { pushBrand } = await import('../src/creative/brand.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let site: Awaited<ReturnType<typeof serveSites>>;
let a: { id: string }, b: { id: string };
let adminA: Session, adminB: Session, agentA: Session;
const PURPLE = png(120, 40, [122, 31, 162, 255]);
const answer = (over: Record<string, unknown> = {}) => JSON.stringify({ description: 'Clínica dental familiar.', catalog: 'Limpieza dental — $600', hours: 'Lunes a viernes de 9 a 7', location: '', faq: '', other: '',
  formality: 'usted', tone: ['cercano'], words: ['buenas manos', 'palabra inventada'], business_type: 'otro', ...over });
const upload = (who: Session, buffer: Buffer, url = '/api/brand-identity/logo') => {
  const m = multipart(buffer);
  return h.app.inject({ method: 'POST', url, payload: m.payload, headers: { cookie: who.cookie, 'content-type': m['content-type'] } });
};
const botFor = async (who: Session) => (await who('POST', '/api/chatbots', { name: 'Sofi' })).json();
const color = async (id: string) => (await pool.query(`SELECT config->>'color' AS c FROM channels WHERE id = $1`, [id])).rows[0].c;

before(async () => {
  site = await serveSites();
  if (!ok) return;
  h = await createHarness();
  config.allowPrivateWebhooks = true;
  a = await h.addAccount({ name: 'Clínica Sonrisa', admin: { email: 'admin@sonrisa.test', password: 'Pz-106-Qx-306-Kv' } });
  b = await h.addAccount({ name: 'Relojes Saltillo', admin: { email: 'admin@relojes.test', password: 'Pz-107-Qx-307-Kv' } });
  await h.addUser({ account_id: a.id, email: 'agente@sonrisa.test', password: 'Pz-108-Qx-308-Kv', role: 'agent' });
  adminA = await h.loginAs('admin@sonrisa.test', 'Pz-106-Qx-306-Kv');
  adminB = await h.loginAs('admin@relojes.test', 'Pz-107-Qx-307-Kv');
  agentA = await h.loginAs('agente@sonrisa.test', 'Pz-108-Qx-308-Kv');
});
after(async () => {
  site.close();
  if (h) await h.app.close();
  await pool.end();
});

t('leer la página propone el conocimiento y la identidad, sin guardar nada', async () => {
  h.reset(); h.setScript(() => answer());
  const r = await adminA('POST', '/api/onboarding/import', { url: `${site.base}/wordpress/` });
  assert.equal(r.statusCode, 200, r.body);
  const x = r.json();
  assert.equal(x.sections.catalog, 'Limpieza dental — $600');
  assert.equal(x.identity.profile.colors.primary.toLowerCase(), '#7a1fa2');
  assert.equal(x.identity.profile.voice.formality, 'usted');
  assert.deepEqual(x.identity.profile.voice.words_use, ['buenas manos'], 'una palabra que no está en la página no se atribuye a la marca');
  assert.equal(x.identity.logo, `data:image/svg+xml;base64,${Buffer.from(SVG_LOGO).toString('base64')}`);
  assert.equal(x.identity.pages.length, 3);
  assert.match(JSON.stringify(h.calls[0].messages), /Ortodoncia desde/, 'la IA también lee las páginas internas');
  const saved = (await adminA('GET', '/api/brand-identity')).json();
  assert.deepEqual([saved.profile, saved.has_logo], [{}, false]);
});

t('página con JavaScript: sin texto, igual entrega logo y colores y pide escribir lo demás', async () => {
  h.reset();
  const r = await adminA('POST', '/api/onboarding/import', { url: `${site.base}/javascript/` });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().needs_text, true);
  assert.equal(r.json().identity.profile.colors.primary.toLowerCase(), '#c2410c');
  assert.equal(h.calls.length, 0, 'no se gasta IA en una página vacía');
});

t('si la IA falla o está en pausa, la identidad de la página no se pierde', async () => {
  h.reset(); h.setScript(() => 'esto no es JSON');
  const broken = await adminA('POST', '/api/onboarding/import', { url: `${site.base}/wordpress/` });
  assert.equal(broken.statusCode, 200, broken.body);
  assert.equal(broken.json().needs_text, true);
  assert.ok(broken.json().notice);
  assert.ok(broken.json().identity.logo);
  await pool.query(`UPDATE accounts SET status = 'paused', pause_reason = 'manual' WHERE id = $1`, [a.id]);
  try {
    h.reset();
    const r = await adminA('POST', '/api/onboarding/import', { url: `${site.base}/wordpress/` });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().needs_text, true);
    assert.ok(r.json().notice, 'dice por qué no se leyó lo demás');
    assert.equal(h.calls.length, 0);
  } finally { await pool.query(`UPDATE accounts SET status = 'active', pause_reason = '' WHERE id = $1`, [a.id]); }
});

t('guardar sin complemento: pinta los chats web de fábrica, respeta el elegido a mano y llena solo lo vacío de cotizaciones', async () => {
  fake.reset();
  const bot = await botFor(adminA);
  const make = async (cfg: object) => (await adminA('POST', '/api/channels', { chatbot_id: bot.id, type: 'webchat', name: 'Chat', config: cfg })).json().id;
  const plain = await make({}), chosen = await make({ color: '#0a7cff' });
  await adminA('PUT', '/api/quote-settings', { business_email: 'ventas@sonrisa.mx' });
  const r = await adminA('PUT', '/api/brand-identity', { profile: { colors: { primary: '#7A1FA2' }, voice: { formality: 'usted', tone: ['cercano'] }, contact: { phone: '81 1234 5678', email: 'hola@sonrisa.mx' } } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().applied.webchats, 1);
  assert.equal(await color(plain), '#7a1fa2');
  assert.equal(await color(chosen), '#0a7cff');
  const q = (await pool.query(`SELECT business_phone, business_email FROM quote_settings WHERE account_id = $1`, [a.id])).rows[0];
  assert.deepEqual(q, { business_phone: '81 1234 5678', business_email: 'ventas@sonrisa.mx' });
  assert.equal(await color(await make({})), '#7a1fa2', 'un chat web nuevo nace con el color del negocio');
  // Al cambiar de color, siguen al nuevo los que llevaban el anterior.
  await adminA('PUT', '/api/brand-identity', { profile: { colors: { primary: '#0b5d3b' } } });
  assert.deepEqual([await color(plain), await color(chosen)], ['#0b5d3b', '#0a7cff']);
  assert.equal(fake.requests.length, 0, 'no se habla con el motor');
  assert.match(await brandVoiceSection(a.id), /de usted[\s\S]*cercano/);
});

t('datos inválidos se rechazan en español', async () => {
  for (const profile of [{ colors: { primary: 'rojo' } }, { contact: { email: 'no-es-correo' } }, { website: 'javascript:alert(1)' }]) {
    const r = await adminA('PUT', '/api/brand-identity', { profile });
    assert.equal(r.statusCode, 400, r.body);
  }
});

t('logo: se guarda, sale en la cotización y se manda al motor cuando toca; un archivo que no es imagen no pasa', async () => {
  fake.reset();
  assert.equal((await upload(adminA, Buffer.from('<svg onload="alert(1)"/>'))).statusCode, 400);
  const r = await upload(adminA, PURPLE);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().has_logo, true);
  assert.equal(fake.requests.length, 0);
  const got = await adminA('GET', '/api/brand-identity/logo');
  assert.equal(got.headers['content-type'], 'image/png');
  assert.deepEqual(got.rawPayload, PURPLE);
  const docx = exampleTemplate(await quoteLook(a.id));
  assert.deepEqual(inspectTemplate(docx).errors, []);
  const zip = new PizZip(docx);
  assert.ok(Object.keys(zip.files).some((f) => /^word\/media\/.+\.png$/.test(f)));
  assert.match(zip.file('word/document.xml')!.asText(), /0B5D3B/i);
  await pushBrand(a.id);
  assert.deepEqual(fake.requests.map((x) => `${x.method} ${x.path.split('/').slice(3).join('/')}`), ['POST marca/logo', 'PUT marca']);
  fake.reset();
  await pushBrand(a.id);
  assert.deepEqual(fake.requests.map((x) => x.method), ['PUT'], 'el logo no se vuelve a mandar');
});

t('la página de reservas muestra el color y el logo del negocio, y solo de ese negocio', async () => {
  const svc = (await adminA('POST', '/api/services', { name: 'Limpieza', duration_minutes: 30 })).json();
  const link = (await adminA('POST', '/api/booking-links', { name: 'Agenda', service_ids: [svc.id] })).json();
  const token = link.url.split('/').pop();
  const page = await h.app.inject({ method: 'GET', url: `/api/public/booking/${token}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.json().business.color, '#0b5d3b');
  const logo = await h.app.inject({ method: 'GET', url: page.json().business.logo });
  assert.equal(logo.statusCode, 200);
  assert.deepEqual(logo.rawPayload, PURPLE);
  assert.equal(logo.headers['x-content-type-options'], 'nosniff');
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/public/booking/no-existe-ese-to/logo' })).statusCode, 404);
});

t('permisos: ni un operador ni otro negocio la ven o la cambian', async () => {
  assert.equal((await agentA('GET', '/api/brand-identity')).statusCode, 403);
  assert.equal((await agentA('PUT', '/api/brand-identity', { profile: {} })).statusCode, 403);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/brand-identity' })).statusCode, 401);
  const other = await adminB('PUT', `/api/brand-identity?account_id=${a.id}`, { profile: { colors: { primary: '#ff8800' } } });
  assert.equal(other.statusCode, 200);
  assert.equal((await adminB('GET', '/api/brand-identity')).json().profile.colors.primary, '#ff8800', 'un administrador siempre guarda en su propia cuenta');
  assert.equal((await adminA('GET', '/api/brand-identity')).json().profile.colors.primary, '#0b5d3b');
  assert.equal((await adminB('GET', `/api/brand-identity/logo?account_id=${a.id}`)).statusCode, 404, 'no recibe el logo del otro negocio');
});

t('la configuración dice si ya hay identidad y quitar el logo lo quita de todos lados', async () => {
  const brand = async () => (await adminA('GET', '/api/onboarding/setup')).json().sections.find((s: any) => s.key === 'brand');
  assert.equal((await brand()).state, 'ok');
  const r = await adminA('DELETE', '/api/brand-identity/logo');
  assert.equal(r.json().has_logo, false);
  assert.equal((await adminA('GET', '/api/brand-identity/logo')).statusCode, 404);
  assert.equal((await quoteLook(a.id)).logo, null);
  await adminA('PUT', '/api/brand-identity', { profile: { colors: { primary: '' } } });
  assert.deepEqual([(await brand()).state, (await brand()).href], ['optional', '#/identidad']);
});
