import { api, field, fmtDate, h, run, text, toast, confirmAction, ask } from './core.js';
import { render } from './main.js';
import { withAcct } from './session.js';

/* ------------------------------ Asistentes de IA (MCP) ------------------------------ */

/** Nombre de cada área que se puede dar a una llave. */
export const AREA_LABELS = {
  cuenta: 'Datos del negocio',
  agente: 'Asistente y sus pruebas',
  automatizacion: 'Automatizaciones',
  contactos: 'Contactos',
  conversaciones: 'Conversaciones',
  agenda: 'Agenda',
  oportunidades: 'Oportunidades',
  cobros: 'Cobros',
  cotizaciones: 'Cotizaciones',
  datos: 'Estadísticas',
  inventario: 'Inventario',
  contenido: 'Contenido y Publicidad',
  publicaciones: 'Publicaciones en redes',
};
const DAYS = [7, 30, 90];
export const AUTONOMY_LABELS = {
  read: 'Solo consultar',
  approve: 'Pedir cambios: tú apruebas cada uno',
  reversible: 'Cambios que se pueden deshacer, solos; lo demás lo apruebas',
};

const acctBody = (b = {}) => ({ ...b, ...Object.fromEntries(new URLSearchParams(withAcct('?').slice(1))) });

/** Sección de Integraciones para conectar Grok Bot u otro asistente que use MCP (solo lectura por ahora). */
export async function aiConnectionsSection() {
  let info;
  try {
    info = await api('GET', withAcct('/api/mcp-keys'));
  } catch (e) {
    // Que una falla aquí no tumbe el resto de Integraciones.
    return h('div', {}, h('h2', {}, 'Asistentes de IA (MCP)'), h('p', { class: 'muted', role: 'alert' }, e?.message || 'No se pudo cargar esta sección. Recarga la página.'));
  }
  if (!info.enabled) return h('div', {}, h('h2', {}, 'Asistentes de IA (MCP)'), h('p', { class: 'muted' }, 'La conexión con asistentes de IA está apagada en esta instalación.'));
  const draft = { name: '', days: 30, autonomy: 'read' };
  const picked = new Set(['cuenta', 'contactos', 'conversaciones']);
  const areaPicker = h('fieldset', { class: 'checks' }, h('legend', { class: 'sr-only' }, 'Qué puede consultar'),
    info.areas.map((a) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: picked.has(a), onchange: (e) => (e.target.checked ? picked.add(a) : picked.delete(a)) }),
      ` ${AREA_LABELS[a] ?? a}`)));
  const rows = info.keys.map((k) => h('tr', {},
    h('td', {}, k.name),
    h('td', {}, k.user_name || '—'),
    h('td', {}, k.areas.map((a) => AREA_LABELS[a] ?? a).join(', ')),
    h('td', {}, AUTONOMY_LABELS[k.autonomy] ?? k.autonomy),
    h('td', {}, k.revoked_at ? 'Revocada' : k.active ? fmtDate(k.expires_at) : 'Vencida'),
    h('td', {}, fmtDate(k.last_used_at) || 'Sin uso'),
    h('td', {}, k.active ? h('button', { class: 'small danger', onclick: async () => {
      if (!(await confirmAction('¿Revocar esta llave? El asistente que la use dejará de entrar en ese momento.'))) return;
      if (await run(() => api('DELETE', `/api/mcp-keys/${k.id}`), 'Revocada')) render();
    } }, 'Revocar') : null)));
  return h('div', {},
    h('h2', {}, 'Asistentes de IA (MCP)'),
    h('p', { class: 'muted small' }, 'Conecta Grok Bot u otro asistente de IA que acepte servidores MCP para que trabaje con tu información de Riverrun. Tú decides si solo consulta o si también pide cambios. Lo que llega a tus clientes, cobra, publica o borra siempre espera tu aprobación en el Copiloto.'),
    h('div', { class: 'card' },
      h('p', {}, 'Dirección del servidor: ', h('code', {}, info.url)),
      h('p', { class: 'muted small' }, 'En tu asistente agrega un servidor MCP remoto (Streamable HTTP) con esta dirección. Si te deja iniciar sesión (OAuth), elige esa opción: te traerá aquí para aprobar qué puede hacer. Si pide una llave, crea una abajo y ponla en el encabezado Authorization: Bearer.')),
    rows.length
      ? h('div', { class: 'card' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Nombre'), h('th', {}, 'Creada por'), h('th', {}, 'Puede consultar'), h('th', {}, 'Qué puede hacer'), h('th', {}, 'Vence'), h('th', {}, 'Último uso'), h('th', {}, h('span', { class: 'sr-only' }, 'Acciones')))),
        h('tbody', {}, rows)))
      : h('p', { class: 'muted' }, 'Aún no tienes llaves para asistentes de IA.'),
    h('div', { class: 'card' },
      h('h3', {}, 'Nueva llave para un asistente'),
      field('Nombre', text(draft, 'name', { placeholder: 'Grok Bot' })),
      field('Qué puede consultar', areaPicker, 'Da solo lo que necesita: un bot de inventario no necesita tus conversaciones.'),
      field('Qué puede hacer', h('select', { onchange: (e) => (draft.autonomy = e.target.value) }, (info.autonomy ?? ['read']).map((a) => h('option', { value: a, selected: a === draft.autonomy }, AUTONOMY_LABELS[a] ?? a))),
        'Lo que pide queda en el Copiloto, en una conversación con el nombre de la llave: ahí apruebas o deshaces.'),
      field('Vence en', h('select', { onchange: (e) => (draft.days = Number(e.target.value)) }, DAYS.map((d) => h('option', { value: d, selected: d === draft.days }, `${d} días`)))),
      h('button', { class: 'primary', onclick: async () => {
        if (!picked.size) return toast('Elige al menos un área', true);
        const r = await run(() => api('POST', '/api/mcp-keys', acctBody({ name: draft.name, areas: [...picked], days: draft.days, autonomy: draft.autonomy })));
        if (r) { await ask('Copia tu llave ahora. Por seguridad no se vuelve a mostrar:', r.key, { title: 'Tu llave nueva', accept: 'Ya la copié' }); render(); }
      } }, 'Generar llave para el asistente')));
}
