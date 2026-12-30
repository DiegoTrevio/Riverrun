/**
 * Un cliente de reclutamiento con su propia cuenta: el giro se elige al crear el perfil, su agente nace con las
 * preguntas y reglas de su giro, y ni otro cliente ve lo suyo ni él lo de otro.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { businessTemplate, chatbotFromTemplate } from '../src/templates/business.js';
import { buildAgent, wizardDefaults, WizardSchema, withTemplateDefaults } from '../src/templates/agent-builder.js';
import { createHarness, dbAvailable, pool, waitFor } from './harness.js';

const wizard = (name: string, scope: Record<string, unknown> = {}) => ({
  company: { name, business_type: 'reclutamiento', description: 'Agencia que recluta personal operativo para empresas de Monterrey.', location: 'Monterrey' },
  scope,
  knowledge: { sections: { catalog: 'Vacante: montacarguista. Sueldo: $3,200 semanales. Zona Apodaca.', hours: '', location: '', faq: '', other: '' }, documents: [], extra: '', sources: [] },
});
const build = (scope?: Record<string, unknown>) => buildAgent(WizardSchema.parse(withTemplateDefaults(wizard('Talento Norte', scope))));

test('reclutamiento: pregunta a candidatos y a empresas lo suyo, cada dato completo', () => {
  assert.equal(wizardDefaults('reclutamiento').scope.role, 'filter');
  const { data_fields, prompt, service } = build();
  assert.deepEqual(data_fields.map((f) => f.label), [
    'Nombre', 'Ciudad o zona',
    'Si busca trabajo: qué vacante o puesto le interesa',
    'Si busca trabajo: qué experiencia tiene en ese puesto',
    'Si busca trabajo: qué turno puede cubrir',
    'Si busca personal: nombre de la empresa',
    'Si busca personal: qué puestos necesita cubrir y cuántas personas',
    'Si busca personal: para cuándo lo necesita',
  ]);
  assert.match(prompt, /- La persona manda su CV o pregunta por el avance de su postulación\n/);
  assert.equal(service, null);
  assert.equal(build({ role: 'book' }).service?.name, 'Entrevista o llamada');
});

test('reclutamiento: habla de vacantes, no promete, no discrimina ni pide documentos o dinero', () => {
  const { rules } = build();
  assert.match(rules.allowed_topics, /^Talento Norte: vacantes.*, precios, horarios y ubicación$/);
  assert.doesNotMatch(build({ prices: 'no' }).rules.allowed_topics, /precios/);
  const text = rules.custom_rules.join('\n');
  for (const re of [/nunca inventes vacantes, sueldos/, /si está cubierta o pausada, dilo/, /no mezcles datos de una vacante con otra/, /Primero entiende si la persona busca trabajo/, /Nunca prometas una contratación/, /por edad, género, embarazo/, /INE, CURP/, /Nunca pidas dinero/]) assert.match(text, re);
  const simple = chatbotFromTemplate({ business_type: 'reclutamiento', company: 'Talento Norte', assistant_name: '', description: '' });
  assert.deepEqual([simple.flow.on_goal_action, simple.rules.booking_enabled, simple.personality.formality], ['handoff', false, 'usted']);
  assert.equal(businessTemplate('no-existe').key, 'otro');
});

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
before(async () => { if (ok) h = await createHarness(); });
after(async () => { if (h) await h.app.close(); await pool.end(); });

const PASS = 'Pz-418-Qx-518-Kv';
let n = 0;
/** Alta completa como la hace la cuenta maestra: perfil, enlace, dueño con su contraseña y su agente. */
async function client(name: string, email: string) {
  const made = await h.authed('POST', '/api/accounts', { name, business_type: 'reclutamiento', owner: { name: 'Dueño', email } });
  assert.equal(made.statusCode, 200, made.body);
  const token = decodeURIComponent(made.json().invitation.link.split('#/invitacion/')[1]);
  const joined = await h.app.inject({ method: 'POST', url: '/api/invitation/accept', remoteAddress: `10.9.1.${++n}`, headers: { 'user-agent': 'Prueba' }, payload: { token, name: 'Dueño', password: PASS, accept_terms: true } });
  assert.equal(joined.statusCode, 200, joined.body);
  const api = await h.loginAs(email, PASS);
  const bot = await api('POST', '/api/chatbots/wizard', wizard(name));
  assert.equal(bot.statusCode, 200, bot.body);
  return { id: made.json().id as string, api, bot: bot.json().id as string };
}

t('dos clientes de reclutamiento: cada uno con su giro, su agente, su información y sus candidatos, sin cruzarse', async () => {
  const a = await client('Talento Norte', 'dueno@talento-norte.mx');
  const b = await client('Personal Sur', 'dueno@personal-sur.mx');
  const saved = (await pool.query('SELECT business_type FROM accounts WHERE id = ANY($1)', [[a.id, b.id]])).rows;
  assert.deepEqual(saved.map((r) => r.business_type), ['reclutamiento', 'reclutamiento']);

  // Un candidato le escribe por WhatsApp al primero.
  h.setScript(() => ({ messages: ['Con gusto.'] }));
  await a.api('PUT', `/api/chatbots/${a.bot}`, { active: true });
  const wa = await a.api('POST', '/api/channels', { type: 'whatsapp', name: 'WhatsApp', chatbot_id: a.bot });
  assert.equal(wa.statusCode, 200, wa.body);
  h.token = wa.json().webhook_token;
  await h.webhook('Busco trabajo de montacarguista', { instance: wa.json().config.instance, phone: '5218112223344' });
  await waitFor(async () => (await a.api('GET', '/api/conversations')).json().length === 1);
  const conv = (await a.api('GET', '/api/conversations')).json()[0].id;

  assert.deepEqual((await b.api('GET', '/api/conversations')).json(), []);
  assert.deepEqual((await b.api('GET', '/api/channels')).json().filter((c: any) => c.type === 'whatsapp'), []);
  assert.deepEqual((await b.api('GET', '/api/chatbots')).json().map((x: any) => x.id), [b.bot]);
  for (const url of [`/api/conversations/${conv}`, `/api/chatbots/${a.bot}`, `/api/chatbots/${a.bot}/knowledge`, `/api/channels/${wa.json().id}`]) {
    assert.equal((await a.api('GET', url)).statusCode, 200, url);
    assert.equal((await b.api('GET', url)).statusCode, 404, url);
  }
  assert.doesNotMatch((await b.api('GET', `/api/conversations?account_id=${a.id}`)).body, /8112223344/, 'pedir la otra cuenta no la muestra');
});

t('un tipo de negocio que no existe se rechaza sin crear la cuenta; sin elegirlo, todo sigue como antes', async () => {
  assert.equal((await h.authed('POST', '/api/accounts', { name: 'Giro raro', business_type: 'no-existe' })).statusCode, 400);
  assert.equal((await pool.query(`SELECT 1 FROM accounts WHERE name = 'Giro raro'`)).rows.length, 0);
  const plain = await h.authed('POST', '/api/accounts', { name: 'Sin giro' });
  assert.equal(plain.statusCode, 200);
  assert.equal(plain.json().business_type, '');
});
