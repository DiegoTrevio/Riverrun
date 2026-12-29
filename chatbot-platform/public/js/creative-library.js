import { api, confirmAction, fill, fmtDate, h, run, state, toast } from './core.js';
import { icon } from './icons.js';
import { isSuper, withAcct } from './session.js';
import { adName } from './creative-ads.js';
import { pieceFidelity } from './creative-fidelity.js';
import { ZERNIO_STEP } from './module-setup.js';
import { LIBRARY_FILTERS, composeLink, matchesFilter, postLabel } from './creative-schedule.js';

/**
 * «Tus piezas»: todo lo guardado de Contenido o de Publicidad (lo que se creó y lo que sube el negocio), con lo que ya
 * está programado y el botón para programar. Funciona sin el motor creativo: basta con fotos o videos propios.
 */

const API = { contenido: '/api/creative', publicidad: '/api/advertising' };
const SHOWN = 24;
const ACCEPT = 'image/jpeg,image/png,image/webp,video/mp4,video/quicktime';

/** En qué publicaciones va una pieza, con enlace a cada una. */
export function pieceSchedule(asset) {
  if (!asset.posts?.length) return null;
  return h('ul', { class: 'cr-posts' }, asset.posts.map((p) => {
    const { color, label, editable } = postLabel(p.status);
    return h('li', {}, h('a', { class: `badge ${color}`, href: editable ? `#/publicaciones/${p.id}` : '#/publicaciones' },
      p.status === 'programada' ? icon('clock', 12) : null, h('span', {}, label), p.at ? h('span', { translate: 'no' }, fmtDate(p.at, p.timezone)) : null));
  }));
}

/** Programar, publicar o anunciar una pieza que ya se puede usar (solo con las redes activadas en la instalación). `from`: a dónde regresar. */
export function pieceNetworkActions(asset, label, from) {
  if (!state.meta?.zernio_enabled || asset.hold) return [];
  return [
    h('a', { class: 'btn small primary', href: composeLink(asset.id, { from, schedule: true }), 'aria-label': `Programar: ${label}` }, icon('clock', 14), 'Programar'),
    h('a', { class: 'btn small secondary', href: composeLink(asset.id, { from }), 'aria-label': `Publicar en redes: ${label}` }, 'Publicar en redes'),
    h('a', { class: 'btn small secondary', href: `#/anuncios?tab=whatsapp&asset=${encodeURIComponent(asset.id)}`, 'aria-label': `Usar en anuncio: ${label}` }, icon('megaphone', 14), 'Usar en anuncio'),
  ];
}

const pieceName = (a) => a.meta?.original_name || adName(a) || a.meta?.copy?.guion?.titulo || a.meta?.copy?.title || (a.kind === 'video' ? 'Video' : 'Foto');

