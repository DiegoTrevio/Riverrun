import { needAccount } from './admin.js';
import { ago, api, area, confirmAction, dialog, fill, h, lines, LOCALE, poll, run, select, text } from './core.js';
import { render } from './main.js';
import { isOwner, withAcct } from './session.js';

/* ------------------------------ Equipo de agentes ------------------------------ */
// Trece agentes con su propia bandeja, memoria, herramientas, tope y horario. Aquí se encienden, se ajustan, se les da
// una meta y se ve qué se pasaron entre ellos. Lo que cambia algo de verdad queda en el Copiloto para que lo apruebes,
// y lo que espera tu aprobación te llega en un solo resumen al día (salvo lo urgente).

const STATUS = { open: 'En su bandeja', claimed: 'Trabajando', waiting: 'Esperando a otro agente', done: 'Terminada', failed: 'No se pudo', cancelled: 'Cancelada', expired: 'Caducó' };
const RUN_STATUS = { running: 'En curso', ok: 'Terminó', error: 'Falló', skipped: 'No corrió' };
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
// El Copiloto se carga solo cuando hace falta (como en el menú).
const openThread = (id) => import('./copilot.js').then((m) => m.openCopilotThread(id)).catch(() => false);
const usd = (n) => `US$${Number(n || 0).toFixed(2)}`;
const cents = (n, currency) => `$${new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((n || 0) / 100)} ${currency}`;
const hourLabel = (n) => `${String(n).padStart(2, '0')}:00`;
const pct = (n) => `${new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 }).format(n)} %`;

// Calificación (src/team/measure.ts): cómo se midió cada decisión y lo que significan sus cifras.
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
  if (!s || s.kind === 'off') return 'Solo cuando le llega una tarea';
  if (s.kind === 'hourly') return 'Cada hora';
  if (s.kind === 'daily') return `Diario a las ${hourLabel(s.hour)}`;
  return `Cada ${(DAYS.find(([k]) => k === s.day)?.[1] || s.day).toLowerCase()} a las ${hourLabel(s.hour)}`;
}

// Un agente que ya no existe (p. ej. el Reporte semanal, que ahora hace el Jefe) sigue con su nombre en el historial.
const who = (d, key) => (key === 'owner' ? 'Tú' : key === 'sistema' ? 'Riverrun' : d.agents.find((a) => a.role === key)?.title || d.retired_roles?.[key] || key);

export async function viewTeam(root) {
  const header = h('div', { class: 'row between' }, h('h1', {}, 'Equipo de agentes'), h('button', { onclick: () => render() }, 'Actualizar'));
  root.append(header);
  // Cuenta maestra en «Todos los perfiles»: primero elige el negocio (el equipo es de un perfil).
  if (needAccount(root)) return;
  const data = await api('GET', withAcct('/api/team'));
  if (!root.isConnected) return;
  const tasksBox = h('div', {});
  const runsBox = h('div', {});
  const setupBox = h('div', {});
  const approvalsBox = h('div', {});
  // El resumen del día lleva aquí (#/equipo?aprobar=1): la tarjeta de lo que espera tu aprobación queda a la vista.
  const focusApprovals = new URLSearchParams(location.hash.split('?')[1] || '').has('aprobar');
  // «Primeros pasos» se carga aparte: si falla, el resto de la página sigue.
  api('GET', withAcct('/api/team/setup')).then((s) => fill(setupBox, setupCard(s))).catch(() => undefined);
  const paint = (d) => { fill(approvalsBox, approvalsCard(d)); fill(tasksBox, tasksCard(d)); fill(runsBox, runsCard(d)); };
  root.append(
    h('p', { class: 'help' }, 'Cada agente trabaja solo en lo suyo y se pasan el trabajo por tareas. Nada llega a tus clientes ni gasta dinero sin tu aprobación: lo que propongan queda en el Copiloto, en la conversación del agente.'),
    addonCard(data),
    setupBox,
    approvalsBox,
    spendCard(data),
    goalCard(data),
    h('h2', {}, 'Agentes'),
    h('div', { class: 'grid' }, data.agents.map((a) => agentCard(a))),
    tasksBox,
    runsBox,
  );
  paint(data);
  if (focusApprovals) approvalsBox.scrollIntoView({ block: 'start' });
  poll(async () => paint(await api('GET', withAcct('/api/team'))), 15000, root);
}

