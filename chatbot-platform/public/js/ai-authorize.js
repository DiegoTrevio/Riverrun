import { api, errorCard, field, fill, h, run, toast } from './core.js';
import { withAcct } from './session.js';
import { AREA_LABELS, AUTONOMY_LABELS } from './ai-connections.js';

/* ------------------------------ Autorizar un asistente de IA (OAuth) ------------------------------ */

const DAYS = [7, 30, 90];

/** Solo se sale del panel hacia la dirección que el propio servidor validó (la que registró el asistente). */
function leave(url) {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) location.assign(url);
}

/**
 * Pantalla a la que llega la persona cuando un asistente de IA (Grok Bot u otro) pide conectarse con OAuth.
 * Elige qué puede consultar, qué puede hacer y cuándo vence; al aprobar, el asistente recibe su acceso.
 */
export async function viewAuthorizeAi(content, params) {
  const id = params.get('req') || '';
  let info;
  try {
    info = await api('GET', withAcct(`/api/mcp-oauth/requests/${encodeURIComponent(id)}`));
  } catch (e) {
    return fill(content, h('h1', {}, 'Conectar un asistente de IA'), errorCard(e));
  }
  const draft = { autonomy: 'read', days: DAYS.includes(info.default_days) ? info.default_days : 30 };
  const picked = new Set(['cuenta', 'contactos', 'conversaciones'].filter((a) => info.areas.includes(a)));
  const areaPicker = h('fieldset', { class: 'checks' }, h('legend', { class: 'sr-only' }, 'Qué puede consultar'),
    info.areas.map((a) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: picked.has(a), onchange: (e) => (e.target.checked ? picked.add(a) : picked.delete(a)) }),
      ` ${AREA_LABELS[a] ?? a}`)));
  const buttons = [];
  /** Un solo envío a la vez: un doble clic no manda «el pedido ya se resolvió». */
  const once = (fn) => async () => {
    buttons.forEach((b) => (b.disabled = true));
    const r = await fn();
    if (r) leave(r.redirect);
    else buttons.forEach((b) => (b.disabled = false));
  };
  const approve = once(() => {
    if (!picked.size) { toast('Elige al menos un área', true); return null; }
    return run(() => api('POST', withAcct(`/api/mcp-oauth/requests/${encodeURIComponent(id)}/approve`), { areas: [...picked], autonomy: draft.autonomy, days: draft.days, account_id: info.account_id }));
  });
  const deny = once(() => run(() => api('POST', withAcct(`/api/mcp-oauth/requests/${encodeURIComponent(id)}/deny`))));
  fill(content,
    h('h1', {}, 'Conectar un asistente de IA'),
    h('div', { class: 'card' },
      h('p', {}, 'Un asistente que se presenta como ', h('strong', {}, info.client_name), ' quiere conectarse a ', h('strong', {}, info.account_name || 'tu cuenta'), '.'),
      h('p', { role: 'note' }, 'Sitio al que regresa: ', h('strong', {}, h('code', {}, info.redirect_host))),
      h('p', { class: 'muted small' }, 'El nombre lo escribió el propio asistente: lo que cuenta es el sitio de regreso. Si no lo reconoces, no permitas. Aprueba solo si tú lo pediste desde tu asistente. Lo que llega a tus clientes, cobra, publica o borra siempre espera tu aprobación en el Copiloto. Puedes revocar la conexión cuando quieras en Integraciones.'),
      field('Qué puede consultar', areaPicker, 'Da solo lo que necesita: un bot de inventario no necesita tus conversaciones.'),
      field('Qué puede hacer', h('select', { onchange: (e) => (draft.autonomy = e.target.value) }, info.autonomy.map((a) => h('option', { value: a, selected: a === draft.autonomy }, AUTONOMY_LABELS[a] ?? a)))),
      field('Vence en', h('select', { onchange: (e) => (draft.days = Number(e.target.value)) }, DAYS.filter((d) => d <= info.max_days).map((d) => h('option', { value: d, selected: d === draft.days }, `${d} días`)))),
      h('div', { class: 'row' },
        (buttons[0] = h('button', { class: 'primary', onclick: approve }, 'Permitir')),
        (buttons[1] = h('button', { onclick: deny }, 'No permitir')))));
}
