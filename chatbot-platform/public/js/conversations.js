import { fieldControl } from './contact-fields.js';
import { workspaceTabs } from './contact-workspace.js';
import { workRecovery } from './work-recovery.js';
import { dataLabel, flowCard } from './bot.js';
import { channelIcon } from './channels.js';
import { api, area, check, clone, debounce, dialog, field, fill, fmtDate, fmtPhone, h, initialsOf, lines, personTint, poll, run, select, state, text, toast, confirmAction, ask, named, LOCALE } from './core.js';
import { icon, okMark } from './icons.js';
import { acct, isAdmin, isSuper, withAcct } from './session.js';
import { pipelineCard } from './pipeline.js';
import { quotesCard } from './quotes.js';
import { teachDialog } from './unanswered.js';

/* ------------------------------ Conversaciones ------------------------------ */

// El asistente atendiendo es lo normal (gris); el color queda para lo que pide a una persona.
const STATUS_BADGE = { bot: ['', 'Bot'], human: ['orange', 'Con persona'], closed: ['', 'Cerrada'] };

/** Última vez que una persona tomó la conversación del contacto: desde dónde y quién (queda en el contacto). */

const REQUEST_REASON = { inicio: 'primer contacto', tiempo: 'volvió después de un tiempo', contenido: 'pidió otra vez lo mismo', reapertura: 'se reabrió la conversación', campaña: 'una campaña', reinicio: 'se reinició' };

/** Solicitudes del cliente en esta conversación: cada vez que volvió por lo mismo, con su resultado y sus respuestas. */
export function requestsCard(list = []) {
  if (list.length < 2) return null;
  return h('details', { class: 'small', open: true }, h('summary', {}, `Solicitudes: ${list.length} (la actual es la ${list.length}.ª)`),
    h('ul', { style: 'margin:6px 0;padding-left:18px' }, [...list].reverse().map((r) => h('li', {},
      h('strong', {}, `${r.number}.ª`), ` · ${fmtDate(r.started_at)} · ${REQUEST_REASON[r.reason] || r.reason}`,
      r.ended_at ? ` · ${r.goal_completed_at ? 'cumplió el objetivo' : 'sin cumplir el objetivo'}` : ' · en curso',
      Object.keys(r.data || {}).length ? h('div', { class: 'muted' }, Object.entries(r.data).map(([k, v]) => `${k}: ${v}`).join(' · ')) : null))));
}

function handoffText(ct, by) {
  if (!ct.handoff_at) return '';
  const who = by ? by.name || by.email : '';
  const phrase = {
    telefono: 'Atendida desde el teléfono del negocio',
    panel: `Atendida desde el panel${who ? ` por ${who}` : ''}`,
    regla: who ? `Asignada por una regla a ${who}` : 'Pasada a una persona por una regla',
    bot: 'Pasada a una persona por el asistente',
  }[ct.handoff_via] || 'Atendida por una persona';
  return `${phrase} · ${fmtDate(ct.handoff_at)}`;
}

/** Pendientes y notas del cliente: lo que falta por hacer con esa persona, o dónde se quedó la conversación. */
export function tasksCard(data, c, ct, reload, draft) {
  let adding = false;
  const tasks = data.tasks || [];
  const open = tasks.filter((t) => t.kind === 'pendiente' && t.status === 'abierta').length;
  const row = (t) => {
    const meta = [
      t.kind === 'pendiente' && t.due_on ? `vence ${t.due_on}` : '',
      t.created_by_name ? `por ${t.created_by_name}` : t.created_via === 'regla' ? 'por una regla' : '',
      t.conversation_id === c.id ? 'en esta conversación' : '',
      t.kind === 'pendiente' && t.status === 'hecha' && t.done_at ? `hecho el ${fmtDate(t.done_at)}` : '',
    ].filter(Boolean).join(' · ');
    return h('div', { class: `task-row${t.status === 'hecha' ? ' done' : ''}` },
      t.kind === 'pendiente'
        ? h('input', { type: 'checkbox', checked: t.status === 'hecha', title: 'Marcar como hecho', 'aria-label': `Hecho: ${t.body.slice(0, 80)}`, onchange: async (e) => { const box = e.target; if (await run(() => api('PATCH', `/api/tasks/${t.id}`, { status: box.checked ? 'hecha' : 'abierta' }))) reload(); else box.checked = !box.checked; } })
        : h('span', { class: 'badge' }, 'nota'),
      h('div', { style: 'flex:1' }, h('div', { class: 'task-text' }, t.body), meta ? h('div', { class: 'small muted' }, meta) : null),
      h('button', { class: 'small', title: 'Borrar', 'aria-label': `Borrar ${t.kind === 'pendiente' ? 'pendiente' : 'nota'}: ${t.body.slice(0, 80)}`,
        onclick: async () => {
          if (!(await confirmAction(`¿Borrar ${t.kind === 'pendiente' ? 'el pendiente' : 'la nota'} «${t.body.slice(0, 80)}»?`, t.kind === 'pendiente' ? 'Borrar pendiente' : 'Borrar nota'))) return;
          if (await run(() => api('DELETE', `/api/tasks/${t.id}`), 'Borrado')) reload();
        } }, icon('x', 14)));
  };
  const add = async () => {
    if (adding) return;
    if (!draft.body.trim()) return toast('Escribe el pendiente o la nota', true);
    const body = { kind: draft.kind, body: draft.body.trim(), due_on: draft.kind === 'pendiente' && draft.due_on ? draft.due_on : null, conversation_id: c.id };
    adding = true;
    try { if (await run(() => api('POST', `/api/contacts/${ct.id}/tasks`, body), 'Guardado')) { draft.body = ''; draft.due_on = ''; draft.open = false; await reload(); } } finally { adding = false; }
  };
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Pendientes y notas', open ? h('span', { class: 'badge orange', style: 'margin-left:6px' }, `${open} abierto${open === 1 ? '' : 's'}`) : null),
    tasks.length ? h('div', { class: 'tasks' }, tasks.map(row)) : h('p', { class: 'small muted', style: 'margin:0' }, 'Todavía no hay pendientes ni notas.'),
    h('details', { class: 'side-more', open: !!draft.open || !!draft.body, ontoggle: (e) => { draft.open = e.currentTarget.open; } }, h('summary', {}, 'Agregar pendiente o nota'), h('div', { class: 'task-form' },
      field('Tipo de anotación', select(draft, 'kind', [['pendiente', 'Pendiente'], ['nota', 'Nota']])),
      field('Pendiente o nota', area(draft, 'body', { placeholder: 'Ej. Confirmar la cotización el jueves' })),
      h('div', { class: 'row' },
        h('input', { type: 'date', 'aria-label': 'Fecha límite (opcional, solo pendientes)', value: draft.due_on, oninput: (e) => (draft.due_on = e.target.value) }),
        h('button', { class: 'small', onclick: add }, 'Agregar')))));
}