/**
 * Lo que espera tu aprobación: las propuestas de cada agente (se aprueban en su conversación del Copiloto, una por una)
 * y lo que va en el resumen del día. Nada se aprueba solo.
 */
function approvalsCard(d) {
  const a = d.approvals;
  if (!a) return null;
  const total = a.proposals.reduce((n, p) => n + p.count, 0);
  const open = async (p) => {
    if (!await openThread(p.thread_id)) await dialog(p.title, h('p', {}, 'Abre el Copiloto y busca la conversación «Equipo: ', p.title, '» para revisar sus propuestas.'), 'Entendido');
  };
  return h('div', { class: 'card', id: 'equipo-aprobar' },
    h('h2', { style: 'margin-top:0' }, 'Esperan tu aprobación'),
    h('p', { class: 'help' }, a.digest
      ? 'Te llega un solo resumen al día, en el turno del Jefe. En el momento solo te avisamos lo urgente: una campaña pausada por gastar de más, un problema de pago o de precio, un agente detenido por su presupuesto o un agente que bajó de nivel. Nada se aprueba solo.'
      : 'Con el Jefe encendido te llega un solo resumen al día; sin él, cada aviso te llega en el momento. Nada se aprueba solo.'),
    total
      ? h('ul', {}, a.proposals.map((p) => h('li', { class: 'row between' },
        h('span', {}, p.title, ': ', p.count === 1 ? '1 propuesta' : `${p.count} propuestas`),
        h('button', { class: 'small', onclick: () => open(p) }, 'Abrir en el Copiloto'))))
      : h('p', { class: 'muted' }, 'Ninguna propuesta espera tu aprobación.'),
    learningLine(d),
    a.queued.length
      ? h('div', {}, h('h3', {}, 'Para tu próximo resumen'),
        h('ul', { translate: 'no' }, a.queued.map((q) => h('li', {}, h('strong', {}, KIND[q.kind] || q.kind), ' · ', who(d, q.source), ': ', q.title, ' ', h('span', { class: 'small muted' }, ago(q.created_at))))))
      : null);
}

/** Lecciones y subidas de nivel que propone el Entrenador: se deciden en la tarjeta de cada agente. */
function learningLine(d) {
  const lessons = d.agents.filter((a) => a.lessons?.proposed.length).map((a) => `${a.title} (${a.lessons.proposed.length})`);
  const levels = d.agents.filter((a) => a.level?.pending).map((a) => a.title);
  const notices = d.agents.reduce((n, a) => n + (a.notices?.proposed.length ?? 0), 0);
  if (!lessons.length && !levels.length && !notices) return null;
  return h('p', {},
    lessons.length ? `Lecciones que propone el Entrenador: ${lessons.join(', ')}. ` : '',
    levels.length ? `Subidas de nivel que propone: ${levels.join(', ')}. ` : '',
    notices ? `Avisos para el Vendedor que esperan tu aprobación: ${notices}. ` : '',
    h('span', { class: 'muted' }, 'Las decides en la tarjeta de cada agente.'));
}

/** El complemento: encendido o no, su precio y el total mensual exacto antes de confirmar (como cambiar de plan). */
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

/** «Primeros pasos»: qué falta y los agentes que conviene encender primero. */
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
  const state = (r) => (r.enabled ? ' (encendido)' : r.ready ? '' : ' (le faltan datos)');
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Primeros pasos'),
    h('ul', {}, s.items.map((i) => h('li', {},
      h('span', { class: i.done ? 'badge ok' : 'badge' }, i.done ? 'Listo' : i.optional ? 'Opcional' : 'Falta'), ' ',
      h('strong', {}, i.label), ' ', h('span', { class: 'small muted' }, i.hint), ' ',
      !i.done && i.href && i.href !== '#/equipo' ? h('a', { href: i.href }, i.action) : null))),
    h('p', { class: 'small' }, 'Recomendados para empezar: ', s.recommended.map((r) => `${r.title}${state(r)}`).join(', '), '.'),
    pending && s.access.allowed ? h('div', { class: 'row' }, h('button', { class: 'primary', onclick: turnOn }, 'Encender los recomendados')) : null);
}

