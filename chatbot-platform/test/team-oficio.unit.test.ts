/** Las reglas fijas del oficio de cada agente: montos y promesas de un texto (Revisor) y mínimos de una ganadora (Probador). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountsIn, brandIssues, isKnownPrice, pricesInLabel } from '../src/team/brand-check.js';
import { winnerProblem, type VariantStats } from '../src/team/agent-tools.js';
import { forModel } from '../src/copilot/summarize.js';

test('montos: reconoce los que llevan moneda y deja en paz modelos, medidas, fechas y teléfonos', () => {
  const values = (t: string) => amountsIn(t).map((a) => a.value);
  assert.deepEqual(values('Italika DM 250 en $42,500. Escríbenos.'), [42500]);
  assert.deepEqual(values('Desde $1,200.50 o 850 mil pesos; $2.5 millones; $3 mdp; 90 USD; 1200 MXN'), [1200.5, 850000, 2500000, 3000000, 90, 1200]);
  assert.deepEqual(values('$42.500 pesos'), [42500], 'puntos de miles');
  assert.deepEqual(values('$42,500 M.N. · $8,500 m² · a $500 m de la playa'), [42500, 8500, 500], 'M.N., m² y metros no son millones');
  assert.deepEqual(values('42 mil 500 pesos; MXN 39,900; USD 90; 39,900 MN'), [42500, 39900, 90, 39900]);
  assert.deepEqual(pricesInLabel('850 mil pesos'), [850000]);
  assert.deepEqual(pricesInLabel('$1.5 millones'), [1500000]);
  assert.deepEqual(values('Modelo 2026, 250 cc, 3 recámaras, 180 m2, 10 % más ligera, llama al 81 1234 5678'), []);
  assert.deepEqual(pricesInLabel('$1,200 a $1,500'), [1200, 1500]);
  assert.ok(isKnownPrice(1160, [1000]), 'con IVA es el mismo precio');
  assert.ok(isKnownPrice(1000, [1160]), 'y sin IVA');
  assert.ok(!isKnownPrice(990, [1000]));
});

test('texto: el precio real y las condiciones pasan; el inventado y el resultado garantizado, no', () => {
  const known = [42500, 1890];
  assert.deepEqual(brandIssues('Italika DM 250 en $42,500 y casco en $1,890, con garantía de 1 año.', known), []);
  assert.deepEqual(brandIssues('Pago 100% seguro y ventas por WhatsApp. Crédito sujeto a aprobación.', known), []);
  assert.deepEqual(brandIssues('Italika DM 250 a solo $39,900.', known).map((i) => i.regla), ['precio']);
  assert.match(brandIssues('A solo $39,900.', known)[0].detalle, /\$39,900/);
  for (const t of ['¡Ganancias garantizadas!', 'Tu crédito asegurado', 'Resultados 100% garantizados', 'Te aseguramos ventas', 'Aprobación segura']) {
    assert.deepEqual(brandIssues(t, known).map((i) => i.regla), ['promesa'], t);
  }
  // El aviso legal que niega la promesa sí pasa; con una promesa de verdad al lado, no.
  for (const t of ['Resultados no garantizados.', 'No garantizamos resultados.', 'No hay ganancias garantizadas.']) assert.deepEqual(brandIssues(t, known), [], t);
  assert.equal(brandIssues('No garantizamos resultados. ¡Ganancias garantizadas!', known).length, 1);
  // Un precio anterior solo vale dicho como anterior.
  assert.deepEqual(brandIssues('Antes $50,000, ahora $42,500', known, [50000]), []);
  assert.deepEqual(brandIssues('De $50,000 a $42,500', known, [50000]), []);
  assert.equal(brandIssues('Llévatela en $50,000', known, [50000]).length, 1);
  // Sin ningún precio registrado no hay con qué comparar: no se inventa un error.
  assert.deepEqual(brandIssues('Consulta en $500', []), []);
});

test('ganadora: pide cifras al día, los mínimos y 20 % de diferencia', () => {
  const v = (nombre: string, o: Partial<VariantStats> = {}): VariantStats => ({ nombre, spend: 1000, chats: 40, sales: 4, days: 6, fresh: true, currency: 'MXN', ...o });
  const o = { metric: 'costo_por_chat' as const, minChats: 10, minDays: 3 };
  assert.equal(winnerProblem(v('A'), [v('B', { chats: 20 })], o), '');
  assert.match(winnerProblem(v('A'), [v('B', { chats: 37 })], o), /empate/);
  assert.match(winnerProblem(v('A', { chats: 20 }), [v('B')], o), /empate/, 'la perdedora no se declara ganadora');
  assert.match(winnerProblem(v('A'), [v('B', { chats: 4 })], o), /4 chats y el mínimo/);
  assert.match(winnerProblem(v('A', { days: 2 }), [v('B', { chats: 20 })], o), /lleva 2 días/);
  assert.match(winnerProblem(v('A', { fresh: false }), [v('B', { chats: 20 })], o), /no están al día/);
  assert.match(winnerProblem(v('A', { currency: 'USD' }), [v('B', { chats: 20 })], o), /monedas distintas/);
  assert.match(winnerProblem(v('A', { sales: 0 }), [v('B')], { ...o, metric: 'costo_por_venta' }), /no tiene ventas/);
});

test('lo que ve el modelo: el Copiloto conserva su tope; un agente puede pedir uno mayor', () => {
  const data = { mensajes: Array.from({ length: 30 }, (_, i) => ({ n: i, texto: 'x'.repeat(400) })) };
  assert.ok(forModel(data).length < 3100);
  const wide = forModel(data, { result: 20000, text: 700, items: 40 });
  assert.equal(JSON.parse(wide).mensajes.length, 30);
  assert.equal(JSON.parse(wide).mensajes[0].texto.length, 400);
});
