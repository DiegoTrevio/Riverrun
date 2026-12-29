import { api, area, field, fill, h, select, text, toast } from './core.js';
import { icon } from './icons.js';

/* ------------------------------ Identidad del negocio: la forma de revisarla (asistente y Ajustes) ------------------------------ */

/** El logo se guarda como PNG: es lo único que Word, el PDF y el chat muestran igual. */
const LOGO_SIDE = 512;
const MIN_SIDE = 128;
const LOGO_PAD = 0.08;
/** Con un logo casi blanco sobre transparente, en fondo blanco no se vería nada. */
const NEARLY_WHITE = 232;
const DARK = '#101828';
const HEX = /^#[0-9a-f]{6}$/i;

const loadImage = (src) => new Promise((ok, fail) => { const img = new Image(); img.onload = () => ok(img); img.onerror = () => fail(new Error('No pudimos abrir esa imagen. Prueba con otra en PNG o JPG.')); img.src = src; });
const readAsDataUrl = (file) => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => fail(new Error('No pudimos leer ese archivo.')); r.readAsDataURL(file); });

/** Luminancia relativa (WCAG) de un #rrggbb. */
const luminance = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
/** Letra blanca u oscura: la que más contrasta con ese color. */
const inkOn = (hex) => ((1.05 / (luminance(hex) + 0.05)) >= ((luminance(hex) + 0.05) / (luminance(DARK) + 0.05)) ? '#ffffff' : DARK);

/** ¿Lo que se ve del logo es casi todo blanco y lo demás transparente? */
function whiteOnTransparent(ctx, w, height) {
  const { data } = ctx.getImageData(0, 0, w, height);
  let seen = 0; let clear = 0; let light = 0;
  for (let i = 0; i < data.length; i += 16) {
    if (data[i + 3] < 40) { clear++; continue; }
    seen++;
    if (Math.min(data[i], data[i + 1], data[i + 2]) >= NEARLY_WHITE) light++;
  }
  return seen > 0 && clear > seen * 0.05 && light / seen > 0.95;
}

/** Convierte cualquier logo (SVG, WebP, JPG…) en un PNG de hasta 512 px; uno blanco se pone sobre el color de la marca. */
export async function toPng(src, brandColor = '') {
  const img = await loadImage(src);
  // Un SVG sin medidas no dice su tamaño en todos los navegadores.
  const w0 = img.naturalWidth || LOGO_SIDE; const h0 = img.naturalHeight || LOGO_SIDE;
  // Un SVG o un ícono chico se dibuja más grande; una foto chica no se estira de más.
  const vector = src.startsWith('data:image/svg');
  const scale = vector || Math.max(w0, h0) > LOGO_SIDE ? LOGO_SIDE / Math.max(w0, h0) : Math.max(1, MIN_SIDE / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale)); const height = Math.max(1, Math.round(h0 * scale));
  const draw = (canvas, dx, dy) => { const ctx = canvas.getContext('2d'); ctx.drawImage(img, dx, dy, w, height); return ctx; };
  const canvas = Object.assign(document.createElement('canvas'), { width: w, height });
  const ctx = draw(canvas, 0, 0);
  if (!whiteOnTransparent(ctx, w, height)) return canvas.toDataURL('image/png');
  const pad = Math.round(Math.max(w, height) * LOGO_PAD);
  const boxed = Object.assign(document.createElement('canvas'), { width: w + pad * 2, height: height + pad * 2 });
  const back = boxed.getContext('2d');
  back.fillStyle = HEX.test(brandColor) && inkOn(brandColor) === '#ffffff' ? brandColor : DARK;
  back.fillRect(0, 0, boxed.width, boxed.height);
  draw(boxed, pad, pad);
  return boxed.toDataURL('image/png');
}

const EMPTY = { name: '', description: '', website: '', guidelines: '', colors: {}, web_fonts: [], voice: {}, contact: {} };

/**
 * Lo que se revisa en pantalla. `logo` es una imagen nueva (PNG en texto) o ''; `logo_saved` la dirección de la ya
 * guardada; `logo_removed`, que la persona la quitó.
 */
