/**
 * Que ningún cliente se quede sin respuesta: envíos sin confirmar o rechazados, varios archivos en un mensaje, notas de
 * voz con el tipo equivocado, textos más largos que la red, mensajes atrasados y archivos lentos de otros clientes.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createHarness, dbAvailable, ext, pool, store, waitFor } from './harness.js';
const { config } = await import('../src/config.js');
const { platformWebhookSecret, parseZernioEvent } = await import('../src/channels/zernio.js');
const { instagramAdapter, messengerAdapter } = await import('../src/channels/meta.js');
const { audioMime } = await import("../src/files.js");

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let zernio: any;
const original = { retry: config.queue.retryMs, poll: config.queue.pollMs };

const work = async (id: string) => (await pool.query('SELECT state, reason FROM conversation_work WHERE conversation_id = $1', [id])).rows[0];
const conversation = async (phone: string) => { await waitFor(async () => !!(await h.conversationFor(phone))); return h.conversationFor(phone); };
const notices = async (title: string) => Number((await pool.query('SELECT count(*) AS n FROM notifications WHERE account_id = $1 AND title LIKE $2', [h.accountId, `%${title}%`])).rows[0].n);
const zernioMessage = (conv: string, msg: Record<string, unknown>) => {
  const raw = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`, event: 'message.received', timestamp: new Date().toISOString(),
    message: { id: crypto.randomUUID(), conversationId: conv, platformMessageId: crypto.randomUUID(), direction: 'incoming', text: 'Hola', attachments: [], sender: { id: 'u', name: 'Ana' }, sentAt: new Date().toISOString(), ...msg },
    account: { id: 'acc_rel', platform: 'instagram' },
  });
  return h.app.inject({ method: 'POST', url: '/zernio/events', headers: { 'content-type': 'application/json', 'x-zernio-signature': crypto.createHmac('sha256', platformWebhookSecret()).update(raw).digest('hex') }, payload: raw });
};
const zernioSends = (conv: string) => ext.requests.filter((r) => r.path.includes(`/inbox/conversations/${conv}/messages`));

before(async () => {
  if (!ok) return;
  config.queue.retryMs = 50;
  config.queue.pollMs = 50;
  h = await createHarness();
  await h.createBot({ ai: { debounce_seconds: 0, typing_simulation: false, max_chars_per_bubble: 2000 }, personality: { response_length: 'detallada' } });
  await h.addUser({ account_id: h.accountId, email: 'jefa@entregas.mx', name: 'Jefa', password: 'Pz-107-Qx-307-Kv', role: 'admin' });
  zernio = (await h.authed('POST', '/api/channels', { account_id: h.accountId, type: 'zernio', name: 'Instagram', chatbot_id: h.botId, config: { platform: 'instagram' } })).json();
  await pool.query(`UPDATE channels SET config = config || '{"account_id":"acc_rel"}' WHERE id = $1`, [zernio.id]);
});
after(async () => {
  config.queue.retryMs = original.retry;
  config.queue.pollMs = original.poll;
  if (h) await h.app.close();
  await pool.end();
});

t('tras un envío sin confirmar, si el cliente vuelve a escribir el asistente le contesta y no repite el envío', async () => {
  const phone = '5215500000001';
  h.reset();
  h.failNext.text = 1;
  h.setScript(() => ({ messages: ['Abrimos a las nueve'] }));
  await h.webhook('¿a qué hora abren?', { phone });
  const c = await conversation(phone);
  await waitFor(async () => (await work(c.id))?.state === 'dead');
  assert.equal(h.sent.filter((s) => s.kind === 'text').length, 0);
  h.setScript(() => ({ messages: ['Con gusto te ayudo'] }));
  await h.webhook('¿sigues ahí?', { phone });
  await waitFor(() => h.sent.some((s) => s.text === 'Con gusto te ayudo'));
  await h.idle();
  assert.equal(h.sent.filter((s) => s.kind === 'text' && s.to === phone).length, 1);
  assert.equal((await work(c.id)).state, 'done');
  assert.ok(h.calls.at(-1)!.messages.some((m) => String(m.content).includes('¿a qué hora abren?')), 'la IA ve también la pregunta que quedó pendiente');
});

t('si el cliente escribió mientras el envío quedaba sin confirmar, ese mensaje también se contesta', async () => {
  const phone = '5215500000002';
  h.reset();
  h.failNext.text = 1;
  let n = 0;
  // El segundo mensaje entra a mitad del envío que falla.
  const send = h.service.engine.sendOut.bind(h.service.engine);
  h.service.engine.sendOut = (async (...args: Parameters<typeof send>) => {
    if (n++ === 0) { await h.webhook('y otra cosa', { phone }); await waitFor(async () => (await store.pendingInbound(args[1].id)).length === 2); }
    return send(...args);
  }) as typeof send;
  h.setScript(() => ({ messages: ['Listo'] }));
  try {
    await h.webhook('una pregunta', { phone });
    await waitFor(() => h.sent.some((s) => s.kind === 'text' && s.to === phone), 5000);
    await h.idle();
  } finally { h.service.engine.sendOut = send; }
  assert.equal(h.sent.filter((s) => s.kind === 'text' && s.to === phone).length, 1);
});

t('el eco de WhatsApp confirma un envío que había quedado sin confirmar', async () => {
  const phone = '5215500000003';
  h.failNext.text = 1;
  h.setScript(() => ({ messages: ['Tu mesa está lista'] }));
  await h.webhook('hola', { phone });
  const c = await conversation(phone);
  await waitFor(async () => (await work(c.id))?.state === 'dead');
  await h.webhook('Tu mesa está lista', { phone, fromMe: true, id: 'eco-confirma' });
  await waitFor(async () => (await pool.query(`SELECT status FROM messages WHERE conversation_id = $1 AND direction = 'out' ORDER BY id LIMIT 1`, [c.id])).rows[0].status === 'ok');
  assert.equal((await store.getConversation(c.id))!.status, 'bot');
  await waitFor(async () => (await work(c.id)).state === 'done');
  assert.equal((await store.pendingInbound(c.id)).length, 0, 'el equipo ya no recibe recordatorios de este cliente');
});

t('el eco que llega mientras la petición sigue sin respuesta también confirma el envío', async () => {
  const phone = '5215500000013';
  h.setScript(() => ({ messages: ['Tu cuarto está listo'] }));
  const transportFor = (h.service as any).transportFor;
  let sends = 0;
  (h.service as any).transportFor = (...args: unknown[]) => {
    const real = transportFor.apply(h.service, args);
    real.sendText = async (text: string) => {
      sends++;
      await h.webhook(text, { phone, fromMe: true, id: 'eco-temprano' });
      await waitFor(async () => (await pool.query(`SELECT 1 FROM messages WHERE external_message_id = 'eco-temprano'`)).rowCount === 1);
      throw new Error('Evolution: The operation was aborted due to timeout');
    };
    return real;
  };
  try {
    await h.webhook('hola', { phone });
    const c = await conversation(phone);
    await h.idle();
    assert.equal((await work(c.id)).state, 'done');
    assert.equal(sends, 1);
    assert.deepEqual((await pool.query(`SELECT status FROM messages WHERE conversation_id = $1 AND direction = 'out'`, [c.id])).rows, [{ status: 'ok' }]);
  } finally { (h.service as any).transportFor = transportFor; }
});

t('si solo sale una parte de la respuesta, el equipo se entera y nada se repite', async () => {
  const phone = '5215500000014';
  h.setScript(() => ({ messages: ['Primera parte.', 'Segunda parte.'] }));
  const transportFor = (h.service as any).transportFor;
  const sent: string[] = [];
  (h.service as any).transportFor = (...args: unknown[]) => {
    const real = transportFor.apply(h.service, args);
    real.sendText = async (text: string) => {
      if (text.startsWith('Segunda')) throw new Error('Evolution → 400: 131047');
      sent.push(text);
      return `parte-${sent.length}`;
    };
    return real;
  };
  try {
    const before = await notices('respuesta incompleta');
    await h.webhook('hola', { phone });
    await waitFor(async () => (await notices('respuesta incompleta')) === before + 1);
    await h.idle();
    assert.deepEqual(sent, ['Primera parte.']);
  } finally { (h.service as any).transportFor = transportFor; }
});

t('varios videos en un mensaje no se confunden con un contestador en bucle', async () => {
  h.setScript(() => ({ messages: ['Ya vi que mandaste videos'] }));
  await zernioMessage('rel_videos', { text: '', attachments: [1, 2, 3, 4].map((n) => ({ type: 'video', url: `https://cdn.zernio.example/${n}.mp4` })) });
  await waitFor(() => zernioSends('rel_videos').length === 1);
  await h.idle();
});

t('la red acepta un mensaje y luego avisa que no lo entregó: los administradores se enteran', async () => {
  const before = await notices('no le llegó a un cliente');
  const { rows: [out] } = await pool.query(`SELECT m.external_message_id AS id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.channel_id = $1 AND m.direction = 'out' AND m.status = 'ok' ORDER BY m.id DESC LIMIT 1`, [zernio.id]);
  const { handleZernioEvent } = await import('../src/channels/zernio-events.js');
  const body = { event: 'message.failed', message: { id: out.id, platformMessageId: out.id }, account: { id: 'acc_rel', platform: 'instagram' }, error: { code: '10', message: 'outside window' } };
  await handleZernioEvent('message.failed', body);
  await handleZernioEvent('message.failed', body);
  assert.equal(await notices('no le llegó a un cliente'), before + 1);
});

t('la red pide esperar (429): la respuesta se reintenta y llega una sola vez', async () => {
  h.setScript(() => ({ messages: ['Claro que sí'] }));
  const { zer } = await import('./harness.js');
  zer.rateLimited = 2; // el envío y su repetición inmediata
  await zernioMessage('rel_429', { text: 'hola' });
  await waitFor(async () => {
    // Solo cuenta la respuesta de esta conversación: una de otra prueba terminaría la espera antes de tiempo.
    // Cada 429 frena la llave de Zernio varios segundos; la prueba la repone para no esperarlos.
    await pool.query(`UPDATE rate_buckets SET tokens = capacity, updated_at = now() WHERE key = 'zernio'`);
    return (await pool.query(`SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts p ON p.id = c.contact_id WHERE c.channel_id = $1 AND p.external_id = 'rel_429' AND m.direction = 'out' AND m.status = 'ok'`, [zernio.id])).rowCount === 1;
  }, 15000);
  await h.idle();
  assert.equal(zer.rateLimited, 0);
});

t('la red rechaza la respuesta: el equipo se entera de que el cliente no la recibió', async () => {
  const before = await notices('no recibió la respuesta');
  const tg = (await h.authed('POST', '/api/channels', { account_id: h.accountId, type: 'telegram', name: 'Telegram', chatbot_id: h.botId, config: { bot_token: '' } })).json();
  const secret = (await store.getChannel(tg.id))!.config.secret;
  h.setScript(() => ({ messages: ['Hola'] }));
  const r = await h.app.inject({ method: 'POST', url: `/webhook/${(await store.getChannel(tg.id))!.webhook_token}`, headers: { 'x-telegram-bot-api-secret-token': secret }, payload: { message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 9, type: 'private' }, from: { first_name: 'Luis' }, text: 'hola' } } });
  assert.equal(r.statusCode, 200, r.body);
  await waitFor(async () => (await notices('no recibió la respuesta')) > before, 5000);
  await h.idle();
});

t('Instagram no acepta más de 1000: una respuesta larga sale en partes y ninguna parece escrita por una persona', async () => {
  const long = Array.from({ length: 24 }, (_, i) => `${'abcdefghijklmnopqrstuvwx'[i]}) habitación con vista al jardín y desayuno incluido.`).join('\n');
  h.setScript(() => ({ messages: [long] }));
  await zernioMessage('rel_long', { text: 'cuéntame todo' });
  await waitFor(() => zernioSends('rel_long').length >= 2);
  await h.idle();
  const parts = zernioSends('rel_long').map((r) => String(r.body.message));
  assert.ok(parts.every((p) => Buffer.byteLength(p) <= 1000));
  assert.equal(parts.join('\n').replace(/\s+/g, ' '), long.replace(/\s+/g, ' '));
  const saved = (await pool.query(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts k ON k.id = c.contact_id WHERE k.external_id = 'rel_long' AND m.direction = 'out' ORDER BY m.id`)).rows.map((x) => x.content);
  assert.deepEqual(saved, parts, 'cada parte queda guardada, así su eco se reconoce');
});

t('un mensaje que llega con mucho retraso no se contesta solo, pero el equipo se entera', async () => {
  const before = await notices('con retraso');
  h.reset();
  await h.webhook('¿tienen lugar hoy?', { phone: '5215500000005', timestamp: Math.floor(Date.now() / 1000) - 2 * 3600 });
  await h.webhook('¿y mañana?', { phone: '5215500000006', timestamp: Math.floor(Date.now() / 1000) - 2 * 3600 });
  await waitFor(async () => (await notices('con retraso')) > before);
  await h.idle();
  assert.equal(await notices('con retraso'), before + 1, 'un solo aviso por canal y hora');
  assert.equal(h.sent.filter((s) => s.kind === 'text').length, 0);
});

t('una nota de voz lenta de un cliente no hace esperar a los demás', async () => {
  h.reset();
  h.setScript(() => ({ messages: ['Hola'] }));
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const handle = h.service.handleIncoming;
  h.service.handleIncoming = (async (channel: any, msg: any) => { if (msg.phone === '5215500000007') await held; return handle(channel, msg); }) as typeof handle;
  try {
    await h.webhook('nota lenta', { phone: '5215500000007' });
    await h.webhook('hola', { phone: '5215500000008' });
    await waitFor(() => h.sent.some((s) => s.to === '5215500000008'), 4000);
  } finally { release(); h.service.handleIncoming = handle; }
  await h.idle();
});

test('varias fotos en un mismo mensaje: llegan todas, no solo la primera', () => {
  const body = { event: 'message.received', message: { id: 'z1', platformMessageId: 'p1', conversationId: 'c', text: 'estas tres', attachments: [1, 2, 3].map((n) => ({ type: 'image', url: `https://cdn.example/${n}.jpg` })), sender: {} }, account: { id: 'a' } };
  const { messages } = parseZernioEvent(body);
  assert.deepEqual(messages.map((m) => [m.messageId, m.text, m.media?.url]), [['p1', 'estas tres', 'https://cdn.example/1.jpg'], ['p1#2', '', 'https://cdn.example/2.jpg'], ['p1#3', '', 'https://cdn.example/3.jpg']]);
  assert.equal(parseZernioEvent({ ...body, event: 'message.sent' }).messages.length, 1, 'el eco de lo que enviamos sigue siendo uno');
  const meta = (message: object) => messengerAdapter.parse({ channel: { config: {} } as any, headers: {}, query: {}, body: { object: 'page', entry: [{ id: 'P', messaging: [{ sender: { id: 'U' }, recipient: { id: 'P' }, timestamp: Date.now(), message }] }] } }).messages;
  assert.equal(meta({ mid: 'm1', attachments: [1, 2].map((n) => ({ type: 'image', payload: { url: `https://cdn.example/${n}.jpg` } })) }).length, 2);
  const withText = meta({ mid: 'm2', text: 'mira', attachments: [{ type: 'image', payload: { url: 'https://cdn.example/1.jpg' } }] });
  assert.deepEqual([withText.length, withText[0].type, withText[0].text], [1, 'image', 'mira']);
  assert.equal(meta({ mid: 'm3', text: 'https://a.mx', attachments: [{ type: 'fallback', payload: { url: 'https://a.mx' } }] })[0].type, 'text');
  assert.ok(messengerAdapter.downloadMedia && instagramAdapter.downloadMedia, 'las fotos de Messenger e Instagram también se leen');
});

test('el formato de una nota de voz sale de sus bytes: Instagram las manda como video y otras sin tipo', () => {
  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(8)]);
  assert.equal(audioMime(m4a, 'video/mp4'), 'audio/mp4');
  assert.equal(audioMime(Buffer.from('OggS....'), 'application/octet-stream'), 'audio/ogg');
  assert.equal(audioMime(Buffer.from('ID3.....'), ''), 'audio/mpeg');
  assert.equal(audioMime(Buffer.from([0xff, 0xf1, 0x50, 0x80]), ''), 'audio/aac');
  assert.equal(audioMime(Buffer.from('RIFF....WAVEfmt '), ''), 'audio/wav');
  assert.equal(audioMime(Buffer.from('desconocido'), 'audio/ogg; codecs=opus'), 'audio/ogg');
});

/** Hace fallar la recepción de los mensajes con este texto las veces que se pidan (después entran bien). */
async function withFailingReceipt(text: string, times: number, fn: () => Promise<void>) {
  const handle = h.service.handleIncoming;
  let left = times;
  h.service.handleIncoming = (async (channel: any, msg: any) => {
    if (msg.text === text && left-- > 0) throw new Error('fallo simulado al recibir');
    return handle(channel, msg);
  }) as typeof handle;
  try { await fn(); } finally { h.service.handleIncoming = handle; config.queue.retryMs = 50; }
}
const receipt = async (id: string) => (await pool.query('SELECT state, attempts, run_at > now() AS waiting FROM inbound_receipts WHERE message_id = $1', [id])).rows[0];
const received = async (phone: string) => (await pool.query(`SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts k ON k.id = c.contact_id
  WHERE k.external_id LIKE $1 AND m.direction = 'in' ORDER BY m.id`, [`${phone}%`])).rows.map((r) => r.content);

