import { ago, api, confirmAction, fill, h, LOCALE, poll, run, state } from './core.js';
import { icon, networkIcon } from './icons.js';
import { render } from './main.js';
import { withAcct } from './session.js';

/**
 * Anuncios: las campañas de todas las redes en un solo lugar (Meta, Google, TikTok, LinkedIn…), por Zernio Ads. El
 * negocio conecta el administrador de anuncios de cada red y ve gasto, resultados y problemas. Cada red tiene su moneda:
 * los totales se muestran por moneda, nunca convertidos.
 */

const RETURN = {
  ok: 'Listo: los anuncios de esa red quedaron conectados. Las primeras cifras llegan en unos minutos.',
  not_yours: 'Esa cuenta de anuncios no pertenece a este negocio. Vuelve a pulsar «Conectar» e inicia sesión con la cuenta correcta.',
  in_use: 'Esa cuenta de anuncios ya está conectada en otro negocio.',
  cancelled: 'No se terminó la autorización. Puedes intentarlo de nuevo cuando quieras.',
  expired: 'La conexión tardó demasiado. Vuelve a pulsar «Conectar».',
  error: 'No se pudo completar la conexión. Inténtalo de nuevo; si sigue fallando, avísanos.',
};
const STATUS = {
  active: ['green', 'Activa'], paused: ['', 'Pausada'], pending_review: ['orange', 'En revisión'], rejected: ['red', 'Rechazada'],
  completed: ['', 'Terminada'], cancelled: ['', 'Cancelada'], error: ['red', 'Con error'],
};
const CONNECTION = { active: ['green', 'Conectada'], needs_reconnect: ['red', 'Hay que reconectarla'], error: ['orange', 'Con problemas'] };
/** Ícono de la red social que corresponde a cada red de anuncios. */
const ICON_OF = { meta: 'facebook', tiktok: 'tiktok', linkedin: 'linkedin', pinterest: 'pinterest', x: 'twitter', reddit: 'reddit' };

