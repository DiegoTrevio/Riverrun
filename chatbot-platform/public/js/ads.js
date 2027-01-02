import { ago, api, area, ask, confirmAction, field, fill, fmtDate, h, LOCALE, num, poll, run, select, state, text, toast } from './core.js';
import { icon, networkIcon } from './icons.js';
import { render } from './main.js';
import { copilotAvailable, isSuper, withAcct } from './session.js';
import { adsSetupNotice } from './module-setup.js';
import { needAccount } from './admin.js';
import { AD_DESTINATIONS, adButton, adDefaults, COUNTRY_CHOICES, countryChoice, daysUntil, destinationOf, monthlySpend, SPECIAL_CATEGORIES, WEB_BUTTONS, webLink } from './campaign-steps.js';

const askCopilot = (prompt) => import('./copilot.js').then((m) => m.openCopilotWithPrompt(prompt)).catch(() => false);

/**
 * Anuncios: panel visual de campañas, Meta Ads MCP, anuncios pagados con vista previa en vivo,
 * revisor de campañas y ventas a Meta. Cada red conserva su moneda sin mezclarlas.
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
const ICON_OF = { meta: 'facebook', tiktok: 'tiktok', linkedin: 'linkedin', pinterest: 'pinterest', x: 'twitter', reddit: 'reddit' };
const MCP_CAT_ICON = {
  reportes: 'bar-chart', cuentas: 'briefcase', campanas: 'layers', creativos: 'sparkles',
  audiencias: 'contacts', catalogos: 'tag', pixeles: 'cpu', experimentos: 'test', diagnostico: 'wrench',
};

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

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'style') el.style.cssText = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

const shortDay = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const longDay = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
const niceMax = (v) => {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
};

let adsTip = null;
function showAdsTip(x, y, nodes) {
  if (!adsTip) {
    adsTip = h('div', { class: 'stats-tip', role: 'tooltip', hidden: true });
    document.body.append(adsTip);
  }
  adsTip.replaceChildren(...nodes);
  adsTip.hidden = false;
  const w = adsTip.offsetWidth;
  const left = x + 14 + w > window.innerWidth ? x - w - 14 : x + 14;
  adsTip.style.left = `${Math.max(8, left)}px`;
  adsTip.style.top = `${Math.max(8, y - 12)}px`;
}
function hideAdsTip() {
  if (adsTip) adsTip.hidden = true;
}

/** Pestaña recordada dentro de #/anuncios al recargar datos tras una acción. */
let savedAdsTab = '';
/** Vistas previas locales de archivos subidos durante la sesión (sin depender del motor creativo). */
const localAssetUrls = new Map();

/** Casilla estilizada como tarjeta visual clicable (100 % accesible por teclado y lector de pantalla). */
function permCard(obj, key, title, desc, icoName) {
  const input = h('input', { type: 'checkbox', checked: !!obj[key], onchange: (e) => (obj[key] = e.target.checked) });
  return h('label', { class: 'perm-card' },
    input,
    h('span', { class: 'perm-card-body' },
      h('span', { class: 'perm-card-title' }, icoName ? icon(icoName, 15) : null, title),
      desc ? h('span', { class: 'perm-card-desc' }, desc) : null));
}

export async function viewAds(root, params = new URLSearchParams()) {
  const mcpCode = params.get('meta_mcp');
  const code = params.get('anuncios');
  const notice = adsSetupNotice(state.meta, { superadmin: isSuper() });
  if (notice && !state.meta?.meta_mcp_enabled) {
    root.append(
      h('h1', {}, 'Anuncios'),
      META_MCP_RETURN[mcpCode] ? h('p', { class: `banner ${mcpCode === 'ok' ? 'ok' : 'warn'}`, role: mcpCode === 'ok' ? 'status' : 'alert' }, META_MCP_RETURN[mcpCode]) : null,
      h('p', { class: 'banner warn' }, notice),
      isSuper() ? h('a', { class: 'btn primary', href: '#/sistema' }, 'Ir a Sistema') : null,
    );
    return;
  }
  if (needAccount(root)) {
    root.prepend(h('h1', {}, 'Anuncios'));
    return;
  }

  const [d, mcp] = await Promise.all([
    api('GET', withAcct('/api/ads')),
    state.meta?.meta_mcp_enabled ? api('GET', withAcct('/api/ads/meta-mcp')).catch(() => null) : Promise.resolve(null),
  ]);
  if (!root.isConnected) return;

  if (notice && !mcp?.connected && !d.connections.length) {
    root.append(
      h('h1', {}, 'Anuncios'),
      META_MCP_RETURN[mcpCode] ? h('p', { class: `banner ${mcpCode === 'ok' ? 'ok' : 'warn'}`, role: mcpCode === 'ok' ? 'status' : 'alert' }, META_MCP_RETURN[mcpCode]) : null,
      h('p', { class: 'banner warn' }, notice),
      isSuper() ? h('a', { class: 'btn primary', href: '#/sistema' }, 'Ir a Sistema') : null,
      mcp?.enabled ? metaMcpBox(mcp) : null,
    );
    return;
  }

  const activeCount = d.campaigns.filter((c) => c.status === 'active').length;
  const findingParts = [];
  if (d.connections.length) {
    findingParts.push(h('strong', {}, `${count(activeCount)} ${activeCount === 1 ? 'campaña activa' : 'campañas activas'}`));
    findingParts.push(` · últimos ${d.window_days} días · actualización cada hora`);
  } else {
    findingParts.push(`Las campañas de todas tus redes en un solo lugar. Las cifras son de los últimos ${d.window_days} días.`);
  }
  if (mcp?.connected) {
    findingParts.push(` · Meta Ads MCP activo (${count(mcp.connection?.tools_count || 0)} herramientas)`);
  }

  const headActions = h('div', { class: 'row' });
  root.append(
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', {}, 'Anuncios'),
        h('p', { class: 'finding' }, ...findingParts)),
      headActions),
    META_MCP_RETURN[mcpCode] ? h('p', { class: `banner ${mcpCode === 'ok' ? 'ok' : 'warn'}`, role: mcpCode === 'ok' ? 'status' : 'alert', style: 'margin-bottom:16px' }, META_MCP_RETURN[mcpCode]) : null,
    RETURN[code] ? h('p', { class: `banner ${code === 'ok' ? 'ok' : 'warn'}`, role: code === 'ok' ? 'status' : 'alert', style: 'margin-bottom:16px' }, RETURN[code], code === 'ok' ? [' ', h('a', { href: '#/campanas' }, 'Seguir con tu campaña')] : null) : null,
  );

  // Sin redes conectadas todavía: experiencia clara de bienvenida y conexión directa.
  if (!d.connections.length) {
    if (d.enabled) root.append(emptyConnectHero(d));
    if (mcp?.enabled) root.append(metaMcpBox(mcp));
    return;
  }

  // Cargar módulos complementarios en paralelo para que las pestañas abran al instante.
  const wa = d.enabled ? await api('GET', withAcct('/api/ads/whatsapp')).catch(() => null) : null;
  if (!root.isConnected) return;
  const hasMetaJudge = Boolean(mcp?.connected || wa?.ad_accounts?.length || wa?.drafts?.some((x) => x.status === 'launched' || x.status === 'paused'));
  const hasMetaSales = Boolean(d.enabled && (wa?.ad_accounts?.length || wa?.drafts?.some((x) => x.status === 'launched' || x.status === 'paused')));
  const [jd, ms] = await Promise.all([
    hasMetaJudge ? api('GET', withAcct('/api/ads/judge')).catch(() => null) : Promise.resolve(null),
    hasMetaSales ? api('GET', withAcct('/api/ads/meta-sales')).catch(() => null) : Promise.resolve(null),
  ]);
  if (!root.isConnected) return;

  const tabs = [
    { id: 'resumen', label: 'Resumen y campañas', ico: 'bar-chart', pill: activeCount ? count(activeCount) : null, pillTone: '' },
  ];
  if (mcp?.enabled) {
    tabs.push({
      id: 'mcp', label: 'Meta Ads MCP', ico: 'cpu',
      pill: mcp.connected ? count(mcp.connection?.tools_count || 0) : null,
      pillTone: mcp.connected ? 'ok' : '',
      dot: mcp.connected ? 'ok' : 'neutral',
    });
  }
  if (wa) {
    tabs.push({
      id: 'whatsapp', label: 'Crear anuncios', ico: 'megaphone',
      pill: wa.drafts?.length ? count(wa.drafts.length) : null, pillTone: '',
    });
  }
  if (jd || ms) {
    const verdictsToWatch = (jd?.results || []).filter((r) => ['pausar', 'revisar', 'vigilar'].includes(r.verdict)).length;
    tabs.push({
      id: 'revisor', label: 'Revisor y ventas', ico: 'target',
      pill: verdictsToWatch ? count(verdictsToWatch) : null,
      pillTone: verdictsToWatch ? 'warn' : '',
    });
  }

  const preselectAsset = params.get('asset') || '';
  const wantedTab = mcpCode ? 'mcp' : (preselectAsset ? 'whatsapp' : (params.get('tab') || savedAdsTab || 'resumen'));
  let currentTab = tabs.some((t) => t.id === wantedTab) ? wantedTab : 'resumen';
  savedAdsTab = currentTab;

  const tabBar = h('div', { class: 'view-tabs', role: 'tablist', 'aria-label': 'Secciones de anuncios' });
  const panelHost = h('div', { role: 'tabpanel' });

  let usedPreselect = false;
  /** Campos que la persona ya tocó; al guardar, cancelar o cambiar de pestaña salen de la pantalla. Los filtros del resumen no cuentan. */
  const touched = new Set();
  panelHost.addEventListener('input', (e) => { if (currentTab !== 'resumen') touched.add(e.target); });
  const writing = () => Boolean(panelHost.querySelector('.ad-studio') || document.querySelector('dialog[open]'))
    || [...touched].some((el) => el.isConnected)
    || (panelHost.contains(document.activeElement) && document.activeElement.matches('input, select, textarea'));
  const renderPanel = (tabId) => {
    currentTab = tabId;
    savedAdsTab = tabId;
    hideAdsTip();
    panelHost.id = `ads-panel-${tabId}`;
    panelHost.setAttribute('aria-labelledby', `ads-tab-${tabId}`);
    for (const btn of tabBar.querySelectorAll('[role="tab"]')) {
      const sel = btn.dataset.tab === tabId;
      btn.setAttribute('aria-selected', sel ? 'true' : 'false');
    }
    if (tabId === 'resumen') {
      fill(panelHost,
        kpiRow(d, activeCount),
        spendChartCard(d.series, d.window_days),
        alertsBox(d.alerts),
        campaignsBox(d.campaigns, d.campaigns_total),
        connectionsBox(d.connections, d));
    } else if (tabId === 'mcp' && mcp?.enabled) {
      fill(panelHost, metaMcpBox(mcp));
    } else if (tabId === 'whatsapp' && wa) {
      const assetId = !usedPreselect ? preselectAsset : '';
      usedPreselect = true;
      fill(panelHost, whatsappBox(wa, assetId));
    } else if (tabId === 'revisor') {
      fill(panelHost, jd ? judgeBox(jd) : null, ms ? metaSalesBox(ms) : null);
    }
  };

  /** La persona cambió de pestaña: la dirección lo recuerda, para que redibujar no la regrese a la del enlace con que entró. */
  const openTab = (tabId) => {
    history.replaceState(history.state, '', `#/anuncios?tab=${tabId}`);
    renderPanel(tabId);
  };

  // Desde «Campañas»: el formulario ya abierto.
  const openNew = params.get('nuevo') === '1';

  // Botón rápido en encabezado si hay una cuenta publicitaria lista para armar un anuncio.
  if (wa?.ad_accounts?.length) {
    headActions.append(h('button', {
      class: 'primary',
      onclick: () => {
        openTab('whatsapp');
        panelHost.querySelector('[data-wa-new]')?.click();
      },
    }, icon('plus', 16), 'Nuevo anuncio'));
  }

  if (tabs.length > 1) {
    for (const t of tabs) {
      tabBar.append(h('button', {
        type: 'button', role: 'tab', id: `ads-tab-${t.id}`, class: 'view-tab', 'data-tab': t.id,
        'aria-selected': t.id === currentTab ? 'true' : 'false',
        'aria-controls': `ads-panel-${t.id}`,
        onclick: () => openTab(t.id),
      },
      t.dot ? h('span', { class: `status-dot ${t.dot}`, 'aria-hidden': 'true' }) : icon(t.ico, 16),
      t.label,
      t.pill ? h('span', { class: `tab-pill ${t.pillTone || ''}` }, t.pill) : null));
    }
    root.append(tabBar);
  }
  root.append(panelHost);
  renderPanel(currentTab);
  if ((openNew || preselectAsset) && currentTab === 'whatsapp') {
    // Con una pieza elegida el formulario ya se abrió solo.
    if (!preselectAsset) panelHost.querySelector('[data-wa-new]')?.click();
    // Se abre una vez: al redibujar la pantalla no vuelve a salir en blanco.
    history.replaceState(history.state, '', '#/anuncios?tab=whatsapp');
  }

  // Al terminar de actualizarse una red se redibuja la pantalla, pero nunca encima de lo que la persona está escribiendo:
  // se espera a que guarde, cancele o cambie de pestaña.
  if (d.connections.some((c) => c.syncing)) {
    let synced = false;
    poll(async () => {
      if (!synced) synced = !(await api('GET', withAcct('/api/ads'))).connections.some((c) => c.syncing);
      if (synced && root.isConnected && !writing()) render();
    }, 5000, root);
  }
}

