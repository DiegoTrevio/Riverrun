import { agentTestsCard, pendingChanges, versionHistory } from './agent-versions.js';
import { semanticActivation } from './semantic-activation.js';
import { socialNetworks, tabConnections } from './agent-connections.js';
import { ACTIONS, triggerSummary } from './automation.js';
import { varsHelp } from './vars-help.js';
import { channelIcon, channelStatusCell } from './channels.js';
import { api, area, check, clone, field, fill, fmtDate, h, lines, num, poll, run, select, state, text, toast, confirmAction, ask, named } from './core.js';
import { icon, okMark } from './icons.js';
import { discardDraft, draftModel, draftNotice, draftVersion } from './editing.js';
import { importCard, importPreview } from './importer.js';
import { render } from './main.js';
import { tabPlayground } from './playground.js';
import { promptAssistant } from './prompt-assistant.js';
import { unansweredCard } from './unanswered.js';
import { quoteBuilderCard } from './quote-builder.js';
import { accountLabel, accountName, isSuper, aiLock, aiPaused } from './session.js';

/* ------------------------------ Chatbot ------------------------------ */

// Una sola fila en el orden en que se usa: qué hace, qué sabe, sus fotos, probarlo y conectarlo. Lo demás, en "Más ajustes".
const TABS = [['instrucciones', 'Instrucciones'], ['conocimiento', 'Información'], ['imagenes', 'Fotos y archivos'], ['probar', 'Probar'], ['conexiones', 'Conexiones'], ['preguntas', 'Más ajustes']];
const MORE_TABS = [['preguntas', 'Preguntas en orden'], ['activacion', 'Cuándo responde'], ['avisos', 'Avisos al equipo'], ['cotizaciones', 'Cotizaciones']];

const TAB_ALIASES = { general: 'instrucciones', personalidad: 'instrucciones', datos: 'preguntas', flujo: 'instrucciones', ia: 'instrucciones', avanzado: 'instrucciones', reglas: 'instrucciones' };

export const dataLabel = (key) => key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** Marca si el sistema hace cumplir un ajuste o si es una guía para la IA. */
const guaranteed = () => h('span', { class: 'badge green', title: 'El sistema lo revisa antes de enviar cada respuesta: si no se cumple, la corrige o pide otra a la IA.' }, 'Garantizado');

const guide = () => h('span', { class: 'badge', title: 'Instrucción para la IA. La sigue casi siempre; compruébalo en Probar.' }, 'Guía');

const tag = (label, badge) => h('span', {}, label, ' ', badge);

export async function viewBot(root, id, tab, params = new URLSearchParams()) {
  tab = TAB_ALIASES[tab] || tab || 'instrucciones';
  const published = await api('GET', `/api/chatbots/${id}`);
  const versions = await api('GET', `/api/chatbots/${id}/versions`);
  const bot = {...published,...versions.draft_bot,channels:published.channels,photo_warnings:versions.draft_photo_warnings,_draftRevision:versions.draft.revision};
  if (!root.isConnected) return;
  bot._versions = versions;
  const more = MORE_TABS.some(([k]) => k === tab);
  root.append(
    h('a', { href: '#/agentes', class: 'breadcrumb' }, '← Agentes'),
    h('div', { class: 'row between agent-head' },
      h('div', { class: 'row', style: 'gap:12px' }, h('h1', { style: 'margin:0' }, bot.name), statusSwitch(bot)),
      h('div', { class: 'row' },
        tab === 'probar' ? null : h('a', { class: 'btn primary', href: `#/bot/${bot.id}/probar` }, 'Probar'),
        h('a', { class: 'btn', href: `#/conversations?chatbot_id=${bot.id}` }, 'Conversaciones'))),
    await setupSteps(bot, tab),
    pendingChanges(bot, versions),
    h('nav', { class: 'tabs agent-tabs', 'aria-label': 'Secciones del agente' }, TABS.map(([k, l]) => { const active = k === tab || (k === 'preguntas' && more); return h('a', { href: `#/bot/${id}/${k}`, class: active ? 'active' : '', 'aria-current': active ? 'page' : null }, l); })),
    more ? h('nav', { class: 'tabs sub-tabs', 'aria-label': 'Más ajustes' }, MORE_TABS.map(([k, l]) => h('a', { href: `#/bot/${id}/${k}`, class: k === tab ? 'active' : '', 'aria-current': k === tab ? 'page' : null }, l))) : null,
  );
  // En el celular las pestañas se deslizan: la abierta siempre queda a la vista.
  const tabs = root.querySelector('.agent-tabs');
  const current = tabs.querySelector('.active');
  if (current) tabs.scrollLeft = current.offsetLeft - tabs.offsetLeft - 16;
  const guidance = {
    instrucciones: 'Escribe cómo debe atender tu agente, como se lo explicarías a un empleado nuevo.',
    conexiones: 'Conecta WhatsApp u otros canales. Cada teléfono tiene su propio código QR.',
    preguntas: 'Preguntas que el agente hace siempre y en orden (opcional). Las respuestas se guardan solas.',
    activacion: 'Cuándo responde el agente y cuándo se pone en pausa (opcional).',
    avisos: 'Cuándo avisarle a tu equipo (opcional).',
    cotizaciones: 'El agente envía cotizaciones en PDF con tu formato y tu lista de precios (opcional).',
    conocimiento: 'Lo que tu agente sabe: precios, servicios, horarios y condiciones. Solo afirma lo que esté aquí.',
    imagenes: 'Fotos que el agente puede enviar y cuándo.',
    probar: '',
  };
  if (guidance[tab] !== '') root.append(h('p', { class: 'help', style: 'margin:0 0 20px' }, guidance[tab] || guidance.instrucciones));
  const body = h('div');
  root.append(body);
  const views = { instrucciones: tabInstructions, preguntas: tabQuestions, activacion: tabActivation, avisos: tabNotices, cotizaciones: tabQuotes, conocimiento: tabKnowledge, imagenes: tabImages, conexiones: tabConnections, probar: tabPlayground };
  await (views[tab] || tabInstructions)(body, tab==='probar'?published:bot, params);
  // Pruebas automáticas: opcionales, después del simulador.
  if (tab === 'probar') body.append(h('details', { class: 'card' }, h('summary', {}, 'Pruebas automáticas (opcional)'), h('div', { style: 'margin-top:14px' }, agentTestsCard(bot, versions))));
  if (tab !== 'probar' && tab !== 'conexiones') root.insertBefore(draftNotice(['general', 'personality', 'flow', 'rules', 'ai', 'questions', 'saved_messages', 'knowledge-new', 'photo-new', 'notice-new'].map((key) => `${bot.id}:${key}`), render), body);
}

/** Encendido o en pausa, con un clic (se aplica de inmediato en todas sus conexiones). */
function statusSwitch(bot) {
  return h('button', { class: `status-switch ${bot.active ? 'on' : ''}`, role: 'switch', 'aria-checked': String(!!bot.active), title: bot.active ? 'Pausar: deja de responder en todas sus conexiones' : 'Encender: empieza a responder', onclick: async () => {
    if (bot.active && !(await confirmAction('¿Pausar el agente? Dejará de responder en todas sus conexiones hasta que lo enciendas.'))) return;
    if (await run(() => api('PUT', `/api/chatbots/${bot.id}`, { active: !bot.active }), bot.active ? 'Agente en pausa' : 'Agente encendido')) render();
  } }, h('span', { class: 'dot', 'aria-hidden': 'true' }), bot.active ? 'Encendido' : bot.start_on_connect ? 'Se enciende al conectar' : 'En pausa');
}

/** Lo que falta para que el agente atienda, en orden. Desaparece cuando todo está listo. */
async function setupSteps(bot, tab) {
  const knowledge = await api('GET', `/api/chatbots/${bot.id}/knowledge`).catch(() => null);
  const connected = (bot.channels || []).some((c) => c.active && (c.type === 'whatsapp' ? c.connection_state === 'open' : c.type === 'zernio' ? !!c.config?.account_id && c.connection_state !== 'close' : c.connection_state !== 'close'));
  const steps = [
    [!!bot.personality.prompt.trim(), 'Escribe cómo atiende', `#/bot/${bot.id}/instrucciones`],
    [knowledge === null || knowledge.some((k) => k.active), 'Agrega tu información', `#/bot/${bot.id}/conocimiento`],
    [connected, 'Conecta WhatsApp u otro canal', (bot.channels || []).some((c) => c.type === 'whatsapp') ? `#/bot/${bot.id}/conexiones?new=1` : `#/bot/${bot.id}/empezar`],
    [!!bot.active, bot.start_on_connect ? 'Se enciende solo al conectar WhatsApp' : 'Enciéndelo', null],
  ];
  if (steps.every(([ok]) => ok)) return tab === 'instrucciones' ? extraSteps(bot) : null; // lo opcional, una sola vez: no en cada pestaña
  return h('div', { class: 'card setup-steps', 'aria-label': 'Para empezar a atender' },
    h('strong', {}, 'Para empezar a atender:'),
    h('ol', {}, steps.map(([ok, label, href], i) => h('li', { class: ok ? 'ok' : '' },
      h('span', { class: 'mark', 'aria-hidden': 'true' }, ok ? icon('check', 14) : String(i + 1)),
      ok || !href ? h('span', {}, label, ok ? h('span', { class: 'sr-only' }, ' (listo)') : '') : h('a', { href }, label)))));
}

const extrasHiddenKey = (bot) => `riverrun:extras-hidden:${bot.id}`;

/**
 * Ya atiende: lo que lo hace atender mejor, cada cosa a un clic (horario, cotizaciones en PDF y redes sociales).
 * Es opcional: se oculta cuando todo está hecho o si la persona lo cierra.
 */
async function extraSteps(bot) {
  try { if (localStorage.getItem(extrasHiddenKey(bot))) return null; } catch { /* sin almacenamiento */ }
  const setup = await api('GET', `/api/onboarding/setup${isSuper() ? `?account_id=${bot.account_id}` : ''}`).catch(() => null);
  const hoursOk = setup?.sections?.find((x) => x.key === 'hours')?.state === 'ok';
  const quotesOk = !!bot.ai?.quotes?.enabled;
  const socialOk = (!socialNetworks().length && !state.meta.meta_connect_enabled) || (bot.channels || []).some((c) => (c.type === 'zernio' && c.config?.connected) || !!c.config?.connected_via);
  const items = [
    [hoursOk, 'Pon tu horario', 'Para que diga bien cuándo abres', '#/automation/settings'],
    [quotesOk, 'Envía cotizaciones en PDF', 'Con tus precios y tu formato', `#/bot/${bot.id}/cotizaciones`],
    [socialOk, 'Contesta también en redes', 'Instagram, Facebook, TikTok y más', `#/bot/${bot.id}/empezar`],
  ].filter(([ok]) => !ok);
  if (!items.length) return null;
  const box = h('div', { class: 'card setup-steps', 'aria-label': 'Para atender mejor (opcional)' },
    h('div', { class: 'row between' },
      h('strong', {}, 'Para atender mejor (opcional):'),
      h('button', { class: 'small', type: 'button', 'aria-label': 'Ocultar sugerencias para atender mejor', onclick: () => { try { localStorage.setItem(extrasHiddenKey(bot), '1'); } catch { /* sin almacenamiento */ } box.remove(); document.querySelector('.agent-tabs a[aria-current]')?.focus(); } }, 'Ocultar')),
    h('ul', {}, items.map(([, label, hint, href]) => h('li', {},
      h('span', { class: 'mark', 'aria-hidden': 'true' }, '+'),
      h('span', {}, h('a', { href }, label), h('span', { class: 'small muted' }, ` · ${hint}`))))));
  return box;
}

