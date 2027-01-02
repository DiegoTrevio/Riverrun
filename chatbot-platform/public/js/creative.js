import { api, confirmAction, dialog, field, fill, fmtDate, h, poll, run, state, toast, LOCALE } from './core.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { isSuper, withAcct } from './session.js';
import { creativeSetup } from './module-setup.js';
import { needAccount } from './admin.js';
import { CINE_CONTROLS, KINDS, QUALITIES, kindsOf } from './creative-kinds.js';
import { ideasCard, isIdeasFile } from './creative-ideas.js';
import { libraryCard, pieceNetworkActions, pieceSchedule } from './creative-library.js';
import { pieceFidelity } from './creative-fidelity.js';
import { canChangeTexts, designerUrl, designerView, designsCard } from './creative-designs.js';
import { BUSINESS, designName } from './creative-designs-catalog.js';
import { ANGLES, adFileName, adName, adTextBlock, adTexts } from './creative-ads.js';

/**
 * Contenido y Publicidad: fotos, diseños y videos de cada producto hechos con el motor creativo (Higgsfield). Los dos
 * apartados comparten los productos; cada uno pide y ve solo sus trabajos. Todo trabajo se cotiza antes y se confirma
 * con el peor caso, que es lo único que se aparta del tope de gasto.
 */

const SECTION = {
  contenido: { api: '/api/creative', title: 'Contenido', intro: 'Fotos, diseños y videos de tus productos, hechos a la medida de lo que pidas.' },
  publicidad: { api: '/api/advertising', title: 'Publicidad', intro: 'Anuncios listos para Meta, TikTok y Google, conceptos de anuncio y videos de anuncio.' },
};
const STATUS = { queued: ['', 'En la fila'], running: ['orange', 'Trabajando…'], done: ['green', 'Listo'], error: ['red', 'Con error'], canceled: ['', 'Cancelado'] };
const usd = (n) => `USD ${Number(n || 0).toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const newKey = () => `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export async function viewCreative(root, sectionKey, productId, params = new URLSearchParams()) {
  const section = SECTION[sectionKey];
  root.append(h('h1', {}, section.title));
  const superadmin = isSuper();
  const motor = creativeSetup(state.meta, { enabled: true }, { superadmin });
  // Sin el motor (o sin el complemento) no se crean piezas, pero sí se guardan y se programan las propias.
  const library = async () => { const card = await libraryCard(sectionKey); if (root.isConnected) root.append(card); };
  if (motor.state === 'motor') {
    root.append(h('p', { class: 'banner warn' }, motor.notice));
    if (!needAccount(root)) await library();
    return;
  }
  // Cuenta maestra en «Todos los perfiles»: primero elige el negocio (la pantalla es de un perfil).
  if (needAccount(root)) return;
  const addon = await api('GET', withAcct('/api/creative/addon'));
  if (!root.isConnected) return;
  const setup = creativeSetup(state.meta, addon, { superadmin });
  if (setup.state === 'addon') {
    root.append(h('p', { class: 'banner warn' }, setup.notice), setup.canEnable ? addonForm(addon) : null);
    await library();
    return;
  }
  root.append(h('p', { class: 'muted' }, section.intro, ' ', addon.monthly_usd != null ? `Este mes llevas ${usd(addon.used_usd)} de ${usd(addon.monthly_usd)}.` : `Este mes llevas ${usd(addon.used_usd)}.`));
  if (sectionKey === 'contenido' && productId === 'disenar') return designerView(root, params);
  if (productId) return productView(root, sectionKey, productId);
  return productList(root, sectionKey);
}

/**
 * La cuenta maestra enciende Contenido y Publicidad en el perfil abierto, con su tope de gasto al mes (vacío = sin tope).
 * Es el mismo complemento que cobra el servidor (PUT /api/creative/addon): pide el código si toca.
 */
function addonForm(addon) {
  const v = { cap: addon.monthly_usd != null ? String(addon.monthly_usd) : '50' };
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Activar en este perfil'),
    field('Tope de gasto al mes (USD)', h('input', { type: 'number', min: '0', step: '1', value: v.cap, oninput: (e) => { v.cap = e.target.value; } }),
      'Lo que se puede gastar en fotos y videos de este perfil cada mes. Déjalo vacío para no poner tope.'),
    h('button', { class: 'primary', onclick: async (e) => {
      const button = e.currentTarget;
      const cap = String(v.cap ?? '').trim();
      const monthly = cap === '' ? null : Number(cap);
      if (monthly !== null && (!Number.isFinite(monthly) || monthly < 0)) return toast('Escribe un tope válido en dólares, o déjalo vacío.', true);
      button.disabled = true;
      try {
        if (await run(() => api('PUT', '/api/creative/addon', { account_id: state.accountId, enabled: true, monthly_usd: monthly }), 'Contenido y Publicidad activos en este perfil')) render();
      } finally { button.disabled = false; }
    } }, 'Activar Contenido y Publicidad'));
}

/* ------------------------------ Productos ------------------------------ */

