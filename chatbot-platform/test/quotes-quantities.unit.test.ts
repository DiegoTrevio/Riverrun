/** Cantidades: lo que se cotiza es lo que pidió el cliente, como lo escribió y con su último cambio. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDecision, type QuoteValidation } from '../src/engine/validator.js';
import { citationProblem, CalculatorDefinition } from '../src/quotes/calculator.js';
import { formatTotals } from '../src/quotes/format.js';
import { countedByUnit, customerSaidQuantity, newerQuantity, quantitiesIn } from '../src/quotes/quantities.js';
import { hydrateChatbot } from '../src/types.js';

const reads: [string, number, number[]][] = [
  // texto, lo que dice, lo que antes se aceptaba por error
  ['2.5 metros', 2.5, [25]],
  ['3 docenas de rosas', 36, []],
  ['media docena', 6, []],
  ['2 mil volantes', 2000, [2, 1000]],
  ['dos mil quinientos volantes', 2500, []],
  ['una hora y media', 1.5, [1]],
  ['2 horas y media', 2.5, [2]],
  ['2 1/2 metros', 2.5, []],
  ['un par de mesas', 2, []],
  ['eighty guests', 80, []],
  ['one hundred and twenty chairs', 120, [100, 20]],
  ['1,500 piezas', 1500, [1.5]],
  ['80 personas y media hora de brindis', 80, [80.5]],
  ['40 m2', 40, [2]],
  ['0.500 kg', 0.5, [500]],
  ['metro y medio', 1.5, [0.5]],
  ['docena y media', 18, [0.5]],
  ['a dozen roses', 12, []],
];

test('cantidades: cifras, palabras, docenas, medias y en inglés, sin lecturas equivocadas', () => {
  for (const [text, good, bad] of reads) {
    assert.ok(quantitiesIn(text).includes(good), `${text} → ${quantitiesIn(text)}`);
    for (const b of bad) assert.equal(quantitiesIn(text).includes(b), false, `${text} no es ${b}`);
  }
});

test('cantidades: un pedazo de otro número no cuenta como lo que dijo el cliente', () => {
  assert.equal(customerSaidQuantity(40, '40', ['quiero 140 metros']), false);
  assert.equal(customerSaidQuantity(60, 'sesenta', ['sesenta y cinco sillas']), false);
  assert.equal(customerSaidQuantity(140, '140 metros', ['quiero 140 metros']), true);
});

test('cantidades: la última que pidió gana; lo que agrega o cuenta otra cosa no la cambia', () => {
  assert.equal(newerQuantity(80, '80 personas', ['somos 80 personas', 'mejor 100 personas']), 100);
  assert.equal(newerQuantity(100, '100 personas', ['somos 80 personas', 'mejor 100 personas']), null);
  assert.equal(newerQuantity(80, '80 personas', ['somos 80 personas', 'y otras 20 personas en la terraza']), null);
  assert.equal(newerQuantity(80, '80 personas', ['somos 80 personas', 'y 10 mesas']), null);
  assert.equal(newerQuantity(80, '80 personas', ['banquete para 80 personas', 'ya no 80, ahora 100 personas']), 100);
  assert.equal(newerQuantity(80, '80 personas', ['banquete para 80 personas', 'mejor 100 personas, y también decoración']), 100);
  assert.equal(newerQuantity(80, '80 personas', ['banquete para 80 personas', 'mejor que sean 100']), 100);
  for (const other of ['¿el precio es por 1 persona?', 'una persona del equipo me puede atender?', '¿tienen mesa para 10 personas?', 'mejor a las 5']) {
    assert.equal(newerQuantity(80, '80 personas', ['banquete para 80 personas', other]), null, other);
  }
  assert.equal(countedByUnit('persona', ['banquete para 80 personas', '¿el precio es por 1 persona?']), 80);
});

const bot = hydrateChatbot({ id: 'b', account_id: 'c', name: 'B', active: true, personality: {}, rules: {}, data_fields: [], flow: {}, ai: {}, created_at: new Date(), updated_at: new Date() } as any);
const quotes: QuoteValidation = {
  items: { PERSONA: { id: 'p', name: 'Banquete', exact: true, unit: 'persona' }, SALON: { id: 's', name: 'Salón', exact: true, unit: 'evento' } },
  requiredFields: [], open: false, allowFinal: true,
};
const validate = (items: { item_code: string; qty: number; qty_quote: string }[], said: string[], final = false) => validateDecision({
  raw: { action: 'reply', messages: ['Te comparto la cotización.'], quote: { action: 'prepare', items, notes: '', wants_final: false } },
  bot, images: [], sentImageIds: [], groundingSources: [], customerText: said.at(-1)!, customerDataSources: said.slice(0, -1), quotes, final,
} as any);

test('validador: «80 personas» no se cotiza como 1, ni en el último intento', () => {
  const items = [{ item_code: 'PERSONA', qty: 1, qty_quote: '' }, { item_code: 'SALON', qty: 1, qty_quote: '' }];
  assert.match(validate(items, ['Salón y banquete para 80 personas']).retryable.join(' '), /dijo 80 \(se cobra por persona\), no 1/);
  assert.match(validate(items, ['Salón y banquete para 80 personas']).retryable.join(' '), /Si para esto sí pidió 1, copia en qty_quote/);
  assert.equal(validate(items, ['Salón y banquete para 80 personas'], true).plan.quote, null);
  assert.ok(validate([items[1]], ['Salón para 80 personas']).plan.quote, 'un salón para 80 personas sí es 1 evento');
});

test('validador: si el cliente cambió la cantidad, se pide usar la nueva', () => {
  const said = ['Banquete para 80 personas', 'mejor que sean 100 personas'];
  assert.match(validate([{ item_code: 'PERSONA', qty: 80, qty_quote: '80 personas' }], said).retryable.join(' '), /de 80 a 100/);
  assert.equal(validate([{ item_code: 'PERSONA', qty: 100, qty_quote: '100 personas' }], said).plan.quote?.lines[0].qty, 100);
});

test('validador: el mismo concepto dos veces se suma (antes la segunda cantidad se perdía)', () => {
  const said = ['30 personas el sábado y 50 personas el domingo'];
  const two = [{ item_code: 'PERSONA', qty: 30, qty_quote: '30 personas el sábado' }, { item_code: 'PERSONA', qty: 50, qty_quote: '50 personas el domingo' }];
  assert.deepEqual(validate(two, said).plan.quote?.lines.map((l) => l.qty), [80]);
  assert.deepEqual(validate([two[0], two[0]], said).plan.quote?.lines.map((l) => l.qty), [30], 'repetido tal cual no se duplica');
});

test('validador: ofrecer o condicionar la cotización no cuenta como promesa; decir que ya la envía, sí', () => {
  const run = (message: string) => validateDecision({
    raw: { action: 'reply', messages: [message] }, bot, images: [], sentImageIds: [], groundingSources: [], customerText: 'hola', quotes,
  } as any).retryable.join(' ');
  for (const ok of ['¿Quieres que te prepare la cotización?', 'Te preparo la cotización en cuanto me digas la fecha.', 'Te comparto la ubicación del salón.']) assert.doesNotMatch(run(ok), /quote\.action/, ok);
  for (const bad of ['Te comparto tu cotización.', 'Aquí tienes tu cotización.', 'Estoy preparando tu cotización.', 'Here is your quote.', 'Dame un momento y calculo tu precio.', 'En breve te la envío.', 'Aquí tienes tu cotización para el evento.', 'Ya te preparo la cotización con esos datos.']) assert.match(run(bad), /quote\.action/, bad);
});

test('calculadora: la opción elegida no puede contradecir las palabras del cliente', () => {
  const [modelo, alto, instala] = CalculatorDefinition.parse({
    inputs: [
      { key: 'modelo', label: 'Modelo', type: 'option', options: [{ value: 'recta', label: 'MetroMalla Recta' }, { value: 'clasica', label: 'MetroMalla Clásica' }] },
      { key: 'alto', label: 'Altura', type: 'option', options: [{ value: '1.5', label: '1.50 m' }, { value: '2', label: '2.00 m' }] },
      { key: 'instala', label: 'Instalación', type: 'boolean', required: false },
    ],
    lines: [{ family: 'x', qty: '1' }],
  }).inputs;
  assert.ok(citationProblem(modelo, 'clasica', 'la recta'));
  assert.equal(citationProblem(modelo, 'clasica', 'la recta no, la clásica'), null);
  assert.equal(citationProblem(modelo, 'clasica', 'la de siempre'), null);
  assert.ok(citationProblem(alto, '1.5', 'de 2 metros'));
  assert.equal(citationProblem(alto, '2', 'de 2m de alto'), null);
  assert.equal(citationProblem(alto, '1.5', 'metro y medio'), null);
  assert.ok(citationProblem(instala, 'sí', 'sin instalación'));
  for (const yes of ['con instalación', 'no, con instalación', 'no hay problema, con instalación', 'sin problema, incluyan instalación']) assert.equal(citationProblem(instala, 'sí', yes), null, yes);
  assert.equal(citationProblem(alto, '1.5', 'la de metro y medio, son 2'), null);
  assert.equal(citationProblem(modelo, 'recta', 'la clásica no, recto'), null);
});

test('totales: una cotización leída sin sus renglones muestra su monto, no «Por confirmar»', () => {
  const q = { lines: [], subtotal_min: 100, subtotal_max: 100, iva_min: 16, iva_max: 16, total_min: 116, total_max: 116, open_ended: false, has_tbd: false, can_be_final: false };
  assert.equal(formatTotals(q).total, '$1.16');
  assert.equal(formatTotals({ ...q, total_min: 0, total_max: 0, has_tbd: true }).total, 'Por confirmar');
});