/** Tras actualizar el agente: sus conversaciones empiezan de cero con los cambios (la bienvenida y sus fotos vuelven a salir). */
function restartConversationsButton(bot) {
  return h('button', { title: 'Úsalo después de guardar cambios: cada conversación empieza de cero con la configuración nueva.', onclick: async () => {
    if (!(await confirmAction('¿Reiniciar las conversaciones de este agente? Cada una empieza de cero con la configuración nueva: el agente olvida lo platicado y vuelve a la primera etapa, y la bienvenida y sus fotos salen otra vez. Se conservan el historial, los datos de los clientes y quién atiende cada conversación.'))) return;
    const r = await run(() => api('POST', `/api/chatbots/${bot.id}/restart-conversations`));
    if (r) toast(r.restarted === 1 ? '1 conversación reiniciada' : `${r.restarted} conversaciones reiniciadas`);
  } }, 'Reiniciar conversaciones');
}

export function saveBar(onSave, extra, label = 'Guardar cambios') {
  let saving = false;
  const status = h('span', { class: 'small muted', role: 'status' });
  const button = h('button', { class: 'primary', onclick: async () => {
    if (saving) return;
    saving = true; button.disabled = true; status.textContent = 'Guardando…';
    try { await onSave(); status.textContent = ''; }
    catch (error) { status.textContent = 'No se guardó. Inténtalo de nuevo.'; toast(error.message, true); }
    finally { saving = false; button.disabled = false; }
  } }, label);
  return h('div', { class: 'sticky-save row' }, button, status, extra);
}

const draftSaveBar = (onSave, extra) => saveBar(onSave, extra, 'Guardar cambios');

async function saveBot(bot, patch) {
  const keys = Object.keys(patch).filter((key) => key !== 'rules' || patch.rules.verify_facts !== undefined).map((key) => `${bot.id}:${key === 'name' || key === 'active' ? 'general' : key === 'data_fields' ? 'questions' : key}`);
  const versions = keys.map((key) => [key, draftVersion(key)]);
  delete patch.active;
  // Guardar = aplicar: el cambio llega de inmediato a todas sus conexiones (y queda en el historial de versiones).
  const saved = await run(() => api('POST', `/api/chatbots/${bot.id}/version-apply`, {revision:bot._draftRevision,patch}), 'Cambios guardados');
  if (saved) versions.forEach(([key, version]) => discardDraft(key, version));
  return saved;
}

async function tabGeneral(root, bot) {
  const m = draftModel(`${bot.id}:general`, { name: bot.name, active: bot.active });
  const channels = bot.channels || [];
  const dup = { account_id: bot.account_id };
  const knowledge = await api('GET', `/api/chatbots/${bot.id}/knowledge`).catch(() => []);
  const steps = [
    [knowledge.some((k) => k.active), 'Tiene la información de tu negocio', 'conocimiento', 'Agrega precios, servicios, horarios y preguntas frecuentes: es lo único que puede afirmar.'],
    [!!bot.personality.prompt.trim(), 'Sabe quién es y a quién atiende', 'personalidad', 'Escribe en "Instrucciones" qué hace tu negocio y qué debe lograr el asistente.'],
    [channels.some((c) => c.active), 'Está en al menos un canal', 'conexiones', 'Conéctalo a tu WhatsApp u otro canal en "Conexiones".'],
    [bot.active, 'Está encendido', null, bot.start_on_connect ? 'Se encenderá solo al conectar su WhatsApp, o enciéndelo arriba con "Encender agente".' : 'Enciéndelo arriba con "Encender agente".'],
  ];
  void steps; void m;
  root.append(
    h('p', { class: 'help' }, '«Reiniciar conversaciones» hace que cada conversación de este agente empiece de cero con tu configuración actual.'),
    h('div', { class: 'row admin-actions' },
      restartConversationsButton(bot),
      h('span', { class: 'row', style: 'margin-left:auto' },
        isSuper() ? h('span', { style: 'min-width:180px' }, named(select(dup, 'account_id', state.accounts.map((a) => [a.id, accountLabel(a)])), 'Cuenta a la que se duplica')) : null,
        h('button', { onclick: async () => { const c = await run(() => api('POST', `/api/chatbots/${bot.id}/duplicate`, dup), 'Chatbot duplicado'); if (c) location.hash = `#/bot/${c.id}/general`; } }, isSuper() ? 'Duplicar en esa cuenta' : 'Duplicar'),
        h('button', { class: 'danger', onclick: async () => { if (await ask(`Escribe "${bot.name}" para eliminarlo (sus canales quedarán sin chatbot)`) === bot.name) { if (!(await run(() => api('DELETE', `/api/chatbots/${bot.id}`), 'Eliminado'))) return; location.hash = '#/'; } } }, 'Eliminar'))),
  );
}

/** Avisos de fotos: lo que piden las instrucciones no coincide con cómo están configuradas las fotos. */
function photoWarningsCard(bot) {
  const list = bot.photo_warnings || [];
  if (!list.length) return null;
  return h('div', { class: 'card', style: 'border-left:4px solid var(--danger)' },
    h('h2', { style: 'margin-top:0' }, 'Revisa tus fotos'),
    h('ul', { class: 'small', style: 'margin:0;padding-left:18px' }, list.map((w) => h('li', {}, w))),
    h('p', { class: 'small muted', style: 'margin-bottom:0' }, 'Se corrige en ', h('a', { href: `#/bot/${bot.id}/imagenes` }, 'Fotos'), ' o en el texto de las instrucciones.'));
}

async function tabInstructions(root, bot) {
  const m = draftModel(`${bot.id}:general`, { name: bot.name, active: bot.active });
  const p = draftModel(`${bot.id}:personality`, bot.personality);
  const f = draftModel(`${bot.id}:flow`, bot.flow);
  const warnings = photoWarningsCard(bot);
  if (warnings) root.append(warnings);
  const promptArea = area(p, 'prompt', { big: true, placeholder: 'Eres Mario, el asistente de Los Trompitos. Atiende de forma amable y breve. Ayuda a hacer pedidos. Pregunta qué quieren ordenar, la cantidad y si pasan a recoger o necesitan entrega. Para entrega, pide nombre y dirección. Haz una pregunta a la vez.' });
  // Pedir el cambio en palabras: se aplica con el mismo guardado de la página (queda en el historial de versiones).
  const assistant = promptAssistant({
    botId: bot.id,
    getPrompt: () => p.prompt,
    apply: async (prompt) => {
      const before = p.prompt;
      p.prompt = prompt; promptArea.value = prompt;
      if (await saveBot(bot, { ...m, personality: p, flow: f })) { render(); return true; }
      p.prompt = before; promptArea.value = before;
      return false;
    },
  });
  // Con instrucciones ya escritas, lo normal es pedir el cambio en palabras: el texto completo queda a un clic (y abierto
  // si todavía está vacío, si tiene cambios sin guardar o si la IA no está disponible para cambiarlo).
  const writing = !bot.personality.prompt.trim() || JSON.stringify([p.prompt, f]) !== JSON.stringify([bot.personality.prompt, bot.flow]) || !!aiPaused();
  const fullText = (content) => (writing ? content : [h('details', {}, h('summary', {}, 'Ver o editar las instrucciones completas'), content)]);
  root.append(
    h('div', { class: 'card' },
      assistant,
      h('div', { class: 'grid' },
        field('Nombre del agente', text(m, 'name')),
        field('Nombre con el que se presenta (opcional)', text(p, 'assistant_name', { placeholder: 'Mario' }))),
      ...fullText([
      field('Cómo debe atender', promptArea,
        ['Los precios, horarios y productos van en ', h('a', { href: `#/bot/${bot.id}/conocimiento` }, 'Información'), '. Los datos del cliente (nombre, dirección, pedido…) se guardan solos.']),
      field('¿Qué debe lograr? (opcional)', area(f, 'goal', { placeholder: 'Ayudar al cliente a completar su pedido y pasarlo al equipo para confirmarlo.' })),
      h('details', {}, h('summary', { class: 'small' }, 'Clientes que regresan'),
        field(tag('Empezar una solicitud nueva después de (horas sin actividad)', guaranteed()), num(f, 'new_request_after_hours', { min: 0, max: 2160 }),
          'Por omisión 24. Con 0, solo cuando el cliente pide otra vez algo ya resuelto. En cada solicitud nueva vuelven a contar el objetivo, las etapas, las preguntas, las fotos y los avisos «una vez».'))])),
    h('details', { class: 'card' }, h('summary', {}, 'Estilo de las respuestas'),
      h('div', { class: 'grid', style: 'margin-top:14px' },
        field('Trato', select(p, 'formality', [['tu', 'De tú'], ['usted', 'De usted']])),
        field('Largo', select(p, 'response_length', [['muy_corta', 'Muy cortas'], ['corta', 'Cortas'], ['media', 'Medianas'], ['detallada', 'Detalladas']])),
        field('Emojis', select(p, 'emojis', [['none', 'Ninguno'], ['few', 'Pocos'], ['normal', 'Libre']]))),
      field('Tono', h('input', { value: p.tone.join(', '), oninput: (e) => { p.tone = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); } })),
      field('Idioma', text(p, 'language'))),
    draftSaveBar(async () => { if (await saveBot(bot, { ...m, personality: p, flow: f })) render(); }),
  );
  const advanced = h('details', { class: 'card' }, h('summary', {}, 'Opciones avanzadas'));
  for (const [label, view] of [['Reglas y pasar con una persona', tabRules], ['Recorrido y modelo de IA', tabAdvanced], ['Historial de versiones', (el, b) => el.append(versionHistory(b, b._versions))], ['Duplicar, reiniciar o eliminar', tabGeneral]]) {
    const content = h('div', { style: 'margin-top:14px' });
    let loaded = false;
    const section = h('details', { style: 'margin-top:14px', ontoggle: async () => {
      if (!section.open || loaded) return;
      loaded = true;
      try { fill(content); await view(content, bot); }
      catch (error) { loaded = false; fill(content, h('p', { class: 'help' }, 'No se pudo cargar. Cierra y vuelve a abrir para reintentar.')); toast(error.message, true); }
    } }, h('summary', {}, label), content);
    advanced.append(section);
  }
  root.append(advanced);
}

/** Avance del recorrido en una conversación: etapa actual y si se cumplió el objetivo. */
export function flowCard(flow, c) {
  if (!flow || (!flow.goal && !flow.steps?.length)) return null;
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Recorrido'),
    c.goal_completed_at ? h('p', {}, h('span', { class: 'badge green' }, 'Objetivo cumplido'), ' ', h('span', { class: 'small muted' }, fmtDate(c.goal_completed_at))) : flow.goal ? h('p', { class: 'small' }, 'Objetivo: ', flow.goal) : null,
    flow.steps?.length ? h('ol', { class: 'small flow-steps' }, flow.steps.map((st, i) =>
      h('li', { class: i + 1 < (c.flow_step || 0) || (c.goal_completed_at && i + 1 <= (c.flow_step || 0)) ? 'done' : i + 1 === c.flow_step ? 'current' : '' }, st.title))) : null);
}

const CAT_LABELS = { general: 'General', servicios: 'Servicios', productos: 'Productos', precios: 'Precios', horarios: 'Horarios', ubicaciones: 'Ubicación y contacto', condiciones: 'Políticas y condiciones', preguntas_frecuentes: 'Preguntas frecuentes', promociones: 'Promociones', otro: 'Otro' };

const catLabel = (c) => CAT_LABELS[c] || c.replace(/_/g, ' ');