/** El producto con su recorte al día: el motor es quien sabe si ya está listo. Si no responde, lo último guardado. */
export async function withCutout(p) {
  if (!p.photos.length || p.subject_type === BUSINESS) return p;
  try {
    const c = await api('GET', withAcct(`/api/creative/products/${p.id}/cutout`));
    return { ...p, cutout_status: c.status, cutout_approved: c.status === 'approved' };
  } catch { return p; }
}
/** Hay un recorte que se puede ver (por revisar, aprobado o descartado). */
export const hasCutout = (p) => ['review', 'approved', 'rejected'].includes(p.cutout_status);

async function productList(root, sectionKey) {
  const [all, library] = await Promise.all([api('GET', withAcct('/api/creative/products')), libraryCard(sectionKey)]);
  if (!root.isConnected) return;
  const list = all.filter((p) => p.subject_type !== BUSINESS);
  const business = sectionKey === 'contenido' ? all.find((p) => p.subject_type === BUSINESS) : null;
  const grid = h('div', { class: 'cr-products' }, list.map((p) => h('a', { class: 'card cr-product', href: `#/${sectionKey}/${p.id}` },
    p.photos[0] ? h('img', { src: withAcct(p.photos[0].url), alt: '', loading: 'lazy' }) : h('span', { class: 'cr-noimg', 'aria-hidden': 'true' }, icon('image', 28)),
    h('strong', {}, p.title), p.price ? h('span', { class: 'muted' }, p.price) : null,
    h('span', { class: 'muted small' }, `${p.photos.length} ${p.photos.length === 1 ? 'foto' : 'fotos'}`))));
  if (sectionKey === 'contenido') root.append(designsCard());
  if (business) root.append(h('p', {}, h('a', { href: `#/contenido/${business.id}` }, 'Ver tus avisos y vacantes')));
  root.append(h('h2', {}, 'Tus productos'), inventoryCard(),
    list.length ? grid : h('div', { class: 'card empty' }, h('p', {}, 'Agrega tu primer producto con sus fotos para empezar.')),
    library, productForm(null, (p) => { location.hash = `#/${sectionKey}/${p.id}`; }));
}

/**
 * Trae a Contenido lo que el bot ya vende (el inventario con sus fotos), para hacer con eso fotos, videos y anuncios.
 * Traerlo otra vez actualiza nombre, precio y fotos nuevas; no gasta.
 */
function inventoryCard() {
  const bring = () => run(async () => {
    const r = await api('POST', withAcct('/api/creative/products/from-inventory'), {});
    const parts = [];
    if (r.created) parts.push(`${r.created} ${r.created === 1 ? 'producto nuevo' : 'productos nuevos'}`);
    if (r.updated) parts.push(`${r.updated} ${r.updated === 1 ? 'actualizado' : 'actualizados'}`);
    if (r.photos_added) parts.push(`${r.photos_added} ${r.photos_added === 1 ? 'foto' : 'fotos'}`);
    toast(parts.length ? `Del inventario: ${parts.join(', ')}.` : 'Tu inventario ya estaba al día en Contenido.');
    if (r.skipped?.length) toast(r.skipped.slice(0, 3).map((x) => `${x.name || 'Un concepto'}: ${x.reason}`).join(' · '), true);
    if (r.sync_errors) toast('Algunos productos se copiarán al motor en el siguiente trabajo.', true);
    render();
  });
  return h('div', { class: 'card' },
    h('p', {}, 'Usa lo que tu bot ya vende: trae los conceptos disponibles de tu inventario, con su precio y sus fotos. Si ya los trajiste, se actualizan el nombre, el precio y las fotos nuevas.'),
    h('div', { class: 'row' }, h('button', { class: 'secondary', onclick: bring }, 'Traer del inventario')));
}

/** Tipos de producto del motor (motor-creativo/config/subjects). Vacío: lo reconoce por sus fotos y su nombre. */
const SUBJECTS = [['', 'Reconocerlo automáticamente'], ['producto', 'Producto en general'], ['inmueble', 'Casa, departamento o terreno'], ['carro', 'Auto o camioneta'], ['moto', 'Motocicleta'],
  ['calzado', 'Calzado'], ['reloj', 'Reloj'], ['perfume', 'Perfume'], ['bebida', 'Bebida'], ['tecnologia', 'Tecnología']];

