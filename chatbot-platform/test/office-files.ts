/** Archivos de Office de prueba, armados a mano (sin dependencias). */
import PizZip from 'pizzip';

const zip = (files: Record<string, string>): Buffer => {
  const z = new PizZip();
  for (const [name, body] of Object.entries({ '[Content_Types].xml': '<Types/>', ...files })) z.file(name, body);
  return z.generate({ type: 'nodebuffer', compression: 'DEFLATE' }) as Buffer;
};
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export const docx = (body: string): Buffer => zip({ 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>` });
export const p = (text: string, rPr = ''): string => `<w:p><w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;

type Cell = string | number | { v: number; s: number };
export interface TestSheet { name: string; rows: (Cell[] | { hidden: true; cells: Cell[] })[]; state?: string; hiddenColumn?: number }

/** Estilos: 1 = moneda «$#,##0.00», 2 = porcentaje, 3 = fecha, 4 = «#,##0 "MXN"». */
export function xlsx(sheets: TestSheet[]): Buffer {
  const strings: string[] = [];
  const cell = (c: Cell, col: number, row: number) => {
    const ref = `${String.fromCharCode(65 + col)}${row}`;
    if (c === '') return '';
    if (typeof c === 'string') { strings.push(c); return `<c r="${ref}" t="s"><v>${strings.length - 1}</v></c>`; }
    return typeof c === 'number' ? `<c r="${ref}"><v>${c}</v></c>` : `<c r="${ref}" s="${c.s}"><v>${c.v}</v></c>`;
  };
  const files: Record<string, string> = {};
  sheets.forEach((s, i) => {
    const rows = s.rows.map((r, n) => {
      const cells = Array.isArray(r) ? r : r.cells;
      return `<row r="${n + 1}"${Array.isArray(r) ? '' : ' hidden="1"'}>${cells.map((c, col) => cell(c, col, n + 1)).join('')}</row>`;
    }).join('');
    const cols = s.hiddenColumn === undefined ? '' : `<cols><col min="${s.hiddenColumn + 1}" max="${s.hiddenColumn + 1}" hidden="1"/></cols>`;
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet>${cols}<sheetData>${rows}</sheetData></worksheet>`;
  });
  return zip({
    ...files,
    'xl/workbook.xml': `<workbook><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    'xl/sharedStrings.xml': `<sst>${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`,
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="#,##0 &quot;MXN&quot;"/></numFmts><cellStyleXfs><xf numFmtId="0"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="9"/><xf numFmtId="14"/><xf numFmtId="165"/></cellXfs></styleSheet>',
  });
}
export const pptx = (slides: { text: string; hidden?: boolean }[]): Buffer =>
  zip(Object.fromEntries(slides.map((s, i) => [`ppt/slides/slide${i + 1}.xml`, `<p:sld${s.hidden ? ' show="0"' : ''}><a:p><a:r><a:t>${esc(s.text)}</a:t></a:r></a:p></p:sld>`])));

/** Un .xlsx con el XML que se le dé (para archivos hechos con mala intención). */
export const rawXlsx = (o: { sheet: string; strings?: string; styles?: string; sheets?: string }): Buffer => zip({
  'xl/workbook.xml': `<workbook><sheets>${o.sheets ?? '<sheet name="A" sheetId="1" r:id="r1"/>'}</sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': o.sheet, 'xl/sharedStrings.xml': o.strings ?? '<sst/>', 'xl/styles.xml': o.styles ?? '<styleSheet/>',
});
export const docxStyled = (body: string, styles: string): Buffer => zip({ 'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`, 'word/styles.xml': `<w:styles>${styles}</w:styles>` });
