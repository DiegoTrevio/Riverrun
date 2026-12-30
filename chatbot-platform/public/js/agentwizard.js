import { discardDraft, draftModel } from './editing.js';
import { chatPreview, colorFields, contactFields, identityFromSite, logoControl, saveIdentity, voiceFields } from './identity-form.js';
import { mergeDocs } from './knowledge-check.js';
import { conflictsNotice, documentFrom, filePicker, importFrom, privateNotice, readAll, SECTION_LABELS, teachBox } from './teach.js';
import { api, area, confirmAction, field, fill, h, select, state, text, toast, upgradeCard } from './core.js';
import { icon } from './icons.js';
import { accountPicker } from './dashboard.js';
import { render } from './main.js';
import { acct, isSuper } from './session.js';
import { hoursCard, hoursProblem, learnedHours, weeklyHours } from './wizard-hours.js';

/* ------------------------------ Crear un agente: 1. Tu negocio · 2. Qué hará ------------------------------ */

export const STEPS = ['Tu negocio', 'Qué hará', 'Pruébalo y conéctalo'];

/** Indicador de pasos. No son enlaces: se avanza y se regresa con los botones. `current` = 3 marca todo terminado. */
export function stepsBar(current) {
  return h('ol', { class: 'steps', 'aria-label': 'Pasos para crear tu agente' }, STEPS.map((label, i) =>
    h('li', { class: i < current ? 'done' : i === current ? 'current' : '', 'aria-current': i === current ? 'step' : null },
      h('span', { class: 'step' }, h('span', { class: 'num', 'aria-hidden': 'true' }, i < current ? icon('check', 14) : i + 1), h('span', { class: 'label' }, label)))));
}

const ROLES = [
  ['assist', 'Resolver dudas', 'Contesta precios, horarios y ubicación con tu información; si quieren avanzar, te pasa al cliente.', '«¿Cuánto cuesta la limpieza?» → «Cuesta $600 y dura 45 minutos. ¿Quieres que alguien del equipo te aparte un lugar?»'],
  ['book', 'Agendar citas', 'Además ofrece los horarios libres de tu agenda y confirma la cita.', '«¿Tienen lugar mañana?» → «Sí, a las 10:00 o a las 12:30. ¿Cuál te queda mejor?»'],
  ['sell', 'Tomar pedidos', 'Toma el pedido completo y te lo pasa para que lo confirmes y lo cobres.', '«Quiero dos pizzas grandes» → «¡Claro! ¿A qué dirección te las enviamos?»'],
  ['filter', 'Solo tomar datos y pasarte al cliente', 'No cotiza ni cierra nada: entiende qué necesita, toma sus datos y te avisa.', '«Quiero una cotización» → «Con gusto. ¿Me compartes tu nombre y qué necesitas? Alguien del equipo te contacta enseguida.»'],
];
const COLLECT = [['nombre', 'Nombre'], ['telefono', 'Teléfono (WhatsApp ya lo da)'], ['correo', 'Correo'], ['ciudad', 'Ciudad o zona'], ['interes', 'Qué le interesa'], ['presupuesto', 'Presupuesto'], ['fecha', 'Fecha o momento'], ['personas', 'Número de personas']];
const SOURCES = [
  ['url', 'Mi página web', 'De ahí tomamos lo que vendes, tu horario, tu logo, tus colores y tu tono. También sirve tu menú en línea o una hoja de Google Sheets.'],
  ['file', 'Mis archivos', 'Tu menú, tu lista de precios, tus políticas: PDF, Word, Excel, PowerPoint o fotos. Varios a la vez.'],
  ['text', 'Lo escribo yo', 'Qué vendes y a qué precio, tu horario, dónde estás y lo que más te preguntan.'],
];
/** Lo mínimo para que pueda responder (el servidor aplica la misma regla). */
const MIN_INFO = 40;
const EMPTY_SECTIONS = { catalog: '', hours: '', location: '', faq: '', other: '' };
const FALLBACK = { scope: { role: 'assist', collect: ['nombre'], collect_other: '', prices: 'yes', unknown: 'confirm', forbidden: '', handoff_extra: '' }, style: { assistant_name: '', formality: 'tu', tone: 'cercano', emojis: 'few', length: 'corta' } };

