/**
 * Texto de Word (.docx), Excel (.xlsx) y PowerPoint (.pptx) para enseñárselo a un agente. Solo se lee lo que se ve:
 * las hojas, columnas y renglones ocultos de un Excel (costos, márgenes) y el texto oculto de Word no pasan al agente.
 */
import PizZip from 'pizzip';
import { HttpError } from './access.js';
import { checkZip } from './zip-limits.js';

/** `cut`: traía más de lo que se lee. */
export interface OfficeSheet { name: string; rows: string[][]; cut?: boolean }

const LIMITS = { maxEntries: 2000, maxEntryBytes: 25 * 1024 * 1024, maxTotalBytes: 60 * 1024 * 1024 };
/** Entre todas las hojas. */
const MAX_ROWS = 10_000;
const MAX_COLUMNS = 60;
const MAX_SHEETS = 50;
/** Lo más que se saca de un archivo: muy por arriba de lo que se le puede enseñar a un agente. */
const MAX_CHARS = 500_000;
/** Los topes de Excel: una celda y un formato de número más largos no vienen de Excel. */
const MAX_CELL_CHARS = 32_767;
const MAX_FORMAT_CHARS = 255;
const MAX_DECIMALS = 30;
const MAX_TAG_CHARS = 65_536;
/** Se lee en el mismo proceso que atiende a todos: un archivo hecho para tardar no lo puede detener. */
const MAX_READ_MS = 3000;
const CLOCK_EVERY = 2048;
const EXCEL_EPOCH_DAYS = 25_569;
const DATE_1904_OFFSET = 1462;
const DAY_MS = 86_400_000;
const UNREADABLE = 'No se pudo abrir el archivo: puede estar dañado o tener contraseña. Guárdalo de nuevo sin contraseña y súbelo otra vez.';

export const TOO_MUCH = 'Ese archivo trae demasiada información para leerlo de una vez. Divídelo en archivos más pequeños y súbelos juntos.';

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s: string): string => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] !== '#') return XML_ENTITIES[e] ?? m;
  const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
});

interface Token { text?: string; name: string; close: boolean; self: boolean; attrs: string }

/** Etiquetas y textos de un XML en una sola pasada (sin expresiones que retrocedan con archivos malformados). */
function* tokens(xml: string, deadline: number): Generator<Token> {
  let i = 0;
  for (let n = 0; i < xml.length; n++) {
    if (n % CLOCK_EVERY === 0 && Date.now() > deadline) throw new HttpError(400, TOO_MUCH);
    const open = xml.indexOf('<', i);
    if (open < 0) return;
    if (open > i) yield { text: decodeEntities(xml.slice(i, open)), name: '', close: false, self: false, attrs: '' };
    const end = xml.indexOf('>', open);
    if (end < 0) return;
    const raw = xml.slice(open + 1, end);
    i = end + 1;
    if (raw[0] === '?' || raw[0] === '!' || raw.length > MAX_TAG_CHARS) continue;
    const close = raw[0] === '/';
    const self = raw.endsWith('/');
    const body = raw.slice(close ? 1 : 0, self ? -1 : undefined);
    const space = body.search(/\s/);
    yield { name: space < 0 ? body : body.slice(0, space), close, self, attrs: space < 0 ? '' : body.slice(space) };
  }
}

const attr = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? decodeEntities(m[1]) : undefined;
};
const on = (attrs: string, name: string) => ['1', 'true'].includes(attr(attrs, name) ?? '');

interface OfficeFile { read: (path: string) => string | null; deadline: number }

/** Abre el archivo con topes de tamaño ya descomprimido y de tiempo de lectura. */
function open(buffer: Buffer): OfficeFile {
  if (checkZip(buffer, LIMITS)) throw new HttpError(400, UNREADABLE);
  let zip: PizZip;
  try { zip = new PizZip(buffer); } catch { throw new HttpError(400, UNREADABLE); }
  return { read: (path) => zip.file(path)?.asText() ?? null, deadline: Date.now() + MAX_READ_MS };
}

/* ------------------------------ Word ------------------------------ */

const isOn = (attrs: string) => !['0', 'false'].includes(attr(attrs, 'w:val') ?? '');

