import { needAccount } from './admin.js';
import { api, area, check, confirmAction, debounce, dialog, field, fill, fmtDate, h, run, select, settingsSection, state, text, toast, named, LOCALE } from './core.js';
import { render } from './main.js';
import { accountLabel, isAdmin, isSuper, withAcct } from './session.js';

/* ============================== Cotizaciones ============================== */

const TABS = [['precios', 'Lista de precios'], ['calculadoras', 'Calculadoras'], ['formatos', 'Formatos'], ['historial', 'Cotizaciones'], ['ajustes', 'Ajustes']];

export const PRICE_MODE = { exact: 'Precio exacto', from: 'Desde (precio mínimo)', range: 'Rango (mínimo a máximo)', tbd: 'Por confirmar (sin precio)' };
/** Inventario (casas, autos u otras unidades): lo apartado o vendido deja de ofrecerse en el chat. */
const AVAILABILITY = { available: ['green', 'Disponible'], reserved: ['orange', 'Apartada'], sold: ['', 'Vendida'] };
const MAX_PHOTOS = 20;
const IVA_MODE = { plus: 'Se suma el IVA', included: 'El precio ya incluye IVA', exempt: 'Exento de IVA' };
export const KIND = { approximate: ['orange', 'Aproximada'], final: ['green', 'Final'] };
export const STATUS = {
  draft: ['', 'En preparación'], pending_approval: ['orange', 'Por aprobar'], approved: ['green', 'Aprobada'], sent: ['green', 'Enviada'], accepted: ['green', 'Aceptada por el cliente'],
  rejected: ['red', 'Rechazada'], expired: ['', 'Vencida'], failed: ['red', 'Con error'],
};

const moneyFormats = new Map();
export function money(cents, currency = 'MXN') {
  if (cents === null || cents === undefined) return '';
  if (!moneyFormats.has(currency)) moneyFormats.set(currency, new Intl.NumberFormat(LOCALE, { style: 'currency', currency, minimumFractionDigits: 2 }));
  return moneyFormats.get(currency).format(cents / 100);
}

/** Precio sin IVA de un precio con IVA incluido, al centavo (igual que el servidor, `unitBeforeIva`). */
function beforeIva(cents, mode, rate) {
  const bp = BigInt(Math.round(rate * 10000));
  if (mode !== 'included' || bp === 0n) return cents;
  return Number((BigInt(cents) * 10000n + (10000n + bp) / 2n) / (10000n + bp));
}

/**
 * Precio de un concepto. En la lista, tal como lo fijó el negocio; en una cotización (`rate`), antes de IVA como el
 * importe, para que cantidad × precio = importe también con «IVA incluido».
 */
export function unitPrice(i, currency, rate) {
  const m = (c) => money(rate === undefined ? c : beforeIva(c, i.iva_mode, rate), currency);
  if (i.price_mode === 'tbd') return 'Por confirmar';
  if (i.price_mode === 'from') return `desde ${m(i.price_min)}`;
  if (i.price_mode === 'range') return `${m(i.price_min)} a ${m(i.price_max)}`;
  return m(i.price_min);
}

/** Total de una cotización: exacto, rango, «desde» y si quedan conceptos por confirmar. */
export function totalText(q) {
  const c = q.currency;
  let s = q.open_ended ? `desde ${money(q.total_min, c)}` : q.total_min === q.total_max ? money(q.total_min, c) : `${money(q.total_min, c)} a ${money(q.total_max, c)}`;
  if (q.has_tbd) s = q.total_max === 0 ? 'Por confirmar' : `${s} + por confirmar`;
  return s;
}

export function lineAmount(l, c) {
  if (l.price_mode === 'tbd') return 'Por confirmar';
  if (l.price_mode === 'from') return `desde ${money(l.amount_min, c)}`;
  return l.amount_min === l.amount_max ? money(l.amount_min, c) : `${money(l.amount_min, c)} a ${money(l.amount_max, c)}`;
}

export const badge = ([color, label]) => h('span', { class: `badge ${color}` }, label);
const toCents = (v) => (v === '' || v === null || v === undefined ? null : Math.round(Number(v) * 100));
const toPesos = (c) => (c === null || c === undefined ? '' : String(c / 100));

export async function viewQuotes(root, tab = 'precios', params = new URLSearchParams()) {
  root.append(
    h('h1', {}, 'Cotizaciones'),
    h('nav', { class: 'tabs', 'aria-label': 'Secciones de cotizaciones' }, TABS.map(([k, l]) => h('a', { href: `#/cotizaciones/${k}`, class: k === tab ? 'active' : '', 'aria-current': k === tab ? 'page' : null }, l))),
  );
  if (needAccount(root)) return;
  const body = h('div');
  root.append(body);
  if (tab === 'ajustes') return viewSettings(body);
  if (tab === 'formatos') return viewTemplates(body);
  if (tab === 'calculadoras') return params.get('id') ? viewCalculator(body, params.get('id')) : viewCalculators(body);
  if (tab === 'historial') return params.get('id') === 'new' ? newQuote(body, params.get('conversation')) : params.get('id') ? viewQuote(body, params.get('id')) : listQuotes(body, params);
  return viewPrices(body, params.get('id'));
}

/* ------------------------------ Lista de precios ------------------------------ */

async function viewPrices(root, editId) {
  const [items, settings] = await Promise.all([api('GET', withAcct('/api/price-items')), api('GET', withAcct('/api/quote-settings'))]);
  root.append(h('div', { class: 'page-intro' },
    h('p', { class: 'muted' },
      'Lo que el asistente puede cotizar. Usa precio exacto si lo sabes; «desde», rango o «por confirmar» si depende de los detalles (sale como APROXIMADA). ',
      'Los totales salen siempre de esta lista.'),
    h('div', { class: 'row' },
      h('a', { class: 'btn primary', href: '#/cotizaciones/precios?id=new' }, '+ Nuevo concepto'),
      h('a', { class: 'btn', href: withAcct('/api/price-items/export.csv'), download: 'lista-de-precios.csv' }, 'Bajar CSV'),
      csvUpload(root))));
  if (editId) {
    const existing = editId === 'new' ? null : items.find((i) => i.id === editId);
    if (editId !== 'new' && !existing) throw new Error('Concepto no encontrado');
    root.append(priceForm(existing, settings));
  }
  const open = (i) => (location.hash = `#/cotizaciones/precios?id=${i.id}`);
  // Los precios del cotizador se distinguen por familia y atributos (producto, altura, escalón…).
  const forWhat = (i) => [i.family, ...Object.entries(i.attributes || {}).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join(' · ');
  const withAttrs = items.some((i) => forWhat(i));
  const hasInventory = (i) => i.status !== 'available' || i.location || i.listing_url || i.photos?.length;
  const withInventory = items.some(hasInventory);
  root.append(h('div', { class: 'card' }, items.length
    ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Concepto'), withAttrs ? h('th', {}, 'Para') : null, h('th', {}, 'Clave'), h('th', {}, 'Precio'), h('th', {}, 'IVA'), withInventory ? h('th', {}, 'Disponibilidad') : null, h('th', {}, 'Estado'))),
        h('tbody', {}, items.map((i) => h('tr', { class: 'click', tabindex: '0', onclick: () => open(i), onkeydown: (e) => { if (e.key === 'Enter') open(i); } },
          h('td', {}, h('strong', {}, i.name), i.description ? h('div', { class: 'small muted' }, i.description) : null, i.calculator_id ? h('div', { class: 'small muted' }, 'Del cotizador') : null),
          withAttrs ? h('td', { class: 'small muted' }, forWhat(i) || '—') : null,
          h('td', { class: 'small' }, i.code),
          h('td', {}, unitPrice(i, settings.currency), h('span', { class: 'small muted' }, ` / ${i.unit}`)),
          h('td', { class: 'small' }, IVA_MODE[i.iva_mode]),
          withInventory ? h('td', {}, badge(AVAILABILITY[i.status] || AVAILABILITY.available),
            i.location ? h('div', { class: 'small muted' }, i.location) : null,
            i.photos?.length ? h('div', { class: 'small muted' }, i.photos.length === 1 ? '1 foto' : `${i.photos.length} fotos`) : null) : null,
          h('td', {}, i.active ? badge(['green', 'Activo']) : badge(['', 'Inactivo'])))))))
    // Sin conceptos: la lista vacía enseña cómo se ve cada tipo de precio (ejemplos, en gris y marcados como tales).
    : [h('p', { style: 'margin-top:0' }, h('strong', {}, 'Aún no hay conceptos. '), 'Agrega los servicios o productos que cotizas; así se verá tu lista:'),
      h('table', { class: 'example-table' },
        h('caption', { class: 'sr-only' }, 'Ejemplos de conceptos'),
        h('thead', {}, h('tr', {}, h('th', {}, 'Concepto (ejemplo)'), h('th', {}, 'Precio'), h('th', {}, 'Cómo sale en la cotización'))),
        h('tbody', {}, [
          ['Servicio con precio fijo', '$500.00 / servicio', 'Exacta'],
          ['Paquete que depende de los detalles', 'desde $1,200.00 / paquete', 'Aproximada'],
          ['Trabajo con precio variable', '$800.00 – $1,500.00 / trabajo', 'Aproximada'],
          ['Algo que hay que revisar antes', 'Por confirmar', 'Aproximada'],
        ].map(([name, price, kind]) => h('tr', {}, h('td', {}, name), h('td', {}, price), h('td', {}, kind)))))]));
}

