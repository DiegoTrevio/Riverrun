import { needAccount } from './admin.js';
import { ago, api, area, confirmAction, dialog, fill, h, lines, LOCALE, poll, run, select, text } from './core.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { isOwner, withAcct } from './session.js';

/* ------------------------------ Equipo de agentes ------------------------------ */
// Trece agentes con su propia bandeja, memoria, herramientas, tope y horario.
// Nada llega a tus clientes ni gasta dinero sin tu aprobación: lo que propongan queda en el Copiloto.

const STATUS = { open: 'En su bandeja', claimed: 'Trabajando', waiting: 'Esperando a otro agente', done: 'Terminada', failed: 'No se pudo', cancelled: 'Cancelada', expired: 'Caducó' };
const STATUS_TONE = { open: 'accent', claimed: 'accent', waiting: 'warn', done: 'ok', failed: 'danger', cancelled: '', expired: '' };
const RUN_STATUS = { running: 'En curso', ok: 'Terminó', error: 'Falló', skipped: 'No corrió' };
const RUN_TONE = { running: 'accent', ok: 'ok', error: 'danger', skipped: '' };
const TRIGGER = { horario: 'Por horario', tarea: 'Por una tarea', manual: 'Lo corriste tú' };
const AUTONOMY = { read: 'Solo mira y avisa', approve: 'Propone y tú apruebas', reversible: 'Hace lo que se puede deshacer' };
const AUTONOMY_ORDER = ['read', 'approve', 'reversible'];
const KIND = {
  objetivo: 'Meta', plan: 'Parte del plan', brief_creativo: 'Encargo de contenido', revision_marca: 'Revisión de marca', pieza_lista: 'Pieza lista',
  pieza_terminada: 'Pieza terminada', variantes: 'Variantes a probar', ganadora: 'Variante ganadora', campana_lista: 'Campaña lista', resultados_anuncios: 'Resultados de anuncios',
  venta: 'Venta con su anuncio', interesado_sin_cierre: 'Interesado sin cierre', calificacion_chats: 'Calificación de chats', hallazgo: 'Hallazgo',
  reporte: 'Reporte', aviso: 'Aviso',
};
const DAYS = [['mon', 'Lunes'], ['tue', 'Martes'], ['wed', 'Miércoles'], ['thu', 'Jueves'], ['fri', 'Viernes'], ['sat', 'Sábado'], ['sun', 'Domingo']];
const CANAL = [['anuncio_whatsapp', 'Anuncio a WhatsApp'], ['redes', 'Redes sociales'], ['catalogo', 'Catálogo'], ['otro', 'Otro']];
const OPEN = new Set(['open', 'claimed', 'waiting']);

const ROLE_META = {
  jefe: { ico: 'briefcase', cat: 'direccion', catLabel: 'Dirección' },
  estratega: { ico: 'trending-up', cat: 'direccion', catLabel: 'Dirección' },
  entrenador: { ico: 'award', cat: 'direccion', catLabel: 'Dirección' },
  campana: { ico: 'megaphone', cat: 'publicidad', catLabel: 'Publicidad' },
  auditor: { ico: 'target', cat: 'publicidad', catLabel: 'Publicidad' },
  probador: { ico: 'test', cat: 'publicidad', catLabel: 'Publicidad' },
  contenido: { ico: 'sparkles', cat: 'contenido', catLabel: 'Contenido' },
  revisor_marca: { ico: 'shield-check', cat: 'contenido', catLabel: 'Contenido' },
  organico: { ico: 'calendar', cat: 'contenido', catLabel: 'Contenido' },
  vendedor: { ico: 'whatsapp', cat: 'ventas', catLabel: 'Ventas y chats' },
  seguimiento: { ico: 'clock', cat: 'ventas', catLabel: 'Ventas y chats' },
  calidad_chats: { ico: 'chat', cat: 'ventas', catLabel: 'Ventas y chats' },
  inventario_precios: { ico: 'tag', cat: 'ventas', catLabel: 'Ventas y chats' },
};
const CATEGORIES = [
  ['all', 'Todos'],
  ['active', 'Activos'],
  ['publicidad', 'Publicidad'],
  ['contenido', 'Contenido'],
  ['ventas', 'Ventas y chats'],
  ['direccion', 'Dirección'],
];

const openThread = (id) => import('./copilot.js').then((m) => m.openCopilotThread(id)).catch(() => false);
const usd = (n) => `US$${Number(n || 0).toFixed(2)}`;
const cents = (n, currency) => `$${new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((n || 0) / 100)} ${currency}`;
const hourLabel = (n) => `${String(n).padStart(2, '0')}:00`;
const pct = (n) => `${new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 }).format(n)} %`;

const OUTCOME = { acierto: 'Acierto', error: 'Error', neutral: 'Neutral' };
const EVAL_STATUS = { passed: 'Pasó', failed: 'Falló', error: 'No se pudo correr' };
const MEASURE_RULE = {
  sin_anuncio: 'El anuncio ya no existe', sin_cifras_nuevas: 'No hubo gasto nuevo para medir', sin_juicio: 'El revisor no pudo volver a juzgarlo',
  sigue_mal: 'Al medir seguía mal', mejoro: 'Mejoró después de la decisión', vendio_despues: 'Vendió después de pausarlo',
  sin_resultado_claro: 'Sin resultado claro', sigue_bien: 'Al medir seguía bien', empeoro: 'Empeoró después de la decisión',
  vendio: 'Vendió después de la decisión', cerro: 'La tarjeta se ganó', perdido: 'La tarjeta se perdió', sin_tarjeta: 'La tarjeta ya no existe',
  sigue_abierto: 'Siguió abierta 30 días', sin_borradores: 'La ganadora no traía sus borradores', sin_cifras: 'Sin cifras frescas de los borradores',
  sin_resultados: 'Ninguna variante tuvo resultados', siguio_ganando: 'La ganadora siguió ganando', perdio: 'La ganadora quedó más de 20 % atrás',
  empate: 'Empate (menos de 20 % de diferencia)', mala_y_vendio: 'Calificó mal un chat que vendió', buena_y_vendio: 'Calificó bien un chat que vendió',
  buena_y_perdio: 'Calificó bien un chat que se perdió', mala_y_perdio: 'Calificó mal un chat que se perdió', mala_sin_venta: 'Calificó mal un chat que no vendió',
  buena_sin_venta: 'Calificó bien un chat que no vendió', nota_media: 'Nota intermedia', rechazada: 'Rechazaste la propuesta', aprobada: 'Aprobaste la propuesta',
  contradicha: 'La aprobaste, pero lo medido después la contradice', sin_propuesta: 'La propuesta ya no existe', sin_veredicto: 'Sin veredicto tuyo (caducó, falló o se deshizo)',
  anuncio_funciono: 'Sus anuncios vendieron o siguieron', anuncio_pausado: 'Sus anuncios se pausaron sin ventas', anuncios_mixtos: 'Tantos anuncios funcionaron como se pausaron',
  no_se_publico: 'No se publicó en 30 días', sin_anuncios: 'No salió ningún anuncio', sin_producto: 'No decía de qué producto',
  aprobada_funciono: 'La aprobó y el anuncio funcionó', aprobada_pausada: 'La aprobó y el anuncio se pausó sin ventas',
  detenida_funciono: 'La detuvo, se publicó y funcionó', detenida_fallo: 'La detuvo, se publicó y se pausó sin ventas', sin_dictamen: 'Sin dictamen',
  dio_ganadora: 'La prueba dio ganadora', sin_ganadora: 'Se publicaron las variantes y no hubo ganadora', no_se_probo: 'Las variantes no se publicaron',
  revisor_aprobo: 'El Revisor de marca la aprobó', revisor_bloqueo: 'El Revisor de marca la bloqueó', revisor_pidio_cambios: 'El Revisor de marca pidió cambios',
  mas_ventas: 'Más ventas en los 14 días después', menos_ventas: 'Menos ventas en los 14 días después', mismas_ventas: 'Las mismas ventas antes y después',
  no_se_hizo: 'El plan no se hizo', aviso_aprobado: 'Aprobaste el aviso', aviso_rechazado: 'Rechazaste el aviso', aviso_sin_decidir: 'No decidiste el aviso en 30 días',
  retirado_sin_aprobar: 'Se retiró sin aprobarse', sin_aviso: 'El aviso ya no existe', informativo: 'Hallazgo informativo (no se califica)',
};
const EVIDENCE = {
  gasto: 'Gasto', chats: 'Chats', ventas: 'Ventas', costo_por_chat: 'Costo por chat', regla_revisor: 'Regla del revisor',
  gasto_antes: 'Gasto al decidir', gasto_ahora: 'Gasto al medir', chats_antes: 'Chats al decidir', chats_ahora: 'Chats al medir',
  ventas_antes: 'Ventas al decidir', ventas_ahora: 'Ventas al medir', ventas_registradas_despues: 'Ventas anotadas después', veredicto_ahora: 'Juicio al medir',
  dias_sin_movimiento: 'Días sin moverse', valor: 'Valor', estado_tarjeta: 'Tarjeta', calificacion: 'Nota', reprobada: 'Reprobada',
  metrica: 'Métrica', costo_ganadora: 'Costo de la ganadora', costo_mejor_perdedora: 'Costo de la mejor perdedora', herramienta: 'Herramienta',
  estado: 'Estado', dictamen: 'Dictamen', anuncios: 'Anuncios', publicados: 'Publicados', funcionaron: 'Funcionaron', pausados: 'Pausados',
  deshechos: 'Borradores que deshiciste', ganadora: 'Dio ganadora', variantes_publicadas: 'Variantes publicadas',
  ventas_14d_antes: 'Ventas 14 días antes', ventas_14d_despues: 'Ventas 14 días después',
};
const evidenceText = (e) => Object.entries(e || {})
  .filter(([k, v]) => EVIDENCE[k] && v !== null && v !== undefined && !Array.isArray(v))
  .map(([k, v]) => `${EVIDENCE[k]}: ${v === true ? 'sí' : v === false ? 'no' : v}`).join(' · ');

