/**
 * Lo que el sistema le escribe al cliente al agendar (sin la IA) sale en el idioma y el trato del asistente: el horario
 * que se acaba de ocupar, el que no existe y el enlace o la persona de una llamada.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, sleep, waitFor } from './harness.js';
const { callDetailsMessage, slotFallback, slotTakenMessage } = await import('../src/engine/booking-messages.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let staffId = '';

const ENGLISH_SLOT = /\b(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, [A-Z][a-z]+ \d{1,2} at \d{1,2}:\d{2} [AP]M\b/;
const SPANISH = /ese horario|ocupar|ofrecer|acomoda|enlace|videollamada|llamará|disponible|lunes|martes|miércoles|jueves|viernes|sábado|domingo| o /i;
const slotIn = (prompt: string) => [...prompt.matchAll(/`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})` \(/g)].at(-1)![1];
const to = (phone: string) => h.sent.filter((s) => s.to === phone).map((s) => s.text);

async function speak(personality: Record<string, unknown>) {
  const r = await h.authed('PUT', `/api/chatbots/${h.botId}`, { personality });
  assert.equal(r.statusCode, 200, r.body);
}
/** Un solo servicio activo por prueba: así se sabe qué horarios se ofrecen. */
async function onlyService(body: Record<string, unknown>): Promise<string> {
  await pool.query('UPDATE services SET active = false WHERE account_id = $1', [h.accountId]);
  const r = await h.authed('POST', '/api/services', { account_id: h.accountId, duration_minutes: 60, min_notice_minutes: 0, max_days_ahead: 10, ...body });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().id;
}
async function say(text: string, phone: string) {
  const r = await h.webhook(text, { phone });
  assert.equal(r.statusCode, 200, r.body);
  await waitFor(() => to(phone).length > 0);
  await sleep(300);
  await h.idle();
}
const booking = (serviceId: string, slot: string) => ({ action: 'book', service_id: serviceId, slot, appointment_id: '' });

/** El horario que eligió el cliente se ocupa mientras la IA piensa. */
function takenWhileThinking(serviceId: string, reply: string) {
  h.reset();
  h.setScript(async (req: any) => {
    const slot = slotIn(req.messages[0].content);
    const taken = await h.authed('POST', '/api/appointments', { service_id: serviceId, slot, customer_name: 'Otra persona' });
    assert.equal(taken.statusCode, 200, taken.body);
    return { messages: [reply], booking: booking(serviceId, slot) };
  });
}
/** La IA insiste en un horario que no existe. */
function impossibleSlot(serviceId: string, reply: string) {
  h.reset();
  h.setScript(() => ({ messages: [reply], booking: booking(serviceId, '2020-01-01T03:00') }));
}

test('sin horarios que ofrecer también se contesta en el idioma y el trato del asistente', () => {
  assert.match(slotFallback(null, 'en'), /^I don't have any times available/);
  assert.match(slotFallback(null, 'usted'), /permítame .* le aviso/);
  assert.match(slotFallback(null, 'tu'), /déjame .* te aviso/);
  assert.equal(slotTakenMessage([], 'en'), 'Sorry, that time was just taken. Can I offer you another day?');
  assert.match(slotTakenMessage([], 'usted'), /¿Le puedo ofrecer otro día\?/);
  assert.match(slotTakenMessage(['A', 'B'], 'en'), /offer you A or B\./);
  assert.match(slotTakenMessage(['A'], 'en'), /offer you A\./);
  assert.equal(callDetailsMessage({ kind: 'call' }, 'en'), '', 'sin persona ni enlace no se agrega nada');
  assert.equal(callDetailsMessage({ kind: 'call', assigned_user_name: 'Sam' }, 'usted'), '📞 Le llamará Sam a esa hora.');
});

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot({ rules: { booking_enabled: true } });
  staffId = (await h.addUser({ account_id: h.accountId, email: 'sam@team.test', password: 'Pz-919-Qx-920-Kv', name: 'Sam', role: 'agent' })).id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

// Los ajustes de la cuenta siguen en español: manda el idioma del asistente, el mismo en que contesta la IA.
t('en inglés: el horario que se acaba de ocupar y los que se ofrecen salen en inglés', async () => {
  await speak({ language: 'English (United States)' });
  const id = await onlyService({ name: 'Guided tour', kind: 'appointment' });
  takenWhileThinking(id, 'Done! Your tour is booked.');
  await say('I want to book the last tour you have', '5215561000001');
  const [text] = to('5215561000001');
  assert.match(text, /that time was just taken/i);
  assert.match(text, ENGLISH_SLOT);
  assert.match(text, / or /);
  assert.doesNotMatch(text, SPANISH);
});

t('en inglés: si la IA propone un horario que no existe, los horarios reales se ofrecen en inglés', async () => {
  await speak({ language: 'English (United States)' });
  const id = await onlyService({ name: 'Guided tour', kind: 'appointment' });
  impossibleSlot(id, 'Done! Your tour is booked.');
  await say('Can I come at 3 in the morning?', '5215561000002');
  const [text] = to('5215561000002');
  assert.match(text, /that time isn't available/i);
  assert.match(text, /Guided tour/);
  assert.match(text, ENGLISH_SLOT);
  assert.doesNotMatch(text, SPANISH);
});

t('en inglés: el enlace de la videollamada y quién llama salen en inglés', async () => {
  await speak({ language: 'English (United States)' });
  const book = async (id: string, phone: string) => {
    h.reset();
    h.setScript((req: any) => ({ messages: ['Done! Your call is booked.'], booking: booking(id, slotIn(req.messages[0].content)) }));
    await say('Please book me a call', phone);
    return to(phone).at(-1)!;
  };
  const video = await onlyService({ name: 'Video intro', kind: 'call', call_mode: 'video', location: 'https://meet.example.com/sam', assigned_user_ids: [staffId] });
  assert.equal(await book(video, '5215561000003'), '📹 Here is the link for your video call with Sam: https://meet.example.com/sam');
  const phone = await onlyService({ name: 'Phone intro', kind: 'call', assigned_user_ids: [staffId] });
  assert.equal(await book(phone, '5215561000004'), '📞 Sam will call you at that time.');
});

t('en español: de usted no se tutea y de tú queda como siempre', async () => {
  const id = await onlyService({ name: 'Visita guiada', kind: 'appointment' });
  await speak({ language: 'español de México', formality: 'usted' });
  takenWhileThinking(id, 'Listo, quedó agendada su visita.');
  await say('Quiero agendar la última visita', '5215561000005');
  assert.match(to('5215561000005')[0], /se acaba de ocupar\. Le puedo ofrecer .+ a las .+ o .+\. ¿Cuál le acomoda\?/);
  await speak({ language: 'español de México', formality: 'tu' });
  impossibleSlot(id, 'Listo, quedó agendada tu visita.');
  await say('¿Puedo ir a las 3 de la mañana?', '5215561000006');
  assert.match(to('5215561000006')[0], /^Ese horario no lo tengo disponible\. Para Visita guiada te puedo ofrecer .+ o .+\. ¿Cuál te acomoda\?$/);
});