async function tabKnowledge(root, bot) {
  const [items, search] = await Promise.all([api('GET', `/api/chatbots/${bot.id}/knowledge`), api('GET', `/api/chatbots/${bot.id}/knowledge/index`)]);
  root.append(await unansweredCard(bot, render));
  let index = search;
  const indexStatus = h('p', { class: 'help', role: 'status' });
  const updateIndex = () => { indexStatus.textContent = index.available ? `${index.indexed_items} temas preparados · ${index.pending_items ?? 0} pendientes · ${index.essential_items ?? 0} esenciales. Los cambios se preparan automáticamente.` : 'La preparación por significado no está disponible. Tu agente continúa usando la información por palabras.'; };
  updateIndex();
  poll(async () => { if (!index.enabled || !index.pending_items) return; index = await api('GET', `/api/chatbots/${bot.id}/knowledge/index`); updateIndex(); }, 10000, root);
  // Cómo busca en la información: es técnico y opcional, va al final (primero, lo que el negocio llena).
  const searchCards = h('div');
  if (search.enabled) searchCards.append(h('div', { class: 'card' },
    h('strong', {}, search.available ? 'Búsqueda por significado' : 'Búsqueda por palabras'),
    indexStatus,
    h('a', { class: 'small', href: `#/logs?chatbot_id=${bot.id}` }, 'Ver detalles y errores de preparación'),
    search.available ? h('button', { class: 'small', onclick: async () => { if (await run(() => api('POST', `/api/chatbots/${bot.id}/knowledge/index`, {}), 'Conocimiento actualizado')) render(); } }, 'Preparar todo ahora') : null));
  searchCards.append(await semanticActivation(bot));
  const cats = state.meta.knowledge_categories;
  const catOptions = cats.map((c) => [c, catLabel(c)]);
  const newItem = draftModel(`${bot.id}:knowledge-new`, { category: 'general', title: '', content: '', always_include: false });
  const total = items.filter((i) => i.active).reduce((a, i) => a + i.title.length + i.content.length, 0);

  const itemView = (it) => {
    let m = draftModel(`${bot.id}:knowledge:${it.id}`, it);
    let editing = false;
    const box = h('div', { class: 'list-item', 'data-search': `${it.title} ${it.content}`.toLocaleLowerCase('es') });
    const draw = () => {
      fill(box, );
      if (!editing) {
        box.append(
          h('div', { class: 'row between' },
            h('div', {},
              h('span', { class: 'badge' }, catLabel(it.category)), ' ',
              h('strong', {}, it.title), ' ',
              !it.active ? h('span', { class: 'badge orange' }, 'inactivo') : null, ' ',
              it.always_include ? h('span', { class: 'badge green' }, 'siempre incluido') : null),
            h('div', { class: 'row' },
              h('button', { class: 'small', onclick: () => { editing = true; draw(); } }, 'Editar'),
              h('button', { class: 'small danger', onclick: async () => { if (await confirmAction('¿Eliminar?')) { if (!(await run(() => api('DELETE', `/api/knowledge/${it.id}`), 'Eliminado'))) return; render(); } } }, 'Eliminar'))),
          h('details', { style: 'margin-top:8px' }, h('summary', {}, it.content.slice(0, 150) + (it.content.length > 150 ? '… · Ver contenido' : ' · Ver contenido')), h('div', { class: 'pre muted' }, it.content)),
        );
      } else {
        box.append(
          draftNotice([`${bot.id}:knowledge:${it.id}`], render),
          h('div', { class: 'grid' }, field('Categoría', select(m, 'category', catOptions)), field('Título', text(m, 'title'))),
          field('Contenido', area(m, 'content', { big: true })),
          check(m, 'active', 'Activo'),
          check(m, 'always_include', 'Esencial: tenerlo siempre presente'),
          h('div', { class: 'row' },
            h('button', { class: 'primary', onclick: async () => { const version = draftVersion(`${bot.id}:knowledge:${it.id}`); if (await run(() => api('PUT', `/api/knowledge/${it.id}`, m), 'Guardado')) { discardDraft(`${bot.id}:knowledge:${it.id}`, version); render(); } } }, 'Guardar'),
            h('button', { onclick: () => { discardDraft(`${bot.id}:knowledge:${it.id}`); m = draftModel(`${bot.id}:knowledge:${it.id}`, it); editing = false; draw(); } }, 'Cancelar')),
        );
      }
    };
    draw();
    return box;
  };

  const preview = h('div');
  const sources = [...new Set(items.map((i) => i.source_url).filter(Boolean))];
  root.append(
    importCard({
      endpoint: `/api/chatbots/${bot.id}/knowledge/import`,
      url: sources[0] || '',
      title: items.length ? 'Actualizar desde mi página o archivo' : 'Llena todo por mí',
      button: 'Leer mi información',
      onResult: (data) => importPreview(preview, bot, data),
    }),
    ...(sources.length ? [h('p', { class: 'small muted', style: 'margin:-8px 0 16px' }, 'Información importada de ',
      sources.map((u) => [h('strong', {}, u), ' ', aiLock(h('button', { class: 'small', onclick: async () => {
        // Se vuelve a leer la página y se revisa antes de guardar (puede traer texto que no se ve en ella).
        const r = await run(() => api('POST', `/api/chatbots/${bot.id}/knowledge/import`, { url: u }));
        if (r?.sections) { importPreview(preview, bot, { ...r, source_url: u }); preview.scrollIntoView({ block: 'start' }); }
      } }, 'Volver a sincronizar'))]))] : []),
    preview,
    field('Buscar información cargada', h('input', { type: 'search', placeholder: 'Tema o contenido…', oninput: (e) => { const value = e.target.value.trim().toLocaleLowerCase('es'); root.querySelectorAll('[data-search]').forEach((item) => { item.hidden = !item.dataset.search.includes(value); }); } })),
    h('div', { class: 'card' },
      h('p', { style: 'margin-top:0' },
        'Agrega la información que necesita para responder: productos, precios, horarios y preguntas frecuentes.'),
      h('p', { class: 'small muted', style: 'margin-bottom:0' }, 'Escribe datos concretos, uno por renglón: "Limpieza dental: $600". ',
        total > bot.ai.knowledge_char_budget * 0.7
          ? `Tienes mucha información (${total.toLocaleString()} caracteres): en cada respuesta se usa la más relacionada con la pregunta. Marca como "esencial" lo que siempre deba tener presente.`
          : `${items.length} ${items.length === 1 ? 'tema' : 'temas'} cargados.`),
    ),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Agregar información'),
      field('Tema', text(newItem, 'title', { placeholder: 'Ej.: Menú y precios' })),
      field('Contenido', area(newItem, 'content', { big: true, placeholder: 'Habitación sencilla: $1,200 MXN por noche...\nHabitación doble: $1,650 MXN por noche...' })),
      h('details', {}, h('summary', {}, 'Más opciones'), field('Categoría', select(newItem, 'category', catOptions)), check(newItem, 'always_include', 'Tenerlo siempre presente')),
      h('button', { class: 'primary', onclick: async () => { const version = draftVersion(`${bot.id}:knowledge-new`); if (await run(() => api('POST', `/api/chatbots/${bot.id}/knowledge`, newItem), 'Agregado')) { discardDraft(`${bot.id}:knowledge-new`, version); render(); } } }, 'Agregar'),
    ),
    ...cats.filter((c) => items.some((i) => i.category === c)).map((c) =>
      h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, catLabel(c)), items.filter((i) => i.category === c).map(itemView))),
    ...(items.some((i) => !cats.includes(i.category)) ? [h('div', { class: 'card' }, h('h2', {}, 'Otras'), items.filter((i) => !cats.includes(i.category)).map(itemView))] : []),
    searchCards,
  );
}

/** Valores de "¿Cuándo se envía?" de una foto (las viejas quedan en "La IA decide"). */
const sendWhenDefaults = (w = {}) => ({ mode: 'ai', context: '', keywords: [], assistant_keywords: [], first_message: false, flow_steps: [], on_goal: false, on_booking: false, once: true, ...w });

/** Editor de "¿Cuándo se envía?": la IA decide, o el sistema la envía en los momentos que marques. */
/** ¿La foto tiene algún momento o condición para enviarse sola? */
const hasMoment = (w) => !!(w.context || w.keywords?.length || w.assistant_keywords?.length || w.first_message || w.flow_steps?.length || w.on_goal || w.on_booking);

function sendWhenEditor(w, bot) {
  const box = h('div');
  const steps = bot.flow?.steps || [];
  const draw = () => fill(box,
    field('¿Cuándo se envía?', select(w, 'mode', [['ai', 'La IA decide (según "Cuándo enviarla")'], ['rules', 'Solo en los momentos que marque aquí'], ['both', 'En estos momentos y también cuando la IA lo crea conveniente']], draw)),
    w.mode === 'ai' ? null : h('div', { class: 'list-item' },
      h('p', { class: 'small', style: 'margin-top:0' }, guaranteed(), ' El sistema la envía junto con la respuesta, aunque la IA no la elija, respetando el máximo de fotos por respuesta.'),
      w.mode === 'rules' ? h('p', { class: 'small muted', style: 'margin-top:0' }, 'Con «Solo en los momentos que marque aquí», marca al menos uno. Si tus Instrucciones dicen cuándo enviarla, usa «La IA decide» o «Ambos».') : null,
      field(tag('Enviar por contexto (la IA decide si se cumple)', guide()), area(w, 'context', { placeholder: 'Cuando el cliente quiera comparar habitaciones o el asistente le explique las opciones disponibles.' }), 'Describe la situación. La IA interpreta la conversación completa; no exige palabras exactas.'),
      field('Cuando el cliente escriba', lines(w, 'keywords', { placeholder: 'menú\nprecios\nubicación' }), 'Una por renglón. Si la vuelve a pedir, se reenvía.'),
      field('Cuando el asistente diga o pregunte', lines(w, 'assistant_keywords', { placeholder: 'qué tipo de habitación\ncuál prefieres' }), 'Una frase por renglón. Se comprueba en la respuesta que se envía al cliente.'),
      check(w, 'first_message', 'En la bienvenida (primera respuesta a un cliente nuevo)'),
      steps.length
        ? h('div', {}, h('span', { class: 'small' }, 'Al llegar a la etapa del recorrido: '), steps.map((st, i) => h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: w.flow_steps.includes(i + 1), onchange: (e) => { w.flow_steps = e.target.checked ? [...w.flow_steps, i + 1] : w.flow_steps.filter((x) => x !== i + 1); } }), `${i + 1}. ${st.title}`)))
        : null,
      check(w, 'on_goal', 'Al cumplirse el objetivo de la conversación'),
      check(w, 'on_booking', 'Al agendar una cita (p. ej. mapa o indicaciones)'),
      check(w, 'once', 'Solo una vez por conversación')));
  draw();
  return box;
}