function scheduleText(s) {
  if (!s || s.kind === 'off') return 'Solo con tareas';
  if (s.kind === 'hourly') return 'Cada hora';
  if (s.kind === 'daily') return `Diario ${hourLabel(s.hour)}`;
  return `${DAYS.find(([k]) => k === s.day)?.[1] || s.day} ${hourLabel(s.hour)}`;
}

const who = (d, key) => (key === 'owner' ? 'Tú' : key === 'sistema' ? 'Riverrun' : d.agents.find((a) => a.role === key)?.title || d.retired_roles?.[key] || key);

/** Estado ligero recordado entre refrescos dentro de #/equipo. */
let savedTeamTab = '';
let savedAgentFilter = 'all';

function countPendingApprovals(d) {
  const proposals = (d.approvals?.proposals || []).reduce((n, p) => n + p.count, 0);
  const lessons = (d.agents || []).reduce((n, a) => n + (a.lessons?.proposed?.length || 0), 0);
  const levels = (d.agents || []).filter((a) => a.level?.pending).length;
  const notices = (d.agents || []).reduce((n, a) => n + (a.notices?.proposed?.length || 0), 0);
  return { proposals, lessons, levels, notices, total: proposals + lessons + levels + notices };
}

export async function viewTeam(root) {
  if (needAccount(root)) {
    root.prepend(h('h1', {}, 'Equipo de agentes'));
    return;
  }
  const data = await api('GET', withAcct('/api/team'));
  if (!root.isConnected) return;

  const focusApprovals = new URLSearchParams(location.hash.split('?')[1] || '').has('aprobar');
  const activeAgents = data.agents.filter((a) => a.enabled).length;
  const runningAgents = data.agents.filter((a) => a.running).length;
  const pending = countPendingApprovals(data);
  const openTasks = data.tasks.filter((t) => OPEN.has(t.status)).length;

  const findingNodes = [
    h('strong', {}, `${activeAgents} de ${data.agents.length} agentes encendidos`),
    runningAgents ? ` · ${runningAgents} trabajando ahora` : '',
    ` · ${usd(data.spend.month_usd)} este mes`,
    pending.total ? ` · ${pending.total} por aprobar` : ' · sin aprobaciones pendientes',
  ];

  root.append(
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', {}, 'Equipo de agentes'),
        h('p', { class: 'finding' }, ...findingNodes)),
      h('div', { class: 'row' },
        h('button', { onclick: () => render() }, icon('refresh', 15), 'Actualizar'))),
  );

  let latest = data;
  const setupBox = h('div', {});
  api('GET', withAcct('/api/team/setup')).then((s) => fill(setupBox, setupCard(s))).catch(() => undefined);

  const tabBar = h('div', { class: 'view-tabs', role: 'tablist', 'aria-label': 'Secciones del equipo' });
  const panelHost = h('div', { role: 'tabpanel' });

  const tabs = [
    { id: 'agentes', label: 'Agentes', ico: 'team', pill: `${activeAgents}/${data.agents.length}`, tone: activeAgents ? 'ok' : '' },
    { id: 'aprobaciones', label: 'Aprobaciones', ico: 'shield-check', pill: pending.total ? String(pending.total) : null, tone: pending.total ? 'warn' : '' },
    { id: 'actividad', label: 'Tareas y turnos', ico: 'list', pill: openTasks ? String(openTasks) : null, tone: '' },
    { id: 'plan', label: 'Plan y gasto', ico: 'wallet', pill: null, tone: '' },
  ];

  let currentTab = focusApprovals ? 'aprobaciones' : (tabs.some((t) => t.id === savedTeamTab) ? savedTeamTab : 'agentes');
  savedTeamTab = currentTab;

  const approvalsSlot = h('div', {});
  const tasksSlot = h('div', {});
  const runsSlot = h('div', {});

  const switchTab = (tabId) => {
    currentTab = tabId;
    savedTeamTab = tabId;
    panelHost.id = `team-panel-${tabId}`;
    panelHost.setAttribute('aria-labelledby', `team-tab-${tabId}`);
    for (const btn of tabBar.querySelectorAll('[role="tab"]')) {
      btn.setAttribute('aria-selected', btn.dataset.tab === tabId ? 'true' : 'false');
    }
    if (tabId === 'agentes') {
      fill(panelHost,
        setupBox,
        pending.proposals > 0 ? urgentApprovalsStrip(latest, () => switchTab('aprobaciones')) : null,
        goalCard(latest),
        agentsBrowser(latest));
    } else if (tabId === 'aprobaciones') {
      fill(approvalsSlot, approvalsCard(latest));
      fill(panelHost, approvalsSlot);
    } else if (tabId === 'actividad') {
      fill(tasksSlot, tasksCard(latest));
      fill(runsSlot, runsCard(latest));
      fill(panelHost, tasksSlot, runsSlot);
    } else if (tabId === 'plan') {
      fill(panelHost, addonCard(latest), spendCard(latest));
    }
  };

  root.append(summaryStrip(data, pending, switchTab));

  for (const t of tabs) {
    tabBar.append(h('button', {
      type: 'button', role: 'tab', id: `team-tab-${t.id}`, class: 'view-tab', 'data-tab': t.id,
      'aria-selected': t.id === currentTab ? 'true' : 'false',
      'aria-controls': `team-panel-${t.id}`,
      onclick: () => switchTab(t.id),
    }, icon(t.ico, 16), t.label, t.pill ? h('span', { class: `tab-pill ${t.tone || ''}` }, t.pill) : null));
  }
  root.append(tabBar, panelHost);
  switchTab(currentTab);

  poll(async () => {
    latest = await api('GET', withAcct('/api/team'));
    if (!root.isConnected) return;
    if (currentTab === 'aprobaciones') fill(approvalsSlot, approvalsCard(latest));
    if (currentTab === 'actividad') { fill(tasksSlot, tasksCard(latest)); fill(runsSlot, runsCard(latest)); }
  }, 15000, root);
}

