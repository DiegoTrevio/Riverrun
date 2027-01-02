import { api, clearFieldErrors, field, fill, h, poll, run, showFieldErrors, state, toast } from './core.js';
import { icon } from './icons.js';
import { withAcct } from './session.js';
import { createJob, estimateBox, hasCutout, quoteJob, withCutout } from './creative.js';
import { BASES, BUSINESS, FIELDS, baseOf, collectTexts, missingField, sampleOf, valuesFromJob } from './creative-designs-catalog.js';

/**
 * Pedir un diseño desde Contenido: se elige una base con su muestra, se escriben los textos, se ve gratis cómo queda y
 * se crea. Lo único que cuesta es el fondo que hace Higgsfield; con el mismo fondo, cambiar los textos es gratis.
 */

export const designerUrl = (params = {}) => `#/contenido/disenar${Object.keys(params).length ? `?${new URLSearchParams(params)}` : ''}`;

/** Un trabajo que se pidió aquí se puede volver a abrir para cambiarle los textos. */
export const canChangeTexts = (job) => !!valuesFromJob(job);

/** La entrada en Contenido: las bases con su muestra, cada una abre la pantalla con esa base elegida. */
export function designsCard() {
  return h('section', { class: 'card stack', 'aria-labelledby': 'cr-designs' },
    h('div', { class: 'row between wrap', style: 'gap:8px' },
      h('div', {}, h('h2', { id: 'cr-designs', style: 'margin:0' }, 'Pide un diseño'),
        h('p', { class: 'muted', style: 'margin:4px 0 0' }, 'Elige una base, escribe tus textos y mira gratis cómo queda antes de crearlo.')),
      h('a', { class: 'btn primary', href: designerUrl() }, 'Pedir un diseño')),
    h('ul', { class: 'cr-bases' }, BASES.map((b) => h('li', {}, h('a', { class: 'cr-base', href: designerUrl({ base: b.key }) },
      h('img', { src: sampleOf(b.formats[0][0]), alt: '', loading: 'lazy', width: 360, height: 450 }), h('strong', {}, b.label))))));
}

/** Lo que se va escribiendo se guarda en esta pestaña: salir a corregir el precio o subir una foto no lo borra. */
const draftKey = () => `cr-design:${state.accountId || ''}`;
const readDraft = () => { try { return JSON.parse(sessionStorage.getItem(draftKey()) || 'null'); } catch { return null; } };
const writeDraft = (value) => { try { if (value) sessionStorage.setItem(draftKey(), JSON.stringify(value)); else sessionStorage.removeItem(draftKey()); } catch { /* sin almacenamiento */ } };