/** Lo que acepta la biblioteca: fotos, videos, documentos y audio (el servidor revisa el tipo real del archivo). */
const LIBRARY_ACCEPT = 'image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,audio/mpeg,audio/ogg,audio/mp4,audio/wav,.m4a';
const KIND_ICON = { video: 'video', document: 'file', audio: 'audio' };
const KIND_NAME = { image: 'Foto', video: 'Video', document: 'Documento', audio: 'Audio' };
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Aviso de formato y tamaño: fotos hasta 5 MB (JPG o PNG se ven mejor en WhatsApp); videos, documentos y audio hasta 16 MB. */
function imageFileHint(input) {
  const hint = h('small', {}, 'Fotos JPG o PNG (máx. 5 MB); videos MP4, PDF, Word, Excel o audio (máx. 16 MB).');
  input.addEventListener('change', () => {
    const f = input.files[0];
    if (!f) return;
    const warn = [];
    const isImage = f.type.startsWith('image/');
    if (f.type === 'image/webp') warn.push('WEBP: en algunos teléfonos WhatsApp no la muestra bien; mejor JPG o PNG.');
    if (isImage && f.size > 5 * 1024 * 1024) warn.push('La foto pesa más de 5 MB: no se podrá subir; redúcela.');
    else if (!isImage && f.size > 16 * 1024 * 1024) warn.push(`Pesa ${mb(f.size)}: el máximo es 16 MB (el límite de WhatsApp); comprímelo.`);
    else if (isImage && f.size > 2 * 1024 * 1024) warn.push('Pesa más de 2 MB: tardará más en llegar; conviene reducirla.');
    else if (f.type.startsWith('video/') && f.type !== 'video/mp4') warn.push('Los videos MP4 son los que mejor se reproducen en todos los teléfonos.');
    hint.textContent = warn.join(' ') || 'Formato correcto.';
    hint.className = warn.length ? 'error' : '';
  });
  return hint;
}

/** Vista previa en la tarjeta: la foto, el video, o el ícono con el nombre del archivo. */
function libraryPreview(img) {
  const src = `/api/images/${img.id}/file?v=${encodeURIComponent(img.file_path)}`;
  const kind = img.kind || 'image';
  if (kind === 'image') return h('img', { src, alt: img.name, loading: 'lazy' });
  if (kind === 'video') return h('video', { src, controls: true, preload: 'metadata', 'aria-label': img.name });
  return h('div', { class: 'file-preview', role: 'img', 'aria-label': `${KIND_NAME[kind]}: ${img.file_name || img.name}` },
    h('span', { class: 'file-icon', 'aria-hidden': 'true' }, icon(KIND_ICON[kind] || 'paperclip', 36)), h('span', { class: 'small' }, img.file_name || img.name, ` · ${mb(img.size_bytes || 0)}`));
}

export async function tabImages(root, bot) {
  const images = await api('GET', `/api/chatbots/${bot.id}/images`);
  const warnings = photoWarningsCard(bot);
  if (warnings) root.append(warnings);
  const n = draftModel(`${bot.id}:photo-new`, { code: '', name: '', description: '', usage_rule: '', caption: '', send_when: sendWhenDefaults() });
  const fileInput = h('input', { type: 'file', accept: LIBRARY_ACCEPT, 'aria-label': 'Archivo' });
  const upload = async () => {
    if (!fileInput.files[0]) return toast('Selecciona un archivo', true);
    if (!n.name.trim()) return toast('Escribe el nombre (por ejemplo «Menú en PDF» o «Video del local»)', true);
    if (!n.code.trim()) { const base = questionKey(n.name); n.code = base; for (let i = 2; images.some((img) => img.code === n.code); i++) n.code = `${base}_${i}`; }
    const fd = new FormData();
    for (const [k, v] of Object.entries(n)) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : v);
    fd.append('file', fileInput.files[0]);
    const version = draftVersion(`${bot.id}:photo-new`);
    if (await run(() => api('POST', `/api/chatbots/${bot.id}/images`, fd, true), 'Agregado a la biblioteca')) { discardDraft(`${bot.id}:photo-new`, version); render(); }
  };
  const card = (img) => {
    const m = draftModel(`${bot.id}:photo:${img.id}`, { ...img, send_when: sendWhenDefaults(img.send_when) });
    const replace = h('input', { type: 'file', accept: LIBRARY_ACCEPT });
    const save = async () => {
      const fd = new FormData();
      for (const k of ['code', 'name', 'description', 'usage_rule', 'caption']) fd.append(k, m[k] ?? '');
      fd.append('send_when', JSON.stringify(m.send_when));
      fd.append('active', String(m.active));
      if (replace.files[0]) fd.append('file', replace.files[0]);
      const version = draftVersion(`${bot.id}:photo:${img.id}`);
      const r = await run(() => api('PUT', `/api/images/${img.id}`, fd, true), 'Guardado');
      if (r) discardDraft(`${bot.id}:photo:${img.id}`, version);
      if (r?.warning) toast(r.warning, true);
      if (r) render();
    };
    return h('div', { class: 'img-card' },
      libraryPreview(img),
      h('details', { class: 'body' },
        h('summary', {}, h('strong', {}, img.name), ' · ', KIND_NAME[img.kind || 'image'], ' · ', img.active ? 'Activo' : 'Inactivo', ' · Editar'),
        draftNotice([`${bot.id}:photo:${img.id}`], render),
        h('div', { class: 'row between' }, h('code', {}, img.code),
          h('span', {},
            m.send_when.mode !== 'ai' && hasMoment(m.send_when) ? h('span', { class: 'badge green' }, 'envío automático') : null,
            m.send_when.mode === 'rules' && !hasMoment(m.send_when) ? h('span', { class: 'badge orange', title: 'Marca al menos un momento en "Reglas de envío", o usa "La IA decide" o "Ambos".' }, 'sin momentos: nunca se envía') : null,
            ' ', !img.active ? h('span', { class: 'badge orange' }, 'inactiva') : null)),
        h('details', {}, h('summary', {}, 'Identificador avanzado'), field('ID (lo usa la IA)', text(m, 'code'))),
        field('Nombre', text(m, 'name')),
        field((img.kind || 'image') === 'image' ? 'Qué muestra' : 'Qué contiene', area(m, 'description')),
        field(tag('Cuándo enviarlo', guide()), area(m, 'usage_rule'), 'Para la IA (modos "La IA decide" y "Ambos").'),
        h('details', {}, h('summary', {}, 'Reglas de envío'), sendWhenEditor(m.send_when, bot)),
        field('Texto que lo acompaña (opcional)', text(m, 'caption')),
        check(m, 'active', 'Activo'),
        field('Reemplazar archivo', replace, imageFileHint(replace)),
        h('div', { class: 'row' },
          h('button', { class: 'primary small', onclick: save }, 'Guardar'),
          h('button', { class: 'small danger', onclick: async () => { if (await confirmAction(`¿Eliminar «${img.name}»?`)) { const r = await run(() => api('DELETE', `/api/images/${img.id}`), 'Eliminada'); if (!r) return; if (r.warning) toast(r.warning, true); render(); } } }, 'Eliminar'))),
    );
  };
  root.append(
    h('div', { class: 'card' },
      h('p', { class: 'muted' }, 'Sube fotos, videos y documentos (menú, catálogo, video del lugar…) y escribe cuándo enviarlos: el asistente los elige por el contexto. También puedes fijar reglas de envío (', guaranteed(), ').'),
      h('h2', {}, 'Agregar foto o archivo'),
      h('div', { class: 'grid' },
        h('details', {}, h('summary', {}, 'Identificador avanzado (automático)'), field('ID', text(n, 'code', { placeholder: 'Se genera del nombre' }), 'Puedes personalizarlo antes de subir.')),
        field('Nombre', text(n, 'name', { placeholder: 'Foto habitación doble · Menú en PDF · Video del recorrido' })),
        field('Archivo', fileInput, imageFileHint(fileInput))),
      field('Qué muestra o contiene', area(n, 'description', { placeholder: 'Habitación doble con dos camas matrimoniales y vista al mar · Menú completo con precios' })),
      field(tag('Cuándo enviarlo', guide()), area(n, 'usage_rule', { placeholder: 'Cuando el cliente pregunte por la habitación doble o pida fotos de las habitaciones' }), 'Para la IA (modos "La IA decide" y "Ambos"). También puedes pedirla en tus Instrucciones por su ID.'),
      h('details', {}, h('summary', {}, 'Reglas de envío (opcional)'), sendWhenEditor(n.send_when, bot)),
      field('Texto que lo acompaña (opcional)', text(n, 'caption')),
      h('button', { class: 'primary', onclick: upload }, 'Subir'),
    ),
    h('div', { class: 'grid' }, images.map(card)),
    savedMessagesCard(bot, images),
  );
}

function withMessageCodes(list) {
  const used = new Set(list.filter((item) => item.code).map((item) => item.code));
  return list.map((item) => { if (item.code) return item; const base = questionKey(item.title || 'mensaje'); let code = base; for (let i = 2; used.has(code); i++) code = `${base}_${i}`; used.add(code); return { ...item, code }; });
}

/** Mensajes guardados: textos (y fotos) que el asistente envía tal cual; la IA los elige por su código. */
function savedMessagesCard(bot, images) {
  const list = draftModel(`${bot.id}:saved_messages`, bot.saved_messages || []);
  const steps = bot.flow?.steps || [];
  const photos = [['', '— Sin foto —'], ...images.filter((im) => im.active).map((im) => [im.id, `${im.name} (${im.code})`])];
  const box = h('div');
  const draw = () => fill(box,
    list.length
      ? list.map((m, i) => h('div', { class: 'card', style: 'background:var(--bg)' },
        h('div', { class: 'grid' },
          h('details', {}, h('summary', {}, 'Código avanzado (automático)'), field('Código', text(m, 'code', { placeholder: 'Se genera del título' }), 'Los códigos existentes se conservan.')),
          field('Título', text(m, 'title', { placeholder: 'Lista de precios' })),
          field('Foto (opcional)', select(m, 'image_id', m.image_id && !photos.some(([id]) => id === m.image_id) ? [...photos, [m.image_id, 'Foto borrada o inactiva: elige otra o quítala']] : photos))),
        field('Texto', area(m, 'text', { placeholder: 'Nuestras tarifas: habitación doble $1,650 MXN por noche, desayuno incluido.' }), 'Se envía tal cual. Si tiene foto, va como pie de la foto en un solo mensaje.'),
        field(tag('Cuándo enviarlo', guide()), text(m, 'when', { placeholder: 'Cuando el cliente pregunte por precios o tarifas' })),
        h('div', { class: 'grid' },
          field('Etapa del recorrido al enviarlo', num(m, 'flow_step', { min: 0, max: steps.length }),
            steps.length ? `0 = no cambia. ${steps.map((st, n) => `${n + 1}. ${st.title}`).join(' · ')}` : 'Define etapas en el recorrido para usar esta opción.'),
          h('div', {}, check(m, 'active', 'Activo'), h('button', { class: 'small danger', onclick: () => { list.splice(i, 1); draw(); } }, 'Quitar'))),
      ))
      : h('p', { class: 'muted small' }, 'Aún no hay mensajes guardados.'),
    h('div', { class: 'row' },
      h('button', { class: 'small', onclick: () => { list.push({ code: '', title: '', text: '', image_id: '', when: '', flow_step: 0, active: true }); draw(); } }, '+ Agregar mensaje'),
      h('button', { class: 'primary', onclick: async () => { if (await saveBot(bot, { saved_messages: withMessageCodes(list) })) render(); } }, 'Guardar mensajes')));
  draw();
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Mensajes guardados (texto + foto)'),
    h('p', { class: 'small muted' }, 'Salen tal cual cuando se cumple su condición (con foto, en un solo mensaje). En tus instrucciones, nómbralos por su código: "si piden precios, envía el mensaje precios".'),
    box);
}

const QUESTION_TYPES = [['text', 'Texto libre'], ['name', 'Nombre'], ['email', 'Correo'], ['phone', 'Teléfono'], ['date', 'Fecha'], ['number', 'Número'], ['option', 'Una de varias opciones']];

// Palabras que el sistema trata como dato sensible (nunca guarda la respuesta): no van en una clave generada.
const SENSITIVE_WORDS = /^(tarjeta|tarjetas|card|cvv|cvc|contrasena|password|passwd|nip|pin|clave)$/;