/** Alta o edición de un producto. El precio se escribe tal cual se muestra: el motor nunca lo inventa. */
function productForm(p, done) {
  const v = { title: p?.title || '', price: p?.price || '', price_before: p?.price_before || '', description: p?.description || '', brief: p?.brief || '', subject_type: p?.subject_type || '', copyTitle: p?.copy?.title || '', cta: p?.copy?.cta || '' };
  const input = (key, attrs = {}) => h(attrs.rows ? 'textarea' : 'input', { name: key, value: v[key], ...attrs, oninput: (e) => { v[key] = e.target.value; } });
  const save = () => run(async () => {
    const body = { title: v.title, price: v.price, price_before: v.price_before, description: v.description, brief: v.brief, subject_type: v.subject_type, copy: { title: v.copyTitle, subtitle: p?.copy?.subtitle || '', cta: v.cta } };
    const r = p ? await api('PUT', withAcct(`/api/creative/products/${p.id}`), body) : await api('POST', withAcct('/api/creative/products'), body);
    if (r.sync_error) toast(r.sync_error, true);
    done(r);
  }, p ? 'Producto guardado' : 'Producto creado');
  return h('section', { class: 'card stack', 'aria-labelledby': 'cr-product-form' },
    h('h2', { id: 'cr-product-form' }, p ? 'Datos del producto' : 'Nuevo producto'),
    field('Nombre', input('title', { required: true, maxlength: 200 })),
    h('div', { class: 'grid' },
      field('Precio, tal como lo muestras', input('price', { maxlength: 60, placeholder: '$899 MXN' }), 'Vacío = los diseños no llevan precio. Nunca se inventa uno.'),
      field('Precio antes (opcional)', input('price_before', { maxlength: 60 }))),
    field('Qué es', h('select', { name: 'subject_type', onchange: (e) => { v.subject_type = e.target.value; } },
      SUBJECTS.map(([key, label]) => h('option', { value: key, selected: v.subject_type === key }, label))),
    'Una casa, un departamento o un terreno solo usa tus fotos reales: la IA nunca lo dibuja.'),
    field('Descripción', input('description', { rows: 3, maxlength: 5000 })),
    h('div', { class: 'grid' },
      field('Título para los diseños', input('copyTitle', { maxlength: 200 })),
      field('Texto del botón', input('cta', { maxlength: 80, placeholder: 'Escríbenos por WhatsApp' }))),
    field('Cómo quieres tus fotos y videos', input('brief', { rows: 3, maxlength: 1500, placeholder: 'Ej.: estilo cálido de cocina familiar, luz de mañana, gente real de 30 a 45 años' }),
      'Se usa en todo lo que pidas de este producto, salvo que escribas otra cosa en un trabajo.'),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: save }, p ? 'Guardar' : 'Crear producto')));
}

async function productView(root, sectionKey, productId) {
  const section = SECTION[sectionKey];
  // Las ideas son de Contenido: Publicidad no las pide.
  const getIdeas = () => (sectionKey === 'contenido' ? api('GET', withAcct(`/api/creative/ideas?product_id=${productId}`)) : []);
  const [p, jobs, assets, ideas] = await Promise.all([
    api('GET', withAcct(`/api/creative/products/${productId}`)).then(withCutout),
    api('GET', withAcct(`${section.api}/jobs?product_id=${productId}`)),
    api('GET', withAcct(`${section.api}/assets?product_id=${productId}`)),
    getIdeas(),
  ]);
  if (!root.isConnected) return;
  // Los avisos y vacantes no son un producto: sin fotos, precio ni Publicidad; solo sus diseños y cómo arreglarlos.
  const business = p.subject_type === BUSINESS;
  root.querySelector('h1').textContent = business ? `${section.title} · Avisos y vacantes` : `${section.title} · ${p.title}`;
  const other = sectionKey === 'contenido' ? 'publicidad' : 'contenido';
  root.append(h('p', {}, h('a', { href: `#/${sectionKey}` }, business ? '← Volver a Contenido' : '← Todos los productos'), business ? null : [' · ', h('a', { href: `#/${other}/${p.id}` }, `Ver en ${SECTION[other].title}`)]));
  if (sectionKey === 'contenido') root.append(h('p', {}, h('a', { class: 'btn primary', href: designerUrl(business ? { base: 'aviso' } : { producto: p.id }) }, 'Pedir un diseño')));
  const form = jobForm(sectionKey, p, assets, business ? ['editar', 'traducir'] : undefined);
  let jobsEl = jobsCard(sectionKey, jobs, form);
  let galleryEl = galleryCard(sectionKey, assets, form);
  let ideasEl = ideasCard(ideas, assets, jobs, form);
  let photosEl = photosCard(p, sectionKey);
  if (business) root.append(jobsEl, galleryEl, form.el);
  else root.append(photosEl, form.el, jobsEl, ideasEl, galleryEl, productForm(p, () => render()));
  // Mientras algo trabaja se actualizan solo los trabajos y la galería: lo que la persona escribe en los formularios no se pierde.
  const seen = (js, as) => [JSON.stringify(js), JSON.stringify(as)];
  let [jobsSeen, assetsSeen] = seen(jobs, assets);
  let busy = jobs.some((j) => j.status === 'queued' || j.status === 'running');
  poll(async () => {
    if (!busy) return;
    const [js, as] = await Promise.all([api('GET', withAcct(`${section.api}/jobs?product_id=${productId}`)), api('GET', withAcct(`${section.api}/assets?product_id=${productId}`))]);
    if (!root.isConnected) return;
    busy = js.some((j) => j.status === 'queued' || j.status === 'running');
    // Terminó de recortar: aparece para aprobarlo, sin tocar lo que la persona escribe abajo.
    if (!business && !busy && js.some((j) => j.kind === 'recorte' && j.status === 'done') && JSON.stringify(js) !== jobsSeen) {
      const nextPhotos = photosCard(await withCutout(p), sectionKey);
      if (!root.isConnected) return;
      const focused = photosEl.contains(document.activeElement);
      photosEl.replaceWith(nextPhotos); photosEl = nextPhotos;
      if (focused) (photosEl.querySelector('input:not([disabled]), button') || photosEl).focus({ preventScroll: true });
      toast('Recorte listo para revisar');
    }
    form.setVideos(as);
    // Solo se redibuja lo que cambió, y los textos que la persona tenía abiertos siguen abiertos.
    const [nextJobsSeen, nextAssetsSeen] = seen(js, as);
    if (nextJobsSeen !== jobsSeen) {
      const nextJobs = jobsCard(sectionKey, js, form);
      jobsEl.replaceWith(nextJobs); jobsEl = nextJobs;
    }
    if (nextAssetsSeen !== assetsSeen) {
      const nextGallery = galleryCard(sectionKey, as, form);
      const open = new Set([...galleryEl.querySelectorAll('details[open]')].map((d) => d.dataset.asset));
      for (const d of nextGallery.querySelectorAll('details')) d.open = open.has(d.dataset.asset);
      galleryEl.replaceWith(nextGallery); galleryEl = nextGallery;
    }
    // Las ideas se guardan un momento después que sus archivos: se vuelven a pedir también cuando el trabajo termina.
    if (nextJobsSeen !== jobsSeen || nextAssetsSeen !== assetsSeen) {
      const nextIdeas = ideasCard(await getIdeas(), as, js, form);
      ideasEl.replaceWith(nextIdeas); ideasEl = nextIdeas;
    }
    [jobsSeen, assetsSeen] = [nextJobsSeen, nextAssetsSeen];
  }, 8000, root);
}

