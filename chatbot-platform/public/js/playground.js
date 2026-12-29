import { dataLabel } from './bot.js';
import { api, fill, h, run, toast } from './core.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { aiLock, aiPaused } from './session.js';
import { teachDialog } from './unanswered.js';

const ACTION_LABEL = { paused: 'No respondió: el asistente no está activo en esta conversación', reply: 'Respondió', reply_with_image: 'Respondió con foto', handoff: 'Pasó la conversación a una persona', no_reply: 'No respondió', human: 'No respondió: la conversación está con una persona', inactive: 'No respondió: el asistente está apagado', error: 'Error' };

/** Traduce el motivo que se le dio a la IA a lenguaje para el dueño del negocio. */
function explainIssue(x) {
  const rules = [
    [/^Mencionaste datos que no están[^:]*: (.*?)\. Elimina.*$/s, (m) => `Quiso dar un dato que no está en tu información (${m[1]}). Se bloqueó.`],
    [/^No uses estas frases: (.*?)\.$/s, (m) => `Usó una frase prohibida (${m[1]}).`],
    [/^No hables de estos temas: (.*?)\. .*$/s, (m) => `Mencionó un tema prohibido (${m[1]}).`],
    [/^Trata al cliente de "usted".*$/s, () => 'Tuteó al cliente y está configurado "de usted".'],
    [/^Trata al cliente de "tú".*$/s, () => 'Habló de usted y está configurado "de tú".'],
    [/^La respuesta es demasiado larga.*$/s, () => 'La respuesta era más larga de lo configurado.'],
    [/^Un mensaje es demasiado largo.*$/s, () => 'Un mensaje era demasiado largo.'],
    [/^Dices que envías una imagen.*$/s, () => 'Prometió una foto que no está en tu catálogo.'],
    [/^Los IDs de imagen.*$/s, () => 'Quiso enviar una foto que no existe en tu catálogo.'],
    [/^El horario ".*" no está disponible.*$/s, () => 'Ofreció un horario que no está disponible en tu agenda.'],
    [/^El servicio ".*" no existe.*$/s, () => 'Quiso agendar un servicio que no existe.'],
    [/^Para agendar la llamada primero pide.*$/s, () => 'Quiso agendar una llamada sin tener el teléfono del cliente.'],
  ];
  for (const [re, fn] of rules) { const m = x.match(re); if (m) return fn(m); }
  return x;
}

/** Preguntas para comprobar que respeta la información y las reglas. */
const TEST_IDEAS = ['¿Cuánto cuesta?', '¿Qué horario tienen?', '¿Dónde están?', '¿Me haces un descuento?', '¿Tienen servicio a domicilio?', 'Quiero hablar con una persona'];