/** Clave del dato a partir del texto de la pregunta ("¿Para qué fecha?" → para_que_fecha). */
function questionKey(text) {
  const words = (text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w && !SENSITIVE_WORDS.test(w));
  const base = words.join('_').slice(0, 40).replace(/_+$/g, '');
  return /^[a-z]/.test(base) ? base : `pregunta${base ? `_${base}` : ''}`;
}

/** Apartado "Preguntas": lista ordenada que el asistente sigue paso a paso, una por mensaje (lo garantiza el sistema). */
function tabQuestions(root, bot) {
  const all = clone(bot.data_fields || []);
  const originalKeys = new Set(all.map((f) => f.key));
  // Los datos sin pregunta (p. ej. de una plantilla) se piden cuando tenga sentido; se pueden quitar aquí.
  const model = draftModel(`${bot.id}:questions`, { others: all.filter((f) => !f.question?.trim()), qs: all.filter((f) => f.question?.trim()).map((f) => ({ ...f, _from: f.key, _id: f.key, _routes: Object.fromEntries((f.branches || []).map((b) => [b.option, b.goto])) })), activation: clone(bot.rules.activation) });
  const others = model.others;
  // Clave con la que llegó cada pregunta: para seguir el cambio en el desactivador "ya dio estos datos".
  const qs = model.qs;
  const a = model.activation;
  const list = h('div');
  // Qué sigue según la respuesta: ir a una pregunta posterior, terminar o pasar con una persona.
  const branchEditor = (q, i) => {
    q._routes ??= {};
    const targets = [['', 'Sigue con la siguiente'], ...qs.slice(i + 1).map((x, n) => [x._id, `Ir a la pregunta ${i + n + 2}: ${x.question || '(sin texto)'}`]), ['end', 'Terminar las preguntas'], ['handoff', 'Pasar con una persona']];
    return h('div', { class: 'card', style: 'background:var(--bg);margin:8px 0' },
      h('p', { class: 'small', style: 'margin-top:0' }, tag('Qué sigue según la respuesta', guaranteed())),
      q.options.filter((o) => o.trim()).map((o) => h('div', { class: 'grid' }, h('span', { class: 'small' }, `Si responde «${o}»`), named(select(q._routes, o, targets), `Qué sigue si responde «${o}»`))));
  };
  const draw = () => fill(list,
    qs.length
      ? qs.map((q, i) => h('div', { class: 'list-item' },
        h('div', { class: 'row between' }, h('strong', {}, `Pregunta ${i + 1}`),
          h('div', { class: 'row' },
            h('button', { class: 'small', disabled: i === 0, onclick: () => { [qs[i - 1], qs[i]] = [qs[i], qs[i - 1]]; draw(); } }, '↑'),
            h('button', { class: 'small', disabled: i === qs.length - 1, onclick: () => { [qs[i + 1], qs[i]] = [qs[i], qs[i + 1]]; draw(); } }, '↓'),
            h('button', { class: 'small danger', onclick: () => { qs.splice(i, 1); draw(); } }, 'Quitar'))),
        field('Pregunta (se envía tal cual)', text(q, 'question', { placeholder: '¿Para qué fecha te gustaría reservar?' })),
        h('div', { class: 'grid' },
          field('Tipo de respuesta', select(q, 'type', QUESTION_TYPES, draw)),
          h('details', {}, h('summary', {}, 'Opciones avanzadas del dato'), field('Se guarda como', text(q, 'key', { placeholder: 'Se genera automáticamente' }), 'Conserva las claves existentes para mantener tus reglas.'))),
        q.type === 'option' ? h('div', { onchange: draw }, field('Opciones', lines(q, 'options', { placeholder: 'Sencilla\nDoble\nSuite' }), 'Una por renglón.')) : null,
        q.type === 'option' && q.options?.some((o) => o.trim()) ? branchEditor(q, i) : null,
        check(q, 'required', 'Obligatoria: si no la contesta, se le vuelve a preguntar (las opcionales se hacen una sola vez)'),
        // Sin valor guardado: se repite salvo nombre, correo y teléfono (igual que en el servidor).
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: q.per_request ?? !['name', 'email', 'phone'].includes(q.type), onchange: (e) => { q.per_request = e.target.checked; } }),
          'Se vuelve a preguntar en cada solicitud nueva (si el cliente regresa por lo mismo)')))
      : h('p', { class: 'muted' }, 'Aún no hay preguntas. Agrégalas en el orden en que el asistente debe hacerlas.'));
  draw();
  const otherBox = h('div');
  const drawOthers = () => fill(otherBox, others.length
    ? [h('p', { class: 'small muted', style: 'margin-bottom:4px' }, 'Además guarda estos datos cuando el cliente los mencione (sin pregunta fija):'),
      h('div', { class: 'row' }, others.map((f, i) => h('span', { class: 'badge' }, f.label || f.key, ' ',
        h('button', { class: 'small', title: 'Quitar este dato', onclick: () => { others.splice(i, 1); drawOthers(); } }, '×'))))]
    : []);
  drawOthers();
  const save = async () => {
    // 1) Textos y claves escritas a mano (se revisan antes de generar las demás).
    const explicit = new Set();
    for (const q of qs) {
      q.question = (q.question || '').trim();
      if (!q.question) return toast('Escribe el texto de cada pregunta o quítala.', true);
      const key = (q.key || '').trim();
      if (!key) continue;
      if (!/^[a-z0-9_]+$/.test(key)) return toast(`La clave "${key}" solo puede tener minúsculas, números y guion bajo.`, true);
      if (explicit.has(key)) return toast(`La clave "${key}" se repite: cada pregunta guarda su respuesta en una clave distinta.`, true);
      explicit.add(key);
    }
    // 2) Claves generadas: nunca chocan con las escritas a mano ni con los demás datos.
    const used = new Set([...explicit, ...others.map((f) => f.key)]);
    const keys = qs.map((q) => {
      const key = (q.key || '').trim();
      if (key) return key;
      const base = questionKey(q.question);
      let k = base;
      for (let n = 2; used.has(k); n++) k = `${base}_${n}`;
      used.add(k);
      return k;
    });
    // Una pregunta con la clave de un dato sin pregunta lo reemplaza: es el mismo dato, ahora en orden.
    const rest = others.filter((f) => !keys.includes(f.key));
    // Caminos: de la pregunta (por su id en el panel) a su clave final; solo hacia adelante.
    const position = new Map(qs.map((q, i) => [q._id, i]));
    for (const [i, q] of qs.entries()) {
      for (const [option, goto] of Object.entries(q._routes || {})) {
        if (!goto || goto === 'end' || goto === 'handoff' || q.type !== 'option' || !q.options.includes(option)) continue;
        if (!(position.get(goto) > i)) return toast(`En la pregunta ${i + 1}, la respuesta «${option}» lleva a una pregunta que ya no está después de ella. Elige otro camino.`, true);
      }
    }
    const fields = qs.map((q, i) => {
      const { _from, _id, _routes, ...f } = q;
      f.branches = f.type === 'option'
        ? (f.options || []).filter((o) => o.trim() && _routes?.[o]).map((o) => ({ option: o, goto: ['end', 'handoff'].includes(_routes[o]) ? _routes[o] : keys[position.get(_routes[o])] }))
        : [];
      const prev = others.find((x) => x.key === keys[i]);
      // La etiqueta generada sigue a la clave; una escrita a propósito se respeta.
      const autoLabel = !f.label || f.label === dataLabel(_from || '');
      return { ...prev, ...f, key: keys[i], label: autoLabel ? prev?.label || dataLabel(keys[i]) : f.label, options: (f.options || []).filter((x) => x.trim()) };
    });
    // Desactivador "ya dio estos datos": sigue a las claves que cambiaron y suelta las de preguntas o datos quitados.
    const renamed = new Map(qs.map((q, i) => [q._from, keys[i]]).filter(([from, to]) => from && from !== to));
    const exists = new Set([...fields, ...rest].map((f) => f.key));
    const offFields = [...new Set(a.off_when_fields.map((k) => renamed.get(k) ?? k))].filter((k) => exists.has(k) || !originalKeys.has(k));
    if (await saveBot(bot, { data_fields: [...fields, ...rest], rules: { activation: { off_on_questions: !!a.off_on_questions, off_when_fields: offFields } } })) render();
  };
  root.append(
    h('div', { class: 'card legend' }, h('p', { style: 'margin:0' }, guaranteed(), ' El asistente hace estas preguntas en orden, una por mensaje, y guarda las respuestas en el contacto. Si el cliente pregunta otra cosa, le responde y retoma; si ya dio un dato, no lo repite. Compruébalo en ', h('a', { href: `#/bot/${bot.id}/probar` }, 'Probar'), '.')),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Preguntas (en orden)'),
      list,
      h('button', { onclick: () => { qs.push({ key: '', label: '', type: 'text', description: '', options: [], required: true, ask_when: '', question: '', branches: [], _from: '', _id: `nueva_${Math.random().toString(36).slice(2, 10)}`, _routes: {} }); draw(); } }, '+ Agregar pregunta'),
      otherBox,
      others.length ? h('button', { class: 'small', onclick: () => { for (const f of [...others]) { qs.push({ ...f, question: f.description || `¿Cuál es tu ${f.label.toLowerCase()}?`, required: false, _from: f.key }); } others.splice(0); draw(); drawOthers(); } }, 'Convertir estos datos en preguntas para revisar') : null),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Al terminar las preguntas'),
      check(a, 'off_on_questions', tag('Apagar el asistente en esa conversación cuando el cliente responda todas las preguntas', guaranteed())),
      h('p', { class: 'small muted', style: 'margin:0' }, 'Responde ese último mensaje y se apaga. Qué pasa al apagarse y el mensaje de despedida se configuran en ', h('a', { href: `#/bot/${bot.id}/activacion` }, 'Activación'), '.')),
    draftSaveBar(save),
  );
}

/* ------------------------------ Avisos al equipo ------------------------------ */

// Cada aviso es una regla de Automatización de este agente (cuándo → avisar o mandar el reporte); también se ve y edita allá.
const NOTICE_ACTIONS = ['alert_team', 'send_report'];
const isNotice = (rule, bot) => rule.chatbot_id === bot.id && rule.actions.some((a) => NOTICE_ACTIONS.includes(a.type));

const noticeWhen = (bot) => [
  ...(bot.flow.goal ? [['goal_completed', 'Se cumple el objetivo']] : []),
  ...(bot.flow.steps.length ? [['stage_reached', 'Llega a una etapa del recorrido']] : []),
  ['intent', 'En un contexto que describes (lo detecta la IA)'],
  ['data_captured', 'El cliente da un dato'],
  ['handoff', 'La conversación pasa a una persona'],
  ['message_received', 'El cliente escribe ciertas palabras'],
];

/** Identificador estable para un contexto: «aviso_» y sus primeras palabras, sin repetir uno que ya exista. */
function contextIntent(description, taken) {
  const base = `aviso_${description.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 2).slice(0, 4).join('_') || 'contexto'}`.slice(0, 50);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  return id;
}

function noticeRecipients(rule) {
  const a = rule.actions.find((x) => NOTICE_ACTIONS.includes(x.type));
  if (!a) return '';
  const who = [a.user_ids?.length ? `${a.user_ids.length} persona(s)` : (a.roles || []).map((r) => (r === 'admin' ? 'administradores' : 'agentes')).join(' y '), ...(a.phones || []), ...(a.emails || [])].filter(Boolean);
  return `${a.type === 'send_report' ? 'Reporte' : 'Aviso'} a ${who.join(', ') || 'nadie'}`;
}

