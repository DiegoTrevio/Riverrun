import { newProfileForm, giveAccess, renewAccess, statusBadge } from './admin.js';
import { enterAccount, plainClick } from './account-switch.js';
import { ago, api, fill, h, LOCALE, state, toast } from './core.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { accountLabel } from './session.js';
import { usd } from './usage.js';

/*
 * Clientes (solo la cuenta maestra): cada perfil de negocio con su nombre y sus cifras del periodo, y el alta de uno
 * nuevo solo con su nombre. Lo de plan, límites y módulos sigue en Ajustes → Perfiles de negocio.
 */

const RANGES = [['today', 'Hoy'], ['7', 'Últimos 7 días'], ['30', 'Últimos 30 días'], ['90', 'Últimos 90 días']];
const DEFAULT_RANGE = '30';
const STORED_RANGE = 'cp-clients-range';

const nf = new Intl.NumberFormat(LOCALE);
const money = (amount, currency) => new Intl.NumberFormat(LOCALE, currency ? { style: 'currency', currency, maximumFractionDigits: 0 } : { maximumFractionDigits: 0 }).format(amount);

function savedRange() {
  let saved = null;
  try { saved = localStorage.getItem(STORED_RANGE); } catch { /* sin almacenamiento: el periodo de siempre */ }
  return RANGES.some(([key]) => key === saved) ? saved : DEFAULT_RANGE;
}

/** Entra al perfil y abre una de sus pantallas. */
async function openIn(id, hash) {
  if (!(await enterAccount(id, { redraw: false }))) return;
  if (location.hash === hash) render(); else location.hash = hash;
}

/** Enlace a una pantalla del cliente: primero entra a su perfil (abrirlo en otra pestaña usa el perfil elegido ahí). */
const clientLink = (a, hash, props, ...content) => h('a', { ...props, href: hash, onclick: (e) => { if (!plainClick(e)) return undefined; e.preventDefault(); return openIn(a.id, hash); } }, ...content);

/** «▲ 20% vs periodo anterior», con las mismas palabras que Reportes. */
export function trend(now, before) {
  if (!before) return now ? 'Nuevo en este periodo' : 'Sin cambio';
  const pct = Math.round(((now - before) / before) * 100);
  return `${pct > 0 ? '▲' : pct < 0 ? '▼' : '•'} ${Math.abs(pct)}% vs periodo anterior`;
}

function figure(label, value, cap, alert = false) {
  return h('div', {}, h('dt', { class: 'label' }, label), h('dd', { class: `value${alert ? ' alert' : ''}` }, value), cap ? h('dd', { class: 'cap' }, cap) : null);
}

function clientCard(a, s, range) {
  const amounts = s.sales_amounts.map((x) => money(x.amount, x.currency)).join(' · ');
  const noAccess = !a.owner_user_id && !a.has_admin;
  const owner = a.owner_email || (a.owner_invite ? `Invitación pendiente: ${a.owner_invite.email}` : 'Sin dueño');
  const twin = accountLabel(a) !== a.name;
  return h('section', { class: 'card agent-panel client-card', 'aria-labelledby': `client-${a.id}`, 'data-client': a.id },
    h('div', { class: 'agent-panel-head' },
      h('div', {},
        h('h2', { id: `client-${a.id}` }, clientLink(a, `#/estadisticas?range=${range}`, {}, a.name)),
        // Dos clientes con el mismo nombre: su dueño o cuándo se creó los distingue.
        h('p', { class: 'sub' }, twin ? accountLabel(a).slice(a.name.length + 3) : owner)),
      statusBadge(a)),
    h('dl', { class: 'kpi-strip' },
      figure('Conversaciones nuevas', nf.format(s.conversations), trend(s.conversations, s.conversations_prev)),
      figure('Respuestas del asistente', nf.format(s.replies), 'en el periodo'),
      figure('Esperan a una persona', s.waiting ? clientLink(a, '#/conversations?status=human', { 'aria-label': `${s.waiting} esperan a una persona en ${a.name}` }, nf.format(s.waiting)) : '0', 'ahora mismo', s.waiting > 0),
      figure('Citas', nf.format(s.appointments), 'en el periodo'),
      figure('Cotizaciones', nf.format(s.quotes), s.quotes_accepted === 1 ? '1 aceptada' : `${nf.format(s.quotes_accepted)} aceptadas`),
      figure('Ventas', nf.format(s.sales), amounts || 'sin monto')),
    a.chatbots ? null : h('p', { class: 'banner warn agent-panel-note client-note' }, 'Todavía no tiene agente. ', clientLink(a, '#/agentes/nuevo', {}, 'Crear su agente')),
    h('p', { class: 'small muted agent-panel-note client-note' },
      a.last_activity_at ? ['Última actividad: ', ago(a.last_activity_at)] : 'Sin actividad todavía', ' · ', 'Costo de IA', ` ${usd(s.ai_cost_usd)}`),
    h('div', { class: 'agent-panel-foot' },
      clientLink(a, `#/estadisticas?range=${range}`, { class: 'btn small', 'aria-label': `Ver estadísticas de ${a.name}` }, 'Ver estadísticas'),
      clientLink(a, '#/agentes', { class: 'btn small ghost', 'aria-label': `Abrir el perfil de ${a.name}` }, 'Abrir perfil'),
      !noAccess ? null
        : a.owner_invite ? h('button', { class: 'small ghost', 'aria-label': `Nuevo enlace de acceso para ${a.name}`, onclick: () => renewAccess(a) }, 'Nuevo enlace de acceso')
          : h('button', { class: 'small ghost', 'aria-label': `Dar acceso al dueño de ${a.name}`, onclick: () => giveAccess(a) }, 'Dar acceso al dueño')));
}