/** Los estilos que ocultan el texto («Nota interna»). */
function hiddenStyles(xml: string | null, deadline: number): Set<string> {
  const hidden = new Set<string>();
  let style = '';
  for (const t of tokens(xml ?? '', deadline)) {
    if (t.name === 'w:style') style = t.close ? '' : attr(t.attrs, 'w:styleId') ?? '';
    else if (t.name === 'w:vanish' && style && isOn(t.attrs)) hidden.add(style);
  }
  return hidden;
}

export function docxText(buffer: Buffer): string {
  const { read, deadline } = open(buffer);
  const xml = read('word/document.xml');
  if (xml === null) throw new HttpError(400, UNREADABLE);
  const hidden = hiddenStyles(read('word/styles.xml'), deadline);
  const lines: string[] = [];
  let line = '';
  let size = 0;
  let cells: string[][] | null = null;
  let tableDepth = 0;
  let inText = false;
  let hiddenRun = false;
  let hiddenParagraph = false;
  let fallback = 0;
  const endLine = () => {
    const clean = line.replace(/[ \t]+/g, ' ').trim();
    line = '';
    if (!clean) return;
    if (cells) cells.at(-1)?.push(clean);
    else lines.push(clean);
  };
  for (const t of tokens(xml, deadline)) {
    if (size > MAX_CHARS) break;
    // Un cuadro de texto viene dos veces: la versión nueva y la de respaldo.
    if (t.name === 'mc:Fallback' && !t.self) fallback += t.close ? -1 : 1;
    if (fallback > 0) continue;
    if (t.text !== undefined) { if (inText && !hiddenRun && !hiddenParagraph) { line += t.text; size += t.text.length; } continue; }
    switch (t.name) {
      case 'w:t': inText = !t.close && !t.self; break;
      case 'w:r': hiddenRun = false; break;
      case 'w:vanish': if (isOn(t.attrs)) hiddenRun = true; break;
      case 'w:rStyle': if (hidden.has(attr(t.attrs, 'w:val') ?? '')) hiddenRun = true; break;
      case 'w:pStyle': if (hidden.has(attr(t.attrs, 'w:val') ?? '')) hiddenParagraph = true; break;
      case 'w:tab': case 'w:br': case 'w:cr': if (!t.close) line += ' '; break;
      case 'w:p': if (t.close) endLine(); hiddenParagraph = false; break;
      case 'w:tbl': tableDepth += t.close ? -1 : t.self ? 0 : 1; break;
      case 'w:tr':
        if (tableDepth !== 1) break;
        if (!t.close) cells = [];
        else { if (cells?.some((c) => c.length)) lines.push(cells.map((c) => c.join(' ')).join(' | ')); cells = null; }
        break;
      case 'w:tc': if (tableDepth === 1 && !t.close && cells) cells.push([]); break;
    }
  }
  endLine();
  return lines.join('\n');
}

/* ------------------------------ PowerPoint ------------------------------ */

export function pptxText(buffer: Buffer): string {
  const { read, deadline } = open(buffer);
  const slides: string[] = [];
  let size = 0;
  for (let n = 1; n <= 300 && size <= MAX_CHARS; n++) {
    const xml = read(`ppt/slides/slide${n}.xml`);
    if (xml === null) { if (n > 1 && read(`ppt/slides/slide${n + 1}.xml`) === null) break; continue; }
    const lines: string[] = [];
    let line = '';
    let inText = false;
    let hidden = false;
    for (const t of tokens(xml, deadline)) {
      if (size > MAX_CHARS) break;
      if (t.text !== undefined) { if (inText) { line += t.text; size += t.text.length; } continue; }
      if (t.name === 'p:sld' && !t.close && attr(t.attrs, 'show') === '0') { hidden = true; break; }
      if (t.name === 'a:t') inText = !t.close && !t.self;
      else if (t.name === 'a:br') line += ' ';
      else if (t.name === 'a:p' && t.close) { if (line.trim()) lines.push(line.trim()); line = ''; }
    }
    if (!hidden && lines.length) slides.push(lines.join('\n'));
  }
  return slides.join('\n\n');
}

/* ------------------------------ Excel ------------------------------ */