/** Fila de 5 KPIs ejecutivos con íconos y estado visual. */
function kpiRow(d, activeCount) {
  return h('div', { class: 'stats-kpis' },
    tile('Gasto de hoy', spendLines(d.spend.today), 'día en horario UTC', 'wallet'),
    tile('Últimos 7 días', spendLines(d.spend.week), 'acumulado semanal', 'trending-up'),
    tile(`Últimos ${d.window_days} días`, spendLines(d.spend.month), 'ventana activa', 'bar-chart'),
    tile('Campañas activas', count(activeCount), `de ${count(d.campaigns_total)} en total`, 'layers'),
    tile('Por revisar', count(d.alerts.length), d.alerts.length ? 'requiere atención abajo' : 'todo en orden', 'alert', d.alerts.length > 0));
}

function tile(label, value, sub, icoName, warn = false) {
  const lines = Array.isArray(value) ? value : [value];
  return h('div', { class: `card stats-tile ads-kpi${warn ? ' is-warn' : ''}` },
    h('div', { class: 'ads-kpi-head' },
      h('span', {}, label),
      icoName ? h('span', { class: 'ads-kpi-ico', 'aria-hidden': 'true' }, icon(icoName, 16)) : null),
    lines.map((v) => h('div', { class: 'stats-value', style: lines.length > 1 ? 'font-size:1.35em' : null }, v)),
    sub ? h('div', { class: 'small muted' }, sub) : null);
}

const spendLines = (m) => {
  const entries = Object.entries(m || {});
  return entries.length ? entries.map(([c, v]) => money(v, c)) : ['—'];
};

/** Gráfica interactiva SVG de gasto diario (usa d.series, sin mezclar monedas). */
function spendChartCard(series, windowDays) {
  if (!Array.isArray(series) || !series.length) return null;
  const sorted = [...series].sort((a, b) => String(a.day).localeCompare(String(b.day)));
  const currencies = [...new Set(sorted.flatMap((x) => Object.keys(x.spend || {})))];
  if (!currencies.length) return null;

  let activeCurrency = currencies[0];
  const card = h('section', { class: 'card ads-chart-card', 'aria-labelledby': 'ads-spend-chart-title' });

  const draw = () => {
    const pts = sorted.map((x) => ({ day: x.day, val: Number(x.spend?.[activeCurrency] || 0) }));
    const total = pts.reduce((a, b) => a + b.val, 0);
    const maxVal = Math.max(...pts.map((p) => p.val), 0);
    const peak = pts.reduce((best, p) => (p.val > best.val ? p : best), pts[0]);
    const avg = pts.length ? total / pts.length : 0;

    const W = 680;
    const H = 190;
    const padL = 64;
    const padR = 16;
    const padT = 16;
    const padB = 30;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const yMax = niceMax(maxVal);
    const axisMoney = (v) => {
      try {
        return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: activeCurrency, maximumFractionDigits: yMax >= 10 ? 0 : 2 }).format(v);
      } catch {
        return `${nf.format(Math.round(v))} ${activeCurrency}`.trim();
      }
    };

    const svg = svgEl('svg', {
      class: 'stats-chart', viewBox: `0 0 ${W} ${H}`, role: 'img',
      'aria-label': `Gasto diario en ${activeCurrency} durante los últimos ${windowDays} días`,
    });

    // Líneas guía horizontales (4 intervalos exactos: 0 %, 25 %, 50 %, 75 %, 100 %)
    for (let i = 0; i <= 4; i++) {
      const ratio = i / 4;
      const y = padT + innerH * (1 - ratio);
      svg.append(
        svgEl('line', { x1: padL, x2: W - padR, y1: y, y2: y, class: 'stats-gridline' }),
        svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', class: 'stats-axis' }, axisMoney(yMax * ratio)),
      );
    }

    const slot = innerW / Math.max(pts.length, 1);
    const barW = Math.max(4, Math.min(28, slot * 0.68));
    const step = Math.max(1, Math.ceil(pts.length / 7));

    pts.forEach((p, i) => {
      const cx = padL + slot * i + slot / 2;
      const barH = yMax > 0 ? Math.max(p.val > 0 ? 3 : 0, (p.val / yMax) * innerH) : 0;
      const y = padT + innerH - barH;
      const rect = svgEl('rect', {
        x: cx - barW / 2, y, width: barW, height: barH, class: 'ads-bar-rect', tabindex: 0,
      });
      const showTip = (clientX, clientY) => {
        rect.classList.add('is-hot');
        showAdsTip(clientX, clientY, [
          h('strong', { class: 'stats-tip-day' }, longDay(p.day)),
          h('div', { class: 'stats-tip-row' }, h('span', { class: 'muted' }, 'Gasto'), h('strong', {}, money(p.val, activeCurrency))),
        ]);
      };
      const clearTip = () => { rect.classList.remove('is-hot'); hideAdsTip(); };
      rect.addEventListener('pointerenter', (e) => showTip(e.clientX, e.clientY));
      rect.addEventListener('pointermove', (e) => showTip(e.clientX, e.clientY));
      rect.addEventListener('pointerleave', clearTip);
      rect.addEventListener('focus', () => {
        const r = rect.getBoundingClientRect();
        showTip(r.left + r.width / 2, r.top);
      });
      rect.addEventListener('blur', clearTip);
      svg.append(rect);

      if (i % step === 0 || i === pts.length - 1) {
        svg.append(svgEl('text', { x: cx, y: H - 8, 'text-anchor': 'middle', class: 'stats-axis' }, shortDay(p.day)));
      }
    });

    fill(card,
      h('div', { class: 'ads-chart-head' },
        h('div', {},
          h('h2', { id: 'ads-spend-chart-title', class: 'with-icon' }, icon('trending-up', 18), 'Ritmo de gasto diario'),
          h('div', { class: 'ads-chart-stats' },
            h('span', {}, 'Total: ', h('strong', {}, money(total, activeCurrency))),
            h('span', {}, 'Promedio/día: ', h('strong', {}, money(avg, activeCurrency))),
            peak?.val > 0 ? h('span', {}, 'Día más alto: ', h('strong', {}, `${shortDay(peak.day)} (${money(peak.val, activeCurrency)})`)) : null)),
        currencies.length > 1
          ? h('div', { class: 'ads-chart-currencies' },
            currencies.map((cur) => h('button', {
              type: 'button', class: 'filter-pill', 'aria-pressed': cur === activeCurrency ? 'true' : 'false',
              onclick: () => { activeCurrency = cur; draw(); },
            }, cur)))
          : null),
      svg);
  };
  draw();
  return card;
}