export async function viewClients(root) {
  const picked = { range: savedRange() };
  const accounts = await api('GET', '/api/accounts');
  const list = h('div', { class: 'client-grid' });
  let latest = 0;

  async function load() {
    const mine = ++latest;
    list.setAttribute('aria-busy', 'true');
    try {
      const { accounts: rows } = await api('GET', `/api/accounts/stats?range=${picked.range}`);
      if (mine !== latest) return; // se eligió otro periodo mientras llegaba: gana el último
      const byId = new Map(rows.map((r) => [r.id, r]));
      // Los de más movimiento primero. Uno creado entre las dos lecturas sale al volver a entrar.
      const shown = accounts.filter((a) => byId.has(a.id))
        .sort((a, b) => byId.get(b.id).conversations - byId.get(a.id).conversations || a.name.localeCompare(b.name, LOCALE));
      fill(list, shown.map((a) => clientCard(a, byId.get(a.id), picked.range)));
    } finally {
      if (mine === latest) list.removeAttribute('aria-busy');
    }
  }
  const period = h('select', { 'aria-label': 'Periodo', onchange: async (e) => {
    const before = picked.range;
    picked.range = e.target.value;
    try {
      await load();
      try { localStorage.setItem(STORED_RANGE, picked.range); } catch { /* vale solo en esta visita */ }
    } catch (error) {
      // Las cifras en pantalla siguen siendo las del periodo anterior: el selector también.
      picked.range = before;
      period.value = before;
      toast(error.message, true);
    }
  } }, RANGES.map(([v, l]) => h('option', { value: v, selected: v === picked.range }, l)));

  if (accounts.length) await load();
  root.append(
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Clientes'), h('p', { class: 'finding' }, 'Cada cliente con su perfil y sus estadísticas.')),
      h('a', { class: 'btn primary', href: '#/clientes/nuevo' }, icon('plus', 16), ' Nuevo cliente')),
    accounts.length
      ? [h('div', { class: 'row stats-filters' }, period), list,
        h('p', { class: 'small muted' }, 'Para pausar, cambiar límites o borrar un perfil: ', h('a', { href: '#/accounts' }, 'Perfiles de negocio'), '.')]
      : h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Crea tu primer cliente'), h('p', {}, 'Solo necesitas su nombre. Después le creas su agente y le das acceso.')));
}

export async function viewNewClient(root) {
  root.append(
    h('p', {}, h('a', { href: '#/clientes' }, '← Clientes')),
    h('h1', {}, 'Nuevo cliente'),
    h('div', { class: 'card' },
      h('p', { class: 'muted', style: 'margin-top:0' }, 'Solo su nombre es obligatorio. Tendrá su propio perfil, separado de los demás, con sus estadísticas.'),
      newProfileForm({ inviteOwner: false, onCreated: (acc, invited) => {
        if (!invited) toast(`Listo: creaste el perfil de ${acc.name}`);
        location.hash = '#/clientes';
      } })));
}