function priceForm(existing, settings) {
  const m = existing
    ? { ...existing, min: toPesos(existing.price_min), max: toPesos(existing.price_max) }
    : { code: '', name: '', description: '', unit: 'servicio', price_mode: 'exact', min: '', max: '', iva_mode: settings.prices_include_iva ? 'included' : 'plus', active: true, sort: 0, status: 'available', location: '', listing_url: '' };
  const cur = settings.currency;
  const amount = (key) => text(m, key, { type: 'number', min: 0, step: '0.01', inputmode: 'decimal', required: true });
  const prices = h('div', { class: 'row' });
  const drawPrices = () => fill(prices,
    m.price_mode === 'tbd' ? h('p', { class: 'small muted' }, 'Sin precio: la cotización dirá «Por confirmar» en este concepto.')
      : m.price_mode === 'range' ? [field(`Mínimo (${cur})`, amount('min')), field(`Máximo (${cur})`, amount('max'))]
      : field(m.price_mode === 'from' ? `Desde (${cur})` : `Precio (${cur})`, amount('min')));
  drawPrices();
  const save = () => run(async () => {
    const body = {
      code: m.code.trim() || slug(m.name), name: m.name, description: m.description, unit: m.unit, price_mode: m.price_mode,
      price_min: m.price_mode === 'tbd' ? null : toCents(m.min), price_max: m.price_mode === 'range' ? toCents(m.max) : null,
      iva_mode: m.iva_mode, active: m.active, sort: Number(m.sort) || 0,
      status: m.status || 'available', location: (m.location || '').trim(), listing_url: (m.listing_url || '').trim(),
    };
    if (existing) await api('PUT', `/api/price-items/${existing.id}`, body);
    else await api('POST', withAcct('/api/price-items'), body);
    location.hash = '#/cotizaciones/precios';
  }, 'Concepto guardado');
  const remove = async () => {
    if (!(await confirmAction(`¿Eliminar «${existing.name}»? Las cotizaciones ya hechas no cambian.`))) return;
    await run(async () => { await api('DELETE', `/api/price-items/${existing.id}`); location.hash = '#/cotizaciones/precios'; render(); }, 'Concepto eliminado');
  };
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, existing ? `Editar: ${existing.name}` : 'Nuevo concepto'),
    h('div', { class: 'row' },
      field('Nombre', text(m, 'name', { required: true, maxlength: 200, placeholder: 'Renta de salón' })),
      field('Unidad', text(m, 'unit', { maxlength: 40, placeholder: 'servicio, pieza, hora, persona' }), 'Cómo se cuenta: «80 personas», «3 horas».')),
    h('div', { class: 'row' },
      field('Tipo de precio', select(m, 'price_mode', Object.entries(PRICE_MODE), drawPrices)),
      field('IVA', select(m, 'iva_mode', Object.entries(IVA_MODE)))),
    prices,
    h('details', { style: 'margin:12px 0', open: existing && (existing.description || !existing.active) ? true : null },
      h('summary', { style: 'cursor:pointer;min-height:32px' }, h('strong', {}, 'Más detalles (opcional)')),
      field('Descripción (opcional)', area(m, 'description', { maxlength: 1000 }), 'Aparece en la cotización debajo del concepto.'),
      field('Clave', text(m, 'code', { maxlength: 40, placeholder: 'SALON' }), 'Se genera sola si la dejas vacía.'),
      check(m, 'active', 'Activo (el asistente puede cotizarlo)')),
    inventorySection(m, existing),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: save }, 'Guardar concepto'),
      h('a', { class: 'btn', href: '#/cotizaciones/precios' }, 'Cancelar'),
      existing ? h('button', { class: 'danger', onclick: remove }, 'Eliminar') : null));
}

/**
 * Datos de inventario de una unidad (casa, auto): disponibilidad, ubicación, enlace y fotos reales. Plegado salvo que
 * la unidad ya tenga alguno, para no estorbar a quien solo cotiza servicios.
 */
function inventorySection(m, existing) {
  const used = m.status !== 'available' || m.location || m.listing_url || existing?.photos?.length;
  return h('details', { style: 'margin:12px 0', open: used ? true : null },
    h('summary', { style: 'cursor:pointer;min-height:32px' }, h('strong', {}, 'Inventario (casas, autos u otras unidades)')),
    h('p', { class: 'small muted' }, 'Si es una unidad única, marca si sigue disponible. Lo apartado o vendido deja de ofrecerse en el chat.'),
    h('div', { class: 'row' },
      field('Disponibilidad', select(m, 'status', Object.entries(AVAILABILITY).map(([k, [, label]]) => [k, label]))),
      field('Ubicación (opcional)', text(m, 'location', { maxlength: 200, placeholder: 'Colonia, ciudad o sucursal' }))),
    field('Enlace de la ficha o anuncio (opcional)', text(m, 'listing_url', { type: 'url', maxlength: 500, placeholder: 'https://' }), 'Debe empezar con https://'),
    existing ? photosEditor(existing) : h('p', { class: 'small muted' }, 'Guarda el concepto para agregarle fotos.'));
}

