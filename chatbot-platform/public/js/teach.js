import { api, area, field, fill, h, run, state, toast } from './core.js';
import { icon } from './icons.js';
import { knownTexts, mergeDocs, parsePasted, priceConflicts, privateColumns, withoutColumns } from './knowledge-check.js';
import { aiLock, aiPaused } from './session.js';

/* ------------------------------ Enseñarle al agente con archivos, enlaces o texto ------------------------------ */

export const SECTION_LABELS = { catalog: 'Productos o servicios con precios', hours: 'Horarios', location: 'Ubicación y contacto', faq: 'Preguntas frecuentes', other: 'Otra información' };
/** Con qué título queda cada sección en la información del agente. */
const SECTION_TITLES = { catalog: 'Productos, servicios y precios', hours: 'Horarios', location: 'Ubicación y contacto', faq: 'Preguntas frecuentes', other: 'Otra información' };
export const IMPORT_ACCEPT = '.pdf,.docx,.xlsx,.pptx,.csv,.tsv,.txt,.md,image/jpeg,image/png,image/webp';
export const FORMATS = 'PDF, Word, Excel, PowerPoint, fotos, CSV o texto. Hasta 8 MB cada uno.';
export const MAX_FILES = 10;
const AT_ONCE = 2;
const MIN_TEXT = 20;
const MAX_MB = 8;

/** Lee una fuente (página, archivo o texto) y devuelve la propuesta ordenada en secciones, sin guardar nada. */
export async function importFrom(endpoint, { url = '', file = null, text = '' }) {
  const form = new FormData();
  if (file) form.append('file', file);
  else if (url.trim()) form.append('url', url.trim());
  else form.append('text', text);
  const r = await api('POST', endpoint, form, true);
  return { ...r, source_url: !file && url.trim() ? r.source_url || url.trim() : null };
}

/** Lo leído, listo para revisar: su nombre, su dirección (si es una página) y sus secciones. */
export const documentFrom = (r) => ({ name: (r.source_name || r.source || 'Tu información').slice(0, 120), url: r.source_url || null, sections: { ...r.sections }, truncated: !!r.truncated });

/**
 * Lee varias fuentes, de dos en dos. `onState(i, estado, mensaje)`: 'reading', 'done' o 'error'. Una que falla no detiene
 * a las demás. Devuelve lo leído en el orden en que se dio (null donde falló).
 */
export async function readAll(endpoint, sources, onState = () => undefined) {
  const results = sources.map(() => null);
  let next = 0;
  const worker = async () => {
    while (next < sources.length) {
      const i = next++;
      onState(i, 'reading', 'Leyendo…');
      try { results[i] = await importFrom(endpoint, sources[i]); onState(i, 'done', 'Listo'); }
      catch (e) { onState(i, 'error', e.message); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, sources.length) }, worker));
  return results;
}

/** Selector de archivos: botón, arrastrar y soltar, y la lista con el estado de cada uno. */
export function filePicker({ onChange = () => undefined } = {}) {
  let files = [];
  let states = [];
  let busy = false;
  const list = h('ul', { class: 'teach-list', 'aria-live': 'polite' });
  const draw = () => fill(list, files.map((f, i) => {
    const s = states[i];
    return h('li', { class: s ? `is-${s.state}` : '' },
      icon(s?.state === 'done' ? 'check' : 'paperclip', 16),
      h('span', { class: 'teach-name' }, h('span', { translate: 'no' }, f.name), s ? h('span', { class: 'small' }, ` · ${s.message}`) : null),
      busy ? null : h('button', { type: 'button', class: 'small', 'aria-label': `Quitar ${f.name}`, onclick: () => { files = files.filter((x) => x !== f); states = []; draw(); onChange(); } }, 'Quitar'));
  }));
  const add = (picked) => {
    if (busy) return toast('Espera a que termine de leer y agrega los demás', true);
    const fresh = [...picked].filter((f) => !files.some((x) => x.name === f.name && x.size === f.size));
    const heavy = fresh.filter((f) => f.size > MAX_MB * 1024 * 1024 * 0.95);
    const fits = fresh.filter((f) => !heavy.includes(f));
    if (heavy.length) toast(`${heavy.map((f) => f.name).join(', ')}: pesa más de ${MAX_MB} MB`, true);
    if (files.length + fits.length > MAX_FILES) toast(`Sube hasta ${MAX_FILES} archivos a la vez; los demás, en la siguiente vuelta.`, true);
    files = [...files, ...fits].slice(0, MAX_FILES);
    states = [];
    draw();
    onChange();
  };
  const input = h('input', { type: 'file', hidden: true, multiple: true, accept: IMPORT_ACCEPT, 'aria-label': 'Archivos', onchange: (e) => { add(e.target.files); input.value = ''; } });
  const choose = h('button', { type: 'button', onclick: () => input.click() }, icon('paperclip', 16), 'Elegir archivos');
  const zone = h('div', { class: 'drop-zone',
    ondragover: (e) => { e.preventDefault(); zone.classList.add('over'); },
    ondragleave: (e) => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('over'); },
    ondrop: (e) => { e.preventDefault(); zone.classList.remove('over'); add(e.dataTransfer.files); } },
  choose, input,
  h('span', { class: 'small muted' }, 'o arrástralos aquí. ', FORMATS));
  return {
    el: h('div', {}, zone, list),
    files: () => files,
    setState: (file, state, message) => { const i = files.indexOf(file); if (i >= 0) { states[i] = { state, message }; draw(); } },
    /** Mientras se lee no se agregan ni se quitan archivos. */
    setBusy: (on) => { busy = on; choose.disabled = on; draw(); },
    keep: (left) => { files = files.filter((f) => left.includes(f)); states = states.filter((s) => s?.state === 'error'); draw(); },
  };
}

