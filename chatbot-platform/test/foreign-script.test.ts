/**
 * Modelos baratos (DeepSeek, Qwen) a veces cuelan caracteres chinos, japoneses o coreanos en una respuesta en español o
 * inglés. Eso delata al asistente: el validador pide otra respuesta y, en el último intento, quita esos caracteres.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foreignScript, stripForeignScript, validateDecision } from '../src/engine/validator.js';
import { hydrateChatbot, type ChatbotRow } from '../src/types.js';

const bot = (name = 'Hotel') =>
  hydrateChatbot({ id: 'b1', account_id: 'a1', name, active: true, personality: {}, rules: {}, data_fields: [], flow: {}, ai: {}, created_at: new Date(), updated_at: new Date() } as ChatbotRow);
const decision = (messages: string[]) => ({ thinking: '', action: 'reply', messages, image_ids: [], save_data: [], remember: [], handoff_reason: '', info_not_found: false });
const run = (messages: string[], o: { customer?: string; sources?: string[]; claims?: string[]; final?: boolean; name?: string; knownName?: string } = {}) =>
  validateDecision({ raw: decision(messages), bot: bot(o.name), images: [], sentImageIds: [], groundingSources: o.sources ?? [], claimSources: o.claims, customerText: o.customer ?? 'hola', final: o.final, knownName: o.knownName });
const strayRetry = (r: ReturnType<typeof run>) => r.retryable.some((x) => /caracteres de otro idioma/.test(x));

test('detecta escritura china, japonesa o coreana que nadie usó en la conversación', () => {
  assert.equal(foreignScript('Claro, con gusto te ayudo.', []), null);
  assert.equal(foreignScript('Sure, the double room is available.', []), null);
  assert.equal(foreignScript('Señor, ¿qué día llega? Ñandú, acentos: áéíóú ü', []), null, 'acentos y ñ no cuentan');
  assert.equal(foreignScript('Listo ✓ 😊 Marca™ ® → ¥500 € — «hola»', []), null, 'emojis y símbolos no cuentan');
  assert.equal(foreignScript('La habitación 双人房 cuesta lo de la lista.', []), '双人房');
  assert.equal(foreignScript('Gracias です', []), 'です');
  assert.equal(foreignScript('감사합니다 por escribir', []), '감사합니다');
  assert.equal(foreignScript('Tenemos té 抹茶 matcha.', ['Bebidas: té 抹茶 (matcha)']), null, 'si el negocio lo escribió tal cual, se vale');
  assert.equal(foreignScript('Tenemos 茶抹 rico.', ['Bebidas: té 抹茶 (matcha)']), '茶抹', 'una palabra armada con sus caracteres no');
  assert.equal(foreignScript('ありがとう', [], '你好'), null, 'el cliente escribe en chino: japonés o chino se vale');
  assert.equal(foreignScript('감사합니다', [], '你好'), '감사합니다', 'pero coreano no');
});

test('quita solo los caracteres extraños, sin perder el precio de la oración', () => {
  assert.equal(stripForeignScript('La habitación 双人房 cuesta $1,650.', []), 'La habitación cuesta $1,650.');
  assert.equal(stripForeignScript('Te esperamos. 我们很高兴为您服务。', []), 'Te esperamos.');
});

test('una respuesta con caracteres chinos se rechaza y, en el último intento, se limpian', () => {
  assert.ok(strayRetry(run(['¡Claro! La habitación doble está disponible. 我们很高兴为您服务。'])));
  const last = run(['¡Claro! La doble 双人房 cuesta $1,650. 我们很高兴为您服务。'], { final: true, sources: ['Doble: $1,650'] });
  assert.ok(!strayRetry(last));
  assert.deepEqual(last.plan.messages, ['¡Claro! La doble cuesta $1,650.']);
  const only = run(['欢迎光临'], { final: true });
  assert.equal(only.plan.messages.length, 1, 'si no queda nada, sale el mensaje de respaldo (nunca un silencio)');
  assert.ok(!/欢迎/.test(only.plan.messages[0]));
});

test('se valen el nombre del negocio, el del cliente y contestar en chino a quien escribe en chino', () => {
  assert.ok(!strayRetry(run(['Bienvenido a Restaurante 龍, ¿qué se te antoja?'], { name: 'Restaurante 龍' })));
  assert.ok(!strayRetry(run(['Hola 王伟, ¿en qué te ayudo?'], { knownName: '王伟' })));
  const r = run(['您好，双人房每晚 1,650 比索。'], { customer: '你好，双人房多少钱？', sources: ['Habitación doble: $1,650 MXN por noche.'] });
  assert.ok(!strayRetry(r), r.retryable.join());
});

test('lo que el asistente coló antes no respalda volver a colarlo', () => {
  const r = run(['Gracias 谢谢'], { sources: ['Asistente: Hola 谢谢'], claims: ['Habitación doble: $1,650'] });
  assert.ok(strayRetry(r));
});