function photosCard(p, sectionKey) {
  const upload = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/heic', multiple: true, class: 'sr-only', id: 'cr-photo-input',
    onchange: (e) => run(async () => {
      for (const file of e.target.files) {
        const fd = new FormData(); fd.append('file', file);
        const r = await api('POST', withAcct(`/api/creative/products/${p.id}/photos`), fd, true);
        if (r.sync_error) toast(r.sync_error, true);
      }
      render();
    }, 'Fotos subidas') });
  const review = (approve) => run(async () => { await api('POST', withAcct(`/api/creative/products/${p.id}/cutout`), { approve }); render(); }, approve ? 'Recorte aprobado' : 'Recorte descartado');
  const cutout = hasCutout(p)
    ? h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' },
      h('img', { src: withAcct(`/api/creative/products/${p.id}/cutout/file`), alt: 'Producto recortado sin fondo', class: 'cr-thumb' }),
      p.cutout_approved ? h('span', { class: 'badge green' }, 'Recorte aprobado')
        : h('span', { class: 'row', style: 'gap:6px' },
          h('button', { class: 'small primary', onclick: () => review(true) }, 'Aprobar recorte'),
          h('button', { class: 'small secondary', onclick: () => review(false) }, 'Descartar recorte')))
    : sectionKey === 'publicidad'
      ? h('p', { class: 'muted small' }, 'Sin recorte todavía: los anuncios lo necesitan para usar tu producto real. ', h('a', { href: `#/contenido/${p.id}` }, 'Pídelo gratis en Contenido con «Recortar el producto»'), '.')
      : h('p', { class: 'muted small' }, 'Sin recorte todavía: pídelo abajo con «Recortar el producto» para que los diseños y comerciales usen tu producto real.');
  const remove = async (ph) => {
    if (await confirmAction('¿Quitar esta foto del producto?', 'Quitar')) run(async () => { await api('DELETE', withAcct(`/api/creative/products/${p.id}/photos/${ph.id}`)); render(); }, 'Foto quitada');
  };
  return h('section', { class: 'card stack', 'aria-labelledby': 'cr-photos' },
    h('h2', { id: 'cr-photos' }, 'Fotos del producto'),
    h('p', { class: 'muted small' }, 'Sube fotos reales y nítidas desde varios ángulos. Son la referencia de todo lo que se genera.'),
    h('div', { class: 'cr-photos' }, p.photos.map((ph, i) => h('figure', { class: 'cr-photo' },
      h('img', { src: withAcct(ph.url), alt: `Foto ${i + 1} de ${p.title}`, loading: 'lazy' }),
      h('button', { class: 'small secondary', 'aria-label': `Quitar la foto ${i + 1}`, onclick: () => remove(ph) }, icon('x', 14))))),
    h('div', { class: 'row', style: 'position:relative' }, upload, h('label', { class: 'btn', for: 'cr-photo-input' }, '+ Subir fotos')),
    cutout);
}

/* ------------------------------ Pedir un trabajo ------------------------------ */

