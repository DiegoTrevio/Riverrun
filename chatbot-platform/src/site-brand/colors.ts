/**
 * Los colores de una marca a partir del CSS de su página. No basta con contar el color más repetido: las plantillas
 * (WordPress, Bootstrap…) traen su propia paleta y los botones de WhatsApp o Facebook sus colores. Pesan más los que el
 * sitio declara como suyos (`theme-color`, variables «primary», «brand»…) y los de botones, encabezado y enlaces.
 */
import { stripCssComments } from '../knowledge-import.js';
import { inkFor } from '../public-colors.js';

export interface BrandColors { primary: string; on_primary: string; accent: string; on_accent: string }

/** Colores de fábrica de Bootstrap y WordPress, y los de los botones de redes: no son de la marca. */
const NOT_BRAND = new Set([
  '#007BFF', '#0D6EFD', '#0B5ED7', '#0A58CA', '#0056B3', '#6610F2', '#6F42C1', '#D63384', '#DC3545', '#FD7E14', '#FFC107', '#28A745', '#198754', '#20C997', '#17A2B8', '#0DCAF0',
  '#CF2E2E', '#FF6900', '#FCB900', '#7BDCB5', '#00D084', '#8ED1FC', '#0693E3', '#ABB8C3', '#F78DA7', '#9B51E0', '#32373C', '#2271B1', '#0073AA',
  '#25D366', '#128C7E', '#075E54', '#1877F2', '#3B5998', '#E1306C', '#1DA1F2', '#0A66C2', '#FF0000', '#0000FF', '#0000EE',
]);
const COLOR = /#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![0-9a-z_-])|\brgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})|\bhsla?\(\s*(\d{1,3}(?:\.\d+)?)(?:deg)?[\s,]+(\d{1,3}(?:\.\d+)?)%[\s,]+(\d{1,3}(?:\.\d+)?)%/gi;
const OWN_VARIABLE = /(?:^|[-_])(?:primary|brand|main|marca|principal|primario|corporate)(?:$|[-_])/i;
const ACCENT_VARIABLE = /(?:^|[-_])(?:accent|secondary|acento|secundario|highlight|cta)(?:$|[-_])/i;
/** Variables con la paleta de fábrica de una herramienta. */
const TOOL_VARIABLE = /^--(?:wp--preset|bs-|swiper|fa-|tw-|toastify|chakra|mdc-|ast-global-color-[3-9])/i;
const KEY_SELECTOR = /\b(?:btn|button|cta|header|navbar|nav|menu|brand|hero|topbar)\b|\.wp-block-button|^a(?:[:,\s]|$)|elementor-button|::?selection/i;
const PAINT = /^(?:background|background-color|background-image|color|fill|border(?:-[a-z]+)?-color|border|border-(?:top|bottom)|--[\w-]+)$/i;
const MAX_CSS = 2_500_000;

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
const rgbHex = (r: number, g: number, b: number) => `#${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase();

function hslHex(h: number, s: number, l: number): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => { const k = (n + h / 30) % 12; return 255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
  return rgbHex(f(0), f(8), f(4));
}

/** Los colores de un valor de CSS, como #RRGGBB. */
export function colorsIn(value: string): string[] {
  const out: string[] = [];
  for (const m of value.matchAll(COLOR)) {
    if (m[1]) {
      const h = m[1].length < 6 ? [...m[1].slice(0, 3)].map((c) => c + c).join('') : m[1].slice(0, 6);
      // Un color transparente no se ve.
      if ((m[1].length === 8 && m[1].slice(6) === '00') || (m[1].length === 4 && m[1][3] === '0')) continue;
      out.push(`#${h.toUpperCase()}`);
    } else if (m[2] !== undefined) out.push(rgbHex(Number(m[2]), Number(m[3]), Number(m[4])));
    else out.push(hslHex(Number(m[5]), Number(m[6]), Number(m[7])));
  }
  return out;
}

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
/** Con tono propio: ni gris, ni casi blanco, ni casi negro. */
export function chromatic(hex: string): boolean {
  const c = channels(hex);
  const max = Math.max(...c), min = Math.min(...c);
  return max >= 50 && (max - min) / max >= 0.25 && max - min >= 30;
}
const distance = (a: string, b: string) => Math.hypot(...channels(a).map((v, i) => v - channels(b)[i]));