/** Lo que gastó el equipo en IA este mes, contra la IA que suma el complemento, y por agente. */
function spendCard(data) {
  const sp = data.spend;
  const title = (role) => data.agents.find((a) => a.role === role)?.title || role;
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Gasto de IA del equipo este mes'),
    h('p', {}, sp.allowance_usd != null ? `${usd(sp.month_usd)} de ${usd(sp.allowance_usd)} que suma el complemento.` : `${usd(sp.month_usd)} este mes.`,
      sp.platform_cap_usd != null ? h('span', { class: 'small muted' }, ` Tope de IA de toda la cuenta: ${usd(sp.platform_cap_usd)} al mes.`) : null),
    sp.by_agent.length
      ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Agente'), h('th', {}, 'Gasto'))),
        h('tbody', {}, sp.by_agent.map((r) => h('tr', {}, h('td', {}, title(r.role)), h('td', {}, usd(r.usd))))))
      : h('p', { class: 'small muted' }, 'Todavía no gasta nada este mes.'));
}

function goalCard(data) {
  const kinds = data.owner_kinds.filter((k) => k.to.length);
  const f = { kind: kinds[0]?.kind || 'objetivo', to: kinds[0]?.to[0] || 'jefe', title: '', objetivo: '', pasos: [], mensaje: '', publico: '', canal: 'anuncio_whatsapp', producto: '', que: '', texto: '' };
  const fields = h('div', {});
  const toBox = h('div', {});
  const about = h('p', { class: 'small muted' });
  const draw = () => {
    const kind = kinds.find((k) => k.kind === f.kind);
    if (!kind.to.includes(f.to)) f.to = kind.to[0];
    about.textContent = kind.about;
    fill(toBox, labeled('Para', select(f, 'to', kind.to.map((r) => [r, who(data, r)]))));
    fill(fields,
      f.kind === 'objetivo' ? labeled('¿Qué quieres lograr?', area(f, 'objetivo', { placeholder: 'Vender 10 motos 150cc este mes' })) : null,
      f.kind === 'plan' ? [labeled('Qué lograr', area(f, 'objetivo')), labeled('Pasos (uno por renglón)', lines(f, 'pasos'))] : null,
      f.kind === 'brief_creativo' ? [labeled('Producto', text(f, 'producto', { placeholder: 'Moto 150cc' })), labeled('Mensaje principal', area(f, 'mensaje')), labeled('Para quién', text(f, 'publico')), labeled('Dónde se usará', select(f, 'canal', CANAL))] : null,
      f.kind === 'revision_marca' ? [labeled('Qué es', text(f, 'que', { placeholder: 'Texto de un anuncio' })), labeled('Texto a revisar', area(f, 'texto'))] : null,
    );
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
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Dar trabajo al equipo'),
    labeled('Tipo', select(f, 'kind', kinds.map((k) => [k.kind, KIND[k.kind] || k.kind]), draw)), about, toBox,
    labeled('Título', text(f, 'title', { maxlength: 200, placeholder: 'Ventas de diciembre' })),
    fields,
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: send }, 'Enviar tarea')));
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
  return h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('h3', { style: 'margin:0' }, a.title),
      h('span', { class: a.running ? 'badge accent' : a.enabled ? 'badge ok' : 'badge' }, a.running ? 'Trabajando' : a.enabled ? 'Encendido' : 'Apagado')),
    h('p', { class: 'small' }, a.summary),
    a.role === 'entrenador' ? h('p', { class: 'small muted' }, 'Mide cada día las decisiones de los agentes, calcula su calificación de 30 días y te propone lecciones y subidas de nivel con evidencia. No activa nada: tú decides.') : null,
    scoreLine(a),
    evalLine(a),
    levelBlock(a),
    lessonsBlock(a),
    noticesBlock(a),
    h('p', { class: 'small muted' },
      a.kind === 'reglas' ? 'Vigila con reglas fijas: no usa IA ni gasta.' : `Gastado este mes: ${usd(a.spent_month_usd)} de ${usd(a.monthly_budget_usd)}.`,
      ' ', `Tareas pendientes: ${a.open_tasks}.`, ' ', scheduleText(a.schedule), '.'),
    last ? h('p', { class: 'small muted' }, `Último turno (${ago(last.started_at)}): `, h('span', { translate: 'no' }, last.summary || last.error || RUN_STATUS[last.status] || last.status)) : null,
    a.kind === 'ia'
      ? h('div', {},
        labeled('Qué puede hacer', select(f, 'autonomy', allowed.map((k) => [k, AUTONOMY[k]]))),
        h('div', { class: 'field' }, h('span', {}, 'Cuándo trabaja'), scheduleEditor(f)),
        labeled('Tope al mes (USD)', h('input', { type: 'number', min: 0, max: 10000, step: 1, value: f.monthly_budget_usd, oninput: (e) => (f.monthly_budget_usd = Number(e.target.value)) })))
      : h('div', { class: 'field' }, h('span', {}, 'Cuándo vigila'), scheduleEditor(f)),
    h('div', { class: 'row' },
      h('button', { class: a.enabled ? '' : 'primary', onclick: toggle }, a.enabled ? 'Apagar' : 'Encender'),
      h('button', { onclick: () => save(a.kind === 'ia' ? { autonomy: f.autonomy, schedule: f.schedule, monthly_budget_usd: f.monthly_budget_usd } : { schedule: f.schedule }) }, 'Guardar'),
      a.enabled ? h('button', { onclick: async () => { const r = await run(() => api('POST', withAcct(`/api/team/agents/${a.role}/run`), {})); if (r) { await dialog(a.title, h('p', {}, r.started ? 'Empezó a trabajar; actualiza en un momento para ver lo que hizo.' : r.account_busy ? 'Ya hay otros agentes de tu cuenta trabajando a la vez; inténtalo cuando termine alguno.' : 'Ya está trabajando; espera a que termine.'), 'Entendido'); render(); } } }, 'Trabajar ahora') : null,
      a.kind === 'ia' ? h('button', { onclick: () => showNotes(a) }, 'Memoria') : null,
      h('button', { onclick: () => showDecisions(a, 1) }, 'Ver decisiones')));
}