/** Fotos reales de la unidad: se suben como archivos de la cuenta y se guardan en el orden de la lista. */
function photosEditor(item) {
  let photos = [...(item.photos || [])];
  let files = [];
  const list = h('ul', { style: 'list-style:none;padding:0;margin:0 0 8px' });
  let busy = false;
  // Un cambio a la vez: así dos clics rápidos no reordenan sobre una lista vieja.
  const save = async (next) => {
    if (busy) return;
    busy = true;
    try {
      await run(async () => {
        const saved = await api('PUT', `/api/price-items/${item.id}/photos`, { photos: next });
        photos = saved.photos;
      }, 'Fotos guardadas');
    } finally { busy = false; draw(); }
  };
  const nameOf = (id) => files.find((f) => f.id === id)?.name || 'Foto';
  const draw = () => fill(list, photos.length
    ? photos.map((id, n) => h('li', { class: 'row' },
        h('span', {}, `${n + 1}. ${nameOf(id)}`),
        n > 0 ? h('button', { class: 'small', 'aria-label': `Subir ${nameOf(id)}`, onclick: () => save(photos.map((x, k) => (k === n - 1 ? id : k === n ? photos[n - 1] : x))) }, '↑') : null,
        h('button', { class: 'small danger', 'aria-label': `Quitar ${nameOf(id)}`, onclick: () => save(photos.filter((x) => x !== id)) }, 'Quitar')))
    : h('li', { class: 'small muted' }, 'Sin fotos todavía.'));
  const upload = h('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp', onchange: async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (photos.length >= MAX_PHOTOS) { toast(`Una unidad admite hasta ${MAX_PHOTOS} fotos`, true); return; }
    const form = new FormData();
    form.append('file', file);
    try {
      const created = await api('POST', withAcct('/api/attachments'), form, true);
      if (created.kind !== 'image') { toast('Solo se pueden agregar fotos JPG, PNG o WEBP', true); return; }
      files.push(created);
      await save([...photos, created.id]);
    } catch (err) { toast(err.message, true); }
  } });
  api('GET', withAcct('/api/attachments')).then((all) => { files = all; draw(); }).catch(() => draw());
  draw();
  return h('div', {}, h('h3', {}, 'Fotos'), list, field('Agregar foto', upload, 'Solo fotos reales de la unidad.'));
}

const slug = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'CONCEPTO';

/**
 * Subir la lista de precios en CSV (de Excel): primero se revisa y se muestra qué pasaría (nuevos, actualizados o los
 * errores por fila); nada se guarda hasta «Confirmar».
 */
function csvUpload(root) {
  const id = `csv-${Math.random().toString(36).slice(2, 7)}`;
  const out = h('div', { 'aria-live': 'polite' });
  const input = h('input', { id, type: 'file', accept: '.csv,text/csv', hidden: true, onchange: async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const csv = await file.text();
    try {
      const r = await api('POST', withAcct('/api/price-items/import'), { csv, dry_run: true });
      if (!r.ok) {
        out.replaceChildren(h('div', { class: 'banner err', role: 'alert' }, h('strong', {}, `«${file.name}» tiene errores; no se guardó nada:`),
          h('ul', {}, r.errors.map((x) => h('li', {}, `Fila ${x.row}: ${x.message}`)))));
        return;
      }
      out.replaceChildren(h('div', { class: 'banner', role: 'status' },
        `«${file.name}»: ${r.create} ${r.create === 1 ? 'concepto nuevo' : 'conceptos nuevos'} y ${r.update} ${r.update === 1 ? 'actualizado' : 'actualizados'} (por su clave). `,
        h('button', { type: 'button', class: 'primary small', onclick: () => run(async () => { await api('POST', withAcct('/api/price-items/import'), { csv }); render(); }, 'Lista de precios actualizada') }, 'Confirmar importación'),
        ' ', h('button', { type: 'button', class: 'small', onclick: () => out.replaceChildren() }, 'Cancelar')));
    } catch (err) { out.replaceChildren(h('p', { class: 'small err' }, err.message)); }
  } });
  root.append(out);
  // El campo de archivo va oculto (hidden): su etiqueta es el botón, también con el teclado.
  return h('span', {}, h('label', { for: id, class: 'btn', tabindex: '0', onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } } }, 'Subir CSV'), input);
}

/* ------------------------------ Calculadoras ------------------------------ */

const usedBy = (bots, c) => bots.filter((b) => b.ai?.quotes?.calculator_id === c.id);

async function viewCalculators(root) {
  const [calcs, bots, items] = await Promise.all([
    api('GET', withAcct('/api/quote-calculators')), api('GET', withAcct('/api/chatbots')).catch(() => []), api('GET', withAcct('/api/price-items')).catch(() => []),
  ]);
  const fileId = 'calc-import';
  const importInput = h('input', { id: fileId, type: 'file', accept: '.json,application/json', hidden: true, onchange: async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let data;
    try { data = JSON.parse(await file.text()); } catch { toast('Ese archivo no es una calculadora exportada', true); return; }
    await run(async () => { const c = await api('POST', withAcct('/api/quote-calculators/import'), data); location.hash = `#/cotizaciones/calculadoras?id=${c.id}`; }, 'Calculadora importada (apagada: revísala y actívala)');
  } });
  root.append(h('div', { class: 'page-intro' },
    h('p', { class: 'muted' },
      'Las calculadoras hacen las cuentas de cada cotización con tus reglas y precios. Se arman desde el texto de «Productos, precios y reglas» en la pestaña Cotizaciones de cada agente. ',
      'Aquí ves cuáles hay, quién las usa, y puedes probarlas, exportarlas o importar una.'),
    h('div', { class: 'row' },
      h('span', {}, h('label', { for: fileId, class: 'btn', tabindex: '0', onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); importInput.click(); } } }, 'Importar calculadora'), importInput))));
  const open = (c) => (location.hash = `#/cotizaciones/calculadoras?id=${c.id}`);
  root.append(h('div', { class: 'card' }, calcs.length
    ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Calculadora'), h('th', {}, 'La usa'), h('th', {}, 'Precios'), h('th', {}, 'Versión'), h('th', {}, 'Estado'))),
        h('tbody', {}, calcs.map((c) => {
          const agents = usedBy(bots, c);
          return h('tr', { class: 'click', tabindex: '0', onclick: () => open(c), onkeydown: (e) => { if (e.key === 'Enter') open(c); } },
            h('td', {}, h('strong', {}, c.name), h('div', { class: 'small muted' }, c.template_key === 'texto' ? 'Armada desde texto' : 'Configurada o importada')),
            h('td', { class: 'small' }, agents.length ? agents.map((b) => b.name).join(', ') : h('span', { class: 'muted' }, 'Ningún agente')),
            h('td', { class: 'small' }, String(items.filter((i) => i.calculator_id === c.id && i.active).length)),
            h('td', { class: 'small' }, String(c.version)),
            h('td', {}, c.active ? badge(['green', 'Activa']) : badge(['', 'Apagada'])));
        }))))
    : h('p', { style: 'margin:0' }, h('strong', {}, 'Aún no hay calculadoras. '), 'Ve a un agente → Cotizaciones y escribe tus productos, precios y reglas (o empieza con un ejemplo de tu giro).')));
}