/** Tarjetas a medio llenar, por agente: redibujar la pantalla o cambiar de sección no borra lo escrito ni los archivos elegidos. */
const boxes = new Map();
/** Lo de una persona no se le muestra a otra que entre después en la misma pestaña. */
const userId = () => state.me?.user.id;
const mine = (botId) => `${userId()}:${botId}`;

/**
 * Tarjeta para enseñarle: archivos (varios a la vez), enlaces o texto, todo en el mismo lugar. Lo leído llega junto a
 * `onRead(resultados, fallas)` para revisarlo; lo que falló se queda en la tarjeta con su motivo. Con `keep` (la llave del
 * agente) se vuelve a mostrar la misma tarjeta, también si estaba leyendo.
 */
export function teachBox({ keep, onRead, ...options }) {
  const box = (keep && boxes.get(mine(keep))) || createTeachBox(options);
  if (keep) boxes.set(mine(keep), box);
  return box.show(onRead);
}

function createTeachBox({ endpoint, title = 'Enséñale a tu agente', intro = 'Dale lo que ya tienes: tu menú, tu lista de precios, tu página o tus políticas. Lo lee, lo ordena y tú lo revisas antes de guardarlo.', button = 'Leer mi información' }) {
  const m = { text: '' };
  let onRead;
  let reading = false;
  const picker = filePicker();
  const pasted = area(m, 'text', { placeholder: 'www.minegocio.com\n\nO escribe: Aceptamos tarjeta. El envío cuesta $80…', maxlength: 50000 });
  const status = h('p', { class: 'small muted', role: 'status', style: 'margin:0' });
  const problems = h('div', { role: 'alert' });
  const btn = h('button', { type: 'button', class: 'primary' }, button);
  btn.addEventListener('click', async () => {
    const written = parsePasted(m.text);
    if (written[0]?.kind === 'text' && written[0].text.length < MIN_TEXT) return toast('Escribe un poco más: al menos una frase completa', true);
    const all = [...picker.files().map((file) => ({ file, name: file.name })), ...written];
    const sources = all.slice(0, MAX_FILES * 2);
    const later = all.slice(MAX_FILES * 2);
    if (!sources.length) return toast('Elige un archivo, pega un enlace o escribe tu información', true);
    const reader = userId();
    reading = true;
    btn.disabled = true;
    pasted.readOnly = true; // al terminar, el cuadro queda solo con lo que falte por leer
    picker.setBusy(true);
    fill(problems);
    const failed = [];
    let done = 0;
    const progress = () => { status.textContent = sources.length === 1 ? 'Leyendo tu información… puede tardar hasta un minuto.' : `Leyendo… ${done} de ${sources.length} listos.`; };
    progress();
    const results = await readAll(endpoint, sources, (i, step, message) => {
      if (step !== 'reading') { done++; progress(); }
      if (step === 'error') failed.push({ source: sources[i], message });
      if (sources[i].file) picker.setState(sources[i].file, step, message);
    });
    reading = false;
    btn.disabled = !!aiPaused();
    pasted.readOnly = false;
    picker.setBusy(false);
    status.textContent = '';
    picker.keep(failed.map((x) => x.source.file).filter(Boolean));
    const lost = failed.filter((x) => !x.source.file);
    m.text = [...lost.map((x) => x.source), ...later].map((s) => s.url || s.text).join('\n');
    pasted.value = m.text;
    if (lost.length || later.length) fill(problems, h('div', { class: 'banner warn' }, later.length ? h('p', { style: 'margin:0' }, `Se leen hasta ${MAX_FILES * 2} a la vez: los enlaces que faltan siguen en el cuadro.`) : null, lost.map((x) => h('p', { style: 'margin:0' }, `${x.source.name}: ${x.message}`))));
    if (userId() !== reader) return; // salió mientras leía: lo suyo no llega a quien entre después
    const read = results.filter(Boolean);
    if (read.length) await onRead(read, failed.map((x) => ({ name: x.source.name, message: x.message })));
    else toast(sources.length === 1 ? failed[0].message : 'No se pudo leer ninguno. Revisa el motivo junto a cada uno.', true);
  });
  const actions = h('div', { class: 'row' });
  const el = h('section', { class: 'card import-card stack' },
    h('div', {}, h('h2', { style: 'margin:0 0 4px' }, title), h('p', { class: 'muted', style: 'margin:0' }, intro)),
    picker.el,
    field('O pega un enlace o escribe lo que deba saber', pasted),
    problems,
    actions);
  return {
    /** Lo leído va a la revisión de la pantalla actual, y el botón refleja si la IA está en pausa ahora. */
    show(next) {
      onRead = next;
      btn.disabled = reading;
      btn.removeAttribute('title');
      btn.removeAttribute('aria-describedby');
      fill(actions, aiLock(btn), status);
      return el;
    },
  };
}

