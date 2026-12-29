/** Leer Word, Excel y PowerPoint: solo lo que se ve, con sus cifras como se ven. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docx, docxStyled, p, pptx, rawXlsx, xlsx } from './office-files.js';
const { docxText, formatExcelNumber, pptxText, xlsxSheets } = await import('../src/office-text.js');
const { importKnowledge, sourceFromFile } = await import('../src/knowledge-import.js');
const { sourceItems, splitContent } = await import('../src/templates/source-items.js');

const noAi = { complete: async () => { throw new Error('no debe llamar a la IA'); } } as any;
const file = (filename: string, buffer: Buffer) => sourceFromFile({ filename, mime: 'application/octet-stream', buffer });

test('Word: párrafos y tablas en orden; el texto oculto no se lee', () => {
  const table = `<w:tbl><w:tr><w:tc>${p('Limpieza')}</w:tc><w:tc>${p('$650')}</w:tc></w:tr></w:tbl>`;
  const text = docxText(docx(`${p('Clínica Sonrisa & más')}${p('Costo real: $90', '<w:vanish/>')}${table}${p('Abrimos de 9 a 7')}`));
  assert.equal(text, 'Clínica Sonrisa & más\nLimpieza | $650\nAbrimos de 9 a 7');
});

test('Word: un cuadro de texto no sale dos veces', () => {
  assert.equal(docxText(docx(`<mc:AlternateContent><mc:Choice>${p('Promo')}</mc:Choice><mc:Fallback>${p('Promo')}</mc:Fallback></mc:AlternateContent>`)), 'Promo');
});

test('PowerPoint: las diapositivas visibles', () => {
  assert.equal(pptxText(pptx([{ text: 'Paquete boda $45,000' }, { text: 'Margen interno', hidden: true }, { text: 'Paquete XV $30,000' }])), 'Paquete boda $45,000\n\nPaquete XV $30,000');
});

test('Excel: cifras como se ven; hojas, columnas y renglones ocultos no se leen', () => {
  const sheets = xlsxSheets(xlsx([
    { name: 'Precios', hiddenColumn: 2, rows: [['Producto', 'Precio', 'Costo', 'Descuento'], ['Limpieza', { v: 650, s: 1 }, { v: 90, s: 1 }, { v: 0.15, s: 2 }], { hidden: true, cells: ['Interno', 1] }] },
    { name: 'Costos', state: 'hidden', rows: [['Secreto', 1]] },
  ]));
  assert.equal(sheets.length, 1);
  assert.deepEqual(sheets[0].rows, [['Producto', 'Precio', '', 'Descuento'], ['Limpieza', '$650.00', '', '15%']]);
  assert.equal(formatExcelNumber(46023, 'dd/mm/yyyy'), '01/01/2026');
  assert.equal(formatExcelNumber(0.375, 'hh:mm'), '09:00');
  assert.equal(formatExcelNumber(1250, '#,##0 "MXN"'), '1,250 MXN');
  assert.equal(formatExcelNumber(1800, '[$$-80A]#,##0.00'), '$1,800.00');
  assert.equal(formatExcelNumber(8112345678, 'General'), '8112345678');
  assert.equal(formatExcelNumber(0.1 + 0.2, 'General'), '0.3');
});

test('una lista de precios en Excel se copia completa, con su título, sin gastar IA', async () => {
  const buffer = xlsx([{ name: 'Lista', rows: [['Precios 2026'], ['Producto', 'Chico', 'Grande'], ['Café', { v: 40, s: 1 }, { v: 55, s: 1 }], ['BEBIDAS FRÍAS'], ['Frappé', { v: 60, s: 1 }, { v: 75, s: 1 }], ['Té', { v: 35, s: 1 }, { v: 45, s: 1 }], ['Jugo', { v: 38, s: 1 }, { v: 50, s: 1 }]] }]);
  const r = await importKnowledge(noAi, file('lista.xlsx', buffer));
  assert.equal(r.sections.catalog, 'Precios 2026\nProducto: Café · Chico: $40.00 · Grande: $55.00\nBEBIDAS FRÍAS\nProducto: Frappé · Chico: $60.00 · Grande: $75.00\nProducto: Té · Chico: $35.00 · Grande: $45.00\nProducto: Jugo · Chico: $38.00 · Grande: $50.00');
  assert.equal(r.cost_usd, 0);
});

test('mensajes claros para lo que no se puede leer', () => {
  assert.throws(() => file('viejo.xls', Buffer.from('x')), /xlsx/);
  assert.throws(() => file('viejo.doc', Buffer.from('x')), /docx/);
  assert.throws(() => file('roto.docx', Buffer.from('x')), /dañado|contraseña/);
  // Windows declara un CSV como Excel.
  assert.equal(sourceFromFile({ filename: 'p.csv', mime: 'application/vnd.ms-excel', buffer: Buffer.from('a,b') }).kind, 'text');
});

const reply = (data: Record<string, string>, extra = {}) => ({ content: JSON.stringify({ description: '', catalog: '', hours: '', location: '', faq: '', other: '', ...data }), model: 'm', usage: { input_tokens: 10, cached_tokens: 0, output_tokens: 5 }, cost_usd: 0.01, latency_ms: 1, ...extra });
const longText = (n: number) => Array.from({ length: n }, (_, i) => `Servicio ${i}: descripción del servicio número ${i} con su detalle.`).join('\n');

test('un documento largo se lee completo, por partes, y se suma lo que gastó', async () => {
  const seen: string[] = [];
  const ai = { complete: async (req: any) => { seen.push(req.messages[1].content); return reply({ catalog: `parte ${seen.length}`, hours: 'Lunes a viernes de 9 a 7' }); } } as any;
  const text = longText(600);
  const r = await importKnowledge(ai, { kind: 'text', text, label: 'manual.docx' });
  assert.ok(seen.length > 1);
  assert.ok(seen.some((s) => s.includes('Servicio 599:')), 'llega hasta el final');
  assert.equal(r.truncated, false);
  assert.equal(r.sections.hours, 'Lunes a viernes de 9 a 7', 'lo repetido, una vez');
  assert.equal(r.sections.catalog.split('\n').length, seen.length);
  assert.equal(r.usage.input_tokens, 10 * seen.length);
  assert.ok(Math.abs(r.cost_usd! - 0.01 * seen.length) < 1e-9);
});

test('si la respuesta de la IA no cupo, se parte el texto en lugar de perder la mitad', async () => {
  let n = 0;
  const ai = { complete: async (req: any) => { n++; return req.messages[1].content.length > 8000 ? reply({}, { finish_reason: 'length' }) : reply({ catalog: `parte ${n}` }); } } as any;
  const r = await importKnowledge(ai, { kind: 'text', text: longText(150), label: 'x.txt' });
  assert.equal(n, 3);
  assert.equal(r.sections.catalog, 'parte 2\nparte 3');
  assert.equal(r.usage.input_tokens, 30, 'el intento que no cupo también cuenta');
});

test('un PDF cuya respuesta no cupo se rechaza con una salida, no se guarda a medias', async () => {
  const ai = { complete: async () => reply({ catalog: 'algo' }, { finish_reason: 'length' }) } as any;
  await assert.rejects(importKnowledge(ai, file('catalogo.pdf', Buffer.from('%PDF-1.4'))), /Divídelo/);
});

test('un tema grande se guarda en partes, sin separar una pregunta de su respuesta', () => {
  const faq = Array.from({ length: 40 }, (_, i) => `¿Pregunta ${i}?\nRespuesta ${i}, ${'dato '.repeat(30)}`).join('\n');
  const parts = splitContent(faq, 1000);
  assert.ok(parts.length > 3 && parts.every((x) => x.length <= 1000));
  assert.ok(parts.every((x) => !x.endsWith('?')));
  assert.equal(parts.join('\n').replace(/\s+/g, ' '), faq.replace(/\s+/g, ' ').trim(), 'no se pierde nada');
  assert.equal(splitContent('x'.repeat(2500), 1000).length, 3);
});

test('horario y ubicación siempre presentes; un catálogo grande se busca según la pregunta', () => {
  const items = sourceItems({ catalog: longText(200), hours: 'De 9 a 7', faq: '¿Hay wifi?\nSí' });
  assert.ok(items.filter((i) => i.category === 'precios').length > 1);
  assert.ok(items.filter((i) => i.category === 'precios').every((i) => !i.always_include));
  assert.deepEqual(items.filter((i) => i.always_include).map((i) => i.title), ['Horarios']);
  assert.equal(sourceItems({ catalog: 'Café $40' })[0].always_include, true);
  assert.equal(sourceItems({ catalog: 'Café $40' }, 12_000)[0].always_include, false, 'ya no cabe junto a lo demás');
});

test('Word: un estilo oculto («Nota interna») tampoco se lee', () => {
  const styles = '<w:style w:styleId="Interna"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:styleId="Normal"/>';
  const text = docxText(docxStyled(`<w:p><w:pPr><w:pStyle w:val="Interna"/></w:pPr><w:r><w:t>Costo real $90</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Limpieza $650</w:t></w:r><w:r><w:rPr><w:rStyle w:val="Interna"/></w:rPr><w:t> margen 80%</w:t></w:r></w:p>`, styles));
  assert.equal(text, 'Limpieza $650');
});

test('Excel: una columna de ancho cero también está oculta', () => {
  const sheet = '<worksheet><cols><col min="2" max="16384" width="0"/></cols><sheetData><row><c r="A1" t="str"><v>Silla</v></c><c r="B1"><v>400</v></c></row></sheetData></worksheet>';
  assert.deepEqual(xlsxSheets(rawXlsx({ sheet }))[0].rows, [['Silla']]);
});

test('un archivo hecho para agotar la memoria o el tiempo se corta o se rechaza pronto', () => {
  const quick = (name: string, read: () => unknown) => {
    const start = Date.now();
    try { read(); } catch (e: any) { assert.equal(e.status ?? e.statusCode, 400, `${name}: ${e.message}`); }
    assert.ok(Date.now() - start < 6000, `${name}: ${Date.now() - start} ms`);
  };
  const cells = (n: number, cell: string) => Array.from({ length: Math.ceil(n / 50) }, () => `<row>${cell.repeat(50)}</row>`).join('');
  quick('texto compartido enorme', () => {
    const sheets = xlsxSheets(rawXlsx({ strings: `<sst><si><t>${'a  '.repeat(11_000)}</t></si></sst>`, sheet: `<worksheet><sheetData>${cells(60_000, '<c t="s"><v>0</v></c>')}</sheetData></worksheet>` }));
    assert.equal(sheets[0].cut, true);
    assert.ok(sheets[0].rows.flat().join('').length < 2_500_000);
  });
  quick('columnas ocultas', () => xlsxSheets(rawXlsx({ sheet: `<worksheet><cols>${'<col min="70" max="16384" hidden="1"/>'.repeat(80_000)}</cols><sheetData>${cells(80_000, '<c><v>1</v></c>')}</sheetData></worksheet>` })));
  quick('la misma hoja muchas veces', () => assert.equal(xlsxSheets(rawXlsx({ sheets: '<sheet name="A" r:id="r1"/>'.repeat(5000), sheet: `<worksheet><sheetData>${cells(50_000, '<c><v>1</v></c>')}</sheetData></worksheet>` })).length, 1));
  quick('formato de número', () => xlsxSheets(rawXlsx({ styles: `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="${'['.repeat(60_000)}"/></numFmts><cellXfs><xf numFmtId="164"/></cellXfs></styleSheet>`, sheet: `<worksheet><sheetData>${cells(5000, '<c s="0"><v>1</v></c>')}</sheetData></worksheet>` })));
  quick('celda de Word con miles de párrafos', () => docxText(docx(`<w:tbl><w:tr><w:tc>${p('a').repeat(80_000)}</w:tc></w:tr></w:tbl>`)));
  assert.equal(formatExcelNumber(1.5, `0.${'0'.repeat(120)}`).slice(0, 3), '1.5');
});

test('dos sucursales con el mismo horario conservan cada una el suyo', async () => {
  const hours = 'Sucursal Centro:\nLunes a viernes 9 a 6\nSucursal Norte:\nLunes a viernes 9 a 6';
  const ai = { complete: async () => ({ content: JSON.stringify({ description: '', catalog: '', hours, location: '', faq: '', other: '' }), model: 'm', usage: { input_tokens: 1, cached_tokens: 0, output_tokens: 1 } }) } as any;
  const long = Array.from({ length: 2000 }, (_, i) => `Renglón ${i} de información`).join('\n');
  assert.equal((await importKnowledge(ai, { kind: 'text', text: long, label: 'x' })).sections.hours, hours);
});

test('una celda con « · » no rompe las columnas, y los precios en MXN se copian sin IA', async () => {
  const r = await importKnowledge(noAi, file('lista.xlsx', xlsx([{ name: 'P', rows: [['Producto', 'Precio', 'Costo'], ['Café Chico · Grande', { v: 40, s: 4 }, { v: 10, s: 4 }], ['Té', { v: 30, s: 4 }, { v: 9, s: 4 }]] }])));
  assert.equal(r.sections.catalog, 'Producto: Café Chico - Grande · Precio: 40 MXN · Costo: 10 MXN\nProducto: Té · Precio: 30 MXN · Costo: 9 MXN');
});