const typeInfo = (key) => (state.meta.business_types || []).find((b) => b.key === key);
const typeDefaults = (key) => typeInfo(key)?.defaults || FALLBACK;
const copy = (o) => JSON.parse(JSON.stringify(o));
const newRequestId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`);
const infoChars = (w) => [w.company.description, w.knowledge.extra, ...w.knowledge.documents.flatMap((d) => Object.values(d.sections))].join('').trim().length;
const knows = (w, key) => w.knowledge.documents.some((d) => d.sections[key].trim());
const MAX_DOCUMENTS = 20;
/** Lo que no se pudo agregar la última vez, para decirlo después de volver a dibujar. */
let readProblems = [];
const wizardDocument = (r) => { const { name, url, sections } = documentFrom(r); return { name, url, sections: { ...EMPTY_SECTIONS, ...sections } }; };
const documentsText = (w) => w.knowledge.documents.map((d) => ({ name: d.name, text: Object.values(d.sections).join('\n') }));
const importEndpoint = (w) => `/api/onboarding/import${isSuper() && w.account_id ? `?account_id=${encodeURIComponent(w.account_id)}` : ''}`;

/** Lo que se crea con el asistente. Lo que no se toca queda con lo que corresponde al tipo de negocio. */
function model() {
  const type = (state.me.account || state.accounts.find((a) => a.id === state.accountId))?.business_type || 'otro';
  const d = typeDefaults(type);
  const w = draftModel('agent-new', {
    account_id: '',
    company: { name: state.me.account?.name || state.accounts.find((a) => a.id === state.accountId)?.name || '', business_type: type, description: '', location: '' },
    teach: { mode: 'url', url: '', text: '' },
    learned_from: '',
    truncated: false,
    knowledge: { documents: [], extra: '' },
    scope: copy(d.scope),
    style: copy(d.style),
    role_picked: false,
    personalized: false,
    prompt_override: null,
    // Lo que se vio de su marca en la página (logo, colores, contacto): se revisa en la pantalla 2.
    identity: null,
    use_identity: null,
    // La página no dio información: su identidad espera a que la persona escriba lo demás.
    identity_waiting: false,
    request_id: '',
    // El horario de la cuenta: se propone ya elegido (leído de su información o el típico de su tipo de negocio).
    hours: { mode: '', open: '09:00', close: '18:00', detected: null, picked: false },
  });
  // Un borrador guardado antes de que existiera el horario lo recibe vacío.
  if (!w.hours) w.hours = { mode: '', open: '09:00', close: '18:00', detected: null, picked: false };
  // Uno de cuando todo se juntaba en las mismas secciones: pasa a ser su primer documento.
  if (!w.knowledge.documents) {
    const old = { ...EMPTY_SECTIONS, ...w.knowledge.sections };
    w.knowledge = { documents: Object.values(old).some((v) => v.trim()) ? [{ name: w.knowledge.sources?.[0] || 'Tu información', url: null, sections: old }] : [], extra: w.knowledge.extra || '' };
  }
  if (w.identity === undefined) { w.identity = null; w.use_identity = null; }
  return w;
}

/** Lo leído de su página: su identidad, su dirección y, si no lo ha elegido, su tipo de negocio y su trato. */
async function learnIdentity(w, identity) {
  if (!identity) {
    // Otra fuente sin identidad: la de la página anterior ya no corresponde, salvo que esté esperando este texto.
    if (!w.identity_waiting) Object.assign(w, { identity: null, use_identity: null });
    w.identity_waiting = false;
    return;
  }
  w.identity_waiting = false;
  w.identity = await identityFromSite(identity);
  w.use_identity = null;
  if (!w.company.name.trim() && w.identity.name) w.company.name = w.identity.name;
  if (!w.company.location.trim() && w.identity.contact.address) w.company.location = w.identity.contact.address;
  if (identity.business_type && w.company.business_type === 'otro' && typeInfo(identity.business_type)) {
    w.company.business_type = identity.business_type;
    applyTypeDefaults(w, identity.business_type);
  }
  if (!w.personalized && ['tu', 'usted'].includes(w.identity.voice.formality)) w.style.formality = w.identity.voice.formality;
}

/** Sus archivos también dicen qué tipo de negocio es y cómo les habla a sus clientes (si la persona no lo eligió). */
function learnStyle(w, r) {
  if (r.business_type && w.company.business_type === 'otro' && typeInfo(r.business_type)) {
    w.company.business_type = r.business_type;
    applyTypeDefaults(w, r.business_type);
  }
  if (!w.personalized && ['tu', 'usted'].includes(r.formality)) w.style.formality = r.formality;
}

/** Al cambiar el tipo de negocio, sus valores por omisión (salvo lo que la persona ya eligió). */
function applyTypeDefaults(w, type) {
  if (w.personalized) return;
  const d = typeDefaults(type);
  const role = w.role_picked ? w.scope.role : d.scope.role;
  const name = w.style.assistant_name;
  w.scope = { ...copy(d.scope), role };
  w.style = { ...copy(d.style), assistant_name: name };
}

/** La cuenta maestra lo asigna a otro perfil: nombre y giro son los de ese negocio, no los del perfil anterior. */
function useAccount(w, id) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return;
  w.company.name = account.name;
  w.company.business_type = account.business_type || 'otro';
  applyTypeDefaults(w, w.company.business_type);
}

/** Aviso temprano si el plan ya no permite más agentes (en lugar de fallar al final). */
function limitBanner() {
  const box = h('div');
  if (isSuper()) return box;
  api('GET', '/api/billing').then((b) => {
    const it = b.limits?.items?.find((i) => i.key === 'chatbots');
    if (it?.max && it.used >= it.max) fill(box, h('div', { class: 'banner warn' }, `Tu plan permite ${it.max} ${it.max === 1 ? 'agente' : 'agentes'} y ya los tienes. `, h('a', { href: '#/plan' }, 'Cambia de plan'), ' o edita uno de tus agentes.'));
  }).catch(() => undefined);
  return box;
}

const radioCard = (name, checked, onchange, title, help, extra) => h('label', { class: 'check plan-option' },
  h('input', { type: 'radio', name, checked, onchange }),
  h('span', {}, h('strong', {}, title), help ? h('div', { class: 'small muted' }, help) : null, extra || null));

/** Leer y crear tardan: si la persona se fue a otra sección mientras tanto, no se le regresa ni se le redibuja la pantalla. */
const inWizard = () => location.hash.split('?')[0] === '#/agentes/nuevo';

/** Solo la primera vez que se abre en esta visita: así «retomamos» no aparece al ir y volver entre pantallas. */
let opened = false;

export async function viewNewAgent(root, params) {
  const w = model();
  const second = params.get('paso') === '2';
  // Sin información todavía, la pantalla 2 no tiene con qué trabajar.
  if (second && infoChars(w) < MIN_INFO) { location.replace('#/agentes/nuevo'); return; }
  const resumed = !opened && (!!w.learned_from || infoChars(w) > 0);
  opened = true;
  root.append(
    h('h1', {}, 'Crea tu agente'),
    stepsBar(second ? 1 : 0),
    resumed ? h('div', { class: 'banner', role: 'status' }, 'Retomamos lo que llevabas de tu agente. ',
      h('button', { class: 'small', onclick: () => { discardDraft('agent-new'); location.hash = '#/agentes/nuevo'; render(); } }, 'Empezar de nuevo')) : null,
    limitBanner(),
  );
  root.append(second ? screenRole(w) : screenBusiness(w));
}

/* ------------------------------ Pantalla 1: tu negocio y de dónde aprende ------------------------------ */

function screenBusiness(w) {
  const picker = filePicker();
  const sourceBox = h('div');
  const drawSource = () => fill(sourceBox,
    w.teach.mode === 'url' ? field('Dirección de tu página', text(w.teach, 'url', { type: 'url', placeholder: 'https://www.minegocio.com', autocomplete: 'url' })) : null,
    w.teach.mode === 'file' ? picker.el : null,
    w.teach.mode === 'text' ? field('Tu información', area(w.teach, 'text', { big: true, maxlength: 50000, placeholder: 'Ej.: Somos una clínica dental en Monterrey. Limpieza $600 (45 min), blanqueamiento $3,500. Abrimos de lunes a viernes de 9 a 7. Aceptamos tarjeta.' })) : null);
  drawSource();
  const status = h('p', { class: 'small muted', role: 'status' });
  const next = h('button', { class: 'primary', onclick: () => learn() }, 'Siguiente →');

  async function learn() {
    const mode = w.teach.mode;
    // Con su página, el nombre se puede tomar de ahí.
    if (!w.company.name.trim() && mode !== 'url') return toast('Escribe el nombre de tu negocio', true);
    const files = picker.files();
    const source = mode === 'url' ? w.teach.url.trim() : mode === 'file' ? files.map((f) => `${f.name}:${f.size}`).join('|') : w.teach.text.trim();
    const signature = `${mode}:${source}`;
    const enough = mode === 'text' ? source.length >= 20 : !!source;
    if (!enough) {
      // Volvió de la pantalla 2 sin cambiar nada: ya aprendió lo necesario.
      if (infoChars(w) >= MIN_INFO && w.learned_from) { location.hash = '#/agentes/nuevo?paso=2'; return; }
      return toast(mode === 'url' ? 'Pega la dirección de tu página' : mode === 'file' ? 'Elige al menos un archivo de tu negocio' : 'Cuéntale un poco más: al menos un par de frases sobre tu negocio', true);
    }
    if (signature === w.learned_from && infoChars(w) >= MIN_INFO) { location.hash = '#/agentes/nuevo?paso=2'; return; }
    next.disabled = true;
    readProblems = [];
    status.textContent = 'Leyendo tu información… puede tardar hasta un minuto.';
    try {
      const read = mode === 'file' ? await readFiles(files) : [await importFrom(importEndpoint(w), mode === 'url' ? { url: source } : { text: source })];
      if (!read) return;
      await learnIdentity(w, read[0].identity);
      if (read[0].needs_text) return withoutInfo(read[0].notice);
      w.knowledge = { documents: mergeDocs([], read.map(wizardDocument)), extra: '' };
      w.company.description = read.map((r) => r.description).find(Boolean) || w.company.description;
      w.truncated = read.some((r) => r.truncated);
      learnStyle(w, { business_type: read.map((r) => r.business_type).find(Boolean), formality: read.map((r) => r.formality).find(Boolean) });
      // Lo leído de una fuente anterior (u otro borrador) no se propone para esta.
      w.hours.detected = null;
      learnedHours(w, read.map((r) => r.hours).find(Boolean));
    } catch (e) {
      if (mode !== 'text') {
        status.textContent = '';
        next.disabled = false;
        return toast(`${e.message} Si prefieres, elige «Lo escribo yo» y pega tu información.`, true);
      }
      // No se pudo ordenar el texto (IA ocupada o sin saldo): se usa tal cual lo escribió.
      await learnIdentity(w, null);
      w.hours.detected = null;
      w.knowledge = { documents: [], extra: source };
      w.truncated = false;
    }
    w.learned_from = signature;
    next.disabled = false;
    status.textContent = '';
    if (infoChars(w) < MIN_INFO) return toast('Encontramos muy poca información de tu negocio. Prueba con otra fuente o escríbela tú.', true);
    w.prompt_override = null;
    // Se fue (aunque ya haya vuelto): esta pantalla ya no está, y la nueva sigue con lo leído al presionar «Siguiente».
    if (!next.isConnected) return toast('Ya leímos tu información. En «Crear agente», presiona «Siguiente» para seguir.');
    if (!w.company.name.trim()) return toast('Escribe el nombre de tu negocio', true);
    location.hash = '#/agentes/nuevo?paso=2';
  }

  /** Lee los archivos y muestra cuál va. Si alguno falla se queda en la lista con su motivo; `null`: no siguió. */
  async function readFiles(files) {
    let done = 0;
    let failed = 0;
    const problems = [];
    picker.setBusy(true);
    const results = await readAll(importEndpoint(w), files.map((file) => ({ file })), (i, state, message) => {
      if (state !== 'reading') done++;
      if (state === 'error') { failed++; problems[i] = message; }
      if (files.length > 1) status.textContent = `Leyendo… ${done} de ${files.length} listos.`;
      picker.setState(files[i], state, message);
    });
    picker.setBusy(false);
    const read = results.filter(Boolean);
    if (!failed) return read;
    status.textContent = '';
    next.disabled = false;
    if (!read.length && !next.isConnected) { toast('No se pudo leer ningún archivo. Vuelve a «Crear agente» para elegirlos otra vez o escribir tu información.', true); return null; }
    if (!read.length) { toast('No se pudo leer. Revisa el motivo junto a cada archivo, o elige «Lo escribo yo».', true); return null; }
    // En otra sección no se le pregunta: se sigue con lo demás y el segundo paso dice qué faltó.
    if (!next.isConnected) {
      readProblems = files.flatMap((f, i) => results[i] ? [] : [{ name: f.name, message: problems[i] }]);
      return read;
    }
    const go = await confirmAction(`${failed === 1 ? 'Un archivo no se pudo leer' : `${failed} archivos no se pudieron leer`}. ¿Seguimos con lo demás? Después puedes agregarlo.`, 'Seguir');
    return go ? read : null;
  }

  /** La página se abrió sin dar información: queda su identidad y lo que ya había aprendido; si no había nada, lo escribe. */
  function withoutInfo(notice) {
    if (infoChars(w) >= MIN_INFO) {
      if (!next.isConnected) return toast('Tu página no trae más información. En «Crear agente», presiona «Siguiente» para seguir con lo que ya había aprendido.');
      toast('Tu página no trae más información. Seguimos con lo que ya había aprendido.');
      location.hash = '#/agentes/nuevo?paso=2';
      return;
    }
    w.identity_waiting = true;
    w.learned_from = '';
    w.teach.mode = 'text';
    if (!inWizard()) return toast('Tu página casi no tiene texto. Vuelve a «Crear agente» y escribe ahí la información de tu negocio.', true);
    toast(notice || (w.identity?.logo || w.identity?.colors.primary
      ? 'Ya tomamos tu logo y tus colores. Falta la información de tu negocio: escríbela aquí.'
      : 'Abrimos tu página, pero casi no tiene texto. Escribe aquí la información de tu negocio.'), true);
    render();
  }

  const types = (state.meta.business_types || []).map((b) => [b.key, b.label]);
  const form = h('div', { class: 'card stack wizard-step' },
    accountPicker(w, (id) => { useAccount(w, id); render(); }),
    h('fieldset', { class: 'field' },
      h('legend', {}, '¿De dónde aprende tu agente?'),
      h('p', { class: 'small muted', style: 'margin:0 0 8px' }, 'Solo responderá con lo que le enseñes; si algo no está, dirá que lo confirma con tu equipo.'),
      SOURCES.map(([mode, title, help]) => radioCard('teach-mode', w.teach.mode === mode, () => { w.teach.mode = mode; drawSource(); }, title, help)),
      sourceBox),
    h('div', { class: 'grid' },
      field('Nombre de tu negocio', text(w.company, 'name', { placeholder: 'Clínica Sonrisa', maxlength: 120, autocomplete: 'organization' })),
      field('Tipo de negocio', select(w.company, 'business_type', types, (v) => applyTypeDefaults(w, v)))),
    h('div', { class: 'row between' }, status, next));
  // Al lado del formulario, lo que va a pasar con lo que escriba (en el celular queda abajo).
  return h('div', { class: 'wizard-layout' }, form,
    h('aside', { class: 'wizard-aside', 'aria-labelledby': 'wizard-aside-title' },
      h('h2', { id: 'wizard-aside-title' }, 'Qué hace tu agente con esto'),
      h('ul', {},
        h('li', {}, h('strong', {}, 'Lo ordena por ti. '), 'Separa tus productos y precios, horario, ubicación y preguntas frecuentes; en el siguiente paso lo revisas.'),
        h('li', {}, h('strong', {}, 'Toma tu identidad. '), 'De tu página web saca tu logo, tus colores, tu tono y tus datos, para tu chat web, tus reservas y tus cotizaciones. Tú los revisas antes de guardarlos.'),
        h('li', {}, h('strong', {}, 'No inventa. '), 'Solo contesta precios, horarios y enlaces que estén en tu información; si falta algo, dice que lo confirma con tu equipo.'),
        h('li', {}, h('strong', {}, 'Lo pruebas antes. '), 'Le escribes como si fueras un cliente y, cuando te guste, lo conectas a tu WhatsApp.'))));
}

/* ------------------------------ Pantalla 2: qué hará (y personalizar, opcional) ------------------------------ */

function screenRole(w) {
  const suggested = typeDefaults(w.company.business_type).scope.role;
  const typeLabel = typeInfo(w.company.business_type)?.label || 'tu tipo de negocio';
  const chips = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' });
  const drawChips = () => fill(chips, Object.entries(SECTION_LABELS).map(([k, l]) => knows(w, k) ? h('span', { class: 'chip done' }, icon('check', 14), l) : h('span', { class: 'chip muted' }, l)),
    w.knowledge.extra.trim() ? h('span', { class: 'chip done' }, icon('check', 14), 'Lo que escribiste') : null);
  drawChips();
  // Sin documentos (escribió sus datos y la IA no los ordenó), las secciones salen vacías para llenarlas a mano.
  if (!w.knowledge.documents.length) w.knowledge.documents = [{ name: 'Lo que escribiste', url: null, sections: { ...EMPTY_SECTIONS } }];
  const docs = w.knowledge.documents;
  const conflicts = h('div', { class: 'stack' });
  const drawConflicts = () => fill(conflicts, conflictsNotice(documentsText(w)), privateNotice(docs, render));
  drawConflicts();
  // El primero muestra todas las secciones (para escribir lo que falte); los demás, solo lo que trajeron.
  const fieldsOf = (doc, all) => Object.entries(SECTION_LABELS).filter(([k]) => all || doc.sections[k].trim()).map(([k, l]) => field(l, area(doc.sections, k, { big: k === 'catalog', oninput: drawChips, onchange: drawConflicts })));
  const sections = h('div', { class: 'stack' }, docs.map((doc, i) => docs.length === 1 ? fieldsOf(doc, true) : h('details', { class: 'teach-doc' },
    h('summary', { translate: 'no' }, h('strong', {}, doc.name)),
    fieldsOf(doc, i === 0),
    h('button', { type: 'button', class: 'small', 'aria-label': `Quitar ${doc.name}`, onclick: () => { w.knowledge.documents = docs.filter((d) => d !== doc); w.learned_from = ''; render(); } }, 'Quitar'))));
  const learned = h('div', { class: 'card stack' },
    h('h2', { style: 'margin:0' }, `Esto aprendió de ${w.company.name || 'tu negocio'}`),
    h('p', { class: 'small muted', style: 'margin:0' }, `Leímos: ${docs.map((d) => d.name).join(' · ')}.${w.truncated ? ' Era muy largo: solo se leyó el inicio.' : ''}`),
    readProblems.length ? h('div', { class: 'banner warn', role: 'alert' }, h('strong', {}, 'Esto no se agregó'), readProblems.map((p) => h('p', { style: 'margin:4px 0 0' }, h('span', { translate: 'no' }, p.name), ': ', h('span', {}, p.message)))) : null,
    conflicts,
    field('Cómo se presenta tu negocio', area(w.company, 'description', { maxlength: 2000, placeholder: 'Clínica dental familiar en Monterrey: limpiezas, ortodoncia y blanqueamiento.' }), 'Una o dos frases.'),
    chips,
    h('details', {}, h('summary', {}, 'Revisar o corregir lo que aprendió'),
      sections,
      teachBox({ endpoint: importEndpoint(w), title: 'Agregar más', button: 'Leer y agregar', intro: 'Se agrega a lo que ya aprendió. Si es un archivo que ya habías subido, lo reemplaza.', onRead: async (read, failed) => {
        readProblems = failed;
        const fresh = [];
        for (const r of read) {
          if (!w.identity && r.identity) await learnIdentity(w, r.identity);
          if (r.needs_text) continue;
          fresh.push(wizardDocument(r));
          if (r.description && !w.company.description.trim()) w.company.description = r.description;
          if (!w.hours.detected) learnedHours(w, r.hours);
          learnStyle(w, r);
        }
        const merged = mergeDocs(w.knowledge.documents.filter((d) => Object.values(d.sections).some((v) => v.trim())), fresh);
        w.knowledge.documents = merged.slice(0, MAX_DOCUMENTS);
        if (merged.length > MAX_DOCUMENTS) readProblems = [...readProblems, ...merged.slice(MAX_DOCUMENTS).map((d) => ({ name: d.name, message: `Aquí caben ${MAX_DOCUMENTS}; agrégalo cuando termines de crear tu agente.` }))];
        w.prompt_override = null;
        const empty = read.find((r) => r.needs_text);
        toast(empty ? empty.notice || 'Abrimos tu página, pero no encontramos información de tu negocio.' : 'Listo: lo agregamos a lo que ya sabía', !!empty);
        if (inWizard()) render();
      } }),
      field('Algo más que deba saber (opcional)', area(w.knowledge, 'extra', { maxlength: 20000, placeholder: 'Formas de pago, promociones vigentes, políticas…', oninput: drawChips }))));

  const roles = h('fieldset', { class: 'field card' },
    h('legend', {}, h('strong', {}, '¿Qué hará tu agente?')),
    ROLES.map(([v, title, help, example]) => radioCard('agent-role', w.scope.role === v, () => { w.scope.role = v; w.role_picked = true; },
      title, help, [
        v === suggested ? h('span', { class: 'badge green', style: 'margin-left:0' }, 'Recomendado para tu tipo de negocio') : null,
        h('div', { class: 'small muted', style: 'font-style:italic;margin-top:4px' }, example)])));

  const personal = h('details', { class: 'card' },
    h('summary', {}, h('strong', {}, 'Personalizar (opcional)'), h('span', { class: 'muted small' }, ` · Ya está ajustado para ${typeLabel.toLowerCase()}. Cámbialo solo si quieres.`)),
    h('h3', {}, 'Cómo habla'),
    h('div', { class: 'grid' },
      field('¿Con qué nombre se presenta? (opcional)', text(w.style, 'assistant_name', { placeholder: 'Sofi', maxlength: 60 }), 'Si lo dejas vacío, se presenta como el asistente de tu negocio.'),
      field('Trato', select(w.style, 'formality', [['tu', 'De tú'], ['usted', 'De usted']])),
      field('Tono', select(w.style, 'tone', [['cercano', 'Cercano'], ['profesional', 'Profesional']])),
      field('Emojis', select(w.style, 'emojis', [['few', 'Algunos'], ['none', 'Ninguno']])),
      field('Largo de las respuestas', select(w.style, 'length', [['muy_corta', 'Muy cortas'], ['corta', 'Cortas'], ['media', 'Medias']]))),
    h('h3', {}, 'Qué datos le pide al cliente'),
    h('div', { class: 'row', style: 'flex-wrap:wrap' }, COLLECT.map(([k, l]) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: w.scope.collect.includes(k), onchange: (e) => { w.scope.collect = e.target.checked ? [...w.scope.collect, k] : w.scope.collect.filter((x) => x !== k); } }), l))),
    field('Otros datos (uno por renglón)', area(w.scope, 'collect_other', { placeholder: 'Si es cliente nuevo\nMarca del auto' })),
    h('h3', {}, 'Límites'),
    h('div', { class: 'grid' },
      field('¿Puede dar precios?', select(w.scope, 'prices', [['yes', 'Sí, los que le enseñaste'], ['no', 'No: una persona cotiza']])),
      field('Si no sabe algo…', select(w.scope, 'unknown', [['confirm', 'Dice que lo confirmará con tu equipo'], ['handoff', 'Te pasa la conversación']]))),
    field('Temas que NO debe tocar (opcional, separados por coma)', text(w.scope, 'forbidden', { placeholder: 'diagnósticos médicos, política' })),
    field('Cuándo debe pasarte al cliente, además de lo normal (opcional)', area(w.scope, 'handoff_extra', { placeholder: 'Menciona una urgencia\nQuiere facturar' })),
    field('Dirección o zona del negocio (opcional)', text(w.company, 'location', { placeholder: 'Av. Juárez 123, Monterrey' })),
    promptDetails(w));
  // Cualquier cambio aquí cuenta como personalizado: cambiar el tipo de negocio ya no lo pisa.
  personal.addEventListener('change', () => { w.personalized = true; });
  personal.addEventListener('input', () => { w.personalized = true; });

  // Solo si la cuenta aún no guarda su horario: con el segundo agente ya no se vuelve a preguntar.
  const hoursBox = h('div', { 'aria-live': 'polite' });
  let askHours = false;
  const hoursReady = needsHours(w).then((ask) => {
    askHours = ask;
    if (ask) fill(hoursBox, hoursCard(w));
  });

  const identity = identityCard(w);
  const errorBox = h('div');
  const create = h('button', { class: 'primary', onclick: async () => {
    if (!w.company.name.trim()) return toast('Escribe el nombre de tu negocio', true);
    await hoursReady;
    const badHours = askHours ? hoursProblem(w.hours) : null;
    if (badHours) return toast(badHours, true);
    if (infoChars(w) < MIN_INFO) return toast('Cuéntale un poco más de tu negocio en «Esto aprendió»: con tan poca información no podrá responder.', true);
    const saveIt = await identity?.wanted();
    const wrong = saveIt && identity.card.querySelector('input:invalid');
    if (wrong) { wrong.closest('details').open = true; wrong.focus(); return toast('Revisa el correo: no parece una dirección completa.', true); }
    if (!w.request_id) w.request_id = newRequestId();
    create.disabled = true;
    fill(errorBox);
    try {
      // Antes que el agente: así su chat web ya nace con su color. Se puede repetir sin problema si algo falla después.
      // Un problema con el logo o un dato no detiene al agente: se avisa al final.
      const lost = saveIt ? await saveIdentity({ ...w.identity, name: w.company.name, description: w.company.description.slice(0, 1000) }, accountQuery(w), { onlyFilled: true }).then(() => null, (e) => e) : null;
      const bot = await api('POST', '/api/chatbots/wizard', {
        company: w.company, scope: w.scope, style: w.style, knowledge: w.knowledge, request_id: w.request_id,
        ...(w.prompt_override ? { prompt_override: w.prompt_override } : {}),
        ...(isSuper() && w.account_id ? { account_id: w.account_id } : {}),
        ...(askHours && weeklyHours(w.hours) ? { hours: weeklyHours(w.hours) } : {}),
      });
      discardDraft('agent-new');
      hoursAsked = { key: null, ask: null };
      state.bots = [];
      const stayed = inWizard();
      if (stayed) location.hash = `#/bot/${bot.id}/empezar`;
      if (lost) toast(`Tu agente quedó creado, pero no se guardó toda tu identidad: ${lost.message} Complétala en Ajustes, Identidad.`, true);
      // Si está viendo la lista de agentes, se actualiza para que aparezca el nuevo.
      if (location.hash === '#/agentes') render();
      if (!lost && !stayed) toast('Tu agente quedó creado. Ábrelo en «Agentes» para probarlo y conectarlo.');
    } catch (e) {
      create.disabled = false;
      const limit = e.issues?.includes('limit_reached');
      fill(errorBox, limit ? upgradeCard(e) : h('div', { class: 'banner danger', role: 'alert' }, e.message));
      toast(limit ? 'Tu plan ya no permite más agentes' : e.message, true);
    }
  } }, 'Crear mi agente');

  return h('div', { class: 'stack' },
    learned,
    identity?.card,
    roles,
    hoursBox,
    personal,
    errorBox,
    h('p', { class: 'help', style: 'margin:0' }, 'Nace apagado: lo pruebas en el siguiente paso y se enciende solo cuando conectes tu WhatsApp.'),
    h('div', { class: 'row between' }, h('a', { class: 'btn', href: '#/agentes/nuevo' }, '← Atrás'), create));
}