t('si el primer mensaje falla al recibirse y la persona vuelve a escribir, entran en orden y sin esperar el minuto del reintento', async () => {
  const phone = '5215500000021';
  h.reset();
  h.setScript(() => ({ messages: ['Claro'] }));
  config.queue.retryMs = 60_000;
  await withFailingReceipt('quiero una mesa', 1, async () => {
    await h.webhook('quiero una mesa', { phone, id: 'orden-1' });
    await waitFor(async () => { const r = await receipt('orden-1'); return r?.attempts === 1 && r.state === 'pending'; });
    await h.webhook('para cuatro', { phone, id: 'orden-2' });
    await waitFor(async () => (await received(phone)).length === 2);
    await h.idle();
  });
  assert.deepEqual(await received(phone), ['quiero una mesa', 'para cuatro']);
});

t('el segundo mensaje espera al primero mientras le queden intentos; si el primero se da por perdido, el segundo se contesta', async () => {
  const phone = '5215500000022';
  h.reset();
  h.setScript(() => ({ messages: ['Claro'] }));
  config.queue.retryMs = 60_000;
  await withFailingReceipt('mensaje dañado', 99, async () => {
    await h.webhook('mensaje dañado', { phone, id: 'orden-3' });
    await waitFor(async () => (await receipt('orden-3'))?.state === 'pending' && (await receipt('orden-3')).attempts === 1);
    await h.webhook('¿me ayudan?', { phone, id: 'orden-4' });
    await waitFor(async () => { const r = await receipt('orden-3'); return r.attempts === 2 && r.state === 'pending'; });
    // Insistir no gasta el último intento: ese respeta su espera.
    await h.webhook('¿hola?', { phone, id: 'orden-5' });
    // Otra persona no espera.
    await h.webhook('hola', { phone: '5215500000023', id: 'orden-6' });
    await waitFor(() => h.sent.some((s) => s.to === '5215500000023'));
    assert.deepEqual(await receipt('orden-3'), { state: 'pending', attempts: 2, waiting: true });
    assert.equal((await receipt('orden-4')).state, 'pending');
    assert.deepEqual(await received(phone), []);
    await pool.query(`UPDATE inbound_receipts SET run_at = now() WHERE message_id = 'orden-3'`);
    await waitFor(() => h.sent.some((s) => s.to === phone));
    await h.idle();
  });
  assert.equal((await receipt('orden-3')).state, 'dead');
  assert.deepEqual(await received(phone), ['¿me ayudan?', '¿hola?']);
});

t('si la persona ya había escrito otra cosa cuando falla el primero, el reintento llega en segundos y en orden', async () => {
  const phone = '5215500000024';
  h.reset();
  h.setScript(() => ({ messages: ['Claro'] }));
  config.queue.retryMs = 60_000;
  const handle = h.service.handleIncoming;
  let failed = false;
  h.service.handleIncoming = (async (channel: any, msg: any) => {
    if (msg.text === 'busco cuarto' && !failed) {
      failed = true;
      await h.webhook('para el sábado', { phone, id: 'orden-8' });
      throw new Error('fallo simulado al recibir');
    }
    return handle(channel, msg);
  }) as typeof handle;
  try {
    await h.webhook('busco cuarto', { phone, id: 'orden-7' });
    await waitFor(async () => (await received(phone)).length === 2, 9000);
    await h.idle();
  } finally { h.service.handleIncoming = handle; config.queue.retryMs = 50; }
  assert.deepEqual(await received(phone), ['busco cuarto', 'para el sábado']);
});
