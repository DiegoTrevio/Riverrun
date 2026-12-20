import { ago, api, area, ask, check, confirmAction, field, fill, fmtDate, h, LOCALE, num, poll, run, state, text, toast } from './core.js';
import { icon, networkIcon } from './icons.js';
import { render } from './main.js';
import { isSuper, withAcct } from './session.js';
import { adsSetupNotice } from './module-setup.js';
import { needAccount } from './admin.js';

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

const META_MCP_RETURN = {
  ok: 'Listo: Meta Ads MCP quedó conectado y ya descubrió las herramientas de tu cuenta.',
  cancelado: 'No se terminó la autorización de Meta Ads MCP. Puedes intentarlo de nuevo cuando quieras.',
  navegador: 'La autorización no se abrió desde este navegador. Vuelve a pulsar «Conectar con Facebook».',
  vencido: 'La sesión de autorización venció. Vuelve a pulsar «Conectar con Facebook».',
  fallo: 'No se pudo completar la conexión con Meta Ads MCP. Revisa los permisos de la app o intenta con un token.',
};

export async function viewAds(root, params = new URLSearchParams()) {
  root.append(h('h1', {}, 'Anuncios'));
  const mcpCode = params.get('meta_mcp');
  if (META_MCP_RETURN[mcpCode]) {
    root.append(h('p', { class: `banner ${mcpCode === 'ok' ? '' : 'warn'}`, role: mcpCode === 'ok' ? 'status' : 'alert' }, META_MCP_RETURN[mcpCode]));
  }
  const notice = adsSetupNotice(state.meta, { superadmin: isSuper() });
  if (notice && !state.meta?.meta_mcp_enabled) {
    root.append(h('p', { class: 'banner warn' }, notice),
      isSuper() ? h('a', { class: 'btn primary', href: '#/sistema' }, 'Ir a Sistema') : null);
    return;
  }
  // Cuenta maestra en «Todos los perfiles»: primero elige el negocio (la pantalla es de un perfil).
  if (needAccount(root)) return;
  const [d, mcp] = await Promise.all([
    api('GET', withAcct('/api/ads')),
    state.meta?.meta_mcp_enabled ? api('GET', withAcct('/api/ads/meta-mcp')).catch(() => null) : Promise.resolve(null),
  ]);
  if (!root.isConnected) return;
  if (notice && !mcp?.connected && !d.connections.length) {
    root.append(h('p', { class: 'banner warn' }, notice),
      isSuper() ? h('a', { class: 'btn primary', href: '#/sistema' }, 'Ir a Sistema') : null);
    if (mcp?.enabled) root.append(metaMcpBox(mcp));
    return;
  }
  const code = params.get('anuncios');
  root.append(
    h('p', { class: 'muted' }, `Las campañas de todas tus redes en un solo lugar. Las cifras son de los últimos ${d.window_days} días y se actualizan cada hora.`),
    RETURN[code] ? h('p', { class: `banner ${code === 'ok' ? '' : 'warn'}`, role: code === 'ok' ? 'status' : 'alert' }, RETURN[code]) : null);

  // Mientras alguna red trae sus cifras, la página se vuelve a pedir sola.
  if (d.connections.some((c) => c.syncing)) poll(async () => { const n = await api('GET', withAcct('/api/ads')); if (!n.connections.some((c) => c.syncing)) render(); }, 5000, root);

  if (mcp?.enabled) root.append(metaMcpBox(mcp));
  if (d.enabled) root.append(connectBox(d));
  if (!d.connections.length) {
    if (d.enabled) {
      root.append(h('div', { class: 'card empty' },
        h('p', {}, 'Todavía no conectas tus anuncios. Elige una red arriba y autoriza con la cuenta con la que pagas tus anuncios.'),
        h('p', { class: 'small muted' }, 'Meta, LinkedIn y Pinterest usan la autorización de la red que ya conectaste en Redes sociales; si falta algún permiso, te lo pedirá.')));
    }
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
  const wa = d.enabled ? await api('GET', withAcct('/api/ads/whatsapp')) : null;
  if (!root.isConnected) return;
  if (wa) root.append(whatsappBox(wa));
  const hasMetaJudge = Boolean(mcp?.connected || wa?.ad_accounts?.length || wa?.drafts?.some((x) => x.status === 'launched' || x.status === 'paused'));
  // El revisor de campañas: con Meta conectado (Zernio o Meta Ads MCP) o con anuncios publicados.
  if (hasMetaJudge) {
    const jd = await api('GET', withAcct('/api/ads/judge'));
    if (root.isConnected) root.append(judgeBox(jd));
    if (d.enabled && (wa?.ad_accounts?.length || wa?.drafts?.some((x) => x.status === 'launched' || x.status === 'paused'))) {
      const ms = await api('GET', withAcct('/api/ads/meta-sales'));
      if (root.isConnected) root.append(metaSalesBox(ms));
    }
  }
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

/* ---------------- Anuncio a WhatsApp (Click-to-WhatsApp de Meta) ---------------- */

const DRAFT = {
  draft: ['', 'Borrador'], checked: ['green', 'Revisado'], launching: ['orange', 'Lanzando…'], launched: ['green', 'Publicado'],
  paused: ['', 'Pausado'], failed: ['red', 'No se publicó'],
};
const EDITABLE = new Set(['draft', 'checked', 'failed']);

/**
 * Anuncio en Facebook e Instagram que abre WhatsApp con el negocio. Se arma aquí, Meta lo revisa sin publicarlo
 * («Revisar») y solo se publica con «Publicar», escribiendo el presupuesto diario. Publicar está apagado hasta que el
 * administrador de la instalación lo encienda (ADS_LAUNCH_ENABLED).
 */
function whatsappBox(w) {
  const section = h('section', { class: 'card', 'aria-labelledby': 'ads-wa-title' });
  const list = h('div', {});
  const formBox = h('div', {});
  const reload = async () => {
    const n = await api('GET', withAcct('/api/ads/whatsapp'));
    w = n; drawList(); fill(formBox);
  };
  const drawList = () => fill(list, w.drafts.length
    ? h('ul', { class: 'social-accounts' }, w.drafts.map((d) => draftRow(d, w, reload, (draft) => fill(formBox, draftForm(w, draft, reload)))))
    : h('p', { class: 'muted' }, 'Todavía no armas anuncios a WhatsApp.'));
  drawList();
  const canBuild = w.ad_accounts.length > 0;
  section.append(
    h('h2', { id: 'ads-wa-title' }, 'Anuncio a WhatsApp'),
    h('p', { class: 'small muted' }, 'Un anuncio en Facebook e Instagram con el botón «Enviar mensaje»: quien lo toca te escribe por WhatsApp y tu bot le contesta. Primero «Revisar» le pregunta a Meta si lo aceptaría, sin publicar ni gastar nada.'),
    w.launch_enabled
      ? h('p', { class: 'small muted' }, `Al publicar, Meta cobra a la tarjeta de tu cuenta publicitaria. Tope por anuncio en esta instalación: ${count(w.max_daily_budget)} al día.`)
      : h('p', { class: 'banner warn' }, 'Publicar está apagado en esta instalación: puedes armar y revisar anuncios, pero no publicarlos. El administrador lo enciende en Sistema › Publicar anuncios (o con ADS_LAUNCH_ENABLED).'),
    canBuild
      ? h('div', { class: 'row', style: 'gap:8px' }, h('button', { class: 'primary', onclick: () => fill(formBox, draftForm(w, null, reload)) }, 'Armar anuncio'))
      : h('p', { class: 'small muted' }, 'Para armar uno, conecta arriba los anuncios de Meta con la cuenta que paga tus anuncios.'),
    formBox,
    list);
  return section;
}

function draftRow(d, w, reload, edit) {
  const [color, label] = DRAFT[d.status] || ['', d.status];
  const act = async (path, msg, body) => { if (await run(() => api('POST', withAcct(`/api/ads/whatsapp/${d.id}/${path}`), body), msg)) await reload(); };
  const publish = async () => {
    const typed = await ask(`Para publicar «${d.name}», escribe el presupuesto diario (${money(d.daily_budget, d.currency)}). Meta lo cobra cada día a la tarjeta de tu cuenta publicitaria mientras el anuncio esté activo.`, '', { title: 'Publicar anuncio', accept: 'Publicar', type: 'number', required: true });
    if (typed === null) return;
    await act('launch', 'Publicado: Meta lo revisa y empieza a mostrarlo', { confirm_budget: Number(typed) });
  };
  const remove = async () => {
    if (!(await confirmAction(`¿Borrar el borrador «${d.name}»?`, 'Borrar'))) return;
    if (await run(() => api('DELETE', withAcct(`/api/ads/whatsapp/${d.id}`)), 'Borrado')) await reload();
  };
  const pause = async () => {
    if (!(await confirmAction(`¿Pausar «${d.name}»? Deja de mostrarse y de gastar hasta que lo reanudes.`, 'Pausar'))) return;
    await act('pause', 'Pausado');
  };
  const editable = EDITABLE.has(d.status);
  const audience = `${(d.countries || []).join(', ')} · ${d.age_min}–${d.age_max} años`;
  return h('li', { class: 'social-account' },
    h('div', { class: 'social-account-head' },
      h('span', { class: 'net-icon' }, networkIcon('whatsapp', 26)),
      h('div', { class: 'social-account-name' },
        h('div', { class: 'social-account-title' }, h('strong', {}, d.name), h('span', { class: `badge ${color}` }, label)),
        h('div', { class: 'small muted' }, `${money(d.daily_budget, d.currency)} al día · ${audience}`),
        h('div', { class: 'small muted' }, d.headline ? `${d.headline} · ` : '', d.body.length > 90 ? `${d.body.slice(0, 90)}…` : d.body),
        (d.problems || []).map((p) => h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', p)),
        (d.warnings || []).map((p) => h('div', { class: 'small muted' }, icon('alert', 14), ' ', p)),
        d.error ? h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', d.error) : null,
        d.launched_at ? h('div', { class: 'small muted' }, `Publicado ${ago(d.launched_at)}`) : null),
      h('div', { class: 'social-account-actions' },
        editable ? h('button', { class: 'small', onclick: () => act('check', 'Meta lo revisó') }, 'Revisar') : null,
        d.ready_to_launch && w.launch_enabled ? h('button', { class: 'small primary', onclick: publish }, 'Publicar') : null,
        d.status === 'launched' ? h('button', { class: 'small', onclick: pause }, 'Pausar') : null,
        d.status === 'paused' && w.launch_enabled ? h('button', { class: 'small', onclick: () => act('resume', 'Reanudado') }, 'Reanudar') : null,
        editable ? h('button', { class: 'small', onclick: () => edit(d) }, 'Editar') : null,
        editable ? h('button', { class: 'small', onclick: remove }, 'Borrar') : null)));
}

function draftForm(w, draft, reload) {
  const first = w.ad_accounts[0];
  const d = draft ? { ...draft, countries: (draft.countries || []).join(', ') } : {
    account: `${first.connection_id}|${first.platform_id}`, asset_id: w.assets[0]?.id || '', name: '', headline: '', body: '',
    daily_budget: 100, countries: 'MX', age_min: 18, age_max: 65, welcome_text: '', prefill_text: '',
  };
  if (draft) d.account = `${draft.connection_id}|${draft.ad_account_id}`;
  const accountPick = h('select', { onchange: (e) => (d.account = e.target.value) },
    w.ad_accounts.map((a) => h('option', { value: `${a.connection_id}|${a.platform_id}`, selected: d.account === `${a.connection_id}|${a.platform_id}` },
      `${a.name || a.platform_id} (${a.currency || '—'}) · ${a.display_name || a.username || 'Meta'}`)));
  const assetLabel = (a, i) => (a.kind === 'video'
    ? (a.name ? `Video · ${a.name} · ${ago(a.created_at)}` : `Video ${i + 1} · ${a.format || ''} ${a.platform || ''} · ${ago(a.created_at)}`)
    : (a.name ? `Foto · ${a.name} · ${ago(a.created_at)}` : `Foto ${i + 1} · ${a.format || ''} ${a.platform || ''} · ${ago(a.created_at)}`)).trim();
  const assetPick = h('select', { onchange: (e) => (d.asset_id = e.target.value) });
  const fillAssets = () => fill(assetPick,
    h('option', { value: '' }, 'Sin foto ni video'),
    w.assets.map((a, i) => h('option', { value: a.id, selected: d.asset_id === a.id }, assetLabel(a, i))));
  fillAssets();
  const fileInput = h('input', {
    type: 'file', hidden: true, accept: 'image/jpeg,image/png,image/webp,video/mp4',
    onchange: async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      const uploaded = await run(() => api('POST', withAcct('/api/ads/whatsapp/assets'), fd, true), 'Pieza subida');
      if (!uploaded) return;
      w.assets.unshift(uploaded);
      d.asset_id = uploaded.id;
      fillAssets();
    },
  });
  const assetRow = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
    assetPick,
    fileInput,
    h('button', { type: 'button', onclick: () => fileInput.click() }, 'Subir foto o video'));
  const save = async () => {
    const [connection_id, ad_account_id] = d.account.split('|');
    const body = {
      connection_id, ad_account_id, asset_id: d.asset_id || null, name: d.name, headline: d.headline, body: d.body, daily_budget: d.daily_budget,
      countries: String(d.countries || '').split(/[\s,]+/).filter(Boolean).map((c) => c.toUpperCase()),
      age_min: d.age_min, age_max: d.age_max, welcome_text: d.welcome_text, prefill_text: d.prefill_text,
    };
    const r = await run(() => api(draft ? 'PUT' : 'POST', withAcct(draft ? `/api/ads/whatsapp/${draft.id}` : '/api/ads/whatsapp'), body), 'Guardado. Ahora pulsa «Revisar».');
    if (r) await reload();
  };
  return h('div', { class: 'card', style: 'margin:12px 0' },
    h('h3', {}, draft ? 'Editar anuncio' : 'Nuevo anuncio a WhatsApp'),
    field('Cuenta publicitaria de Meta', accountPick),
    field('Foto o video', assetRow, 'Elige una pieza de Contenido y Publicidad o sube una foto (JPG, PNG, WEBP) o un video MP4 de hasta 100 MB.'),
    field('Nombre interno', text(d, 'name', { maxlength: 120 }), 'Solo lo ves tú.'),
    field('Título', text(d, 'headline', { maxlength: 60 })),
    field('Texto del anuncio', area(d, 'body', { maxlength: 1000 })),
    field('Presupuesto diario', num(d, 'daily_budget', { min: 1, step: 1 }), `En la moneda de la cuenta publicitaria. Tope por anuncio: ${count(w.max_daily_budget)}.`),
    field('Países', text(d, 'countries', { placeholder: 'MX, US' }), 'Código de dos letras, separados por coma.'),
    field('Edades', h('div', { class: 'row', style: 'gap:8px' }, num(d, 'age_min', { min: 13, max: 65 }), num(d, 'age_max', { min: 13, max: 65 }))),
    field('Mensaje de bienvenida (opcional)', area(d, 'welcome_text', { maxlength: 300 }), 'Lo que el cliente ve al abrir WhatsApp.'),
    field('Texto que el cliente ya trae escrito', text(d, 'prefill_text', { maxlength: 160 }), 'Va con el mensaje de bienvenida; por ejemplo «Hola, quiero informes».'),
    h('div', { class: 'row', style: 'gap:8px' },
      h('button', { class: 'primary', onclick: save }, 'Guardar'),
      h('button', { onclick: (e) => e.target.closest('.card').remove() }, 'Cancelar')));
}

/* ---------------- Revisor de campañas ---------------- */

const VERDICT = {
  esperar: ['', 'Esperar'], seguir: ['green', 'Seguir'], vigilar: ['orange', 'Vigilar'], pausar: ['red', 'Pausar'],
  escalar: ['green', 'Más presupuesto'], revisar: ['red', 'Revisar en Meta'],
};
const JUDGE_ACTION = { paused: 'El revisor la pausó', pause_failed: 'No se pudo pausar', suggested: 'Sugerencia: lo decides tú' };

/**
 * Revisor de campañas: con las metas del negocio (cuánto paga por un chat y por una venta) revisa cada hora los anuncios a
 * WhatsApp publicados y dice si siguen, se vigilan, esperan, se pausan o merecen más presupuesto, con el porqué y las
 * cifras. Pausar solo es automático si el negocio lo enciende; nunca reanuda ni sube presupuestos.
 */
function judgeBox(initial) {
  const section = h('section', { class: 'card', 'aria-labelledby': 'ads-judge-title' });
  const draw = (j) => {
    const s = { ...j.settings };
    const save = async () => {
      const body = {
        enabled: !!s.enabled, auto_pause: !!s.auto_pause, target_cost_per_chat: s.target_cost_per_chat || null,
        target_cost_per_sale: s.target_cost_per_sale || null, min_days: s.min_days, min_impressions: s.min_impressions,
      };
      if (await run(() => api('PUT', withAcct('/api/ads/judge/settings'), body), 'Metas guardadas')) draw(await api('GET', withAcct('/api/ads/judge')));
    };
    const runNow = async () => {
      const r = await run(() => api('POST', withAcct('/api/ads/judge/run')));
      if (!r) return;
      if (!r.ran) toast(s.enabled ? 'Ya se está revisando; intenta en un momento.' : 'El revisor está apagado: enciéndelo para que revise.');
      else toast(`Revisados: ${count(r.judged)} · pausados: ${count(r.paused)} · decisiones nuevas: ${count(r.recorded)}`);
      if (r.overview) draw(r.overview);
    };
    fill(section,
      h('h2', { id: 'ads-judge-title' }, 'Revisor de campañas'),
      h('p', { class: 'small muted' }, 'Cada hora revisa tus anuncios a WhatsApp publicados contra tus metas: cuánto pagas por cada chat que trae el anuncio y por cada venta que sale de esos chats. Te dice si cada uno sigue, se vigila, espera más datos, conviene pausarlo o darle más presupuesto, y por qué, con las cifras.'),
      j.settings.target_cost_per_chat ? null : h('p', { class: 'banner warn' }, 'Escribe tu meta de costo por chat: sin ella el revisor solo espera.'),
      h('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap;align-items:flex-start' },
        field('Meta de costo por chat', num(s, 'target_cost_per_chat', { min: 0, step: 0.01, nullable: true }), 'Lo más que quieres pagar por cada chat que trae un anuncio, en la moneda de tu cuenta publicitaria.'),
        field('Meta de costo por venta (opcional)', num(s, 'target_cost_per_sale', { min: 0, step: 0.01, nullable: true }), 'Una venta es una oportunidad de esos chats que llega a la columna «ganado» de tu embudo.'),
        field('Días mínimos antes de decidir', num(s, 'min_days', { min: 1, max: 30 }), 'Los primeros días Meta aprende a quién mostrarlo; mientras, solo se pausa uno que gastó 3 veces la meta sin traer chats.'),
        field('Impresiones mínimas', num(s, 'min_impressions', { min: 0, max: 1000000 }), 'Con menos impresiones todavía no se juzga.')),
      check(s, 'auto_pause', 'Pausar solo las campañas que no cumplen'),
      h('p', { class: 'small muted' }, 'Apagado por omisión: el revisor solo te dice qué haría. Encendido, pausa la campaña en Meta cuando una regla lo manda (deja de gastar). Nunca reanuda una campaña ni sube un presupuesto: eso siempre lo decides tú.'),
      check(s, 'enabled', 'Revisar cada hora'),
      h('div', { class: 'row', style: 'gap:8px;margin:8px 0' },
        h('button', { class: 'primary', onclick: save }, 'Guardar metas'),
        h('button', { onclick: runNow }, 'Revisar ahora')),
      judgeResults(j.results),
      judgeHistory(j.judgments),
      h('p', { class: 'small muted' }, `Reglas: con cifras de Meta de más de ${count(j.rules.stale_hours)} horas no se decide; se pausa si cada chat o cada venta cuesta más de ${nf.format(j.rules.tolerance)} veces tu meta (o si gastó 3 veces la meta sin chats); se sugiere ${Math.round(j.rules.scale_step * 100)} % más presupuesto si cada chat cuesta ${Math.round(j.rules.scale_at * 100)} % de la meta o menos con al menos ${count(j.rules.scale_min_chats)} chats.`));
  };
  draw(initial);
  return section;
}