const filled = (doc) => Object.keys(SECTION_LABELS).filter((k) => (doc.sections[k] || '').trim());
const textOf = (doc) => Object.values(doc.sections).join('\n');

/** Avisos de precios que no coinciden entre fuentes. Vacío si no hay ninguno. */
export function conflictsNotice(sources) {
  const list = priceConflicts(sources);
  if (!list.length) return null;
  const SHOWN = 8;
  return h('div', { class: 'banner warn', role: 'status' },
    h('strong', {}, list.length === 1 ? 'Hay un precio que no coincide' : `Hay ${list.length} precios que no coinciden`),
    h('p', { style: 'margin:4px 0' }, 'Deja solo el correcto: con dos precios, tu agente podría decir el equivocado.'),
    h('ul', { style: 'margin:0;padding-left:18px', translate: 'no' }, list.slice(0, SHOWN).map((c) => h('li', {}, `${c.label}: ${c.values.map((v) => `${v.price} (${v.source})`).join(' · ')}`))));
}

/** Avisa de columnas que suelen ser solo del negocio (costo, margen, proveedor) y las quita con un clic. */
export function privateNotice(docs, onChange) {
  return docs.map((doc) => ({ doc, heads: privateColumns(textOf(doc)) })).filter((x) => x.heads.length).map(({ doc, heads }) => h('div', { class: 'banner warn', role: 'status' },
    h('strong', {}, `¿Tus clientes pueden saber esto? ${heads.join(', ')}`),
    h('p', { style: 'margin:4px 0' }, `Viene en ${doc.name} y tu agente podría decirlo.`),
    h('button', { type: 'button', class: 'small', style: 'margin-left:0', onclick: () => { for (const k of Object.keys(doc.sections)) doc.sections[k] = withoutColumns(doc.sections[k], heads); onChange(); } }, 'Quitar esas columnas')));
}

/** Lo leído y aún sin guardar de cada agente: leer otra cosa o cambiar de sección no lo borra. */
const unsaved = new Map();
window.addEventListener('sessionended', () => { boxes.clear(); unsaved.clear(); });
export const hasUnsaved = (botId) => !!unsaved.get(mine(botId))?.length;

/**
 * Revisar lo leído y guardarlo todo junto. Cada archivo guarda lo suyo: si ya se había enseñado, se reemplaza solo eso.
 * `results` se suma a lo que ya estaba en revisión (vacío: solo se vuelve a mostrar). `items`: lo que el agente ya sabe (para avisar si algo se contradice).
 */