export async function designerView(root, params) {
  const jobId = params.get('trabajo');
  const [all, job] = await Promise.all([
    api('GET', withAcct('/api/creative/products')),
    jobId ? api('GET', withAcct(`/api/creative/jobs/${encodeURIComponent(jobId)}`)) : null,
  ]);
  if (!root.isConnected) return;
  const again = valuesFromJob(job);
  const products = all.filter((p) => p.subject_type !== BUSINESS);
  const draft = jobId ? null : readDraft();
  const wanted = again?.productId || params.get('producto') || draft?.product;
  const first = again?.base || baseOf(params.get('base')) || baseOf(draft?.base) || BASES[0];
  const sameBase = (formats) => formats?.filter((id) => first.formats.some(([x]) => x === id)) || [];
  const s = {
    base: first,
    formats: again?.formats || (sameBase(draft?.formats).length ? sameBase(draft.formats) : [first.formats[0][0]]),
    product: products.find((p) => p.id === wanted) || products[0] || null,
    business: all.find((p) => p.subject_type === BUSINESS) || null,
    texts: again?.texts || draft?.texts || {}, withPrice: again?.withPrice ?? draft?.withPrice ?? true, brief: again?.brief || draft?.brief || '',
    // Cada base tiene su propia lista de datos (los de una ficha técnica no son los de una vacante).
    rows: again ? { [first.key]: again.texts.datos } : draft?.rows || {},
    revision: 0, cutting: null,
  };
  const status = h('div', { role: 'status', 'aria-live': 'polite' });
  const result = h('div', { class: 'stack' });
  const pickerBox = h('div', {});
  const cutBox = h('div', { class: 'stack' });
  const announcer = h('p', { class: 'sr-only', role: 'status' });
  const textBox = h('div', { class: 'stack' });
  const formatBox = h('div', { class: 'stack' });

  /** Algo cambió: lo que se vio o se cotizó ya no corresponde. */
  const stale = () => {
    s.revision++;
    fill(status); fill(result);
    if (!jobId) writeDraft({ base: s.base.key, formats: s.formats, product: s.product?.id, texts: { ...s.texts, datos: undefined }, rows: s.rows, withPrice: s.withPrice, brief: s.brief });
  };
  /** Lo que se pidió ya no es lo que dice la pantalla (cambió algo, o la persona se fue) mientras llegaba la respuesta. */
  const outdated = (revision) => revision !== s.revision || !root.isConnected;

  /** Cómo va el recorte del producto elegido: lo sabe el motor, y puede haber uno haciéndose. */
  const checkProduct = async () => {
    const p = s.product;
    if (!p?.photos.length) return;
    const [fresh, jobs] = await Promise.all([withCutout(p), api('GET', withAcct(`/api/creative/jobs?product_id=${p.id}`))]);
    if (!root.isConnected || s.product?.id !== p.id) return;
    const cuts = jobs.filter((j) => j.kind === 'recorte');
    const open = cuts.find((j) => ['queued', 'running'].includes(j.status));
    const was = s.cutting;
    const changed = fresh.cutout_status !== p.cutout_status || (open?.id || null) !== was;
    replaceProduct(s, products, fresh);
    s.cutting = open?.id || null;
    s.cutError = !open && cuts[0]?.status === 'error' ? cuts[0].error?.message || '' : '';
    if (changed || s.cutError) drawCut();
    if (was && !s.cutting) announcer.textContent = s.cutError ? 'No se pudo recortar el producto.' : 'El recorte está listo para que lo revises.';
  };
  const drawCut = () => {
    const focused = cutBox.contains(document.activeElement);
    fill(cutBox, s.base.product && s.product ? cutoutStep(s, products, { redraw: drawCut, say: (text) => { announcer.textContent = text; } }) : null);
    // El botón que se acaba de usar desaparece: el foco sigue en este paso y no se va al inicio de la página.
    if (focused) { cutBox.tabIndex = -1; (cutBox.querySelector('button, a') || cutBox).focus({ preventScroll: true }); }
  };
  const drawProduct = () => {
    fill(pickerBox, s.base.product ? productPicker(s, products, () => { stale(); drawCut(); drawTexts(); return run(checkProduct); })
      : h('p', { class: 'muted' }, 'Esta base no lleva producto: solo tus textos, tu logo y un fondo limpio.'));
    drawCut();
  };
  const drawTexts = () => fill(textBox, ...textStep(s, stale));
  const drawFormats = () => fill(formatBox, ...formatStep(s, stale));

  const pickBase = (base) => {
    s.base = base;
    s.formats = [base.formats[0][0]];
    drawProduct(); drawTexts(); drawFormats(); stale();
  };

  /** Lo que falta elegir antes de los textos; el motor revisa además que todo quepa y se pueda leer. */
  const problem = () => {
    if (s.base.product && !s.product) return 'Agrega primero un producto con sus fotos en Contenido.';
    if (!s.formats.length) return 'Elige al menos un formato.';
    if (s.base.price === 'needed' && !s.product.price) return 'Esta base necesita el precio: escríbelo en los datos del producto.';
    return '';
  };
  const warn = (message) => fill(status, h('div', { class: 'banner danger' }, h('p', {}, message)));
  /** ¿Está todo? Si falta un texto, el aviso va junto a su campo y el foco ahí. */
  const ready = () => {
    clearFieldErrors(textBox);
    const [key, message] = missingField(s.base, s.texts) || [];
    const text = problem() || (key && showFieldErrors(textBox, [`${key}: ${message}`]).length ? message : '');
    if (text) warn(text); else if (key) fill(status);
    return !text && !key;
  };
  /** «Mi negocio» se crea una sola vez aunque se pida dos veces seguidas. */
  let creating = null;
  const business = async () => {
    if (s.business) return s.business;
    creating ||= api('POST', withAcct('/api/creative/products'), { title: 'Mi negocio', subject_type: BUSINESS });
    try { return (s.business = await creating); } finally { creating = null; }
  };
  const withPrice = () => s.base.price === 'needed' || (s.base.price === 'optional' && s.withPrice);

  /** Uno a la vez. No se usa `disabled`, que le quita el foco al botón a quien usa teclado. */
  const buttons = [];
  const working = (fn) => async () => {
    if (buttons[0].getAttribute('aria-disabled') === 'true') return;
    buttons.forEach((b) => b.setAttribute('aria-disabled', 'true'));
    try { await run(fn); } finally { buttons.forEach((b) => b.removeAttribute('aria-disabled')); }
  };
  const waiting = (text) => { fill(status, h('p', { class: 'muted' }, text)); fill(result); };

  const preview = working(async () => {
    if (!ready()) return;
    const { revision, base, formats } = s;
    const body = { textos: collectTexts(base, s.texts), con_precio: withPrice() };
    waiting('Preparando la vista previa…');
    try {
      const p = base.product ? s.product : await business();
      const made = [];
      for (const template of formats) {
        if (outdated(revision)) return;
        made.push({ template, ...(await api('POST', withAcct(`/api/creative/products/${p.id}/design-preview`), { plantilla: template, ...body })) });
      }
      if (outdated(revision)) return;
      const problems = [...new Set(made.map((m) => m.problem).filter(Boolean))];
      if (problems.length) warn(problems.join(' ')); else fill(status, h('p', { class: 'banner' }, 'Así quedan tus textos. No se cobró nada.'));
      fill(result, previewBox(base, made));
    } catch (e) { if (!outdated(revision)) fill(status); throw e; }
  });

  const create = working(async () => {
    if (!ready()) return;
    const { revision, base } = s;
    const options = { plantillas: s.formats, textos: collectTexts(base, s.texts), ...(withPrice() ? {} : { con_precio: false }),
      ...(s.brief.trim() ? { brief: s.brief.trim() } : {}), estilo_visual: 'realista' };
    fill(status, h('p', { class: 'muted' }, 'Calculando el costo…'));
    try {
      const p = base.product ? s.product : await business();
      const input = { kind: 'disenos', product_id: p.id, options };
      const e = await quoteJob('contenido', input);
      if (outdated(revision)) { if (root.isConnected) warn('Cambiaste algo mientras se calculaba el costo. Revisa y pulsa otra vez «Crear diseño».'); return; }
      fill(status, estimateBox(e));
      if (e.blocked) return;
      if (!(await createJob('contenido', input, e))) return;
      if (!jobId) writeDraft(null);
      toast('Diseño en camino: aquí ves cuando esté listo');
      location.hash = `#/contenido/${p.id}`;
    } catch (e) { fill(status); throw e; }
  });
  buttons.push(h('button', { class: 'secondary', onclick: preview }, 'Ver cómo queda (gratis)'), h('button', { class: 'primary', onclick: create }, 'Crear diseño'));

  drawProduct(); drawTexts(); drawFormats();
  root.append(
    h('p', {}, h('a', { href: '#/contenido' }, '← Volver a Contenido')),
    h('h2', { class: 'cr-designer-title' }, again ? 'Cambiar los textos del diseño' : 'Pedir un diseño'),
    h('div', { class: 'card stack' },
      h('fieldset', { class: 'cr-step' }, h('legend', {}, '1. Elige una base'),
        h('div', { class: 'cr-bases' }, BASES.map((b) => h('label', { class: 'cr-base' },
          h('img', { src: sampleOf(b.formats[0][0]), alt: '', width: 360, height: 450 }),
          h('span', { class: 'cr-base-name' }, h('input', { type: 'radio', name: 'base', value: b.key, checked: b === s.base, 'aria-labelledby': `cr-base-${b.key}`, 'aria-describedby': `cr-use-${b.key}`, onchange: () => pickBase(b) }), h('strong', { id: `cr-base-${b.key}` }, b.label)),
          h('span', { class: 'muted small', id: `cr-use-${b.key}` }, b.use))))),
      step('cr-step-product', '2. Producto', h('div', { class: 'stack' }, pickerBox, cutBox)),
      step('cr-step-texts', '3. Escribe los textos', textBox),
      step('cr-step-formats', '4. Formato y fondo', formatBox),
      h('div', { class: 'row wrap', style: 'gap:8px' }, buttons),
      status, result, announcer));
  run(checkProduct);   // sin esperarlo: la pantalla ya se puede usar
  // Mientras se recorta el producto, se revisa si ya está listo.
  poll(async () => { if (s.cutting) await checkProduct(); }, 4000, root);
}