/** Lo que ya se sabe del cliente, para leerlo de un vistazo (se corrige en «Editar datos»). */
function knownData(ct, keys, labelOf) {
  const rows = [
    ['Nombre', ct.name || ct.push_name],
    ['Teléfono', ct.phone ? fmtPhone(ct.phone) : ''],
    ...keys.map((k) => [labelOf(k), ct.data?.[k]]),
    ['Notas', (ct.notes || []).join(' · ')],
    ['Etiquetas', (ct.tags || []).join(', ')],
  ].filter(([, v]) => v !== undefined && v !== null && String(v).trim());
  return [
    rows.length ? h('dl', { class: 'known-data' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', { translate: 'no' }, String(v))])) : h('p', { class: 'small muted', style: 'margin:8px 0 0' }, 'Todavía no hay datos. El asistente los guarda solo conforme el cliente los da.'),
    ct.opted_out ? h('p', { class: 'small', style: 'margin:8px 0 0' }, h('span', { class: 'badge orange' }, 'Dado de baja')) : null,
  ];
}

/** Foto o documento del cliente: la imagen se ve en el chat y cualquier archivo se descarga tal como llegó. */
const customerMedia = (m) => {
  const url = `/api/messages/${m.id}/media`;
  const name = m.media_name || (m.media_kind === 'image' ? 'foto' : 'documento');
  const size = m.media_size ? (m.media_size >= 1048576 ? `${(m.media_size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(m.media_size / 1024))} KB`) : '';
  return h('div', { class: 'media' },
    m.media_kind === 'image' ? h('a', { href: url, target: '_blank', rel: 'noopener' }, h('img', { src: url, alt: name })) : null,
    m.media_kind === 'video' ? h('video', { src: url, controls: true, preload: 'metadata', 'aria-label': name, style: 'max-width:100%' }) : null,
    m.media_summary ? h('div', { class: 'small muted' }, `Lo que entendió el asistente: ${m.media_summary}`) : null,
    h('a', { href: url, download: name }, icon('paperclip', 14), ` ${name}${size ? ` · ${size}` : ''}`),
    m.media_complete === false ? h('div', { class: 'small muted' }, 'El archivo llegó incompleto: pídele al cliente que lo envíe de nuevo.') : null);
};

export async function viewConversations(root, params) {
  const [bots, channels] = await Promise.all([api('GET', `/api/chatbots${acct()}`), api('GET', `/api/channels${acct()}`)]);
  const f = {
    chatbot_id: params.get('chatbot_id') || '',
    channel_id: params.get('channel_id') || '',
    channel_type: params.get('channel_type') || '',
    status: params.get('status') || '',
    search: params.get('search') || '',
    assigned: params.get('assigned') || '',
  };
  const apply = () => { if (f.chatbot_id && f.channel_id && !channels.some((c) => c.id === f.channel_id && c.chatbot_id === f.chatbot_id)) f.channel_id = ''; if (f.channel_type && f.channel_id && !channels.some((c) => c.id === f.channel_id && c.type === f.channel_type)) f.channel_id = ''; location.hash = `#/conversations?${new URLSearchParams(Object.entries(f).filter(([, v]) => v))}`; };
  const table = h('tbody');
  // Tableta y teléfono: la bandeja es la misma lista de dos líneas que en escritorio (la tabla queda para «Vista de tabla»).
  const compact = matchMedia('(max-width: 1099px)').matches && params.get('vista') !== 'tabla';
  const list = h('ul', { class: 'inbox-items compact-list', 'aria-label': 'Conversaciones' });
  const showAccount = isSuper() && !state.accountId;
  let cursor = '';
  let rowsSoFar = [];
  let loading = false;
  const more = h('button', { hidden: true, onclick: () => load(true) }, 'Cargar más conversaciones');
  const load = async (append = false) => {
    if (loading) return;
    loading = true; more.disabled = true;
    try {
    const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
    if (isSuper() && state.accountId) qs.set('account_id', state.accountId);
    qs.set('page', 'true');
    if (append && cursor) qs.set('cursor', cursor);
    const page = await api('GET', `/api/conversations?${qs}`);
    cursor = page.next_cursor; more.hidden = !page.has_more;
    rowsSoFar = append ? [...rowsSoFar, ...page.items.filter((r) => !rowsSoFar.some((old) => old.id === r.id))] : page.items;
    const rows = rowsSoFar;
    const holder = compact ? list : table;
    const focused = holder.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
    if (compact) {
      fill(list, rows.length ? rows.map((c) => inboxRow(c)) : h('li', { class: 'muted small', style: 'padding:16px' }, 'No hay conversaciones.'));
      if (focused) list.querySelector(`a[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
      return;
    }
    fill(table,
      ...(rows.length ? rows.map((c) => {
        const [cls, label] = STATUS_BADGE[c.status] || ['', c.status];
        return h('tr', { class: 'click', onclick: () => (location.hash = `#/conversation/${c.id}`) },
          h('td', {}, h('a', { href: `#/conversation/${c.id}` }, h('strong', {}, c.name || c.push_name || (c.channel_type === 'webchat' ? 'Visitante del sitio' : 'Sin nombre'))), h('div', { class: 'muted small' }, c.phone ? fmtPhone(c.phone) : '')),
          h('td', {}, channelIcon(c.channel_type, c.channel_platform), ' ', c.channel_name, h('div', { class: 'muted small' }, c.chatbot_name || 'sin chatbot')),
          showAccount ? h('td', { class: 'small' }, c.account_name) : null,
          h('td', {}, h('span', { class: `badge ${cls}` }, label), c.status === 'human' && c.handoff_reason ? h('div', { class: 'muted small' }, c.handoff_reason) : null),
          h('td', { class: 'small' }, c.assigned_user_id ? (c.assigned_name || c.assigned_email) : h('span', { class: 'muted' }, '—')),
          h('td', { class: 'muted' }, (c.last_message || '').slice(0, 90)),
          h('td', { class: 'muted small' }, fmtDate(c.last_message_at)));
      }) : [h('tr', {}, h('td', { colspan: 7, class: 'muted' }, 'No hay conversaciones.'))]),
    );
    if (focused) table.querySelector(`a[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    } finally { loading = false; more.disabled = false; }
  };
  const types = state.meta.channel_types.map((t) => [t.type, t.label]);
  // Exportar a CSV (se abre en Excel o Google Sheets); respeta los filtros de arriba cuando aplican.
  const exportUrl = (kind) => {
    const qs = new URLSearchParams();
    if (isSuper() && state.accountId) qs.set('account_id', state.accountId);
    if (f.channel_id) qs.set('channel_id', f.channel_id);
    if (f.chatbot_id && kind === 'conversations') qs.set('chatbot_id', f.chatbot_id);
    if (f.status && kind === 'conversations') qs.set('status', f.status);
    return `/api/export/${kind}.csv?${qs}`;
  };
  // Exportar pide el código si el último tiene más de 15 minutos: se confirma antes de descargar.
  const exportLink = (kind, label) => h('a', { href: exportUrl(kind), download: '', onclick: async (e) => {
    e.preventDefault();
    const href = e.currentTarget.href;
    const { stepUpDownload } = await import('./mfa.js');
    stepUpDownload(href);
  } }, label);
  const exportMenu = isAdmin()
    ? h('details', { class: 'menu' },
      h('summary', { class: 'btn' }, icon('download', 16), 'Exportar'),
      h('div', { class: 'menu-items' },
        exportLink('contacts', 'Contactos (CSV)'),
        exportLink('conversations', 'Conversaciones (CSV)'),
        exportLink('messages', 'Mensajes completos (CSV)')))
    : null;
  const filters = [
    h('div', { class: 'filter' }, field('Agente', select(f, 'chatbot_id', [['', 'Todos los chatbots'], ...bots.map((b) => [b.id, b.name])], apply))),
    h('div', { class: 'filter' }, field('Plataforma', select(f, 'channel_type', [['', 'Todas las plataformas'], ...types], apply))),
    h('div', { class: 'filter' }, field('Conexión', select(f, 'channel_id', [['', 'Todos los canales'], ...channels.map((c) => [c.id, c.name])], apply))),
    h('div', { class: 'filter' }, field('Estado', select(f, 'status', [['', 'Todos los estados'], ['bot', 'Atendidas por bot'], ['human', 'Con persona'], ['closed', 'Cerradas']], apply))),
    // El agente solo ve sus conversaciones: el filtro por persona no le sirve.
    isAdmin() ? h('div', { class: 'filter' }, field('Atiende', select(f, 'assigned', [['', 'Todas las personas'], ['me', 'Asignadas a mí'], ['none', 'Sin asignar']], apply))) : null,
  ];
  const search = h('div', { class: 'search-field' }, h('input', { type: 'search', 'aria-label': 'Buscar nombre o teléfono', placeholder: 'Buscar nombre o teléfono…', value: f.search, onchange: (e) => { f.search = e.target.value; apply(); } }));
  const active = Object.values(f).filter(Boolean).length;
  const chosen = active - (f.search ? 1 : 0);
  // En tableta y celular la lista va primero: la búsqueda, el estado a un toque y los demás filtros plegados (abiertos
  // solo si hay alguno puesto).
  const statusTabs = h('div', { class: 'inbox-tabs', role: 'group', 'aria-label': 'Filtrar conversaciones' }, INBOX_TABS.map(([k, l]) => h('button', { type: 'button', 'aria-pressed': String(f.status === k), class: f.status === k ? 'active' : '', onclick: () => { f.status = k; apply(); } }, l)));
  const folded = compact || matchMedia('(max-width: 760px)').matches;
  const filterCard = folded
    ? h('div', { class: 'stack compact-filters' }, search, compact ? statusTabs : null, h('details', { class: 'filters', open: chosen - (compact && f.status ? 1 : 0) > 0 }, h('summary', {}, chosen ? `Filtros (${chosen})` : 'Filtros'), h('div', { class: 'row' }, filters)))
    : h('div', { class: 'card row' }, filters, search);
  root.append(
    h('div', { class: 'row between' }, h('h1', {}, 'Conversaciones'), exportMenu),
    workspaceTabs('inbox'),
    filterCard,
    active ? h('button', { class: 'small', onclick: () => { location.hash = '#/conversations'; } }, 'Limpiar filtros') : null,
    compact ? h('div', { class: 'card compact-inbox' }, list)
      : h('div', { class: 'card' }, h('table', { class: 'responsive-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Cliente'), h('th', {}, 'Canal'), showAccount ? h('th', {}, 'Cuenta') : null, h('th', {}, 'Estado'), h('th', {}, 'Asignada a'), h('th', {}, 'Último mensaje'), h('th', {}, 'Fecha'))), table)),
  );
  root.append(h('button', { class: 'small', onclick: () => load() }, 'Actualizar bandeja'), more);
  await load();
  poll(() => { if (!rowsSoFar.length || rowsSoFar.length <= 100) return load(); }, 10000, root);
}

/* ============================== Bandeja en tres paneles ============================== */

/** Un «ok» o un saludo del equipo no enseña nada: el botón sale desde esta cantidad de letras. */
const TEACH_MIN = 15;

const INBOX_TABS = [['', 'Todas'], ['human', 'Con persona'], ['bot', 'Bot'], ['closed', 'Cerradas']];
let inboxScroll = 0;
const shortTime = (d) => {
  if (!d) return '';
  const t = new Date(d);
  const mins = (Date.now() - t) / 60000;
  if (mins < 1) return 'ahora';
  if (mins < 60) return `${Math.round(mins)} min`;
  if (new Date().toDateString() === t.toDateString()) return t.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', ...(state.timeZone ? { timeZone: state.timeZone } : {}) });
  return t.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', ...(state.timeZone ? { timeZone: state.timeZone } : {}) });
};
// Cada persona con su tinte pálido estable (el mismo que en la cola del inicio).
const avatarOf = (name, key) => h('span', { class: 'inbox-avatar person', style: personTint(key), 'aria-hidden': 'true' }, initialsOf(name));

/** Una conversación en la bandeja: quién y cuándo, el último mensaje y, solo si no es lo normal, su estado. */
function inboxRow(c, id) {
  const name = c.name || c.push_name || (c.channel_type === 'webchat' ? 'Visitante del sitio' : c.phone ? fmtPhone(c.phone) : 'Sin nombre');
  const waiting = c.last_direction === 'in' && c.status !== 'closed';
  return h('li', {}, h('a', { href: `#/conversation/${c.id}`, class: `inbox-item${c.id === id ? ' active' : ''}${waiting ? ' waiting' : ''}`, 'aria-current': c.id === id ? 'true' : null },
    avatarOf(name, c.contact_id || c.id),
    h('div', { class: 'inbox-item-body' },
      h('div', { class: 'inbox-line' }, h('strong', {}, name),
        waiting ? h('span', { class: 'unread-dot', 'aria-hidden': 'true' }) : null,
        h('span', { class: 'small muted inbox-time' }, shortTime(c.last_message_at))),
      h('div', { class: 'inbox-preview' }, channelIcon(c.channel_type), ' ', (c.last_message || '').slice(0, 120)),
      // Una sola marca de estado y solo si no es lo normal (el asistente atendiendo): con persona, con su motivo, o cerrada.
      c.status !== 'bot' || c.assigned_name ? h('div', { class: 'inbox-meta' },
        c.status === 'human' ? h('span', { class: 'badge orange' }, 'Con persona') : c.status === 'closed' ? h('span', { class: 'badge' }, 'Cerrada') : null,
        c.status === 'human' && c.handoff_reason ? h('span', { class: 'small muted inbox-reason' }, c.handoff_reason) : null,
        c.assigned_name && !(c.status === 'human' && c.handoff_reason) ? h('span', { class: 'small muted with-icon' }, icon('user', 12), c.assigned_name) : null) : null,
      c.status === 'bot' ? h('span', { class: 'sr-only' }, 'Atiende el bot') : null,
      waiting ? h('span', { class: 'sr-only' }, 'Esperando respuesta') : null)));
}

