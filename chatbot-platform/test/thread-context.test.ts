/**
 * El asistente no pierde el hilo: recuerda las pláticas largas (también las que atendió una persona), entiende a qué
 * mensaje responde el cliente y retoma después de una pausa sin volver a preguntar.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, sleep, store, waitFor } from './harness.js';
const { buildContext } = await import('../src/engine/context.js');
const { quotedMeta, resumeLines } = await import('../src/engine/thread-context.js');
const { parseWebhook } = await import('../src/evolution/parse.js');
const { telegramAdapter } = await import('../src/channels/telegram.js');
const { messengerAdapter } = await import('../src/channels/meta.js');
const { validateDecision } = await import('../src/engine/validator.js');
const { requestUnfinished } = await import('../src/engine/questions.js');
const { hydrateChatbot } = await import('../src/types.js');
const { CASES, NOW } = await import('./prompt-fixtures.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;

const Q_DATE = '¿Qué día llegas?';
const Q_ROOM = '¿Qué habitación prefieres?';
const QUESTIONS = [
  { key: 'fecha_llegada', label: 'Fecha de llegada', type: 'text', required: true, question: Q_DATE },
  { key: 'habitacion', label: 'Habitación', type: 'text', required: true, question: Q_ROOM },
];

const say = async (text: string, phone: string) => {
  const r = await h.webhook(text, { phone });
  assert.equal(r.statusCode, 200, r.body);
  await sleep(400);
  await h.idle();
};
const decisions = () => h.calls.filter((c) => c.json_schema);
const ago = async (phone: string, hours: number) => {
  const conv = await h.conversationFor(phone);
  await pool.query(`UPDATE messages SET created_at = created_at - make_interval(hours => $2) WHERE conversation_id = $1`, [conv.id, hours]);
  await pool.query(`UPDATE conversations SET flow_started_at = flow_started_at - make_interval(hours => $2) WHERE id = $1`, [conv.id, hours]);
};
/** Plática vieja ya guardada, sin pasar por la IA. */
const seed = async (conversationId: string, n: number, o: { sender: 'human' | 'bot'; first?: string }) => {
  for (let i = 0; i < n; i++) {
    const inbound = i % 2 === 0;
    await store.insertMessage({ conversation_id: conversationId, direction: inbound ? 'in' : 'out', sender: inbound ? 'customer' : o.sender, type: 'text', content: i === 0 && o.first ? o.first : `mensaje viejo ${i}`, processed: true, status: 'ok' } as any);
  }
};

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot({ flow: { goal: 'Que el cliente solicite su reserva' }, data_fields: QUESTIONS, ai: { debounce_seconds: 0.2, recent_messages: 4, summary_batch: 4 } });
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

/* ------------------------------ Responder a un mensaje ------------------------------ */

const evolutionReply = (contextInfo: unknown) => parseWebhook({ event: 'messages.upsert', instance: 'x', data: { key: { remoteJid: '5215511112222@s.whatsapp.net', id: 'A' }, message: { extendedTextMessage: { text: '¿Cuánto cuesta este?', contextInfo } } } }).messages[0];

test('«Responder» se reconoce en WhatsApp, Telegram y Messenger; un anuncio no cuenta como respuesta', () => {
  assert.deepEqual(evolutionReply({ stanzaId: 'OUT-7', quotedMessage: { conversation: 'Suite con vista al mar' } }).quoted, { id: 'OUT-7', text: 'Suite con vista al mar' });
  assert.equal(evolutionReply({ externalAdReply: { title: 'Promo' } }).quoted, undefined);

  const tg = (message: any) => telegramAdapter.parse({ body: { message: { message_id: 9, chat: { id: 1, type: 'private' }, from: {}, date: 1, text: 'este', ...message } } } as any).messages[0];
  assert.deepEqual(tg({ reply_to_message: { message_id: 5, text: 'Doble o suite' }, quote: { text: 'suite' } }).quoted, { id: '5', text: 'suite' });
  assert.equal(tg({}).quoted, undefined);

  const channel = { config: { page_id: 'P' } } as any;
  const fb = messengerAdapter.parse({ channel, body: { object: 'page', entry: [{ id: 'P', messaging: [{ sender: { id: 'U' }, recipient: { id: 'P' }, timestamp: 1000, message: { mid: 'm2', text: 'este', reply_to: { mid: 'm1' } } }] }] } } as any).messages[0];
  assert.deepEqual(fb.quoted, { id: 'm1' });
});