/** Pantalla limpia de bienvenida cuando no hay ninguna red publicitaria conectada. */
function emptyConnectHero(d) {
  return h('section', { class: 'ads-empty-hero', 'aria-labelledby': 'ads-connect-title' },
    h('div', {},
      h('h2', { id: 'ads-connect-title' }, 'Conecta tus anuncios en 1 minuto'),
      h('p', { class: 'muted', style: 'margin:0' }, 'Todavía no conectas tus anuncios. Elige una red y autoriza con la cuenta con la que pagas tus campañas para ver gasto, resultados y alertas en tiempo real.'),
      h('ul', { class: 'ads-empty-steps' },
        h('li', {}, h('span', { class: 'step-num' }, '1'), h('span', {}, h('strong', {}, 'Solo lectura al inicio: '), 'leemos tus campañas y cifras sin modificar nada.')),
        h('li', {}, h('span', { class: 'step-num' }, '2'), h('span', {}, h('strong', {}, 'Sin mezclar monedas: '), 'cada cuenta muestra su gasto exacto en su moneda.')),
        h('li', {}, h('span', { class: 'step-num' }, '3'), h('span', {}, h('strong', {}, 'Alertas claras: '), 'si Meta o Google rechazan un anuncio, te avisamos aquí.'))),
      h('p', { class: 'small muted', style: 'margin:14px 0 0' }, 'Meta, LinkedIn y Pinterest usan la autorización de la red que ya conectaste en Redes sociales; si falta algún permiso, te lo pedirá.')),
    connectBox(d, true));
}

/** Elegir una red y conectar su administrador de anuncios. */
function connectBox(d, compact = false) {
  const connected = new Set(d.connections.map((c) => c.network));
  const pick = h('select', { 'aria-label': 'Red de anuncios para conectar' },
    d.networks.map((n) => h('option', { value: n.id }, `${n.label}${connected.has(n.id) ? ' (ya conectada: agregar otra cuenta)' : ''}`)));
  const go = async () => {
    const r = await run(() => api('POST', withAcct('/api/ads/connect'), { network: pick.value }));
    if (!r) return;
    if (r.kind === 'connected') { location.hash = '#/anuncios?anuncios=ok'; render(); return; }
    if (r.authUrl) location.href = r.authUrl;
  };
  return h('section', { class: 'card', style: compact ? 'margin:0' : null, 'aria-labelledby': compact ? undefined : 'ads-connect-title' },
    compact ? h('h3', { style: 'margin-top:0' }, 'Elegir red publicitaria') : h('h2', { id: 'ads-connect-title', style: 'margin-top:0' }, 'Conectar anuncios'),
    h('p', { class: 'small muted' }, 'Inicia sesión en la red con la cuenta que administra tus anuncios. Por ahora solo leemos tus campañas y cifras: nada cambia en tus anuncios.'),
    h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, pick, h('button', { class: 'primary', onclick: go }, 'Conectar')),
    d.networks.some((n) => n.needs_social) ? h('p', { class: 'small muted', style: 'margin-bottom:0' }, 'Para X primero conecta tu cuenta de X en ', h('a', { href: '#/redes' }, 'Redes sociales'), '.') : null);
}

function alertsBox(alerts) {
  if (!alerts.length) return null;
  return h('section', { class: 'card ads-alerts-card', 'aria-labelledby': 'ads-alerts-title' },
    h('div', { class: 'row between' },
      h('h2', { id: 'ads-alerts-title', class: 'with-icon', style: 'margin:0' }, icon('alert', 18), 'Por revisar'),
      h('span', { class: 'badge warn' }, `${count(alerts.length)} ${alerts.length === 1 ? 'aviso' : 'avisos'}`)),
    h('ul', { class: 'ads-alert-list' }, alerts.map((a) => h('li', { class: 'ads-alert-item' },
      h('div', { class: 'ads-alert-main' },
        h('span', { class: a.severity === 'error' ? 'stats-warn' : 'muted' }, icon('alert', 16)),
        h('div', {},
          h('strong', {}, a.title), a.name ? ` · ${a.name}` : '',
          h('div', { class: 'small muted' }, a.network_label))),
      a.fix_url ? h('a', { class: 'btn small', href: a.fix_url, target: '_blank', rel: 'noopener noreferrer' }, 'Resolverlo en la red', icon('external', 13)) : null))));
}

function connectionsBox(connections, d) {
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
  return h('section', { class: 'card', 'aria-labelledby': 'ads-conn-title' },
    h('div', { class: 'row between', style: 'margin-bottom:8px' },
      h('h2', { id: 'ads-conn-title', style: 'margin:0' }, 'Redes conectadas'),
      h('span', { class: 'badge' }, `${count(connections.length)} ${connections.length === 1 ? 'cuenta' : 'cuentas'}`)),
    h('ul', { class: 'social-accounts' }, connections.map(row)),
    d?.enabled ? h('details', { style: 'margin-top:14px;padding-top:12px;border-top:1px solid var(--rule)' },
      h('summary', { class: 'small', style: 'font-weight:600;color:var(--accent-ink)' }, '+ Conectar otra cuenta de anuncios'),
      h('div', { style: 'margin-top:12px' }, connectBox(d, true))) : null);
}

/** Campañas de todas las redes, con buscador, filtros, ordenamiento y análisis con Copiloto. */
function campaignsBox(campaigns, total) {
  const filter = { network: '', status: 'active', q: '', sortBy: 'spend', sortDir: 'desc' };
  const body = h('div', {});
  const shownBadge = h('span', { class: 'badge' });
  const networks = [...new Map(campaigns.map((c) => [c.network, c.network_label])).entries()];
  const showCopilot = copilotAvailable();

  const sortMetric = (c, key) => {
    const m = c.metrics || {};
    if (key === 'spend') return Number(m.spend ?? -1);
    if (key === 'impressions') return Number(m.impressions ?? -1);
    if (key === 'clicks') return Number(m.clicks ?? -1);
    if (key === 'conversions') return Number(m.conversions ?? -1);
    if (key === 'cpa') return Number(m.costPerConversion ?? -1);
    return 0;
  };
  const toggleSort = (key) => {
    if (filter.sortBy === key) filter.sortDir = filter.sortDir === 'desc' ? 'asc' : 'desc';
    else { filter.sortBy = key; filter.sortDir = 'desc'; }
    draw();
  };
  const sortTh = (label, key) => {
    const active = filter.sortBy === key;
    const arrow = active ? (filter.sortDir === 'desc' ? ' ↓' : ' ↑') : '';
    return h('th', { scope: 'col', class: 'num', 'aria-sort': active ? (filter.sortDir === 'desc' ? 'descending' : 'ascending') : 'none' },
      h('button', { type: 'button', class: `sort-btn${active ? ' is-sorted' : ''}`, onclick: () => toggleSort(key) }, `${label}${arrow}`));
  };

  const draw = () => {
    const needle = filter.q.trim().toLowerCase();
    const list = campaigns
      .filter((c) => (!filter.network || c.network === filter.network)
        && (!filter.status || c.status === filter.status)
        && (!needle || (c.name || '').toLowerCase().includes(needle) || (c.ad_account || '').toLowerCase().includes(needle)))
      .sort((a, b) => {
        const diff = sortMetric(a, filter.sortBy) - sortMetric(b, filter.sortBy);
        return filter.sortDir === 'desc' ? -diff : diff;
      });
    shownBadge.textContent = `${count(list.length)} ${list.length === 1 ? 'campaña' : 'campañas'}`;
    if (!list.length) { fill(body, h('p', { class: 'muted' }, 'No hay campañas con ese filtro.')); return; }
    const budget = (c) => (c.budget ? `${money(c.budget.amount, c.currency)} ${c.budget.type === 'daily' ? 'al día' : 'en total'}` : '—');
    fill(body, h('div', { class: 'table-scroll' }, h('table', { class: 'ads-camp-table' },
      h('caption', { class: 'sr-only' }, 'Campañas de todas tus redes'),
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col' }, 'Campaña'),
        h('th', { scope: 'col' }, 'Red'),
        h('th', { scope: 'col' }, 'Estado'),
        h('th', { scope: 'col' }, 'Presupuesto'),
        sortTh('Gasto', 'spend'),
        sortTh('Impresiones', 'impressions'),
        sortTh('Clics', 'clicks'),
        sortTh('Resultados', 'conversions'),
        sortTh('Costo por resultado', 'cpa'),
        showCopilot ? h('th', { scope: 'col', class: 'num' }, 'Copiloto') : null)),
      h('tbody', {}, list.map((c) => {
        const [color, label] = STATUS[c.status] || ['', c.status || '—'];
        const m = c.metrics || {};
        const ctr = m.impressions > 0 && m.clicks != null ? `${((m.clicks / m.impressions) * 100).toFixed(2)} % CTR` : '';
        const analyze = () => askCopilot(`Analiza mi campaña «${c.name || 'Sin nombre'}» en ${c.network_label} (estado: ${label}, gasto: ${money(m.spend ?? 0, c.currency)}, impresiones: ${count(m.impressions)}, clics: ${count(m.clicks)}, resultados: ${m.conversions ?? 0}) y dime si conviene mantenerla, pausarla o escalarla.`);
        return h('tr', {},
          h('td', {},
            h('div', { class: 'ads-camp-name' },
              h('span', { class: 'ads-camp-ico', 'aria-hidden': 'true' }, ICON_OF[c.network] ? networkIcon(ICON_OF[c.network], 16) : icon('megaphone', 16)),
              h('div', {},
                h('strong', {}, c.name || 'Sin nombre'),
                c.ad_account ? h('div', { class: 'small muted' }, c.ad_account) : null))),
          h('td', {}, c.network_label),
          h('td', {}, h('span', { class: `badge ${color}` }, label),
            c.review_status === 'rejected' && c.status !== 'rejected' ? h('div', { class: 'small stats-warn' }, 'Tiene anuncios rechazados') : null),
          h('td', {}, budget(c)),
          h('td', { class: 'num' }, h('strong', {}, money(m.spend ?? null, c.currency))),
          h('td', { class: 'num' }, count(m.impressions)),
          h('td', { class: 'num' }, h('div', {}, h('div', {}, count(m.clicks)), ctr ? h('div', { class: 'small muted' }, ctr) : null)),
          h('td', { class: 'num' }, m.conversions === undefined ? '—' : nf.format(m.conversions)),
          h('td', { class: 'num' }, money(m.costPerConversion ?? null, c.currency)),
          showCopilot ? h('td', { class: 'row-action' }, h('button', { type: 'button', class: 'small ghost', onclick: analyze, title: 'Analizar con Copiloto' }, icon('wand', 14), 'Analizar')) : null);
      })))));
  };

  const select = (key, label, options) => h('select', { 'aria-label': label, onchange: (e) => { filter[key] = e.target.value; draw(); } },
    options.map(([v, t]) => h('option', { value: v, selected: filter[key] === v }, t)));
  const searchInput = h('input', {
    type: 'search', 'aria-label': 'Buscar campaña', placeholder: 'Buscar campaña…',
    oninput: (e) => { filter.q = e.target.value; draw(); },
  });

  draw();
  return h('section', { class: 'card', 'aria-labelledby': 'ads-camp-title' },
    h('div', { class: 'ads-camp-bar' },
      h('div', { class: 'row', style: 'gap:10px' },
        h('h2', { id: 'ads-camp-title', style: 'margin:0' }, 'Campañas'),
        shownBadge),
      h('div', { class: 'ads-camp-filters' },
        h('div', { class: 'ads-camp-search' }, icon('search', 15), searchInput),
        select('network', 'Red', [['', 'Todas las redes'], ...networks]),
        select('status', 'Estado', [['active', 'Activas'], ['paused', 'Pausadas'], ['', 'Todas']]))),
    body,
    total > campaigns.length ? h('p', { class: 'small muted', style: 'margin-bottom:0' }, `Se muestran las ${count(campaigns.length)} campañas con más gasto de ${count(total)}.`) : null,
    h('p', { class: 'small muted', style: 'margin-bottom:0' }, 'Cifras de cada red tal como las reporta. Cada red mide los resultados a su manera: compárala consigo misma.'));
}