/** Franja superior ejecutiva: agentes activos, aprobaciones, gasto IA y estado del complemento. */
function summaryStrip(data, pending, switchTab) {
  const activeAgents = data.agents.filter((a) => a.enabled).length;
  const sp = data.spend;
  const cap = sp.allowance_usd ?? sp.platform_cap_usd;
  const pctUsed = cap && cap > 0 ? Math.min(100, Math.round((sp.month_usd / cap) * 100)) : 0;
  const barTone = pctUsed >= 90 ? 'danger' : pctUsed >= 70 ? 'warn' : 'ok';

  return h('div', { class: 'team-summary-grid' },
    h('div', { class: 'card team-summary-tile' },
      h('span', { class: 'label' }, 'Agentes encendidos', icon('team', 15)),
      h('span', { class: 'val' }, `${activeAgents} / ${data.agents.length}`),
      h('div', { class: 'team-dot-bar', 'aria-hidden': 'true' },
        data.agents.map((a) => h('span', { class: a.running ? 'run' : a.enabled ? 'on' : '', title: a.title }))),
      h('span', { class: 'sub' }, activeAgents ? 'Trabajan con tareas y horarios' : 'Enciende tus recomendados abajo')),
    h('div', { class: `card team-summary-tile${pending.total ? ' has-pending' : ''}` },
      h('span', { class: 'label' }, 'Por aprobar', icon('shield-check', 15)),
      h('span', { class: 'val' }, String(pending.total)),
      h('span', { class: 'sub' }, pending.total ? 'Nada gasta ni se publica sin ti' : 'Todo al día'),
      pending.total ? h('button', { class: 'small', style: 'align-self:flex-start;margin-top:4px', onclick: () => switchTab('aprobaciones') }, 'Ver pendientes') : null),
    h('div', { class: 'card team-summary-tile' },
      h('span', { class: 'label' }, 'Gasto IA del mes', icon('wallet', 15)),
      h('span', { class: 'val' }, usd(sp.month_usd)),
      cap ? h('div', { class: 'mini-bar' }, h('span', { class: `mini-bar-fill ${barTone}`, style: `width:${pctUsed}%` })) : null,
      h('span', { class: 'sub' }, sp.allowance_usd != null ? `de ${usd(sp.allowance_usd)} del complemento` : cap ? `tope de cuenta: ${usd(cap)}` : 'sin tope asignado')),
    h('div', { class: 'card team-summary-tile' },
      h('span', { class: 'label' }, 'Complemento', icon('sparkles', 15)),
      h('span', { class: 'val', style: 'font-size:20px;margin-top:4px' }, data.addon.on ? 'Encendido' : data.access.allowed ? 'Disponible' : 'Apagado'),
      h('span', { class: 'sub' }, data.access.reason === 'trial' ? 'Incluido en prueba' : data.access.allowed ? 'Equipo listo para operar' : 'Actívalo en Plan y gasto'),
      h('button', { class: 'small ghost', style: 'align-self:flex-start;margin-top:2px;padding-left:0', onclick: () => switchTab('plan') }, 'Administrar plan')));
}

/** Aviso compacto arriba de los agentes si hay propuestas listas en el Copiloto. */
function urgentApprovalsStrip(d, openTab) {
  const total = (d.approvals?.proposals || []).reduce((n, p) => n + p.count, 0);
  if (!total) return null;
  return h('div', { class: 'banner warn', style: 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:18px' },
    h('span', {}, icon('shield-check', 15), ' ', h('strong', {}, `${total} ${total === 1 ? 'propuesta espera' : 'propuestas esperan'} tu aprobación`), ' en el Copiloto antes de ejecutarse.'),
    h('button', { class: 'small', onclick: openTab }, 'Revisar aprobaciones'));
}

function approvalsCard(d) {
  const a = d.approvals;
  if (!a) return null;
  const total = a.proposals.reduce((n, p) => n + p.count, 0);
  const open = async (p) => {
    if (!await openThread(p.thread_id)) await dialog(p.title, h('p', {}, 'Abre el Copiloto y busca la conversación «Equipo: ', p.title, '» para revisar sus propuestas.'), 'Entendido');
  };
  return h('div', { class: 'card', id: 'equipo-aprobar' },
    h('div', { class: 'row between', style: 'margin-bottom:6px' },
      h('h2', { class: 'with-icon', style: 'margin:0' }, icon('shield-check', 18), 'Esperan tu aprobación'),
      h('span', { class: `badge ${total ? 'warn' : 'ok'}` }, total ? `${total} pendientes` : 'Sin pendientes')),
    h('p', { class: 'small muted' }, a.digest
      ? 'Te llega un solo resumen al día, en el turno del Jefe. En el momento solo te avisamos lo urgente. Nada se aprueba solo.'
      : 'Con el Jefe encendido te llega un solo resumen al día; sin él, cada aviso te llega en el momento. Nada se aprueba solo.'),
    total
      ? h('ul', { class: 'ads-alert-list' }, a.proposals.map((p) => h('li', { class: 'ads-alert-item' },
        h('span', {}, h('strong', {}, p.title), ': ', p.count === 1 ? '1 propuesta' : `${p.count} propuestas`),
        h('button', { class: 'small primary', onclick: () => open(p) }, 'Abrir en el Copiloto'))))
      : h('p', { class: 'muted' }, 'Ninguna propuesta espera tu aprobación.'),
    learningLine(d),
    a.queued.length
      ? h('div', { style: 'margin-top:14px' }, h('h3', {}, 'Para tu próximo resumen'),
        h('ul', { translate: 'no' }, a.queued.map((q) => h('li', {}, h('strong', {}, KIND[q.kind] || q.kind), ' · ', who(d, q.source), ': ', q.title, ' ', h('span', { class: 'small muted' }, ago(q.created_at))))))
      : null);
}

function learningLine(d) {
  const lessons = d.agents.filter((a) => a.lessons?.proposed.length).map((a) => `${a.title} (${a.lessons.proposed.length})`);
  const levels = d.agents.filter((a) => a.level?.pending).map((a) => a.title);
  const notices = d.agents.reduce((n, a) => n + (a.notices?.proposed.length ?? 0), 0);
  if (!lessons.length && !levels.length && !notices) return null;
  return h('p', { style: 'margin-top:12px' },
    lessons.length ? `Lecciones que propone el Entrenador: ${lessons.join(', ')}. ` : '',
    levels.length ? `Subidas de nivel que propone: ${levels.join(', ')}. ` : '',
    notices ? `Avisos para el Vendedor que esperan tu aprobación: ${notices}. ` : '',
    h('span', { class: 'muted' }, 'Las decides en la tarjeta de cada agente.'));
}

function addonCard(data) {
  const a = data.addon;
  const access = data.access;
  const why = access.reason === 'trial' ? 'Lo estás probando durante tu prueba, con el tope de IA de la prueba.'
    : access.reason === 'override' ? 'Lo tienes habilitado por Riverrun, sin cobro.'
      : access.reason === 'sin_plan' ? 'Tu cuenta no tiene un plan con cobro: el equipo está incluido.' : '';
  const price = a.currency ? `${cents(a.net_cents, a.currency)}${a.tax_percent ? ' + IVA' : ''} al mes` : '';
  const iva = a.tax_percent ? ' con IVA' : '';
  const toggle = async () => {
    const on = !a.on;
    const total = cents(on ? a.total_on_cents : a.total_off_cents, a.currency);
    const msg = on
      ? `¿Encender el Equipo de agentes por ${price}? Tu tope de IA sube ${usd(a.ai_usd)} al mes. Desde tu siguiente cobro pagarás ${total}${iva} al mes (hoy pagas ${cents(a.total_now_cents, a.currency)}${iva}).`
      : `¿Apagar el Equipo de agentes? Desde tu siguiente cobro pagarás ${total}${iva} al mes. Si tu cuenta no tiene el equipo por otra razón, se apagan tus agentes; su memoria y sus tareas se conservan.`;
    if (!await confirmAction(msg)) return;
    const r = await run(() => api('POST', withAcct('/api/team/addon'), { on }), on ? 'Equipo de agentes encendido' : 'Equipo de agentes apagado');
    if (r) render();
  };
  return h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('h2', { style: 'margin-top:0' }, 'Complemento Equipo de agentes'),
      h('span', { class: access.allowed ? 'badge ok' : 'badge' }, a.on ? 'Encendido' : access.allowed ? 'Disponible' : 'Apagado')),
    why ? h('p', { class: 'small' }, why) : null,
    !access.allowed ? h('p', { class: 'small' }, access.message) : null,
    a.available ? h('p', { class: 'small muted' }, `Cuesta ${price} y suma ${usd(a.ai_usd)} de IA al mes para tus agentes. Se cobra desde tu siguiente periodo, sin prorratear.`) : null,
    a.blocked && !a.on && a.available ? h('p', { class: 'small muted' }, a.blocked) : null,
    a.available && isOwner() && (a.on || !a.blocked)
      ? h('div', { class: 'row' }, h('button', { class: a.on ? '' : 'primary', onclick: toggle }, a.on ? 'Apagar el complemento' : 'Encender el complemento'))
      : a.available && !isOwner() ? h('p', { class: 'small muted' }, 'Solo el dueño de la cuenta puede encenderlo o apagarlo.') : null);
}