const step = (id, title, body) => h('section', { class: 'cr-step', 'aria-labelledby': id }, h('h3', { id }, title), body);

function replaceProduct(s, products, fresh) {
  products.splice(products.findIndex((p) => p.id === fresh.id), 1, fresh);
  if (s.product?.id === fresh.id) s.product = fresh;   // mientras llegaba, la persona pudo elegir otro
}

/* ------------------------------ Producto y su recorte ------------------------------ */

function productPicker(s, products, onPick) {
  if (!products.length) return h('p', { class: 'banner warn' }, 'Esta base usa la foto real de un producto y todavía no tienes ninguno. ', h('a', { href: '#/contenido' }, 'Agrega tu primer producto'), ' o elige «Aviso o evento» o «Vacante», que no llevan producto.');
  return field('¿De qué producto?', h('select', { name: 'producto', onchange: (e) => { s.product = products.find((x) => x.id === e.target.value); s.cutting = null; s.cutError = ''; onPick(); } },
    products.map((x) => h('option', { value: x.id, selected: x.id === s.product.id }, x.price ? `${x.title} (${x.price})` : x.title))));
}

/** El producto sale de tu foto real, sin fondo: aquí mismo se recorta gratis y se aprueba. */
function cutoutStep(s, products, { redraw, say }) {
  const p = s.product;
  const chosen = () => s.product?.id === p.id;
  if (!p.photos.length) return h('p', { class: 'banner warn' }, 'Este producto no tiene fotos. ', h('a', { href: `#/contenido/${p.id}` }, 'Sube al menos una'), ' para usarlo en el diseño.');
  if (p.subject_type === 'inmueble') return h('p', { class: 'muted small' }, 'El diseño lleva tu foto tal cual: la IA nunca dibuja una propiedad.');
  if (p.cutout_approved) return h('p', { class: 'small' }, h('span', { class: 'badge green' }, 'Producto listo'), ' Sale tu producto real, recortado de tu foto.');
  if (s.cutting) {
    return h('p', { class: 'muted' }, 'Recortando tu producto… puede tardar un par de minutos. Mientras, escribe los textos.');
  }
  const review = (approve) => run(async () => {
    await api('POST', withAcct(`/api/creative/products/${p.id}/cutout`), { approve });
    replaceProduct(s, products, await api('GET', withAcct(`/api/creative/products/${p.id}`)));
    if (chosen()) redraw();
  }, approve ? 'Recorte aprobado' : 'Recorte descartado');
  if (p.cutout_status === 'review') {
    return h('div', { class: 'row wrap', style: 'gap:12px;align-items:center' },
      h('img', { src: withAcct(`/api/creative/products/${p.id}/cutout/file`), alt: 'Producto recortado sin fondo', class: 'cr-thumb' }),
      h('div', { class: 'stack' }, h('p', { style: 'margin:0' }, '¿Tu producto quedó bien recortado?'),
        h('div', { class: 'row', style: 'gap:6px' },
          h('button', { class: 'small primary', onclick: () => review(true) }, 'Aprobar recorte'),
          h('button', { class: 'small secondary', onclick: () => review(false) }, 'Descartar recorte'))));
  }
  const cut = () => run(async () => {
    const input = { kind: 'recorte', product_id: p.id, options: { forzar: hasCutout(p) } };
    const e = await quoteJob('contenido', input);
    if (e.blocked) return toast(e.blocked.message, true);
    const job = await createJob('contenido', input, e, { ask: !e.free });
    if (!job || !chosen()) return;
    s.cutting = job.id; s.cutError = '';
    redraw();
    say('Recortando tu producto…');
  });
  return h('div', { class: 'banner warn' }, s.cutError ? h('p', {}, h('strong', {}, 'No se pudo recortar: '), s.cutError) : null,
    h('p', {}, p.cutout_status === 'error' || p.cutout_status === 'rejected'
      ? 'El recorte anterior no sirvió. Vuelve a intentarlo, o sube una foto más clara en los datos del producto.'
      : 'Falta quitarle el fondo a tu foto para usar tu producto real. Es gratis y se hace una sola vez.'),
    h('button', { class: 'small secondary', onclick: cut }, icon('wand', 16), 'Recortar el producto'));
}