/**
 * Conversaciones como en Go High Level: la lista a la izquierda, el chat al centro y la ficha del cliente a la derecha.
 * En pantallas angostas (o con «vista de tabla») se usa la bandeja con filtros y la conversación a pantalla completa.
 */
export async function viewInbox(root, params, id) {
  const wide = matchMedia('(min-width: 1100px)').matches;
  if (!wide || params.get('vista') === 'tabla') return id ? viewConversation(root, id) : viewConversations(root, params);
  const f = { status: params.get('status') || '', search: params.get('search') || '' };
  const items = h('ul', { class: 'inbox-items', 'aria-label': 'Conversaciones' });
  const list = h('aside', { class: 'inbox-list' },
    h('div', { class: 'inbox-list-head' },
      h('div', { class: 'row between' }, h('h1', { style: 'margin:0;font-size:18px' }, 'Conversaciones'), h('a', { class: 'small', href: '#/conversations?vista=tabla' }, 'Vista de tabla')),
      h('input', { type: 'search', placeholder: 'Buscar nombre o teléfono…', 'aria-label': 'Buscar conversaciones', value: f.search, oninput: (e) => { f.search = e.target.value.trim(); searchLater(); }, onchange: () => { searchLater.cancel(); load(); } }),
      // Filtros de una misma lista (no pestañas): botones con aria-pressed dentro de un grupo con nombre.
      h('div', { class: 'inbox-tabs', role: 'group', 'aria-label': 'Filtrar conversaciones' }, INBOX_TABS.map(([k, l]) => h('button', { type: 'button', 'aria-pressed': String(f.status === k), class: f.status === k ? 'active' : '', onclick: (e) => { f.status = k; e.currentTarget.parentNode.querySelectorAll('button').forEach((b) => { const on = b === e.currentTarget; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); }); load(); } }, l)))),
    items);
  items.addEventListener('scroll', () => { inboxScroll = items.scrollTop; });
  const detail = h('section', { class: 'inbox-detail' });
  root.append(h('div', { class: 'inbox' }, list, detail));
  let shown = [];
  let inboxSignature = '';
  const query = () => {
    const qs = new URLSearchParams({ page: 'true', ...(f.status ? { status: f.status } : {}), ...(f.search ? { search: f.search } : {}) });
    if (isSuper() && state.accountId) qs.set('account_id', state.accountId);
    return qs.toString();
  };
  const load = async () => {
    const qs = query();
    const page = await api('GET', `/api/conversations?${qs}`);
    // Al buscar mientras se escribe, la respuesta de una búsqueda que ya cambió no tapa la de la búsqueda nueva.
    if (qs !== query()) return;
    shown = page.items;
    // Sin cambios no se vuelve a dibujar (el lector no relee el enlace enfocado cada 10 s); con cambios, el foco sigue
    // en la misma conversación.
    const listSignature = JSON.stringify([page.items, Math.floor(Date.now() / 60000)]); // y una vez por minuto, por «hace 5 min»
    if (listSignature === inboxSignature) return;
    inboxSignature = listSignature;
    const focused = items.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
    fill(items, page.items.length ? page.items.map((c) => inboxRow(c, id)) : h('li', { class: 'muted small', style: 'padding:16px' }, 'No hay conversaciones.'));
    items.scrollTop = inboxScroll;
    if (focused) items.querySelector(`a[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  };
  // Si la persona ya cambió de pantalla, la búsqueda pendiente no se hace.
  const searchLater = debounce(() => { if (root.isConnected) load().catch(() => toast('No se pudo buscar. Inténtalo de nuevo.', true)); });
  await load();
  poll(load, 10000, root);
  if (id) await viewConversation(detail, id, { embedded: true });
  else {
    // Sin conversación abierta: la cola de quienes esperan a una persona (la espera más larga primero), con la primera
    // a un clic. Sin nadie esperando, la invitación a elegir una conversación.
    const queue = shown.filter((c) => c.status === 'human').sort((a, b) => new Date(a.last_message_at) - new Date(b.last_message_at));
    const nameOf = (c) => c.name || c.push_name || (c.phone ? fmtPhone(c.phone) : 'Cliente');
    const next = queue[0];
    detail.append(queue.length
      ? h('section', { class: 'inbox-empty has-queue', 'aria-labelledby': 'inbox-queue-title' },
          h('div', { class: 'row between' },
            h('div', {}, h('h2', { id: 'inbox-queue-title' }, 'Esperan a una persona'),
              h('p', { class: 'muted' }, `${queue.length} ${queue.length === 1 ? 'conversación espera' : 'conversaciones esperan'} a alguien del equipo; la de más espera va primero.`)),
            h('a', { class: 'btn primary', href: `#/conversation/${next.id}` }, `Atender a ${nameOf(next)}`)),
          h('ul', { class: 'queue' }, queue.slice(0, 8).map((c) => h('li', {}, h('a', { href: `#/conversation/${c.id}` },
            avatarOf(nameOf(c), c.contact_id || c.id),
            h('strong', {}, nameOf(c)),
            h('span', { class: 'why' }, c.handoff_reason || c.last_message || ''),
            h('time', { datetime: c.last_message_at }, shortTime(c.last_message_at)),
            h('span', { class: 'go' }, 'Atender'))))))
      : h('div', { class: 'inbox-empty' }, h('div', { class: 'inbox-empty-mark' }, icon('chat', 32)), h('h2', {}, 'Elige una conversación'), h('p', { class: 'muted' }, 'Aquí ves el chat y, a la derecha, los datos del cliente, sus citas y sus pendientes.')));
  }
}