/** «Primeros pasos»: lista visual estilo checklist con barra de progreso. */
function setupCard(s) {
  const turnOn = async () => {
    const r = await run(() => api('POST', withAcct('/api/team/recommended'), {}));
    if (!r) return;
    const name = (k) => s.recommended.find((x) => x.role === k)?.title || k;
    await dialog('Agentes recomendados', h('div', {},
      h('p', {}, r.enabled.length ? `Encendidos: ${r.enabled.map(name).join(', ')}.` : 'No se encendió ninguno nuevo.'),
      r.skipped.length ? h('p', {}, 'Faltan datos para estos:') : null,
      r.skipped.length ? h('ul', {}, r.skipped.map((x) => h('li', {}, `${x.title}: ${x.reason}`))) : null), 'Entendido');
    render();
  };
  const pending = s.recommended.some((r) => !r.enabled);
  const doneCount = s.items.filter((i) => i.done).length;
  const totalCount = s.items.length;
  const allRequiredDone = s.items.every((i) => i.done || i.optional) && !pending;
  const state = (r) => (r.enabled ? ' (encendido)' : r.ready ? '' : ' (le faltan datos)');

  const body = h('div', {},
    h('p', { class: 'muted small', style: 'margin:8px 0 4px' }, `${doneCount} de ${totalCount} pasos listos`),
    h('progress', { max: Math.max(1, totalCount), value: doneCount, 'aria-label': `${doneCount} de ${totalCount} pasos listos` }),
    h('ol', { class: 'checklist-items' }, s.items.map((i) => h('li', { class: i.done ? 'done' : '' },
      h('span', { class: 'check', 'aria-hidden': 'true' }, i.done ? icon('check', 14) : ''),
      h('div', {},
        h('strong', {}, i.label), i.optional ? h('span', { class: 'muted small' }, ' (opcional)') : null,
        h('p', { class: 'muted small' }, i.hint)),
      !i.done && i.href && i.href !== '#/equipo' ? h('a', { class: 'btn small', href: i.href }, i.action) : null))),
    h('p', { class: 'small muted', style: 'margin:14px 0 8px' }, 'Recomendados para empezar: ', s.recommended.map((r) => `${r.title}${state(r)}`).join(', '), '.'),
    pending && s.access.allowed ? h('div', { class: 'row' }, h('button', { class: 'primary', onclick: turnOn }, icon('zap', 15), 'Encender los recomendados')) : null);

  return h('details', { class: 'card checklist', style: 'margin-bottom:14px' },
    h('summary', { class: 'row between', style: 'list-style:none' },
      h('span', { class: 'with-icon' }, icon('check', 16), 'Primeros pasos',
        pending && s.access.allowed ? h('span', { class: 'small muted', style: 'font-weight:400;margin-left:6px' }, '· Haz clic para ver pasos y encender recomendados') : null),
      h('span', { class: `badge ${allRequiredDone ? 'ok' : ''}` }, `${doneCount}/${totalCount}`)),
    body);
}

/** Tira visual de cómo se pasan la estafeta los agentes principales (clic para filtrar por ese agente). */
function teamFlowStrip(data, onPickAgent) {
  const chain = ['jefe', 'contenido', 'revisor_marca', 'campana', 'auditor', 'vendedor'];
  const byRole = new Map(data.agents.map((a) => [a.role, a]));
  const items = [
    h('span', { class: 'team-flow-node is-on' }, icon('sparkles', 13), 'Tu meta'),
  ];
  for (const role of chain) {
    const a = byRole.get(role);
    if (!a) continue;
    const meta = ROLE_META[role] || { ico: 'bot' };
    items.push(
      h('span', { class: 'team-flow-arrow', 'aria-hidden': 'true' }, '→'),
      h('button', {
        type: 'button', class: `team-flow-node${a.enabled ? ' is-on' : ''}`,
        title: `${a.title}: ${a.enabled ? 'Encendido' : 'Apagado'}`,
        onclick: () => onPickAgent(a.title),
      },
      h('span', { class: `status-dot ${a.running ? 'live' : a.enabled ? 'ok' : ''}`, 'aria-hidden': 'true' }),
      icon(meta.ico, 13),
      a.title),
    );
  }
  return h('div', { class: 'team-flow-strip', role: 'region', 'aria-label': 'Flujo de trabajo del equipo' }, ...items);
}

/** Gasto de IA del mes con barras horizontales visuales por agente. */
function spendCard(data) {
  const sp = data.spend;
  const title = (role) => data.agents.find((a) => a.role === role)?.title || role;
  const maxUsd = Math.max(...(sp.by_agent || []).map((r) => Number(r.usd) || 0), 0.01);
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Gasto de IA del equipo este mes'),
    h('p', {}, sp.allowance_usd != null ? `${usd(sp.month_usd)} de ${usd(sp.allowance_usd)} que suma el complemento.` : `${usd(sp.month_usd)} este mes.`,
      sp.platform_cap_usd != null ? h('span', { class: 'small muted' }, ` Tope de IA de toda la cuenta: ${usd(sp.platform_cap_usd)} al mes.`) : null),
    sp.by_agent.length
      ? h('div', { class: 'stats-hbars' }, sp.by_agent.map((r) => {
        const w = Math.max(4, Math.round(((Number(r.usd) || 0) / maxUsd) * 100));
        return h('div', { class: 'stats-hbar-row' },
          h('span', { class: 'stats-hbar-name' }, title(r.role)),
          h('div', { class: 'stats-hbar-track' }, h('div', { class: 'mini-bar', style: 'margin:0;height:10px' }, h('span', { class: 'mini-bar-fill', style: `width:${w}%` }))),
          h('strong', { class: 'stats-hbar-total num' }, usd(r.usd)));
      }))
      : h('p', { class: 'small muted' }, 'Todavía no gasta nada este mes.'));
}

