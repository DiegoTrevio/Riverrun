import { ago, api, area, confirmAction, dialog, fill, h, lines, poll, run, select, text } from './core.js';
import { render } from './main.js';
import { withAcct } from './session.js';

/* ------------------------------ Equipo de agentes ------------------------------ */
// Trece agentes con su propia bandeja, memoria, herramientas, tope y horario. Aquí se encienden, se ajustan, se les da
// una meta y se ve qué se pasaron entre ellos. Lo que cambia algo de verdad queda en el Copiloto para que lo apruebes.

const STATUS = { open: 'En su bandeja', claimed: 'Trabajando', waiting: 'Esperando a otro agente', done: 'Terminada', failed: 'No se pudo', cancelled: 'Cancelada', expired: 'Caducó' };
const RUN_STATUS = { running: 'En curso', ok: 'Terminó', error: 'Falló', skipped: 'No corrió' };
const TRIGGER = { horario: 'Por horario', tarea: 'Por una tarea', manual: 'Lo corriste tú' };
const AUTONOMY = { read: 'Solo mira y avisa', approve: 'Propone y tú apruebas', reversible: 'Hace lo que se puede deshacer' };
const AUTONOMY_ORDER = ['read', 'approve', 'reversible'];
const KIND = { objetivo: 'Meta', plan: 'Parte del plan', brief_creativo: 'Encargo de contenido', revision_marca: 'Revisión de marca', pieza_lista: 'Pieza lista', campana_lista: 'Campaña lista', hallazgo: 'Hallazgo', reporte: 'Reporte', aviso: 'Aviso' };
const DAYS = [['mon', 'Lunes'], ['tue', 'Martes'], ['wed', 'Miércoles'], ['thu', 'Jueves'], ['fri', 'Viernes'], ['sat', 'Sábado'], ['sun', 'Domingo']];
const CANAL = [['anuncio_whatsapp', 'Anuncio a WhatsApp'], ['redes', 'Redes sociales'], ['catalogo', 'Catálogo'], ['otro', 'Otro']];
const OPEN = new Set(['open', 'claimed', 'waiting']);
const usd = (n) => `US$${Number(n || 0).toFixed(2)}`;
const hourLabel = (n) => `${String(n).padStart(2, '0')}:00`;

function scheduleText(s) {
  if (!s || s.kind === 'off') return 'Solo cuando le llega una tarea';
  if (s.kind === 'hourly') return 'Cada hora';
  if (s.kind === 'daily') return `Diario a las ${hourLabel(s.hour)}`;
  return `Cada ${(DAYS.find(([k]) => k === s.day)?.[1] || s.day).toLowerCase()} a las ${hourLabel(s.hour)}`;
}

const who = (agents, key) => (key === 'owner' ? 'Tú' : agents.find((a) => a.role === key)?.title || key);

export async function viewTeam(root) {
  const data = await api('GET', withAcct('/api/team'));
  const tasksBox = h('div', {});
  const runsBox = h('div', {});
  const paint = (d) => { fill(tasksBox, tasksCard(d)); fill(runsBox, runsCard(d)); };
  root.append(
    h('div', { class: 'row between' }, h('h1', {}, 'Equipo de agentes'), h('button', { onclick: () => render() }, 'Actualizar')),
    h('p', { class: 'help' }, 'Cada agente trabaja solo en lo suyo y se pasan el trabajo por tareas. Nada llega a tus clientes ni gasta dinero sin tu aprobación: lo que propongan queda en el Copiloto, en la conversación del agente.'),
    goalCard(data),
    h('h2', {}, 'Agentes'),
    h('div', { class: 'grid' }, data.agents.map((a) => agentCard(a))),
    tasksBox,
    runsBox,
  );
  paint(data);
  poll(async () => paint(await api('GET', withAcct('/api/team'))), 15000, root);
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
    fill(toBox, labeled('Para', select(f, 'to', kind.to.map((r) => [r, who(data.agents, r)]))));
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
      if (!r.agent_enabled) await dialog('El agente está apagado', h('p', {}, `${who(data.agents, f.to)} tiene la tarea en su bandeja; empieza a trabajar cuando lo enciendas.`), 'Entendido');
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
      a.enabled ? h('button', { onclick: async () => { const r = await run(() => api('POST', withAcct(`/api/team/agents/${a.role}/run`), {})); if (r) { await dialog(a.title, h('p', {}, r.started ? 'Empezó a trabajar; actualiza en un momento para ver lo que hizo.' : 'Ya está trabajando; espera a que termine.'), 'Entendido'); render(); } } }, 'Trabajar ahora') : null,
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
          h('td', {}, who(d.agents, t.from)), h('td', {}, who(d.agents, t.to)),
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
          h('td', {}, who(d.agents, r.role), h('div', { class: 'small muted' }, ago(r.started_at))),
          h('td', {}, TRIGGER[r.trigger] || r.trigger), h('td', {}, RUN_STATUS[r.status] || r.status),
          h('td', { class: 'num' }, usd(r.cost_usd)),
          h('td', { class: 'small', translate: 'no' }, r.summary || r.error)))))
      : h('p', { class: 'muted' }, 'Ningún agente ha trabajado todavía.'));
}