export async function viewConversation(root, id, opts = {}) {
  // role=log: los mensajes que llegan se anuncian solos (solo los agregados, no los cambios de estado).
  const chat = h('div', { class: 'chat', id: 'conversation-messages', tabindex: '-1', role: 'log', 'aria-relevant': 'additions', 'aria-label': 'Mensajes de la conversación' });
  const bubbles = new Map();
  const side = h('div');
  const header = h('div');
  const input = h('textarea', { 'aria-label': 'Mensaje al cliente', placeholder: 'Escribe como persona del equipo… (Enter para enviar)', onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } } });
  let messageSignature = '';
  let headerSignature = '';
  let firstMessageId = null;
  const messageMap = new Map();
  let sending = false;
  let loadingChat = false;
  let sideDirty = false;
  let sideVersion = null;
  const sideHint = h('p', { class: 'small', role: 'status', hidden: true }, 'Cambios sin guardar. La actualización automática no los modifica.');
  const markContactDirty = (event) => { if (event.target.closest('#customer-data')) { sideDirty = true; sideHint.hidden = false; } };
  side.addEventListener('input', markContactDirty);
  side.addEventListener('change', markContactDirty);
  const taskDraft = { kind: 'pendiente', body: '', due_on: '' };
  const tasksBox = h('div');
  const refreshTasks = () => fill(tasksBox, tasksCard(data, data.conversation, data.contact, async () => { await load(); refreshTasks(); }, taskDraft));
  const older = h('button', { class: 'small', hidden: true, onclick: async () => { if (!messageMap.size) return; const d = await run(() => api('GET', `/api/conversations/${id}?before=${Math.min(...messageMap.keys())}`)); if (d) { older.hidden = !d.has_more_messages; d.messages.forEach((m) => messageMap.set(Number(m.id), m)); await load(); } } }, 'Cargar mensajes anteriores');
  let data;

  const send = async () => {
    const text = input.value.trim();
    if (!text || sending) return;
    sending = true; sendButton.disabled = true;
    const ok = await run(() => api('POST', `/api/conversations/${id}/send`, { text }));
    sending = false; sendButton.disabled = false;
    if (ok) { if (input.value.trim() === text) input.value = ''; await load(true); }
  };

  // Galería del catálogo para enviar una foto a mano.
  const gallery = h('div', { class: 'gallery', hidden: true });
  const togglePhotos = async () => {
    if (!gallery.hidden) { gallery.hidden = true; return; }
    if (!data?.chatbot) return toast('Esta conversación no tiene asistente: no hay catálogo de fotos', true);
    const imgs = (await api('GET', `/api/chatbots/${data.chatbot.id}/images`)).filter((i) => i.active);
    fill(gallery, imgs.length
      ? imgs.map((img) => h('button', { class: 'thumb', title: `Enviar "${img.name}"`, onclick: async (event) => {
          if (sending) return; sending = true; const button = event.currentTarget; button.disabled = true;
          try { if (await run(() => api('POST', `/api/conversations/${id}/send-image`, { image_id: img.id }), (img.kind || 'image') === 'image' ? 'Foto enviada' : 'Archivo enviado')) { gallery.hidden = true; await load(true); } }
          finally { sending = false; button.disabled = false; }
        } }, (img.kind || 'image') === 'image'
          ? h('img', { src: `/api/images/${img.id}/file?v=${encodeURIComponent(img.file_path)}`, alt: img.name, loading: 'lazy' })
          : h('span', { class: 'file-thumb', 'aria-hidden': 'true' }, icon({ video: 'video', document: 'file', audio: 'audio' }[img.kind] || 'paperclip', 28)),
        h('span', { class: 'small' }, img.name)))
      : h('p', { class: 'muted small' }, 'No hay fotos ni archivos activos. Súbelos en el asistente → Fotos y archivos.'));
    gallery.hidden = false;
  };

  // WhatsApp oficial: pasadas 24 h desde el último mensaje del cliente solo se puede enviar una plantilla aprobada.
  const windowNote = h('p', { class: 'banner warn small', hidden: true });
  const templateButton = h('button', { hidden: true, title: 'Enviar una plantilla aprobada de WhatsApp', onclick: async () => {
    const list = (await api('GET', withAcct('/api/wa-templates'))).filter((t) => t.sendable);
    if (!list.length) return toast('No hay plantillas aprobadas. Créalas en Ajustes → Redes sociales → Plantillas.', true);
    const pick = { template_id: list[0].id, params: [] };
    const box = h('div');
    const draw = () => {
      const t = list.find((x) => x.id === pick.template_id);
      fill(box,
        field('Plantilla', h('select', { onchange: (e) => { pick.template_id = e.target.value; pick.params = []; draw(); } }, list.map((x) => h('option', { value: x.id, selected: x.id === pick.template_id }, `${x.name} (${x.language})`)))),
        h('p', { class: 'small muted', style: 'white-space:pre-wrap' }, t?.body || ''),
        h('p', { class: 'small muted' }, 'Meta cobra cada plantilla a la tarjeta de tu negocio en Meta (aparte de tu plan).'),
        t?.variables ? Array.from({ length: t.variables }, (_, i) => field(`Variable {{${i + 1}}}`, h('input', { value: pick.params[i] ?? '', placeholder: '{{nombre}} o un texto', oninput: (e) => (pick.params[i] = e.target.value) }))) : null);
    };
    draw();
    if (!(await dialog('Enviar una plantilla de WhatsApp', box, 'Enviar'))) return;
    if (await run(() => api('POST', `/api/conversations/${id}/send-template`, pick), 'Plantilla enviada')) await load(true);
  } }, icon('file', 16), 'Plantilla');
  const drawWindow = (d) => {
    const official = d.channel?.type === 'zernio' && d.channel?.platform === 'whatsapp';
    templateButton.hidden = !official;
    const lastIn = [...d.messages].reverse().find((m) => m.direction === 'in');
    const closed = official && (!lastIn || Date.now() - new Date(lastIn.created_at).getTime() > 24 * 3600 * 1000);
    windowNote.hidden = !closed;
    fill(windowNote, closed ? 'Pasaron más de 24 h desde el último mensaje del cliente: WhatsApp solo deja enviarle una plantilla aprobada (botón «Plantilla»). Cuando te responda, vuelves a escribir libre.' : '');
  };

  let team = null;
  /** Quién atiende esta conversación y a quién pasársela (round robin o una persona concreta). */
  const assignRow = (d) => {
    const c = d.conversation;
    const me = state.me.user;
    const sel = h('select', { 'aria-label': 'Asignar conversación', style: 'width:auto;max-width:260px', onchange: async (e) => {
      const v = e.target.value;
      if (!v) return;
      const r = await run(() => api('PUT', `/api/conversations/${id}/assign`, { user_id: v === 'none' ? null : v }), v === 'none' ? 'Sin asignar' : 'Asignada');
      if (!r) return;
      // Un agente solo ve lo suyo: al soltarla, la conversación sale de su bandeja y vuelve a ella.
      if (!isAdmin()) { location.hash = '#/conversations'; return; }
      load(true);
    } },
      h('option', { value: '' }, 'Cambiar asignación…'),
      isAdmin() ? h('option', { value: 'next' }, 'Siguiente por turnos') : null,
      isAdmin() ? (team || []).map((u) => h('option', { value: u.id }, `${u.name || u.email}${u.available === false ? ' (no disponible)' : ''}`)) : null,
      c.assigned_user_id ? h('option', { value: 'none' }, 'Quitar asignación') : null);
    sel.classList.add('compact');
    return h('div', { class: 'row conv-assign' },
      h('span', { class: 'small muted' }, 'Atiende:'),
      c.assigned_user_id ? h('strong', { class: 'small' }, `${d.assignee?.name || d.assignee?.email || 'alguien'}${c.assigned_user_id === me.id ? ' (tú)' : ''}`) : h('span', { class: 'small muted' }, 'sin asignar'),
      c.assigned_user_id !== me.id ? h('button', { class: 'small ghost', onclick: async () => { if (await run(() => api('PUT', `/api/conversations/${id}/assign`, { user_id: 'me' }), 'Es tuya')) load(true); } }, 'Quedármela') : null,
      isAdmin() || c.assigned_user_id === me.id ? sel : null);
  };

  const load = async (force = false) => {
    if (loadingChat) return;
    loadingChat = true;
    try {
    if (team === null && isAdmin()) team = await api('GET', `/api/users${acct()}`).then((u) => u.filter((x) => x.account_id && x.active)).catch(() => []);
    const recent = [...messageMap.values()].filter((m) => m.direction === 'out').slice(-100).map((m) => m.id);
    const newest = messageMap.size ? Math.max(...messageMap.keys()) : null;
    data = await api('GET', `/api/conversations/${id}${newest !== null && !force ? `?after=${newest}${recent.length ? '&watch=' + recent.join(',') : ''}` : ''}`);
    if (!data.messages_incremental) older.hidden = !data.has_more_messages;
    state.timeZone = data.timezone;
    data.messages.forEach((m) => messageMap.set(Number(m.id), m));
    data.messages = [...messageMap.values()].sort((a, b) => Number(a.id) - Number(b.id));
    drawWindow(data);
    const { conversation: c, contact: ct, messages } = data;
    const [cls, label] = STATUS_BADGE[c.status] || ['', c.status];
    const nextHeader = JSON.stringify([c.status, c.handoff_reason, c.assigned_user_id, ct.name, ct.push_name, ct.phone, ct.handoff_at, data.handoff_by_user, data.channel?.name, data.chatbot?.name, data.agent]);
    if (nextHeader !== headerSignature) {
    headerSignature = nextHeader;
    const handoff = handoffText(ct, data.handoff_by_user);
    fill(header,
      h('div', { class: 'conv-head' },
        h('div', { class: 'conv-title' },
          // En la vista de tres paneles el título de la página es «Conversaciones»: el del cliente es un subtítulo (un solo h1).
          h(opts.embedded ? 'h2' : 'h1', { 'data-focus': opts.embedded ? '' : null }, ct.name || ct.push_name || 'Cliente', ' ', h('span', { class: `badge ${cls}` }, label)),
          h('p', { class: 'muted small conv-sub' }, channelIcon(data.channel?.type, data.channel?.platform), ' ', data.channel?.name, ' · ', data.chatbot?.name || 'sin chatbot', ct.phone ? ` · ${fmtPhone(ct.phone)}` : '')),
        h('div', { class: 'row conv-actions' },
          c.status !== 'human' ? h('button', { onclick: async () => { if (!(await run(() => api('POST', `/api/conversations/${id}/takeover`), 'Tomaste la conversación'))) return; load(true); } }, 'Tomar conversación') : null,
          c.status !== 'bot' ? h('button', { onclick: async () => { if (!(await run(() => api('POST', `/api/conversations/${id}/release`), 'El bot vuelve a responder'))) return; load(true); } }, 'Devolver al bot') : null,
          c.status !== 'closed' ? h('button', { onclick: async () => { if (!(await run(() => api('POST', `/api/conversations/${id}/close`), 'Cerrada'))) return; load(true); } }, 'Cerrar') : null)),
      // Por qué espera a una persona: lo primero que hay que saber para responder.
      c.status === 'human' && c.handoff_reason ? h('p', { class: 'conv-reason' }, h('strong', {}, 'Motivo: '), c.handoff_reason, handoff ? h('span', { class: 'small' }, ` · ${handoff}`) : null) : null,
      assignRow(data),
      handoff && !(c.status === 'human' && c.handoff_reason) ? h('p', { class: 'muted small' }, handoff) : null,
      c.status === 'bot' && data.agent && !data.agent.on
        ? h('div', { class: 'card legend row between' },
            h('span', {}, h('span', { class: 'badge orange' }, data.agent.state === 'waiting' ? 'Asistente esperando su palabra de activación' : 'Asistente en pausa'), ' ',
              data.agent.state === 'paused' ? `${data.agent.reason}${data.agent.until ? ` · se reactiva ${fmtDate(data.agent.until)}` : ''}` : 'Aún no responde en esta conversación.'),
            h('button', { class: 'small', onclick: async () => { if (!(await run(() => api('POST', `/api/conversations/${id}/release`), 'El asistente vuelve a responder'))) return; load(true); } }, 'Reactivar asistente'))
        : null,
    );
    }
    const signature = JSON.stringify(messages.map((m) => [m.id, m.status, m.meta, m.content]));
    if (signature !== messageSignature) {
      const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 70;
      const previousTop = chat.scrollTop; const previousHeight = chat.scrollHeight;
      const firstRender = !messageSignature;
      const prepended = firstMessageId !== null && Number(messages[0]?.id) < firstMessageId;
      firstMessageId = Number(messages[0]?.id);
      messageSignature = signature;
      // Lo que contestó una persona se le puede enseñar al agente: la pregunta es lo último que escribió el cliente antes.
      const teachButton = (m) => {
        const botId = data.chatbot?.id;
        if (!botId || !isAdmin() || m.sender !== 'human' || m.status === 'failed' || (m.content || '').trim().length < TEACH_MIN) return null;
        return h('button', { class: 'small ghost teach-from-chat', title: 'El agente contestará esto cuando otro cliente lo pregunte', onclick: () => {
          const earlier = [...messageMap.values()].filter((x) => Number(x.id) < Number(m.id)).sort((a, b) => Number(b.id) - Number(a.id));
          const asked = earlier.find((x) => x.direction === 'in' && /[?¿]/.test(x.content || '')) || earlier.find((x) => x.direction === 'in' && x.content);
          return teachDialog(botId, { question: (asked?.content || '').slice(0, 200), answer: m.content });
        } }, 'Enseñárselo al agente');
      };
      const bubbleOf = (m) => {
        const cls = ['bubble', m.direction === 'in' ? 'in' : 'out', m.sender === 'human' ? 'human' : '', ['failed','uncertain'].includes(m.status) ? 'failed' : ''].join(' ');
        const who = m.sender === 'human' ? 'equipo' : m.sender === 'bot' ? 'bot' : '';
        // Quién habla, en texto para el lector (a la vista lo dicen el lado y el color de la burbuja).
        const speaker = m.direction === 'in' ? 'Cliente: ' : m.sender === 'human' ? 'Equipo: ' : m.sender === 'bot' ? 'Bot: ' : 'Mensaje enviado: ';
        return h('div', { class: cls }, h('span', { class: 'sr-only' }, speaker),
          m.image_id && m.type === 'image' ? h('img', { src: `/api/images/${m.image_id}/file`, alt: m.image_name || '' }) : null,
          m.image_id && m.type === 'video' ? h('video', { src: `/api/images/${m.image_id}/file`, controls: true, preload: 'metadata', 'aria-label': m.image_name || 'video', style: 'max-width:100%' }) : null,
          m.image_id && m.type !== 'image' && m.type !== 'video' ? h('a', { href: `/api/images/${m.image_id}/file`, target: '_blank', rel: 'noopener' }, icon('paperclip', 14), ` ${m.meta?.file_name || m.image_name || 'Archivo'}`) : null,
          m.image_id ? h('div', { class: 'small muted with-icon' }, icon(m.type === 'image' ? 'image' : 'paperclip', 14), m.image_code || '') : null,
          m.meta?.attachment_id ? h('a', { href: `/api/attachments/${m.meta.attachment_id}/file`, target: '_blank', rel: 'noopener' }, icon('paperclip', 14), ` ${m.meta.file_name || 'Archivo'}`) : null,
          m.media_kind ? customerMedia(m) : null,
          m.meta?.media_error ? h('div', { class: 'small muted' }, m.meta.media_error) : null,
          m.content ? h('span', { translate: 'no' }, m.content) : null,
          // Botones de un flujo (como los vio el cliente) y la opción que eligió.
          Array.isArray(m.meta?.buttons) && m.meta.buttons.length ? h('div', { class: 'msg-buttons', role: 'list', 'aria-label': 'Botones enviados' },
            m.meta.buttons.map((b) => h('span', { class: 'chip', role: 'listitem' }, b.kind === 'url' ? [icon('external', 14), b.label] : b.label))) : null,
          m.meta?.choice ? h('div', { class: 'small' }, `Eligió: ${m.meta.choice}`) : null,
          h('div', { class: 'meta' }, [who, fmtDate(m.created_at), m.status === 'failed' ? 'no enviado' : m.status==='uncertain'?'entrega sin confirmar':m.status==='cancelled'?'cancelado':'', m.meta?.fallback ? 'respaldo' : ''].filter(Boolean).join(' · ')),
          teachButton(m));
      };
      // Por mensaje y sin reconstruir la lista: un mensaje nuevo se agrega al final y el registro (role=log) lo anuncia;
      // la primera carga y los anteriores entran con aria-busy para no leer todo el historial.
      const quiet = firstRender || prepended;
      if (quiet) chat.setAttribute('aria-busy', 'true');
      const ids = new Set(messages.map((m) => String(m.id)));
      for (const [k, b] of bubbles) if (!ids.has(k)) { b.node.remove(); bubbles.delete(k); }
      let prev = null;
      for (const m of messages) {
        const k = String(m.id);
        const sig = JSON.stringify([m.status, m.meta, m.content]);
        const body = JSON.stringify([m.content, m.image_id, m.media_kind, m.meta?.buttons, m.meta?.choice, m.meta?.attachment_id]);
        let b = bubbles.get(k);
        if (!b) { b = { node: bubbleOf(m), sig, body }; bubbles.set(k, b); }
        else if (b.sig !== sig) {
          // Un cambio de estado (enviado, no enviado) solo toca la clase y la línea de abajo: no es un mensaje nuevo.
          const fresh = bubbleOf(m);
          b.node.className = fresh.className;
          if (b.body === body) b.node.querySelector(':scope > .meta').textContent = fresh.querySelector(':scope > .meta').textContent;
          else b.node.replaceChildren(...fresh.childNodes);
          b.sig = sig; b.body = body;
        }
        const want = prev ? prev.nextSibling : chat.firstChild;
        if (b.node !== want) chat.insertBefore(b.node, want);
        prev = b.node;
      }
      while (prev?.nextSibling) prev.nextSibling.remove();
      if (!prev) chat.replaceChildren();
      if (quiet) setTimeout(() => chat.removeAttribute('aria-busy'), 300);
      chat.scrollTop = prepended ? previousTop + Math.max(0, chat.scrollHeight - previousHeight) : atBottom || firstRender ? chat.scrollHeight : previousTop;
    }
    if (!sideDirty && (force || !side.contains(document.activeElement))) drawSide();
    } finally { loadingChat = false; }
  };

  const autoBox = h('div', { id: 'conversation-appointments', tabindex: '-1' });
  /** Secuencias, citas y envíos programados de esta conversación. */
  const drawAuto = async () => {
    const [auto, seqs, services] = await Promise.all([
      api('GET', `/api/conversations/${id}/automation`),
      api('GET', withAcct('/api/sequences')).catch(() => []),
      api('GET', withAcct('/api/services')).catch(() => []),
    ]);
    const enr = { sequence_id: seqs.find((q) => q.active)?.id || '' };
    const book = { service_id: services.find((q) => q.active)?.id || '', slot: '', notes: '', assigned_user_id: '' };
    const slotBox = h('div');
    const personBox = h('div');
    let slotList = [];
    // Con quién: automático (turnos, porcentajes o quien ya atiende) o una persona libre a esa hora.
    const drawPerson = () => {
      const free = slotList.find((x) => x.key === book.slot)?.users || [];
      if (!free.includes(book.assigned_user_id)) book.assigned_user_id = '';
      fill(personBox, isAdmin() && free.length > 1
        ? field('Con quién', select(book, 'assigned_user_id', [['', 'Automático (según el servicio)'], ...free.map((u) => [u, (team || []).find((x) => x.id === u)?.name || 'Persona del equipo'])]))
        : null);
    };
    const loadSlots = async () => {
      if (!book.service_id) return;
      slotList = await api('GET', `/api/services/${book.service_id}/slots`);
      book.slot = slotList[0]?.key || '';
      fill(slotBox, slotList.length ? named(select(book, 'slot', slotList.map((x) => [x.key, x.label]), drawPerson), 'Horario de la cita') : h('p', { class: 'small muted' }, 'Sin horarios disponibles'));
      drawPerson();
    };
    const active = auto.enrollments.filter((e) => e.status === 'active');
    const upcoming = auto.appointments.filter((a) => a.status === 'confirmed' && new Date(a.starts_at) > new Date());
    const JOB_LABEL = { sequence_step: 'Mensaje de flujo', no_reply: 'Seguimiento si no responde', automation_send: 'Mensaje programado', appointment_reminder: 'Recordatorio de cita', campaign_send: 'Campaña', flow_image: 'Foto pendiente del recorrido' };
    fill(autoBox,
      services.length || upcoming.length ? h('div', { class: 'card' },
        h('h2', { style: 'margin-top:0' }, 'Citas'),
        upcoming.length ? upcoming.map((a) => h('div', { class: 'small with-icon' }, icon(a.kind === 'call' ? 'phone' : 'calendar', 14), h('strong', {}, a.service_name), ` · ${fmtDate(a.starts_at)}`)) : h('p', { class: 'small muted', style: 'margin:0' }, 'Sin citas próximas'),
        services.length ? h('details', { style: 'margin-top:8px' }, h('summary', {}, 'Agendar cita o llamada'),
          field('Servicio', select(book, 'service_id', services.filter((q) => q.active).map((q) => [q.id, q.name]), loadSlots)),
          slotBox,
          personBox,
          field('Notas', text(book, 'notes')),
          h('button', { class: 'small primary', onclick: async () => { if (await run(() => api('POST', '/api/appointments', { ...book, assigned_user_id: book.assigned_user_id || null, conversation_id: id }), 'Agendada: se envió la confirmación al cliente')) { drawAuto(); load(true); } } }, 'Agendar y avisar al cliente')) : null) : null,
      seqs.length || active.length || auto.jobs.length ? h('div', { class: 'card' },
        h('h2', { style: 'margin-top:0' }, 'Flujos'),
        active.length ? active.map((e) => h('div', { class: 'row between small' }, h('span', {}, `▶ ${e.sequence_name} (mensaje ${Math.min(e.current_step + 1, 30)})${e.choice ? ` · eligió "${e.choice}"` : ''}`),
          h('button', { class: 'small danger', onclick: async () => { if (!(await run(() => api('DELETE', `/api/conversations/${id}/sequences/${e.sequence_id}`), 'Detenida'))) return; drawAuto(); } }, 'Detener'))) : h('p', { class: 'small muted', style: 'margin:0' }, 'Ninguna en curso'),
        seqs.length ? h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { style: 'flex:1' }, named(select(enr, 'sequence_id', seqs.filter((q) => q.active).map((q) => [q.id, q.name])), 'Flujo para iniciar')),
          h('button', { class: 'small', onclick: async () => { if (await run(() => api('POST', `/api/conversations/${id}/sequences`, enr), 'Empezó el flujo')) drawAuto(); } }, 'Iniciar')) : null,
        auto.jobs.length ? h('details', { style: 'margin-top:8px' }, h('summary', {}, `Envíos programados (${auto.jobs.length})`),
          auto.jobs.map((j) => h('div', { class: 'small muted' }, `${fmtDate(j.run_at)} · ${JOB_LABEL[j.type] || j.type}`))) : null) : null,
    );
    if (services.length) loadSlots();
    // Sin citas, servicios ni flujos no hay tarjeta a la que ir.
    root.querySelectorAll('.chat-shortcuts [data-target="conversation-appointments"]').forEach((b) => { b.hidden = !autoBox.childElementCount; });
  };

  /** Resumen de la conversación: el texto primero; enviarlo o descargarlo, al pedirlo. */
  const summaryCard = (c) => h('details', { class: 'card', id: 'conversation-summary', tabindex: '-1', open: !!c.report_summary },
        h('summary', {}, h('strong', {}, 'Resumen de la conversación'), c.report_summary ? null : h('span', { class: 'muted small' }, ' · sin generar')),
        h('p', { class: 'small pre' }, c.report_summary || 'Se genera al cerrar, completar el objetivo o transferir la conversación. Puedes pedirlo en cualquier momento.'),
        c.report_at ? h('p', { class: 'small muted' }, `Generado: ${fmtDate(c.report_at)}`, c.report_until_id < (data.messages.filter((m) => m.status === 'ok').at(-1)?.id || 0) || c.report_data_version !== c.data_version ? ' · Hay información nueva; actualiza el resumen.' : '') : null,
        c.report_analysis && c.report_summary ? h('div', { class: 'row small', style: 'gap:6px;flex-wrap:wrap' },
          c.report_analysis.intent ? h('span', { class: 'chip' }, `Busca: ${c.report_analysis.intent}`) : null,
          h('span', { class: 'chip' }, `Ánimo: ${c.report_analysis.sentiment || 'neutral'}`),
          h('span', { class: 'chip' }, `Interés: ${(c.report_analysis.interest || 'sin_dato').replace('_', ' ')}`),
          ...(c.report_analysis.agreements || []).map((x) => h('span', { class: 'chip' }, `Acordado: ${x}`)),
          ...(c.report_analysis.next_steps || []).map((x) => h('span', { class: 'chip' }, `Siguiente paso: ${x}`))) : null,
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'small', onclick: async (e) => {
            e.target.disabled = true;
            try { if (await run(() => api('POST', `/api/conversations/${id}/summary`), 'Resumen actualizado')) await load(true); }
            finally { e.target.disabled = false; }
          } }, c.report_summary ? 'Actualizar resumen' : 'Generar resumen')),
        h('details', { class: 'side-more' }, h('summary', {}, 'Enviar o descargar'),
          h('div', { class: 'row', style: 'gap:6px;margin:8px 0' },
            h('a', { class: 'btn small', href: `/api/conversations/${id}/report?format=txt&transcript=1`, download: '' }, icon('download', 16), 'Descargar reporte'),
            h('button', { class: 'small', onclick: async () => {
              try {
                const res = await fetch(`/api/conversations/${id}/report?format=txt`);
                if (!res.ok) throw new Error('No se pudo obtener el reporte');
                await navigator.clipboard.writeText(await res.text());
                toast('Reporte copiado');
              } catch (e) { toast(e.message || 'No se pudo copiar', true); }
            } }, 'Copiar'),
            h('button', { class: 'small', onclick: () => sendReportDialog(id, data) }, 'Enviar reporte'),
            h('button', { class: 'small', onclick: () => sendToAppDialog(id) }, 'Enviar a mi app'))),
        pipelineCard(data.pipeline),
        requestsCard(data.requests),
        h('details', { class: 'small' }, h('summary', {}, 'Datos guardados en esta conversación'), h('div', { class: 'pre' }, Object.entries(c.data || {}).map(([key, value]) => `${key}: ${value}`).join('\n') || 'Aún no se han recopilado datos.')),
        c.summary ? h('details', { class: 'small' }, h('summary', {}, 'Memoria del asistente'), h('div', { class: 'pre muted' }, c.summary)) : null);

  const drawSide = () => {
    // Lo que se abrió o cerró en el panel queda igual al volver a dibujarlo (el sondeo lo hace cada 5 s).
    const toggled = new Map([...side.querySelectorAll('details')].map((d) => [d.querySelector('summary')?.textContent, d.open]));
    const { conversation: c, contact: ct } = data;
    sideVersion = c.data_version;
    const m = { name: ct.name, data: { ...ct.data }, notes: [...(ct.notes || [])], tags: [...(ct.tags || [])], opted_out: !!ct.opted_out, consent: !!ct.consent_at };
    const fieldsDef = data.chatbot?.data_fields || [];
    // «Datos de tus clientes» de la cuenta: primero, en su orden y con el control de su tipo.
    const own = data.contact_fields || [];
    const labelOf = (k) => own.find((x) => x.key === k)?.label || fieldsDef.find((x) => x.key === k)?.label || dataLabel(k);
    let editData;
    let savingContact = false;
    const base = clone(m);
    const contactError = h('div', { class: 'small', role: 'status' });
    // Los campos de tipo "nombre" se editan en el campo Nombre del contacto.
    const nameKeys = [...new Set([...fieldsDef.filter((f) => f.type === 'name').map((f) => f.key), ...['nombre', 'name'].filter((k) => Object.hasOwn(ct.data || {}, k))])];
    const keys = [...new Set([...own.map((f) => f.key), ...fieldsDef.map((f) => f.key), ...Object.keys(ct.data || {})])].filter((k) => !nameKeys.includes(k) && !(ct.name && ['nombre', 'name'].includes(k)));
    const payload = (model, version) => { const aliases = [...new Set([...nameKeys, ...['nombre', 'name'].filter((key) => Object.hasOwn(model.data, key))])]; return { ...model, base_data_version: version, data: Object.fromEntries(Object.entries({ ...model.data, ...Object.fromEntries(aliases.map((key) => [key, model.name])) }).filter(([, value]) => value)) }; };
    const saveContact = async (model = m, version = sideVersion) => {
      if (savingContact) return; savingContact = true;
      const snapshot = JSON.stringify(m);
      try {
        await api('PUT', `/api/contacts/${ct.id}`, payload(model, version));
        toast('Datos guardados');
        if (snapshot === JSON.stringify(m)) { sideDirty = false; sideHint.hidden = true; if (editData) editData.open = false; while (loadingChat) await new Promise((done) => { setTimeout(done, 50); }); await load(true); side.querySelector('#customer-data')?.focus({ preventScroll: true }); }
        else { sideHint.textContent = 'Se guardó el envío anterior. Tienes cambios nuevos pendientes.'; }
      } catch (error) {
        fill(contactError, h('p', { class: 'error', role: 'alert' }, error.message), error.status === 409 ? h('button', { class: 'small', onclick: reviewContact }, 'Revisar cambios del cliente') : null);
      } finally { savingContact = false; }
    };
    const reviewContact = async () => {
      const current = await run(() => api('GET', `/api/conversations/${id}`));
      if (!current) return;
      const remote = { name: current.contact.name, data: { ...current.contact.data }, notes: [...current.contact.notes], tags: [...current.contact.tags], opted_out: !!current.contact.opted_out, consent: !!current.contact.consent_at };
      const merged = clone(remote); const decisions = [];
      const review = h('div', {}, h('p', {}, 'La conversación cambió. Conservamos los datos nuevos del cliente y te pedimos revisar los campos que también editaste.'));
      const entries = [...Object.keys(base).filter((key) => key !== 'data').map((key) => [key, base[key], m[key], remote[key]]), ...new Set([...Object.keys(base.data), ...Object.keys(m.data), ...Object.keys(remote.data)])].map((entry) => typeof entry === 'string' ? [`data.${entry}`, base.data[entry], m.data[entry], remote.data[entry]] : entry);
      for (const [key, previous, mine, server] of entries) {
        if (JSON.stringify(mine) === JSON.stringify(previous)) continue;
        const decision = { value: JSON.stringify(server) !== JSON.stringify(previous) && JSON.stringify(server) !== JSON.stringify(mine) ? 'server' : 'mine' };
        review.append(field(dataLabel(key.replace('data.', '')), select(decision, 'value', [['server', `Dato actual: ${JSON.stringify(server) ?? '(vacío)'}`], ['mine', `Mi cambio: ${JSON.stringify(mine) ?? '(vacío)'}`]])));
        decisions.push({ key, mine, decision });
      }
      if (!(await dialog('Revisar datos antes de guardar', review, 'Guardar cambios revisados'))) return;
      for (const { key, mine, decision } of decisions) if (decision.value === 'mine') { if (key.startsWith('data.')) { if (mine === undefined) delete merged.data[key.slice(5)]; else merged.data[key.slice(5)] = mine; } else merged[key] = mine; }
      await saveContact(merged, current.conversation.data_version);
    };
    fill(side, sideHint,
      h('div', { class: 'card', id: 'customer-data', tabindex: '-1' },
        h('div', { class: 'row between side-title' }, h('h2', { style: 'margin:0' }, 'Datos del cliente'), h('a', { class: 'small', href: `#/contact/${ct.id}` }, 'Ver ficha del contacto')),
        knownData(ct, keys, labelOf),
        editData = h('details', { class: 'side-more' }, h('summary', {}, 'Editar datos'),
        field('Nombre', text(m, 'name')),
        ...keys.map((k) => { const f = own.find((x) => x.key === k); return field(labelOf(k), f ? fieldControl(f, m.data) : text(m.data, k)); }),
        field('Notas (memoria)', lines(m, 'notes')),
        field('Etiquetas', h('input', { type: 'text', value: m.tags.join(', '), placeholder: 'vip, interesado', oninput: (e) => (m.tags = e.target.value.split(',').map((x) => x.trim()).filter(Boolean)) }), 'Separadas por comas. Sirven para campañas y reglas.'),
        check(m, 'opted_out', 'Dado de baja (no recibe mensajes promocionales)'),
        check(m, 'consent', 'Aceptó recibir promociones'),
        ct.consent_at ? h('p', { class: 'small muted', style: 'margin:-4px 0 8px' }, `Consentimiento registrado el ${fmtDate(ct.consent_at)}${ct.consent_source ? ` (${{ keyword: 'lo escribió el cliente', panel: 'marcado por el equipo', legacy: 'cliente anterior a esta función', api: 'integración' }[ct.consent_source] || ct.consent_source})` : ''}.`) : null,
        h('button', { class: 'small', onclick: () => saveContact() }, 'Guardar datos'), contactError)),
      (refreshTasks(), tasksBox),
      flowCard(data.chatbot?.flow, c),
      autoBox,
      quotesCard(data.quotes, () => load(true), c.id),
      summaryCard(c),
      isAdmin() ? h('details', { class: 'card' },
        h('summary', {}, 'Privacidad de este cliente'),
        h('p', { class: 'small muted' }, 'Para atender una solicitud de acceso o supresión de datos personales.'),
        h('div', { class: 'row' },
          h('a', { class: 'btn small', href: `/api/contacts/${ct.id}/data`, download: '' }, 'Descargar todos sus datos'),
          h('button', { class: 'small danger', onclick: async () => {
            // En inglés el aviso pide DELETE: se acepta cualquiera de las dos palabras.
            const typed = String((await ask('Se borrará este cliente y TODA su conversación, de forma definitiva. Escribe BORRAR para confirmar')) || '').trim();
            if (typed !== 'BORRAR' && typed !== 'DELETE') return;
            if (await run(() => api('DELETE', `/api/contacts/${ct.id}`), 'Datos eliminados')) location.hash = '#/conversations';
          } }, 'Borrar todos sus datos'))) : null,
      h('details', { class: 'card' }, h('summary', {}, 'Más opciones'),
        h('div', { class: 'stack', style: 'margin-top:12px' },
          isAdmin() ? h('a', { href: `#/logs?conversation_id=${id}` }, 'Ver registros de esta conversación →') : null,
          h('button', { class: 'small danger', onclick: async () => { if (await confirmAction('¿Reiniciar esta conversación? El asistente empieza de cero con este cliente: olvida lo platicado, sus datos y notas, vuelve a la primera etapa, y la bienvenida y sus fotos salen otra vez. El historial se conserva aquí.')) { if (!(await run(() => api('POST', `/api/conversations/${id}/reset-memory`), 'Conversación reiniciada'))) return; load(true); } } }, 'Reiniciar conversación'))),
      h('button', { class: 'small side-back', onclick: () => { chat.scrollIntoView({ block: 'start' }); chat.focus(); } }, 'Volver a los mensajes'),
    );
    side.querySelectorAll('details').forEach((d) => { const open = toggled.get(d.querySelector('summary')?.textContent); if (open !== undefined) d.open = open; });
  };

  const sendButton = h('button', { class: 'primary', onclick: send }, 'Enviar');
  root.append(
    opts.embedded ? null : h('a', { href: '#/conversations' }, '← Conversaciones'),
    header,
    workRecovery(id),
    h('div', { class: 'row chat-shortcuts' }, h('span', { class: 'small muted' }, 'Ir a:'), [['customer-data', 'Datos del cliente'], ['conversation-summary', 'Resumen'], ['conversation-appointments', 'Citas y seguimientos']].map(([target, label]) => h('button', { class: 'small ghost', 'data-target': target, onclick: () => { const el = document.getElementById(target); if (!el) return; if (el.tagName === 'DETAILS') el.open = true; el.scrollIntoView({ block: 'start' }); el.focus({ preventScroll: true }); } }, label))),
    h('div', { class: 'split' },
      h('div', { class: 'card conv-thread' }, older, chat, windowNote, h('div', { class: 'composer' }, input, h('button', { onclick: togglePhotos, title: 'Enviar una foto del catálogo' }, icon('image', 16), 'Foto'), templateButton, sendButton),
        gallery,
        h('p', { class: 'muted small' }, 'Al enviar un mensaje o una foto a mano, el bot se pausa en esta conversación hasta que la devuelvas.')),
      side),
  );
  await load(true);
  drawAuto().catch(() => undefined);
  poll(() => load(), 5000, root);
}