async function viewCalculator(root, id) {
  const [c, bots, settings] = await Promise.all([api('GET', `/api/quote-calculators/${id}`), api('GET', withAcct('/api/chatbots')).catch(() => []), api('GET', withAcct('/api/quote-settings'))]);
  const def = c.definition;
  const agents = usedBy(bots, c);
  const advisor = [...(def.values || []).flatMap((v) => (v.tiers?.otherwise?.stop ? [v.tiers.otherwise.stop] : [])), ...(def.stops || []).map((x) => x.message)];
  const reload = () => render();
  const toggle = () => run(async () => { await api('PUT', `/api/quote-calculators/${c.id}`, { active: !c.active }); reload(); }, c.active ? 'Calculadora apagada' : 'Calculadora encendida');
  const remove = async () => {
    const warn = agents.length ? ` ${agents.map((b) => b.name).join(', ')} ${agents.length === 1 ? 'la usa' : 'la usan'}: ${agents.length === 1 ? 'cotizará' : 'cotizarán'} con la lista simple.` : '';
    if (!(await confirmAction(`¿Eliminar la calculadora «${c.name}»? Las cotizaciones ya hechas no cambian.${warn}`, 'Eliminar'))) return;
    await run(async () => { await api('DELETE', `/api/quote-calculators/${c.id}`); location.hash = '#/cotizaciones/calculadoras'; }, 'Calculadora eliminada');
  };
  root.append(
    h('p', {}, h('a', { href: '#/cotizaciones/calculadoras' }, '← Todas las calculadoras')),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, c.name, ' ', c.active ? badge(['green', 'Activa']) : badge(['', 'Apagada'])),
      h('p', { class: 'small muted' }, `Versión ${c.version}. `, agents.length ? ['La usa: ', ...agents.flatMap((b, i) => [i ? ', ' : '', h('a', { href: `#/bot/${b.id}/cotizaciones` }, b.name)])] : 'Ningún agente la usa todavía.'),
      h('h3', {}, 'Lo que pide al cliente'),
      h('ol', {}, def.inputs.map((d) => h('li', {}, d.label, d.type === 'option' ? `: ${d.options.map((o) => o.label).join(', ')}` : d.type === 'boolean' ? ' (sí o no)' : d.unit ? ` (${d.unit})` : '', d.required === false ? ' — solo si lo menciona' : ''))),
      advisor.length ? [h('h3', {}, 'Lo atiende un asesor'), h('ul', {}, advisor.map((m) => h('li', {}, m)))] : null,
      def.legend ? h('p', { class: 'small' }, h('strong', {}, 'Leyenda: '), def.legend) : null,
      c.source_text ? h('details', {}, h('summary', {}, 'Texto del que salió'), h('pre', { class: 'calc-source', style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, c.source_text),
        h('p', { class: 'small muted' }, 'Para cambiarla, edita este texto en ', agents[0] ? h('a', { href: `#/bot/${agents[0].id}/cotizaciones` }, `${agents[0].name} → Cotizaciones`) : 'el agente → Cotizaciones', ' y vuelve a armarla.')) : null,
      calcTry(c, def, settings.currency),
      h('div', { class: 'row' },
        h('a', { class: 'btn', href: `/api/quote-calculators/${c.id}/export`, download: `calculadora-${c.name}.json` }, 'Exportar'),
        h('button', { type: 'button', onclick: toggle }, c.active ? 'Apagar' : 'Encender'),
        isSuper() ? h('button', { type: 'button', onclick: () => copyDialog(c) }, 'Copiar a otra cuenta') : null,
        h('button', { type: 'button', class: 'danger', onclick: remove }, 'Eliminar'))));
}

/** Probar la calculadora guardada con datos (el sistema cotiza con la lista de precios actual). */
function calcTry(c, def, currency) {
  const values = {};
  const out = h('div', { 'aria-live': 'polite' });
  const fields = def.inputs.map((d) => {
    const fid = `ct-${c.id.slice(0, 8)}-${d.key}`;
    const control = d.type === 'option' ? h('select', { id: fid, onchange: (e) => { values[d.key] = e.target.value; } }, h('option', { value: '' }, '—'), d.options.map((o) => h('option', { value: o.value }, o.label)))
      : d.type === 'boolean' ? h('input', { id: fid, type: 'checkbox', onchange: (e) => { values[d.key] = e.target.checked; } })
      : h('input', { id: fid, type: d.type === 'number' ? 'number' : 'text', step: 'any', inputmode: d.type === 'number' ? 'decimal' : 'text', oninput: (e) => { values[d.key] = e.target.value; } });
    return h('div', { class: 'field' }, h('label', { for: fid }, d.label, d.unit ? ` (${d.unit})` : ''), control);
  });
  const go = h('button', { type: 'button', onclick: async () => {
    go.disabled = true;
    try {
      const r = await api('POST', `/api/quote-calculators/${c.id}/preview`, { inputs: values });
      out.replaceChildren(r.ok
        ? h('div', { class: 'table-wrap' }, h('table', { class: 'small' },
            h('tbody', {}, r.rows.map((l) => h('tr', {}, h('td', {}, `${l.qty} ×`), h('td', {}, l.name), h('td', {}, l.unit_price), h('td', { class: 'num' }, l.amount)))),
            h('tfoot', {}, h('tr', {}, h('td', { colspan: 3 }, 'Subtotal'), h('td', { class: 'num' }, r.totals.subtotal)), h('tr', {}, h('td', { colspan: 3 }, 'IVA'), h('td', { class: 'num' }, r.totals.iva)),
              h('tr', {}, h('td', { colspan: 3 }, h('strong', {}, 'Total')), h('td', { class: 'num' }, h('strong', {}, r.totals.total))))))
        : h('p', { class: 'small' }, '→ ', r.message, r.detail ? h('span', { class: 'muted' }, ` (${r.detail})`) : null));
    } catch (e) { out.replaceChildren(h('p', { class: 'small err' }, e.message)); } finally { go.disabled = false; }
  } }, 'Calcular');
  return h('details', {}, h('summary', {}, 'Probar con datos'), h('div', { class: 'grid2' }, fields), go, out);
}

/** Superadministración: copiar la calculadora (y, si se quiere, sus precios) a otra cuenta; llega apagada. */
async function copyDialog(c) {
  const accounts = (await api('GET', '/api/accounts').catch(() => [])).filter((a) => a.id !== c.account_id);
  if (!accounts.length) { toast('No hay otra cuenta a dónde copiarla', true); return; }
  const m = { account_id: accounts[0].id, with_prices: true };
  const body = h('div', {},
    h('p', { class: 'small muted' }, 'La copia llega apagada, con su texto, para que esa cuenta la revise y la active en su agente.'),
    field('Cuenta', select(m, 'account_id', accounts.map((a) => [a.id, accountLabel(a)]))),
    check(m, 'with_prices', 'Copiar también sus precios'));
  if (!(await dialog(`Copiar «${c.name}» a otra cuenta`, body, 'Copiar'))) return;
  await run(() => api('POST', `/api/quote-calculators/${c.id}/copy`, m), `Copiada a «${accounts.find((a) => a.id === m.account_id)?.name}» (apagada)`);
}

/* ------------------------------ Formatos (Word) ------------------------------ */

const TAG_GROUPS = [
  ['Siempre (obligatorias)', [['tipo', 'COTIZACIÓN APROXIMADA o COTIZACIÓN FINAL'], ['total', 'Total con IVA (exacto, rango o «desde»)'], ['leyenda', 'La leyenda de aproximada o final de tus ajustes']]],
  ['Documento', [['folio', 'Folio consecutivo'], ['fecha', 'Fecha de la cotización'], ['vigencia', 'Válida hasta'], ['subtotal', 'Subtotal'], ['iva', 'IVA'], ['tasa_iva', 'Tasa de IVA'], ['moneda', 'Moneda'], ['notas', 'Notas del equipo']]],
  ['Cliente', [['nombre', 'Nombre'], ['telefono', 'Teléfono'], ['correo', 'Correo'], ['cliente.dato', 'Cualquier dato que pide tu agente (usa la clave del dato)']]],
  ['Negocio', [['negocio.nombre', 'Nombre'], ['negocio.telefono', 'Teléfono'], ['negocio.correo', 'Correo'], ['negocio.direccion', 'Dirección']]],
  ['Tabla de conceptos (en un renglón de la tabla)', [['#conceptos', 'Al inicio del renglón'], ['concepto', 'Nombre'], ['descripcion', 'Descripción'], ['cantidad', 'Cantidad'], ['unidad', 'Unidad'], ['precio_unitario', 'Precio'], ['importe', 'Importe'], ['/conceptos', 'Al final del renglón']]],
  ['Texto solo en un tipo', [['#es_aproximada', '… texto … {{/es_aproximada}}'], ['#es_final', '… texto … {{/es_final}}']]],
];