/* ---------------- Anuncios pagados (a WhatsApp, Messenger, Instagram o una página web) ---------------- */

/** «31 de enero de 2027» para una fecha sin hora (AAAA-MM-DD). */
const fullDay = (day) => new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
/** La fecha de hoy en este equipo. */
const todayHere = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

const DRAFT = {
  draft: ['', 'Borrador'], checked: ['green', 'Revisado'], launching: ['orange', 'Lanzando…'], unconfirmed: ['orange', 'Sin confirmar'], launched: ['green', 'Publicado'],
  paused: ['', 'Pausado'], failed: ['red', 'No se publicó'],
};
const EDITABLE = new Set(['draft', 'checked', 'failed']);

function whatsappBox(w, preselectAsset = '') {
  const section = h('section', { class: 'card', 'aria-labelledby': 'ads-wa-title' });
  const list = h('div', {});
  const formBox = h('div', {});
  /** `keepForm`: solo la lista; el formulario abierto (quizá ya es otro) se queda como está. */
  const reload = async ({ keepForm = false } = {}) => {
    const n = await api('GET', withAcct('/api/ads/whatsapp'));
    w = n; drawList(); if (!keepForm) fill(formBox);
  };
  const drawList = () => fill(list, w.drafts.length
    ? h('ul', { class: 'social-accounts' }, w.drafts.map((d) => draftRow(d, w, reload, (draft) => fill(formBox, draftForm(w, draft, reload)))))
    : h('p', { class: 'muted' }, 'Todavía no armas ningún anuncio.'));
  drawList();
  const canBuild = w.ad_accounts.length > 0;
  if (canBuild && preselectAsset) {
    fill(formBox, draftForm(w, null, reload, preselectAsset));
  }
  section.append(
    h('div', { class: 'row between', style: 'margin-bottom:6px' },
      h('div', {},
        h('h2', { id: 'ads-wa-title', class: 'with-icon', style: 'margin:0' }, icon('megaphone', 20), 'Crear anuncios'),
        h('p', { class: 'small muted', style: 'margin:4px 0 0' }, 'Anuncios pagados en Facebook e Instagram que abren tu WhatsApp, Messenger o Instagram, o llevan a tu página web.')),
      canBuild ? h('button', { class: 'primary', 'data-wa-new': '1', onclick: () => fill(formBox, draftForm(w, null, reload)) }, icon('plus', 16), 'Armar anuncio') : null),
    h('div', { class: 'flow-stepper' },
      h('div', { class: 'flow-step' }, h('span', { class: 'flow-step-num' }, '1'), h('div', {}, h('strong', {}, 'Arma tu anuncio'), h('span', {}, 'Sube foto o video y mira cómo se verá en vivo.'))),
      h('div', { class: 'flow-step' }, h('span', { class: 'flow-step-num' }, '2'), h('div', {}, h('strong', {}, 'Meta lo revisa gratis'), h('span', {}, 'Validamos políticas y público sin gastar nada.'))),
      h('div', { class: 'flow-step' }, h('span', { class: 'flow-step-num' }, '3'), h('div', {}, h('strong', {}, 'Publica con tu tope'), h('span', {}, `Meta cobra a la tarjeta de tu cuenta publicitaria. Tope: ${count(w.max_daily_budget)} al día.`)))),
    w.launch_enabled ? null
      : h('p', { class: 'banner warn', style: 'margin-top:0' }, 'Publicar está apagado en esta instalación: puedes armar y revisar anuncios, pero no publicarlos. El administrador lo enciende en Sistema › Publicar anuncios.'),
    !canBuild ? h('p', { class: 'small muted' }, 'Para armar uno, conecta arriba los anuncios de Meta con la cuenta que paga tus anuncios.') : null,
    formBox,
    list);
  return section;
}

/** El anuncio tal como lo verá la gente: se lee completo antes de pagarlo. Abierto cuando ya se puede publicar. */
function fullAd(d, w) {
  const asset = w.assets.find((a) => a.id === d.asset_id);
  const src = asset ? withAcct(asset.url || `/api/advertising/assets/${asset.id}/file`) : '';
  const part = (label, value) => (value ? h('p', { class: 'small', style: 'margin:6px 0 0' }, h('strong', {}, label), ' ', h('span', { class: 'review-text', translate: 'no' }, value)) : null);
  return h('details', { open: d.ready_to_launch, style: 'margin-top:6px' },
    h('summary', { class: 'small' }, 'Ver el anuncio completo'),
    !d.asset_id ? h('p', { class: 'small muted', style: 'margin:6px 0 0' }, 'Sin foto ni video')
      : !asset ? h('p', { class: 'small muted', style: 'margin:6px 0 0' }, 'La foto o el video de este anuncio ya no está: elige otro en «Editar».')
        : asset.kind === 'video' ? h('video', { class: 'review-media', src, controls: true, preload: 'metadata' })
          : h('img', { class: 'review-media', src, alt: 'Foto del anuncio', loading: 'lazy' }),
    part('Título:', d.headline), part('Texto:', d.body), part('Al tocarlo:', destinationOf(d).label), part('Página que se abre:', d.link_url), part('Botón:', adButton(d)), part('Mensaje de bienvenida:', d.welcome_text), d.welcome_text ? part('Lo que el cliente ya trae escrito:', d.prefill_text)
      : d.prefill_text ? h('p', { class: 'small stats-warn', style: 'margin:6px 0 0' }, 'El texto que el cliente ya trae escrito no saldrá: Meta lo pide junto con un mensaje de bienvenida.') : null);
}

