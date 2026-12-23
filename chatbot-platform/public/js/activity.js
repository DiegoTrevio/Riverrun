import { api, fill, fmtDate, h, LOCALE, poll, state } from './core.js';
import { KINDS } from './creative-kinds.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { withAcct } from './session.js';

/**
 * Actividad: qué se está haciendo y qué pasó en el negocio, en una sola línea de tiempo (anuncios, publicaciones,
 * contenido, campañas y la IA), con quién lo hizo. Arriba, lo que está en curso ahora. El servidor manda datos; los
 * textos se arman aquí (así se traducen).
 */

const TYPES = [['', 'Todo'], ['anuncios', 'Anuncios'], ['publicaciones', 'Publicaciones'], ['contenido', 'Contenido y publicidad'], ['campanas', 'Campañas'], ['ventas', 'Ventas'], ['inventario', 'Inventario'], ['equipo', 'Equipo de agentes'], ['ia', 'La IA']];
const TYPE_ICON = { anuncios: 'chart', publicaciones: 'megaphone', contenido: 'image', campanas: 'send', ventas: 'award', inventario: 'tag', equipo: 'team', ia: 'wand' };
const AD_STATUS = { active: 'Activa', paused: 'Pausada', pending_review: 'En revisión', rejected: 'Rechazada', completed: 'Terminada', cancelled: 'Cancelada', error: 'Con error' };
/** Se vuelve a pedir sola mientras haya algo en curso. */
const REFRESH_MS = 15000;

const tz = () => (state.timeZone ? { timeZone: state.timeZone } : {});
const money = (amount, currency) => {
  try {
    return new Intl.NumberFormat(LOCALE, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(amount));
  } catch {
    return `${amount} ${currency || ''}`.trim();
  }
};
const adStatus = (s) => AD_STATUS[s] || s || '—';
const jobLabel = (kind) => KINDS[kind]?.label || 'Trabajo de contenido';
const dayLabel = (d) => new Date(d).toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', ...tz() });
const timeLabel = (d) => new Date(d).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit', ...tz() });