// Lecciones y niveles (src/team/lessons.ts y src/team/levels.ts): el Entrenador propone, tú decides.
const LEVEL_BY = { dueno: 'Tú', sistema: 'Riverrun' };
const lessonEvidence = (l) => {
  const e = l.evidence || {};
  return `Se apoya en ${(e.decisiones || []).length} decisiones medidas de tipo «${l.basis_kind}»: ${e.aciertos ?? 0} aciertos y ${e.errores ?? 0} errores${e.porcentaje != null ? ` (${pct(e.porcentaje)})` : ''}.`;
};
const levelEvidence = (e) => (e && e.porcentaje != null ? `${pct(e.porcentaje)} de aciertos en ${e.medidas} decisiones medidas (${e.dias} días)${e.ultima_prueba ? `; última prueba: ${e.ultima_prueba.pasaron} de ${e.ultima_prueba.de}` : ''}.` : '');

/** Su nivel: la propuesta del Entrenador para subirlo (la apruebas o la rechazas) y los últimos cambios con quién y por qué. */
function levelBlock(a) {
  const l = a.level;
  if (!l || (!l.pending && !l.history.length)) return null;
  const decide = async (approve) => {
    if (approve && !await confirmAction(`¿Subir a ${a.title} a «${AUTONOMY[l.pending.to]}»? Gastar, publicar, escribir a tus clientes y cambiar precios siguen esperando tu aprobación en cualquier nivel.`)) return;
    const r = await run(() => api('POST', withAcct(`/api/team/levels/${l.pending.id}/${approve ? 'approve' : 'reject'}`), {}), approve ? 'Nivel aprobado' : 'Propuesta rechazada');
    if (r) render();
  };
  return h('div', { class: 'small' },
    l.pending ? h('div', { class: 'card' },
      h('p', { style: 'margin-top:0' }, h('strong', {}, 'El Entrenador propone subirlo de nivel: '), `de «${AUTONOMY[l.pending.from]}» a «${AUTONOMY[l.pending.to]}».`),
      h('p', { class: 'muted' }, levelEvidence(l.pending.evidence), ' No cambia nada hasta que lo apruebes.'),
      h('div', { class: 'row' },
        h('button', { class: 'small primary', onclick: () => decide(true) }, 'Aprobar subida de nivel'),
        h('button', { class: 'small', onclick: () => decide(false) }, 'Rechazar subida de nivel'))) : null,
    l.history.length ? h('details', {}, h('summary', {}, 'Cambios de nivel'),
      h('ul', {}, l.history.map((x) => h('li', {}, `${ago(x.changed_at)}: de «${AUTONOMY[x.from]}» a «${AUTONOMY[x.to]}» (${LEVEL_BY[x.by] || x.by}). `, h('span', { class: 'muted' }, x.reason))))) : null);
}