const GOAL_PRESETS = [
  { label: 'Lanzar campaña de ventas', kind: 'objetivo', title: 'Campaña de ventas del mes', objetivo: 'Armar una campaña en Meta Ads dirigida a WhatsApp para nuestro producto estrella, crear borradores en pausa y presentarme el plan para aprobarlo.' },
  { label: 'Revisar anuncios caros', kind: 'objetivo', title: 'Optimizar campañas activas', objetivo: 'Revisar el costo por chat y resultados de todas nuestras campañas activas, identificar cuáles están gastando de más y proponer mejoras.' },
  { label: 'Crear pieza publicitaria', kind: 'brief_creativo', title: 'Anuncio para WhatsApp', mensaje: 'Promoción especial de la semana con atención inmediata por WhatsApp', publico: 'Clientes interesados en nuestra ciudad', canal: 'anuncio_whatsapp' },
  { label: 'Revisar texto de anuncio', kind: 'revision_marca', title: 'Revisión de copy de anuncio', que: 'Texto de anuncio para Facebook e Instagram', texto: '' },
];

function goalCard(data) {
  const kinds = data.owner_kinds.filter((k) => k.to.length);
  const f = { kind: kinds[0]?.kind || 'objetivo', to: kinds[0]?.to[0] || 'jefe', title: '', objetivo: '', pasos: [], mensaje: '', publico: '', canal: 'anuncio_whatsapp', producto: '', que: '', texto: '' };
  let expanded = false;
  const fields = h('div', {});
  const toBox = h('div', {});
  const about = h('p', { class: 'small muted', style: 'margin:0 0 10px' });
  const moreBox = h('div', { class: 'team-quick-more', hidden: true });
  const kindSel = select(f, 'kind', kinds.map((k) => [k.kind, KIND[k.kind] || k.kind]), () => { expanded = true; syncMore(); draw(); });
  const titleInput = text(f, 'title', { maxlength: 200, placeholder: 'Ventas de diciembre' });
  const quickInput = h('input', {
    type: 'text', maxlength: 400,
    placeholder: '¿Qué quieres que logre tu equipo hoy? Ej.: Vender 10 motos este mes con anuncios a WhatsApp…',
    'aria-label': 'Meta rápida para el equipo',
    oninput: (e) => {
      f.objetivo = e.target.value;
      if (!f.title.trim()) f.title = e.target.value.slice(0, 80);
      titleInput.value = f.title;
    },
    onkeydown: (e) => { if (e.key === 'Enter' && f.kind === 'objetivo' && quickInput.value.trim()) { e.preventDefault(); void send(); } },
  });
  const toggleBtn = h('button', { type: 'button', class: 'small ghost', onclick: () => { expanded = !expanded; syncMore(); } }, 'Opciones');

  const syncMore = () => {
    moreBox.hidden = !expanded;
    toggleBtn.textContent = expanded ? 'Ocultar opciones' : 'Opciones';
  };

  const draw = () => {
    const kind = kinds.find((k) => k.kind === f.kind) || kinds[0];
    if (!kind) return;
    f.kind = kind.kind;
    kindSel.value = f.kind;
    if (!kind.to.includes(f.to)) f.to = kind.to[0];
    about.textContent = kind.about;
    fill(toBox, labeled('Para', select(f, 'to', kind.to.map((r) => [r, who(data, r)]))));
    fill(fields,
      f.kind === 'objetivo' ? labeled('Detalle de la meta', area(f, 'objetivo', { placeholder: 'Vender 10 motos 150cc este mes' })) : null,
      f.kind === 'plan' ? [labeled('Qué lograr', area(f, 'objetivo')), labeled('Pasos (uno por renglón)', lines(f, 'pasos'))] : null,
      f.kind === 'brief_creativo' ? h('div', { class: 'team-goal-row2' },
        labeled('Producto', text(f, 'producto', { placeholder: 'Moto 150cc' })),
        labeled('Para quién', text(f, 'publico')),
        labeled('Dónde se usará', select(f, 'canal', CANAL)),
        labeled('Mensaje principal', area(f, 'mensaje'))) : null,
      f.kind === 'revision_marca' ? [labeled('Qué es', text(f, 'que', { placeholder: 'Texto de un anuncio' })), labeled('Texto a revisar', area(f, 'texto'))] : null,
    );
  };

  const applyPreset = (p) => {
    if (!kinds.some((k) => k.kind === p.kind)) return;
    f.kind = p.kind;
    f.title = p.title || '';
    titleInput.value = f.title;
    if (p.objetivo !== undefined) { f.objetivo = p.objetivo; quickInput.value = p.objetivo; }
    if (p.mensaje !== undefined) { f.mensaje = p.mensaje; quickInput.value = p.title; }
    if (p.publico !== undefined) f.publico = p.publico;
    if (p.canal !== undefined) f.canal = p.canal;
    if (p.que !== undefined) { f.que = p.que; quickInput.value = p.title; }
    if (p.texto !== undefined) f.texto = p.texto;
    if (p.kind !== 'objetivo') expanded = true;
    syncMore();
    draw();
  };

  const payload = () => {
    if (f.kind === 'objetivo') return { objetivo: f.objetivo };
    if (f.kind === 'plan') return { objetivo: f.objetivo, pasos: f.pasos };
    if (f.kind === 'brief_creativo') return { mensaje: f.mensaje, publico: f.publico, canal: f.canal, ...(f.producto.trim() ? { producto: f.producto.trim() } : {}) };
    return { que: f.que, texto: f.texto };
  };
  const send = async () => {
    const r = await run(() => api('POST', withAcct('/api/team/tasks'), { to: f.to, kind: f.kind, title: f.title.trim() || KIND[f.kind], payload: payload() }), 'Tarea enviada');
    if (r?.task) {
      if (!r.agent_enabled) await dialog('El agente está apagado', h('p', {}, `${who(data, f.to)} tiene la tarea en su bandeja; empieza a trabajar cuando lo enciendas.`), 'Entendido');
      render();
    }
  };
  draw();
  moreBox.append(
    h('div', { class: 'team-goal-row2' }, labeled('Tipo', kindSel), toBox),
    about,
    labeled('Título', titleInput),
    fields);

  const availablePresets = GOAL_PRESETS.filter((p) => kinds.some((k) => k.kind === p.kind));
  return h('div', { class: 'card team-quick-card' },
    h('div', { class: 'team-quick-row' },
      quickInput,
      toggleBtn,
      h('button', { class: 'primary', onclick: send }, icon('send', 15), 'Enviar tarea')),
    availablePresets.length ? h('div', { class: 'team-quick-presets' },
      h('span', { class: 'small muted' }, 'Atajos:'),
      availablePresets.map((p) => h('button', { type: 'button', class: 'chip', onclick: () => applyPreset(p) }, p.label))) : null,
    moreBox);
}