/** Qué pasó, en palabras del negocio, y si fue un problema (`bad`) o algo bueno (`ok`). */
export function describe(it, netLabel) {
  const net = it.networks.map(netLabel).join(', ');
  const d = it.data || {};
  switch (`${it.type}:${it.kind}`) {
    case 'anuncios:connected': return { text: `Se conectaron los anuncios de ${net}`, tone: 'ok' };
    case 'anuncios:disconnected': return { text: `Se desconectaron los anuncios de ${net}` };
    case 'anuncios:created': return { text: `Campaña nueva en ${net}: ${it.name}` };
    case 'anuncios:status': return { text: `${it.name}: pasó de ${adStatus(d.before)} a ${adStatus(d.after)}`, tone: ['rejected', 'error'].includes(d.after) ? 'bad' : d.after === 'active' ? 'ok' : '' };
    case 'anuncios:budget': return { text: `${it.name}: presupuesto de ${d.before ? money(d.before, d.currency) : '—'} a ${money(d.after, d.currency)}` };
    case 'anuncios:removed': return { text: `${it.name} ya no está en ${net}` };
    case 'anuncios:spend': return { text: `Gasto en anuncios del día: ${(d.spend || []).map((s) => money(s.amount, s.currency)).join(' · ')}` };
    case 'anuncios:syncing': return { text: `Trayendo las cifras de ${net}` };
    case 'publicaciones:borrador': return { text: 'Borrador de publicación guardado' };
    case 'publicaciones:enviando': return { text: `Enviando publicación a ${net}` };
    case 'publicaciones:programada': return { text: `Publicación programada para ${fmtDate(d.scheduled_for)} en ${net}` };
    case 'publicaciones:publicando': return { text: `Publicándose en ${net}` };
    case 'publicaciones:publicada': return { text: `Publicado en ${net}`, tone: 'ok' };
    case 'publicaciones:parcial': return { text: `Publicado en parte: falló en ${d.failed} red(es)`, tone: 'bad' };
    case 'publicaciones:fallida': return { text: 'No se pudo publicar', tone: 'bad' };
    case 'publicaciones:cancelada': return { text: 'Publicación cancelada' };
    case 'contenido:queued': return { text: `En fila: ${jobLabel(d.job)}` };
    case 'contenido:running': return { text: `Haciéndose: ${jobLabel(d.job)} (${d.progress} %)` };
    case 'contenido:done': return { text: `Listo: ${jobLabel(d.job)}`, tone: 'ok' };
    case 'contenido:error': return { text: `Falló: ${jobLabel(d.job)}`, tone: 'bad' };
    case 'contenido:canceled': return { text: `Cancelado: ${jobLabel(d.job)}` };
    case 'campanas:scheduled': return { text: d.channel === 'email' ? `Campaña de correo programada para ${fmtDate(d.scheduled_at)}` : `Campaña de mensajes programada para ${fmtDate(d.scheduled_at)}` };
    case 'campanas:sending': return { text: `Enviando campaña: ${d.sent} enviados, ${d.pending} por enviar` };
    case 'campanas:sent': return { text: `Campaña enviada: ${d.sent} enviados`, tone: d.failed ? 'bad' : 'ok' };
    case 'campanas:cancelled': return { text: 'Campaña cancelada' };
    case 'ventas:ganada': return { text: `Venta ganada${d.amount ? `: ${d.currency ? money(d.amount, d.currency) : d.amount}` : ''}${d.from_ad ? ' (llegó por un anuncio)' : ''}`, tone: 'ok' };
    case 'inventario:available': return { text: 'Volvió a estar disponible' };
    case 'inventario:reserved': return { text: 'Se apartó' };
    case 'inventario:sold': return { text: 'Se vendió', tone: 'ok' };
    case 'equipo:claimed': return { text: `${d.agent || 'Un agente'} está trabajando en: ${it.name}` };
    case 'equipo:done': return { text: `${d.agent || 'Un agente'} terminó: ${it.name}`, tone: 'ok' };
    case 'equipo:failed': return { text: `${d.agent || 'Un agente'} no pudo: ${it.name}`, tone: 'bad' };
    case 'ia:done': return { text: `La IA hizo: ${it.name}`, tone: 'ok' };
    case 'ia:failed': return { text: `La IA no pudo: ${it.name}`, tone: 'bad' };
    case 'ia:undone': return { text: `Se deshizo: ${it.name}` };
    case 'ia:declined': return { text: `Propuesta rechazada: ${it.name}` };
    case 'ia:unknown': return { text: `No se sabe si se aplicó: ${it.name}`, tone: 'bad' };
    case 'ia:proposed': return { text: `Espera aprobación: ${it.name}` };
    case 'ia:executing': return { text: `La IA está haciendo: ${it.name}` };
    default: return { text: it.name || it.kind };
  }
}

/** Quién lo hizo: una persona, la IA (y para quién), la red o el sistema. */
export function actorText(it, netLabel) {
  const a = it.actor;
  if (a.kind === 'persona') return a.name || 'Alguien del equipo';
  if (a.kind === 'ia') {
    if (a.name === 'team') return it.data?.from ? `Equipo de agentes, a pedido de ${it.data.from}` : 'Equipo de agentes';
    const who = a.name === 'external' ? 'Asistente de IA conectado' : 'Copiloto';
    return it.data?.for ? `${who}, para ${it.data.for}` : who;
  }
  if (a.kind === 'red') return a.name || it.networks.map(netLabel).join(', ') || 'La red';
  return 'Automático';
}

function row(it, netLabel, withDay) {
  const { text, tone } = describe(it, netLabel);
  // Lo que escribe la gente (textos de publicaciones, nombres de productos) no se traduce.
  const quote = it.name && ['publicaciones', 'contenido', 'ventas', 'inventario'].includes(it.type)
    ? h('div', { class: 'small muted', translate: 'no' }, it.type === 'publicaciones' ? `«${it.name}»` : it.name) : null;
  return h('li', { class: `activity-item${tone ? ` activity-${tone}` : ''}` },
    h('span', { class: 'activity-icon', 'aria-hidden': 'true' }, icon(tone === 'bad' ? 'alert' : TYPE_ICON[it.type] || 'clock', 18)),
    h('div', { class: 'activity-body' },
      h('div', {}, text),
      quote,
      h('div', { class: 'small muted' }, it.kind === 'spend' ? actorText(it, netLabel) : `${actorText(it, netLabel)} · ${withDay ? fmtDate(it.at) : timeLabel(it.at)}`)),
    it.link ? h('a', { href: it.link, class: 'small activity-open' }, 'Ver') : null);
}