function draftRow(d, w, reload, edit) {
  const [color, label] = DRAFT[d.status] || ['', d.status];
  const act = async (path, msg, body) => { if (await run(() => api('POST', withAcct(`/api/ads/whatsapp/${d.id}/${path}`), body), msg)) await reload(); };
  // Aunque falle se recarga: pudo quedar «sin confirmar» y ya no se debe publicar otra vez.
  const launch = async (msg, typed) => { await run(() => api('POST', withAcct(`/api/ads/whatsapp/${d.id}/launch`), { confirm_budget: Number(typed), version: d.version }), msg); await reload({ keepForm: true }); };
  const publish = async () => {
    const typed = await ask(`Para publicar «${d.name}», escribe el presupuesto diario (${money(d.daily_budget, d.currency)}). Meta lo cobra cada día a la tarjeta de tu cuenta publicitaria mientras el anuncio esté activo.`, '', { title: 'Publicar anuncio', accept: 'Publicar', type: 'number', required: true });
    if (typed === null) return;
    await launch('Publicado: Meta lo revisa y empieza a mostrarlo', typed);
  };
  const retry = async () => {
    const typed = await ask(`Antes busca «${d.name}» en el Administrador de anuncios de Meta: si ya está, elige «Sí se publicó». Si no lo encuentras, se repite la misma petición: si ya había salido, normalmente se recupera ese mismo anuncio; si no, se publica ahora y Meta lo cobra cada día. Escribe el presupuesto diario (${money(d.daily_budget, d.currency)}).`, '', { title: 'Volver a intentar', accept: 'Volver a intentar', type: 'number', required: true });
    if (typed !== null) await launch('El anuncio está publicado', typed);
  };
  const notPublished = async () => {
    if (!(await confirmAction(`¿Ya buscaste «${d.name}» en el Administrador de anuncios de Meta y no está? Si está y lo publicas otra vez, pagarás los dos.`, 'Ya revisé, no está'))) return;
    await act('resolve', 'Listo: revísalo y publícalo cuando quieras', { published: false });
  };
  const wasPublished = async () => {
    if (!(await confirmAction(`¿Viste «${d.name}» en el Administrador de anuncios de Meta? Quedará como publicado y se pausa desde ahí.`, 'Sí, está publicado'))) return;
    await act('resolve', 'Quedó como publicado', { published: true });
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
  // Un día de margen: el anuncio termina en la hora de la cuenta publicitaria, y mientras gaste se debe poder pausar.
  const ended = ['launched', 'paused'].includes(d.status) && !!d.ends_on && daysUntil(todayHere(), d.ends_on) > 2;
  return h('li', { class: 'social-account' },
    h('div', { class: 'social-account-head' },
      h('span', { class: 'net-icon' }, icon(destinationOf(d).icon, 26)),
      h('div', { class: 'social-account-name' },
        h('div', { class: 'social-account-title' }, h('strong', {}, d.name), h('span', { class: `badge ${ended ? '' : color}` }, ended ? 'Terminado' : label)),
        h('div', { class: 'small muted' }, destinationOf(d).label, d.ends_on ? [' · ', `Último día: ${fullDay(d.ends_on)}`] : null),
        h('div', { class: 'small muted' }, d.daily_budget == null ? `Meta no indica el presupuesto diario · ${audience}` : `${money(d.daily_budget, d.currency)} al día · ${audience}`),
        h('div', { class: 'small muted' }, d.headline ? `${d.headline} · ` : '', d.body.length > 90 ? `${d.body.slice(0, 90)}…` : d.body),
        editable || d.status === 'unconfirmed' ? fullAd(d, w) : null,
        (d.problems || []).map((p) => h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', p)),
        (d.warnings || []).map((p) => h('div', { class: 'small muted' }, icon('alert', 14), ' ', p)),
        d.error ? h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', d.error) : null,
        d.launched_at ? h('div', { class: 'small muted' }, `Publicado ${ago(d.launched_at)}`) : null),
      h('div', { class: 'social-account-actions' },
        editable ? h('button', { class: 'small', onclick: () => act('check', 'Meta lo revisó') }, 'Revisar') : null,
        d.ready_to_launch && w.launch_enabled ? h('button', { class: 'small primary', onclick: publish }, 'Publicar') : null,
        d.can_retry && w.launch_enabled ? h('button', { class: 'small primary', onclick: retry }, 'Volver a intentar') : null,
        d.status === 'unconfirmed' ? h('button', { class: 'small', onclick: wasPublished }, 'Sí se publicó') : null,
        d.status === 'unconfirmed' ? h('button', { class: 'small', onclick: notPublished }, 'No se publicó') : null,
        d.status === 'launched' && !ended && d.platform_campaign_id ? h('button', { class: 'small', onclick: pause }, 'Pausar') : null,
        d.status === 'paused' && !ended && w.launch_enabled ? h('button', { class: 'small', onclick: () => act('resume', 'Reanudado') }, 'Reanudar') : null,
        editable ? h('button', { class: 'small', onclick: () => edit(d) }, 'Editar') : null,
        editable ? h('button', { class: 'small', onclick: remove }, 'Borrar') : null)));
}

/** Estudio de creación de anuncios con vista previa visual en tiempo real y galería de miniaturas. */
function draftForm(w, draft, reload, preselectAsset = '') {
  const first = w.ad_accounts[0];
  const initialAsset = draft ? (draft.asset_id || '') : (preselectAsset && w.assets.some((a) => a.id === preselectAsset) ? preselectAsset : (w.assets[0]?.id || ''));
  const d = draft ? { ...draft, countries: (draft.countries || []).join(',') } : {
    account: `${first.connection_id}|${first.platform_id}`, asset_id: initialAsset, name: '', headline: '', body: '',
    ...adDefaults(first.currency, w.max_daily_budget), age_min: 18, age_max: 65, welcome_text: '', prefill_text: '',
    destination: 'whatsapp', link_url: '', cta: '', special_category: '', ends_on: '',
  };
  d.destination = d.destination || 'whatsapp';
  d.cta = d.cta || WEB_BUTTONS[0][0];
  d.ends_on = d.ends_on || '';
  if (draft) {
    d.account = `${draft.connection_id}|${draft.ad_account_id}`;
    // El nombre que salió del título lo sigue si el título cambia.
    if (draft.name === draft.headline) d.name = '';
  }
  /** La cuenta del borrador ya no está conectada: hay que elegir otra. */
  const accountGone = !w.ad_accounts.some((a) => `${a.connection_id}|${a.platform_id}` === d.account);
  if (accountGone) d.account = '';

  const previewHost = h('div', { class: 'wa-preview-wrap' });
  // Antes que cualquier campo: todos la usan para refrescar la vista previa.
  const liveInput = (el) => { el.addEventListener('input', drawPreview); return el; };
  const selectedAccount = () => w.ad_accounts.find((a) => `${a.connection_id}|${a.platform_id}` === d.account) || first;

  const drawPreview = () => {
    const acc = selectedAccount();
    const cur = acc?.currency || 'MXN';
    const bizName = state.me?.account?.name || acc?.display_name || 'Tu negocio';
    const asset = w.assets.find((a) => a.id === d.asset_id);
    const mediaBox = h('div', { class: 'wa-preview-media' });
    if (asset) {
      const localUrl = localAssetUrls.get(asset.id);
      const src = localUrl || withAcct(asset.url || `/api/advertising/assets/${asset.id}/file`);
      const fallback = () => fill(mediaBox, icon(asset.kind === 'video' ? 'video' : 'image', 28), h('span', {}, asset.name || (asset.kind === 'video' ? 'Video seleccionado' : 'Foto seleccionada')));
      if (asset.kind === 'video') {
        const vid = h('video', { src, controls: true, muted: true, playsinline: true });
        vid.onerror = fallback;
        mediaBox.append(vid);
      } else {
        const img = h('img', { src, alt: asset.name || 'Vista previa del anuncio' });
        img.onerror = fallback;
        mediaBox.append(img);
      }
    } else {
      mediaBox.append(icon('image', 28), h('span', {}, 'Elige o sube una foto o video'));
    }

    fill(previewHost,
      h('div', { class: 'wa-preview-label' }, icon('eye', 14), 'Vista previa en vivo'),
      h('div', { class: 'wa-preview-card' },
        h('div', { class: 'wa-preview-head' },
          h('span', { class: 'wa-preview-avatar', 'aria-hidden': 'true' }, bizName.slice(0, 2).toUpperCase()),
          h('div', { class: 'wa-preview-biz' },
            h('strong', {}, bizName),
            h('span', {}, 'Publicidad · Facebook e Instagram'))),
        h('div', { class: 'wa-preview-body' }, d.body?.trim() || 'Escribe el texto principal de tu anuncio para ver cómo lo leerán tus clientes…'),
        mediaBox,
        h('div', { class: 'wa-preview-cta' },
          h('div', { class: 'wa-preview-cta-text' },
            h('small', {}, d.destination === 'web' ? (webLink(d.link_url) ? new URL(webLink(d.link_url)).hostname : 'tu-pagina.com') : destinationOf(d).short),
            h('strong', {}, d.headline?.trim() || 'Tu título aquí')),
          h('span', { class: 'wa-preview-btn' }, icon(destinationOf(d).icon, 14), adButton(d))),
        h('div', { class: 'wa-preview-meta' },
          h('span', {}, `${money(Number(d.daily_budget) || 0, cur)} / día`),
          h('span', {}, `${(d.countries || 'MX').toUpperCase()} · ${d.special_category ? 18 : d.age_min}–${d.special_category ? 65 : d.age_max} años`))));
  };

  const accountPick = h('select', { onchange: (e) => { d.account = e.target.value; drawPreview(); } },
    accountGone ? h('option', { value: '', selected: true }, 'Elige una cuenta') : null,
    w.ad_accounts.map((a) => h('option', { value: `${a.connection_id}|${a.platform_id}`, selected: d.account === `${a.connection_id}|${a.platform_id}` },
      `${a.name || a.platform_id} (${a.currency || '—'}) · ${a.display_name || a.username || 'Meta'}`)));
  const assetLabel = (a, i) => (a.kind === 'video'
    ? (a.name ? `Video · ${a.name} · ${ago(a.created_at)}` : `Video ${i + 1} · ${a.format || ''} ${a.platform || ''} · ${ago(a.created_at)}`)
    : (a.name ? `Foto · ${a.name} · ${ago(a.created_at)}` : `Foto ${i + 1} · ${a.format || ''} ${a.platform || ''} · ${ago(a.created_at)}`)).trim();
  const assetPick = h('select', { onchange: (e) => pickAsset(e.target.value) });
  const assetGrid = h('div', { class: 'ad-asset-grid', role: 'group', 'aria-label': 'Piezas visuales disponibles' });

  // El texto de la pieza llena el título y el texto del anuncio, sin tocar lo que la persona ya escribió.
  const headlineInput = liveInput(text(d, 'headline', { maxlength: 60, placeholder: 'Cotiza hoy por WhatsApp' }));
  const bodyInput = liveInput(area(d, 'body', { maxlength: 1000, placeholder: 'Describe tu oferta clara y directa…' }));
  const fromPiece = { headline: '', body: '' };
  const useCopy = () => {
    const asset = w.assets.find((a) => a.id === d.asset_id);
    for (const [key, input] of [['headline', headlineInput], ['body', bodyInput]]) {
      if (d[key] !== fromPiece[key]) continue;
      d[key] = fromPiece[key] = asset?.[key] || '';
      input.value = d[key];
    }
  };

  const pickAsset = (id) => {
    d.asset_id = id;
    assetPick.value = id;
    useCopy();
    drawAssetsGrid();
    drawPreview();
  };

  const drawAssetsGrid = () => {
    if (!w.assets.length) { fill(assetGrid); assetGrid.hidden = true; return; }
    assetGrid.hidden = false;
    fill(assetGrid,
      h('button', { type: 'button', class: 'ad-asset-thumb', 'aria-pressed': !d.asset_id ? 'true' : 'false', onclick: () => pickAsset('') },
        h('span', { class: 'ad-asset-media' }, icon('x', 18)),
        h('span', { class: 'ad-asset-cap' }, 'Sin pieza')),
      w.assets.slice(0, 12).map((a, i) => {
        const media = h('span', { class: 'ad-asset-media' });
        const localUrl = localAssetUrls.get(a.id);
        const src = localUrl || withAcct(a.url || `/api/advertising/assets/${a.id}/file`);
        if (a.kind === 'video') {
          media.append(icon('video', 22));
        } else {
          const img = h('img', { src, alt: '', loading: 'lazy' });
          img.onerror = () => fill(media, icon('image', 22));
          media.append(img);
        }
        return h('button', { type: 'button', class: 'ad-asset-thumb', 'aria-pressed': d.asset_id === a.id ? 'true' : 'false', title: assetLabel(a, i), onclick: () => pickAsset(a.id) },
          media,
          h('span', { class: 'ad-asset-cap' }, a.name || (a.kind === 'video' ? `Video ${i + 1}` : `Foto ${i + 1}`)));
      }));
  };

  const fillAssets = () => {
    fill(assetPick,
      h('option', { value: '' }, 'Sin foto ni video'),
      w.assets.map((a, i) => h('option', { value: a.id, selected: d.asset_id === a.id }, assetLabel(a, i))));
    drawAssetsGrid();
  };
  fillAssets();

  const uploadFile = async (file) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    const uploaded = await run(() => api('POST', withAcct('/api/ads/whatsapp/assets'), fd, true), 'Pieza subida');
    if (!uploaded) return;
    try { localAssetUrls.set(uploaded.id, URL.createObjectURL(file)); } catch { /* noop */ }
    w.assets.unshift(uploaded);
    d.asset_id = uploaded.id;
    fillAssets();
    drawPreview();
  };

  const fileInput = h('input', {
    type: 'file', hidden: true, accept: 'image/jpeg,image/png,image/webp,video/mp4',
    onchange: async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      await uploadFile(file);
    },
  });

  const dropzone = h('div', {
    class: 'ad-dropzone',
    ondragover: (e) => { e.preventDefault(); dropzone.classList.add('is-drag'); },
    ondragleave: () => dropzone.classList.remove('is-drag'),
    ondrop: async (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-drag');
      await uploadFile(e.dataTransfer?.files?.[0]);
    },
  },
  icon('upload', 20),
  h('span', { class: 'small' }, 'Arrastra aquí una foto o video MP4, o usa el botón para elegir archivo'),
  h('button', { type: 'button', class: 'small', onclick: () => fileInput.click() }, icon('upload', 14), 'Subir foto o video'));

  const assetBox = h('div', {},
    dropzone,
    fileInput,
    assetGrid,
    h('div', { style: 'margin-top:8px' }, assetPick));

  /** Guarda el borrador y, con `check`, se lo manda a Meta a revisar (no crea nada ni gasta). */
  let savedId = draft?.id || '';
  const save = async (check) => {
    const missing = (el, message) => { el.focus(); toast(message, true); };
    if (check && !d.asset_id) return toast('Elige o sube una foto o un video', true);
    if (d.destination === 'web' && !webLink(d.link_url)) return missing(linkInput, 'Escribe la dirección de la página que se abre, por ejemplo https://tunegocio.com');
    if (d.ends_on && d.ends_on < todayHere()) return missing(endInput, 'El último día ya pasó: elige otro o déjalo vacío');
    if (!d.headline.trim()) return missing(headlineInput, 'Escribe el título del anuncio');
    if (!d.account) return missing(accountPick, 'Elige la cuenta publicitaria que paga el anuncio');
    if (!String(d.countries || '').trim()) return missing(otherCountries.querySelector('input'), 'Elige el país donde se muestra');
    const [connection_id, ad_account_id] = d.account.split('|');
    const body = {
      connection_id, ad_account_id, asset_id: d.asset_id || null, name: d.name.trim() || d.headline, headline: d.headline, body: d.body, daily_budget: d.daily_budget,
      countries: String(d.countries || '').split(/[\s,]+/).filter(Boolean).map((c) => c.toUpperCase()),
      age_min: d.age_min, age_max: d.age_max, welcome_text: d.welcome_text, prefill_text: d.prefill_text,
      destination: d.destination, link_url: d.destination === 'web' ? webLink(d.link_url) : '', cta: d.destination === 'web' ? d.cta : '', special_category: d.special_category, ends_on: d.ends_on || null,
    };
    for (const b of actions) b.disabled = true;
    try {
      const r = await run(() => api(savedId ? 'PUT' : 'POST', withAcct(savedId ? `/api/ads/whatsapp/${savedId}` : '/api/ads/whatsapp'), body), check ? undefined : 'Borrador guardado');
      if (!r) return;
      // Si la revisión falla, volver a intentarlo cambia este borrador en vez de crear otro.
      savedId = r.id;
      if (check) {
        status.textContent = w.assets.find((a) => a.id === d.asset_id)?.kind === 'video' ? 'Meta está recibiendo y revisando tu video; puede tardar un minuto…' : 'Meta está revisando tu anuncio…';
        const checked = await run(() => api('POST', withAcct(`/api/ads/whatsapp/${r.id}/check`)));
        // El borrador ya quedó guardado: se ve en la lista aunque Meta no haya contestado.
        if (!checked) { await reload({ keepForm: true }); return; }
        if (checked.ready_to_launch) toast(w.launch_enabled ? 'Meta lo aceptó: ya lo puedes publicar' : 'Meta lo aceptó. Podrás publicarlo cuando el administrador lo permita'); else toast('Meta pide un cambio: lo ves en tu anuncio', true);
      }
      await reload({ keepForm: true });
      studio.remove();
    } finally {
      status.textContent = '';
      for (const b of actions) b.disabled = false;
    }
  };

  // Países por nombre; el código de dos letras solo aparece con «Otros países».
  const otherCountries = field('Códigos de país', liveInput(text(d, 'countries', { placeholder: 'CO, PE' })), 'Dos letras por país, separados por coma.');
  const country = countryChoice(d.countries);
  otherCountries.hidden = country !== 'otros';
  const countryPick = h('select', { onchange: (e) => {
    const other = e.target.value === 'otros';
    d.countries = other ? '' : e.target.value;
    otherCountries.querySelector('input').value = d.countries;
    otherCountries.hidden = !other;
    drawPreview();
  } }, COUNTRY_CHOICES.map(([v, l]) => h('option', { value: v, selected: v === country }, l)));

  const monthly = h('p', { class: 'small muted', style: 'margin:-6px 0 14px' });
  const drawMonthly = () => {
    const cur = selectedAccount()?.currency || 'MXN';
    const days = d.ends_on ? daysUntil(d.ends_on, todayHere()) : 0;
    monthly.hidden = !(Number(d.daily_budget) > 0);
    monthly.textContent = days ? `Si lo publicas hoy, son unos ${money(Number(d.daily_budget) * days, cur)} en total. Lo pausas cuando quieras.`
      : `Si lo dejas encendido, son unos ${money(monthlySpend(d.daily_budget), cur)} al mes. Lo pausas cuando quieras.`;
  };
  const budgetInput = liveInput(num(d, 'daily_budget', { min: 1, step: 1 }));
  budgetInput.addEventListener('input', drawMonthly);
  accountPick.addEventListener('change', drawMonthly);
  drawMonthly();

  const endInput = text(d, 'ends_on', { type: 'date', min: todayHere() });
  endInput.addEventListener('input', drawMonthly);

  // Lo que cambia según a dónde lleva: la página y su botón, o el mensaje con que empieza el chat.
  const linkInput = liveInput(text(d, 'link_url', { type: 'url', inputmode: 'url', maxlength: 500, placeholder: 'https://tunegocio.com/promo' }));
  const webFields = h('div', {},
    field('Página que se abre', linkInput, 'La dirección completa. Revisa que abra bien en un celular.'),
    field('Texto del botón', select(d, 'cta', WEB_BUTTONS, () => drawPreview())));
  const chatFields = h('div', {},
    field('Mensaje de bienvenida (opcional)', area(d, 'welcome_text', { maxlength: 300 }), 'Lo que el cliente ve al abrir el chat.'),
    field('Texto que el cliente ya trae escrito', text(d, 'prefill_text', { maxlength: 160 }), 'Por ejemplo «Hola, quiero informes».'));
  const ageInputs = [liveInput(num(d, 'age_min', { min: 13, max: 65, 'aria-label': 'Edad mínima' })), liveInput(num(d, 'age_max', { min: 13, max: 65, 'aria-label': 'Edad máxima' }))];
  const ageNote = h('p', { class: 'small muted', style: 'margin:-6px 0 14px' }, 'Meta no deja elegir edades en anuncios de empleo, vivienda o crédito: se muestra de 18 a 65 años.');
  const drawByChoice = () => {
    webFields.hidden = d.destination !== 'web';
    chatFields.hidden = d.destination === 'web';
    headlineInput.placeholder = destinationOf(d).headline;
    for (const i of ageInputs) i.disabled = !!d.special_category;
    ageNote.hidden = !d.special_category;
    drawPreview();
  };

  const status = h('p', { class: 'small muted', role: 'status' });
  const actions = [h('button', { class: 'primary', onclick: () => save(true) }, 'Guardar y revisar'), h('button', { onclick: () => save(false) }, 'Guardar borrador')];

  if (!draft) useCopy();
  drawByChoice();
  const studio = h('div', { class: 'ad-studio' },
    h('div', { class: 'ad-studio-form' },
      h('h3', { style: 'margin-top:0' }, draft ? 'Editar anuncio' : 'Nuevo anuncio'),
      field('¿Qué pasa cuando alguien toca el anuncio?', select(d, 'destination', Object.entries(AD_DESTINATIONS).map(([k, x]) => [k, x.label]), drawByChoice)),
      webFields,
      field('Foto o video', assetBox, 'Elige una miniatura de Contenido/Publicidad o arrastra una foto (JPG, PNG, WEBP) o video MP4 de hasta 100 MB.'),
      field('Título', headlineInput),
      field('Texto del anuncio', bodyInput),
      field('Presupuesto diario', budgetInput, `Tope por anuncio: ${count(w.max_daily_budget)}.`),
      monthly,
      field('Último día (opcional)', endInput, 'El anuncio se apaga solo al terminar ese día. Vacío: sigue hasta que lo pauses.'),
      field('País donde se muestra', countryPick),
      otherCountries,
      field('¿Anuncias empleo, vivienda o crédito?', select(d, 'special_category', SPECIAL_CATEGORIES, drawByChoice), 'Meta obliga a decirlo; si no, puede rechazar el anuncio o bloquear tu cuenta.'),
      w.ad_accounts.length > 1 || accountGone ? field('Cuenta publicitaria de Meta', accountPick) : null,
      h('details', { style: 'margin-bottom:14px' },
        h('summary', { class: 'small', style: 'font-weight:600;color:var(--accent-ink)' }, 'Cambiar edades, mensaje inicial o nombre'),
        h('div', { style: 'margin-top:10px' },
          field('Edades', h('div', { class: 'ad-studio-grid2' }, ...ageInputs)),
          ageNote,
          chatFields,
          field('Nombre interno', text(d, 'name', { maxlength: 120, placeholder: 'Promo verano' }), 'Solo lo ves tú. Si lo dejas vacío, se usa el título.'))),
      h('p', { class: 'small muted' }, 'Meta lo revisa sin cobrarte. Después tú decides si se publica.'),
      h('div', { class: 'row', style: 'gap:8px' }, ...actions, h('button', { onclick: () => studio.remove() }, 'Cancelar')),
      status),
    previewHost);
  return studio;
}