function judgeResults(results) {
  if (!results.length) return h('p', { class: 'muted' }, 'Todavía no hay anuncios a WhatsApp publicados que revisar.');
  return h('div', { class: 'table-scroll' }, h('table', {},
    h('caption', { class: 'sr-only' }, 'Revisión de cada anuncio a WhatsApp'),
    h('thead', {}, h('tr', {}, ['Anuncio', 'Gasto', 'Chats', 'Costo por chat', 'Ventas', 'Veredicto', '¿Por qué?']
      .map((t, i) => h('th', { scope: 'col', class: i > 0 && i < 5 ? 'num' : '' }, t)))),
    h('tbody', {}, results.map((r) => {
      const [color, label] = VERDICT[r.verdict] || ['', r.verdict];
      return h('tr', {},
        h('td', {}, h('strong', {}, r.name), h('div', { class: 'small muted' }, r.status === 'paused' ? 'Pausado (el revisor no lo reanuda)' : `${count(r.days)} días publicado`)),
        h('td', { class: 'num' }, money(r.spend, r.currency)),
        h('td', { class: 'num' }, count(r.chats)),
        h('td', { class: 'num' }, money(r.cost_per_chat, r.currency)),
        h('td', { class: 'num' }, count(r.sales), r.sales_value ? h('div', { class: 'small muted' }, money(r.sales_value, r.currency)) : null),
        h('td', {}, h('span', { class: `badge ${color}` }, label),
          r.suggested_budget ? h('div', { class: 'small muted' }, `Sugerido: ${money(r.suggested_budget, r.currency)} al día`) : null),
        h('td', { class: 'small' }, r.reason));
    }))));
}