export const quoteJob = (sectionKey, input) => api('POST', withAcct(`${SECTION[sectionKey].api}/estimate`), input);

/** Confirma el costo con la persona (salvo `ask: false`, para lo que no cuesta) y crea el trabajo; null = no quiso. */
export async function createJob(sectionKey, input, e, { ask = true } = {}) {
  const ok = !ask || await dialog('Confirma el trabajo', h('div', { class: 'stack' },
    h('p', {}, e.free ? 'Este trabajo no tiene costo.' : `Costo estimado: ${usd(e.usd)}. Lo máximo que puede costar, con reintentos y la corrección automática: ${usd(e.worst_usd)}.`),
    h('p', { class: 'muted small' }, 'Se aparta el máximo de tu tope y al terminar se cobra solo lo que se gastó.')), 'Crear');
  if (!ok) return null;
  return api('POST', withAcct(`${SECTION[sectionKey].api}/jobs`), { ...input, confirm_usd: e.worst_usd, idempotency_key: newKey() });
}

function jobForm(sectionKey, product, assets, kinds = kindsOf(sectionKey)) {
  const studioVideos = (list) => list.filter((a) => a.kind === 'video' && a.meta?.copy?.video_id).map((a) => [a.meta.copy.video_id, `${a.meta.copy.guion?.titulo || 'Video'} (${fmtDate(a.created_at)})`]);
  const characters = (list) => list.filter((a) => a.kind === 'image' && a.meta?.copy?.personaje).map((a) => [a.meta.copy.personaje, `${a.meta.copy.nombre || 'Personaje'} (personaje de tu marca)`]);
  const ctx = { product, videos: studioVideos(assets), characters: characters(assets) };
  const status = h('div', { role: 'status', 'aria-live': 'polite' });
  const body = h('div', { class: 'stack' });
  const groups = [...new Set(kinds.map((k) => KINDS[k].group))];
  const select = h('select', { name: 'kind', onchange: () => draw(select.value) },
    groups.map((g) => h('optgroup', { label: g }, kinds.filter((k) => KINDS[k].group === g).map((k) => h('option', { value: k }, KINDS[k].label)))));
  let current = { kind: kinds[0], values: {} };

  function draw(kind, preset = {}) {
    current = { kind, values: { ...preset } };
    select.value = kind;
    fill(status);
    fill(body, h('p', { class: 'muted small' }, KINDS[kind].help), ...KINDS[kind].fields.map((f) => control(f, current.values, ctx)));
  }

  async function quote() {
    const input = { kind: current.kind, product_id: product.id, options: KINDS[current.kind].collect(current.values) };
    return { input, e: await quoteJob(sectionKey, input) };
  }

  const estimate = () => run(async () => { fill(status, estimateBox((await quote()).e)); });
  const create = () => run(async () => {
    const { input, e } = await quote();
    fill(status, estimateBox(e));
    if (e.blocked) return;
    if (!(await createJob(sectionKey, input, e))) return;
    toast('Trabajo creado: aquí ves cuando esté listo');
    render();
  });

  draw(current.kind);
  const el = h('section', { class: 'card stack', id: 'cr-new-job', 'aria-labelledby': 'cr-new-job-title' },
    h('h2', { id: 'cr-new-job-title' }, '¿Qué quieres crear?'),
    field('Tipo de trabajo', select), body,
    h('div', { class: 'row wrap', style: 'gap:8px' }, h('button', { class: 'secondary', onclick: estimate }, 'Calcular costo'), h('button', { class: 'primary', onclick: create }, 'Crear')),
    status);
  return {
    el,
    /** Videos del estudio para elegir (cambian cuando termina un trabajo); el formulario abierto no se toca. */
    setVideos(list) { ctx.videos = studioVideos(list); ctx.characters = characters(list); },
    /** Abre el formulario con un trabajo y valores ya puestos (botones de la galería). */
    open(kind, preset) {
      if (!kinds.includes(kind)) return;
      draw(kind, preset);
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      select.focus({ preventScroll: true });
    },
  };
}

export function estimateBox(e) {
  if (e.blocked) return h('div', { class: 'banner danger' }, h('p', {}, h('strong', {}, 'No se puede crear así: '), e.blocked.message || 'revisa los datos.'));
  return h('div', { class: 'banner' },
    h('p', {}, e.free ? 'Sin costo.' : `Costo estimado ${usd(e.usd)} · máximo ${usd(e.worst_usd)}`),
    e.items?.length ? h('ul', { class: 'small' }, e.items.map((i) => h('li', {}, `${i.what}: ${usd(i.usd)}`))) : null);
}

