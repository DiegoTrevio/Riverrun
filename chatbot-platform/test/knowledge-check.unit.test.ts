/** Revisión de lo que aprende el agente: precios que se contradicen, columnas privadas, lo que falta y lo pegado. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error módulo del panel sin tipos
import { groupSources, knownTexts, mergeDocs, missingTopics, parsePasted, priceConflicts, privateColumns, withoutColumns } from '../public/js/knowledge-check.js';

test('avisa cuando dos fuentes dan precios distintos de lo mismo, aunque lo escriban diferente', () => {
  const found = priceConflicts([
    { name: 'menu.pdf', text: 'Café americano: $40\nPan dulce: $25' },
    { name: 'precios.txt', text: '- cafe americano — $45 MXN\nPan Dulce: $25.00' },
  ]);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].values.map((v: { source: string; price: string }) => v.source), ['menu.pdf', 'precios.txt']);
});

test('compara dos listas de Excel con las mismas columnas', () => {
  const found = priceConflicts([
    { name: 'enero.xlsx', text: 'Producto: Silla · Precio: $900\nProducto: Mesa · Precio: $2,000' },
    { name: 'febrero.xlsx', text: 'Producto: Silla · Precio: $950\nProducto: Mesa · Precio: $2,000.00' },
  ]);
  assert.deepEqual(found.map((c: { label: string }) => c.label), ['Silla']);
});

test('compara una lista de Excel con lo escrito en un documento, sin mirar la columna de costo', () => {
  const found = priceConflicts([
    { name: 'lista.xlsx', text: 'Producto: Silla · Precio: $900 · Costo: $400' },
    { name: 'folleto.docx', text: 'Silla: $950' },
  ]);
  assert.deepEqual(found, [{ label: 'Silla', values: [{ source: 'lista.xlsx', price: '$900' }, { source: 'folleto.docx', price: '$950' }] }]);
});

test('no avisa por presentaciones distintas, precios sin nombre ni renglones con varios precios', () => {
  assert.deepEqual(priceConflicts([
    { name: 'a', text: 'Producto: Café · Chico: $30 · Grande: $45\nPrecio: $100\nMasaje de $500 a $900' },
    { name: 'b', text: 'Producto: Té · Chico: $20\nPrecio: $200\nMasaje $700 o $800' },
  ]), []);
});

test('señala las columnas que suelen ser solo del negocio y las quita sin tocar lo demás', () => {
  const text = 'Lista de precios\nProducto: Silla · Precio: $900 · Costo: $400 · Proveedor: Muebles del Norte';
  const heads = privateColumns(text);
  assert.deepEqual(heads, ['Costo', 'Proveedor']);
  assert.equal(withoutColumns(text, heads), 'Lista de precios\nProducto: Silla · Precio: $900');
  assert.deepEqual(privateColumns('El costo de envío es de $80'), []);
});

test('dice qué le falta saber y deja de pedirlo cuando ya está', () => {
  const ask = (items: object[], opts?: object) => missingTopics(items, opts).map((t: { question: string }) => t.question);
  assert.equal(ask([]).length, 4);
  assert.equal(ask([], { hoursKnown: true }).length, 3);
  assert.deepEqual(ask([
    { title: 'Precios', content: 'Corte $250', category: 'precios', active: true },
    { title: 'Horario', content: 'Lunes a viernes', category: 'horarios', active: true },
    { title: 'Contacto', content: 'Dirección: Juárez 12', category: 'general', active: true },
    { title: '¿Cómo pago?', content: 'Aceptamos tarjeta', category: 'general', active: true },
  ]), []);
  assert.equal(ask([{ title: 'Precios', content: 'Corte $250', category: 'precios', active: false }]).length, 4);
});

test('junta lo aprendido por fuente; lo escrito a mano no tiene fuente', () => {
  const groups = groupSources([
    { source_name: 'menu.pdf', source_url: null, updated_at: '2026-01-01' },
    { source_name: 'menu.pdf', source_url: null, updated_at: '2026-02-01' },
    { source_name: null, source_url: 'https://ejemplo.mx', updated_at: '2026-01-01' },
    { source_name: null, source_url: null, updated_at: '2026-01-01' },
  ]);
  assert.deepEqual(groups.map((g: { name: string; topics: number; updated_at: string }) => [g.name, g.topics, g.updated_at]), [['menu.pdf', 2, '2026-02-01'], ['https://ejemplo.mx', 1, '2026-01-01']]);
});

test('lo pegado se lee como enlaces solo si todo son enlaces', () => {
  assert.deepEqual(parsePasted('  '), []);
  assert.deepEqual(parsePasted('www.minegocio.com\nhttps://otro.mx/menu\nwww.minegocio.com').map((x: { url: string }) => x.url), ['www.minegocio.com', 'https://otro.mx/menu']);
  assert.equal(parsePasted('Visita www.minegocio.com para ver el menú')[0].kind, 'text');
  assert.equal(parsePasted('Aceptamos tarjeta.')[0].kind, 'text');
});

test('dos fotos con el mismo nombre se conservan; el mismo archivo leído otra vez se reemplaza', () => {
  const names = (docs: { name: string }[]) => docs.map((d) => d.name);
  const photo = (n: number) => ({ name: 'image.jpg', n });
  assert.deepEqual(names(mergeDocs([], [photo(1), photo(2)])), ['image.jpg', 'image.jpg (2)']);
  assert.deepEqual(names(mergeDocs([photo(1)], [photo(2)], ['image.jpg (2)'])), ['image.jpg', 'image.jpg (3)']);
  assert.deepEqual(names(mergeDocs([], [{ name: 'menu.pdf' }, { name: 'menu.pdf' }])), ['menu.pdf', 'menu.pdf (2)']);
  assert.deepEqual(mergeDocs([{ name: 'menu.pdf', n: 1 }, { name: 'b.pdf', n: 1 }], [{ name: 'menu.pdf', n: 2 }], ['menu.pdf']), [{ name: 'b.pdf', n: 1 }, { name: 'menu.pdf', n: 2 }]);
});

test('las partes de un mismo archivo no se contradicen entre sí', () => {
  const item = (content: string, source_name: string | null = 'menu.xlsx') => ({ title: 'Precios', content, source_name, active: true });
  assert.deepEqual(priceConflicts(knownTexts([item('Café: $30'), item('Café: $45')])), []);
  assert.equal(priceConflicts(knownTexts([item('Café: $30'), item('Café: $45', 'otro.pdf')])).length, 1);
});

test('avisa de columnas con datos de candidatos o de lo que cobra la agencia', () => {
  const row = 'Puesto: Soldador · Zona: Apodaca · Sueldo: $3,900 semanales · Comisión: 15% · Candidato: Ana Ruiz · CURP: XXXX000000 · Notas internas: urge · Estatus: Abierta';
  assert.deepEqual(privateColumns(row), ['Comisión', 'Candidato', 'CURP', 'Notas internas']);
  assert.equal(withoutColumns(row, privateColumns(row)), 'Puesto: Soldador · Zona: Apodaca · Sueldo: $3,900 semanales · Estatus: Abierta');
});