function judgeHistory(items) {
  if (!items.length) return null;
  const row = (x) => {
    const [color, label] = VERDICT[x.verdict] || ['', x.verdict];
    return h('li', { style: 'margin:8px 0' },
      h('span', { class: `badge ${color}` }, label), ' ', h('strong', {}, x.name), h('span', { class: 'small muted' }, ` · ${ago(x.decided_at)}`),
      JUDGE_ACTION[x.action] ? h('span', { class: x.action === 'pause_failed' ? 'small stats-warn' : 'small' }, ` · ${JUDGE_ACTION[x.action]}`) : null,
      h('div', { class: 'small muted' }, x.reason),
      x.action_error ? h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', x.action_error) : null);
  };
  const list = (xs) => h('ul', { style: 'list-style:none;padding:0;margin:0' }, xs.map(row));
  return h('div', {},
    h('h3', {}, 'Lo que ha decidido'),
    list(items.slice(0, 8)),
    items.length > 8 ? h('details', {}, h('summary', {}, `Ver ${count(items.length - 8)} más`), list(items.slice(8))) : null);
}

/* ---------------- Ventas a Meta (src/ads/meta-sales.ts) ---------------- */

const SALE_STATUS = { pendiente: ['orange', 'Por mandar'], enviada: ['green', 'Mandada'], fallida: ['red', 'No se pudo'], omitida: ['', 'No se manda'] };

/**
 * «Mandar ventas a Meta»: cuando un chat que llegó por un anuncio termina en venta, se le avisa a Meta para que el
 * anuncio busque compradores. Apagado por omisión; lo enciende el negocio.
 */
function metaSalesBox(initial) {
  const section = h('section', { class: 'card', 'aria-labelledby': 'ads-meta-sales-title' });
  const draw = (m) => {
    const s = { enabled: m.settings.enabled, test_code: m.settings.test_code || '' };
    const save = async () => {
      if (s.enabled && !m.settings.enabled
        && !(await confirmAction('¿Mandar a Meta tus ventas de chats que llegaron por anuncios? Meta recibe solo que hubo una compra, su monto y su moneda, ligada al clic del anuncio; nunca el nombre ni los mensajes del cliente. Cuentan las ventas desde ahora.'))) return;
      const r = await run(() => api('PUT', withAcct('/api/ads/meta-sales'), { enabled: !!s.enabled, test_code: s.test_code.trim() }), 'Guardado');
      if (r) draw(r);
    };
    const prepare = async () => {
      const r = await run(() => api('POST', withAcct('/api/ads/meta-sales/prepare')));
      if (!r) return;
      const bad = r.results.filter((x) => !x.ok);
      toast(bad.length ? `No quedó listo: ${bad.map((x) => `${x.name}: ${x.error}`).join(' · ')}` : 'Meta quedó lista para recibir tus ventas.');
      draw(r.overview);
    };
    const runNow = async () => {
      const r = await run(() => api('POST', withAcct('/api/ads/meta-sales/run')));
      if (!r) return;
      toast(r.ran ? `Ventas nuevas: ${count(r.queued)} · mandadas: ${count(r.sent)}` : 'Está apagado: enciéndelo para mandar ventas.');
      if (r.overview) draw(r.overview);
    };
    const c = m.counts;
    fill(section,
      h('h2', { id: 'ads-meta-sales-title' }, 'Ventas a Meta'),
      h('p', { class: 'small muted' }, 'Cuando un chat que llegó por un anuncio de WhatsApp termina en venta (su oportunidad llega a la columna «ganado» de tu embudo), Riverrun le avisa a Meta. Así tus anuncios aprenden a buscar gente que compra, no solo gente que escribe.'),
      m.whatsapps.length ? null : h('p', { class: 'banner warn' }, 'Solo funciona con WhatsApp conectado por la API oficial (Canales › Redes sociales › WhatsApp Business). Con WhatsApp por código QR, Meta no recibe ventas.'),
      check(s, 'enabled', 'Mandar mis ventas a Meta'),
      h('p', { class: 'small muted' }, 'Apagado por omisión. Meta recibe solo que hubo una compra, el monto y la moneda; nunca el nombre, el teléfono ni los mensajes del cliente. Las ventas de más de 7 días ya no se mandan.'),
      field('Código de prueba de Meta (opcional)', text(s, 'test_code', { maxlength: 40, autocomplete: 'off', placeholder: 'TEST12345' }), 'Lo da Meta en el Administrador de eventos › Eventos de prueba. Con él, las ventas aparecen ahí para revisar, pero no cuentan para tus anuncios. Bórralo cuando termines de probar.'),
      h('div', { class: 'row', style: 'gap:8px;margin:8px 0;flex-wrap:wrap' },
        h('button', { class: 'primary', onclick: save }, 'Guardar'),
        h('button', { onclick: prepare, disabled: !m.whatsapps.length }, 'Preparar Meta'),
        h('button', { onclick: runNow, disabled: !m.settings.enabled }, 'Mandar ahora')),
      h('p', { class: 'small muted' }, '«Preparar Meta» liga tu WhatsApp con el lugar de Meta donde llegan las ventas; se hace una vez. Si Meta lo rechaza, revisa que tu negocio esté verificado en Meta Business.'),
      h('p', {}, `Mandadas: ${count(c.enviada)} · por mandar: ${count(c.pendiente)} · no se pudo: ${count(c.fallida)} · no se mandan: ${count(c.omitida)}`),
      m.recent.length ? h('div', { class: 'table-scroll' }, h('table', {},
        h('caption', { class: 'sr-only' }, 'Últimas ventas mandadas a Meta'),
        h('thead', {}, h('tr', {}, ['Anuncio', 'Venta', 'Cuándo', 'Estado'].map((t, i) => h('th', { scope: 'col', class: i === 1 ? 'num' : '' }, t)))),
        h('tbody', {}, m.recent.map((x) => {
          const [color, label] = SALE_STATUS[x.status] || ['', x.status];
          return h('tr', {},
            h('td', {}, x.ad_name),
            h('td', { class: 'num' }, Number(x.value) > 0 ? money(Number(x.value), x.currency || 'MXN') : '—'),
            h('td', {}, fmtDate(x.won_at)),
            h('td', {}, h('span', { class: `badge ${color}` }, label), x.test ? h('span', { class: 'small muted' }, ' · de prueba') : null,
              x.last_error && x.status !== 'enviada' ? h('div', { class: 'small muted' }, x.last_error) : null));
        })))) : h('p', { class: 'muted' }, m.settings.enabled ? 'Todavía no hay ventas de chats que llegaron por anuncios desde que lo encendiste.' : 'Enciéndelo para empezar a mandar tus ventas.'));
  };
  draw(initial);
  return section;
}

const MCP_STATUS = { active: ['green', 'Conectada'], expired: ['red', 'Token vencido'], error: ['orange', 'Con problemas'] };

/** Conexión directa al servidor oficial de Meta Ads MCP (https://mcp.facebook.com/ads). */
function metaMcpBox(initial) {
  const section = h('section', { class: 'card', 'aria-labelledby': 'ads-meta-mcp-title' });
  const draw = (m) => {
    const conn = m.connection;
    if (!conn) {
      const form = { access_token: '', default_ad_account_id: '', server_url: m.default_url || 'https://mcp.facebook.com/ads', allow_writes: true };
      const startOAuth = async () => {
        const r = await run(() => api('POST', withAcct('/api/ads/meta-mcp/oauth/start'), { read_only: false }));
        if (r?.url) location.href = r.url;
      };
      const connectToken = async () => {
        if (!form.access_token.trim()) { toast('Pega el Access Token de Meta para conectar.'); return; }
        const r = await run(() => api('POST', withAcct('/api/ads/meta-mcp/token'), {
          access_token: form.access_token.trim(),
          default_ad_account_id: form.default_ad_account_id.trim() || undefined,
          server_url: form.server_url.trim() || undefined,
          allow_writes: !!form.allow_writes,
        }));
        if (!r) return;
        toast(`Meta Ads MCP conectado (${count(r.connection?.tools_count || 0)} herramientas)`);
        draw(r);
      };
      fill(section,
        h('h2', { id: 'ads-meta-mcp-title' }, 'Meta Ads MCP (oficial)'),
        h('p', { class: 'small muted' }, 'Conecta tu cuenta publicitaria directo con el servidor oficial de Meta Ads MCP para que el Copiloto y el Equipo de agentes usen todas las herramientas de Meta Ads: campañas, conjuntos, anuncios, creativos, audiencias, catálogos, píxeles, pruebas A/B y reportes.'),
        m.oauth_available ? h('div', { class: 'row', style: 'gap:8px;margin:8px 0;flex-wrap:wrap' },
          h('button', { class: 'primary', onclick: startOAuth }, 'Conectar con Facebook (Meta MCP)')) : null,
        h('details', { open: !m.oauth_available },
          h('summary', { class: 'small muted', style: 'cursor:pointer;margin:6px 0' }, 'Conectar con Access Token de Meta (User o Employee System User)'),
          field('Access Token de Meta', text(form, 'access_token', { type: 'password', autocomplete: 'off', placeholder: 'EAA…' }), 'Debe incluir ads_mcp_management y ads_read (y ads_management para crear borradores o editar).'),
          field('Cuenta publicitaria por defecto (opcional)', text(form, 'default_ad_account_id', { maxlength: 40, placeholder: 'act_123456789' }), 'Si tu token tiene acceso a varias cuentas, aquí eliges la principal.'),
          check(form, 'allow_writes', 'Permitir borradores y cambios por agentes (gasto y borrados siempre piden tu aprobación)'),
          h('div', { class: 'row', style: 'gap:8px;margin-top:8px' },
            h('button', { class: 'primary', onclick: connectToken }, 'Conectar Meta Ads MCP'))));
      return;
    }

    const s = {
      default_ad_account_id: conn.default_ad_account_id || '',
      allow_writes: !!conn.allow_writes,
      allow_activate: !!conn.allow_activate,
    };
    const [badgeColor, badgeLabel] = MCP_STATUS[conn.status] || ['', conn.status];
    const save = async () => {
      const r = await run(() => api('PUT', withAcct('/api/ads/meta-mcp/settings'), {
        default_ad_account_id: s.default_ad_account_id.trim(),
        allow_writes: !!s.allow_writes,
        allow_activate: !!s.allow_writes && !!s.allow_activate,
      }));
      if (!r) return;
      toast('Ajustes de Meta Ads MCP guardados');
      draw(r);
    };
    const sync = async () => {
      const r = await run(() => api('POST', withAcct('/api/ads/meta-mcp/sync')));
      if (!r) return;
      toast(`Herramientas actualizadas: ${count(r.connection?.tools_count || 0)}`);
      draw(r);
    };
    const disconnect = async () => {
      if (!(await confirmAction({ title: 'Desconectar Meta Ads MCP', message: 'El Copiloto y el Equipo dejarán de acceder al servidor MCP de Meta en este perfil. Puedes volver a conectarlo cuando quieras.', confirmLabel: 'Desconectar' }))) return;
      const r = await run(() => api('POST', withAcct('/api/ads/meta-mcp/disconnect')));
      if (!r) return;
      toast('Meta Ads MCP desconectado');
      draw({ ...m, connected: false, connection: null, categories: [], recent_calls: [] });
    };
    const acctControl = conn.ad_accounts?.length
      ? (() => {
        const sel = h('select', { 'aria-label': 'Cuenta publicitaria por defecto de Meta MCP', onchange: () => { s.default_ad_account_id = sel.value; } },
          h('option', { value: '' }, 'Elegir al momento'),
          conn.ad_accounts.map((a) => h('option', { value: a.id, selected: a.id === s.default_ad_account_id }, `${a.name || a.id} (${a.id}${a.currency ? ` · ${a.currency}` : ''})`)));
        return sel;
      })()
      : text(s, 'default_ad_account_id', { maxlength: 40, placeholder: 'act_123456789' });

    fill(section,
      h('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap' },
        h('h2', { id: 'ads-meta-mcp-title', style: 'margin:0' }, 'Meta Ads MCP (oficial)'),
        h('span', { class: `badge ${badgeColor}` }, badgeLabel)),
      h('p', { class: 'small muted' }, `${conn.server_url} · ${conn.auth_mode === 'oauth' ? 'OAuth de Facebook' : 'Access Token'} · ${count(conn.tools_count)} herramientas (${count(conn.read_tools_count)} consulta · ${count(conn.write_tools_count)} cambio)${conn.tools_synced_at ? ` · actualizado ${ago(conn.tools_synced_at)}` : ''}`),
      conn.last_error ? h('p', { class: 'banner warn' }, conn.last_error) : null,
      m.categories?.length ? h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;margin:6px 0' },
        m.categories.map((c) => h('span', { class: 'badge' }, `${c.label}: ${count(c.total)}`))) : null,
      field('Cuenta publicitaria por defecto', acctControl, conn.ad_accounts?.length ? `${count(conn.ad_accounts.length)} cuenta(s) detectada(s) en Meta Ads MCP.` : 'Identificador de cuenta publicitaria (act_…).'),
      check(s, 'allow_writes', 'Permitir borradores y cambios por agentes (campañas en pausa, conjuntos, anuncios, creativos, audiencias, catálogos y píxeles)'),
      check(s, 'allow_activate', 'Permitir proponer activación de gasto y promocionar publicaciones (siempre requiere tu confirmación en el panel)'),
      h('div', { class: 'row', style: 'gap:8px;margin:10px 0;flex-wrap:wrap' },
        h('button', { class: 'primary', onclick: save }, 'Guardar ajustes MCP'),
        h('button', { onclick: sync }, 'Actualizar herramientas'),
        h('button', { class: 'danger', onclick: disconnect }, 'Desconectar Meta MCP')),
      m.recent_calls?.length ? h('details', {},
        h('summary', { class: 'small muted', style: 'cursor:pointer' }, `Últimas llamadas a Meta Ads MCP (${count(m.recent_calls.length)})`),
        h('div', { class: 'table-scroll', style: 'margin-top:6px' }, h('table', {},
          h('caption', { class: 'sr-only' }, 'Últimas llamadas a Meta Ads MCP'),
          h('thead', {}, h('tr', {}, ['Herramienta', 'Tipo', 'Estado', 'Cuándo'].map((t) => h('th', { scope: 'col' }, t)))),
          h('tbody', {}, m.recent_calls.map((x) => h('tr', {},
            h('td', {}, x.tool_name),
            h('td', {}, x.risk),
            h('td', {}, h('span', { class: `badge ${x.ok ? 'green' : 'red'}` }, x.ok ? 'OK' : 'Error'), x.error ? h('div', { class: 'small muted' }, x.error) : null),
            h('td', {}, fmtDate(x.created_at)))))))) : null);
  };
  draw(initial);
  return section;
}