/* ------------------------------ Textos ------------------------------ */

function textStep(s, changed) {
  const { base } = s;
  const set = (key, v) => { s.texts[key] = v; changed(); };
  const parts = base.fields.map((key) => {
    const f = FIELDS[key];
    if (f.type === 'datos') return rowsControl(s, changed);
    if (f.type === 'beneficios') return benefitsControl(s, changed);
    const name = base.labels?.[key] || f.label;
    const label = base.required.includes(key) ? name : `${name} (opcional)`;
    const attrs = { name: key, maxlength: f.max, value: s.texts[key] || '', placeholder: base.hints?.[key] || f.placeholder || '', required: base.required.includes(key), oninput: (e) => set(key, e.target.value) };
    return field(label, f.max > 100 ? h('textarea', { ...attrs, rows: 2 }) : h('input', attrs), key === 'etiqueta' ? `Si la dejas vacía dice «${base.hints.etiqueta}».` : f.help);
  });
  return [h('p', { class: 'muted small' }, 'Salen tal como los escribas. Lo opcional que dejes vacío no aparece.'), ...parts, priceNote(s, changed)];
}

function priceNote(s, changed) {
  const { base, product: p } = s;
  if (base.price === 'hidden' || !p) return null;
  const edit = h('a', { href: `#/contenido/${p.id}` }, 'Cambiar el precio en los datos del producto');
  if (!p.price && base.price === 'needed') return h('p', { class: 'banner warn' }, 'Una oferta necesita el precio y este producto no lo tiene. ', edit, '.');
  if (!p.price) return h('p', { class: 'muted small' }, 'Este producto no tiene precio, así que no aparece ninguno. ', edit, '.');
  const shown = h('p', { class: 'muted small' }, base.price === 'needed' && p.price_before ? `Precio del producto: ${p.price}, antes ${p.price_before}. ` : `Precio del producto: ${p.price}. `, edit, '.');
  if (base.price === 'needed') return shown;
  return h('div', {}, h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'con_precio', checked: s.withPrice, onchange: (e) => { s.withPrice = e.target.checked; changed(); } }), 'Mostrar el precio'), shown);
}