async function viewTemplates(root) {
  const listBox = h('div');
  const drawList = async () => {
    const templates = await api('GET', withAcct('/api/quote-templates'));
    fill(listBox, templates.length
      ? h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Formato'), h('th', {}, 'Versión'), h('th', {}, 'Estado'), h('th', {}, 'Subido'), h('th', {}, 'Acciones'))),
          h('tbody', {}, templates.map((t) => h('tr', {},
            h('td', {}, h('strong', {}, t.name)),
            h('td', {}, String(t.version)),
            h('td', {}, t.status === 'active' ? badge(['green', 'En uso']) : badge(['', 'Archivado'])),
            h('td', { class: 'small' }, fmtDate(t.created_at)),
            h('td', {}, h('div', { class: 'row' },
              h('a', { class: 'btn small', href: `/api/quote-templates/${t.id}/preview`, target: '_blank', rel: 'noopener', 'aria-label': `Vista previa de ${t.name} versión ${t.version}` }, 'Vista previa'),
              h('a', { class: 'btn small', href: `/api/quote-templates/${t.id}/file`, download: '', 'aria-label': `Descargar ${t.name} versión ${t.version}` }, 'Descargar'),
              t.status === 'active' ? h('button', { class: 'small', 'aria-label': `Archivar ${t.name}`, onclick: async () => {
                if (!(await confirmAction(`¿Archivar «${t.name}»? Los agentes que lo usan pasarán al formato más reciente o al del sistema.`))) return;
                await run(async () => { await api('DELETE', `/api/quote-templates/${t.id}`); await drawList(); }, 'Formato archivado');
              } }, 'Archivar') : null))))))
      : h('p', { class: 'muted' }, 'Aún no subes un formato: se usa el del sistema.'));
  };
  await drawList();
  const m = { name: '' };
  const file = h('input', { type: 'file', accept: '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  const report = h('div', { 'aria-live': 'polite' });
  const upload = () => run(async () => {
    if (!file.files[0]) throw new Error('Elige el archivo de Word (.docx)');
    const form = new FormData();
    form.append('name', m.name);
    form.append('file', file.files[0]);
    const r = await api('POST', withAcct('/api/quote-templates'), form, true);
    toast(`Formato «${r.template.name}» guardado (versión ${r.template.version})`);
    fill(report, r.report.unknown.length
      ? h('div', { class: 'banner warn', role: 'status' }, h('p', {}, 'El formato se guardó, pero estas marcas no las conoce el sistema y quedarán vacías:'),
          h('ul', {}, r.report.unknown.map((t) => h('li', {}, h('code', {}, `{{${t}}}`)))), h('p', { class: 'small' }, 'Revisa que estén bien escritas.'))
      : null);
    file.value = '';
    await drawList();
  });
  const copy = (tag) => h('button', { class: 'small', type: 'button', 'aria-label': `Copiar {{${tag}}}`, onclick: async () => {
    try { await navigator.clipboard.writeText(`{{${tag}}}`); toast(`Copiado {{${tag}}}`); } catch { toast('No se pudo copiar', true); }
  } }, 'Copiar');
  root.append(
    h('div', { class: 'card' },
      h('p', { class: 'muted', style: 'margin-top:0' },
        'Diseña tu cotización en Word (logo, colores, condiciones) y escribe marcas como {{nombre}} o {{total}} donde va cada dato. ',
        'El sistema solo reemplaza las marcas con lo que dio el cliente y con los montos de tu lista de precios; el cliente recibe un PDF. ',
        'Si no subes un formato, se usa el del sistema.'),
      h('div', { class: 'row' },
        h('a', { class: 'btn', href: withAcct('/api/quote-templates/example'), download: '' }, 'Descargar formato de ejemplo'),
        h('a', { class: 'btn', href: withAcct('/api/quote-templates/example?fmt=pdf'), target: '_blank', rel: 'noopener' }, 'Ver ejemplo en PDF'))),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Subir formato'),
      h('div', { class: 'row' },
        field('Nombre del formato', text(m, 'name', { maxlength: 80, placeholder: 'Membrete' }), 'Si subes otro con el mismo nombre, queda como versión nueva.'),
        field('Archivo de Word (.docx)', file)),
      h('button', { class: 'primary', onclick: upload }, 'Subir formato'),
      report),
    h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Tus formatos'), listBox),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Marcas que puedes usar'),
      TAG_GROUPS.map(([title, tags]) => h('details', { open: title.startsWith('Siempre') },
        h('summary', {}, title),
        h('table', {}, h('tbody', {}, tags.map(([tag, what]) => h('tr', {}, h('td', {}, h('code', {}, `{{${tag}}}`)), h('td', { class: 'small' }, what), h('td', {}, copy(tag))))))))));
}

/* ------------------------------ Ajustes ------------------------------ */

async function viewSettings(root) {
  const s = await api('GET', withAcct('/api/quote-settings'));
  const m = { ...s, iva: String(Math.round(s.iva_rate * 10000) / 100) };
  const save = () => run(() => api('PUT', withAcct('/api/quote-settings'), {
    currency: m.currency, iva_rate: Number(m.iva) / 100, prices_include_iva: m.prices_include_iva, validity_days: Number(m.validity_days),
    legend_approx: m.legend_approx, legend_final: m.legend_final, folio_prefix: m.folio_prefix,
    business_name: m.business_name, business_phone: m.business_phone, business_email: m.business_email, business_address: m.business_address,
  }), 'Ajustes guardados');
  // Tres secciones en dos columnas (qué es, a la izquierda; sus campos, a la derecha) y un solo «Guardar ajustes».
  root.append(
    settingsSection('Montos y folios', 'Lo que se aplica a cada cotización nueva: el impuesto, la moneda, cuántos días vale y cómo se numera.',
      h('div', { class: 'row' },
        field('IVA (%)', text(m, 'iva', { type: 'number', min: 0, max: 99, step: '0.01', inputmode: 'decimal' })),
        field('Moneda', text(m, 'currency', { maxlength: 3, placeholder: 'MXN' })),
        field('Vigencia (días)', text(m, 'validity_days', { type: 'number', min: 1, max: 365 })),
        field('Prefijo del folio', text(m, 'folio_prefix', { maxlength: 12 }), `Siguiente folio: ${s.folio_prefix}${String(s.next_folio).padStart(4, '0')}`)),
      check(m, 'prices_include_iva', 'Los precios que escribo ya incluyen IVA (valor inicial de los conceptos nuevos)')),
    settingsSection('Leyendas', 'El texto que aclara al cliente si la cotización es aproximada o final.',
      field('Leyenda de cotización APROXIMADA', area(m, 'legend_approx', { maxlength: 500 }), 'Se imprime en el archivo con {{leyenda}}. El asistente también aclara en el chat que es aproximada.'),
      field('Leyenda de cotización FINAL', area(m, 'legend_final', { maxlength: 500 }))),
    settingsSection('Datos del negocio en la cotización', 'Se imprimen donde tu formato tenga {{negocio.nombre}}, {{negocio.telefono}}, {{negocio.correo}} y {{negocio.direccion}}.',
      h('div', { class: 'row' },
        field('Nombre del negocio', text(m, 'business_name', { maxlength: 300, placeholder: 'Si lo dejas vacío, se usa el nombre del perfil' })),
        field('Teléfono', text(m, 'business_phone', { maxlength: 300, type: 'tel' })),
        field('Correo', text(m, 'business_email', { maxlength: 300, type: 'email' }))),
      field('Dirección', text(m, 'business_address', { maxlength: 300 }))),
    h('div', { class: 'settings-actions' }, h('button', { class: 'primary', onclick: save }, 'Guardar ajustes')));
}

/* ------------------------------ Historial ------------------------------ */