/* ---------------- Revisor de campañas ---------------- */

const VERDICT = {
  esperar: ['', 'Esperar'], seguir: ['green', 'Seguir'], vigilar: ['orange', 'Vigilar'], pausar: ['red', 'Pausar'],
  escalar: ['green', 'Más presupuesto'], revisar: ['red', 'Revisar en Meta'],
};
const JUDGE_ACTION = { paused: 'El revisor la pausó', pause_failed: 'No se pudo pausar', suggested: 'Sugerencia: lo decides tú' };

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
      h('div', { class: 'row between', style: 'margin-bottom:8px' },
        h('div', {},
          h('h2', { id: 'ads-judge-title', class: 'with-icon', style: 'margin:0' }, icon('target', 18), 'Revisor de campañas'),
          h('p', { class: 'small muted', style: 'margin:4px 0 0' }, 'Compara cada hora el costo por chat y por venta de tus anuncios contra tus metas.')),
        h('span', { class: `badge ${j.settings.enabled ? 'green' : ''}` }, j.settings.enabled ? 'Revisando cada hora' : 'Apagado')),
      j.settings.target_cost_per_chat ? null : h('p', { class: 'banner warn' }, 'Escribe tu meta de costo por chat: sin ella el revisor solo espera.'),
      h('div', { class: 'judge-targets-grid' },
        field('Meta de costo por chat', num(s, 'target_cost_per_chat', { min: 0, step: 0.01, nullable: true }), 'Máximo por chat (moneda de la cuenta).'),
        field('Meta de costo por venta (opcional)', num(s, 'target_cost_per_sale', { min: 0, step: 0.01, nullable: true }), 'Oportunidades ganadas en tu embudo.'),
        field('Días mínimos antes de decidir', num(s, 'min_days', { min: 1, max: 30 }), 'Tiempo de aprendizaje en Meta.'),
        field('Impresiones mínimas', num(s, 'min_impressions', { min: 0, max: 1000000 }), 'Base mínima para evaluar.')),
      h('div', { class: 'perm-cards' },
        permCard(s, 'enabled', 'Revisar cada hora', 'Evalúa automáticamente tus anuncios activos y guarda el veredicto.', 'clock'),
        permCard(s, 'auto_pause', 'Pausar solo las campañas que no cumplen', 'Detiene campañas que exceden tu meta. Nunca reanuda ni sube presupuesto sin ti.', 'shield-check')),
      h('div', { class: 'row', style: 'gap:8px;margin:10px 0 16px' },
        h('button', { class: 'primary', onclick: save }, 'Guardar metas'),
        h('button', { onclick: runNow }, icon('refresh', 15), 'Revisar ahora')),
      judgeResults(j.results, j.settings.target_cost_per_chat),
      judgeHistory(j.judgments),
      h('details', { style: 'margin-top:12px' },
        h('summary', { class: 'small muted' }, 'Ver reglas de decisión automática'),
        h('p', { class: 'small muted', style: 'margin:8px 0 0' }, `Con cifras de Meta de más de ${count(j.rules.stale_hours)} horas no se decide; se pausa si cada chat o cada venta cuesta más de ${nf.format(j.rules.tolerance)} veces tu meta (o si gastó 3 veces la meta sin chats); se sugiere ${Math.round(j.rules.scale_step * 100)} % más presupuesto si cada chat cuesta ${Math.round(j.rules.scale_at * 100)} % de la meta o menos con al menos ${count(j.rules.scale_min_chats)} chats.`)));
  };
  draw(initial);
  return section;
}

