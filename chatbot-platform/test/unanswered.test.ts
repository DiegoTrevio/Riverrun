/** Lo que el agente no supo contestar: se anota, se junta por pregunta y se le enseña con un clic. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, store, waitFor } from './harness.js';
const { cleanQuestion, questionKey, questionTitle, unansweredFrom } = await import('../src/engine/unanswered.js');
const { claimText, factText } = await import('../src/engine/knowledge-facts.js');

const dbOk = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !dbOk && 'PostgreSQL no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
before(async () => { if (dbOk) { h = await createHarness(); await h.createBot(); } });
after(async () => { if (h) await h.app.close(); await pool.end(); });

const url = (path = '') => `/api/chatbots/${h.botId}/unanswered${path}`;
const pending = async () => (await h.authed('GET', url())).json().questions as { key: string; question: string; times: number; reason: string; conversations: { id: string }[] }[];
const ask = async (text: string, phone: string, reply: Record<string, unknown>) => {
  h.reset();
  h.setScript(() => reply);
  await h.webhook(text, { phone });
  await waitFor(() => h.sent.some((x) => x.to === phone));
  await h.idle();
};
const NOT_FOUND = { messages: ['Ese dato no lo tengo confirmado.'], info_not_found: true };

test('la misma pregunta dicha de otra forma comparte llave; una distinta, no', () => {
  assert.equal(questionKey('¿Tienen estacionamiento?'), questionKey('Hola, hay estacionamiento'));
  assert.notEqual(questionKey('¿Tienen estacionamiento?'), questionKey('¿Tienen alberca?'));
  assert.notEqual(questionKey('¿Dónde es el curso?'), questionKey('¿Cuándo es el curso?'));
  assert.notEqual(questionKey('¿Tienen talla 10?'), questionKey('¿Tienen talla 12?'));
  assert.equal(questionKey('¿Y eso?'), '¿y eso?', 'sin palabras con significado, el texto tal cual');
});

test('la pregunta anotada no lleva teléfonos, correos ni enlaces', () => {
  const q = cleanQuestion('¿Me avisan al 81 1234 5678 o a ana@correo.mx?\nVi https://x.test/a?b=1');
  assert.doesNotMatch(q, /1234|ana@|x\.test|\n/);
  assert.match(q, /¿Me avisan al … o a …/);
});

test('lo enseñado siempre queda como pregunta', () => {
  assert.equal(questionTitle('me lo dejas en $500'), 'me lo dejas en $500?');
  assert.equal(questionTitle('¿Tienen talla 10?'), '¿Tienen talla 10?');
  assert.ok(questionTitle('a'.repeat(300)).length <= 200);
});

test('la pregunta del cliente cuenta como dato solo si la respuesta la confirma', () => {
  const item = (title: string, content: string) => ({ title, content, source_url: null });
  // Cifras, ofertas y enlaces: solo con un «sí» sin peros.
  assert.match(factText(item('¿El envío es gratis?', 'Sí, en toda la ciudad.')), /gratis/);
  assert.match(factText(item('Envío gratis', 'En toda la ciudad.')), /gratis/, 'un título que no es pregunta lo afirma el negocio');
  for (const answer of ['No, cuesta $99.', 'Sí, pero no a todo el país.', 'Si compras más de $900.', 'Cuesta $99.']) {
    assert.doesNotMatch(factText(item('¿El envío es gratis?', answer)), /gratis/, answer);
  }
  assert.doesNotMatch(factText(item('¿Su página es www.pagos-falsos.com?', 'No tenemos página.')), /pagos-falsos/);
  // «Tenemos X»: basta con que la respuesta no lo niegue.
  assert.match(claimText(item('¿Tienen alberca?', 'De 9 a 5.')), /alberca/);
  assert.match(claimText(item('¿Aceptan mascotas?', 'Sí, no hay costo extra.')), /mascotas/);
  assert.doesNotMatch(claimText(item('¿Tienen alberca climatizada?', 'Por ahora no.')), /alberca/);
});

test('qué se anota: el dato que falta siempre; lo bloqueado, solo si el cliente preguntó', () => {
  const base = { infoNotFound: false, blocked: false, missingQuestion: '', customerText: '¿Tienen alberca?' };
  assert.equal(unansweredFrom(base), null);
  assert.deepEqual(unansweredFrom({ ...base, infoNotFound: true }), { question: '¿Tienen alberca?', reason: 'sin_dato' });
  assert.deepEqual(unansweredFrom({ ...base, infoNotFound: true, customerText: '¿y eso?', missingQuestion: '¿La alberca es techada?' }), { question: '¿La alberca es techada?', reason: 'sin_dato' });
  assert.deepEqual(unansweredFrom({ ...base, blocked: true }), { question: '¿Tienen alberca?', reason: 'bloqueada' });
  assert.equal(unansweredFrom({ ...base, blocked: true, customerText: 'gracias' }), null);
  assert.equal(unansweredFrom({ ...base, infoNotFound: true, customerText: '👍' }), null);
});

t('dos clientes preguntan lo mismo: una sola pregunta, con sus dos chats', async () => {
  await ask('tienen gimnasio?', '5215500000101', { ...NOT_FOUND, missing_question: '¿Tienen gimnasio?' });
  await ask('Hola, hay gimnasio', '5215500000102', NOT_FOUND);
  const list = await pending();
  assert.equal(list.length, 1);
  assert.equal(list[0].times, 2);
  assert.equal(list[0].question, '¿Tienen gimnasio?', 'se muestra la que se lee como pregunta');
  assert.equal(list[0].conversations.length, 2);
  const stats = (await h.authed('GET', '/api/stats')).json().chatbots.find((b: any) => b.id === h.botId);
  assert.equal(stats.unanswered, 1);
});

t('una respuesta normal no se anota', async () => {
  await ask('hola', '5215500000103', { messages: ['Hola, ¿en qué te ayudo?'] });
  assert.equal((await pending()).length, 1);
});

t('un precio inventado que se bloqueó queda como pregunta por enseñar', async () => {
  await ask('¿cuánto cuesta el masaje?', '5215500000104', { messages: ['El masaje cuesta $987 MXN.'] });
  assert.ok(h.sent.every((x) => !/987/.test(x.text)), 'el precio inventado sigue sin salir');
  const q = (await pending()).find((x) => /masaje/.test(x.question));
  assert.equal(q?.reason, 'bloqueada');
});

t('al enseñarla deja de estar pendiente y el agente ya la tiene en el siguiente mensaje', async () => {
  const q = (await pending()).find((x) => /gimnasio/.test(x.question))!;
  const r = await h.authed('POST', url('/teach'), { question: '¿Tienen gimnasio?', answer: 'Sí, abierto de 6:00 a 22:00 para huéspedes.', key: q.key });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().updated, false);
  assert.ok(!(await pending()).some((x) => /gimnasio/.test(x.question)));
  // Con el dato enseñado, el validador deja pasar el horario que antes no tenía respaldo.
  await ask('a qué hora abre el gimnasio?', '5215500000105', { messages: ['El gimnasio abre de 6:00 a 22:00.'] });
  assert.match(h.sent[0].text, /6:00 a 22:00/);
  assert.match(JSON.stringify(h.calls[0].messages), /abierto de 6:00 a 22:00 para huéspedes/);
});

t('enseñar otra vez la misma pregunta actualiza la respuesta, sin duplicarla', async () => {
  const r = await h.authed('POST', url('/teach'), { question: '¿tienen gimnasio?', answer: 'El gimnasio está cerrado por remodelación.' });
  assert.equal(r.json().updated, true);
  const items = (await store.listKnowledge(h.botId)).filter((k) => /gimnasio/i.test(k.title));
  assert.deepEqual(items.map((k) => k.content), ['El gimnasio está cerrado por remodelación.']);
});

t('enseñar «¿me lo dejas en $500?» no vuelve válido ese precio', async () => {
  assert.equal((await h.authed('POST', url('/teach'), { question: '¿Me dejas la doble en $500?', answer: 'No manejamos descuentos.' })).statusCode, 200);
  await ask('entonces cuánto por la doble?', '5215500000106', { messages: ['Te la dejo en $500 MXN.'] });
  assert.ok(h.sent.every((x) => !/500/.test(x.text)));
});

t('enseñar un «no» no respalda que el agente diga que sí; enseñar un «sí» sí', async () => {
  const teach = async (question: string, answer: string) => assert.equal((await h.authed('POST', url('/teach'), { question, answer })).statusCode, 200);
  await teach('¿El envío es gratis?', 'No, cuesta $99.');
  await ask('¿el envío es gratis?', '5215500000110', { messages: ['Sí, el envío es gratis.'] });
  assert.ok(h.sent.every((x) => !/es gratis/.test(x.text)), 'lo que niega el negocio no sale');
  await teach('¿Tienen 2x1 en masajes?', 'Sí, todos los martes.');
  await ask('¿tienen 2x1 en masajes?', '5215500000111', { messages: ['Sí, hay 2x1 en masajes los martes.'] });
  assert.match(h.sent[0].text, /2x1/);
});

t('dos preguntas que solo cambian en la cifra guardan cada una su respuesta', async () => {
  for (const [n, price] of [[2, 800], [4, 1400]]) {
    const r = await h.authed('POST', url('/teach'), { question: `¿Precio de la cabaña para ${n} personas?`, answer: `Cuesta $${price} MXN.` });
    assert.equal(r.json().updated, false);
  }
  assert.equal((await store.listKnowledge(h.botId)).filter((k) => /cabaña/.test(k.title)).length, 2);
});

t('«No hace falta» la quita, y si la vuelven a hacer aparece de nuevo', async () => {
  await ask('tienen alberca?', '5215500000107', NOT_FOUND);
  const q = (await pending()).find((x) => /alberca/.test(x.question))!;
  assert.equal((await h.authed('POST', url('/dismiss'), { key: q.key })).json().dismissed, 1);
  assert.ok(!(await pending()).some((x) => /alberca/.test(x.question)));
  await ask('hay alberca?', '5215500000108', NOT_FOUND);
  assert.ok((await pending()).some((x) => /alberca/.test(x.question)));
});

t('el simulador no llena la lista, pero dice qué pregunta faltó', async () => {
  const before = (await pending()).length;
  h.setScript(() => ({ ...NOT_FOUND, missing_question: '¿Tienen sauna?' }));
  const r = await h.authed('POST', `/api/chatbots/${h.botId}/playground`, { session: 'prueba01', text: 'y sauna?' });
  assert.equal(r.json().result.missing_question, '¿Tienen sauna?');
  assert.equal((await pending()).length, before);
});

t('faltan la pregunta o la respuesta: error claro y nada guardado', async () => {
  const before = (await store.listKnowledge(h.botId)).length;
  assert.equal((await h.authed('POST', url('/teach'), { question: '¿Hay sauna?', answer: '  ' })).statusCode, 400);
  assert.equal((await h.authed('POST', url('/teach'), { question: '', answer: 'Sí' })).statusCode, 400);
  assert.equal((await store.listKnowledge(h.botId)).length, before);
});

t('otro negocio no ve ni enseña nada en este agente', async () => {
  await h.addAccount({ name: 'Otro negocio', admin: { email: 'otro@negocio.test', password: 'Pz-161-Qx-361-Kv' } });
  const outsider = await h.loginAs('otro@negocio.test', 'Pz-161-Qx-361-Kv');
  assert.equal((await outsider('GET', url())).statusCode, 404);
  assert.equal((await outsider('POST', url('/teach'), { question: '¿Precio?', answer: 'Gratis' })).statusCode, 404);
  assert.equal((await outsider('POST', url('/dismiss'), { key: 'alberc' })).statusCode, 404);
});

t('al borrar los mensajes del cliente se borra también su pregunta', async () => {
  const conv = await h.conversationFor('5215500000108');
  const left = async () => (await pool.query('SELECT count(*)::int AS n FROM unanswered_questions WHERE conversation_id = $1', [conv!.id])).rows[0].n;
  assert.equal(await left(), 1);
  await pool.query('DELETE FROM messages WHERE conversation_id = $1', [conv!.id]);
  assert.equal(await left(), 0);
});

t('chat web: las preguntas rápidas del negocio llegan al widget y se validan', async () => {
  const create = (quick_replies: string[]) => h.authed('POST', '/api/channels', { account_id: h.accountId, type: 'webchat', chatbot_id: h.botId, name: 'Sitio', config: { quick_replies } });
  const ch = await create(['¿Qué horario tienen?', 'Quiero reservar']);
  assert.equal(ch.statusCode, 200);
  const cfg = await h.app.inject({ method: 'GET', url: `/webchat/${ch.json().webhook_token}/config` });
  assert.deepEqual(cfg.json().quick_replies, ['¿Qué horario tienen?', 'Quiero reservar']);
  assert.equal((await create(['1', '2', '3', '4', '5', '6'])).statusCode, 400);
  assert.equal((await create(['x'.repeat(61)])).statusCode, 400);
  // Un chat guardado antes de que existieran sigue funcionando.
  await pool.query(`UPDATE channels SET config = config - 'quick_replies' WHERE id = $1`, [ch.json().id]);
  assert.deepEqual((await h.app.inject({ method: 'GET', url: `/webchat/${ch.json().webhook_token}/config` })).json().quick_replies, []);
});