async function listQuotes(root, params) {
  const f = { status: params.get('status') || '', kind: params.get('kind') || '', search: params.get('search') || '' };
  const box = h('div');
  const open = (q) => (location.hash = `#/cotizaciones/historial?id=${q.id}`);
  const query = () => new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const load = async () => {
    const qs = query();
    const quotes = await api('GET', withAcct(`/api/quotes${qs ? `?${qs}` : ''}`));
    // Al buscar mientras se escribe, la respuesta de una búsqueda que ya cambió no tapa la de la búsqueda nueva.
    if (qs !== query()) return;
    fill(box, quotes.length
      ? h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Folio'), h('th', {}, 'Cliente'), h('th', {}, 'Tipo'), h('th', {}, 'Estado'), h('th', {}, 'Total'), h('th', {}, 'Fecha'))),
          h('tbody', {}, quotes.map((q) => h('tr', { class: 'click', tabindex: '0', onclick: () => open(q), onkeydown: (e) => { if (e.key === 'Enter') open(q); } },
            h('td', {}, h('strong', {}, q.folio)),
            h('td', {}, q.customer_snapshot?.nombre || h('span', { class: 'muted' }, 'Sin nombre')),
            h('td', {}, badge(KIND[q.kind])),
            h('td', {}, badge(STATUS[q.status] || ['', q.status])),
            h('td', {}, totalText(q)),
            h('td', { class: 'small' }, fmtDate(q.created_at))))))
      : h('p', { class: 'muted' }, 'Todavía no hay cotizaciones con estos filtros.'));
  };
  // Si la persona ya cambió de pantalla, la búsqueda pendiente no se hace.
  const searchLater = debounce(() => { if (box.isConnected) load().catch(() => toast('No se pudo buscar. Inténtalo de nuevo.', true)); });
  root.append(
    isAdmin() ? h('div', { class: 'page-intro' }, h('a', { class: 'btn primary', href: '#/cotizaciones/historial?id=new' }, '+ Nueva cotización'),
      h('p', { class: 'small muted' }, 'Para un cliente que te pidió precio por teléfono, en persona o por otro medio. Para un cliente que te escribe, ábrela desde su conversación.')) : null,
    h('div', { class: 'card' },
    h('div', { class: 'row' },
      field('Estado', select(f, 'status', [['', 'Todos'], ...Object.entries(STATUS).map(([k, [, l]]) => [k, l])], load)),
      field('Tipo', select(f, 'kind', [['', 'Todos'], ['approximate', 'Aproximadas'], ['final', 'Finales']], load)),
      field('Buscar', text(f, 'search', { type: 'search', placeholder: 'Folio o cliente', oninput: () => searchLater(), onkeydown: (e) => { if (e.key === 'Enter') { searchLater.cancel(); load(); } } }))),
    box));
  await load();
}

async function viewQuote(root, id) {
  const q = await api('GET', `/api/quotes/${id}`);
  const c = q.currency;
  root.append(
    h('p', {}, h('a', { href: '#/cotizaciones/historial' }, '← Todas las cotizaciones')),
    h('div', { class: 'card' },
      h('div', { class: 'row between' },
        h('h2', { style: 'margin:0' }, `Cotización ${q.folio} `, badge(KIND[q.kind]), ' ', badge(STATUS[q.status] || ['', q.status])),
        h('div', { class: 'row' },
          q.pdf_path ? h('a', { class: 'btn', href: `/api/quotes/${q.id}/file`, target: '_blank', rel: 'noopener' }, 'Ver PDF') : null,
          q.docx_path ? h('a', { class: 'btn', href: `/api/quotes/${q.id}/file?fmt=docx`, download: '' }, 'Descargar Word') : null,
          q.conversation_id ? h('a', { class: 'btn', href: `#/conversation/${q.conversation_id}` }, 'Ver conversación') : null,
          q.status === 'sent' && isAdmin() ? h('button', { class: 'primary', onclick: () => acceptDialog(q, () => render()) }, 'El cliente aceptó') : null)),
      h('p', { class: 'small muted' }, `Creada ${fmtDate(q.created_at)} · Vigente hasta ${q.valid_until}`, q.source === 'bot' ? ' · Preparada por el asistente' : ' · Hecha por el equipo'),
      saysAccepted(q) ? saysAcceptedNote(q) : null,
      Object.keys(q.customer_snapshot || {}).length
        ? h('dl', { class: 'small' }, Object.entries(q.customer_snapshot).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])) : null,
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Concepto'), h('th', {}, 'Cantidad'), h('th', {}, 'Precio'), h('th', {}, 'Importe'))),
        h('tbody', {}, (q.lines || []).map((l) => h('tr', {},
          h('td', {}, l.name, l.edited_by_team ? h('span', { class: 'small muted' }, ' (editado por el equipo)') : null),
          h('td', {}, `${l.qty} ${l.unit}`),
          h('td', {}, unitPrice(l, c, q.iva_rate)),
          h('td', {}, lineAmount(l, c)))))),
      h('p', {}, h('strong', {}, `Total: ${totalText(q)}`), h('span', { class: 'small muted' }, ` (IVA ${Math.round(q.iva_rate * 100)} %)`)),
      q.notes ? h('p', { class: 'small' }, `Notas: ${q.notes}`) : null,
      q.rejected_reason ? h('p', { class: 'small' }, `Motivo del rechazo: ${q.rejected_reason}`) : null,
      q.status === 'accepted' ? h('p', { class: 'small' }, `Aceptada por el cliente${q.accepted_at ? ` el ${fmtDate(q.accepted_at)}` : ''}. `, h('a', { href: `#/cobros?status=` }, 'Ver sus cobros')) : null),
    isAdmin() && ['draft', 'pending_approval', 'failed'].includes(q.status)
      ? h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, 'Revisar y enviar'), quoteEditor(q, () => render())) : null,
    h('div', { class: 'card' }, h('h3', { style: 'margin-top:0' }, 'Historial'),
      h('ul', { class: 'small' }, (q.events || []).map((e) => h('li', {}, `${fmtDate(e.created_at)} · ${EVENT[e.type] || e.type}${e.user_name ? ` · ${e.user_name}` : ''}`)))));
}

/** Nueva cotización hecha por el equipo: para el cliente de una conversación o para alguien que pidió precio por otro medio. */
async function newQuote(root, conversationId) {
  const conv = conversationId ? await api('GET', `/api/conversations/${conversationId}`).catch(() => null) : null;
  const settings = await api('GET', withAcct('/api/quote-settings'));
  const customer = { nombre: '', telefono: '', correo: '' };
  const lines = [];
  const m = { notes: '', kind: 'approximate' };
  const editor = linesEditor(lines, m, { currency: settings.currency, accountId: state.accountId || '', touch: () => undefined });
  const save = async () => {
    if (!lines.length) return toast('Agrega al menos un concepto', true);
    const q = await run(() => api('POST', '/api/quotes', { account_id: state.accountId || undefined, conversation_id: conv ? conversationId : null, customer, kind: m.kind, notes: m.notes, lines: linesBody(lines) }), 'Cotización guardada: revísala y envíala');
    if (q) location.hash = `#/cotizaciones/historial?id=${q.id}`;
  };
  const who = conv?.contact ? (conv.contact.name || conv.contact.push_name || (conv.contact.phone ? `+${conv.contact.phone}` : 'el cliente')) : '';
  root.append(
    h('p', {}, h('a', { href: conv ? `#/conversation/${conversationId}` : '#/cotizaciones/historial' }, conv ? '← Volver a la conversación' : '← Todas las cotizaciones')),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Nueva cotización'),
      conv ? h('p', { class: 'small muted' }, `Para ${who}. Sus datos salen de la conversación y se la envías por este chat con «Aprobar y enviar».`)
        : [h('p', { class: 'small muted' }, 'Al terminar generas el PDF y se lo envías tú al cliente. Lleva el mismo folio, formato y vigencia que las del asistente.'),
          h('div', { class: 'grid' },
            field('Nombre del cliente', text(customer, 'nombre', { maxlength: 200, autocomplete: 'off' })),
            field('Teléfono', text(customer, 'telefono', { maxlength: 200, type: 'tel', autocomplete: 'off' })),
            field('Correo', text(customer, 'correo', { maxlength: 200, type: 'email', autocomplete: 'off' })))],
      h('h3', {}, 'Conceptos'),
      editor,
      h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'primary', onclick: save }, 'Guardar cotización'))));
}

