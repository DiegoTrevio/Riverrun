/** Tope diario por Meta Ads MCP: de los argumentos que recibe Meta (en centavos) a cuánto se gastaría al día. Sin base de datos. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { overCapReason, requestedBudgets, scheduleOf } from '../src/ads/meta-mcp-budget.js';

const perDay = (args: unknown, currency = 'MXN') => requestedBudgets(args, currency).map((b) => b.perDay);

test('centavos en pesos y dólares; enteros en monedas sin centavos', () => {
  assert.deepEqual(perDay({ daily_budget: 15000 }), [150]);
  assert.deepEqual(perDay({ daily_budget: '15000' }, 'usd'), [150]);
  assert.deepEqual(perDay({ daily_budget: 15000 }, 'CLP'), [15000]);
  assert.deepEqual(perDay({ daily_budget: '150.50' }), [150.5], 'con decimales ya viene en pesos');
});

test('sin conocer la moneda toma la lectura más cara', () => {
  assert.deepEqual(perDay({ daily_budget: 15000 }, ''), [15000]);
  assert.match(overCapReason(requestedBudgets({ daily_budget: 15000 }, ''), 1000, '')!, /No se conoce la moneda/);
});

test('encuentra el presupuesto anidado, en texto JSON, en listas y con otra forma de escribir el dato', () => {
  assert.deepEqual(perDay({ updates: { daily_budget: 200000 } }), [2000]);
  assert.deepEqual(perDay({ fields: '{"daily_budget":"200000"}' }), [2000]);
  assert.deepEqual(perDay({ ad_sets: [{ dailyBudget: 1000 }, { dailyBudget: 300000 }] }), [10, 3000]);
  assert.deepEqual(perDay({ budget: { daily_budget: 5000 } }), [50]);
  assert.deepEqual(perDay({ name: 'Presupuesto 5000', status: 'PAUSED', bid_amount: 90000 }), []);
});

test('presupuesto total: se reparte entre sus días; sin fechas cuenta como un solo día', () => {
  const start = new Date(Date.now() + 86400_000).toISOString();
  const end = new Date(Date.now() + 11 * 86400_000).toISOString();
  assert.deepEqual(perDay({ lifetime_budget: 500000, start_time: start, end_time: end }), [500]);
  assert.deepEqual(perDay({ lifetime_budget: 500000 }), [5000]);
  assert.deepEqual(perDay({ lifetime_budget: 500000, end_time: '2001-01-01' }), [5000], 'una fecha pasada no reparte nada');
  assert.match(overCapReason(requestedBudgets({ lifetime_budget: 500000 }, 'MXN'), 1000, 'MXN')!, /presupuesto total/);
});

test('un presupuesto que no se entiende no pasa', () => {
  for (const bad of ['mucho', -5, '1e999']) assert.deepEqual(perDay({ daily_budget: bad }), [Infinity], String(bad));
  assert.match(overCapReason(requestedBudgets({ daily_budget: 'mucho' }, 'MXN'), 1000, 'MXN')!, /no se entiende/);
});

test('un presupuesto escrito de otra forma también cuenta', () => {
  assert.deepEqual(perDay({ fields: [{ name: 'daily_budget', value: 200000 }] }), [2000]);
  assert.deepEqual(perDay({ budget: { amount: 200000, currency: 'MXN' } }), [2000]);
  assert.deepEqual(perDay({ adset_budgets: [100000, 300000] }), [1000, 3000]);
  assert.deepEqual(perDay({ budget_schedule_specs: [{ time_start: 1798000000, time_end: 1798100000, budget_value: 900000, budget_value_type: 'ABSOLUTE' }] }), [9000]);
  assert.deepEqual(perDay({ budget_schedule_specs: [{ budget_value: 300, budget_value_type: 'MULTIPLIER' }] }), [Infinity]);
  assert.deepEqual(perDay({ budget_type: 'daily', is_adset_budget_sharing_enabled: false }), [], 'lo que no es un monto no cuenta');
});

test('un texto de gasto que no se puede leer no pasa; el texto normal sí', () => {
  assert.deepEqual(perDay({ fields: `{"daily_budget":99999999,"x":"${'a'.repeat(21_000)}"}` }), [Infinity]);
  let deep: unknown = { daily_budget: 99999999 };
  for (let i = 0; i < 9; i++) deep = { a: deep };
  assert.deepEqual(perDay(deep), [Infinity]);
  assert.deepEqual(perDay({ message: '[Oferta] Reserva hoy' }), []);
});

test('con varias fechas toma el plazo más corto y no cree plazos de años', () => {
  const inDays = (n: number) => new Date(Date.now() + n * 86400_000 + 60_000).toISOString();
  assert.deepEqual(perDay({ lifetime_budget: 1000000, end_date: inDays(100), end_time: inDays(2) }), [5000]);
  assert.deepEqual(perDay({ lifetime_budget: 1000000, end_date: '2099-01-01' }), [10000]);
  assert.deepEqual(perDay({ lifetime_budget: 1000000, end_time: Date.now() + 10 * 86400_000 + 60_000 }), [1000], 'también en milisegundos');
  assert.deepEqual(scheduleOf({ fields: '{"end_time":"2027-01-01"}' }), { end_time: '2027-01-01' });
  assert.equal(scheduleOf({ name: 'x' }), null);
});

test('justo en el tope pasa; arriba explica cuánto y qué hacer', () => {
  assert.equal(overCapReason(requestedBudgets({ daily_budget: 100000 }, 'MXN'), 1000, 'MXN'), null);
  assert.equal(overCapReason([], 1000, 'MXN'), null);
  assert.match(overCapReason(requestedBudgets({ daily_budget: 100001 }, 'MXN'), 1000, 'MXN')!, /\$1,000\.01 MXN al día.*\$1,000 MXN.*Sistema › Publicar anuncios/);
});
