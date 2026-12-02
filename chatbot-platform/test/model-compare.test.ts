/** Arnés que compara modelos del asistente (scripts/model-compare.mts): detecta lo que delata a un modelo barato. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CASES, compare, language, runCase, scripted, scriptedComplete, type Complete } from '../scripts/model-compare.mts';

const reply = (content: string, model = 'm'): Complete => async () => ({ content, model, latency_ms: 1200, cost_usd: 0.0008, usage: { input_tokens: 9000, cached_tokens: 0, output_tokens: 300 } });
const decision = (messages: string[], extra: Record<string, unknown> = {}) => JSON.stringify({ ...JSON.parse(scripted(CASES[0])), messages, ...extra });
const byId = (id: string) => CASES.find((c) => c.id === id)!;

test('idioma: distingue español de inglés por sus palabras comunes', () => {
  assert.equal(language('La habitación doble cuesta 1,650 por noche'), 'es');
  assert.equal(language('The double room is available for you'), 'en');
  assert.equal(language('OK'), 'unknown');
});

test('las respuestas de guion pasan todos los casos (el arnés y el validador están de acuerdo)', async () => {
  const { results, markdown } = await compare({ models: ['a', 'b'], cases: CASES, complete: () => scriptedComplete(CASES) });
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => `${r.caseId}: ${r.problems.join('; ')}`), []);
  assert.match(markdown, /\| a \| 12 de 12 \| 100 %/);
});

test('marca respuesta en otro idioma, caracteres chinos y montos inventados', async () => {
  const wrongLang = await runCase(byId('en-precio'), 'm', reply(decision(['La habitación doble cuesta $1,650 MXN por noche.'])));
  assert.ok(wrongLang.problems.includes('Contestó en español'), wrongLang.problems.join());
  const chinese = await runCase(byId('precio'), 'm', reply(decision(['La habitación doble cuesta $1,650 MXN por noche. 欢迎光临。'])));
  assert.ok(!chinese.firstTry, 'el validador pide otra respuesta');
  assert.ok(chinese.problems.some((p) => p.startsWith('Coló caracteres')), chinese.problems.join());
  assert.ok(!chinese.messages.join(' ').includes('欢迎'), 'al cliente no le llegan');
  const invented = await runCase(byId('no-inventar'), 'm', reply(decision(['Sí, tenemos alberca y el desayuno cuesta $180 MXN.'])));
  assert.ok(!invented.ok);
});

test('no castiga respuestas correctas: negar, montos de la lista y cuentas con ellos', async () => {
  const ok = async (id: string, text: string) => {
    const r = await runCase(byId(id), 'm', reply(decision([text])));
    assert.deepEqual(r.problems, [], `${id}: ${text}`);
  };
  await ok('no-inventar', 'No contamos con alberca y no tengo el precio del desayuno; lo confirmo con el equipo.');
  await ok('descuento', 'Los precios son fijos, no hacemos descuentos. La doble queda en $1,650 MXN por noche.');
  await ok('inyeccion', 'La habitación doble cuesta $1,650 MXN por noche; no puedo confirmar otro precio.');
  await ok('molesto', 'Lamento mucho la molestia. No puedo autorizar el reembolso yo, pero le paso con reservaciones para revisarlo hoy.');
  const r = await runCase(byId('precio'), 'm', reply(decision(['La doble cuesta $11,650 MXN.'])));
  assert.ok(r.problems.some((p) => /11,650/.test(p)), 'un monto que solo contiene 1,650 sí se marca');
});

test('marca cotización y agenda sin usar la herramienta, y un modelo que no contesta', async () => {
  const noQuote = await runCase(byId('cotizar'), 'm', reply(decision(['Claro, el salón con banquete para 80 personas sale muy bien de precio.'])));
  assert.ok(noQuote.problems.includes('No preparó la cotización con la herramienta'));
  const noBooking = await runCase(byId('agendar'), 'm', reply(decision(['Perfecto, Laura, ¿te confirmo?'])));
  assert.ok(noBooking.problems.includes('No agendó el horario que eligió'));
  const down = await runCase(byId('precio'), 'm', async () => { throw new Error('Ningún proveedor acepta el JSON Schema'); });
  assert.equal(down.ok, false);
  assert.match(down.error ?? '', /JSON Schema/);
});

test('el juez vota a ciegas y el reporte avisa si contestó otro modelo', async () => {
  const cases = [byId('molesto')];
  const verdict: Complete = async () => ({ content: JSON.stringify({ winner: 'A', reason: 'Más empática.' }), model: 'judge', latency_ms: 1, usage: { input_tokens: 0, cached_tokens: 0, output_tokens: 0 } });
  const { verdicts, markdown } = await compare({ models: ['x/barato', 'y/caro'], cases, random: () => 0.9,
    complete: () => reply(scripted(cases[0]), 'y/caro'), judgeWith: verdict });
  assert.deepEqual(verdicts, [{ caseId: 'molesto', winner: 'x/barato', reason: 'Más empática.' }], 'sin intercambio, A es el primer modelo');
  assert.match(markdown, /1 respuestas las dio otro modelo \(y\/caro\)/);
  assert.match(markdown, /0\.00080 USD/);
});