/** Cotizaciones en PDF: encender, formato, si puede enviar finales (con aprobación) y qué datos pedir antes. */
async function tabQuotes(root, bot) {
  const [items, templates, calculators] = await Promise.all([
    api('GET', `/api/price-items?account_id=${bot.account_id}&active=1`).catch(() => []),
    api('GET', `/api/quote-templates?account_id=${bot.account_id}`).catch(() => []),
    api('GET', `/api/quote-calculators?account_id=${bot.account_id}`).catch(() => []),
  ]);
  const m = { enabled: false, template_id: '', allow_final: true, required_fields: [], calculator_id: '', send_summary: true, send_pdf: true, ...(bot.ai.quotes || {}) };
  const active = templates.filter((t) => t.status === 'active');
  const calcs = calculators.filter((c) => c.active || c.id === m.calculator_id);
  const current = calculators.find((c) => c.id === m.calculator_id) || null;
  // Qué recibe el cliente, en una sola pregunta (por dentro son dos ajustes).
  const delivery = { how: m.send_pdf === false ? 'chat' : m.send_summary === false ? 'pdf' : 'both' };
  const setDelivery = () => { m.send_summary = delivery.how !== 'pdf'; m.send_pdf = delivery.how !== 'chat'; };
  const activeCalc = current?.active ? current : null;
  const [stateColor, stateText] = !m.enabled ? ['', 'Apagadas']
    : !items.length ? ['orange', 'Faltan tus precios']
      : ['green', activeCalc ? 'Listas: calcula con tus reglas' : 'Listas: usa tu lista de precios'];
  root.append(
    h('div', { class: 'card' },
      h('div', { class: 'row between' }, h('h3', { style: 'margin:0' }, 'Cotizaciones de este agente'), h('span', { class: `badge ${stateColor}` }, stateText)),
      h('p', { class: 'small muted' }, 'El cliente pide precio en el chat, el agente pregunta lo que falte y el sistema hace las cuentas con tus precios. La IA nunca inventa ni calcula montos.'),
      check(m, 'enabled', 'Enviar cotizaciones a los clientes'),
      items.length
        ? h('p', { class: 'small' }, `${items.length} ${items.length === 1 ? 'concepto activo' : 'conceptos activos'} en tu `, h('a', { href: '#/cotizaciones/precios' }, 'lista de precios'), '.')
        : h('div', { class: 'banner warn', role: 'status' }, h('strong', {}, 'Primero agrega tus precios. '), 'Si cada cosa tiene su precio, ', h('a', { href: '#/cotizaciones/precios?id=new' }, 'agrégalas a tu lista'), '. Si el precio depende de medidas u opciones, escríbelo abajo con tus palabras.'),
      field('Qué recibe el cliente', select(delivery, 'how', [['both', 'El desglose en el chat y el PDF'], ['chat', 'Solo el desglose en el chat'], ['pdf', 'El total en el chat y el PDF']], setDelivery)),
      h('details', {}, h('summary', {}, 'Más opciones'),
        calcs.length ? field('Con qué cotiza', select(m, 'calculator_id', [['', 'Con la lista de precios: el agente elige conceptos y cantidades'], ...calcs.map((c) => [c.id, `Con las reglas de «${c.name}»${c.active ? '' : ' (apagada)'}`])]),
          'Con reglas, el agente solo pide los datos y el sistema calcula cantidades y precios.') : null,
        field('Formato del PDF', select(m, 'template_id', [['', active.length ? 'El más reciente de la cuenta' : 'El formato del sistema'], ...active.map((t) => [t.id, `${t.name} (versión ${t.version})`])]),
          h('span', {}, 'Sube o cambia formatos en ', h('a', { href: '#/cotizaciones/formatos' }, 'Cotizaciones → Formatos'), '.')),
        check(m, 'allow_final', 'Permitir cotizaciones finales (alguien del equipo las aprueba antes de enviarlas)'),
        bot.data_fields.length
          ? field('Datos que pide antes de cotizar', h('div', {}, bot.data_fields.map((f) => h('label', { class: 'check' },
              h('input', { type: 'checkbox', checked: m.required_fields.includes(f.key), onchange: (e) => { m.required_fields = e.target.checked ? [...m.required_fields, f.key] : m.required_fields.filter((k) => k !== f.key); } }),
              f.label || f.key))), 'Aparecen en el formato con {{cliente.clave}}.')
          : h('p', { class: 'small muted' }, 'Si quieres que pida datos antes de cotizar (nombre, fecha del evento…), agrégalos en Preguntas en orden.'))),
    // Cuando el precio depende de medidas, opciones o escalones: el negocio lo escribe y el sistema arma las reglas.
    quoteBuilderCard(bot, {
      calculator: current,
      onApplied: async (calc) => {
        const saved = await saveBot(bot, { ai: { quotes: { ...m, enabled: true, calculator_id: calc.id } } });
        if (saved) render();
      },
    }),
    saveBar(() => saveBot(bot, { ai: { quotes: m } })));
}

async function tabNotices(root, bot) {
  const rules = await api('GET', `/api/automations?account_id=${bot.account_id}`);
  const mine = rules.filter((r) => isNotice(r, bot));
  const shared = rules.filter((r) => r.chatbot_id === null && r.active && r.actions.some((a) => NOTICE_ACTIONS.includes(a.type)));
  const when = noticeWhen(bot);
  const fields = bot.data_fields;
  const m = draftModel(`${bot.id}:notice-new`, { when: when[0][0], step: '1', context: '', field: '', keywords: [], name: '', message: '', what: 'alert', admins: true, agents: false, phones: [], once: true });
  const defaultMessage = () => ({
    goal_completed: `🎯 {{cliente}} cumplió el objetivo: ${bot.flow.goal}`, // taste-skill-ignore: texto que llega al WhatsApp del cliente o del equipo
    stage_reached: `{{cliente}} llegó a la etapa ${m.step}${bot.flow.steps[Number(m.step) - 1] ? ` (${bot.flow.steps[Number(m.step) - 1].title})` : ''}.`,
    intent: `{{cliente}}: ${m.context || 'contexto detectado'}. Último mensaje: "{{mensaje}}"`,
    data_captured: m.field ? `{{cliente}} dio su ${(fields.find((f) => f.key === m.field)?.label || m.field).toLowerCase()}: {{dato.${m.field}}}` : '{{cliente}} compartió un dato: "{{mensaje}}"',
    handoff: '🙋 {{cliente}} pasó con una persona: "{{mensaje}}"', // taste-skill-ignore: texto que llega al WhatsApp del cliente o del equipo
    message_received: '{{cliente}} escribió: "{{mensaje}}"',
  })[m.when];

  const list = h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Avisos de este agente'),
    mine.length
      ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Aviso'), h('th', {}, 'Cuándo'), h('th', {}, 'A quién'), h('th', {}, ''))),
          h('tbody', {}, mine.map((r) => h('tr', {},
            h('td', {}, h('strong', {}, r.name), ' ', r.active ? null : h('span', { class: 'badge orange' }, 'inactivo'), r.once_per_conversation ? h('div', { class: 'small muted' }, 'una vez por conversación') : null),
            h('td', { class: 'small' }, r.trigger.type === 'intent' && r.trigger.description ? `Contexto: ${r.trigger.description}` : triggerSummary(r.trigger), r.conditions.length ? h('div', { class: 'muted' }, `+ ${r.conditions.length} condición(es)`) : null),
            h('td', { class: 'small' }, noticeRecipients(r), r.actions.length > 1 ? h('div', { class: 'muted' }, `+ ${r.actions.length - 1} acción(es) más`) : null, h('div', { class: 'muted' }, `Enviado ${r.run_count} ${r.run_count === 1 ? 'vez' : 'veces'}${r.last_run_at ? ` · último: ${fmtDate(r.last_run_at)}` : ''}`)),
            h('td', {}, h('div', { class: 'row' },
              h('button', { class: 'small', onclick: async () => { if (await run(() => api('PUT', `/api/automations/${r.id}`, { active: !r.active }), r.active ? 'Aviso desactivado' : 'Aviso activado')) render(); } }, r.active ? 'Desactivar' : 'Activar'),
              h('a', { class: 'btn small', href: `#/automation/rules/${r.id}` }, 'Editar'),
              h('button', { class: 'small danger', onclick: async () => { if (await confirmAction(`¿Quitar el aviso «${r.name}»?`)) { if (await run(() => api('DELETE', `/api/automations/${r.id}`), 'Aviso quitado')) render(); } } }, 'Quitar')))))))
      : h('p', { class: 'muted' }, 'Aún no hay avisos para este agente.'),
    bot.flow.on_goal_action === 'notify' ? h('p', { class: 'small muted' }, 'Además, al cumplirse el objetivo el equipo recibe el reporte completo (Instrucciones → Objetivo).') : null,
    shared.length ? h('p', { class: 'small muted', style: 'margin-bottom:0' }, `También aplican ${shared.length} aviso(s) para todos los agentes de la cuenta: `, h('a', { href: '#/automation/rules' }, 'ver en Automatización'), '.') : null);

  const whenBox = h('div');
  const messageField = h('div');
  const drawMessage = () => { const input = area(m, 'message', { placeholder: defaultMessage() }); fill(messageField, field('Mensaje', input, 'Si lo dejas vacío se usa el de ejemplo. El aviso lleva el enlace a la conversación.'), varsHelp(input, 'rule', { trigger: () => m.when })); };
  const drawWhen = () => {
    const parts = [field('Cuándo avisar', select(m, 'when', when, () => { drawWhen(); drawMessage(); }))];
    if (m.when === 'stage_reached') parts.push(field('Etapa', select(m, 'step', bot.flow.steps.map((st, i) => [String(i + 1), `${i + 1}. ${st.title}`]), drawMessage)));
    if (m.when === 'intent') parts.push(field('Describe el contexto', area(m, 'context', { placeholder: 'El cliente quiere cotizar un evento para más de 50 personas' }), 'Con tus palabras: la IA revisa cada mensaje del cliente y avisa cuando se cumple, aunque no use esas palabras exactas.'));
    if (m.when === 'data_captured') parts.push(field('Qué dato', select(m, 'field', [['', 'Cualquier dato'], ...fields.map((f) => [f.key, f.label || f.key])], drawMessage)));
    if (m.when === 'message_received') parts.push(field('Palabras o frases', lines(m, 'keywords', { placeholder: 'urgente\nfactura\nhablar con el gerente' }), 'Una por renglón. No distingue acentos ni mayúsculas.'));
    fill(whenBox, parts);
  };
  drawWhen();
  drawMessage();

  const save = async () => {
    const intents = new Set(rules.filter((r) => r.trigger.type === 'intent').map((r) => r.trigger.intent));
    const context = m.context.trim();
    if (m.when === 'intent' && !context) return toast('Describe el contexto en el que quieres el aviso.', true);
    if (m.when === 'message_received' && !m.keywords.length) return toast('Escribe al menos una palabra o frase.', true);
    const roles = [...(m.admins ? ['admin'] : []), ...(m.agents ? ['agent'] : [])];
    const phones = m.phones.map((p) => p.replace(/\D/g, '')).filter(Boolean);
    if (!roles.length && !phones.length) return toast('Elige a quién avisar: administradores, agentes o un teléfono.', true);
    const trigger = {
      goal_completed: { type: 'goal_completed' },
      stage_reached: { type: 'stage_reached', step: Number(m.step) },
      intent: { type: 'intent', intent: contextIntent(context, intents), description: context },
      data_captured: { type: 'data_captured', field: m.field },
      handoff: { type: 'handoff' },
      message_received: { type: 'message_received', match: 'keywords', keywords: m.keywords },
    }[m.when];
    const message = m.message.trim() || defaultMessage();
    const action = m.what === 'report' ? { type: 'send_report', note: message, roles, phones: phones.slice(0, 5) } : { type: 'alert_team', message, roles, phones };
    const label = when.find(([k]) => k === m.when)?.[1] ?? 'Aviso';
    const name = m.name.trim() || `Aviso: ${m.when === 'intent' ? context : m.when === 'stage_reached' ? `etapa ${m.step}` : label}`.slice(0, 120);
    const body = { account_id: bot.account_id, chatbot_id: bot.id, name, active: true, trigger, conditions: [], actions: [action], once_per_conversation: !!m.once };
    const version = draftVersion(`${bot.id}:notice-new`);
    if (await run(() => api('POST', '/api/automations', body), 'Aviso creado')) { discardDraft(`${bot.id}:notice-new`, version); render(); }
  };

  root.append(
    h('div', { class: 'card legend' }, h('p', { style: 'margin:0' }, guaranteed(), ' Tu equipo recibe el aviso en el panel y, quien lo tenga activado, por WhatsApp. Cada aviso es una regla de ', h('a', { href: '#/automation/rules' }, 'Automatización'), ' de este agente: ahí puedes agregarle condiciones (horario, canal, etiquetas) u otras acciones.')),
    list,
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Nuevo aviso'),
      whenBox,
      field('Qué recibe el equipo', select(m, 'what', [['alert', 'Un aviso corto'], ['report', 'El reporte de la conversación (resumen, análisis y datos)']])),
      messageField,
      h('div', {}, h('span', { class: 'small' }, 'A quién: '), check(m, 'admins', 'Administradores'), check(m, 'agents', 'Agentes')),
      field('Teléfonos adicionales (opcional)', lines(m, 'phones', { placeholder: '5215512345678' }), 'Uno por renglón, con lada. Reciben el aviso por WhatsApp.'),
      field('Nombre del aviso (opcional)', text(m, 'name', { placeholder: 'Se genera solo' })),
      check(m, 'once', 'Solo una vez por conversación (recomendado: evita avisos repetidos si el contexto vuelve a salir)')),
    saveBar(save),
  );
}