/** Lista de datos (sueldo, horario, medidas…): nombre y valor. */
function rowsControl(s, changed) {
  const max = FIELDS.datos.maxRows;
  const rows = (s.rows[s.base.key]?.length ? s.rows[s.base.key] : (s.base.rows || ['']).map((label) => ({ label, value: '' })));
  s.rows[s.base.key] = rows; s.texts.datos = rows;
  const box = h('fieldset', { class: 'field cr-rows', 'aria-describedby': 'cr-rows-help' });
  const input = (r, key, label, maxlength) => h('input', { 'aria-label': label, 'data-field': key === 'value' ? 'datos' : null, placeholder: key === 'label' ? 'Dato' : 'Valor', value: r[key], maxlength, oninput: (e) => { r[key] = e.target.value; changed(); } });
  const draw = (focus) => {
    fill(box, h('legend', {}, 'Datos'), h('small', { id: 'cr-rows-help' }, `Hasta ${max}. Los que dejes sin valor no aparecen.`),
      ...rows.map((r, i) => h('div', { class: 'cr-row' },
        input(r, 'label', `Nombre del dato ${i + 1}`, 40), input(r, 'value', `Valor del dato ${i + 1}`, 60),
        h('button', { class: 'small secondary', 'aria-label': `Quitar el dato ${i + 1}`, disabled: rows.length === 1, onclick: () => { rows.splice(i, 1); changed(); draw(Math.max(0, i - 1)); } }, icon('x', 14)))),
      rows.length < max ? h('button', { class: 'small secondary', onclick: () => { rows.push({ label: '', value: '' }); draw(rows.length - 1); } }, '+ Agregar dato') : null);
    if (focus !== undefined) box.querySelectorAll('.cr-row')[focus]?.querySelector('input')?.focus();
  };
  draw();
  return box;
}

