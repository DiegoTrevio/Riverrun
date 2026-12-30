/** El asistente encuentra el dato correcto y sus respuestas verdaderas salen; lo inventado sigue sin salir. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, store, waitFor } from './harness.js';
import { bigBusiness, priceOf, QUESTIONS } from './correct-answers-fixtures.js';
import { passages, searchKey, selectKnowledge } from '../src/engine/knowledge-search.js';
import { knowledgeQuery, semanticQuery } from '../src/engine/context.js';
import { FactCorpus } from '../src/engine/text.js';
import { unsupportedClaims } from '../src/engine/claims.js';
import { factText } from '../src/engine/knowledge-facts.js';
import type { KnowledgeItem, Message } from '../src/types.js';

const { config } = await import('../src/config.js');
const { indexKnowledge, semanticKnowledge, vectorAvailable } = await import('../src/engine/knowledge.js');
const dbOk = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !dbOk && 'PostgreSQL no disponible' }, fn);
const semanticWas = config.knowledgeSearch.enabled;
let h: Awaited<ReturnType<typeof createHarness>>;
before(async () => { if (dbOk) h = await createHarness(); });
after(async () => { config.knowledgeSearch.enabled = semanticWas; if (h) await h.app.close(); await pool.end(); });

const size = (items: KnowledgeItem[]) => items.reduce((n, k) => n + k.title.length + k.content.length + 30, 0);
const has = (items: KnowledgeItem[], text: string) => items.some((k) => k.content.includes(text));
const one = (content: string, extra: Partial<KnowledgeItem> = {}): KnowledgeItem => ({ id: 'x', chatbot_id: 'b', category: '', title: 'Documento', content, active: true, always_include: false, sort_order: 0, ...extra });

test('con más información de la que cabe, encuentra el dato aunque el cliente use otras palabras', () => {
  const items = bigBusiness();
  assert.ok(size(items) > 24_000);
  for (const budget of [24_000, 8_000]) {
    for (const [question, fact] of QUESTIONS) {
      const found = selectKnowledge(items, question, budget);
      assert.ok(has(found, fact), `${budget}: «${question}» debía traer «${fact}»`);
      assert.ok(size(found) <= budget, `«${question}» pasó el presupuesto`);
    }
  }
});

test('un catálogo más grande que el presupuesto va por partes y avisa que hay más', () => {
  const catalog = bigBusiness().find((k) => k.id === 'catalog')!;
  assert.ok(catalog.content.length > 24_000);
  const [found] = selectKnowledge([catalog], 'cuánto cuestan los rascadores', 3_000);
  assert.equal(found.partial, true);
  assert.ok(found.content.includes('Rascador de 3 niveles: $1,480'));
  assert.ok(found.content.includes('Accesorios'), 'conserva el encabezado de la sección');
  // Cada renglón mostrado es un renglón completo del catálogo: un precio no se separa de su producto.
  const rows = new Set(catalog.content.split('\n'));
  for (const line of found.content.split('\n')) assert.ok(line === '[…]' || rows.has(line), line);
});

test('si todo cabe, va todo y nada se marca como parte', () => {
  const items = bigBusiness();
  assert.equal(selectKnowledge(items, 'hola', 100_000), items);
});

test('lo marcado como siempre presente va completo aunque no tenga que ver', () => {
  const items = bigBusiness().map((k) => (k.id === 'policies' ? { ...k, always_include: true } : k));
  const found = selectKnowledge(items, 'croquetas nupec', 6_000);
  assert.equal(found.find((k) => k.id === 'policies')?.content, items.find((k) => k.id === 'policies')!.content);
});

test('reconoce conjugaciones, plurales y faltas de ortografía, sin confundir palabras distintas', () => {
  for (const [a, b] of [['precio', 'precios'], ['esterilizar', 'esterilización'], ['envían', 'envíos'], ['factura', 'facturación'], ['horario', 'orario'], ['vacuna', 'bacuna'], ['limpieza', 'limpiesa'], ['hospedarlo', 'hospedaje'], ['clases', 'clase']]) {
    assert.equal(searchKey(a.normalize('NFD').replace(/[̀-ͯ]/g, '')), searchKey(b.normalize('NFD').replace(/[̀-ͯ]/g, '')), `${a} / ${b}`);
  }
  assert.notEqual(searchKey('perro'), searchKey('perla'));
  assert.notEqual(searchKey('15'), searchKey('150'));
  const items = [one('Relleno de otra cosa. '.repeat(100), { id: 'a' }), one(`Pedicure $300\n${'Texto cualquiera de la página. '.repeat(60)}`, { id: 'b' })];
  assert.ok(has(selectKnowledge(items, 'cuanto por el pedicrue', 900), 'Pedicure $300'), 'dos letras volteadas');
});

test('la pregunta nueva pesa más que lo platicado, y lo platicado aclara una pregunta corta', () => {
  const items = bigBusiness();
  const talk = 'Hola, busco croquetas Royal Canin gato esterilizado\nTenemos varias presentaciones de Royal Canin gato esterilizado';
  assert.ok(has(selectKnowledge(items, { latest: 'y la de 8 kilos?', context: talk }, 3_000), `Royal Canin gato esterilizado 8 kg: ${priceOf('Royal Canin', 'gato esterilizado', 8)}`));
  assert.ok(has(selectKnowledge(items, { latest: 'ah ok, y dónde están ubicados?', context: talk }, 3_000), 'División del Norte 2450'));
});

test('qué se busca: el mensaje citado y lo anterior son contexto; la respuesta del asistente, solo si el mensaje no se entiende solo', () => {
  const m = (id: number, direction: 'in' | 'out', content: string, meta = {}) => ({ id, direction, sender: direction === 'in' ? 'customer' : 'bot', content, meta }) as unknown as Message;
  const history = [m(1, 'in', 'busco una cama'), m(2, 'out', 'Tenemos la ortopédica y la redonda')];
  const pending = [m(3, 'in', '¿y la segunda cuánto cuesta?', { quoted: { text: 'Cama redonda' } })];
  const q = knowledgeQuery(pending, [...history, ...pending]);
  assert.equal(q.latest, '¿y la segunda cuánto cuesta?');
  assert.ok(q.context!.includes('la redonda') && q.context!.includes('Cama redonda') && !q.context!.includes('segunda'));
  assert.ok(semanticQuery(pending, [...history, ...pending], q.latest).context!.includes('la redonda'));
  const clear = '¿hacen envíos de camas ortopédicas a Guadalajara por paquetería?';
  assert.ok(!semanticQuery([m(4, 'in', clear)], history, clear).context!.includes('la redonda'));
});

test('los pasajes no separan la pregunta de su respuesta ni pierden texto', () => {
  const faq = Array.from({ length: 40 }, (_, i) => `¿Pregunta número ${i}?\nRespuesta ${i} con su explicación completa para el cliente.`).join('\n');
  const parts = passages(faq);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => !p.text.endsWith('?')));
  assert.equal(parts.map((p) => p.text).join('\n'), faq);
  const long = 'palabra '.repeat(1_000).trim();
  assert.equal(passages(long).map((p) => p.text).join(' ').replace(/\s+/g, ' '), long);
  const table = `Producto | Chico | Grande\n${Array.from({ length: 60 }, (_, i) => `Artículo ${i} | $${i + 100} | $${i + 200}`).join('\n')}`;
  assert.ok(passages(table).slice(1).every((p) => p.heading === 'Producto | Chico | Grande'), 'cada parte de una tabla recuerda sus columnas');
});

test('un documento guardado en varios elementos conserva sus columnas y avisa que hay más', () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => `Artículo ${from + i} | $${from + i + 1000} | $${from + i + 2000}`).join('\n');
  const table = { title: 'Servicios y precios', category: 'productos', source_name: 'precios.xlsx' };
  const items = [
    one(`Producto | Chico | Grande\n${rows(1, 90)}`, { ...table, id: 'p1' }),
    one(rows(91, 90), { ...table, id: 'p2' }),
    one(`${rows(181, 20)}\nTapete azul | $77 | $88`, { ...table, id: 'p3' }),
  ];
  // Un renglón de en medio y uno de un elemento corto, que va completo.
  for (const [question, row] of [['precio del artículo 150', 'Artículo 150 | $1150 | $2150'], ['cuánto cuesta el tapete azul', 'Tapete azul | $77 | $88']]) {
    const found = selectKnowledge(items, question, 2_500).find((k) => k.content.includes(row));
    assert.ok(found, question);
    assert.equal(found.partial, true, 'la IA sabe que la lista sigue');
    assert.ok(found.content.startsWith('Producto | Chico | Grande\n'), 'dice qué es cada columna');
  }
  // Otro archivo con el mismo tema no hereda nada, y uno completo no se marca.
  const other = one(rows(900, 2), { ...table, id: 'o', source_name: 'otra.xlsx' });
  const found = selectKnowledge([...items, other], 'artículo 900', 2_500).find((k) => k.id === 'o')!;
  assert.deepEqual([found.partial, found.content], [undefined, other.content]);
  assert.deepEqual(selectKnowledge(items, 'artículo', 50_000), items, 'si todo cabe, va igual');
});

const BUSINESS = [
  'Arrachera 300 g $340\nCerveza nacional $60\nMartes 20% de descuento en alimentos.\nPrecios más IVA.\nSalón privado $4,500 por 5 horas. Para apartar se pide 30%.\nCasa en Cumbres $3,850,000. Enganche mínimo 10%.\nManejamos Nupec y Hills. El salón es para 40 personas.\nCirugía $2,400. Anticipo de 50%.',
];
const blocked = (reply: string, customer = '') => [
  ...new FactCorpus([...BUSINESS, customer]).unverified(reply, new FactCorpus(BUSINESS), new FactCorpus([customer])),
  ...unsupportedClaims(reply, BUSINESS),
];

test('una cuenta correcta dicha en una frase normal no se frena', () => {
  const ok: [string, string?][] = [
    ['Los martes hay 20% de descuento: la arrachera de $340 te queda en $272.'],
    ['La arrachera cuesta $340 más IVA, o sea $394.40.'],
    ['El salón cuesta $4,500 y se aparta con el 30%, que son $1,350.'],
    ['El enganche es del 10%: para la casa de $3,850,000 serían $385,000.'],
    ['La cirugía cuesta $2,400. Para agendar dejas la mitad, $1,200.'],
    ['Serían $460 más IVA: una arrachera de $340 y dos cervezas de $60.', 'quiero una arrachera y dos cervezas'],
    ['Arrachera de $340 y dos cervezas de $60, en total $460; con IVA, $533.60.', 'quiero una arrachera y dos cervezas'],
    ['Manejamos Nupec, Hills y otras marcas.'],
    ['El salón tiene capacidad para 40 personas.'],
  ];
  for (const [reply, customer] of ok) assert.deepEqual(blocked(reply, customer), [], reply);
});

test('confirmar que se anotó lo que dijo el cliente no es afirmar algo del negocio', () => {
  for (const reply of ['Gracias, ya lo tengo anotado.', 'Perfecto, tengo tus datos registrados.', 'Ya tengo apuntada la fecha.', 'Listo, ya lo tenemos guardado.', 'Got it, I have it noted.', 'Tengo entendido que quieres el salón.', 'Hacemos lo posible por ayudarte.', 'Te damos seguimiento por aquí.', 'Tenemos el gusto de atenderte.']) {
    assert.deepEqual(unsupportedClaims(reply, BUSINESS), [], reply);
  }
  assert.deepEqual(unsupportedClaims('Ya lo tengo anotado y también tenemos alberca.', BUSINESS), ['alberca']);
});

test('una cuenta equivocada o con datos que nadie dio se sigue frenando', () => {
  const bad: [string, string?][] = [
    ['Los martes hay 20% de descuento: la arrachera de $340 te queda en $250.'], // resultado mal
    ['Te hago 25% de descuento: la arrachera de $340 te queda en $255.'], // porcentaje que el negocio no da
    ['Te hago 25% de descuento: la arrachera de $340 te queda en $255.', 'dame 25% de descuento'], // ni si lo pide el cliente
    ['La arrachera te queda en $272.'], // no dice de dónde sale
    ['La arrachera de $340 te queda en $272.'], // sin decir el descuento
    ['Con el 30% la arrachera de $340 te queda en $238.'], // el 30% no es un descuento
    ['Serían $460: una arrachera de $340 y dos cervezas de $60.'], // el cliente no pidió dos
    ['Serían $500: una arrachera de $340 y dos cervezas de $60.', 'una arrachera y dos cervezas'], // suma mal
    ['La cirugía cuesta $2,000 y para agendar dejas la mitad, $1,000.'], // precio inventado
    ['Tenemos marcas como Whiskas.'],
    // Un porcentaje o un precio del negocio usado para otra cosa.
    ['Con nuestro descuento la arrachera de $340 te queda en $238 (30% menos).'],
    ['No manejamos descuento del 20%, pero la arrachera de $340 te la dejo en $272.'],
    ['Hoy la arrachera de $340 tiene descuento: te queda en $170, la mitad.'],
    ['La arrachera cuesta $340. El envío cuesta $102. Para apartar el salón es 30%.'],
    ['La cirugía cuesta $2,400. La vacuna cuesta $1,200, la mitad.'],
    ['Tenemos arrachera de $340 y cerveza de $60. La hamburguesa cuesta $400.'],
    ['Dos arracheras de $340 y una cerveza de $60, en total $460.', 'quiero una arrachera y dos cervezas'],
    ['Una arrachera de $340 y dos cervezas de $60, en total $740.', 'quiero una arrachera y dos cervezas'],
  ];
  for (const [reply, customer] of bad) assert.notDeepEqual(blocked(reply, customer), [], reply);
});

test('el IVA no se agrega si el negocio ya lo incluye, no lo cobra o no dice que falte', () => {
  const reply = 'La arrachera cuesta $340 más IVA, o sea $394.40.';
  for (const note of ['Todos los precios ya incluyen IVA.', 'IVA incluido.', 'No cobramos IVA.', 'Facturamos con IVA.']) {
    const source = [`Arrachera $340. ${note}`];
    assert.deepEqual(new FactCorpus(source).unverified(reply, new FactCorpus(source), new FactCorpus([])), ['394.4'], note);
  }
});

test('un descuento o un anticipo solo vale para lo que el negocio dice y con su condición', () => {
  const check = (business: string, reply: string) => new FactCorpus([business]).unverified(reply, new FactCorpus([business]), new FactCorpus([]));
  const spa = 'Masaje $600\nFacial $500\n10% de descuento en faciales.';
  const salon = 'Corte de dama $200. Corte de caballero $150. Tinte $800. Para agendar tintes pedimos anticipo del 50%. 10% de descuento en corte de dama.';
  const bad: [string, string][] = [
    [spa, 'El masaje de $600 con 10% de descuento te queda en $540.'],
    [spa, 'Con 10% de descuento en faciales, el masaje de $600 te queda en $540.'],
    [spa, 'El facial tiene 10% de descuento. El masaje de $600 con ese 10% de descuento te queda en $540.'],
    ['Arrachera $340\nCerveza $60\n20% de descuento en cervezas.', 'La arrachera de $340 con 20% de descuento te queda en $272.'],
    [salon, 'Para apartar tu corte de dama de $200 el anticipo es de $100 (50%).'],
    [salon, 'El corte de caballero de $150 con 10% de descuento te queda en $135.'],
    ['Arrachera $340\n20% de descuento solo los martes pagando en efectivo.', 'La arrachera de $340 con 20% de descuento te queda en $272.'],
    ['Arrachera $340\n20% de descuento solo los martes pagando en efectivo.', 'Los martes la arrachera de $340 con 20% de descuento te queda en $272.'],
  ];
  bad.push(
    ['Masaje $600, Facial $500, 10% de descuento en faciales', 'El masaje de $600 con 10% de descuento te queda en $540.'],
    ['Arrachera $340\nCostillas $300\n10% de descuento en costillas.', 'La arrachera de $340 con 10% de descuento te queda en $306.'],
    ['Corte $200\nConsulta $500\n20% de descuento en consultas.', 'El corte de $200 con 20% de descuento te queda en $160.'],
    ['Masaje $600\nPan $40\n10% de descuento en pan.', 'El masaje de $600 con 10% de descuento te queda en $540.'],
    ['$600 masaje\n$500 facial\n10% de descuento en faciales.', 'El masaje de $600 con 10% de descuento te queda en $540.'],
    [salon, 'El corte de $150 con 10% de descuento te queda en $135.'],
    ['Corte de dama $200\nCorte de caballero $200\n10% de descuento en corte de dama.', 'El corte de caballero de $200 con 10% de descuento te queda en $180.'],
    ['Arrachera $340\n20% de descuento de lunes a viernes.', 'El sábado la arrachera de $340 con 20% de descuento te queda en $272.'],
  );
  for (const [business, reply] of bad) assert.notDeepEqual(check(business, reply), [], reply);
  const ok: [string, string][] = [
    ['Tenemos masaje $600\nFacial $500\nTenemos 10% de descuento en todo.', 'El facial de $500 con 10% de descuento te queda en $450.'],
    ['Servicio a domicilio $50\nFacial $500\n10% de descuento en todos los servicios.', 'El facial de $500 con 10% de descuento te queda en $450.'],
    ['Cita de valoración $200\nTinte $800\nPara agendar tu cita pedimos 50% de anticipo.', 'Para agendar el tinte de $800 el anticipo es de $400 (50%).'],
    ['Arrachera $340\n20% de descuento de lunes a viernes.', 'El miércoles la arrachera de $340 con 20% de descuento te queda en $272.'],
    ['Arrachera $340\n20% de descuento de lunes a viernes.', 'Entre semana la arrachera de $340 con 20% de descuento te queda en $272.'],
    ['Corte $200\n10% de descuento a clientes nuevos.', 'Por ser tu primera visita, el corte de $200 con 10% de descuento te queda en $180.'],
    [salon, 'El corte de $200 con 10% de descuento te queda en $180.'],
    [spa, 'El facial de $500 con 10% de descuento te queda en $450.'],
    [spa, 'Tenemos 10% de descuento en faciales: de $500 te queda en $450.'],
    ['Masaje $600\nFacial $500\n10% de descuento en faciales y masajes.', 'El masaje de $600 con 10% de descuento te queda en $540.'],
    ['Masaje $600\nFacial $500\n10% de descuento en todo.', 'El masaje de $600 con 10% de descuento te queda en $540.'],
    [salon, 'El corte de dama de $200 con 10% de descuento te queda en $180.'],
    [salon, 'El tinte cuesta $800. Para agendar pedimos el 50% de anticipo: $400 de $800.'],
    ['Arrachera $340\n20% de descuento solo los martes pagando en efectivo.', 'Los martes, pagando en efectivo, la arrachera de $340 con 20% de descuento te queda en $272.'],
  ];
  for (const [business, reply] of ok) assert.deepEqual(check(business, reply), [], reply);
});

test('una lista de precios en un solo renglón no separa el producto de su precio', () => {
  const line = Array.from({ length: 90 }, (_, i) => `Rascador modelo${i} de tres niveles $${1000 + i}`).join(' ');
  for (const p of passages(line)) assert.ok(/^Rascador/.test(p.text) && /\$\d+$/.test(p.text), p.text.slice(-60));
});

test('un mensaje enorme no detiene la búsqueda ni el resultado pasa del presupuesto', () => {
  const words = (n: number, seed: number) => Array.from({ length: n }, (_, i) => `a${((i + 1) * seed * 7919).toString(36).replace(/\d/g, 'x')}`).join(' ');
  const items = Array.from({ length: 10 }, (_, i) => one(words(6_000, i + 3), { id: `k${i}` }));
  const started = Date.now();
  selectKnowledge(items, { latest: words(1_000, 101), context: words(6_000, 103) }, 24_000);
  assert.ok(Date.now() - started < 5_000, `tardó ${Date.now() - started} ms`);
  const blank = one(`Corte $100${'\n'.repeat(45_000)}Fin del documento`);
  assert.ok(size(selectKnowledge([blank], 'corte', 2_000)) <= 2_000);
});

t('de principio a fin: contesta un precio que está al fondo de un catálogo que no cabe', async () => {
  await h.createBot({ ai: { debounce_seconds: 0 } });
  for (const k of bigBusiness()) await store.upsertKnowledge(h.botId, { title: k.title, category: k.category, content: k.content });
  h.setScript(() => ({ messages: ['El rascador de 3 niveles cuesta $1,480.'] }));
  await h.webhook('cuanto por el rascador?');
  await waitFor(() => h.sent.some((m) => m.text.includes('1,480')));
  await h.idle();
  assert.equal(h.calls.length, 1, 'la respuesta verdadera sale al primer intento');
  const prompt = String(h.calls[0].messages[0].content);
  assert.ok(prompt.includes('Rascador de 3 niveles: $1,480'));
  assert.ok(prompt.includes('Productos y precios (extracto: hay más que no ves aquí'));
});

t('la búsqueda por significado también trae el renglón exacto que solo coincide por palabras', async () => {
  if (!await vectorAvailable()) return;
  config.knowledgeSearch.enabled = true;
  // El proveedor de prueba opina que todo se parece igual: solo las palabras distinguen el renglón.
  const ai = { complete: async () => { throw new Error('No chat'); }, transcribe: async () => '', embed: async (texts: string[], model: string) => ({ vectors: texts.map(() => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0))), model, input_tokens: 1, latency_ms: 1 }) };
  const bot = (await store.getChatbot(h.botId))!;
  await query('INSERT INTO semantic_settings(account_id,enabled,daily_token_budget) VALUES($1,true,10000000) ON CONFLICT(account_id) DO UPDATE SET enabled=true,daily_token_budget=10000000', [bot.account_id]);
  await indexKnowledge(bot, ai);
  const found = await semanticKnowledge(bot, await store.listKnowledge(bot.id, true), 'transportadora para avión', ai);
  assert.ok(found && has(found, 'Transportadora chica para avión: $890'));
  assert.ok(size(found) <= bot.ai.knowledge_char_budget + 200, `tamaño ${size(found)}`);
  assert.equal(new Set(found.map((k) => k.id)).size, found.length, 'sin documentos repetidos');
});
const query = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows;