function judgeResults(results, targetChat) {
  if (!results.length) return h('p', { class: 'muted' }, 'Todavía no hay anuncios publicados que abran un chat. Los que llevan a una página web se ven en el resumen, por sus clics.');
  return h('div', { class: 'table-scroll' }, h('table', {},
    h('caption', { class: 'sr-only' }, 'Revisión de cada anuncio que abre un chat'),
    h('thead', {}, h('tr', {}, ['Anuncio', 'Gasto', 'Chats', 'Costo por chat', 'Ventas', 'Veredicto', '¿Por qué?']
      .map((t, i) => h('th', { scope: 'col', class: i > 0 && i < 5 ? 'num' : '' }, t)))),
    h('tbody', {}, results.map((r) => {
      const [color, label] = VERDICT[r.verdict] || ['', r.verdict];
      const ratio = targetChat && r.cost_per_chat != null ? Math.min(100, Math.round((r.cost_per_chat / (targetChat * 1.5)) * 100)) : null;
      const barTone = targetChat && r.cost_per_chat != null ? (r.cost_per_chat <= targetChat ? 'ok' : r.cost_per_chat <= targetChat * 1.3 ? 'warn' : 'danger') : '';
      return h('tr', {},
        h('td', {}, h('strong', {}, r.name), h('div', { class: 'small muted' }, r.status === 'paused' ? 'Pausado (el revisor no lo reanuda)' : `${count(r.days)} días publicado`)),
        h('td', { class: 'num' }, money(r.spend, r.currency)),
        h('td', { class: 'num' }, count(r.chats)),
        h('td', { class: 'num' },
          h('div', {}, money(r.cost_per_chat, r.currency)),
          ratio !== null ? h('div', { class: 'mini-bar', title: `Meta: ${money(targetChat, r.currency)}` }, h('span', { class: `mini-bar-fill ${barTone}`, style: `width:${ratio}%` })) : null),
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
      h('div', { class: 'row between', style: 'margin-bottom:8px' },
        h('div', {},
          h('h2', { id: 'ads-meta-sales-title', class: 'with-icon', style: 'margin:0' }, icon('trending-up', 18), 'Ventas a Meta'),
          h('p', { class: 'small muted', style: 'margin:4px 0 0' }, 'Avisa a Meta cuando un chat de anuncio termina en venta para optimizar tus campañas hacia compradores reales.')),
        h('span', { class: `badge ${m.settings.enabled ? 'green' : ''}` }, m.settings.enabled ? 'Activo' : 'Apagado')),
      m.whatsapps.length ? null : h('p', { class: 'banner warn' }, 'Solo funciona con WhatsApp conectado por la API oficial (Canales › Redes sociales › WhatsApp Business). Con WhatsApp por código QR, Meta no recibe ventas.'),
      h('div', { class: 'sales-counters' },
        h('div', { class: 'sales-counter' }, h('span', {}, 'Mandadas'), h('strong', {}, count(c.enviada))),
        h('div', { class: 'sales-counter' }, h('span', {}, 'Por mandar'), h('strong', {}, count(c.pendiente))),
        h('div', { class: 'sales-counter' }, h('span', {}, 'No se pudo'), h('strong', {}, count(c.fallida))),
        h('div', { class: 'sales-counter' }, h('span', {}, 'No se mandan'), h('strong', {}, count(c.omitida)))),
      h('div', { class: 'perm-cards' },
        permCard(s, 'enabled', 'Mandar mis ventas a Meta', 'Meta recibe solo compra, monto y moneda ligados al clic; nunca el nombre, teléfono ni mensajes del cliente.', 'shield-check')),
      field('Código de prueba de Meta (opcional)', text(s, 'test_code', { maxlength: 40, autocomplete: 'off', placeholder: 'TEST12345' }), 'Bórralo cuando termines de probar en el Administrador de eventos.'),
      h('div', { class: 'row', style: 'gap:8px;margin:8px 0 14px;flex-wrap:wrap' },
        h('button', { class: 'primary', onclick: save }, 'Guardar'),
        h('button', { onclick: prepare, disabled: !m.whatsapps.length }, 'Preparar Meta'),
        h('button', { onclick: runNow, disabled: !m.settings.enabled }, 'Mandar ahora')),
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

/* ---------------- Meta Ads MCP (servidor oficial https://mcp.facebook.com/ads) ---------------- */

const MCP_STATUS = { active: ['green', 'Conectada'], expired: ['red', 'Token vencido'], error: ['orange', 'Con problemas'] };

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
        render();
      };
      fill(section,
        h('div', { class: 'mcp-head' },
          h('div', { class: 'mcp-head-title' },
            h('span', { class: 'mcp-logo-badge', 'aria-hidden': 'true' }, icon('cpu', 22)),
            h('div', {},
              h('h2', { id: 'ads-meta-mcp-title', style: 'margin:0' }, 'Meta Ads MCP (oficial)'),
              h('p', { class: 'small muted', style: 'margin:2px 0 0' }, 'Conexión directa con el servidor oficial de Meta Ads para el Copiloto y el Equipo de agentes.'))),
          h('span', { class: 'badge' }, 'Sin conectar')),
        h('div', { class: 'mcp-features-grid' },
          h('div', { class: 'mcp-feature' }, icon('bar-chart', 18), h('div', {}, h('strong', {}, 'Lectura y métricas reales'), h('span', {}, 'Campañas, conjuntos, anuncios, gasto y desgloses directo desde Meta.'))),
          h('div', { class: 'mcp-feature' }, icon('sparkles', 18), h('div', {}, h('strong', {}, 'Borradores completos'), h('span', {}, 'Creativos, audiencias, catálogos, píxeles y pruebas A/B en pausa.'))),
          h('div', { class: 'mcp-feature' }, icon('shield-check', 18), h('div', {}, h('strong', {}, 'Aprobación obligatoria'), h('span', {}, 'Activar gasto o borrar siempre pide tu confirmación en el panel.')))),
        m.oauth_available ? h('div', { class: 'row', style: 'gap:8px;margin:0 0 14px;flex-wrap:wrap' },
          h('button', { class: 'primary', onclick: startOAuth }, networkIcon('facebook', 16), 'Conectar con Facebook (Meta MCP)')) : null,
        h('details', { open: !m.oauth_available },
          h('summary', { class: 'small', style: 'cursor:pointer;margin:4px 0 10px;font-weight:600;color:var(--accent-ink)' }, 'Conectar con Access Token de Meta (User o Employee System User)'),
          h('div', { style: 'padding-top:6px' },
            field('Access Token de Meta', text(form, 'access_token', { type: 'password', autocomplete: 'off', placeholder: 'EAA…' }), 'Debe incluir ads_mcp_management y ads_read (y ads_management para crear borradores o editar).'),
            field('Cuenta publicitaria por defecto (opcional)', text(form, 'default_ad_account_id', { maxlength: 40, placeholder: 'act_123456789' }), 'Si tu token tiene acceso a varias cuentas, aquí eliges la principal.'),
            h('div', { class: 'perm-cards' },
              permCard(form, 'allow_writes', 'Permitir borradores y cambios por agentes', 'Campañas en pausa, conjuntos, anuncios y creativos. Gasto y borrados siempre piden tu aprobación.', 'shield-check')),
            h('div', { class: 'row', style: 'gap:8px;margin-top:8px' },
              h('button', { class: 'primary', onclick: connectToken }, 'Conectar Meta Ads MCP')))));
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
      render();
    };
    const disconnect = async () => {
      if (!(await confirmAction('¿Desconectar Meta Ads MCP? El Copiloto y el Equipo dejarán de acceder al servidor MCP de Meta en este perfil. Puedes volver a conectarlo cuando quieras.', 'Desconectar'))) return;
      const r = await run(() => api('POST', withAcct('/api/ads/meta-mcp/disconnect')));
      if (!r) return;
      toast('Meta Ads MCP desconectado');
      render();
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
      h('div', { class: 'mcp-head' },
        h('div', { class: 'mcp-head-title' },
          h('span', { class: 'mcp-logo-badge', 'aria-hidden': 'true' }, icon('cpu', 22)),
          h('div', {},
            h('h2', { id: 'ads-meta-mcp-title', style: 'margin:0' }, 'Meta Ads MCP (oficial)'),
            h('p', { class: 'small muted', style: 'margin:2px 0 0' }, conn.server_url))),
        h('span', { class: `badge ${badgeColor}` }, badgeLabel)),
      h('div', { class: 'mcp-meta-chips' },
        h('span', { class: 'mcp-meta-chip' }, icon('key', 13), 'Acceso: ', h('strong', {}, conn.auth_mode === 'oauth' ? 'OAuth de Facebook' : 'Access Token')),
        h('span', { class: 'mcp-meta-chip' }, icon('wrench', 13), h('strong', {}, count(conn.tools_count)), ` herramientas (${count(conn.read_tools_count)} lectura · ${count(conn.write_tools_count)} cambio)`),
        conn.tools_synced_at ? h('span', { class: 'mcp-meta-chip' }, icon('clock', 13), `Actualizado ${ago(conn.tools_synced_at)}`) : null),
      conn.last_error ? h('p', { class: 'banner warn' }, conn.last_error) : null,
      m.categories?.length ? h('div', { class: 'mcp-cap-grid' },
        m.categories.map((c) => h('div', { class: 'mcp-cap-tile' },
          icon(MCP_CAT_ICON[c.category] || 'cpu', 18),
          h('div', { class: 'mcp-cap-info' },
            h('span', { class: 'mcp-cap-label', title: c.label }, c.label),
            h('span', { class: 'mcp-cap-sub' }, `${count(c.total)} (${count(c.read)} lectura · ${count(c.write)} cambio)`))))) : null,
      field('Cuenta publicitaria por defecto', acctControl, conn.ad_accounts?.length ? `${count(conn.ad_accounts.length)} cuenta(s) detectada(s) en Meta Ads MCP.` : 'Identificador de cuenta publicitaria (act_…).'),
      h('div', { class: 'perm-cards' },
        permCard(s, 'allow_writes', 'Permitir borradores y cambios por agentes', 'Campañas en pausa, conjuntos, anuncios, creativos, audiencias, catálogos y píxeles.', 'settings'),
        permCard(s, 'allow_activate', 'Permitir proponer activación de gasto y promocionar publicaciones', 'Siempre requiere tu confirmación explícita antes de gastar un centavo.', 'shield-check')),
      h('div', { class: 'row', style: 'gap:8px;margin:12px 0;flex-wrap:wrap' },
        h('button', { class: 'primary', onclick: save }, 'Guardar ajustes MCP'),
        h('button', { onclick: sync }, icon('refresh', 15), 'Actualizar herramientas'),
        h('button', { class: 'danger', onclick: disconnect }, 'Desconectar Meta MCP')),
      m.recent_calls?.length ? h('details', { style: 'margin-top:14px;padding-top:10px;border-top:1px solid var(--rule)' },
        h('summary', { class: 'small', style: 'cursor:pointer;font-weight:600;color:var(--muted)' }, `Últimas llamadas a Meta Ads MCP (${count(m.recent_calls.length)})`),
        h('div', { class: 'table-scroll', style: 'margin-top:8px' }, h('table', {},
          h('caption', { class: 'sr-only' }, 'Últimas llamadas a Meta Ads MCP'),
          h('thead', {}, h('tr', {}, ['Herramienta', 'Tipo', 'Estado', 'Cuándo'].map((t) => h('th', { scope: 'col' }, t)))),
          h('tbody', {}, m.recent_calls.map((x) => h('tr', {},
            h('td', {}, h('code', {}, x.tool_name)),
            h('td', {}, x.risk),
            h('td', {}, h('span', { class: `badge ${x.ok ? 'green' : 'red'}` }, x.ok ? 'OK' : 'Error'), x.error ? h('div', { class: 'small muted' }, x.error) : null),
            h('td', {}, fmtDate(x.created_at)))))))) : null);
  };
  draw(initial);
  return section;
}