function tabRules(root, bot) {
  const r = draftModel(`${bot.id}:rules`, bot.rules);
  root.append(
    h('div', { class: 'card legend' },
      h('p', { style: 'margin:0' }, guaranteed(), ' El sistema lo revisa antes de enviar cada respuesta; si no se cumple, la corrige o pide otra a la IA. ',
        guide(), ' Instrucción para la IA: la sigue casi siempre. Compruébalo en ', h('a', { href: `#/bot/${bot.id}/probar` }, 'Probar'), '.')),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Cuando no tiene un dato'),
      check(r, 'verify_facts', tag('No inventar precios, cantidades, teléfonos, correos ni enlaces (recomendado)', guaranteed())),
      field('No afirmar lo que no esté en tu información (p. ej. "sí tenemos alberca")', select(r, 'verify_claims', [['reglas', 'Revisión rápida (recomendado)'], ['estricto', 'Estricta: una segunda IA lo revisa (más segura, cuesta un poco más)'], ['apagado', 'Sin revisar']]), 'Cuando el asistente asegura que tienes u ofreces algo que no está cargado, se corrige o dice que lo confirma con tu equipo.'),
      field(tag('Si le preguntan algo que no está en "Conocimiento"…', guaranteed()), select(r, 'unknown_info_behavior', [['say_unknown', 'Decir que no lo tiene confirmado'], ['ask', 'Hacer una pregunta para entender mejor'], ['handoff', 'Pasar con una persona del equipo']])),
      field(tag('Mensaje de respaldo', guaranteed()), area(r, 'fallback_message'), 'Se envía tal cual si la IA insiste en un dato que no puede comprobarse.'),
      field(tag('Mensaje si hay una demora', guaranteed()), area(r, 'unavailable_message'), 'Se envía una vez si el asistente no puede responder (por ejemplo, si falla el servicio de IA); al mismo tiempo se avisa al equipo y se reintenta solo. Déjalo vacío para no enviarlo.'),
    ),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Pasar con una persona'),
      field(tag('Al pasar con una persona, el asistente…', guaranteed()), select(r, 'handoff_mode', [['keep_answering', 'Avisa al equipo y sigue atendiendo (recomendado)'], ['transfer', 'Deja de responder hasta que se la devuelvas']]),
        'Avisa y sigue atendiendo: le dice al cliente que alguien del equipo lo contactará, avisa y asigna según tus reglas de Automatización, y sigue respondiendo lo demás hasta que una persona escriba en la conversación. Las emergencias siempre pasan a una persona.'),
      field(tag('Mensaje cuando no puede ayudar (y sigue atendiendo)', guaranteed()), area(r, 'keep_answering_message'), 'Se envía si la IA no escribió su propia frase. El aviso al equipo sale una vez cada 12 horas por cliente.'),
      field(tag('Palabras que pasan con una persona de inmediato', guaranteed()), lines(r, 'handoff_keywords'), 'Si el cliente escribe alguna, se avisa al equipo sin consultar a la IA.'),
      field(tag('Cuándo pasar con una persona', guide()), lines(r, 'handoff_rules'), 'Situaciones, una por renglón: "El cliente quiere pagar", "Tiene una queja". Para mandar cada tema a una persona distinta, crea reglas en Automatización (Intención detectada → Asignar).'),
      field(tag('Mensaje al pasar con una persona', guaranteed()), area(r, 'handoff_message'), 'Se envía tal cual cuando el asistente deja de responder (modo «Deja de responder», emergencias y presupuesto de IA agotado).'),
      field('WhatsApp que recibe el aviso', text(r, 'handoff_notify_number', { placeholder: '5215512345678' }), 'Opcional, con lada. Además se avisa en el panel y por WhatsApp a quien lo tenga activado en "Mi perfil".'),
      field('El asistente retoma la conversación después de (minutos)', num(r, 'auto_resume_minutes', { min: 0 }), '0 = nunca solo; se la devuelves desde Conversaciones.'),
      field('Recordar al equipo si el cliente espera a una persona más de (minutos)', num(r, 'handoff_reminder_minutes', { min: 0, max: 1440 }), 'Aviso en el panel, por WhatsApp y por correo; se repite cada 2 horas. 0 = no recordar.'),
    ),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Temas y reglas de tu negocio'),
      field(tag('Temas de los que no debe hablar', guaranteed()), lines(r, 'forbidden_topics', { placeholder: 'Política\nCompetencia' }),
        'Si los menciona sin que el cliente pregunte, se quitan de la respuesta. Si el cliente pregunta, declina con amabilidad.'),
      field(tag('Reglas de tu negocio', guide()), lines(r, 'custom_rules', { big: true, placeholder: 'Nunca ofrezcas descuentos\nSiempre pregunta las fechas antes de hablar de disponibilidad\nNo confirmes reservaciones: eso lo hace una persona' }),
        'Una por renglón, concretas. Lo que tenga precio o cifra, escríbelo también en "Conocimiento": así queda garantizado.'),
      field(tag('De qué puede hablar', guide()), area(r, 'allowed_topics', { placeholder: 'Reservaciones, habitaciones, servicios del hotel, ubicación' }), 'Opcional. Si le preguntan algo ajeno, redirige la conversación.'),
      field(tag('Frases que nunca debe usar', guaranteed()), lines(r, 'banned_phrases'), 'Si aparece alguna, la respuesta se rehace.'),
    ),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Fotos'),
      field(tag('Cuándo mandar fotos', guide()), area(r, 'image_rules', { placeholder: 'Envía la foto de una habitación cuando el cliente pregunte por ella o quiera verla.' })),
      h('div', { class: 'grid' }, field(tag('Máximo de fotos por respuesta', guaranteed()), num(r, 'max_images_per_reply', { min: 0, max: 5 }))),
      check(r, 'avoid_repeating_images', tag('No reenviar fotos ya enviadas (salvo que el cliente las pida)', guaranteed())),
      h('p', { class: 'small muted' }, guaranteed(), ' Solo se envían fotos de tu catálogo; nunca promete una foto que no existe.'),
    ),
    draftSaveBar(async () => { if (await saveBot(bot, { rules: r })) render(); }),
  );
}

/** Activadores y desactivadores: cuándo empieza a responder el asistente y cuándo se apaga en una conversación. */
function tabActivation(root, bot) {
  const r = draftModel(`${bot.id}:rules`, bot.rules);
  const a = r.activation;
  const fields = bot.data_fields || [];
  const questionCount = fields.filter((f) => f.question?.trim()).length;
  // También los datos marcados que no están en la lista (automáticos como "telefono"), para poder desmarcarlos.
  const dataChoices = [...fields, ...a.off_when_fields.filter((k) => !fields.some((f) => f.key === k)).map((k) => ({ key: k, label: dataLabel(k) }))];
  const onBox = h('div');
  const drawOn = () => fill(onBox,
    field(tag('¿Cuándo empieza a responder?', guaranteed()), select(a, 'mode', [['always', 'Siempre: a cualquier mensaje'], ['keywords', 'Solo cuando el cliente escriba una de estas palabras']], drawOn)),
    field(a.mode === 'keywords' ? 'Palabras que lo activan' : 'Palabras que lo reactivan si está en pausa', lines(a, 'on_keywords', { placeholder: 'info\nquiero información\nhola asistente' }),
      a.mode === 'keywords'
        ? 'Una por renglón. Hasta que el cliente escriba alguna, el asistente no contesta en esa conversación (tus reglas automáticas sí funcionan). Después responde normal.'
        : 'Opcional. Una por renglón. Si el asistente está en pausa en una conversación y el cliente escribe alguna, vuelve a responder.'));
  drawOn();
  root.append(
    h('div', { class: 'card legend' }, h('p', { style: 'margin:0' }, guaranteed(), ' Todo esto lo aplica el sistema, no la IA: funciona siempre igual. No distingue mayúsculas ni acentos, y busca palabras o frases completas. Pruébalo abajo o en ', h('a', { href: `#/bot/${bot.id}/probar` }, 'Probar'), '.')),
    h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, '1. Activadores'), onBox),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, '2. Desactivadores'),
      h('p', { class: 'small muted', style: 'margin-top:0' }, 'El asistente se apaga solo en esa conversación (con los demás clientes sigue igual).'),
      field('Cuando el cliente escriba alguna de estas palabras', lines(a, 'off_keywords', { placeholder: 'ya no\ngracias es todo\nno me interesa' }), 'Una por renglón. No se le pregunta a la IA.'),
      check(a, 'off_on_goal', ['Cuando se cumpla el objetivo de la conversación', bot.flow?.goal ? h('span', { class: 'muted small' }, ` (“${bot.flow.goal}”)`) : h('span', { class: 'muted small' }, ' (define el objetivo en ', h('a', { href: `#/bot/${bot.id}/instrucciones` }, 'Instrucciones'), ')')]),
      check(a, 'off_on_booking', 'Cuando el cliente agende una cita o llamada'),
      check(a, 'off_on_questions', ['Cuando el cliente responda todas las preguntas', questionCount ? h('span', { class: 'muted small' }, ` (${questionCount} en la lista)`) : h('span', { class: 'muted small' }, ' (agrégalas en ', h('a', { href: `#/bot/${bot.id}/preguntas` }, 'Preguntas'), ')')]),
      field('Cuando el cliente ya haya dado todos estos datos',
        dataChoices.length
          ? h('div', { class: 'row' }, dataChoices.map((f) => h('label', { class: 'check' },
              h('input', { type: 'checkbox', checked: a.off_when_fields.includes(f.key), onchange: (e) => { a.off_when_fields = e.target.checked ? [...a.off_when_fields, f.key] : a.off_when_fields.filter((k) => k !== f.key); } }), f.label)))
          : h('p', { class: 'small muted', style: 'margin:0' }, 'Los datos se guardan al conversar. Configura las preguntas en ', h('a', { href: `#/bot/${bot.id}/preguntas` }, 'Preguntas'), '.'),
        'Responde ese mensaje y después se apaga. Ej.: al tener nombre y teléfono, para que una persona continúe.')),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, '3. Al desactivarse'),
      field('Qué pasa', select(a, 'off_action', [['pause', 'Se pone en pausa en silencio (no avisa a nadie)'], ['handoff', 'Pasa la conversación a una persona (avisa al equipo)'], ['close', 'Cierra la conversación (si el cliente vuelve a escribir, empieza de nuevo)']])),
      field('Mensaje al desactivarse (opcional)', area(a, 'off_message', { placeholder: 'Gracias, en breve una persona del equipo te contacta.' }), 'Se envía tal cual. Vacío = no se envía nada.'),
      h('div', { class: 'grid' }, field('Se reactiva solo después de (horas)', num(a, 'resume_after_hours', { min: 0, max: 720 }), '0 = solo con una palabra de activación, una regla o el botón "Reactivar asistente" en la conversación.'))),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, '4. Cuando una persona escribe'),
      check(r, 'pause_on_human_reply', tag('Si alguien del equipo contesta desde el teléfono, el asistente se calla en esa conversación', guaranteed())),
      h('p', { class: 'small muted', style: 'margin:0' }, 'Aplica aunque la conversación esté cerrada, y queda registrado quién la atendió y cuándo. Escribir desde el panel siempre pausa al asistente.')),
    h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Probar palabras'), messageTester([bot], bot.id)),
    draftSaveBar(async () => {
      a.on_keywords = a.on_keywords.filter((x) => x.trim());
      if (a.mode === 'keywords' && !a.on_keywords.length) return toast('Escribe al menos una palabra que active al asistente', true);
      if (await saveBot(bot, { rules: r })) render();
    }),
  );
}