const nf = new Intl.NumberFormat(LOCALE);
const count = (n) => (n === null || n === undefined ? '—' : nf.format(Math.round(Number(n))));
const money = (amount, currency) => {
  if (amount === null || amount === undefined) return '—';
  try {
    return new Intl.NumberFormat(LOCALE, { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${nf.format(amount)} ${currency || ''}`.trim();
  }
};
/** Gasto por moneda en una línea («$1,200.50 · US$40.00»): cada moneda por separado, nunca convertida. */
const moneyByCurrency = (m) => {
  const entries = Object.entries(m || {});
  return entries.length ? entries.map(([c, v]) => money(v, c)).join(' · ') : '—';
};

export async function viewAds(root, params = new URLSearchParams()) {
  root.append(h('h1', {}, 'Anuncios'));
  if (!state.meta.zernio_enabled) {
    root.append(h('p', { class: 'banner warn' }, 'Los anuncios no están activados en esta instalación. Pide al administrador que configure Zernio.'));
    return;
  }
  const d = await api('GET', withAcct('/api/ads'));
  if (!root.isConnected) return;
  const code = params.get('anuncios');
  root.append(
    h('p', { class: 'muted' }, `Las campañas de todas tus redes en un solo lugar. Las cifras son de los últimos ${d.window_days} días y se actualizan cada hora.`),
    RETURN[code] ? h('p', { class: `banner ${code === 'ok' ? '' : 'warn'}`, role: code === 'ok' ? 'status' : 'alert' }, RETURN[code]) : null);

  // Mientras alguna red trae sus cifras, la página se vuelve a pedir sola.
  if (d.connections.some((c) => c.syncing)) poll(async () => { const n = await api('GET', withAcct('/api/ads')); if (!n.connections.some((c) => c.syncing)) render(); }, 5000, root);

  root.append(connectBox(d));
  if (!d.connections.length) {
    root.append(h('div', { class: 'card empty' },
      h('p', {}, 'Todavía no conectas tus anuncios. Elige una red arriba y autoriza con la cuenta con la que pagas tus anuncios.'),
      h('p', { class: 'small muted' }, 'Meta, LinkedIn y Pinterest usan la autorización de la red que ya conectaste en Redes sociales; si falta algún permiso, te lo pedirá.')));
    return;
  }
  const active = d.campaigns.filter((c) => c.status === 'active').length;
  root.append(
    h('div', { class: 'stats-kpis' },
      tile('Gasto de hoy', spendLines(d.spend.today), 'día en horario UTC'),
      tile('Últimos 7 días', spendLines(d.spend.week)),
      tile(`Últimos ${d.window_days} días`, spendLines(d.spend.month)),
      tile('Campañas activas', count(active), `de ${count(d.campaigns_total)} en total`),
      tile('Por revisar', count(d.alerts.length), d.alerts.length ? 'mira la lista de abajo' : 'todo en orden')),
    alertsBox(d.alerts),
    connectionsBox(d.connections),
    campaignsBox(d.campaigns, d.campaigns_total));
}

/** Una cifra; el gasto en varias monedas va una moneda por renglón. */
function tile(label, value, sub) {
  const lines = Array.isArray(value) ? value : [value];
  return h('div', { class: 'card stats-tile' }, h('div', { class: 'small muted' }, label),
    lines.map((v) => h('div', { class: 'stats-value', style: lines.length > 1 ? 'font-size:1.35em' : null }, v)),
    sub ? h('div', { class: 'small muted' }, sub) : null);
}
/** Gasto por moneda, un renglón por moneda (para las cifras de arriba). */
const spendLines = (m) => {
  const entries = Object.entries(m || {});
  return entries.length ? entries.map(([c, v]) => money(v, c)) : ['—'];
};

/** Elegir una red y conectar su administrador de anuncios. */
function connectBox(d) {
  const connected = new Set(d.connections.map((c) => c.network));
  const pick = h('select', { 'aria-label': 'Red de anuncios para conectar' },
    d.networks.map((n) => h('option', { value: n.id }, `${n.label}${connected.has(n.id) ? ' (ya conectada: agregar otra cuenta)' : ''}`)));
  const go = async () => {
    const r = await run(() => api('POST', withAcct('/api/ads/connect'), { network: pick.value }));
    if (!r) return;
    if (r.kind === 'connected') { location.hash = '#/anuncios?anuncios=ok'; render(); return; }
    if (r.authUrl) location.href = r.authUrl;
  };
  return h('section', { class: 'card', 'aria-labelledby': 'ads-connect-title' },
    h('h2', { id: 'ads-connect-title' }, 'Conectar anuncios'),
    h('p', { class: 'small muted' }, 'Inicia sesión en la red con la cuenta que administra tus anuncios. Por ahora solo leemos tus campañas y cifras: nada cambia en tus anuncios.'),
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, pick, h('button', { class: 'primary', onclick: go }, 'Conectar')),
    d.networks.some((n) => n.needs_social) ? h('p', { class: 'small muted' }, 'Para X primero conecta tu cuenta de X en ', h('a', { href: '#/redes' }, 'Redes sociales'), '.') : null);
}

function alertsBox(alerts) {
  if (!alerts.length) return null;
  return h('section', { class: 'card', 'aria-labelledby': 'ads-alerts-title' },
    h('h2', { id: 'ads-alerts-title' }, 'Por revisar'),
    h('ul', { style: 'list-style:none;padding:0;margin:0' }, alerts.map((a) => h('li', { style: 'margin:8px 0' },
      h('span', { class: a.severity === 'error' ? 'stats-warn' : 'muted' }, icon('alert', 14)), ' ',
      h('strong', {}, a.title), a.name ? ` · ${a.name}` : '', h('span', { class: 'small muted' }, ` · ${a.network_label}`),
      a.fix_url ? [' · ', h('a', { href: a.fix_url, target: '_blank', rel: 'noopener noreferrer' }, 'Resolverlo en la red')] : null))));
}

function connectionsBox(connections) {
  const row = (c) => {
    const [color, label] = CONNECTION[c.status] || ['', c.status];
    const sync = async () => { if (await run(() => api('POST', withAcct(`/api/ads/connections/${c.id}/sync`)), 'Actualizando: las cifras llegan en unos segundos')) render(); };
    const off = async () => {
      if (!(await confirmAction(`¿Desconectar los anuncios de ${c.label}? Tus campañas siguen funcionando en la red; aquí dejarás de verlas.`, 'Desconectar'))) return;
      if (await run(() => api('POST', withAcct(`/api/ads/connections/${c.id}/disconnect`)), 'Desconectado')) render();
    };
    return h('li', { class: 'social-account' },
      h('div', { class: 'social-account-head' },
        h('span', { class: 'net-icon' }, ICON_OF[c.network] ? networkIcon(ICON_OF[c.network], 26) : icon('megaphone', 26)),
        h('div', { class: 'social-account-name' },
          h('div', { class: 'social-account-title' }, h('strong', {}, c.name), h('span', { class: `badge ${color}` }, label)),
          h('div', { class: 'small muted' }, c.label, ' · ', moneyByCurrency(c.totals.spend), ` · ${count(c.totals.clicks)} clics · ${count(c.totals.conversions)} resultados`),
          h('div', { class: 'small muted' }, c.syncing ? 'Actualizando…' : c.synced_at ? `Actualizado ${ago(c.synced_at)}` : 'Esperando las primeras cifras'),
          c.error ? h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', c.error) : null),
        h('div', { class: 'social-account-actions' },
          h('button', { class: 'small', onclick: sync, disabled: c.syncing }, 'Actualizar'),
          h('button', { class: 'small', onclick: off }, 'Desconectar'))));
  };
  return h('section', { 'aria-labelledby': 'ads-conn-title' },
    h('h2', { id: 'ads-conn-title' }, 'Redes conectadas'),
    h('ul', { class: 'social-accounts' }, connections.map(row)));
}

/** Campañas de todas las redes, de mayor a menor gasto; se filtran por red y por estado. */
function campaignsBox(campaigns, total) {
  const filter = { network: '', status: 'active' };
  const body = h('div', {});
  const networks = [...new Map(campaigns.map((c) => [c.network, c.network_label])).entries()];
  const draw = () => {
    const list = campaigns.filter((c) => (!filter.network || c.network === filter.network) && (!filter.status || c.status === filter.status));
    if (!list.length) { fill(body, h('p', { class: 'muted' }, 'No hay campañas con ese filtro.')); return; }
    const budget = (c) => (c.budget ? `${money(c.budget.amount, c.currency)} ${c.budget.type === 'daily' ? 'al día' : 'en total'}` : '—');
    fill(body, h('div', { class: 'table-scroll' }, h('table', {},
      h('caption', { class: 'sr-only' }, 'Campañas de todas tus redes'),
      h('thead', {}, h('tr', {}, ['Campaña', 'Red', 'Estado', 'Presupuesto', 'Gasto', 'Impresiones', 'Clics', 'Resultados', 'Costo por resultado']
        .map((t, i) => h('th', { scope: 'col', class: i > 3 ? 'num' : '' }, t)))),
      h('tbody', {}, list.map((c) => {
        const [color, label] = STATUS[c.status] || ['', c.status || '—'];
        const m = c.metrics || {};
        return h('tr', {},
          h('td', {}, h('strong', {}, c.name || 'Sin nombre'), c.ad_account ? h('div', { class: 'small muted' }, c.ad_account) : null),
          h('td', {}, c.network_label),
          h('td', {}, h('span', { class: `badge ${color}` }, label), c.review_status === 'rejected' && c.status !== 'rejected' ? h('div', { class: 'small stats-warn' }, 'Tiene anuncios rechazados') : null),
          h('td', {}, budget(c)),
          h('td', { class: 'num' }, money(m.spend ?? null, c.currency)),
          h('td', { class: 'num' }, count(m.impressions)),
          h('td', { class: 'num' }, count(m.clicks)),
          h('td', { class: 'num' }, m.conversions === undefined ? '—' : nf.format(m.conversions)),
          h('td', { class: 'num' }, money(m.costPerConversion ?? null, c.currency)));
      })))));
  };
  const select = (key, label, options) => h('select', { 'aria-label': label, onchange: (e) => { filter[key] = e.target.value; draw(); } },
    options.map(([v, t]) => h('option', { value: v, selected: filter[key] === v }, t)));
  draw();
  return h('section', { 'aria-labelledby': 'ads-camp-title' },
    h('h2', { id: 'ads-camp-title' }, 'Campañas'),
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-bottom:8px' },
      select('network', 'Red', [['', 'Todas las redes'], ...networks]),
      select('status', 'Estado', [['active', 'Activas'], ['paused', 'Pausadas'], ['', 'Todas']])),
    body,
    total > campaigns.length ? h('p', { class: 'small muted' }, `Se muestran las ${count(campaigns.length)} campañas con más gasto de ${count(total)}.`) : null,
    h('p', { class: 'small muted' }, 'Cifras de cada red tal como las reporta. Cada red mide los resultados a su manera: compárala consigo misma.'));
}
