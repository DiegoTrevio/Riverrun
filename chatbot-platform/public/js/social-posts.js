import { api, check, confirmAction, field, fill, h, poll, run, state, toast, LOCALE } from './core.js';
import { icon, networkIcon } from './icons.js';
import { render } from './main.js';
import { withAcct } from './session.js';
import { originOf } from './creative-schedule.js';

/**
 * Publicaciones en tus redes (Zernio): escribe una vez, elige las cuentas y publica ya o programa. Cada red muestra su
 * estado y su enlace; lo que falla se puede reintentar.
 */

const STATUS = {
  borrador: ['', 'Borrador'], enviando: ['orange', 'Enviando…'], programada: ['', 'Programada'], publicando: ['orange', 'Publicando…'],
  publicada: ['green', 'Publicada'], parcial: ['orange', 'Salió en algunas redes'], fallida: ['red', 'No salió'], cancelada: ['', 'Cancelada'],
};
/** Estado de cada red de una publicación, como insignia (color y palabra). */
const TARGET = { pendiente: ['', 'Pendiente'], publicando: ['', 'Publicando'], publicada: ['green', 'Publicada'], fallida: ['red', 'Falló'], cancelada: ['', 'Cancelada'], eliminada: ['', 'Eliminada'] };
export const networkLabel = (platform) => (state.meta.social_capabilities || []).find((n) => n.id === platform)?.label || platform;
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');
/** Si la red ya borró su copia (a los 7 días), se ve la que guarda la app; si tampoco está, no queda una imagen rota. */
const savedCopy = (url) => (e) => {
  const img = e.target;
  if (img.dataset.saved) { img.hidden = true; return; }
  img.dataset.saved = '1';
  img.src = withAcct(`/api/social-media/preview?url=${encodeURIComponent(url)}`);
};
const graphemes = (t) => {
  try { return [...new Intl.Segmenter('es', { granularity: 'grapheme' }).segment(t)].length; } catch { return [...t].length; }
};
export const dayKey = (iso, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const upperFirst = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const dayLabel = (iso, tz) => upperFirst(new Intl.DateTimeFormat(LOCALE, { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso)));
const timeLabel = (iso, tz) => new Intl.DateTimeFormat(LOCALE, { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const whenOf = (p) => p.scheduled_for || p.published_at || p.created_at;

export async function viewSocialPosts(root, sub, params) {
  if (!state.meta.zernio_enabled) {
    root.append(h('h1', {}, 'Publicaciones'), h('p', { class: 'banner warn' }, 'Las redes sociales no están activadas en esta instalación. Pide al administrador de la plataforma que active la conexión con las redes.'));
    return;
  }
  if (sub === 'nueva' || (sub && sub !== 'calendario')) return compose(root, sub === 'nueva' ? null : sub, params);
  return list(root, params);
}

/* ------------------------------ Lista y calendario ------------------------------ */

async function list(root, params) {
  const month = /^\d{4}-\d{2}$/.test(params.get('mes') || '') ? params.get('mes') : '';
  const calendar = params.get('vista') === 'calendario';
  const data = await api('GET', withAcct(`/api/social-publications${month ? `?month=${month}` : ''}`));
  if (!root.isConnected) return;
  const tz = data.timezone;
  const thisMonth = dayKey(new Date().toISOString(), tz).slice(0, 7);
  const shown = month || thisMonth;
  const shift = (n) => {
    const [y, m] = shown.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const go = (q) => { location.hash = `#/publicaciones${q ? `?${q}` : ''}`; };
  root.append(
    h('div', { class: 'row between wrap', style: 'gap:12px' },
      h('h1', { style: 'margin:0' }, 'Publicaciones'),
      data.accounts.length ? h('div', { class: 'row wrap', style: 'gap:8px' },
        h('a', { class: 'btn secondary', href: '#/publicaciones/campana' }, 'Campañas'),
        h('a', { class: 'btn primary', href: '#/publicaciones/nueva' }, '+ Nueva publicación')) : null),
    h('p', { class: 'muted' }, `Escribe una vez y publícala en tus redes, ya o a la hora que quieras (horario de tu negocio: ${tz}).`));
  if (!data.accounts.length) {
    root.append(h('div', { class: 'card' }, h('p', {}, 'Conecta Instagram, Facebook, LinkedIn, TikTok, YouTube u otra red para publicar desde aquí.'), h('a', { class: 'btn', href: '#/conexiones' }, 'Conectar redes')));
    if (!data.items.length) return;
  }
  const monthName = (k) => upperFirst(new Intl.DateTimeFormat(LOCALE, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${k}-15T12:00:00Z`)));
  root.append(h('div', { class: 'row wrap', style: 'gap:8px;align-items:center;margin:8px 0' },
    h('div', { class: 'tabs', role: 'group', 'aria-label': 'Cómo ver' },
      h('button', { class: calendar ? 'secondary small' : 'small', 'aria-pressed': String(!calendar), onclick: () => go(month ? `mes=${month}` : '') }, 'Lista'),
      h('button', { class: calendar ? 'small' : 'secondary small', 'aria-pressed': String(calendar), onclick: () => go(`vista=calendario&mes=${shown}`) }, 'Calendario')),
    month || calendar ? h('div', { class: 'row', style: 'gap:6px;align-items:center' },
      h('button', { class: 'small secondary', 'aria-label': 'Mes anterior', onclick: () => go(`${calendar ? 'vista=calendario&' : ''}mes=${shift(-1)}`) }, '←'),
      h('strong', {}, monthName(shown)),
      h('button', { class: 'small secondary', 'aria-label': 'Mes siguiente', onclick: () => go(`${calendar ? 'vista=calendario&' : ''}mes=${shift(1)}`) }, '→'),
      !calendar ? h('button', { class: 'small secondary', onclick: () => go('') }, 'Ver lo reciente') : null)
      : h('button', { class: 'small secondary', onclick: () => go(`mes=${thisMonth}`) }, 'Ver por mes')));

  if (calendar) {
    if (!month) return go(`vista=calendario&mes=${shown}`);
    root.append(monthGrid(shown, data.items, tz));
  }
  const items = calendar && params.get('dia') ? data.items.filter((p) => dayKey(whenOf(p), tz) === params.get('dia')) : data.items;
  if (!items.length) {
    root.append(h('div', { class: 'card empty' }, h('p', {}, calendar && params.get('dia') ? 'No hay publicaciones ese día.' : 'Todavía no hay publicaciones aquí.')));
    return;
  }
  // Agrupadas por día (lo programado primero, en orden).
  const groups = new Map();
  for (const p of [...items].sort((a, b) => Date.parse(whenOf(b)) - Date.parse(whenOf(a)))) {
    const k = dayKey(whenOf(p), tz);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const box = h('div', { class: 'stack' });
  for (const [, ps] of groups) {
    box.append(h('h2', { class: 'small muted', style: 'margin:16px 0 4px' }, dayLabel(whenOf(ps[0]), tz)), ...ps.map((p) => publicationCard(p, tz)));
  }
  root.append(box);
  // Mientras algo se está enviando o ya le tocaba salir, se actualiza solo.
  if (data.items.some((p) => p.status === 'enviando' || p.status === 'publicando' || (p.status === 'programada' && Date.parse(p.scheduled_for) < Date.now() + 60_000))) poll(async () => { render(); }, 10000, root);
}

function monthGrid(month, items, tz) {
  const [y, m] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const offset = (first.getUTCDay() + 6) % 7; // lunes primero
  const byDay = new Map();
  for (const p of items) {
    const k = dayKey(whenOf(p), tz);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(p);
  }
  const cells = [];
  for (let i = 0; i < offset; i++) cells.push(h('div', { class: 'cal-cell empty', 'aria-hidden': 'true' }));
  for (let d = 1; d <= days; d++) {
    const k = `${month}-${String(d).padStart(2, '0')}`;
    const ps = byDay.get(k) || [];
    cells.push(h('button', {
      class: `cal-cell${ps.length ? ' has' : ''}`, 'aria-label': ps.length === 1 ? `${d}: 1 publicación` : `${d}: ${ps.length} publicaciones`,
      onclick: () => { location.hash = `#/publicaciones?vista=calendario&mes=${month}&dia=${k}`; },
    }, h('span', { class: 'cal-day' }, String(d)),
    ps.slice(0, 3).map((p) => h('span', { class: `cal-item ${STATUS[p.status]?.[0] || ''}` }, `${timeLabel(whenOf(p), tz)} `, p.targets.map((t) => networkIcon(t.platform, 12)))),
    ps.length > 3 ? h('span', { class: 'small muted' }, `+${ps.length - 3}`) : null));
  }
  return h('div', { class: 'card' },
    h('div', { class: 'post-cal-grid', 'aria-hidden': 'true' }, ['Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá', 'Do'].map((d) => h('span', { class: 'post-cal-head' }, d))),
    h('div', { class: 'post-cal-grid' }, cells));
}

/** Una foto o un video en grande para revisarlo. El video sale de la copia guardada; si no está, queda su enlace. */
function reviewMedia(x, i) {
  const url = safeUrl(x.url);
  if (!url) return null;
  if (x.type === 'image') {
    const link = h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' });
    // Si tampoco está la copia guardada se dice: que falte una foto no debe pasar por «solo texto».
    const onerror = (e) => { if (e.target.dataset.saved) link.replaceWith(h('p', { class: 'small error', style: 'margin:0' }, `No se pudo mostrar la foto ${i + 1}: revísala en «Editar».`)); else savedCopy(url)(e); };
    link.append(h('img', { class: 'review-media', src: url, alt: `Foto ${i + 1}: ábrela en grande`, referrerpolicy: 'no-referrer', onerror }));
    return link;
  }
  const video = h('video', { class: 'review-media', src: withAcct(`/api/social-media/preview?url=${encodeURIComponent(url)}`), controls: true, preload: 'metadata' });
  video.onerror = () => video.replaceWith(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Abrir el video'));
  return video;
}

/**
 * Lo que de verdad va a salir: el texto completo de cada red (el general no sale en las que llevan el suyo), sus títulos
 * y enlaces, y todas las fotos y videos. Es lo que se lee antes de aprobar.
 */
function reviewBody(p) {
  const name = (t) => `${networkLabel(t.platform)}${t.username ? ` @${t.username}` : ''}`;
  const groups = new Map();
  for (const t of p.targets) {
    const said = (t.text || '').trim() ? t.text : p.text;
    groups.set(said, [...(groups.get(said) || []), t]);
  }
  if (!groups.size) groups.set(p.text, []);
  const extra = (label, value) => h('p', { class: 'small', style: 'margin:0' }, h('strong', {}, label), ' ', h('span', { class: 'review-text', translate: 'no' }, value));
  return h('div', { class: 'stack', style: 'gap:10px;margin-top:10px' },
    p.media.length ? h('div', { class: 'row wrap', style: 'gap:8px' }, p.media.map(reviewMedia)) : null,
    [...groups].map(([said, targets]) => h('div', {},
      groups.size > 1 ? h('p', { class: 'small muted', style: 'margin:0 0 2px' }, `Así sale en ${targets.map(name).join(', ')}:`) : null,
      said ? h('p', { class: 'social-pub-text', translate: 'no' }, said) : h('p', { class: 'social-pub-text' }, '(sin texto)'))),
    p.targets.flatMap((t) => [
      t.options?.title ? extra(`Título en ${name(t)}:`, t.options.title) : null,
      t.options?.link ? extra(`Enlace en ${name(t)}:`, t.options.link) : null]),
    p.targets.some((t) => t.platform === 'tiktok') ? h('p', { class: 'small muted', style: 'margin:0' }, 'TikTok: llega a la bandeja de tu cuenta de TikTok y lo terminas de publicar en la app.') : null);
}

/** Una publicación con su estado por red y sus acciones. `withDay`: con su día (fuera de la lista por días). `full`: completa, para revisarla. */
export function publicationCard(p, tz, { withDay = false, notes = null, full = false } = {}) {
  const [color, status] = STATUS[p.status] || ['', p.status];
  const act = async (fn, okMsg) => { if (await run(fn, okMsg)) render(); };
  const scheduled = (p.status === 'programada' || p.status === 'borrador') && p.scheduled_for;
  return h('div', { class: 'card social-publication' },
    h('div', { class: 'social-pub-head' },
      h('strong', { class: 'with-icon' }, scheduled ? icon('clock', 14) : null, withDay ? `${dayLabel(whenOf(p), tz)}, ${timeLabel(whenOf(p), tz)}` : timeLabel(whenOf(p), tz)),
      h('span', { class: `badge ${color}` }, status)),
    full ? reviewBody(p) : h('div', { class: 'social-pub-body' },
      p.media[0] && safeUrl(p.media[0].url) ? (p.media[0].type === 'image'
        ? h('img', { class: 'social-pub-thumb', src: safeUrl(p.media[0].url), alt: '', width: 72, height: 72, loading: 'lazy', referrerpolicy: 'no-referrer', onerror: savedCopy(p.media[0].url) })
        : h('span', { class: 'social-pub-video', 'aria-hidden': 'true' }, icon('video', 26))) : null,
      h('p', { class: 'social-pub-text' }, p.text ? `${p.text.slice(0, 280)}${p.text.length > 280 ? '…' : ''}` : '(sin texto)')),
    h('ul', { class: 'social-pub-targets' }, p.targets.map((t) => h('li', { class: 'social-pub-target' },
      TARGET[t.status] ? h('span', { class: `badge ${TARGET[t.status][0]}` }, TARGET[t.status][1]) : null,
      h('span', { class: 'with-icon' }, networkIcon(t.platform, 14), `${networkLabel(t.platform)}${t.username ? ` @${t.username}` : ''}`),
      safeUrl(t.url) ? h('a', { href: safeUrl(t.url), target: '_blank', rel: 'noopener noreferrer' }, 'Ver en la red') : null,
      t.error ? h('span', { class: 'error' }, t.error) : null))),
    p.error ? h('p', { class: 'small error', style: 'margin:8px 0 0' }, p.error) : null,
    p.status === 'borrador' && p.scheduled_for && !full ? h('p', { class: 'small muted', style: 'margin:8px 0 0' }, 'Es un borrador: no saldrá a esa hora hasta que la programes.') : null,
    notes,
    h('div', { class: 'social-pub-foot' },
      p.can.edit ? h('a', { class: 'btn small', href: `#/publicaciones/${p.id}` }, 'Editar') : null,
      p.can.retry ? h('button', { class: 'small', onclick: () => act(() => api('POST', withAcct(`/api/social-publications/${p.id}/retry`)), 'Se volvió a intentar') }, 'Reintentar') : null,
      h('a', { class: 'btn small secondary', href: `#/publicaciones/nueva?copiar=${p.id}` }, 'Duplicar'),
      p.can.cancel && p.status === 'programada' ? h('button', { class: 'small secondary', onclick: async () => {
        if (await confirmAction('¿Cancelar esta publicación programada? No saldrá en ninguna red.')) act(() => api('POST', withAcct(`/api/social-publications/${p.id}/cancel`)), 'Publicación cancelada');
      } }, 'Cancelar') : null,
      p.can.delete ? h('button', { class: 'small danger', onclick: async () => {
        if (await confirmAction(p.status === 'publicada' || p.status === 'parcial' ? '¿Quitarla de esta lista? En las redes sigue publicada.' : '¿Borrar esta publicación?')) act(() => api('DELETE', withAcct(`/api/social-publications/${p.id}`)), 'Borrada');
      } }, p.status === 'borrador' ? 'Borrar' : 'Quitar de la lista') : null));
}

/* ------------------------------ Escribir ------------------------------ */

async function compose(root, id, params) {
  const copyFrom = params.get('copiar');
  // Desde la galería de Contenido o Publicidad: la pieza ya viene puesta (y Panorama sabe de qué producto es).
  const fromPiece = !id && !copyFrom ? params.get('pieza') : null;
  const [data, existing] = await Promise.all([
    api('GET', withAcct('/api/social-publications?month=1970-01')),
    id || copyFrom ? api('GET', withAcct(`/api/social-publications/${id || copyFrom}`)) : null,
  ]);
  if (!root.isConnected) return;
  const tz = data.timezone;
  const rules = data.rules;
  const origin = id ? null : originOf(params.get('desde'));
  const back = origin ? origin.href : id && existing?.campaign_id ? `#/publicaciones/campana/${existing.campaign_id}` : '#/publicaciones';
  const editing = !!id;
  if (editing && !existing.can.edit) {
    root.append(h('a', { href: '#/publicaciones', class: 'breadcrumb' }, '← Publicaciones'), h('p', { class: 'banner warn' }, 'Esta publicación ya no se puede cambiar.'));
    return;
  }
  const pad = (n) => String(n).padStart(2, '0');
  const local = existing?.scheduled_for && editing ? new Date(existing.scheduled_for) : null;
  const inTz = (d, opts) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, ...opts }).format(d);
  const m = {
    client_ref: crypto.randomUUID(),
    text: existing?.text || '',
    // Zernio borra los archivos de una publicación cancelada: al duplicarla hay que volver a subirlos.
    media: existing?.status === 'cancelada' && !editing ? [] : [...(existing?.media || [])],
    selected: new Set((existing?.targets || []).map((t) => t.social_account_id).filter((x) => data.accounts.some((a) => a.id === x))),
    custom: Object.fromEntries((existing?.targets || []).map((t) => [t.social_account_id, t.text || ''])),
    options: Object.fromEntries((existing?.targets || []).map((t) => [t.social_account_id, { ...(t.options || {}) }])),
    // Un borrador de campaña se programa desde la campaña: aquí se guarda sin publicarlo.
    // Un borrador con fecha (la red lo rechazó o se detuvo) abre en «Programar»: con «Publicar ahora» saldría en el momento.
    mode: editing && existing.campaign_id && existing.status === 'borrador' ? 'draft' : editing && existing.scheduled_for ? 'schedule' : !editing && params.get('programar') === '1' ? 'schedule' : 'now',
    // Un borrador guarda su fecha solo si se eligió una (al programar o porque ya la tenía).
    keepDate: !!(editing && existing.scheduled_for) || (!editing && params.get('programar') === '1'),
    uploading: 0,
    date: local ? inTz(local, { year: 'numeric', month: '2-digit', day: '2-digit' }) : inTz(new Date(Date.now() + 86400_000), { year: 'numeric', month: '2-digit', day: '2-digit' }),
    time: local ? `${pad(Number(inTz(local, { hour: '2-digit', hour12: false })) % 24)}:${inTz(local, { minute: '2-digit' }).padStart(2, '0')}` : '10:00',
  };
  if (!m.selected.size && data.accounts.length === 1) m.selected.add(data.accounts[0].id);
  root.append(h('a', { href: back, class: 'breadcrumb' }, origin ? origin.label : existing?.campaign_id && editing ? '← Campaña' : '← Publicaciones'), h('h1', {}, editing ? 'Editar publicación' : 'Nueva publicación'));
  const gone = (existing?.targets || []).filter((t) => !data.accounts.some((a) => a.id === t.social_account_id));
  if (gone.length) root.append(h('p', { class: 'banner warn' }, `Ya no está conectada: ${gone.map((t) => `${networkLabel(t.platform)}${t.username ? ` @${t.username}` : ''}`).join(', ')}. Se quitará de esta publicación.`));
  if (copyFrom && existing?.status === 'cancelada' && existing.media.length) root.append(h('p', { class: 'small muted' }, 'Vuelve a subir las fotos o el video: los de una publicación cancelada ya no están disponibles.'));
  if (!data.accounts.length) {
    root.append(h('p', { class: 'banner warn' }, 'Primero conecta una red en Conexiones.'));
    return;
  }

  const counters = h('div', { class: 'row wrap', style: 'gap:6px', 'aria-live': 'polite' });
  const extras = h('div', { class: 'stack' });
  const mediaList = h('div', { class: 'row wrap', style: 'gap:8px' });
  const issues = h('ul', { class: 'error small', role: 'alert' });
  const chosen = () => data.accounts.filter((a) => m.selected.has(a.id));
  const drawCounters = () => fill(counters, ...chosen().map((a) => {
    const r = rules[a.platform] || { max: 2200 };
    const n = graphemes((m.custom[a.id] || '').trim() ? m.custom[a.id] : m.text);
    const over = n > r.max;
    const warn = !over && r.warnAbove && n > r.warnAbove;
    const needs = r.mediaRequired === 'video' ? !m.media.some((x) => x.type === 'video') : r.mediaRequired === 'any' ? !m.media.length : false;
    return h('span', { class: `badge ${over || needs ? 'red' : warn ? 'orange' : ''}`, title: needs ? (r.mediaRequired === 'video' ? 'Necesita un video' : 'Necesita una foto o un video') : '' },
      networkIcon(a.platform, 12), ` ${n}/${warn ? r.warnAbove : r.max}${needs ? (r.mediaRequired === 'video' ? ' · falta video' : ' · falta foto') : ''}`);
  }));
  const drawExtras = () => fill(extras, ...chosen().map((a) => {
    const r = rules[a.platform] || {};
    m.options[a.id] = m.options[a.id] || {};
    const o = m.options[a.id];
    return h('details', { open: !!((m.custom[a.id] || '').trim() || o.title || o.link) },
      h('summary', {}, `Personalizar para ${networkLabel(a.platform)}${a.username ? ` (@${a.username})` : ''}`),
      h('div', { class: 'stack', style: 'margin-top:6px' },
        field('Texto solo para esta red (vacío: el de arriba)', h('textarea', { rows: 3, value: m.custom[a.id] || '', oninput: (e) => { m.custom[a.id] = e.target.value; drawCounters(); } })),
        r.title ? field(`Título (hasta ${r.title} caracteres)`, h('input', { maxlength: r.title, value: o.title || '', oninput: (e) => (o.title = e.target.value) })) : null,
        r.link ? field('Enlace de destino', h('input', { type: 'url', placeholder: 'https://', value: o.link || '', oninput: (e) => (o.link = e.target.value) })) : null));
  }));
  const drawMedia = () => fill(mediaList, ...m.media.map((x, i) => h('div', { class: 'media-chip row', style: 'gap:6px;align-items:center' },
    x.type === 'image' && safeUrl(x.url) ? h('img', { src: safeUrl(x.url), alt: '', width: 48, height: 48, style: 'object-fit:cover;border-radius:6px', referrerpolicy: 'no-referrer', onerror: savedCopy(x.url) }) : h('span', { class: 'net-icon' }, icon('video', 24)),
    h('span', { class: 'small', style: 'max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, x.name || (x.type === 'image' ? 'Foto' : 'Video')),
    h('button', { class: 'small secondary', 'aria-label': `Quitar ${x.name || 'archivo'}`, onclick: () => { m.media.splice(i, 1); drawMedia(); drawCounters(); } }, icon('x', 14)))));

  const fileInput = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,video/mp4,video/quicktime,.mov', multiple: true, onchange: async (e) => {
    // Mientras sube no se puede publicar (saldría sin ese archivo).
    m.uploading++;
    save.disabled = true;
    try {
      for (const file of [...e.target.files]) {
        const fd = new FormData();
        fd.append('file', file, file.name);
        const r = await run(() => api('POST', withAcct('/api/social-media'), fd, true));
        if (r) m.media.push(r);
      }
    } finally {
      m.uploading--;
      save.disabled = m.uploading > 0;
    }
    e.target.value = '';
    drawMedia();
    drawCounters();
  } });

  // Las piezas que ya hizo el negocio en Contenido o Publicidad, sin descargarlas y volverlas a subir.
  const pieces = h('details', { ontoggle: async () => {
    if (!pieces.open || pieces.dataset.loaded) return;
    pieces.dataset.loaded = '1';
    const lists = await run(() => Promise.all(['creative', 'advertising'].map((s) => api('GET', withAcct(`/api/${s}/assets`)))));
    if (!lists) { delete pieces.dataset.loaded; return; }
    const usable = lists.flat().filter((a) => (a.kind === 'image' || a.kind === 'video') && !a.hold).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 24);
    fill(piecesBox, usable.length ? h('div', { class: 'ad-asset-grid', role: 'group', 'aria-label': 'Piezas de Contenido y Publicidad' }, usable.map((a, i) => {
      const name = a.kind === 'video' ? `Video ${i + 1}` : `Foto ${i + 1}`;
      return h('button', { type: 'button', class: 'ad-asset-thumb', onclick: () => addPiece(a.id) },
        h('span', { class: 'ad-asset-media' }, a.kind === 'video' ? icon('video', 22) : h('img', { src: withAcct(a.url), alt: '', loading: 'lazy' })),
        h('span', { class: 'ad-asset-cap' }, name));
    })) : h('p', { class: 'small muted' }, 'Todavía no hay fotos ni videos listos en Contenido o Publicidad.'));
  } });
  const piecesBox = h('div', { style: 'margin-top:8px' });
  pieces.append(h('summary', {}, 'Elegir de Contenido o Publicidad'), piecesBox);
  const addPiece = async (assetId) => {
    m.uploading++;
    save.disabled = true;
    try {
      const r = await run(() => api('POST', withAcct('/api/social-media/from-asset'), { asset_id: assetId }), 'Pieza agregada');
      if (r) m.media.push(r);
    } finally {
      m.uploading--;
      save.disabled = m.uploading > 0;
    }
    drawMedia();
    drawCounters();
  };

  const accountsBox = h('div', { class: 'stack' }, data.accounts.map((a) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: m.selected.has(a.id), onchange: (e) => { if (e.target.checked) m.selected.add(a.id); else m.selected.delete(a.id); drawCounters(); drawExtras(); } }),
    ' ', networkIcon(a.platform, 16), ` ${networkLabel(a.platform)}${a.username ? ` · @${a.username}` : a.display_name ? ` · ${a.display_name}` : ''}`, a.via === 'meta' ? ' · directo' : '')));

  const whenBox = h('div', { class: 'stack' });
  const save = h('button', { class: 'primary' });
  const facts = existing?.plan?.review || [];
  const factsBox = facts.length ? h('div', { class: 'banner warn' },
    h('p', { style: 'margin:0 0 8px' }, 'Estos datos no están en la información de tu negocio. Corrígelos o confirma que son ciertos: ', h('strong', { translate: 'no' }, facts.join(', '))),
    check(m, 'facts_confirmed', 'Confirmo que son ciertos')) : null;
  const unmet = existing?.plan?.rules || [];
  const rulesBox = unmet.length ? h('div', { class: 'banner warn' },
    h('p', { style: 'margin:0 0 8px' }, 'Puede que no siga tus lineamientos. Cámbiala, o prográmala así si te parece bien:'),
    h('ul', { style: 'margin:0', translate: 'no' }, unmet.map((r) => h('li', {}, r)))) : null;
  const drawWhen = () => {
    save.textContent = m.mode === 'now' ? 'Publicar ahora' : m.mode === 'schedule' ? 'Programar' : 'Guardar borrador';
    fill(whenBox,
      h('div', { class: 'row wrap', role: 'radiogroup', 'aria-label': 'Cuándo', style: 'gap:12px' },
        [['now', 'Publicar ahora'], ['schedule', 'Programar'], ['draft', 'Guardar como borrador']].map(([v, l]) => h('label', { class: 'check' },
          h('input', { type: 'radio', name: 'mode', value: v, checked: m.mode === v, onchange: () => { m.mode = v; if (v === 'schedule') m.keepDate = true; drawWhen(); } }), ` ${l}`))),
      // Un borrador que ya tiene fecha (los de una campaña) la puede cambiar sin programarse.
      m.mode === 'schedule' || (m.mode === 'draft' && m.keepDate) ? h('div', { class: 'row wrap', style: 'gap:12px' },
        field('Fecha', h('input', { type: 'date', value: m.date, oninput: (e) => (m.date = e.target.value) })),
        field(`Hora (${tz})`, h('input', { type: 'time', value: m.time, oninput: (e) => (m.time = e.target.value) }))) : null,
      m.selected.size && chosen().some((a) => a.platform === 'tiktok') ? h('p', { class: 'small muted' }, 'TikTok: llega a la bandeja de tu cuenta de TikTok y lo terminas de publicar en la app.') : null);
  };
  save.onclick = async () => {
    fill(issues);
    const body = {
      client_ref: m.client_ref, mode: m.mode, text: m.text, media: m.media, ...(m.mode === 'schedule' || (m.mode === 'draft' && m.keepDate) ? { date: m.date, time: m.time } : {}),
      targets: chosen().map((a) => ({ social_account_id: a.id, text: (m.custom[a.id] || '').trim() ? m.custom[a.id] : null, options: m.options[a.id] || {} })),
      ...(editing ? { version: existing.version } : {}), ...(m.facts_confirmed ? { facts_confirmed: true } : {}), ...(copyFrom ? { copy_of: copyFrom } : {}),
    };
    if (m.uploading) return toast('Espera a que terminen de subir los archivos', true);
    save.disabled = true;
    try {
      const r = await api(editing ? 'PUT' : 'POST', withAcct(editing ? `/api/social-publications/${id}` : '/api/social-publications'), body);
      for (const w of r.warnings || []) toast(w);
      toast(r.status === 'publicada' ? 'Publicada' : r.status === 'programada' ? 'Programada' : r.status === 'borrador' ? 'Borrador guardado' : r.status === 'parcial' ? 'Salió en algunas redes: revisa cuál falló' : r.status === 'enviando' ? 'Enviando… te avisamos si algo falla' : 'Listo', r.status === 'parcial');
      location.hash = back;
    } catch (e) {
      // Lo que falta, sin la clave interna del campo («targets: …», en minúsculas) ni repetido en el aviso; el nombre de
      // la red («Instagram: necesita una foto») sí se queda.
      const list = (e?.data?.issues || e?.issues || []).map((x) => String(x).replace(/^[a-z_]+(?:\.[a-z0-9_]+)*: /, ''));
      fill(issues, ...(list.length ? list : [e?.message || 'No se pudo guardar']).map((x) => h('li', {}, x)));
      toast(list.length ? list.join(' · ') : e?.message || 'No se pudo guardar', true);
    } finally {
      save.disabled = false;
    }
  };

  const textBox = h('textarea', { rows: 6, value: m.text, placeholder: '¿Qué quieres publicar?', oninput: (e) => { m.text = e.target.value; drawCounters(); } });
  root.append(h('div', { class: 'card stack' },
    field('Dónde', accountsBox),
    factsBox, rulesBox,
    field('Texto', textBox, 'Cada red tiene su límite; el contador se pone en rojo si te pasas.'),
    counters,
    field('Fotos o video', fileInput, 'Fotos JPG, PNG o WEBP (hasta 16 MB) y videos MP4 o MOV (hasta 100 MB). Instagram no acepta WEBP. Instagram y TikTok necesitan al menos un archivo; YouTube, un video.'),
    pieces,
    editing && existing.plan?.visual ? h('p', { class: 'small muted', style: 'margin:0' }, 'Idea para la foto o el video: ', h('span', { translate: 'no' }, existing.plan.visual)) : null,
    mediaList,
    extras,
    whenBox,
    issues,
    h('div', { class: 'row' }, save, h('a', { class: 'btn secondary', href: back }, 'Volver'))));
  drawCounters();
  drawExtras();
  drawMedia();
  drawWhen();
  if (fromPiece) {
    m.uploading++;
    save.disabled = true;
    fill(mediaList, h('span', { class: 'small muted', role: 'status' }, 'Trayendo tu pieza…'));
    const piece = await run(() => api('POST', withAcct('/api/social-media/from-asset'), { asset_id: fromPiece }));
    if (piece) m.media.push(piece);
    m.uploading--;
    save.disabled = m.uploading > 0;
    drawMedia();
    drawCounters();
  }
}