/**
 * Probador sin IA: qué pasaría si un cliente escribe un mensaje (bajas, reglas, activadores,
 * desactivadores y transferencia). Usa la configuración guardada; no envía ni guarda nada.
 */
export function messageTester(bots, botId) {
  const t = { bot: botId || bots[0]?.id || '', text: '', first: true, agent: '', channel: 'whatsapp' };
  const out = h('div');
  const go = async () => {
    if (!t.text.trim()) return toast('Escribe un mensaje de prueba', true);
    const r = await run(() => api('POST', `/api/chatbots/${t.bot}/test-message`, { text: t.text, first_message: t.first, channel_type: t.channel, agent: t.agent || undefined }));
    if (!r) return;
    fill(out,
      h('p', {}, h('span', { class: `badge ${r.ai_replies ? 'green' : 'orange'}` }, r.ai_replies ? 'La IA respondería' : 'La IA no responde'), ' ', r.why),
      h('ul', { class: 'small' }, r.steps.map((s) => h('li', {}, h('strong', {}, s.title, ': '), s.detail))),
      r.rules.length
        ? h('table', { class: 'small' }, h('thead', {}, h('tr', {}, h('th', {}, 'Acciones'), h('th', {}, 'Regla'), h('th', {}, 'Resultado'), h('th', {}, 'Acciones'))),
            h('tbody', {}, r.rules.map((x) => h('tr', {},
              h('td', {}, okMark(x.matched), x.matched ? ' Sí' : ' No'),
              h('td', {}, h('a', { href: `#/automation/rules/${x.id}` }, x.name)),
              h('td', { class: x.matched ? '' : 'muted' }, x.reason),
              h('td', { class: 'muted' }, x.actions.map((k) => ACTIONS[k] || k).join(' → '), x.stop_ai ? ' · la IA no responde' : '')))))
        : null,
      h('p', { class: 'small muted' }, 'Las reglas por intención las decide la IA: pruébalas en el Simulador.'));
  };
  const input = h('input', { type: 'text', placeholder: 'Escribe un mensaje como si fueras el cliente…', oninput: (e) => (t.text = e.target.value), onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } } });
  return h('div', {},
    h('p', { class: 'small muted', style: 'margin-top:0' }, 'Sin IA y sin enviar nada: te dice qué reglas, activadores y desactivadores se dispararían. Usa lo que ya está guardado.'),
    h('div', { class: 'grid' },
      bots.length > 1 ? field('Asistente', select(t, 'bot', bots.map((b) => [b.id, b.name]))) : null,
      field('Mensaje', input),
      field('Estado del asistente en esa conversación', select(t, 'agent', [['', 'Como empieza una conversación nueva'], ['on', 'Activo'], ['paused', 'En pausa'], ['waiting', 'Esperando palabra de activación']])),
      field('Canal', select(t, 'channel', (state.meta?.channel_types || [{ type: 'whatsapp', label: 'WhatsApp' }]).map((c) => [c.type, c.label])))),
    check(t, 'first', 'Es el primer mensaje del cliente'),
    h('div', { class: 'row' }, aiLock(h('button', { class: 'primary', onclick: go }, 'Probar'))),
    out);
}

function tabAdvanced(root, bot) {
  const f = draftModel(`${bot.id}:flow`, bot.flow);
  const a = draftModel(`${bot.id}:ai`, bot.ai);
  // Posición original de cada etapa: al quitar o mover etapas, las fotos y mensajes guardados de esa etapa la siguen.
  f.steps.forEach((st, i) => { st._from = i + 1; });
  const stepMap = () => (bot.flow.steps || []).map((_, i) => f.steps.findIndex((st) => st._from === i + 1) + 1);
  const flowBody = () => {
    const map = stepMap();
    const steps = f.steps.map(({ _from, ...st }) => st);
    return map.every((n, i) => n === i + 1) ? { flow: { ...f, steps } } : { flow: { ...f, steps }, flow_step_map: map };
  };
  root.append(
    h('div', { class: 'card legend' }, h('p', { style: 'margin:0' }, 'No necesitas cambiar nada aquí para que tu asistente funcione. Son ajustes finos del recorrido de la conversación y del modelo de IA.')),
    flowSection(f),
    aiSection(a),
    draftSaveBar(async () => { if (await saveBot(bot, { ...flowBody(), ai: a })) render(); }),
  );
}

function flowSection(f) {
  const list = h('div');
  const draw = () => {
    fill(list, 
      ...f.steps.map((s, i) =>
        h('div', { class: 'list-item' },
          h('div', { class: 'row between' }, h('strong', {}, `Etapa ${i + 1}`),
            h('div', { class: 'row' },
              h('button', { class: 'small', disabled: i === 0, onclick: () => { [f.steps[i - 1], f.steps[i]] = [f.steps[i], f.steps[i - 1]]; draw(); } }, '↑'),
              h('button', { class: 'small', disabled: i === f.steps.length - 1, onclick: () => { [f.steps[i + 1], f.steps[i]] = [f.steps[i], f.steps[i + 1]]; draw(); } }, '↓'),
              h('button', { class: 'small danger', onclick: () => { f.steps.splice(i, 1); draw(); } }, 'Quitar'))),
          field('Título', text(s, 'title', { placeholder: 'Entender qué busca' })),
          field('Descripción', area(s, 'description', { placeholder: 'Pregunta fechas y número de personas si no los ha dicho' })),
        )),
    );
  };
  draw();
  return h('div', {},
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Recorrido de la conversación ', guide()),
      h('p', { class: 'muted' }, 'Es una guía, no un guion: el cliente puede saltar pasos o dar todo junto y el asistente se adapta.'),
      field('Objetivo de la conversación', area(f, 'goal', { placeholder: 'Que el cliente haga una reservación o deje sus datos para que un asesor lo contacte.' })),
      field('Saludo sugerido', text(f, 'greeting', { placeholder: '¡Hola! Gracias por escribir al Hotel Las Palmas 🌴' })), // taste-skill-ignore: texto que llega al WhatsApp del cliente o del equipo
      h('h2', {}, 'Etapas sugeridas'),
      list,
      h('button', { onclick: () => { f.steps.push({ title: '', description: '' }); draw(); } }, '+ Agregar etapa'),
      h('div', { style: 'margin-top:14px' },
        field(tag('Cuando se cumpla el objetivo, el asistente…', guide()), area(f, 'on_goal_completed', { placeholder: 'Agradece y confirma los datos recibidos.' })),
        field(tag('…y además el sistema', guaranteed()), select(f, 'on_goal_action', [['none', 'No hace nada más'], ['handoff', 'Pasa la conversación a una persona'], ['notify', 'Avisa al equipo con el reporte completo (panel y WhatsApp)']]),
          'Pasa una sola vez por solicitud. Al cumplirse, el equipo recibe el resumen y los datos confirmados; también sirve como disparador en Automatización.')),
    ));
}

function aiSection(a) {
  return h('div', {},
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Modelo de IA'),
      h('div', { class: 'grid' },
        field('Modelo de IA (OpenRouter)', text(a, 'model', { placeholder: state.meta.default_model }), `Vacío = ${state.meta.default_model}`),
        field('Modelos de respaldo (opcional)', lines(a, 'fallback_models', { placeholder: 'Uno por renglón (máx. 2)' }), 'Si el modelo principal falla o está saturado, se usa el siguiente. Vacío = los que configuró el administrador del servidor.'),
        field('Temperatura', num(a, 'temperature', { step: 0.1, min: 0, max: 2, nullable: true }), 'Menor = más consistente. Se ignora en modelos de razonamiento.'),
        field('Esfuerzo de razonamiento', select(a, 'reasoning_effort', [['', 'Por defecto'], ['minimal', 'Mínimo'], ['low', 'Bajo'], ['medium', 'Medio'], ['high', 'Alto']]), 'Solo modelos gpt-5 / o-series.')),
    ),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Memoria y contexto'),
      h('div', { class: 'grid' },
        field('Mensajes recientes enviados a la IA', num(a, 'recent_messages', { min: 2, max: 60 })),
        field('Resumir cada N mensajes adicionales', num(a, 'summary_batch', { min: 4, max: 100 }), 'Lo más antiguo se resume para no mandar todo el historial.'),
        field('Presupuesto de conocimiento (caracteres)', num(a, 'knowledge_char_budget', { min: 1000, step: 1000 }))),
    ),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Comportamiento en el chat'),
      h('div', { class: 'grid' },
        field('Esperar antes de responder (segundos)', num(a, 'debounce_seconds', { min: 0, max: 60, step: 0.5 }), 'Agrupa mensajes seguidos del cliente.'),
        field(tag('Máximo de mensajes por respuesta', guaranteed()), num(a, 'max_bubbles', { min: 1, max: 5 })),
        field(tag('Máximo de caracteres por mensaje', guaranteed()), num(a, 'max_chars_per_bubble', { min: 80, max: 2000 }), 'Los mensajes más largos se dividen.')),
      h('p', { class: 'small muted' }, 'La zona horaria y el horario de atención que conoce el asistente se toman de ', h('a', { href: '#/automation/settings' }, 'Ajustes → Horario y avisos'), '.'),
      check(a, 'typing_simulation', 'Mostrar "escribiendo…" antes de cada mensaje'),
      check(a, 'transcribe_audio', 'Entender notas de voz (las transcribe; tiene un costo pequeño por minuto)'),
      check(a, 'understand_media', 'Entender fotos y documentos del cliente (ve la foto y lee el PDF o Word; tiene un costo pequeño por archivo)'),
    ));
}