const EVENT = {
  created: 'Creada', edited: 'Editada por el equipo', pending_approval: 'Enviada a aprobación', approved: 'Aprobada', sent: 'Enviada al cliente',
  rejected: 'Rechazada', expired: 'Venció', failed: 'No se pudo generar o enviar', draft: 'Vuelve a preparación', accepted: 'El cliente la aceptó',
  customer_accepted: 'El cliente dijo en el chat que la acepta', expiring: 'Aviso de seguimiento: está por vencer',
};

/** El cliente dijo en el chat que la acepta y falta que el equipo la confirme con su cobro. */
const saysAccepted = (q) => q.status === 'sent' && !!q.customer_accepted_at;
const saysAcceptedNote = (q) => h('p', { class: 'small', role: 'status' }, badge(['green', 'El cliente dice que la acepta']), ' ',
  q.customer_accepted_text ? `«${q.customer_accepted_text}». ` : '', 'Confírmala con «El cliente aceptó» para crear su cobro.');

/* ------------------------------ Aceptada por el cliente ------------------------------ */

const isoDay = (d) => d.toISOString().slice(0, 10);
const plusDays = (s, n) => isoDay(new Date(Date.parse(`${s}T12:00:00Z`) + n * 86400_000));
function plusMonths(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  const t = m - 1 + n; const ny = y + Math.floor(t / 12); const nm = (t % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Los cobros que saldrán del plan (el servidor hace el mismo cálculo y lo valida). */
export function previewCharges(total, p) {
  if (!(total > 0)) return [];
  if (p.type === 'full') return [{ amount: total, due: p.due_date, label: 'Total' }];
  if (p.type === 'deposit') {
    const dep = Math.round((total * Number(p.percent)) / 100);
    return [{ amount: dep, due: p.due_date, label: `Anticipo (${p.percent} %)` }, { amount: total - dep, due: p.rest_due_date, label: 'Resto' }];
  }
  const n = Number(p.count); if (!(n >= 2)) return [];
  const each = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => ({
    amount: i === n - 1 ? total - each * (n - 1) : each,
    due: p.every === 'month' ? plusMonths(p.first_due, i) : plusDays(p.first_due, i * (p.every === 'week' ? 7 : 15)),
    label: `Pago ${i + 1} de ${n}`,
  }));
}

/** «El cliente aceptó»: se marca la cotización y, si se quiere, se crean sus cobros con sus recordatorios de pago. */
export async function acceptDialog(q, reload) {
  const c = q.currency;
  const exact = q.total_min === q.total_max && !q.open_ended && !q.has_tbd;
  const today = isoDay(new Date());
  const m = { amount: exact ? '' : (q.total_max ? (q.total_max / 100).toFixed(2) : ''), how: 'full', percent: '50', due_date: plusDays(today, 3), rest_due_date: plusDays(today, 30), count: '3', every: 'month', first_due: plusDays(today, 3) };
  const total = () => (exact ? q.total_max : Math.round(Number(m.amount) * 100));
  const plan = () => (m.how === 'none' ? null
    : m.how === 'full' ? { type: 'full', due_date: m.due_date }
      : m.how === 'deposit' ? { type: 'deposit', percent: Number(m.percent), due_date: m.due_date, rest_due_date: m.rest_due_date }
        : { type: 'installments', count: Number(m.count), every: m.every, first_due: m.first_due });
  const preview = h('div', { class: 'small', role: 'status', 'aria-live': 'polite' });
  const opts = h('div');
  const date = (key, label) => field(label, h('input', { type: 'date', value: m[key], oninput: (e) => { m[key] = e.target.value; showPreview(); } }));
  const showPreview = () => {
    const p = plan();
    const list = p ? previewCharges(total(), p) : [];
    fill(preview, !p ? h('p', { class: 'muted' }, 'Solo se marca como aceptada; los cobros los registras tú después.')
      : !list.length ? h('p', { class: 'muted' }, 'Escribe el monto para ver los cobros.')
        : h('ul', { style: 'margin:4px 0' }, list.map((x) => h('li', {}, `${x.label}: ${money(x.amount, c)} · vence ${x.due}`))));
  };
  const drawOpts = () => {
    fill(opts,
      m.how === 'full' ? date('due_date', 'Vence') : null,
      m.how === 'deposit' ? h('div', { class: 'grid' },
        field('Anticipo (%)', h('input', { type: 'number', min: 1, max: 99, value: m.percent, oninput: (e) => { m.percent = e.target.value; showPreview(); } })),
        date('due_date', 'Vence el anticipo'), date('rest_due_date', 'Vence el resto')) : null,
      m.how === 'installments' ? h('div', { class: 'grid' },
        field('Número de pagos', h('input', { type: 'number', min: 2, max: 36, value: m.count, oninput: (e) => { m.count = e.target.value; showPreview(); } })),
        field('Cada', select(m, 'every', [['month', 'Mes'], ['fortnight', '15 días'], ['week', 'Semana']], showPreview)),
        date('first_due', 'Vence el primero')) : null);
    showPreview();
  };
  drawOpts();
  const content = h('div', {},
    h('p', {}, `Cotización ${q.folio} · ${totalText(q)}`),
    exact ? null : field('Monto final acordado', h('input', { type: 'number', min: 0.01, step: 0.01, value: m.amount, oninput: (e) => { m.amount = e.target.value; showPreview(); } }), 'La cotización es un rango o tiene conceptos por confirmar: escribe lo que se va a cobrar.'),
    field('Crear cobro', select(m, 'how', [['full', 'Un solo pago por el total'], ['deposit', 'Anticipo y resto'], ['installments', 'En parcialidades'], ['none', 'No crear cobro']], drawOpts)),
    opts, preview);
  const ok = await dialog('El cliente aceptó la cotización', content, 'Marcar aceptada', () => {
    if (m.how !== 'none' && !(total() > 0)) { toast('Escribe el monto final', true); return false; }
    return true;
  });
  if (!ok) return;
  const body = { plan: plan(), ...(!exact && total() > 0 ? { amount_cents: total() } : {}) };
  const r = await run(() => api('POST', `/api/quotes/${q.id}/accept`, body));
  if (!r) return;
  toast(r.receivables.length ? `Cotización aceptada: ${r.receivables.length} cobro(s) creado(s) con sus recordatorios` : 'Cotización marcada como aceptada');
  reload();
}

/* ------------------------------ En la conversación ------------------------------ */

/** Cotizaciones de una conversación: las por aprobar (o con error) se revisan, corrigen y envían desde aquí. */
export function quotesCard(quotes, reload, conversationId) {
  quotes ??= [];
  const add = isAdmin() && conversationId ? h('a', { class: 'btn small', href: `#/cotizaciones/historial?id=new&conversation=${conversationId}` }, '+ Nueva cotización') : null;
  if (!quotes.length) return add ? h('details', { class: 'card small', id: 'conversation-quotes' }, h('summary', {}, 'Cotizaciones (0)'), h('p', { class: 'muted' }, 'Arma una cotización con tu lista de precios y envíala por este chat.'), add) : null;
  const open = quotes.some((q) => ['draft', 'pending_approval', 'failed'].includes(q.status) || saysAccepted(q));
  return h('details', { class: 'card small', id: 'conversation-quotes', open },
    h('summary', {}, `Cotizaciones (${quotes.length})${open ? ' · por revisar' : ''}`),
    quotes.map((q) => quoteItem(q, reload)), add);
}

function quoteItem(q, reload) {
  const admin = isAdmin();
  const head = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' },
    h('strong', {}, q.folio), badge(KIND[q.kind]), badge(STATUS[q.status] || ['', q.status]), h('span', {}, totalText(q)),
    admin && q.pdf_path ? h('a', { href: `/api/quotes/${q.id}/file`, target: '_blank', rel: 'noopener' }, 'Ver PDF') : null,
    admin ? h('a', { href: `#/cotizaciones/historial?id=${q.id}` }, 'Detalle') : null,
    admin && q.status === 'sent' ? h('button', { class: 'small', onclick: () => acceptDialog(q, reload) }, 'El cliente aceptó') : null);
  if (!admin || !['draft', 'pending_approval', 'failed'].includes(q.status)) return h('div', { class: 'quote-item', style: 'margin:8px 0' }, head, saysAccepted(q) ? saysAcceptedNote(q) : null);
  return h('div', { class: 'quote-item card', style: 'margin:8px 0;padding:10px' }, head, quoteEditor(q, reload));
}

