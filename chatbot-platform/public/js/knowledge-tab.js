import { ago, api, area, check, confirmAction, field, fill, h, poll, run, select, state, text } from './core.js';
import { discardDraft, draftModel, draftNotice, draftVersion } from './editing.js';
import { groupSources, knownTexts, missingTopics } from './knowledge-check.js';
import { render } from './main.js';
import { semanticActivation } from './semantic-activation.js';
import { aiLock, isSuper } from './session.js';
import { conflictsNotice, hasUnsaved, importFrom, reviewCard, teachBox } from './teach.js';
import { teachDialog, unansweredCard } from './unanswered.js';

/* ------------------------------ Información: lo que sabe el agente y cómo se le enseña ------------------------------ */

const CAT_LABELS = { general: 'General', servicios: 'Servicios', productos: 'Productos', precios: 'Precios', horarios: 'Horarios', ubicaciones: 'Ubicación y contacto', condiciones: 'Políticas y condiciones', preguntas_frecuentes: 'Preguntas frecuentes', promociones: 'Promociones', otro: 'Otro' };

const catLabel = (c) => CAT_LABELS[c] || c.replace(/_/g, ' ');

/** De dónde aprendió: cada archivo, página o nota, para actualizarlo o quitarlo completo. */
function sourcesCard(bot, items, { endpoint, onRead }) {
  const sources = groupSources(items);
  if (!sources.length) return null;
  const row = (s) => {
    const status = h('span', { class: 'small muted', role: 'status' });
    // Con «?…» la página dependía de parámetros que no se guardan: volver a leerla traería otra.
    const refresh = s.url && !s.name.includes('?') ? aiLock(h('button', { class: 'small', 'aria-label': `Volver a leer ${s.name}`, onclick: async () => {
      refresh.disabled = true;
      status.textContent = 'Leyendo…';
      const r = await run(() => importFrom(endpoint, { url: s.url }));
      refresh.disabled = false;
      status.textContent = '';
      if (r) onRead([r]);
    } }, 'Volver a leer')) : null;
    return h('li', { class: 'unanswered-row' },
      h('div', { class: 'unanswered-text' }, h('strong', { translate: 'no' }, s.name), h('div', { class: 'small muted' }, s.topics === 1 ? '1 tema' : `${s.topics} temas`, ' · ', ago(s.updated_at))),
      h('div', { class: 'row' }, status, refresh,
        h('button', { class: 'small danger', 'aria-label': `Quitar ${s.name}`, onclick: async () => {
          if (!(await confirmAction(`¿Quitar «${s.name}»? Tu agente olvida todo lo que aprendió de ahí.`, 'Quitar'))) return;
          const query = s.source_name ? `name=${encodeURIComponent(s.source_name)}` : `url=${encodeURIComponent(s.url)}`;
          if (await run(() => api('DELETE', `/api/chatbots/${bot.id}/knowledge/sources?${query}`), 'Listo: ya no lo usa')) render();
        } }, 'Quitar')));
  };
  return h('section', { class: 'card', 'aria-labelledby': 'sources-title' },
    h('div', { class: 'row between' }, h('h2', { id: 'sources-title', style: 'margin:0' }, 'De dónde aprendió'), h('a', { class: 'btn small', href: `#/bot/${bot.id}/probar` }, 'Probar lo que sabe')),
    h('p', { class: 'small muted' }, '¿Cambió un archivo? Súbelo de nuevo con el mismo nombre y se reemplaza solo lo suyo.'),
    conflictsNotice(knownTexts(items)),
    h('ul', { class: 'unanswered-list' }, sources.map(row)));
}

/** Lo que casi todos preguntan y aún no sabe: se contesta en una línea. Vacío si no falta nada o aún no sabe nada. */
async function missingCard(bot, items) {
  if (!items.some((i) => i.active)) return null;
  const setup = await api('GET', `/api/onboarding/setup${isSuper() ? `?account_id=${bot.account_id}` : ''}`).catch(() => null);
  const missing = missingTopics(items, { hoursKnown: setup?.sections?.find((x) => x.key === 'hours')?.state === 'ok' });
  if (!missing.length) return null;
  return h('section', { class: 'card', 'aria-labelledby': 'missing-title' },
    h('h2', { id: 'missing-title', style: 'margin-top:0' }, 'Le falta saber'),
    h('p', { class: 'small muted' }, 'Casi todos los clientes lo preguntan. Contéstalo una vez y listo.'),
    h('ul', { class: 'unanswered-list' }, missing.map((t) => h('li', { class: 'unanswered-row' },
      h('div', { class: 'unanswered-text' }, h('strong', {}, t.question), h('div', { class: 'small muted' }, t.hint)),
      h('button', { class: 'small primary', 'aria-label': `Contestar: ${t.question}`, onclick: async () => { if (await teachDialog(bot.id, { question: t.question })) render(); } }, 'Contestar')))));
}

export async function tabKnowledge(root, bot) {
  const nav = state.navigation;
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
              it.always_include ? h('span', { class: 'badge green' }, 'siempre incluido') : null,
              it.source_name ? h('div', { class: 'small muted' }, 'De ', h('span', { translate: 'no' }, it.source_name)) : null),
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

  const missing = await missingCard(bot, items);
  // La tarjeta para enseñarle es una sola: un dibujo que ya se reemplazó no se la quita al que está a la vista.
  if (nav !== state.navigation) return;
  const review = h('div', { class: 'teach-review' });
  const endpoint = `/api/chatbots/${bot.id}/knowledge/import`;
  const reviewed = (results) => reviewCard(review, { bot, results, items, onSaved: render });
  if (hasUnsaved(bot.id)) reviewed([]);
  root.append(
    teachBox({ keep: bot.id, endpoint, onRead: reviewed }),
    review,
    sourcesCard(bot, items, { endpoint, onRead: reviewed }),
    missing,
    field('Buscar información cargada', h('input', { type: 'search', placeholder: 'Tema o contenido…', oninput: (e) => { const value = e.target.value.trim().toLocaleLowerCase('es'); root.querySelectorAll('[data-search]').forEach((item) => { item.hidden = !item.dataset.search.includes(value); }); } })),
    h('p', { class: 'small muted' }, total > bot.ai.knowledge_char_budget * 0.7
      ? `Tienes mucha información (${total.toLocaleString()} caracteres): en cada respuesta se usa la más relacionada con la pregunta. Marca como "esencial" lo que siempre deba tener presente.`
      : `${items.length} ${items.length === 1 ? 'tema' : 'temas'} cargados.`),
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