const accountQuery = (w) => (isSuper() && w.account_id ? `?account_id=${encodeURIComponent(w.account_id)}` : acct());

/** «Tu identidad»: lo que se tomó de su página, para corregirlo antes de guardarlo. Sin página, no aparece. */
function identityCard(w) {
  const m = w.identity;
  if (!m) return null;
  m.name = w.company.name;
  const preview = chatPreview(m);
  const body = h('div', { class: 'stack' },
    h('div', { class: 'identity-card' },
      h('div', {}, logoControl(m, preview.draw), colorFields(m, preview.draw)),
      preview.box),
    h('details', {}, h('summary', {}, 'Revisar cómo hablas y tus datos de contacto'), voiceFields(m, preview.draw), contactFields(m)));
  const note = h('p', { class: 'small muted', style: 'margin:0' }, 'Lo tomamos de tu página. Se usa en tu chat web, tu página de reservas y tus cotizaciones; lo cambias cuando quieras en Ajustes, Identidad.');
  const use = h('input', { type: 'checkbox', checked: w.use_identity !== false, onchange: (e) => { w.use_identity = e.target.checked; body.hidden = !e.target.checked; } });
  body.hidden = w.use_identity === false;
  // Si la cuenta ya tenía su identidad (este es otro agente), no se reemplaza sin que lo pida. Mientras la persona no
  // elija, `use_identity` sigue en null: se decide al crear, con la respuesta en la mano.
  const known = identityKnown(w).then((has) => {
    if (has) note.textContent = 'Tu negocio ya tiene una identidad guardada. Márcalo solo si quieres reemplazarla con la de esta página.';
    if (has && w.use_identity === null) { use.checked = false; body.hidden = true; }
    return has;
  });
  const wanted = async () => { const has = await known; return w.use_identity ?? !has; };
  const card = h('section', { class: 'card stack', 'aria-labelledby': 'wizard-identity' },
    h('h2', { id: 'wizard-identity', style: 'margin:0' }, 'Tu identidad'), note,
    h('label', { class: 'check' }, use, 'Usar este logo, colores y datos'),
    body);
  return { card, wanted };
}