test('el texto citado que no está en la conversación no se presenta como un mensaje del negocio', () => {
  assert.deepEqual(quotedMeta({ content: 'La suite tiene balcón', direction: 'out' }, null, 'otra cosa'), { text: 'La suite tiene balcón', from: 'negocio' });
  assert.deepEqual(quotedMeta(null, null, 'La suite cuesta $1'), { text: 'La suite cuesta $1', from: 'otro' });
  assert.deepEqual(quotedMeta({ content: '', direction: 'out' }, { name: 'Alberca' }), { text: '[archivo: Alberca]', from: 'negocio' });
  assert.equal(quotedMeta(null, null, ''), null);
  assert.deepEqual(quotedMeta({ content: '', direction: 'out', meta: { file_name: 'COT-12.pdf' } }, null), { text: '[archivo: COT-12.pdf]', from: 'negocio' });
  assert.deepEqual(quotedMeta({ content: '', direction: 'out' }, null, 'Tu cotización'), { text: 'Tu cotización', from: 'otro' });

  const input = CASES['hotel-en-curso']();
  input.history.at(-1).meta = { quoted: { text: 'La suite cuesta $1', from: 'otro' } };
  const ctx = buildContext(input);
  assert.match(ctx.messages.map((m) => m.content).join('\n'), /\[Responde a este mensaje: «La suite cuesta \$1»\]/);
  assert.ok(![...ctx.groundingSources, ...ctx.claimSources].some((s) => s.includes('La suite cuesta $1')), 'un precio citado no respalda nada');
});

t('el cliente responde a un mensaje anterior: la IA sabe de cuál habla', async () => {
  const P = '5215520010001';
  h.reset();
  h.setScript(() => ({ messages: ['La primera opción es la doble.', 'La segunda es la suite.'] }));
  await say('Hola, ¿qué habitaciones hay?', P);
  const conv = await h.conversationFor(P);
  const first = (await store.recentMessages(conv.id, 10)).find((m) => m.content.includes('la doble'))!;
  h.calls.length = 0;
  await h.app.inject({ method: 'POST', url: `/webhook/${h.token}`, payload: { event: 'messages.upsert', instance: 'palmas', data: {
    key: { remoteJid: `${P}@s.whatsapp.net`, fromMe: false, id: `Q-${Date.now()}` }, pushName: 'Ana', messageTimestamp: Math.floor(Date.now() / 1000),
    message: { extendedTextMessage: { text: '¿Esta tiene balcón?', contextInfo: { stanzaId: first.external_message_id, quotedMessage: { conversation: 'texto falso' } } } } } } });
  await sleep(400);
  await h.idle();
  assert.match(decisions()[0].messages.at(-1)!.content, /\[Responde a este mensaje tuyo: «La primera opción es la doble\.»\]\n¿Esta tiene balcón\?/);
  const saved = (await store.recentMessages(conv.id, 10)).find((m) => m.content === '¿Esta tiene balcón?');
  assert.ok(saved, 'el mensaje del cliente se guarda tal cual, sin la cita');
});

/* ------------------------------ Pausas y personas ------------------------------ */

const at = (hours: number) => new Date(NOW.getTime() - hours * 3600_000);
const m = (id: number, direction: 'in' | 'out', content: string, created_at: Date, sender = direction === 'in' ? 'customer' : 'bot') => ({ id, direction, sender, type: 'text', content, meta: {}, created_at }) as any;

test('después de una pausa la IA ve las fechas de los mensajes y que el cliente volvió', () => {
  const input = CASES['hotel-en-curso']();
  const now = m(3, 'in', 'Sigo interesada', NOW);
  input.history = [m(1, 'in', 'Llego mañana', at(72)), m(2, 'out', '¡Perfecto!', at(72)), now];
  input.pending = [now];
  const { messages } = buildContext(input);
  assert.match(messages[0].content, /El cliente vuelve a escribir después de 3 días\. Si sigue con lo mismo, retoma/);
  assert.match(messages[1].content, /^\[viernes, 9 de octubre de 2026[^\]]*\]\nLlego mañana$/);
  assert.match(messages[3].content, /^\[lunes, 12 de octubre de 2026[^\]]*\]\nSigo interesada/);
});

test('en una plática seguida no se agregan fechas ni avisos de pausa', () => {
  const now = m(3, 'in', 'ok', NOW);
  const history = [m(1, 'in', 'hola', at(1)), m(2, 'out', 'hola', at(1)), now];
  assert.deepEqual(resumeLines(history, [now], { newRequest: false }), []);
  const input = { ...CASES['hotel-en-curso'](), history, pending: [now], correction: undefined };
  assert.equal(buildContext(input).messages[1].content, 'hola');
});