/** Buscador y filtros por categoría sobre la rejilla visual de los 13 agentes. */
function agentsBrowser(data) {
  const host = h('section', { 'aria-labelledby': 'team-agents-title' });
  const grid = h('div', { class: 'team-agent-grid' });
  let filterCat = savedAgentFilter;
  let query = '';

  const pillsBar = h('div', { class: 'team-filter-pills', role: 'group', 'aria-label': 'Filtrar agentes por área' });
  const searchInput = h('input', {
    type: 'search', 'aria-label': 'Buscar agente', placeholder: 'Buscar agente…',
    oninput: (e) => { query = e.target.value; drawGrid(); },
  });

  const matchCat = (a, cat) => {
    if (cat === 'all') return true;
    if (cat === 'active') return a.enabled;
    return (ROLE_META[a.role]?.cat || 'direccion') === cat;
  };

  const drawPills = () => fill(pillsBar, CATEGORIES.map(([id, label]) => {
    const n = data.agents.filter((a) => matchCat(a, id)).length;
    return h('button', {
      type: 'button', class: 'filter-pill', 'aria-pressed': filterCat === id ? 'true' : 'false',
      onclick: () => { filterCat = id; savedAgentFilter = id; drawPills(); drawGrid(); },
    }, `${label} (${n})`);
  }));

  const drawGrid = () => {
    const needle = query.trim().toLowerCase();
    const list = data.agents.filter((a) => matchCat(a, filterCat)
      && (!needle || a.title.toLowerCase().includes(needle) || (a.summary || '').toLowerCase().includes(needle)));
    fill(grid, list.length
      ? list.map((a) => agentCard(a))
      : h('div', { class: 'card', style: 'grid-column:1 / -1' }, h('p', { class: 'muted', style: 'margin:0' }, 'No hay agentes que coincidan con ese filtro.')));
  };

  const pickFromFlow = (title) => {
    filterCat = 'all';
    savedAgentFilter = 'all';
    query = query === title ? '' : title;
    searchInput.value = query;
    drawPills();
    drawGrid();
  };

  drawPills();
  drawGrid();
  host.append(
    teamFlowStrip(data, pickFromFlow),
    h('div', { class: 'team-filter-bar' },
      h('h2', { id: 'team-agents-title', style: 'margin:0' }, 'Agentes'),
      h('div', { class: 'ads-camp-search' }, icon('search', 15), searchInput)),
    h('div', { style: 'margin-bottom:14px' }, pillsBar),
    grid);
  return host;
}

const labeled = (label, input) => h('label', { class: 'field' }, h('span', {}, label), input);

function scheduleEditor(f) {
  const v = { kind: f.schedule.kind, hour: String(f.schedule.hour ?? 9), day: f.schedule.day || 'mon' };
  const box = h('div', { class: 'row' });
  const set = () => {
    f.schedule = v.kind === 'off' || v.kind === 'hourly' ? { kind: v.kind } : v.kind === 'daily' ? { kind: 'daily', hour: Number(v.hour) } : { kind: 'weekly', day: v.day, hour: Number(v.hour) };
  };
  const draw = () => fill(box,
    h('select', { 'aria-label': 'Horario', onchange: (e) => { v.kind = e.target.value; set(); draw(); } },
      [['off', 'Solo con tareas'], ['hourly', 'Cada hora'], ['daily', 'Diario'], ['weekly', 'Semanal']].map(([k, l]) => h('option', { value: k, selected: v.kind === k }, l))),
    v.kind === 'weekly' ? h('select', { 'aria-label': 'Día', onchange: (e) => { v.day = e.target.value; set(); } }, DAYS.map(([k, l]) => h('option', { value: k, selected: v.day === k }, l))) : null,
    ['daily', 'weekly'].includes(v.kind) ? h('select', { 'aria-label': 'Hora', onchange: (e) => { v.hour = e.target.value; set(); } }, [...Array(24)].map((_, i) => h('option', { value: String(i), selected: v.hour === String(i) }, hourLabel(i)))) : null);
  draw();
  return box;
}

function agentCard(a) {
  const f = { enabled: a.enabled, autonomy: a.autonomy, schedule: { ...a.schedule }, monthly_budget_usd: a.monthly_budget_usd };
  const allowed = AUTONOMY_ORDER.slice(0, AUTONOMY_ORDER.indexOf(a.max_autonomy) + 1);
  const save = (patch) => run(() => api('PUT', withAcct(`/api/team/agents/${a.role}`), patch), 'Agente guardado');
  const toggle = async () => { if (await save({ enabled: !a.enabled })) render(); };
  const last = a.last_run;
  const meta = ROLE_META[a.role] || { ico: 'bot', catLabel: 'Equipo' };
  const spentPct = a.kind === 'ia' && a.monthly_budget_usd > 0 ? Math.min(100, Math.round((a.spent_month_usd / a.monthly_budget_usd) * 100)) : 0;
  const barTone = spentPct >= 90 ? 'danger' : spentPct >= 70 ? 'warn' : '';

  const scoreChip = a.score?.enough
    ? h('span', { class: `team-chip ${a.score.rate >= 75 ? 'ok' : a.score.rate >= 50 ? 'warn' : ''}` }, icon('award', 12), `${pct(a.score.rate)} aciertos`)
    : null;

  return h('article', { class: `card team-agent-card${a.running ? ' is-running' : a.enabled ? ' is-on' : ''}` },
    h('div', { class: 'team-agent-head' },
      h('div', { class: 'team-agent-id' },
        h('span', { class: 'team-role-ico', 'aria-hidden': 'true' }, icon(meta.ico, 19)),
        h('div', { class: 'team-agent-name' },
          h('h3', {}, a.title),
          h('span', { class: 'team-agent-cat' }, meta.catLabel))),
      h('span', { class: a.running ? 'badge accent' : a.enabled ? 'badge ok' : 'badge' },
        a.running ? h('span', { class: 'status-dot live', style: 'margin-right:5px', 'aria-hidden': 'true' }) : null,
        a.running ? 'Trabajando' : a.enabled ? 'Encendido' : 'Apagado')),
    h('p', { class: 'team-agent-summary' }, a.summary),
    a.role === 'entrenador' ? h('p', { class: 'small muted', style: 'margin:0' }, 'Mide cada día las decisiones, calcula la calificación de 30 días y propone lecciones o subidas de nivel. Tú siempre decides.') : null,
    h('div', { class: 'team-agent-chips' },
      h('span', { class: 'team-chip' }, icon('clock', 12), scheduleText(a.schedule)),
      a.kind === 'ia' ? h('span', { class: 'team-chip' }, icon('shield-check', 12), AUTONOMY[a.autonomy]) : h('span', { class: 'team-chip ok' }, 'Reglas fijas · $0 IA'),
      a.open_tasks > 0 ? h('span', { class: 'team-chip warn' }, `${a.open_tasks} pendientes`) : null,
      scoreChip),
    a.kind === 'ia'
      ? h('div', { class: 'team-agent-budget' },
        h('div', { class: 'team-agent-budget-row' },
          h('span', {}, 'Presupuesto IA del mes'),
          h('strong', {}, `${usd(a.spent_month_usd)} / ${usd(a.monthly_budget_usd)}`)),
        h('div', { class: 'mini-bar' }, h('span', { class: `mini-bar-fill ${barTone}`, style: `width:${spentPct}%` })))
      : null,
    last ? h('div', { class: 'team-agent-last' },
      h('strong', {}, `Último turno (${ago(last.started_at)}): `),
      h('span', { translate: 'no' }, last.summary || last.error || RUN_STATUS[last.status] || last.status)) : null,
    evalLine(a),
    levelBlock(a),
    lessonsBlock(a),
    noticesBlock(a),
    h('details', { class: 'team-agent-config' },
      h('summary', {}, icon('settings', 14), 'Configurar horario y límites'),
      h('div', { class: 'team-agent-config-body' },
        a.kind === 'ia'
          ? [
            labeled('Qué puede hacer', select(f, 'autonomy', allowed.map((k) => [k, AUTONOMY[k]]))),
            h('div', { class: 'field' }, h('span', {}, 'Cuándo trabaja'), scheduleEditor(f)),
            labeled('Tope al mes (USD)', h('input', { type: 'number', min: 0, max: 10000, step: 1, value: f.monthly_budget_usd, oninput: (e) => (f.monthly_budget_usd = Number(e.target.value)) })),
          ]
          : h('div', { class: 'field' }, h('span', {}, 'Cuándo vigila'), scheduleEditor(f)),
        h('button', { class: 'small primary', onclick: () => save(a.kind === 'ia' ? { autonomy: f.autonomy, schedule: f.schedule, monthly_budget_usd: f.monthly_budget_usd } : { schedule: f.schedule }) }, 'Guardar'))),
    h('div', { class: 'team-agent-foot' },
      h('button', { class: `small ${a.enabled ? '' : 'primary'}`, onclick: toggle }, a.enabled ? 'Apagar' : 'Encender'),
      a.enabled ? h('button', { class: 'small', onclick: async () => { const r = await run(() => api('POST', withAcct(`/api/team/agents/${a.role}/run`), {})); if (r) { await dialog(a.title, h('p', {}, r.started ? 'Empezó a trabajar; actualiza en un momento para ver lo que hizo.' : r.account_busy ? 'Ya hay otros agentes de tu cuenta trabajando a la vez; inténtalo cuando termine alguno.' : 'Ya está trabajando; espera a que termine.'), 'Entendido'); render(); } } }, icon('play', 13), 'Trabajar ahora') : null,
      a.kind === 'ia' ? h('button', { class: 'small ghost', onclick: () => showNotes(a) }, 'Memoria') : null,
      h('button', { class: 'small ghost', onclick: () => showDecisions(a, 1) }, 'Ver decisiones')));
}