const BUILTIN_FORMATS: Record<number, string> = {
  1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '$#,##0', 6: '$#,##0', 7: '$#,##0.00', 8: '$#,##0.00', 9: '0%', 10: '0.00%',
  14: 'dd/mm/yyyy', 15: 'dd/mm/yyyy', 16: 'dd/mm/yyyy', 17: 'dd/mm/yyyy', 18: 'hh:mm', 19: 'hh:mm', 20: 'hh:mm', 21: 'hh:mm', 22: 'dd/mm/yyyy hh:mm',
  37: '#,##0', 38: '#,##0', 39: '#,##0.00', 40: '#,##0.00', 41: '#,##0', 42: '$#,##0', 43: '#,##0.00', 44: '$#,##0.00', 45: 'hh:mm', 46: 'hh:mm', 47: 'hh:mm',
};

/** Una cifra como se ve en Excel: con su moneda, sus decimales, su porcentaje o como fecha. */
export function formatExcelNumber(value: number, format: string, date1904 = false): string {
  const section = format.length > MAX_FORMAT_CHARS ? 'General' : format.split(';')[0];
  const bare = section.replace(/"[^"]*"|\[[^\]]*\]|\\.|_.|\*./g, '');
  if (/[ymdhs]/i.test(bare) && !/general/i.test(bare)) {
    const at = new Date(Math.round((value - EXCEL_EPOCH_DAYS + (date1904 ? DATE_1904_OFFSET : 0)) * DAY_MS));
    if (Number.isNaN(at.getTime())) return String(value);
    const iso = at.toISOString();
    const day = `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
    const time = iso.slice(11, 16);
    if (value < 1) return time;
    return Number.isInteger(value) ? day : `${day} ${time}`;
  }
  const exact = Number(value.toPrecision(15));
  if (!/[0#]/.test(bare)) return String(exact);
  const percent = bare.includes('%');
  const decimals = (/\.([0#?]+)/.exec(bare)?.[1] ?? '').slice(0, MAX_DECIMALS);
  const fixed = (decimals.match(/0/g) ?? []).length;
  const number = (percent ? Number((exact * 100).toPrecision(15)) : exact).toLocaleString('en-US', {
    minimumFractionDigits: fixed, maximumFractionDigits: decimals.length, useGrouping: bare.includes(','),
  });
  if (percent) return `${number}%`;
  const symbol = /[$€£]/.exec(section.replace(/\[\$-[^\]]*\]/g, ''))?.[0] ?? '';
  const currency = /(?:"|\[\$)\s*(MXN|USD|EUR|CAD|M\.N\.)/i.exec(section)?.[1];
  return `${symbol && number.startsWith('-') ? `-${symbol}${number.slice(1)}` : symbol + number}${currency ? ` ${currency}` : ''}`;
}

/** Los formatos de cada estilo de celda, en orden. */
function cellFormats(xml: string | null, deadline: number): string[] {
  const custom = new Map<number, string>();
  const formats: string[] = [];
  let inCells = false;
  for (const t of tokens(xml ?? '', deadline)) {
    if (t.name === 'numFmt') custom.set(Number(attr(t.attrs, 'numFmtId')), attr(t.attrs, 'formatCode') ?? '');
    else if (t.name === 'cellXfs') inCells = !t.close;
    else if (t.name === 'xf' && !t.close && inCells) {
      const id = Number(attr(t.attrs, 'numFmtId') ?? 0);
      formats.push(custom.get(id) ?? BUILTIN_FORMATS[id] ?? 'General');
    }
  }
  return formats;
}

const cellText = (s: string): string => s.slice(0, MAX_CELL_CHARS).replace(/\s+/g, ' ').trim();
const isZero = (s: string | undefined): boolean => s !== undefined && Number(s) === 0;

function sharedStrings(xml: string | null, deadline: number): string[] {
  const out: string[] = [];
  let current = '';
  let inText = false;
  let phonetic = false;
  for (const t of tokens(xml ?? '', deadline)) {
    if (t.text !== undefined) { if (inText && !phonetic) current += t.text; continue; }
    if (t.name === 't') inText = !t.close && !t.self;
    else if (t.name === 'rPh') phonetic = !t.close && !t.self;
    else if (t.name === 'si') { if (t.close || t.self) { out.push(cellText(current)); current = ''; } }
  }
  return out;
}

const columnOf = (ref: string): number => {
  let n = 0;
  for (const c of ref) { const code = c.charCodeAt(0); if (code < 65 || code > 90) break; n = n * 26 + code - 64; }
  return n - 1;
};

interface Workbook { strings: string[]; formats: string[]; date1904: boolean; deadline: number }
/** Lo que queda por leer entre todas las hojas. */
interface Room { rows: number; chars: number }

function sheetRows(xml: string, { strings, formats, date1904, deadline }: Workbook, room: Room): { rows: string[][]; cut: boolean } {
  const rows: string[][] = [];
  let cut = false;
  const hiddenColumns = new Set<number>();
  let row: string[] | null = null;
  let column = -1;
  let type = '';
  let style = 0;
  let value = '';
  let capture = false;
  const put = () => {
    if (row && column >= MAX_COLUMNS && value) cut = true;
    if (!row || column < 0 || column >= MAX_COLUMNS || hiddenColumns.has(column)) return;
    let cell = value;
    if (type === 's') cell = strings[Number(value)] ?? '';
    else if (type === 'b') cell = value === '1' ? 'Sí' : 'No';
    else if (type === 'e') cell = '';
    else if (!['str', 'inlineStr', 'd'].includes(type) && value !== '' && Number.isFinite(Number(value))) cell = formatExcelNumber(Number(value), formats[style] ?? 'General', date1904);
    while (row.length < column) row.push('');
    // Los textos compartidos ya vienen limpios: son los mismos para miles de celdas.
    row[column] = type === 's' ? cell : cellText(cell);
    room.chars -= cell.length;
  };
  for (const t of tokens(xml, deadline)) {
    if (t.text !== undefined) { if (capture) value += t.text; continue; }
    if (t.name === 'col' && !t.close) {
      if (!on(t.attrs, 'hidden') && !isZero(attr(t.attrs, 'width'))) continue;
      const last = Math.min(Number(attr(t.attrs, 'max')), MAX_COLUMNS);
      for (let c = Math.max(Number(attr(t.attrs, 'min')), 1); c <= last; c++) hiddenColumns.add(c - 1);
    }
    else if (t.name === 'row') {
      if (!t.close && (room.rows <= 0 || room.chars <= 0)) { cut = true; break; }
      if (t.close) { if (row?.some(Boolean)) { rows.push(row); room.rows--; } row = null; }
      else if (!t.self) { row = on(t.attrs, 'hidden') || isZero(attr(t.attrs, 'ht')) ? null : []; column = -1; }
    } else if (t.name === 'c') {
      if (!t.close) {
        const ref = attr(t.attrs, 'r');
        column = ref ? columnOf(ref) : column + 1;
        type = attr(t.attrs, 't') ?? '';
        style = Number(attr(t.attrs, 's') ?? 0);
        value = '';
      } else put();
    } else if (t.name === 'v' || t.name === 't') capture = !t.close && !t.self;
  }
  return { rows, cut };
}

/** Las hojas visibles, renglón por renglón y como se ven en Excel. */
export function xlsxSheets(buffer: Buffer): OfficeSheet[] {
  const { read, deadline } = open(buffer);
  const workbook = read('xl/workbook.xml');
  if (workbook === null) throw new HttpError(400, UNREADABLE);
  const targets = new Map<string, string>();
  for (const t of tokens(read('xl/_rels/workbook.xml.rels') ?? '', deadline)) {
    if (t.name !== 'Relationship') continue;
    const target = attr(t.attrs, 'Target') ?? '';
    targets.set(attr(t.attrs, 'Id') ?? '', target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  }
  const strings = sharedStrings(read('xl/sharedStrings.xml'), deadline);
  const formats = cellFormats(read('xl/styles.xml'), deadline);
  const sheets: OfficeSheet[] = [];
  const room: Room = { rows: MAX_ROWS, chars: MAX_CHARS };
  const seen = new Set<string>();
  let date1904 = false;
  for (const t of tokens(workbook, deadline)) {
    if (t.name === 'workbookPr') date1904 = on(t.attrs, 'date1904');
    if (t.name !== 'sheet' || t.close || ['hidden', 'veryHidden'].includes(attr(t.attrs, 'state') ?? '')) continue;
    const path = targets.get(attr(t.attrs, 'r:id') ?? '') ?? '';
    if (seen.has(path)) continue;
    const last = sheets.at(-1);
    if (seen.size >= MAX_SHEETS || room.rows <= 0 || room.chars <= 0) { if (last) last.cut = true; break; }
    seen.add(path);
    const xml = read(path);
    if (!xml) continue;
    const { rows, cut } = sheetRows(xml, { strings, formats, date1904, deadline }, room);
    if (rows.length) sheets.push({ name: attr(t.attrs, 'name') ?? '', rows, cut });
  }
  return sheets;
}