/** Sus lecciones: las activas (las puedes retirar) y las que propone el Entrenador con su evidencia (las apruebas o rechazas). */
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
    h('p', { style: 'margin-bottom:0' }, h('strong', {}, `Lecciones activas: ${ls.active.length} de ${ls.max_active}.`),
      ' ', h('span', { class: 'muted' }, 'Solo de tu negocio. Nunca cambian sus reglas ni lo que apruebas tú.')),
    ls.active.length ? h('ul', {}, ls.active.map((l) => h('li', { class: 'row between' },
      h('span', { translate: 'no' }, l.text),
      h('button', { class: 'small', onclick: () => act(l, 'retire') }, 'Retirar lección')))) : null,
    ls.proposed.length ? h('div', {}, h('p', { style: 'margin-bottom:0' }, h('strong', {}, 'Lecciones que propone el Entrenador')),
      ls.proposed.map((l) => h('div', { class: 'card' },
        h('p', { style: 'margin-top:0', translate: 'no' }, l.text),
        h('p', { class: 'muted' }, lessonEvidence(l)),
        ls.active.length >= ls.max_active ? h('p', { class: 'muted' }, `Ya tiene ${ls.max_active} activas: retira una para aprobar esta.`) : null,
        h('div', { class: 'row' },
          h('button', { class: 'small primary', onclick: () => act(l, 'approve') }, 'Aprobar lección'),
          h('button', { class: 'small', onclick: () => act(l, 'reject') }, 'Rechazar lección'))))) : null,
    ls.retired.length ? h('details', {}, h('summary', {}, 'Lecciones retiradas'),
      h('ul', {}, ls.retired.map((l) => h('li', {}, h('span', { translate: 'no' }, l.text), ' ',
        h('span', { class: 'muted' }, l.retired_by_system ? `Se retiró sola: ${l.retire_reason}` : 'La retiraste tú.'))))) : null);
}

/**
 * Avisos al Vendedor (src/team/seller-notices.ts): lo que proponen Calidad de chats e Inventario y precios para que el
 * Vendedor lo tenga presente al contestar. No llega al Vendedor hasta que lo apruebas; los activos los puedes retirar.
 */
function noticesBlock(a) {
  const ns = a.notices;
  if (!ns) return null;
  const act = async (n, action) => {
    if (action === 'retire' && !await confirmAction('¿Retirar este aviso? El Vendedor deja de usarlo desde su siguiente respuesta.')) return;
    const done = { approve: 'Aviso aprobado', reject: 'Aviso rechazado', retire: 'Aviso retirado' }[action];
    const r = await run(() => api('POST', withAcct(`/api/team/notices/${n.id}/${action}`), {}), done);
    if (r) render();
  };
  const basis = (n) => [n.from_title, n.chats ? `${n.chats} chats como prueba` : '', n.pieces ? `${n.pieces} pieza(s) del inventario` : '', n.ad ? 'solo para los chats de un anuncio' : ''].filter(Boolean).join(' · ');
  return h('div', { class: 'small' },
    h('p', { style: 'margin-bottom:0' }, h('strong', {}, `Avisos del equipo: ${ns.active.length} de ${ns.max_active}.`),
      ' ', h('span', { class: 'muted' }, 'Los tiene presentes al contestar. Nunca cambian sus reglas, tus precios ni cuándo pasa con una persona. Si un chat llegó por un anuncio de una pieza apartada o vendida, ya no la ofrece.')),
    ns.active.length ? h('ul', {}, ns.active.map((n) => h('li', { class: 'row between' },
      h('span', {}, h('span', { translate: 'no' }, n.text), ' ', h('span', { class: 'muted' }, basis(n), n.expires_at ? ` · hasta ${new Date(n.expires_at).toLocaleDateString()}` : '')),
      h('button', { class: 'small', onclick: () => act(n, 'retire') }, 'Retirar aviso')))) : null,
    ns.proposed.length ? h('div', {}, h('p', { style: 'margin-bottom:0' }, h('strong', {}, 'Avisos que esperan tu aprobación')),
      ns.proposed.map((n) => h('div', { class: 'card' },
        h('p', { style: 'margin-top:0', translate: 'no' }, n.text),
        h('p', { class: 'muted' }, basis(n), n.kind === 'inventario' ? '. Dura 14 días desde que lo apruebas.' : '.'),
        ns.active.length >= ns.max_active ? h('p', { class: 'muted' }, `Ya hay ${ns.max_active} activos: retira uno para aprobar este.`) : null,
        h('div', { class: 'row' },
          h('button', { class: 'small primary', onclick: () => act(n, 'approve') }, 'Aprobar aviso'),
          h('button', { class: 'small', onclick: () => act(n, 'reject') }, 'Rechazar aviso'))))) : null,
    ns.past.length ? h('details', {}, h('summary', {}, 'Avisos anteriores'),
      h('ul', {}, ns.past.map((n) => h('li', {}, h('span', { translate: 'no' }, n.text), ' ',
        h('span', { class: 'muted' }, n.status === 'rechazado' ? 'Lo rechazaste.' : n.retire_reason || 'Retirado.'))))) : null);
}

