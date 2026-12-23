import { api, h, run, toast } from './core.js';
import { withAcct } from './session.js';

/**
 * Lo que proponen «Ideas de fotos» e «Ideas de video (guiones)»: cada idea se guarda, se descarta o se convierte en un
 * trabajo con el formulario ya lleno. No gasta: el costo se ve y se confirma al crear.
 */

/** Los guiones de un trabajo «Ideas de video», con lo que se pidió (voz, idioma y duración). */
export function scriptsOf(assets, jobs) {
  return assets.filter((a) => a.kind === 'json' && Array.isArray(a.meta?.copy?.guiones)).flatMap((a) => {
    const options = jobs.find((j) => j.id === a.job_id)?.options || {};
    return a.meta.copy.guiones.filter((g) => g?.titulo && Array.isArray(g.escenas)).map((g, i) => ({ id: `${a.id}-${i}`, guion: g, options }));
  });
}

/** El trabajo y los valores con que se abre el formulario para hacer el video de un guion. */
export function videoFrom({ guion, options }) {
  const { voz, idioma, duracion, presentador } = options;
  const script = { titulo: guion.titulo || '', escenas: guion.escenas.slice(0, 6).map((s) => ({ visual: s.visual || '', voz: s.voz || '' })), cierre: guion.cierre || '' };
  const values = { guion: script, ...(idioma ? { idioma } : {}), ...(duracion ? { duracion } : {}) };
  return voz === 'presentador'
    ? { kind: 'video_presentador', values: { ...values, ...(presentador ? { presentador } : {}) } }
    : { kind: 'video_guion', values: { ...values, ...(voz ? { voz } : {}) } };
}

/** Los archivos que ya se ven como tarjetas no se repiten como descarga. */
export const isIdeasFile = (a) => a.kind === 'json' && (a.format === 'ideas' || Array.isArray(a.meta?.copy?.guiones));

export function ideasCard(ideas, assets, jobs, form) {
  const scripts = scriptsOf(assets, jobs);
  const box = h('section', { class: 'card stack', 'aria-labelledby': 'cr-ideas' });
  const list = h('ul', { class: 'cr-ideas' });
  let live = ideas.filter((i) => i.status !== 'discarded');
  if (!live.length && !scripts.length) return h('div', { hidden: true });

  const setStatus = async (idea, status) => {
    if (!(await run(() => api('PATCH', withAcct(`/api/creative/ideas/${idea.id}`), { status })))) return false;
    live = live.map((i) => (i.id === idea.id ? { ...i, status } : i)).filter((i) => i.status !== 'discarded');
    draw();
    return true;
  };
  const ideaItem = (i) => h('li', { 'data-idea': i.id },
    h('div', { class: 'row between wrap', style: 'gap:8px' }, h('strong', { translate: 'no' }, i.title), i.status === 'saved' ? h('span', { class: 'badge green' }, 'Guardada') : null),
    i.angle ? h('p', { class: 'small muted', translate: 'no' }, i.angle) : null,
    h('p', { class: 'small', translate: 'no' }, i.brief),
    h('div', { class: 'row wrap', style: 'gap:6px' },
      h('button', { class: 'small primary', 'aria-label': `Crear esta foto: ${i.title}`, onclick: () => form.open('variaciones', { brief: i.brief, cantidad: 1 }) }, 'Crear esta foto'),
      i.status !== 'saved' ? h('button', { class: 'small secondary', 'aria-label': `Guardar la idea: ${i.title}`, onclick: () => setStatus(i, 'saved') }, 'Guardar') : null,
      h('button', { class: 'small secondary', 'aria-label': `Descartar la idea: ${i.title}`, onclick: async () => { if (await setStatus(i, 'discarded')) toast('Idea descartada'); } }, 'Descartar')));
  const scriptItem = (s) => h('li', {},
    h('strong', { translate: 'no' }, s.guion.titulo),
    s.guion.angulo ? h('p', { class: 'small muted', translate: 'no' }, s.guion.angulo) : null,
    h('ol', { class: 'small', translate: 'no' }, s.guion.escenas.map((e) => h('li', {}, e.visual, e.voz ? h('span', { class: 'muted' }, ` «${e.voz}»`) : null))),
    s.guion.cierre ? h('p', { class: 'small', translate: 'no' }, s.guion.cierre) : null,
    h('div', { class: 'row' }, h('button', { class: 'small primary', 'aria-label': `Hacer este video: ${s.guion.titulo}`, onclick: () => { const v = videoFrom(s); form.open(v.kind, v.values); } }, 'Hacer este video')));
  const draw = () => {
    // Las guardadas primero; dentro de cada grupo, las más nuevas.
    const sorted = [...live].sort((a, b) => Number(b.status === 'saved') - Number(a.status === 'saved'));
    list.replaceChildren(...sorted.map(ideaItem));
    list.hidden = !sorted.length;
    box.hidden = !sorted.length && !scripts.length;
  };
  box.append(h('h2', { id: 'cr-ideas' }, 'Ideas'),
    h('p', { class: 'muted small' }, 'Elige una y se llena el formulario; antes de crear ves cuánto cuesta y puedes cambiar lo que quieras.'),
    list,
    scripts.length ? h('h3', {}, 'Guiones de video') : null,
    scripts.length ? h('ul', { class: 'cr-ideas' }, scripts.map(scriptItem)) : null);
  draw();
  return box;
}
