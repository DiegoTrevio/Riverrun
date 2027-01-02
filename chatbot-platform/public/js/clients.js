import { newProfileForm, giveAccess, renewAccess, statusBadge } from './admin.js';
import { enterAccount } from './account-switch.js';
import { ago, api, fill, h, LOCALE, state, toast } from './core.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { accountLabel } from './session.js';

/*
 * Clientes (solo la cuenta maestra): cada perfil de negocio con su nombre y sus cifras del periodo, y el alta de uno
 * nuevo solo con su nombre. Lo de plan, límites y módulos sigue en Ajustes → Perfiles de negocio.
 */

const RANGES = [['today', 'Hoy'], ['7', 'Últimos 7 días'], ['30', 'Últimos 30 días'], ['90', 'Últimos 90 días']];
const DEFAULT_RANGE = '30';
const STORED_RANGE = 'cp-clients-range';

const usd = new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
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

/** Botón (no enlace) a una pantalla del cliente: en otra pestaña se abriría con el perfil elegido antes, no con el suyo. */
const clientButton = (a, hash, props, ...content) => h('button', { type: 'button', ...props, onclick: () => openIn(a.id, hash) }, ...content);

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
        h('h2', { id: `client-${a.id}` }, a.name),
        // Dos clientes con el mismo nombre: su dueño o cuándo se creó los distingue.
        h('p', { class: 'sub' }, twin ? accountLabel(a).slice(a.name.length + 3) : owner)),
      statusBadge(a)),
    h('dl', { class: 'kpi-strip' },
      figure('Conversaciones nuevas', nf.format(s.conversations), trend(s.conversations, s.conversations_prev)),
      figure('Respuestas del asistente', nf.format(s.replies), 'en el periodo'),
      figure('Esperan a una persona', s.waiting ? nf.format(s.waiting) : '0', 'ahora mismo', s.waiting > 0),
      figure('Citas', nf.format(s.appointments), 'en el periodo'),
      figure('Cotizaciones', nf.format(s.quotes), s.quotes_accepted === 1 ? '1 aceptada' : `${nf.format(s.quotes_accepted)} aceptadas`),
      figure('Ventas', nf.format(s.sales), amounts || 'sin monto')),
    a.chatbots ? null : h('p', { class: 'banner warn agent-panel-note client-note' }, 'Todavía no tiene agente. ', clientButton(a, '#/agentes/nuevo', { class: 'link-button', 'aria-label': `Crear su agente: ${a.name}` }, 'Crear su agente')),
    h('p', { class: 'small muted agent-panel-note client-note' },
      s.last_activity_at ? ['Última actividad: ', ago(s.last_activity_at)] : 'Sin actividad todavía', ' · ', 'Costo de IA', ` ${usd.format(s.ai_cost_usd)}`),
    h('div', { class: 'agent-panel-foot' },
      clientButton(a, `#/estadisticas?range=${range}`, { class: 'small', 'aria-label': `Ver estadísticas de ${a.name}` }, 'Ver estadísticas'),
      clientButton(a, '#/agentes', { class: 'small ghost', 'aria-label': `Abrir perfil de ${a.name}` }, 'Abrir perfil'),
      s.waiting ? clientButton(a, '#/conversations?status=human', { class: 'small ghost', 'aria-label': `Atender a quien espera en ${a.name}` }, 'Atender a quien espera') : null,
      !noAccess ? null
        : a.owner_invite ? h('button', { class: 'small ghost', 'aria-label': `Nuevo enlace de acceso para ${a.name}`, onclick: () => renewAccess(a) }, 'Nuevo enlace de acceso')
          : h('button', { class: 'small ghost', 'aria-label': `Dar acceso al dueño de ${a.name}`, onclick: () => giveAccess(a) }, 'Dar acceso al dueño')));
}

export async function viewClients(root) {
  const list = h('div', { class: 'client-grid' });
  let drawn = savedRange(); // el periodo de las cifras que están en pantalla
  let latest = 0;
  const read = (range) => api('GET', `/api/accounts/stats?range=${range}`);
  const [accounts, first] = await Promise.all([api('GET', '/api/accounts'), read(drawn)]);

  function draw(rows, range) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    // Los de más movimiento primero. Uno creado entre las dos lecturas sale al volver a entrar.
    const shown = accounts.filter((a) => byId.has(a.id))
      .sort((a, b) => byId.get(b.id).conversations - byId.get(a.id).conversations || a.name.localeCompare(b.name, LOCALE));
    fill(list, shown.map((a) => clientCard(a, byId.get(a.id), range)));
    drawn = range;
  }
  async function change(range) {
    const mine = ++latest;
    list.setAttribute('aria-busy', 'true');
    try {
      const { accounts: rows } = await read(range);
      if (mine !== latest) return; // se eligió otro periodo mientras llegaba: gana el último
      draw(rows, range);
      try { localStorage.setItem(STORED_RANGE, range); } catch { /* vale solo en esta visita */ }
    } catch (error) {
      if (mine !== latest) return;
      period.value = drawn; // siguen en pantalla las cifras de antes: el selector también
      toast(error.message, true);
    } finally {
      if (mine === latest) list.removeAttribute('aria-busy');
    }
  }
  const period = h('select', { 'aria-label': 'Periodo', onchange: (e) => change(e.target.value) },
    RANGES.map(([v, l]) => h('option', { value: v, selected: v === drawn }, l)));

  draw(first.accounts, drawn);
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