export async function tabPlayground(root, bot) {
  let previousSession;
  try { previousSession = localStorage.getItem('pg-session'); } catch { /* sin almacenamiento */ }
  const session = previousSession || Math.random().toString(36).slice(2, 10);
  let sending = false;
  try { localStorage.setItem('pg-session', session); } catch { /* sin storage */ }
  const chat = h('div', { class: 'chat' });
  const savedData = h('div', {}, h('p', { class: 'small muted' }, 'Aquí aparecerán los datos que el cliente comparta.'));
  const debug = h('div', { class: 'stack' }, h('p', { class: 'muted small' }, 'Después de cada respuesta verás qué hizo el asistente, si alguna regla obligó a corregirla y qué datos del cliente guardó.'));
  const input = h('textarea', { placeholder: 'Escribe como si fueras el cliente…', 'aria-label': 'Mensaje de prueba', onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } } });
  const btn = h('button', { class: 'primary', onclick: () => send() }, 'Enviar');

  /** Preguntas para empezar con un toque: dentro del chat vacío y, ya con mensajes, arriba de la caja de escribir. */
  const ideas = h('div', { class: 'test-ideas', role: 'group', 'aria-label': 'Preguntas de prueba' }, TEST_IDEAS.map((q) => h('button', { class: 'small', onclick: () => { if (sending) return; if (aiPaused()) return toast(aiPaused(), true); input.value = q; send(); } }, q)));
  const ideasBelow = h('div');
  const emptyChat = () => { fill(chat, h('div', { class: 'chat-start' }, h('p', {}, 'Toca una pregunta o escribe la tuya, como si fueras un cliente.'), ideas)); };

  /** Tras cada respuesta: corregirla ahí mismo y volver a preguntar, sin salir de la prueba. */
  const teachRow = h('div', { class: 'teach-row', role: 'status' });
  const drawTeach = (text, result) => {
    const missing = result.info_not_found || result.fallback_used;
    if (!missing && !['replied', 'handoff'].includes(result.status)) return fill(teachRow);
    const teach = async () => {
      if (!(await teachDialog(bot.id, { question: result.missing_question || text }))) return;
      const again = aiLock(h('button', { class: 'small primary', onclick: () => { if (!sending) send({ text }); } }, 'Preguntar otra vez'));
      fill(teachRow, h('span', { class: 'small' }, 'Ya lo aprendió. '), again);
      again.focus?.();
    };
    return fill(teachRow,
      h('span', { class: 'small' }, missing ? 'No tiene ese dato en su información. ' : '¿Debió contestar otra cosa? '),
      h('button', { class: `small${missing ? ' primary' : ''}`, onclick: teach }, 'Enseñarle la respuesta'));
  };

  /** Botones de un flujo: los del último mensaje se pueden tocar como lo haría el cliente; los anteriores solo se ven. */
  const buttonRow = (buttons, live) => h('div', { class: 'msg-buttons', role: 'group', 'aria-label': 'Botones del mensaje' }, buttons.map((b) => (b.kind === 'url'
    ? h('a', { class: 'chip', href: /^https:\/\//.test(b.url || '') ? b.url : '#', target: '_blank', rel: 'noopener noreferrer' }, icon('external', 14), b.label)
    : live ? h('button', { class: 'chip', onclick: () => send({ text: b.label, button: b.payload }) }, b.label) : h('span', { class: 'chip' }, b.label))));

  const bubble = (cls, content, img, extra = null) =>
    h('div', { class: `bubble ${cls}` }, img ? h('img', { src: `/api/images/${img.id}/file`, alt: img.code || 'Foto del catálogo', loading: 'lazy' }) : null, img ? h('div', { class: 'small muted with-icon' }, icon('image', 14), img.code) : null, typeof content === 'string' && content ? h('span', { translate: 'no' }, content) : content || null, extra);

  const load = async () => {
    const d = await api('GET', `/api/chatbots/${bot.id}/playground/${session}`);
    const last = d.messages.at(-1);
    if (!last) return emptyChat();
    if (ideas.parentNode !== ideasBelow) {
      // Mover los botones les quita el foco: pasa a la caja de escribir, no al inicio de la página.
      const focused = ideas.contains(document.activeElement);
      ideasBelow.append(ideas);
      if (focused) input.focus({ preventScroll: true });
    }
    fill(chat, ...d.messages.map((m) => bubble(m.sender === 'system' ? 'notify' : m.direction === 'in' ? 'in' : 'out', m.content, m.image_id ? { id: m.image_id, code: m.image_code } : null,
      Array.isArray(m.meta?.buttons) && m.meta.buttons.length ? buttonRow(m.meta.buttons, m === last) : m.meta?.choice ? h('div', { class: 'small' }, `Eligió: ${m.meta.choice}`) : null)));
    chat.scrollTop = chat.scrollHeight;
    showData(d.contact || {});
  };

  const showData = (c = {}) => { const labels = Object.fromEntries((bot.data_fields || []).map((f) => [f.key, f.label])); fill(savedData, c?.name || Object.keys(c?.data || {}).length ? h('ul', { class: 'small' }, c.name ? h('li', {}, `Nombre: ${c.name}`) : null, Object.entries(c.data || {}).filter(([k]) => !['nombre', 'name'].includes(k)).map(([k, v]) => h('li', {}, `${labels[k] || dataLabel(k)}: ${v}`))) : h('p', { class: 'small muted' }, 'Todavía no hay datos guardados.')); };

  /** `tap`: el cliente tocó un botón (va su texto y su identificador). */
  const send = async (tap = null) => {
    if (sending) return;
    if (aiPaused()) return toast(aiPaused(), true);
    const text = tap ? tap.text : input.value.trim();
    if (!text) return;
    sending = true;
    chat.scrollTop = chat.scrollHeight;
    btn.disabled = true;
    btn.textContent = 'Pensando…';
    fill(teachRow);
    const r = await run(() => api('POST', `/api/chatbots/${bot.id}/playground`, { session, text, ...(tap?.button ? { button: tap.button } : {}) }));
    sending = false;
    btn.disabled = false;
    btn.textContent = 'Enviar';
    if (!r) { toast('No se completó el envío. Conservamos tu mensaje; revisa el historial antes de reintentar.', true); return; }
    if (!tap && input.value.trim() === text) input.value = '';
    // Historial completo: incluye respuestas de reglas automáticas y notas del simulador.
    await load();
    for (const o of r.outputs.filter((x) => x.type === 'notify')) chat.append(bubble('notify', o.text));
    if (r.result.status === 'no_reply') chat.append(bubble('notify', '(la IA decidió no responder)'));
    if (r.result.status === 'human') chat.append(bubble('notify', '(conversación en modo humano: el bot no responde)'));
    if (r.result.status === 'paused') chat.append(bubble('notify', `(el asistente no responde: ${r.agent?.reason || 'en pausa'})`));
    if (r.result.status === 'error') chat.append(bubble('notify', `Error: ${r.result.error}`));
    chat.scrollTop = chat.scrollHeight;
    drawTeach(text, r.result);
    const c = r.contact || {};
    const attempts = r.result.attempts || [];
    const fixes = attempts.flatMap((a) => a.fixes);
    const rejected = attempts.filter((a) => a.retryable.length);
    const dataLabels = Object.fromEntries((bot.data_fields || []).map((f) => [f.key, f.label]));
    fill(savedData, c.name || Object.keys(c.data || {}).length
      ? h('ul', { class: 'small' }, c.name ? h('li', {}, 'Nombre: ', c.name) : null, Object.entries(c.data || {}).filter(([k]) => k !== 'nombre' && k !== 'name').map(([k, v]) => h('li', {}, `${dataLabels[k] || dataLabel(k)}: ${v}`)))
      : h('p', { class: 'small muted' }, 'Todavía no hay datos. Prueba a responder las preguntas del asistente.'));
    fill(debug,
      h('div', {}, h('strong', {}, 'Qué hizo: '), ACTION_LABEL[r.result.action] || ACTION_LABEL[r.result.status] || r.result.status,
        r.result.fallback_used ? h('div', { class: 'small' }, h('span', { class: 'badge orange' }, 'mensaje de respaldo'), ' La IA no logró una respuesta comprobable y se envió tu mensaje de respaldo.') : null,
        r.result.info_not_found ? h('div', { class: 'small' }, h('span', { class: 'badge orange' }, 'dato no encontrado'), ' Le preguntaron algo que no está en su Información.') : null),
      r.result.status === 'paused' ? null : h('div', {}, h('strong', {}, 'Revisión de reglas: '),
        !rejected.length && !fixes.length ? h('span', { class: 'badge green' }, 'cumplió todo a la primera') : null,
        rejected.length ? h('div', { class: 'small' }, h('span', { class: 'badge orange' }, `${rejected.length} ${rejected.length === 1 ? 'respuesta rehecha' : 'respuestas rehechas'}`), h('ul', { class: 'muted' }, [...new Set(rejected.flatMap((a) => a.retryable).map(explainIssue))].map((x) => h('li', {}, x))),
          // Lo que la IA intentó responder y no se envió: para ajustar las instrucciones o la información sin entrar al servidor.
          rejected.filter((a) => a.draft?.length).map((a, i) => h('details', { class: 'small' }, h('summary', {}, `Lo que intentó responder (no se envió)${rejected.length > 1 ? ` · intento ${i + 1}` : ''}`), h('div', { class: 'pre muted' }, a.draft.join('\n\n'))))) : null,
        fixes.length ? h('div', { class: 'small' }, h('span', { class: 'badge' }, 'ajustes automáticos'), h('ul', { class: 'muted' }, fixes.map((x) => h('li', {}, x)))) : null),
      h('div', {}, h('strong', {}, 'Conversación: '),
        r.conversation?.status === 'human' ? h('span', { class: 'badge orange' }, 'pasó con una persona (el asistente ya no responde)')
          : r.result.action === 'handoff' && r.conversation?.status === 'bot' ? h('span', {}, h('span', { class: 'badge orange' }, 'avisó al equipo'), ' y sigue atendiendo')
          : r.conversation?.status === 'closed' ? h('span', { class: 'badge' }, 'cerrada (si escribes de nuevo, empieza otra vez)')
          : r.agent && !r.agent.on ? h('span', {}, h('span', { class: 'badge orange' }, r.agent.state === 'waiting' ? 'esperando palabra de activación' : `asistente en pausa: ${r.agent.reason}`), ' ',
              h('button', { class: 'small', onclick: async () => { if (await run(() => api('POST', `/api/conversations/${r.conversation.id}/release`), 'Asistente reactivado')) chat.append(bubble('notify', '(asistente reactivado)')); } }, 'Reactivar asistente'))
          : h('span', { class: 'badge green' }, 'la atiende el asistente')),
      h('div', {}, h('strong', {}, 'Qué se activó: '),
        r.events?.length ? h('ul', { class: 'small' }, r.events.map((e) => h('li', { class: e.level === 'error' ? 'error' : '' }, e.message))) : h('span', { class: 'muted small' }, 'ninguna regla ni cambio')),
      c.notes?.length ? h('div', {}, h('strong', {}, 'Lo que recuerda: '), h('ul', { class: 'small' }, c.notes.map((n) => h('li', {}, n)))) : null,
      r.result.thinking ? h('details', { class: 'small' }, h('summary', {}, 'Por qué respondió así'), h('p', { class: 'muted' }, r.result.thinking)) : null,
      r.conversation?.summary ? h('details', { class: 'small' }, h('summary', {}, 'Resumen de memoria'), h('div', { class: 'pre muted' }, r.conversation.summary)) : null,
    );
  };

  const reset = async () => {
    if (sending) return;
    if (!(await run(() => api('DELETE', `/api/chatbots/${bot.id}/playground/${session}`), 'Conversación reiniciada'))) return;
    const ns = Math.random().toString(36).slice(2, 10);
    try { localStorage.setItem('pg-session', ns); } catch { /* */ }
    render();
  };

  root.append(
    h('div', { class: 'split' },
      h('div', { class: 'card' },
        h('div', { class: 'row between' }, h('h2', { style: 'margin:0' }, 'Simulador'), h('button', { class: 'small', onclick: reset }, 'Reiniciar conversación')),
        h('p', { class: 'muted small' }, 'Responde igual que en WhatsApp, aunque el agente esté apagado. Aquí no se le envía nada a nadie.'),
        chat,
        teachRow,
        ideasBelow,
        h('div', { class: 'composer' }, input, aiLock(btn))),
      h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Datos guardados automáticamente'), savedData, h('details', {}, h('summary', {}, 'Detalles de la respuesta'), debug)),
    ),
  );
  emptyChat();
  load().catch(() => undefined);

}