/** Un control del formulario según su tipo; escribe en `values[f.key]`. */
function control(f, values, ctx) {
  if (values[f.key] === undefined && f.default !== undefined) values[f.key] = structuredClone(f.default);
  const set = (v) => { values[f.key] = v; };
  switch (f.type) {
    case 'select': {
      const options = typeof f.options === 'function' ? f.options(ctx) : f.options;
      return field(f.label, h('select', { name: f.key, onchange: (e) => set(e.target.value) }, options.map(([v, l]) => h('option', { value: v, selected: values[f.key] === v }, l))), f.help);
    }
    case 'number':
      return field(f.label, h('input', { type: 'number', name: f.key, min: f.min, max: f.max, value: values[f.key] ?? '', oninput: (e) => set(e.target.value === '' ? undefined : Number(e.target.value)) }), f.help);
    case 'text':
      return field(f.label, h('input', { name: f.key, maxlength: f.max, value: values[f.key] ?? '', placeholder: f.placeholder || '', oninput: (e) => set(e.target.value) }), f.help);
    case 'area':
      return field(f.label, h('textarea', { name: f.key, rows: 3, maxlength: f.max, value: values[f.key] ?? '', placeholder: f.placeholder || '', oninput: (e) => set(e.target.value) }), f.help);
    case 'check':
      return h('label', { class: 'check' }, h('input', { type: 'checkbox', name: f.key, checked: !!values[f.key], onchange: (e) => set(e.target.checked) }), f.label);
    case 'multi':
      return field(f.label, h('div', { class: 'row wrap', style: 'gap:12px' }, f.options.map(([v, l]) => h('label', { class: 'check' },
        h('input', { type: 'checkbox', name: f.key, value: v, checked: (values[f.key] || []).includes(v), onchange: (e) => set(e.target.checked ? [...(values[f.key] || []), v] : (values[f.key] || []).filter((x) => x !== v)) }), l))), f.help);
    case 'upload':
      return uploadControl(f, values, ctx);
    case 'script':
      return scriptControl(values, f.key);
    case 'cine':
      return cineControl(values, f.key);
    case 'source':
      return sourceControl(values, ctx);
    case 'gallery':
      if (!ctx.videos.length) return h('p', { class: 'banner warn small' }, 'Primero crea un video en el estudio: este trabajo parte de un video de la galería.');
      if (!values.video) values.video = ctx.videos[0][0];
      return field('Video de la galería', h('select', { name: 'video', onchange: (e) => set(e.target.value) }, ctx.videos.map(([v, l]) => h('option', { value: v, selected: values.video === v }, l))));
    default:
      return null;
  }
}

function uploadControl(f, values, ctx) {
  const note = h('span', { class: 'muted small', role: 'status' }, values[f.key] ? 'Archivo listo' : '');
  const input = h('input', { type: 'file', accept: f.accept, name: f.key, onchange: (e) => run(async () => {
    const file = e.target.files[0];
    if (!file) return;
    const fd = new FormData(); fd.append('file', file);
    const r = await api('POST', withAcct(`/api/creative/products/${ctx.product.id}/${f.endpoint}`), fd, true);
    values[f.key] = r.name;
    note.textContent = `Listo: ${file.name}`;
  }) });
  return field(f.label, h('div', { class: 'row wrap', style: 'gap:8px;align-items:center' }, input, note), f.help);
}

/** Guion de video: título, hasta 6 escenas (lo que se ve y lo que se dice) y cierre. */
function scriptControl(values, key) {
  values[key] ||= { titulo: '', escenas: [{ visual: '', voz: '' }, { visual: '', voz: '' }], cierre: '' };
  const g = values[key];
  const box = h('fieldset', { class: 'field cr-script' });
  const draw = () => fill(box,
    h('legend', {}, 'Guion'),
    h('small', {}, 'Escribe lo que se ve y lo que se dice en cada escena. Sin precios ni porcentajes: esos los pone Riverrun con los datos del producto.'),
    field('Título del guion', h('input', { value: g.titulo, maxlength: 80, oninput: (e) => { g.titulo = e.target.value; } })),
    ...g.escenas.map((s, i) => h('div', { class: 'cr-scene' },
      h('strong', {}, `Escena ${i + 1}`),
      field(`Lo que se ve en la escena ${i + 1}`, h('input', { value: s.visual, maxlength: 300, oninput: (e) => { s.visual = e.target.value; } })),
      field(`Lo que se dice en la escena ${i + 1}`, h('input', { value: s.voz, maxlength: 220, oninput: (e) => { s.voz = e.target.value; } })),
      g.escenas.length > 1 ? h('button', { class: 'small secondary', onclick: () => { g.escenas.splice(i, 1); draw(); } }, `Quitar escena ${i + 1}`) : null)),
    g.escenas.length < 6 ? h('button', { class: 'small secondary', onclick: () => { g.escenas.push({ visual: '', voz: '' }); draw(); } }, '+ Agregar escena') : null,
    field('Cierre', h('input', { value: g.cierre, maxlength: 160, oninput: (e) => { g.cierre = e.target.value; } })));
  draw();
  return box;
}