function benefitsControl(s, changed) {
  const n = FIELDS.beneficios.rows;
  const list = Array.from({ length: n }, (_, i) => ({ titulo: '', texto: '', ...s.texts.beneficios?.[i] }));
  s.texts.beneficios = list;
  const input = (b, key, max, placeholder) => h('input', { value: b[key], maxlength: max, placeholder, 'data-field': key === 'titulo' && !b.titulo ? 'beneficios' : null,
    oninput: (e) => { b[key] = e.target.value; if (key === 'titulo') e.target.dataset.field = b.titulo.trim() ? '' : 'beneficios'; changed(); } });
  return h('div', {}, list.map((b, i) => h('div', { class: 'grid' },
    field(`Beneficio ${i + 1}`, input(b, 'titulo', 60, 'Ej.: Dura todo el día')),
    field(`Explicación del beneficio ${i + 1} (opcional)`, input(b, 'texto', 120, '')))));
}

/* ------------------------------ Formato, fondo y vista previa ------------------------------ */

function formatStep(s, changed) {
  const { base } = s;
  return [
    base.formats.length > 1
      ? h('fieldset', { class: 'field', 'aria-describedby': 'cr-formats-help' }, h('legend', {}, 'Formatos'), h('div', { class: 'row wrap', style: 'gap:12px' }, base.formats.map(([id, label]) => h('label', { class: 'check' },
        h('input', { type: 'checkbox', name: 'formato', value: id, checked: s.formats.includes(id), onchange: (e) => { s.formats = base.formats.map(([x]) => x).filter((x) => (x === id ? e.target.checked : s.formats.includes(x))); changed(); } }), label))),
        h('small', { id: 'cr-formats-help' }, 'Cada formato lleva su propio fondo.'))
      : h('p', { class: 'muted small' }, `Formato: ${base.formats[0][1]}.`),
    field('Cómo quieres el fondo (opcional)', h('textarea', { name: 'brief', rows: 2, maxlength: 1500, value: s.brief, placeholder: base.product ? 'Ej.: mesa de madera clara con luz de mañana' : 'Ej.: oficina moderna y luminosa', oninput: (e) => { s.brief = e.target.value; changed(); } }),
      'Describe solo el lugar y la luz. Las letras no las hace la IA. Si no cambias el fondo, cambiar los textos después es gratis.'),
  ];
}

function previewBox(base, made) {
  const label = (id) => base.formats.find(([x]) => x === id)?.[1] || id;
  return h('section', { class: 'stack', 'aria-labelledby': 'cr-preview' },
    h('h3', { id: 'cr-preview' }, 'Vista previa'),
    made.some((m) => m.sample_background) ? h('p', { class: 'muted small' }, 'El fondo es de muestra: el tuyo se hace al crear el diseño.') : null,
    h('div', { class: 'cr-previews' }, made.flatMap((m) => m.images.map((data, i) => h('figure', {},
      h('img', { src: `data:image/jpeg;base64,${data}`, alt: m.images.length > 1 ? `Vista previa, lámina ${i + 1}` : `Vista previa, ${label(m.template)}` }),
      h('figcaption', { class: 'muted small' }, m.images.length > 1 ? `Lámina ${i + 1}` : label(m.template)))))));
}