const LEVEL_BY = { dueno: 'Tú', sistema: 'Riverrun' };
const lessonEvidence = (l) => {
  const e = l.evidence || {};
  return `Se apoya en ${(e.decisiones || []).length} decisiones medidas de tipo «${l.basis_kind}»: ${e.aciertos ?? 0} aciertos y ${e.errores ?? 0} errores${e.porcentaje != null ? ` (${pct(e.porcentaje)})` : ''}.`;
};
const levelEvidence = (e) => (e && e.porcentaje != null ? `${pct(e.porcentaje)} de aciertos en ${e.medidas} decisiones medidas (${e.dias} días)${e.ultima_prueba ? `; última prueba: ${e.ultima_prueba.pasaron} de ${e.ultima_prueba.de}` : ''}.` : '');

function levelBlock(a) {
  const l = a.level;
  if (!l || (!l.pending && !l.history.length)) return null;
  const decide = async (approve) => {
    if (approve && !await confirmAction(`¿Subir a ${a.title} a «${AUTONOMY[l.pending.to]}»? Gastar, publicar, escribir a tus clientes y cambiar precios siguen esperando tu aprobación en cualquier nivel.`)) return;
    const r = await run(() => api('POST', withAcct(`/api/team/levels/${l.pending.id}/${approve ? 'approve' : 'reject'}`), {}), approve ? 'Nivel aprobado' : 'Propuesta rechazada');
    if (r) render();
  };
  return h('div', { class: 'small' },
    l.pending ? h('div', { class: 'team-agent-proposal' },
      h('p', { style: 'margin:0 0 6px' }, h('strong', {}, 'El Entrenador propone subirlo de nivel: '), `de «${AUTONOMY[l.pending.from]}» a «${AUTONOMY[l.pending.to]}».`),
      h('p', { class: 'muted', style: 'margin:0 0 8px' }, levelEvidence(l.pending.evidence), ' No cambia nada hasta que lo apruebes.'),
      h('div', { class: 'row' },
        h('button', { class: 'small primary', onclick: () => decide(true) }, 'Aprobar subida de nivel'),
        h('button', { class: 'small', onclick: () => decide(false) }, 'Rechazar subida de nivel'))) : null,
    l.history.length ? h('details', { style: 'margin-top:6px' }, h('summary', {}, 'Cambios de nivel'),
      h('ul', {}, l.history.map((x) => h('li', {}, `${ago(x.changed_at)}: de «${AUTONOMY[x.from]}» a «${AUTONOMY[x.to]}» (${LEVEL_BY[x.by] || x.by}). `, h('span', { class: 'muted' }, x.reason))))) : null);
}

function lessonsBlock(a) {
  const ls = a.lessons;
  if (!ls || (!ls.active.length && !ls.proposed.length && !ls.retired.length)) return null;
  const act = async (l, action) => {
    if (action === 'retire' && !await confirmAction(`¿Retirar esta lección de ${a.title}? Deja de usarla desde su siguiente turno.`)) return;
    const done = { approve: 'Lección aprobada', reject: 'Lección rechazada', retire: 'Lección retirada' }[action];
    const r = await run(() => api('POST', withAcct(`/api/team/lessons/${l.id}/${action}`), {}), done);
    if (r) render();
  };
  return h('div', { class: 'small' },
    ls.active.length ? h('details', {},
      h('summary', {}, `Lecciones activas (${ls.active.length}/${ls.max_active})`),
      h('ul', {}, ls.active.map((l) => h('li', { class: 'row between', style: 'margin:6px 0' },
        h('span', { translate: 'no' }, l.text),
        h('button', { class: 'small', onclick: () => act(l, 'retire') }, 'Retirar lección'))))) : null,
    ls.proposed.length ? h('div', { style: 'margin-top:6px' },
      ls.proposed.map((l) => h('div', { class: 'team-agent-proposal', style: 'margin-top:6px' },
        h('p', { style: 'margin:0 0 4px' }, h('strong', {}, 'Lección propuesta: '), h('span', { translate: 'no' }, l.text)),
        h('p', { class: 'muted', style: 'margin:0 0 8px' }, lessonEvidence(l)),
        ls.active.length >= ls.max_active ? h('p', { class: 'muted', style: 'margin:0 0 6px' }, `Ya tiene ${ls.max_active} activas: retira una para aprobar esta.`) : null,
        h('div', { class: 'row' },
          h('button', { class: 'small primary', onclick: () => act(l, 'approve') }, 'Aprobar lección'),
          h('button', { class: 'small', onclick: () => act(l, 'reject') }, 'Rechazar lección'))))) : null,
    ls.retired.length ? h('details', { style: 'margin-top:6px' }, h('summary', {}, 'Lecciones retiradas'),
      h('ul', {}, ls.retired.map((l) => h('li', {}, h('span', { translate: 'no' }, l.text), ' ',
        h('span', { class: 'muted' }, l.retired_by_system ? `Se retiró sola: ${l.retire_reason}` : 'La retiraste tú.'))))) : null);
}