/** La tarjeta con todas las piezas del apartado. Se dibuja y se actualiza sola, sin tocar el resto de la pantalla. */
export async function libraryCard(sectionKey) {
  const base = `${API[sectionKey]}/assets`;
  const view = { filter: 'todas', shown: SHOWN, items: [] };
  const list = h('div', { class: 'stack' });

  const load = async () => {
    view.items = (await api('GET', withAcct(base))).filter((a) => a.kind === 'image' || a.kind === 'video');
    draw();
  };
  const remove = async (a) => {
    if (!(await confirmAction('¿Borrar esta pieza? Lo que ya programaste con ella sale igual.', 'Borrar'))) return;
    await run(async () => { await api('DELETE', withAcct(`${base}/${a.id}`)); await load(); }, 'Pieza borrada');
  };
  const card = (a) => {
    const name = pieceName(a);
    return h('figure', { class: 'cr-piece' },
      a.kind === 'video'
        ? h('video', { src: withAcct(a.url), controls: true, preload: 'metadata', playsinline: true, 'aria-label': name })
        : h('img', { src: withAcct(a.url), alt: name, loading: 'lazy' }),
      h('figcaption', { class: 'stack' },
        h('span', { class: 'small cr-piece-name' }, name),
        pieceSchedule(a),
        pieceFidelity(a, name, base, load),
        h('div', { class: 'row wrap', style: 'gap:6px' },
          pieceNetworkActions(a, name, sectionKey),
          h('a', { class: 'btn small secondary', href: withAcct(`${a.url}?download=1`), download: '', 'aria-label': `Descargar ${name}` }, 'Descargar'),
          a.manual ? h('button', { class: 'small secondary', 'aria-label': `Borrar ${name}`, onclick: () => remove(a) }, 'Borrar') : null)));
  };
  function draw() {
    const items = view.items.filter((a) => matchesFilter(a, view.filter));
    fill(list,
      view.items.length ? h('div', { class: 'row wrap', role: 'group', 'aria-label': 'Qué piezas ver', style: 'gap:6px' }, LIBRARY_FILTERS.map(([key, label]) =>
        h('button', { class: view.filter === key ? 'primary small' : 'secondary small', 'aria-pressed': String(view.filter === key), onclick: () => { view.filter = key; view.shown = SHOWN; draw(); } }, label))) : null,
      items.length ? h('div', { class: 'cr-gallery' }, items.slice(0, view.shown).map(card))
        : h('p', { class: 'muted' }, view.items.length ? 'No hay piezas así.' : 'Todavía no hay piezas. Sube una foto o un video para guardarlo aquí.'),
      items.length > view.shown ? h('button', { class: 'secondary', onclick: () => { view.shown += SHOWN; draw(); } }, 'Ver más piezas') : null);
  }

  const problems = h('ul', { class: 'error small', role: 'alert' });
  const inputId = `cr-library-${sectionKey}`;
  const upload = h('input', { type: 'file', accept: ACCEPT, multiple: true, class: 'sr-only', id: inputId, onchange: async (e) => {
    const input = e.target;
    input.disabled = true;
    let saved = 0;
    const failed = [];
    try {
      for (const file of [...input.files]) {
        const fd = new FormData();
        fd.append('file', file, file.name);
        // Cada archivo por separado: si uno falla, los demás se guardan y queda escrito cuál faltó y por qué.
        try { await api('POST', withAcct(base), fd, true); saved++; } catch (err) { failed.push([file.name, err.message]); }
      }
      fill(problems, failed.map(([file, why]) => h('li', {}, h('strong', { translate: 'no' }, file), ' ', h('span', {}, why))));
      if (saved) { toast(saved === 1 ? 'Pieza guardada' : `${saved} piezas guardadas`); await run(load); }
    } finally {
      input.disabled = false;
      input.value = '';
    }
  } });

  const el = h('section', { class: 'card stack', 'aria-labelledby': `${inputId}-title` },
    h('div', { class: 'row between wrap', style: 'gap:8px;position:relative' },
      h('h2', { id: `${inputId}-title`, style: 'margin:0' }, 'Tus piezas'),
      h('div', { class: 'row wrap', style: 'gap:8px' },
        state.meta?.zernio_enabled ? h('a', { class: 'btn secondary', href: '#/publicaciones?vista=calendario' }, 'Ver calendario') : null,
        upload, h('label', { class: 'btn', for: inputId }, '+ Subir foto o video'))),
    h('p', { class: 'muted small' }, 'Guarda aquí tus fotos y videos y programa cuándo salen en tus redes. Fotos JPG, PNG o WEBP (hasta 16 MB) y videos MP4 o MOV (hasta 100 MB).'),
    state.meta?.zernio_enabled ? null : h('p', { class: 'banner warn' }, isSuper()
      ? `Puedes guardar piezas desde ahora. Para programarlas falta activar las redes sociales. ${ZERNIO_STEP}`
      : 'Puedes guardar piezas desde ahora. Para programarlas, pide al administrador que active las redes sociales.'),
    problems, list);
  await load();
  return el;
}