export function identityModel(profile = {}, { logo = '', logo_saved = '' } = {}) {
  const p = JSON.parse(JSON.stringify({ ...EMPTY, ...profile }));
  return { ...p, colors: { primary: '', accent: '', ...p.colors }, voice: { formality: '', ...p.voice, tone: (p.voice.tone || []).join(', '), words_use: (p.voice.words_use || []).join(', '), words_avoid: (p.voice.words_avoid || []).join(', ') },
    contact: { whatsapp: '', phone: '', email: '', address: '', ...p.contact }, logo, logo_saved, logo_removed: false };
}

/** De lo leído de la página: con el logo ya convertido (si no se puede abrir, se sigue sin él). */
export async function identityFromSite(identity) {
  const logo = identity.logo ? await toPng(identity.logo, identity.profile.colors?.primary).catch(() => '') : '';
  return identityModel(identity.profile, { logo });
}

const listOf = (s, max) => String(s || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean).slice(0, max);
/** Los topes del perfil en el servidor. */
const MAX_TONES = 12;
const MAX_WORDS = 30;
const filled = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => (Array.isArray(v) ? v.length : v && (typeof v !== 'object' || Object.keys(v).length))));

/** El cuerpo que se guarda. Con `onlyFilled`, lo vacío no se manda (no borra lo que ya estaba guardado). */
export function identityPatch(m, { onlyFilled = false } = {}) {
  const keep = onlyFilled ? filled : (o) => o;
  const { primary, accent } = m.colors;
  const patch = {
    name: m.name, description: m.description, website: m.website, guidelines: m.guidelines, web_fonts: m.web_fonts,
    colors: keep({ primary, accent }),
    voice: keep({ formality: m.voice.formality, tone: listOf(m.voice.tone, MAX_TONES), words_use: listOf(m.voice.words_use, MAX_WORDS), words_avoid: listOf(m.voice.words_avoid, MAX_WORDS) }),
    contact: keep({ ...m.contact }),
  };
  return keep(patch);
}

/** Guarda la identidad y, si cambió, el logo. `query` es «?account_id=…» o vacío. */
export async function saveIdentity(m, query, opts) {
  const saved = await api('PUT', `/api/brand-identity${query}`, { profile: identityPatch(m, opts) });
  if (m.logo) await uploadLogo(m, query);
  else if (m.logo_removed) await api('DELETE', `/api/brand-identity/logo${query}`);
  return saved;
}

async function uploadLogo(m, query) {
  const form = new FormData();
  form.append('file', dataBlob(m.logo), 'logo.png');
  await api('POST', `/api/brand-identity/logo${query}`, form, true);
}
function dataBlob(dataUrl) {
  const bytes = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  return new Blob([Uint8Array.from(bytes, (c) => c.charCodeAt(0))], { type: 'image/png' });
}

/** El logo, con «Cambiar» y «Quitar». */
export function logoControl(m, onchange = () => {}) {
  const box = h('div', { class: 'identity-logo' });
  const input = h('input', { type: 'file', hidden: true, accept: 'image/png,image/jpeg,image/webp,image/svg+xml', 'aria-label': 'Archivo del logo', onchange: async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try { m.logo = await toPng(await readAsDataUrl(file), m.colors.primary); m.logo_removed = false; draw(); onchange(); } catch (error) { toast(error.message, true); }
  } });
  const draw = () => {
    const src = m.logo || (m.logo_removed ? '' : m.logo_saved);
    fill(box,
      h('div', { class: 'identity-logo-box' }, src ? h('img', { src, alt: 'Logo de tu negocio' }) : h('span', { class: 'small muted' }, 'Sin logo')),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'small', onclick: () => input.click() }, icon('image', 16), src ? 'Cambiar logo' : 'Subir logo'),
        src ? h('button', { type: 'button', class: 'small', onclick: () => { m.logo = ''; m.logo_removed = true; draw(); onchange(); } }, 'Quitar logo') : null),
      input);
  };
  draw();
  return box;
}