/** ¿La cuenta ya guardó su identidad? Si no se puede saber, se cuenta como que sí: nunca se pisa por accidente. */
const identityKnown = (w) => api('GET', `/api/brand-identity${accountQuery(w)}`).then((b) => !!(b.has_logo || b.profile.colors?.primary)).catch(() => true);

/**
 * ¿Hay que preguntar el horario? Solo si la cuenta aún no lo guarda. Se recuerda en esta visita (volver a dibujar la
 * pantalla no lo pide otra vez); si no se puede saber, se pregunta: el servidor nunca pisa uno ya guardado.
 */
let hoursAsked = { key: null, ask: null };
function needsHours(w) {
  const query = accountQuery(w);
  if (hoursAsked.key !== query) {
    hoursAsked = { key: query, ask: api('GET', `/api/onboarding/setup${query}`).then((s) => s.sections?.find((x) => x.key === 'hours')?.state !== 'ok').catch(() => true) };
  }
  return hoursAsked.ask;
}

/** Las instrucciones que se generarán (casi nadie las necesita: se piden solo al abrir). */
function promptDetails(w) {
  const box = h('div', {}, h('p', { class: 'muted small' }, 'Preparando…'));
  const load = async () => {
    try {
      const d = await api('POST', '/api/chatbots/draft', { company: w.company, scope: w.scope, style: w.style, knowledge: w.knowledge, ...(isSuper() && w.account_id ? { account_id: w.account_id } : {}) });
      const local = { v: w.prompt_override ?? d.prompt };
      fill(box,
        area(local, 'v', { big: true, 'aria-label': 'Instrucciones del agente', oninput: () => { w.prompt_override = local.v.trim() && local.v !== d.prompt ? local.v : null; } }),
        h('p', { class: 'small muted' }, 'Si las cambias aquí, se usan tal cual al crear el agente. Si después cambias otras opciones, vuelve a generarlas.'),
        h('button', { class: 'small', type: 'button', onclick: () => { w.prompt_override = null; load(); } }, 'Volver a generarlas'));
    } catch (e) { fill(box, h('p', { class: 'banner danger' }, e.message)); }
  };
  return h('details', { ontoggle: (e) => { if (e.currentTarget.open) load(); } }, h('summary', {}, 'Ver las instrucciones que se generarán'), box);
}