/** Su calificación de 30 días: porcentaje de aciertos con sus cuentas, o «sin datos suficientes» (nunca un número inventado). */
function scoreLine(a) {
  const s = a.score;
  if (!s) return null;
  const measured = s.aciertos + s.errores;
  return h('p', { class: 'small' },
    h('strong', {}, s.enough ? `Calificación: ${pct(s.rate)} de aciertos` : 'Calificación: sin datos suficientes'),
    ' ', h('span', { class: 'muted' }, s.enough
      ? `en ${s.days} días (${s.aciertos} aciertos y ${s.errores} errores; ${s.neutrales} neutrales, ${s.pendientes} sin medir).`
      : `(${measured} de ${s.min_measured} decisiones medidas en ${s.days} días; ${s.pendientes} sin medir).`));
}

/** Sus pruebas fijas: la última que corrió el Entrenador, o si hay una pendiente (al cambiarle el modelo). */
function evalLine(a) {
  const e = a.evals;
  if (!e) return null;
  const l = e.last;
  return h('p', { class: 'small muted' },
    l ? `Pruebas (${ago(l.finished_at)}): ${EVAL_STATUS[l.status] || l.status}, ${l.passed} de ${l.total}.` : `Pruebas: todavía no se corren (${e.cases} casos).`,
    l && l.failed.length ? h('span', { translate: 'no' }, ` ${l.failed.map((f) => [f.caso, ...(f.fallas || []), f.error].filter(Boolean).join(': ')).join(' · ')}`) : null,
    e.pending ? ' Pruebas pendientes: las corre el Entrenador en su siguiente turno.' : null);
}

/** Las decisiones del agente con su resultado y sus cifras, de 20 en 20. */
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
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Tarea'), h('th', {}, 'De'), h('th', {}, 'Para'), h('th', {}, 'Estado'), h('th', {}, 'Resultado'), h('th', {}, 'Acciones'))),
        h('tbody', {}, d.tasks.map((t) => h('tr', {},
          h('td', {}, h('div', { translate: 'no' }, t.title), h('div', { class: 'small muted' }, KIND[t.kind] || t.kind, ' · ', ago(t.created_at))),
          h('td', {}, who(d, t.from)), h('td', {}, who(d, t.to)),
          h('td', {}, STATUS[t.status] || t.status, t.attempts > 1 ? h('div', { class: 'small muted' }, `Intento ${t.attempts} de ${t.max_attempts}`) : null),
          h('td', { class: 'small', translate: 'no' }, resultText(t)),
          h('td', {}, OPEN.has(t.status) ? h('button', { class: 'small', onclick: () => cancel(t) }, 'Cancelar') : null)))))
      : h('p', { class: 'muted' }, 'Todavía no hay tareas. Dale una meta al Jefe para empezar.'));
}

function runsCard(d) {
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Turnos recientes'),
    d.runs.length
      ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Agente'), h('th', {}, 'Por qué'), h('th', {}, 'Cómo terminó'), h('th', { class: 'num' }, 'Costo'), h('th', {}, 'Qué hizo'))),
        h('tbody', {}, d.runs.map((r) => h('tr', {},
          h('td', {}, who(d, r.role), h('div', { class: 'small muted' }, ago(r.started_at))),
          h('td', {}, TRIGGER[r.trigger] || r.trigger), h('td', {}, RUN_STATUS[r.status] || r.status),
          h('td', { class: 'num' }, usd(r.cost_usd)),
          h('td', { class: 'small', translate: 'no' }, r.summary || r.error)))))
      : h('p', { class: 'muted' }, 'Ningún agente ha trabajado todavía.'));
}