/** Un color: muestra, código y la opción de dejarlo sin definir. */
function colorField(m, key, { label, choose, remove }, onchange) {
  const box = h('div', { class: 'row identity-color' });
  const draw = (focus) => {
    const value = m.colors[key];
    if (!HEX.test(value || '')) {
      fill(box, h('button', { type: 'button', class: 'small', onclick: () => { m.colors[key] = '#0f6b7a'; draw(true); onchange(); } }, choose));
      if (focus) box.querySelector('button').focus();
      return;
    }
    const code = h('code', { class: 'small' }, value.toUpperCase());
    fill(box,
      h('input', { type: 'color', value: value.toLowerCase(), 'aria-label': label, oninput: (e) => { m.colors[key] = e.target.value; code.textContent = e.target.value.toUpperCase(); onchange(); } }),
      code,
      h('button', { type: 'button', class: 'small', 'aria-label': remove, onclick: () => { m.colors[key] = ''; draw(true); onchange(); } }, 'Quitar'));
    if (focus) box.querySelector('input').focus();
  };
  draw(false);
  return h('div', { class: 'field' }, h('span', { class: 'field-title' }, label), box);
}
export const colorFields = (m, onchange = () => {}) => h('div', { class: 'grid' }, 
  colorField(m, 'primary', { label: 'Color principal', choose: 'Elegir color principal', remove: 'Quitar color principal' }, onchange),
  colorField(m, 'accent', { label: 'Color de acento', choose: 'Elegir color de acento', remove: 'Quitar color de acento' }, onchange));

/** Cómo se verá su chat web con esta identidad. */
export function chatPreview(m) {
  const box = h('div', { class: 'identity-preview', 'aria-hidden': 'true' });
  const draw = () => {
    // Sin color elegido, la muestra va en gris: no se presume uno.
    const color = m.colors.primary || '';
    const paint = HEX.test(color) ? `background:${color};color:${inkOn(color)}` : null;
    const src = m.logo || (m.logo_removed ? '' : m.logo_saved);
    fill(box,
      h('div', { class: 'identity-preview-head', style: paint }, src ? h('img', { src, alt: '' }) : null, h('strong', {}, m.name || 'Tu negocio')),
      h('div', { class: 'identity-preview-body' },
        h('span', { class: 'identity-bubble' }, m.voice.formality === 'usted' ? 'Hola, ¿en qué le puedo ayudar?' : 'Hola, ¿en qué te puedo ayudar?'),
        h('span', { class: 'identity-bubble mine', style: paint }, '¿Qué horario tienen?')));
  };
  draw();
  return { box, draw };
}

export const voiceFields = (m, onchange = () => {}) => [
  h('div', { class: 'grid' },
    field('Trato', select(m.voice, 'formality', [['', 'Sin definir'], ['tu', 'De tú'], ['usted', 'De usted']], onchange)),
    field('Tono (separado por comas)', text(m.voice, 'tone', { maxlength: 300, placeholder: 'cercano, experto, tranquilo' }))),
  h('div', { class: 'grid' },
    field('Palabras que sí usas (separadas por comas)', text(m.voice, 'words_use', { maxlength: 600, placeholder: 'sonrisa, consulta' })),
    field('Palabras que no quieres usar (separadas por comas)', text(m.voice, 'words_avoid', { maxlength: 600, placeholder: 'barato, oferta loca' }))),
];

/** Lo que siempre y lo que nunca: lo siguen las campañas, los anuncios, las fotos y los videos. */
export const guidelinesField = (m) => field('Lineamientos', area(m, 'guidelines', { maxlength: 1000, rows: 4, placeholder: 'Siempre: fondos claros y el producto al centro. Nunca: personas, animales ni comparaciones con otras marcas.' }),
  'Escribe lo que siempre debe llevar y lo que nunca debe aparecer. Si para una pieza pides algo distinto, gana lo que pidas en esa pieza.');

export const contactFields = (m) => [
  h('div', { class: 'grid' },
    field('Teléfono', text(m.contact, 'phone', { type: 'tel', maxlength: 40 })),
    field('WhatsApp', text(m.contact, 'whatsapp', { type: 'tel', maxlength: 40 })),
    field('Correo', text(m.contact, 'email', { type: 'email', maxlength: 200 }))),
  field('Dirección', area(m.contact, 'address', { maxlength: 300, rows: 2 })),
  Object.keys(m.contact.socials || {}).length ? h('p', { class: 'small muted' }, `Redes que encontramos: ${Object.values(m.contact.socials).join(' · ')}`) : null,
];
