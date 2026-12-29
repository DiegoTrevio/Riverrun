import { api, area, confirmAction, field, h, num, poll, run, state, text, toast, LOCALE } from './core.js';
import { icon, networkIcon } from './icons.js';
import { render } from './main.js';
import { withAcct } from './session.js';
import { dayKey, networkLabel, publicationCard } from './social-posts.js';

/**
 * Campaña de redes: escribes qué quieres lograr y la IA arma varias publicaciones en borrador repartidas en tus fechas.
 * Aquí se revisan, se les pone foto o video, se programan todas juntas y se ve cómo van.
 */

const HOME = '#/publicaciones/campana';
const plainDate = (d) => new Intl.DateTimeFormat(LOCALE, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${d}T12:00:00Z`));
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const posts = (n) => (n === 1 ? '1 publicación' : `${n} publicaciones`);

export async function viewSocialCampaigns(root, sub) {
  if (!state.meta.zernio_enabled) {
    root.append(h('h1', {}, 'Campañas de redes'), h('p', { class: 'banner warn' }, 'Las redes sociales no están activadas en esta instalación. Pide al administrador de la plataforma que configure Zernio.'));
    return;
  }
  if (sub === 'nueva') return newCampaign(root);
  return sub ? campaign(root, sub) : list(root);
}

/* ------------------------------ Lista ------------------------------ */

async function list(root) {
  const data = await api('GET', withAcct('/api/social-campaigns'));
  if (!root.isConnected) return;
  root.append(
    h('a', { href: '#/publicaciones', class: 'breadcrumb' }, '← Publicaciones'),
    h('div', { class: 'row between wrap', style: 'gap:12px' },
      h('h1', { style: 'margin:0' }, 'Campañas de redes'),
      h('a', { class: 'btn primary', href: `${HOME}/nueva` }, '+ Nueva campaña')),
    h('p', { class: 'muted' }, 'Cuéntale a la IA qué quieres lograr y arma varias publicaciones con sus fechas. Nada sale hasta que tú las revisas y las programas.'));
  if (!data.items.length) {
    root.append(h('div', { class: 'card empty' }, h('p', {}, 'Todavía no hay campañas.')));
    return;
  }
  root.append(h('div', { class: 'stack' }, data.items.map((c) => h('div', { class: 'card social-publication' },
    h('div', { class: 'social-pub-head' },
      h('a', { href: `${HOME}/${c.id}`, translate: 'no' }, h('strong', {}, c.name)),
      h('span', { class: 'small muted' }, `${plainDate(c.starts_on)} – ${plainDate(c.ends_on)}`)),
    h('div', { class: 'row wrap', style: 'gap:6px;margin-top:10px' },
      h('span', { class: 'badge' }, posts(c.total)),
      c.drafts ? h('span', { class: 'badge orange' }, `${c.drafts} en borrador`) : null,
      c.scheduled ? h('span', { class: 'badge' }, `${c.scheduled} por salir`) : null,
      c.published ? h('span', { class: 'badge green' }, `${c.published} publicadas`) : null,
      c.failed ? h('span', { class: 'badge red' }, `${c.failed} con error`) : null)))));
}

/* ------------------------------ Nueva ------------------------------ */

async function newCampaign(root) {
  const [data, limits] = await Promise.all([api('GET', withAcct('/api/social-publications?month=1970-01')), api('GET', withAcct('/api/social-campaigns'))]);
  if (!root.isConnected) return;
  root.append(h('a', { href: HOME, class: 'breadcrumb' }, '← Campañas de redes'), h('h1', {}, 'Nueva campaña de redes'));
  if (!data.accounts.length) {
    root.append(h('div', { class: 'card' }, h('p', {}, 'Conecta Instagram, Facebook, LinkedIn, TikTok, YouTube u otra red para publicar desde aquí.'), h('a', { class: 'btn', href: '#/redes' }, 'Conectar redes')));
    return;
  }
  const start = addDays(dayKey(new Date().toISOString(), data.timezone), 1);
  const c = { client_ref: crypto.randomUUID(), name: '', goal: '', offer: '', guidelines: '', starts_on: start, ends_on: addDays(start, 13), time: '10:00', posts: 6 };
  const selected = new Set(data.accounts.length === 1 ? [data.accounts[0].id] : []);
  const wait = h('p', { class: 'small muted', role: 'status' });
  const create = h('button', { class: 'primary', onclick: async () => {
    if (!selected.size) return toast('Elige al menos una red', true);
    create.disabled = true;
    wait.textContent = 'Escribiendo la campaña… puede tardar hasta un minuto.';
    const r = await run(() => api('POST', withAcct('/api/social-campaigns'), { ...c, posts: Number(c.posts), accounts: [...selected] }), 'Campaña lista para revisar');
    create.disabled = false;
    wait.textContent = '';
    if (r && root.isConnected) location.hash = `${HOME}/${r.id}`;
  } }, icon('wand', 16), ' Armar campaña');
  root.append(h('div', { class: 'card stack' },
    field('Nombre de la campaña', text(c, 'name', { maxlength: 120, placeholder: 'Promo de verano' })),
    field('¿Qué quieres lograr?', area(c, 'goal', { rows: 3, maxlength: 600, placeholder: 'Que más familias reserven la suite para vacaciones' })),
    field('Oferta o mensaje principal (opcional)', area(c, 'offer', { rows: 2, maxlength: 600, placeholder: '3 noches por el precio de 2, hasta el 31 de agosto' }), 'Escribe aquí precios, descuentos y condiciones: la IA no los inventa.'),
    field('Indicaciones para esta campaña (opcional)', area(c, 'guidelines', { rows: 2, maxlength: 1000, placeholder: 'Habla de la terraza en todas. No menciones a la competencia. Fotos sin personas.' }),
      h('span', {}, 'Cómo debe ser y qué no debe aparecer. Lo que vale siempre se escribe una sola vez en ', h('a', { href: '#/identidad' }, 'Identidad'), '.')),
    field('Redes', h('div', { class: 'stack' }, data.accounts.map((a) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: selected.has(a.id), onchange: (e) => { if (e.target.checked) selected.add(a.id); else selected.delete(a.id); } }),
      ' ', networkIcon(a.platform, 16), ` ${networkLabel(a.platform)}${a.username ? ` · @${a.username}` : a.display_name ? ` · ${a.display_name}` : ''}`)))),
    h('div', { class: 'row wrap', style: 'gap:12px' },
      field('Empieza', text(c, 'starts_on', { type: 'date' })),
      field('Termina', text(c, 'ends_on', { type: 'date' })),
      field(`Hora (${data.timezone})`, text(c, 'time', { type: 'time' })),
      field('Publicaciones', num(c, 'posts', { min: 2, max: limits.max_posts, step: 1 }), `De 2 a ${limits.max_posts}, repartidas en esas fechas.`)),
    h('div', { class: 'row' }, create, h('a', { class: 'btn secondary', href: HOME }, 'Volver')),
    wait));
}

/* ------------------------------ Una campaña ------------------------------ */

/** Lo propio de una campaña en la tarjeta de cada publicación: idea de foto, datos por confirmar y lo que le falta. */
function campaignNotes(c, p) {
  if (p.status !== 'borrador') {
    return p.comments ? h('p', { class: 'small', style: 'margin:10px 0 0' }, h('a', { href: '#/comentarios' }, p.comments === 1 ? '1 comentario' : `${p.comments} comentarios`)) : null;
  }
  const confirm = async () => { if (await run(() => api('POST', withAcct(`/api/social-campaigns/${c.id}/posts/${p.id}/confirm`)), 'Datos confirmados')) render(); };
  const accept = async () => { if (await run(() => api('POST', withAcct(`/api/social-campaigns/${c.id}/posts/${p.id}/confirm`)), 'Publicación aceptada')) render(); };
  return h('div', { class: 'stack', style: 'gap:8px;margin-top:10px' },
    p.plan.visual && !p.media.length ? h('p', { class: 'small muted', style: 'margin:0' }, 'Idea para la foto o el video: ', h('span', { translate: 'no' }, p.plan.visual)) : null,
    p.plan.review.length ? h('div', { class: 'banner warn' },
      h('p', { style: 'margin:0 0 8px' }, 'Estos datos no están en la información de tu negocio. Corrígelos o confirma que son ciertos: ', h('strong', { translate: 'no' }, p.plan.review.join(', '))),
      p.plan.rules.length ? h('button', { class: 'small', onclick: accept }, 'Los datos son correctos: usarla así')
        : h('button', { class: 'small', onclick: confirm }, 'Son correctos')) : null,
    p.plan.rules.length ? h('div', { class: 'banner warn' },
      h('p', { style: 'margin:0 0 8px' }, 'Puede que no siga tus lineamientos. Edítala, o úsala así si te parece bien:'),
      h('ul', { style: 'margin:0 0 8px', translate: 'no' }, p.plan.rules.map((r) => h('li', {}, r))),
      p.plan.review.length ? null : h('button', { class: 'small', onclick: accept }, 'Usarla así')) : null,
    p.missing.length ? h('ul', { class: 'small error', style: 'margin:0' }, p.missing.map((m) => h('li', {}, m))) : null,
    p.ready ? h('p', { class: 'small with-icon', style: 'margin:0' }, icon('check', 14), 'Lista para programar') : null);
}

async function campaign(root, id) {
  const c = await api('GET', withAcct(`/api/social-campaigns/${id}`));
  if (!root.isConnected) return;
  const s = c.summary;
  const act = async (method, path, done) => {
    const r = await run(() => api(method, withAcct(`/api/social-campaigns/${id}${path}`)));
    if (!r) return;
    for (const p of r.problems || []) toast(p.reason, true);
    done(r);
  };
  const schedule = async () => {
    if (!(await confirmAction(s.ready === 1 ? 'Se programará 1 publicación y saldrá en su fecha. La escribió la IA: revisa que lo que dice sea cierto.' : `Se programarán ${s.ready} publicaciones y cada una saldrá en su fecha. Las escribió la IA: revisa que lo que dicen sea cierto.`, 'Programar'))) return;
    await act('POST', '/schedule', (r) => { if (r.scheduled) toast(r.scheduled === 1 ? '1 publicación programada' : `${r.scheduled} publicaciones programadas`); render(); });
  };
  const stop = async () => {
    if (!(await confirmAction('Lo que falta por salir volverá a borrador. Lo que ya se publicó se queda en tus redes.', 'Detener'))) return;
    await act('POST', '/stop', (r) => { if (!r.problems.length) toast('Campaña detenida'); render(); });
  };
  const remove = async () => {
    if (!(await confirmAction('¿Borrar esta campaña y sus borradores? Lo que ya se publicó se queda.', 'Borrar'))) return;
    await act('DELETE', '', () => { toast('Campaña borrada'); location.hash = HOME; });
  };
  const stat = (n, label) => h('div', { class: 'campaign-stat' }, h('strong', {}, String(n)), h('span', { class: 'small muted' }, label));
  root.append(
    h('a', { href: HOME, class: 'breadcrumb' }, '← Campañas de redes'),
    h('h1', { translate: 'no' }, c.name),
    h('p', { class: 'muted' }, `${plainDate(c.starts_on)} – ${plainDate(c.ends_on)} · `, h('span', { translate: 'no' }, c.goal)),
    h('div', { class: 'card' },
      h('div', { class: 'campaign-stats' }, stat(s.ready, 'Listas'), stat(s.incomplete, 'Por completar'), stat(s.scheduled, 'Por salir'), stat(s.published, 'Publicadas'), s.failed ? stat(s.failed, 'Con error') : null, stat(s.comments, 'Comentarios')),
      h('div', { class: 'row wrap', style: 'gap:8px;margin-top:14px' },
        s.ready ? h('button', { class: 'primary', onclick: schedule }, s.ready === 1 ? 'Programar la que está lista' : `Programar las ${s.ready} listas`) : null,
        c.posts.some((p) => p.status === 'programada') ? h('button', { class: 'secondary', onclick: stop }, 'Detener campaña') : null,
        !s.scheduled ? h('button', { class: 'danger', onclick: remove }, 'Borrar campaña') : null)),
    h('div', { class: 'stack' }, c.posts.map((p) => publicationCard(p, c.timezone, { withDay: true, notes: campaignNotes(c, p) }))));
  if (c.posts.some((p) => p.status === 'enviando' || p.status === 'publicando')) poll(async () => { render(); }, 10000, root);
}