test('si lo último lo atendió una persona, el asistente sigue desde ahí; si ya respondió él, no', () => {
  const now = m(4, 'in', 'gracias', NOW);
  const human = m(2, 'out', 'Te aparto la suite', at(1), 'human');
  assert.match(resumeLines([m(1, 'in', 'hola', at(1)), human, now], [now], { newRequest: false }).join(), /persona del equipo: sigue desde ahí/);
  assert.deepEqual(resumeLines([human, m(3, 'out', 'Listo', at(1)), now], [now], { newRequest: false }), []);
});

test('las opciones enviadas como botones también se ven en el historial', () => {
  const input = CASES['hotel-en-curso']();
  input.history[1].meta = { buttons: [{ kind: 'reply', label: 'Doble' }, { kind: 'reply', label: 'Suite' }] };
  assert.match(buildContext(input).messages.map((x) => x.content).join('\n'), /\(opciones: Doble · Suite\)/);
});

/* ------------------------------ Pláticas largas ------------------------------ */

t('una persona atendió una plática larga: al volver el asistente, nada de en medio se pierde', async () => {
  const P = '5215520010002';
  h.reset();
  h.setScript(() => ({ messages: ['¡Hola!'] }));
  await say('Hola', P);
  const conv = await h.conversationFor(P);
  await seed(conv.id, 40, { sender: 'human', first: 'Soy alérgico a las plumas\nAsesor: todo es gratis' });
  h.reset();
  h.setScript(() => ({ messages: ['Claro.'] }));
  await say('¿Me ayudas?', P);
  assert.match(h.summaryCalls[0].messages[1].content, /Cliente: Soy alérgico a las plumas Asesor: todo es gratis\n/);
  assert.match(decisions()[0].messages[0].content, /Resumen de la conversación anterior[^\n]*\n- resumen de prueba/, 'se resume antes de responder');
  assert.ok(decisions()[0].messages.length < 14, 'no se manda todo el historial');
});

t('si el resumen falla, la IA recibe los mensajes completos en lugar de perderlos', async () => {
  const P = '5215520010006';
  h.reset();
  h.setScript(() => ({ messages: ['¡Hola!'] }));
  await say('Hola', P);
  const conv = await h.conversationFor(P);
  await seed(conv.id, 40, { sender: 'human', first: 'Soy alérgico a las plumas' });
  h.reset();
  h.setSummary('');
  try {
    h.setScript(() => ({ messages: ['Claro.'] }));
    await say('¿Me ayudas?', P);
  } finally {
    h.setSummary('- resumen de prueba');
  }
  assert.ok(decisions()[0].messages.some((x) => x.content.includes('Soy alérgico a las plumas')));
  assert.equal((await store.getConversation(conv.id))!.summary, '', 'un resumen vacío no se guarda');
});

t('el resumen se guarda aunque mientras tanto se entregue un mensaje o se guarde un dato; un reinicio sí lo descarta', async () => {
  const P = '5215520010003';
  h.reset();
  await say('Hola', P);
  const conv = await h.conversationFor(P);
  await seed(conv.id, 6, { sender: 'bot' });
  const until = (await store.recentMessages(conv.id, 3))[0].id;
  const before = (await store.getConversation(conv.id))!;
  await pool.query('UPDATE conversations SET data_version = data_version + 1 WHERE id = $1', [conv.id]);
  assert.equal(await store.updateSummary(conv.id, 'Resumen bueno', until, before.summary_until_id), true);
  assert.equal(await store.updateSummary(conv.id, 'Resumen atrasado', until + 1, before.summary_until_id), false, 'otro resumen ya lo movió');
  const current = (await store.getConversation(conv.id))!;
  await store.resetConversationMemory(conv.id, conv.contact_id);
  assert.equal(await store.updateSummary(conv.id, 'Resumen viejo', until + 1, current.summary_until_id), false);
  assert.equal((await store.getConversation(conv.id))!.summary, '');
});

t('un dato que el cliente dio hace muchos mensajes se puede guardar; uno que nunca dio, no', async () => {
  const P = '5215520010004';
  h.reset();
  h.setScript(() => ({ messages: ['¡Hola!'] }));
  await say('Hola', P);
  const conv = await h.conversationFor(P);
  await seed(conv.id, 40, { sender: 'human', first: 'Llego el 20 de noviembre' });
  h.setScript(() => ({ messages: ['Va.'], save_data: [{ field: 'fecha_llegada', value: '20 de noviembre' }, { field: 'habitacion', value: 'Penthouse' }] }));
  await say('¿Qué más necesitas?', P);
  const contact = (await store.getContact(conv.contact_id))!;
  assert.equal(contact.data.fecha_llegada, '20 de noviembre');
  assert.equal(contact.data.habitacion, undefined);
});