/** Controles de Cinema Studio: cada uno es opcional («Que lo elija la IA»). */
function cineControl(values, key) {
  values[key] ||= {};
  const c = values[key];
  return h('fieldset', { class: 'field' },
    h('legend', {}, 'Modo cine'),
    h('small', {}, 'Elige cómo se mueve la cámara, el lente, la luz y los colores. Lo que dejes en «Que lo elija la IA» se decide solo.'),
    h('div', { class: 'grid' }, Object.entries(CINE_CONTROLS).map(([name, def]) => field(def.label,
      h('select', { name: `cine-${name}`, onchange: (e) => { if (e.target.value) c[name] = e.target.value; else delete c[name]; } },
        h('option', { value: '' }, 'Que lo elija la IA'),
        def.values.map(([v, l]) => h('option', { value: v, selected: c[name] === v }, l)))))));
}

/** El video sobre el que se trabaja: uno de la galería, uno que sube el negocio o el comercial. */
function sourceControl(values, ctx) {
  values.fuente ||= ctx.videos.length ? 'video' : 'referencia';
  const box = h('div', { class: 'stack' });
  const draw = () => {
    const kind = values.fuente;
    if (kind === 'video' && !values.video && ctx.videos[0]) values.video = ctx.videos[0][0];
    if (kind === 'comercial' && !values.comercial) values.comercial = 'final';
    const pick = kind === 'video'
      ? (ctx.videos.length ? field('Video de la galería', h('select', { name: 'video', onchange: (e) => { values.video = e.target.value; } }, ctx.videos.map(([v, l]) => h('option', { value: v, selected: values.video === v }, l))))
        : h('p', { class: 'muted small' }, 'Todavía no hay videos del estudio de este producto.'))
      : kind === 'comercial'
        ? field('Calidad del comercial', h('select', { name: 'comercial', onchange: (e) => { values.comercial = e.target.value; } }, QUALITIES.map(([v, l]) => h('option', { value: v, selected: values.comercial === v }, l))))
        : uploadControl({ key: 'referencia', label: 'Sube el video (MP4, MOV o WebM, de 4 a 30 segundos)', accept: 'video/mp4,video/quicktime,video/webm', endpoint: 'reference-videos' }, values, ctx);
    fill(box, field('¿Sobre qué video?', h('div', { class: 'row wrap', style: 'gap:12px' }, [['video', 'Uno de la galería'], ['referencia', 'Uno que subo'], ['comercial', 'El comercial del producto']].map(([v, l]) =>
      h('label', { class: 'check' }, h('input', { type: 'radio', name: 'fuente', value: v, checked: kind === v, onchange: () => { values.fuente = v; draw(); } }), l)))), pick);
  };
  draw();
  return box;
}

/* ------------------------------ Trabajos y galería ------------------------------ */

/** Los trabajos de Publicidad se vuelven a abrir con las mismas opciones (las del formulario se llaman igual). */
const canRepeat = (sectionKey, j) => sectionKey === 'publicidad' && KINDS[j.kind]?.section === 'publicidad';

function jobsCard(sectionKey, jobs, form) {
  if (!jobs.length) return h('section', { class: 'card', 'aria-labelledby': 'cr-jobs' }, h('h2', { id: 'cr-jobs' }, 'Trabajos'), h('p', { class: 'muted' }, 'Aún no pides nada para este producto.'));
  const cancel = async (j) => {
    if (await confirmAction('¿Cancelar este trabajo? Se cobra solo lo que ya se gastó.', 'Cancelar trabajo')) run(async () => { await api('POST', withAcct(`${SECTION[sectionKey].api}/jobs/${j.id}/cancel`)); render(); }, 'Trabajo cancelado');
  };
  return h('section', { class: 'card stack', 'aria-labelledby': 'cr-jobs' }, h('h2', { id: 'cr-jobs' }, 'Trabajos'),
    h('ul', { class: 'cr-jobs' }, jobs.slice(0, 20).map((j) => {
      const [color, label] = STATUS[j.status] || ['', j.status];
      const name = KINDS[j.kind]?.label || j.kind;
      const active = j.status === 'queued' || j.status === 'running';
      return h('li', {},
        h('div', { class: 'row between wrap', style: 'gap:8px' }, h('strong', {}, name), h('span', { class: `badge ${color}` }, label)),
        h('span', { class: 'muted small' }, `${fmtDate(j.created_at)} · ${j.charged_usd != null ? `cobrado ${usd(j.charged_usd)}` : `máximo ${usd(j.worst_usd)}`}`),
        active ? h('progress', { max: 1, value: j.progress || 0, 'aria-label': `Avance de ${name}` }) : null,
        j.error ? h('p', { class: 'small', role: 'note' }, j.error.message) : null,
        active ? h('button', { class: 'small secondary', onclick: () => cancel(j) }, `Cancelar ${name}`)
          : canRepeat(sectionKey, j) ? h('button', { class: 'small secondary', 'aria-label': `Repetir con cambios: ${name}, ${fmtDate(j.created_at)}`, onclick: () => form.open(j.kind, structuredClone(j.options)) }, 'Repetir con cambios')
            : canChangeTexts(j) ? h('a', { class: 'btn small secondary', href: designerUrl({ trabajo: j.id }), 'aria-label': `Cambiar los textos: ${name}, ${fmtDate(j.created_at)}` }, 'Cambiar los textos') : null);
    })));
}