/** La línea de tiempo con un encabezado por día; `cursor` sigue entre páginas para no repetir el día. */
function timeline(items, netLabel, cursor) {
  const out = [];
  for (const it of items) {
    const d = dayLabel(it.kind === 'spend' ? `${it.data.day}T12:00:00Z` : it.at);
    if (d !== cursor.day) {
      cursor.day = d;
      cursor.list = h('ul', { class: 'activity-list' });
      out.push(h('h3', { class: 'activity-day' }, d), cursor.list);
    }
    cursor.list.append(row(it, netLabel, false));
  }
  return out;
}

export async function viewActivity(root, params = new URLSearchParams()) {
  const filter = { type: params.get('tipo') || '', network: params.get('red') || '', user: params.get('persona') || '' };
  const url = (extra = {}) => {
    const q = new URLSearchParams(Object.entries({ type: filter.type, network: filter.network, user: filter.user, ...extra }).filter(([, v]) => v));
    return withAcct(`/api/activity${q.size ? `?${q}` : ''}`);
  };
  const d = await api('GET', url());
  if (!root.isConnected) return;
  const labels = new Map(d.networks.map((n) => [n.id, n.label]));
  const netLabel = (id) => labels.get(id) || id;

  const setFilter = (key, value) => {
    const p = new URLSearchParams(location.hash.split('?')[1] || '');
    if (value) p.set(key, value); else p.delete(key);
    location.hash = `#/actividad${p.size ? `?${p}` : ''}`;
  };
  const select = (key, label, options, value) => h('select', { 'aria-label': label, onchange: (e) => setFilter(key, e.target.value) },
    options.map(([v, t]) => h('option', { value: v, selected: value === v }, t)));

  const days = { day: '', list: null };
  const past = h('div', {}, ...(d.items.length ? timeline(d.items, netLabel, days) : [h('p', { class: 'muted' }, 'Todavía no hay actividad con estos filtros.')]));
  const moreBox = h('div', {});
  const more = (before, key) => (before ? h('button', {
    class: 'secondary', onclick: async (e) => {
      e.target.disabled = true;
      const page = await api('GET', url({ before, key })).catch(() => null);
      if (!page) { e.target.disabled = false; return; }
      past.append(...timeline(page.items, netLabel, days));
      fill(moreBox, more(page.next_before, page.next_key));
    },
  }, 'Ver más') : null);

  root.append(
    h('h1', {}, 'Actividad'),
    h('p', { class: 'muted' }, 'Lo que se está haciendo y lo que pasó en tu negocio: anuncios, publicaciones, contenido, campañas, ventas, inventario y lo que hicieron la IA y tu equipo de agentes, con quién lo hizo.'),
    h('div', { class: 'row activity-filters' },
      select('tipo', 'Tipo', TYPES, filter.type),
      d.networks.length ? select('red', 'Red', [['', 'Todas las redes'], ...d.networks.map((n) => [n.id, n.label])], filter.network) : null,
      select('persona', 'Persona', [['', 'Todo el equipo'], ...d.people.map((p) => [p.id, p.name])], filter.user)),
    h('section', { class: 'card', 'aria-labelledby': 'activity-now' },
      h('h2', { id: 'activity-now' }, 'En curso ahora'),
      d.now.length ? h('ul', { class: 'activity-list' }, d.now.map((it) => row(it, netLabel, true))) : h('p', { class: 'muted' }, 'Nada en curso en este momento.')),
    h('section', { 'aria-labelledby': 'activity-past' },
      h('h2', { id: 'activity-past' }, 'Lo que pasó'),
      past,
      moreBox),
  );
  fill(moreBox, more(d.next_before, d.next_key));
  // Mientras algo está en curso, la pantalla se pone al día sola.
  if (d.now.length) poll(async () => { const n = await api('GET', url()); if (JSON.stringify(n.now) !== JSON.stringify(d.now)) render(); }, REFRESH_MS, root);
}