/** Ventana para enviar la conversación a la app del negocio (sus webhooks): el resumen, completa o ambos. */
async function sendToAppDialog(id) {
  const apps = await run(() => api('GET', `/api/conversations/${id}/app-destinations`));
  if (!apps) return;
  const receiving = apps.filter((a) => a.receives_conversations);
  const b = { content: 'summary', endpoint_id: '' };
  if (!receiving.length) {
    await dialog('Enviar a mi app', h('div', {},
      h('p', {}, 'Todavía no hay una app conectada que reciba conversaciones.'),
      isAdmin() ? h('p', { class: 'small muted' }, 'Conéctala en ', h('a', { href: '#/integraciones' }, 'Ajustes → Integraciones'), ': agrega un webhook con el evento «Conversación enviada a tu app».') : h('p', { class: 'small muted' }, 'Pídele a un administrador que la conecte en Integraciones.')), 'Cerrar');
    return;
  }
  const dlg = h('dialog', { class: 'card', style: 'max-width:520px;width:92vw' });
  const close = () => { dlg.close(); dlg.remove(); };
  const send = h('button', { class: 'primary', onclick: async () => {
    send.disabled = true;
    try {
      const r = await run(() => api('POST', `/api/conversations/${id}/send-to-app`, b));
      if (r) { toast(r.sent === 1 ? 'Enviada a tu app' : `Enviada a ${r.sent} apps`); close(); }
    } finally { send.disabled = false; }
  } }, 'Enviar');
  dlg.append(
    h('h2', { style: 'margin-top:0' }, 'Enviar la conversación a tu app'),
    field('Qué enviar', select(b, 'content', [['summary', 'El resumen (con análisis y datos del cliente)'], ['full', 'La conversación completa (todos los mensajes)'], ['both', 'Ambos']])),
    receiving.length > 1 ? field('A qué app', select(b, 'endpoint_id', [['', 'Todas las conectadas'], ...receiving.map((a) => [a.id, a.label])])) : h('p', { class: 'small muted' }, `Se envía a: ${receiving[0].label}`),
    h('p', { class: 'small muted' }, 'Si eliges el resumen, se actualiza antes de enviar. Para enviarla sola, crea una regla con la acción «Enviar la conversación a tu app».'),
    h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:10px' }, h('button', { onclick: close }, 'Cancelar'), send));
  document.body.append(dlg);
  dlg.showModal();
}

/** Ventana para enviar el reporte a personas del equipo (y, si es administrador, a correos o WhatsApp externos). */
async function sendReportDialog(id) {
  const people = await run(() => api('GET', `/api/conversations/${id}/report/recipients`));
  if (!people) return;
  const b = { user_ids: [], emails: [], phones: [], note: '', include_transcript: false, refresh: true };
  const result = h('div', { class: 'small' });
  const dlg = h('dialog', { class: 'card', style: 'max-width:520px;width:92vw' });
  const close = () => { dlg.close(); dlg.remove(); };
  const send = h('button', { class: 'primary', onclick: async () => {
    send.disabled = true;
    try {
      const r = await run(() => api('POST', `/api/conversations/${id}/report/send`, b));
      if (r) fill(result,
        r.warning ? h('p', { class: 'banner warn' }, r.warning) : null,
        r.deliveries.map((d) => h('div', {}, okMark(d.ok), ` ${d.via}: ${d.to}${d.detail ? ` — ${d.detail}` : ''}`)));
    } finally { send.disabled = false; }
  } }, 'Enviar');
  dlg.append(
    h('h2', { style: 'margin-top:0' }, 'Enviar reporte de la conversación'),
    h('p', { class: 'small muted' }, 'Se actualiza el resumen y se envía por el panel, y por correo o WhatsApp a quien lo tenga activado.'),
    h('div', { class: 'row', style: 'flex-wrap:wrap' }, people.map((u) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', onchange: (e) => { b.user_ids = e.target.checked ? [...b.user_ids, u.id] : b.user_ids.filter((x) => x !== u.id); } }), u.name, u.whatsapp ? ' · WhatsApp' : ''))),
    isAdmin() ? field('Correos externos (uno por línea)', lines(b, 'emails', { placeholder: 'direccion@empresa.com' })) : null,
    isAdmin() ? field('WhatsApp externos (uno por línea)', lines(b, 'phones', { placeholder: '5215512345678' })) : null,
    field('Nota (opcional)', text(b, 'note')),
    check(b, 'include_transcript', 'Adjuntar los últimos mensajes'),
    result,
    h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:10px' }, h('button', { onclick: close }, 'Cerrar'), send));
  document.body.append(dlg);
  dlg.showModal();
}
