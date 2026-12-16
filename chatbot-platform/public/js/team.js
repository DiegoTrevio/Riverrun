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
  variantes: 'Variantes a probar', ganadora: 'Variante ganadora', campana_lista: 'Campaña lista', resultados_anuncios: 'Resultados de anuncios',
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

function scheduleText(s) {
  if (!s || s.kind === 'off') return 'Solo cuando le llega una tarea';
  if (s.kind === 'hourly') return 'Cada hora';
  if (s.kind === 'daily') return `Diario a las ${hourLabel(s.hour)}`;
  return `Cada ${(DAYS.find(([k]) => k === s.day)?.[1] || s.day).toLowerCase()} a las ${hourLabel(s.hour)}`;
}

// Un agente que ya no existe (p. ej. el Reporte semanal, que ahora hace el Jefe) sigue con su nombre en el historial.
const who = (d, key) => (key === 'owner' ? 'Tú' : key === 'sistema' ? 'Riverrun' : d.agents.find((a) => a.role === key)?.title || d.retired_roles?.[key] || key);

export async function viewTeam(root) {
  const data = await api('GET', withAcct('/api/team'));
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
    h('div', { class: 'row between' }, h('h1', {}, 'Equipo de agentes'), h('button', { onclick: () => render() }, 'Actualizar')),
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
      ? 'Te llega un solo resumen al día, en el turno del Jefe. En el momento solo te avisamos lo urgente: una campaña pausada por gastar de más, un problema de pago o de precio, o un agente detenido por su presupuesto. Nada se aprueba solo.'
      : 'Con el Jefe encendido te llega un solo resumen al día; sin él, cada aviso te llega en el momento. Nada se aprueba solo.'),
    total
      ? h('ul', {}, a.proposals.map((p) => h('li', { class: 'row between' },
        h('span', {}, p.title, ': ', p.count === 1 ? '1 propuesta' : `${p.count} propuestas`),
        h('button', { class: 'small', onclick: () => open(p) }, 'Abrir en el Copiloto'))))
      : h('p', { class: 'muted' }, 'Ninguna propuesta espera tu aprobación.'),
    a.queued.length
      ? h('div', {}, h('h3', {}, 'Para tu próximo resumen'),
        h('ul', { translate: 'no' }, a.queued.map((q) => h('li', {}, h('strong', {}, KIND[q.kind] || q.kind), ' · ', who(d, q.source), ': ', q.title, ' ', h('span', { class: 'small muted' }, ago(q.created_at))))))
      : null);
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
    a.role === 'entrenador' ? h('p', { class: 'small muted' }, 'La calificación de cada agente llega en la siguiente etapa: por ahora revisa el trabajo del equipo y le avisa al Jefe, sin puntajes.') : null,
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
      a.kind === 'ia' ? h('button', { onclick: () => showNotes(a) }, 'Memoria') : null));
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