function noticesBlock(a) {
  const ns = a.notices;
  if (!ns || (!ns.active.length && !ns.proposed.length && !ns.past.length)) return null;
  const act = async (n, action) => {
    if (action === 'retire' && !await confirmAction('¿Retirar este aviso? El Vendedor deja de usarlo desde su siguiente respuesta.')) return;
    const done = { approve: 'Aviso aprobado', reject: 'Aviso rechazado', retire: 'Aviso retirado' }[action];
    const r = await run(() => api('POST', withAcct(`/api/team/notices/${n.id}/${action}`), {}), done);
    if (r) render();
  };
  const basis = (n) => [n.from_title, n.chats ? `${n.chats} chats como prueba` : '', n.pieces ? `${n.pieces} pieza(s) del inventario` : '', n.ad ? 'solo para los chats de un anuncio' : ''].filter(Boolean).join(' · ');
  return h('div', { class: 'small' },
    ns.active.length ? h('details', {},
      h('summary', {}, `Avisos del equipo (${ns.active.length}/${ns.max_active})`),
      h('ul', {}, ns.active.map((n) => h('li', { class: 'row between', style: 'margin:6px 0' },
        h('span', {}, h('span', { translate: 'no' }, n.text), ' ', h('span', { class: 'muted' }, basis(n), n.expires_at ? ` · hasta ${new Date(n.expires_at).toLocaleDateString()}` : '')),
        h('button', { class: 'small', onclick: () => act(n, 'retire') }, 'Retirar aviso'))))) : null,
    ns.proposed.length ? h('div', { style: 'margin-top:6px' },
      ns.proposed.map((n) => h('div', { class: 'team-agent-proposal', style: 'margin-top:6px' },
        h('p', { style: 'margin:0 0 4px' }, h('strong', {}, 'Aviso pendiente: '), h('span', { translate: 'no' }, n.text)),
        h('p', { class: 'muted', style: 'margin:0 0 8px' }, basis(n), n.kind === 'inventario' ? '. Dura 14 días desde que lo apruebas.' : '.'),
        ns.active.length >= ns.max_active ? h('p', { class: 'muted', style: 'margin:0 0 6px' }, `Ya hay ${ns.max_active} activos: retira uno para aprobar este.`) : null,
        h('div', { class: 'row' },
          h('button', { class: 'small primary', onclick: () => act(n, 'approve') }, 'Aprobar aviso'),
          h('button', { class: 'small', onclick: () => act(n, 'reject') }, 'Rechazar aviso'))))) : null,
    ns.past.length ? h('details', { style: 'margin-top:6px' }, h('summary', {}, 'Avisos anteriores'),
      h('ul', {}, ns.past.map((n) => h('li', {}, h('span', { translate: 'no' }, n.text), ' ',
        h('span', { class: 'muted' }, n.status === 'rechazado' ? 'Lo rechazaste.' : n.retire_reason || 'Retirado.'))))) : null);
}

function evalLine(a) {
  const e = a.evals;
  if (!e || (!e.last && !e.pending)) return null;
  const l = e.last;
  return h('p', { class: 'small muted', style: 'margin:0' },
    l ? `Pruebas (${ago(l.finished_at)}): ${EVAL_STATUS[l.status] || l.status}, ${l.passed} de ${l.total}.` : '',
    l && l.failed.length ? h('span', { translate: 'no' }, ` ${l.failed.map((f) => [f.caso, ...(f.fallas || []), f.error].filter(Boolean).join(': ')).join(' · ')}`) : null,
    e.pending ? ' Pruebas pendientes: las corre el Entrenador en su siguiente turno.' : null);
}

async function showDecisions(a, page) {
  const r = await api('GET', withAcct(`/api/team/agents/${a.role}/decisions?page=${page}&limit=20`));
  const more = r.page * r.limit < r.total;
  const body = r.decisions.length
    ? h('ul', {}, r.decisions.map((d) => h('li', {},
      h('span', { class: d.outcome === 'acierto' ? 'badge ok' : d.outcome === 'error' ? 'badge warn' : 'badge' }, d.outcome ? OUTCOME[d.outcome] : 'Sin medir'), ' ',
      h('span', { translate: 'no' }, d.summary), ' ', h('span', { class: 'small muted' }, ago(d.made_at)),
      d.rule ? h('div', { class: 'small' }, MEASURE_RULE[d.rule] || d.rule) : null,
      evidenceText(d.evidence) ? h('div', { class: 'small muted', translate: 'no' }, evidenceText(d.evidence)) : null)))
    : h('p', { class: 'muted' }, 'Todavía no hay decisiones anotadas de este agente.');
  const next = await dialog(`Decisiones de ${a.title}`, h('div', {},
    h('p', { class: 'small muted' }, `Página ${r.page}, ${r.total} en total. Se miden con reglas fijas, sin IA; lo que no se puede medir queda sin medir.`), body), more ? 'Ver más' : 'Cerrar');
  if (next && more) await showDecisions(a, page + 1);
}

async function showNotes(a) {
  const { notes } = await api('GET', withAcct(`/api/team/agents/${a.role}/notes`));
  const body = notes.length
    ? h('ul', { translate: 'no' }, notes.map((n) => h('li', {}, n.note, ' ', h('span', { class: 'small muted' }, ago(n.created_at)))))
    : h('p', { class: 'muted' }, 'Todavía no guarda notas.');
  const clear = await dialog(`Memoria de ${a.title}`, h('div', {}, h('p', { class: 'small muted' }, 'Lo que este agente apuntó para no repetir errores. Ningún otro agente lo ve.'), body), notes.length ? 'Borrar memoria' : 'Cerrar');
  if (clear && notes.length && await confirmAction(`¿Borrar las ${notes.length} notas de ${a.title}? Empezará sin recuerdos.`, 'Borrar')) {
    if (await run(() => api('DELETE', withAcct(`/api/team/agents/${a.role}/notes`)), 'Memoria borrada')) render();
  }
}

function resultText(t) {
  if (!t.result) return t.error || '';
  if (t.result.entregado_al_dueno) return 'Te llegó como aviso';
  const r = t.result;
  return [r.resumen, r.dictamen ? `Dictamen: ${r.dictamen}` : null, ...(Array.isArray(r.motivos) ? r.motivos : [])].filter(Boolean).join(' · ').slice(0, 300);
}

function tasksCard(d) {
  const cancel = async (t) => {
    if (!await confirmAction(`¿Cancelar «${t.title}» y lo que se desprendió de ella?`, 'Cancelar tarea')) return;
    if (await run(() => api('POST', withAcct(`/api/team/tasks/${t.id}/cancel`), {}), 'Tarea cancelada')) render();
  };
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Tareas entre agentes'),
    d.tasks.length
      ? h('div', { class: 'table-scroll' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Tarea'), h('th', {}, 'De'), h('th', {}, 'Para'), h('th', {}, 'Estado'), h('th', {}, 'Resultado'), h('th', {}, 'Acciones'))),
        h('tbody', {}, d.tasks.map((t) => h('tr', {},
          h('td', {}, h('div', { translate: 'no' }, h('strong', {}, t.title)), h('div', { class: 'small muted' }, KIND[t.kind] || t.kind, ' · ', ago(t.created_at))),
          h('td', {}, who(d, t.from)), h('td', {}, who(d, t.to)),
          h('td', {}, h('span', { class: `badge ${STATUS_TONE[t.status] || ''}` }, STATUS[t.status] || t.status), t.attempts > 1 ? h('div', { class: 'small muted' }, `Intento ${t.attempts} de ${t.max_attempts}`) : null),
          h('td', { class: 'small', translate: 'no' }, resultText(t)),
          h('td', {}, OPEN.has(t.status) ? h('button', { class: 'small', onclick: () => cancel(t) }, 'Cancelar') : null))))))
      : h('p', { class: 'muted' }, 'Todavía no hay tareas. Dale una meta al Jefe para empezar.'));
}

function runsCard(d) {
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Turnos recientes'),
    d.runs.length
      ? h('div', { class: 'table-scroll' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Agente'), h('th', {}, 'Por qué'), h('th', {}, 'Cómo terminó'), h('th', { class: 'num' }, 'Costo'), h('th', {}, 'Qué hizo'))),
        h('tbody', {}, d.runs.map((r) => h('tr', {},
          h('td', {}, h('strong', {}, who(d, r.role)), h('div', { class: 'small muted' }, ago(r.started_at))),
          h('td', {}, TRIGGER[r.trigger] || r.trigger),
          h('td', {}, h('span', { class: `badge ${RUN_TONE[r.status] || ''}` }, RUN_STATUS[r.status] || r.status)),
          h('td', { class: 'num' }, usd(r.cost_usd)),
          h('td', { class: 'small', translate: 'no' }, r.summary || r.error))))))
      : h('p', { class: 'muted' }, 'Ningún agente ha trabajado todavía.'));
}
