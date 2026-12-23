import { ago, api, area, dialog, field, fill, h, run, text, toast } from './core.js';

/* ------------------------------ Lo que el agente no supo contestar ------------------------------ */

/**
 * Enseñarle una respuesta: la pregunta y lo que debe contestar. Queda en su Información y la usa desde el siguiente
 * mensaje. Devuelve true si se guardó. `key`: la pregunta pendiente que se está contestando.
 */
export async function teachDialog(botId, { question = '', answer = '', key } = {}) {
  const m = { question, answer };
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const content = h('div', {},
    h('p', { class: 'muted small', style: 'margin-top:0' }, 'La usará desde el siguiente mensaje, aunque le pregunten con otras palabras. Después la puedes cambiar en Información.'),
    field('Pregunta del cliente', text(m, 'question', { maxlength: 200, placeholder: '¿Tienen estacionamiento?' }), 'Quita nombres, direcciones o teléfonos del cliente: queda guardada en la información de tu agente.'),
    field('Qué debe contestar', area(m, 'answer', { maxlength: 5000, placeholder: 'Sí, hay estacionamiento gratis para clientes en la parte de atrás.' }), 'Escribe el dato completo, sin nombres ni datos de un cliente. El agente lo dice con sus palabras.'),
    error);
  const valid = () => {
    const problem = m.question.trim().length < 3 ? 'Escribe la pregunta.' : !m.answer.trim() ? 'Escribe qué debe contestar.' : '';
    error.textContent = problem;
    error.hidden = !problem;
    return !problem;
  };
  if (!(await dialog('Enséñale la respuesta', content, 'Enseñar', valid))) return false;
  const saved = await run(() => api('POST', `/api/chatbots/${botId}/unanswered/teach`, { question: m.question.trim(), answer: m.answer.trim(), ...(key ? { key } : {}) }));
  if (!saved) return false;
  toast(saved.updated ? 'Listo: actualizamos la respuesta que ya tenía' : 'Listo: tu agente ya sabe contestarlo');
  return true;
}

const SHOWN = 5;

/** Preguntas reales de clientes que se quedaron sin respuesta, con «Enseñar» a un clic. Vacío si no hay ninguna. */
export async function unansweredCard(bot, onTaught) {
  const box = h('div');
  let all = false;
  const load = async () => {
    const d = await api('GET', `/api/chatbots/${bot.id}/unanswered`).catch(() => null);
    draw(d?.questions || []);
  };
  const row = (q) => h('li', { class: 'unanswered-row' },
    h('div', { class: 'unanswered-text' },
      h('strong', { translate: 'no' }, q.question),
      h('div', { class: 'small muted' },
        q.times === 1 ? 'La hicieron 1 vez' : `La hicieron ${q.times} veces`, ' · ', ago(q.last_at),
        q.conversations.map((c) => [' · ', h('a', { href: `#/conversation/${c.id}` }, c.name ? `Ver el chat de ${c.name}` : 'Ver el chat')]))),
    h('div', { class: 'row' },
      h('button', { class: 'small primary', 'aria-label': `Enseñar la respuesta a: ${q.question}`, onclick: async () => { if (await teachDialog(bot.id, { question: q.question, key: q.key })) await (onTaught || load)(); } }, 'Enseñar'),
      h('button', { class: 'small', 'aria-label': `No hace falta contestar: ${q.question}`, title: 'Quitarla de la lista', onclick: async () => { if (await run(() => api('POST', `/api/chatbots/${bot.id}/unanswered/dismiss`, { key: q.key }), 'Quitada de la lista')) await load(); } }, 'No hace falta')));
  const draw = (list) => fill(box, list.length ? h('section', { class: 'card unanswered', id: 'preguntas-sin-respuesta', 'aria-labelledby': 'unanswered-title' },
    h('h2', { id: 'unanswered-title', style: 'margin-top:0' }, 'Lo que no supo contestar'),
    h('p', { class: 'small muted' }, 'Tus clientes preguntaron esto y no está en su información. Escribe la respuesta una vez y tu agente la dará desde ahora.'),
    h('ul', { class: 'unanswered-list' }, (all ? list : list.slice(0, SHOWN)).map(row)),
    !all && list.length > SHOWN ? h('button', { class: 'small', onclick: () => { all = true; draw(list); } }, `Ver las ${list.length}`) : null) : null);
  await load();
  return box;
}