export function reviewCard(box, { bot, results, items, onSaved }) {
  const known = new Set(items.map((i) => i.source_name).filter(Boolean));
  let docs = mergeDocs(unsaved.get(mine(bot.id)) ?? [], results.map(documentFrom), [...known]);
  const loose = items.filter((i) => !i.source_name && !i.source_url);
  const m = { replace: false };
  const warnings = h('div', { class: 'stack' });
  const drawWarnings = () => {
    const names = docs.map((d) => d.name);
    // Lo que se va a reemplazar no cuenta (lo guardado antes de tener nombre se reconoce por su dirección).
    const urls = docs.map((d) => d.url).filter(Boolean);
    const others = knownTexts(items.filter((i) => !(i.source_name ? names.includes(i.source_name) : urls.includes(i.source_url))));
    fill(warnings,
      conflictsNotice([...docs.map((d) => ({ name: d.name, text: textOf(d) })), ...others]),
      privateNotice(docs, () => draw()));
  };
  const save = h('button', { type: 'button', class: 'primary', onclick: async () => {
    const pending = docs.filter((d) => filled(d).length);
    if (!pending.length) return toast('No queda nada por guardar', true);
    save.disabled = true;
    for (const doc of pending) {
      const ok = await run(() => api('POST', `/api/chatbots/${bot.id}/knowledge/import-reviewed`, { sections: doc.sections, source_name: doc.name, source_url: doc.url, replace_same: m.replace }));
      // Lo ya guardado sale de la lista: al reintentar se guarda solo lo que falta.
      if (!ok) { save.disabled = false; draw(); return; }
      docs = docs.filter((d) => d !== doc);
      unsaved.set(mine(bot.id), docs);
    }
    toast('Listo: tu agente ya lo sabe. Haz la prueba en «Probar».');
    onSaved();
  } }, 'Guardar y enseñar');
  const docView = (doc) => {
    const keys = filled(doc);
    return h('details', { class: 'teach-doc', open: docs.length === 1 },
      h('summary', {}, h('strong', { translate: 'no' }, doc.name), h('span', { class: 'small muted' }, ` · ${keys.map((k) => SECTION_LABELS[k]).join(', ')}`)),
      known.has(doc.name) ? h('p', { class: 'small muted' }, 'Ya se lo habías enseñado: esto reemplaza lo que aprendió de ahí.') : null,
      doc.truncated ? h('p', { class: 'small muted' }, 'Era muy largo y no se leyó completo: divídelo en partes y súbelas juntas.') : null,
      keys.map((k) => field(SECTION_LABELS[k], area(doc.sections, k, { big: k === 'catalog', onchange: drawWarnings }))),
      docs.length > 1 ? h('button', { type: 'button', class: 'small', 'aria-label': `No guardar ${doc.name}`, onclick: () => { docs = docs.filter((d) => d !== doc); draw(); } }, 'No guardar este') : null);
  };
  const draw = () => {
    unsaved.set(mine(bot.id), docs);
    if (!docs.length) return fill(box);
    const same = loose.filter((i) => docs.some((d) => filled(d).some((k) => SECTION_TITLES[k] === i.title)));
    const title = h('h2', { style: 'margin:0', tabindex: '-1' }, 'Revisa lo que aprendió');
    fill(box, h('section', { class: 'card stack' },
      h('div', {}, title, h('p', { class: 'muted', style: 'margin:4px 0 0' }, 'Corrige lo que haga falta. No inventamos nada: si algo falta, es porque no venía.')),
      warnings,
      docs.map(docView),
      same.length ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.replace, onchange: (e) => { m.replace = e.target.checked; } }),
        h('span', {}, `Reemplazar lo que ya tenía en: ${[...new Set(same.map((i) => i.title))].join(', ')}`, h('div', { class: 'small muted' }, 'Márcalo si esto es la versión nueva. Si no, se conserva todo.'))) : null,
      h('div', { class: 'row' }, save, h('button', { type: 'button', onclick: () => { docs = []; draw(); } }, 'Descartar'))));
    drawWarnings();
    return title;
  };
  const title = draw();
  if (!results.length) return;
  box.scrollIntoView({ block: 'start' });
  title?.focus({ preventScroll: true });
}