/** Conceptos editables (nombre, cantidad y precio), el tipo y las notas. `m` guarda tipo y notas; `touch` marca cambios. */
function linesEditor(lines, m, { currency, accountId, touch }) {
  const box = h('div');
  const draw = () => fill(box,
    lines.length ? h('table', { class: 'quote-lines' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Concepto'), h('th', {}, 'Cantidad'), h('th', {}, 'Precio'), h('th', {}, ''))),
      h('tbody', {}, lines.map((l, i) => h('tr', {},
        h('td', {}, text(l, 'name', { 'aria-label': `Concepto ${i + 1}`, maxlength: 200, oninput: touch })),
        h('td', {}, text(l, 'qty', { type: 'number', min: 0.001, step: 'any', 'aria-label': `Cantidad de ${l.name}`, oninput: touch, style: 'max-width:90px' })),
        h('td', {}, h('div', { class: 'row', style: 'gap:4px' },
          named(select(l, 'price_mode', Object.entries(PRICE_MODE), () => { touch(); draw(); }), `Tipo de precio de ${l.name || `concepto ${i + 1}`}`),
          l.price_mode === 'tbd' ? null : text(l, 'min', { type: 'number', min: 0, step: '0.01', 'aria-label': `${l.price_mode === 'range' ? 'Mínimo' : 'Precio'} de ${l.name}`, oninput: touch, style: 'max-width:110px' }),
          l.price_mode === 'range' ? text(l, 'max', { type: 'number', min: 0, step: '0.01', 'aria-label': `Máximo de ${l.name}`, oninput: touch, style: 'max-width:110px' }) : null)),
        h('td', {}, lines.length > 1 ? h('button', { class: 'small', 'aria-label': `Quitar ${l.name}`, onclick: () => { lines.splice(i, 1); touch(); draw(); } }, 'Quitar') : null))))) 
      : h('p', { class: 'muted' }, 'Todavía no hay conceptos: agrega uno de tu lista de precios o uno libre.'),
    h('div', { class: 'row', style: 'gap:6px' },
      h('button', { class: 'small', onclick: async () => {
        const items = await api('GET', accountId ? `/api/price-items?account_id=${accountId}&active=1` : withAcct('/api/price-items?active=1')).catch(() => []);
        const pick = { id: '' };
        const ok = await dialog('Agregar concepto', field('Concepto', select(pick, 'id', [['', 'Concepto libre (escribe nombre y precio)'], ...items.map((i) => [i.id, `${i.name} · ${unitPrice(i, currency)}`])])), 'Agregar');
        if (!ok) return;
        const it = items.find((i) => i.id === pick.id);
        lines.push(it
          ? { price_item_id: it.id, code: it.code, name: it.name, description: it.description, unit: it.unit, qty: 1, price_mode: it.price_mode, min: toPesos(it.price_min), max: toPesos(it.price_max), iva_mode: it.iva_mode }
          : { price_item_id: null, code: '', name: 'Concepto', description: '', unit: 'servicio', qty: 1, price_mode: 'exact', min: '', max: '', iva_mode: 'plus' });
        touch(); draw();
      } }, '+ Concepto'),
      field('Tipo', select(m, 'kind', [['final', 'Final'], ['approximate', 'Aproximada']], touch))),
    field('Notas en la cotización', area(m, 'notes', { maxlength: 2000, oninput: touch })));
  draw();
  return box;
}

/** Los conceptos como los recibe el servidor (centavos enteros). */
const linesBody = (lines) => lines.map((l) => ({
  price_item_id: l.price_item_id || null, code: l.code || '', name: l.name, description: l.description || '', unit: l.unit || 'servicio', qty: Number(l.qty),
  price_mode: l.price_mode, price_min: l.price_mode === 'tbd' ? null : toCents(l.min), price_max: l.price_mode === 'range' ? toCents(l.max) : null, iva_mode: l.iva_mode || 'plus',
}));

/**
 * Correcciones sin guardar, por cotización: la columna de Conversaciones se redibuja cada pocos segundos y sin esto se
 * perdería lo que se está escribiendo.
 */
const quoteDrafts = new Map();

/** Conceptos editables, notas y las acciones: guardar, aprobar y enviar (o, sin conversación, generar el PDF), rechazar. */
function quoteEditor(q, reload) {
  const kept = quoteDrafts.get(q.id);
  const draft = kept?.version === q.updated_at ? kept : null;
  if (kept && !draft) {
    quoteDrafts.delete(q.id);
    toast(`La cotización ${q.folio} cambió mientras la editabas: se cargó la versión nueva.`, true);
  }
  const lines = draft?.lines ?? (q.lines || []).map((l) => ({ ...l, min: toPesos(l.price_min), max: toPesos(l.price_max) }));
  const m = draft?.m ?? { notes: q.notes || '', kind: q.kind };
  let dirty = !!draft;
  const touch = () => { dirty = true; quoteDrafts.set(q.id, { version: q.updated_at, lines, m }); };
  const box = linesEditor(lines, m, { currency: q.currency, accountId: q.account_id, touch });
  const body = () => ({ kind: m.kind, notes: m.notes, lines: linesBody(lines) });
  const save = async () => { await api('PATCH', `/api/quotes/${q.id}`, body()); dirty = false; quoteDrafts.delete(q.id); };
  const markSent = async () => {
    if (!(await confirmAction('Se generará el PDF y la cotización quedará como enviada. Descárgalo y envíaselo al cliente por correo o mensaje. ¿Continuar?'))) return;
    if (await run(async () => { if (dirty) await save(); return api('POST', `/api/quotes/${q.id}/mark-sent`); }, 'PDF listo: la cotización quedó como enviada')) reload();
  };
  const approve = async () => {
    const what = m.kind === 'final' ? 'COTIZACIÓN FINAL' : 'COTIZACIÓN APROXIMADA';
    if (!(await confirmAction(`Se enviará al cliente el PDF como ${what}, con su total. ¿Continuar?`))) return;
    if (await run(async () => { if (dirty) await save(); return api('POST', `/api/quotes/${q.id}/approve`); }, 'Cotización enviada al cliente')) reload();
  };
  const reject = async () => {
    const r = { reason: '', message: '' };
    const ok = await dialog('Rechazar cotización', h('div', {},
      field('Motivo (interno)', area(r, 'reason', { maxlength: 500 })),
      field('Mensaje al cliente (opcional)', area(r, 'message', { maxlength: 1000, placeholder: 'Por ahora no podemos confirmar esa cotización; te contactamos para revisar los detalles.' }), 'Si lo dejas vacío, el cliente no recibe nada.')), 'Rechazar');
    if (ok && (await run(() => api('POST', `/api/quotes/${q.id}/reject`, r), 'Cotización rechazada'))) { quoteDrafts.delete(q.id); reload(); }
  };
  return h('div', {},
    box,
    h('div', { class: 'row', style: 'gap:6px;margin-top:6px' },
      h('button', { class: 'small', onclick: async () => { if (await run(save, 'Cambios guardados')) reload(); } }, 'Guardar cambios'),
      q.conversation_id
        ? h('button', { class: 'small primary', onclick: approve }, q.status === 'failed' ? 'Reintentar envío' : 'Aprobar y enviar')
        : h('button', { class: 'small primary', onclick: markSent }, 'Generar PDF y marcar enviada'),
      q.status === 'pending_approval' ? h('button', { class: 'small danger', onclick: reject }, 'Rechazar') : null));
}