function galleryCard(sectionKey, assets, form) {
  const media = assets.filter((a) => a.kind === 'image' || a.kind === 'video');
  const files = assets.filter((a) => !['image', 'video'].includes(a.kind) && !isIdeasFile(a));
  const box = h('section', { class: 'card stack', 'aria-labelledby': 'cr-gallery' }, h('h2', { id: 'cr-gallery' }, 'Galería'));
  if (!media.length && !files.length) { box.append(h('p', { class: 'muted' }, 'Lo que crees aparece aquí.')); return box; }
  box.append(h('div', { class: 'cr-gallery' }, media.map((a) => piece(sectionKey, a, form))));
  if (files.length) box.append(h('ul', {}, files.map((a) => h('li', {}, h('a', { href: withAcct(`${a.url}?download=1`) }, adFileName(a) || `Descargar ${a.format || a.kind} (${a.kind.toUpperCase()})`)))));
  return box;
}

/** Acciones de un video del estudio: abren el formulario con ese video ya elegido. */
function videoActions(copy, form) {
  const src = { fuente: 'video', video: copy.video_id };
  const problems = copy.revision?.problemas || [];
  return [
    ['Corregir', () => form.open('video_corregir', { ...src, instruccion: problems.length ? `Arregla esto: ${problems.join('; ')}`.slice(0, 500) : '' })],
    ['Alargar', () => form.open('video_alargar', src)],
    ['Cambiar producto', () => form.open('video_cambiar_producto', src)],
    ['Copiar movimiento', () => form.open('video_mover', src)],
    ['Cambiar estilo', () => form.open('video_estilo', src)],
    copy.guion ? ['Variaciones', () => form.open('video_variaciones', { video: copy.video_id, guion: structuredClone(copy.guion) })] : null,
    copy.guion ? ['Traducir', () => form.open('video_traducir', { video: copy.video_id })] : null,
  ].filter(Boolean);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copiado'); } catch { toast('No se pudo copiar: selecciónalo y cópialo a mano', true); }
}

/** Los textos que van con el anuncio, para pegarlos en el administrador de anuncios de la red. */
function adTextsBox(id, copy, name) {
  const texts = adTexts(copy);
  if (!texts.length) return null;
  return h('details', { class: 'cr-texts', 'data-asset': id },
    h('summary', { 'aria-label': `Textos del anuncio: ${name}` }, 'Textos del anuncio'),
    h('dl', {}, texts.map((t) => h('div', {}, h('dt', {}, t.label), h('dd', {}, t.text)))),
    h('button', { class: 'small secondary', 'aria-label': `Copiar los textos: ${name}`, onclick: () => copyText(adTextBlock(texts)) }, 'Copiar los textos'));
}

function piece(sectionKey, a, form) {
  const productId = a.product_id;
  const copy = a.meta?.copy || {};
  const name = adName(a) || copy.guion?.titulo || copy.title || copy.nombre || designName(a.format) || a.format || (a.kind === 'video' ? 'Video' : 'Imagen');
  // Las versiones de un mismo formato se llaman igual: el título del anuncio las distingue para quien usa lector de pantalla.
  const label = adName(a) && copy.headline ? `${name}, ${copy.headline}` : name;
  const actions = sectionKey !== 'contenido' ? []
    : a.kind === 'video' && copy.video_id ? videoActions(copy, form)
      : a.kind === 'image' && copy.personaje ? [['Hacer un video con este personaje', () => form.open('video_presentador', { presentador: copy.personaje })]]
        : a.kind === 'image' && a.format && !copy.estudio ? [['Editar con palabras', () => form.open('editar', { pieza: a.format })]] : [];
  return h('figure', { class: 'cr-piece' },
    a.kind === 'video'
      ? h('video', { src: withAcct(a.url), controls: true, preload: 'metadata', playsinline: true, 'aria-label': label })
      : h('img', { src: withAcct(a.url), alt: label, loading: 'lazy' }),
    h('figcaption', { class: 'stack' },
      h('span', { class: 'small' }, name, a.platform && !adName(a) ? ` · ${a.platform}` : ''),
      ANGLES[copy.angulo] ? h('span', { class: 'badge' }, ANGLES[copy.angulo]) : null,
      pieceSchedule(a),
      adTextsBox(a.id, copy, label),
      pieceFidelity(a, label, `${SECTION[sectionKey].api}/assets`, () => render()),
      h('div', { class: 'row wrap', style: 'gap:6px' },
        pieceNetworkActions(a, label, `${sectionKey}/${productId}`),
        h('a', { class: 'btn small secondary', href: withAcct(`${a.url}?download=1`), download: '', 'aria-label': `Descargar ${label}` }, 'Descargar'),
        actions.map(([l, fn]) => h('button', { class: 'small secondary', onclick: fn, 'aria-label': `${l}: ${name}` }, l)))));
}