interface Rule { selector: string; body: string }
/** Reglas `selector { declaraciones }` (también las de dentro de @media), en una pasada. */
function* rules(css: string): Generator<Rule> {
  let head = 0;
  // Se recuerda dónde está el siguiente cierre: así un CSS roto a propósito no obliga a recorrerlo una y otra vez.
  let close = -1;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '{') {
      if (close <= i) close = css.indexOf('}', i + 1);
      if (close < 0) return;
      // Un bloque con bloques adentro (@media): se entra en él.
      if (css.slice(i + 1, close).includes('{')) { head = i + 1; continue; }
      yield { selector: css.slice(Math.max(head, i - 1000), i).trim(), body: css.slice(i + 1, close) };
      i = close;
      head = close + 1;
    } else if (c === '}' || c === ';') head = i + 1;
  }
}

/** Primario y acento de la marca; vacíos si la página no deja ver ninguno con seguridad. */
export function brandColors(input: { css: string[]; inline: string[]; themeColor: string }): BrandColors {
  const score = new Map<string, number>();
  const accents = new Map<string, number>();
  const neutrals = new Map<string, number>();
  const add = (map: Map<string, number>, hex: string, n: number) => map.set(hex, (map.get(hex) ?? 0) + n);
  const declare = (selector: string, body: string) => {
    const key = KEY_SELECTOR.test(selector);
    for (const decl of body.split(';')) {
      const colon = decl.indexOf(':');
      if (colon < 0) continue;
      const prop = decl.slice(0, colon).trim();
      if (!PAINT.test(prop) || TOOL_VARIABLE.test(prop)) continue;
      const value = decl.slice(colon + 1, colon + 600);
      const variable = prop.startsWith('--');
      const own = variable && OWN_VARIABLE.test(prop), second = variable && !own && ACCENT_VARIABLE.test(prop);
      for (const hex of colorsIn(value)) {
        if (NOT_BRAND.has(hex)) continue;
        if (!chromatic(hex)) {
          // Una marca en negro o gris oscuro solo se reconoce por sus botones o sus variables.
          if ((own || (key && /^background/i.test(prop))) && Math.max(...channels(hex)) < 90) add(neutrals, hex, own ? 10 : 1);
          continue;
        }
        add(score, hex, own ? 40 : variable ? 2 : key ? (/^background/i.test(prop) ? 8 : 4) : 1);
        if (second) add(accents, hex, 40);
      }
    }
  };
  let room = MAX_CSS;
  for (const css of input.css) {
    if (room <= 0) break;
    const text = stripCssComments(css.slice(0, room));
    room -= text.length;
    for (const r of rules(text)) declare(r.selector, r.body);
  }
  for (const style of input.inline.slice(0, 2000)) declare('', style);

  const theme = colorsIn(input.themeColor)[0] ?? '';
  if (theme && chromatic(theme)) add(score, theme, 50);
  const ranked = [...score].sort((a, b) => b[1] - a[1]);
  const darkest = [...neutrals].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  const primary = ranked[0]?.[0] ?? darkest;
  if (!primary) return { primary: '', on_primary: '', accent: '', on_accent: '' };
  const far = (hex: string) => distance(hex, primary) > 70;
  const declared = [...accents].sort((a, b) => b[1] - a[1]).find(([hex]) => far(hex))?.[0];
  // Un segundo color que casi no aparece es un detalle de la plantilla, no un color de la marca.
  const accent = declared ?? ranked.slice(1).find(([hex, n]) => far(hex) && n >= Math.max(4, ranked[0][1] * 0.12))?.[0] ?? '';
  return { primary, on_primary: inkFor(primary), accent, on_accent: accent ? inkFor(accent) : '' };
}