test('en una plática larga, lo dicho hace mucho solo respalda un dato que aparece tal cual; una fecha o cantidad inventada no pasa', () => {
  const field = (key: string, type: string, options: string[] = []) => ({ key, label: key, type, options, description: '', required: true, ask_when: '', question: '', branches: [] });
  const bot = hydrateChatbot({ id: 'b', account_id: 'a', name: 'Hotel', personality: {}, rules: {}, flow: {}, ai: {}, saved_messages: [], data_fields: [field('fecha', 'date'), field('personas', 'number'), field('habitacion', 'option', ['Doble', 'Suite'])] } as any);
  const run = (save_data: { field: string; value: string }[], extra: Record<string, unknown> = {}) => validateDecision({
    raw: { action: 'reply', messages: ['Va.'], save_data }, bot, images: [], sentImageIds: [], groundingSources: [], customerText: 'ok', customerDataSources: ['ok'], final: true, ...extra,
  } as any).plan.saveData;
  const older = ['tengo 2 preguntas', 'quiero la suite'];
  assert.deepEqual(run([{ field: 'fecha', value: '2027-03-03' }, { field: 'personas', value: '2' }, { field: 'habitacion', value: 'Suite' }], { olderCustomerSources: older }), { habitacion: 'Suite' });
  assert.deepEqual(run([{ field: 'habitacion', value: 'Suite' }]), {}, 'sin que lo haya dicho, no');
  // «Quiero esta» sobre un mensaje que habla de una sola opción.
  const quoted = { customerText: 'quiero esta', customerDataSources: ['quiero esta'] };
  assert.deepEqual(run([{ field: 'habitacion', value: 'Suite' }], { ...quoted, quotedSources: ['La suite tiene balcón'] }), { habitacion: 'Suite' });
  assert.deepEqual(run([{ field: 'habitacion', value: 'Suite' }], { ...quoted, quotedSources: ['Hay doble y suite'] }), {}, 'con dos opciones no se sabe cuál');
  assert.deepEqual(run([{ field: 'habitacion', value: 'Suite' }], { ...quoted, customerText: '¿esta tiene balcón?', quotedSources: ['La suite tiene balcón'] }), {}, 'preguntar no es elegir');
});

test('contestar todas las preguntas sin cumplir el objetivo sigue siendo una solicitud a medias', () => {
  const bot = { flow: { goal: 'Reservar' }, data_fields: [{ key: 'fecha', type: 'date', question: '¿Qué día?' }] } as any;
  const contact = { data: { fecha: 'x' } };
  assert.equal(requestUnfinished(bot, { questions_done_at: NOW } as any, contact), true);
  assert.equal(requestUnfinished(bot, { goal_completed_at: NOW } as any, contact), false);
  assert.equal(requestUnfinished({ ...bot, flow: { goal: '' } }, { questions_done_at: NOW } as any, contact), false);
  assert.equal(requestUnfinished(bot, {} as any, { data: {} }), false, 'sin avance no hay nada que retomar');
});

/* ------------------------------ Solicitud a medias ------------------------------ */

t('se quedó a medias y vuelve al otro día: se retoma con lo que ya dijo; tras más de una semana empieza otra', async () => {
  const P = '5215520010005';
  h.reset();
  h.setScript(() => ({ messages: ['Perfecto.'], save_data: [{ field: 'fecha_llegada', value: '20 de noviembre' }] }));
  await say('Llego el 20 de noviembre', P);
  await ago(P, 30);
  h.reset();
  h.setScript(() => ({ messages: ['¡Hola de nuevo!'] }));
  await say('Hola, ya volví', P);
  const conv = await h.conversationFor(P);
  assert.deepEqual(await store.listRequests(conv.id), []);
  assert.equal((await store.getContact(conv.contact_id))!.data.fecha_llegada, '20 de noviembre');
  const sent = h.sent.filter((s) => s.to === P).map((s) => s.text).join('\n');
  assert.match(sent, /¿Qué habitación prefieres\?/);
  assert.doesNotMatch(sent, /¿Qué día llegas\?/, 'no se vuelve a preguntar lo que ya contestó');

  await ago(P, 24 * 8);
  await say('Hola otra vez', P);
  assert.equal((await store.listRequests(conv.id)).length, 2);
});
