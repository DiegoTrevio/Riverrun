import { api, fill, fmtDate, h, LOCALE, run, state } from './core.js';
import { adSteps, destinationOf, postSteps, progress } from './campaign-steps.js';
import { icon } from './icons.js';
import { render } from './main.js';
import { isSuper, withAcct } from './session.js';

/**
 * Campañas: la entrada a todo lo que se hace para atraer clientes. Dos caminos (publicar en tus redes o pagar un anuncio
 * que abre WhatsApp), cada uno con lo que le falta y un solo botón para lo que sigue, y abajo lo más reciente.
 */

const AD = {
  draft: ['', 'Borrador'], checked: ['green', 'Revisado'], launching: ['orange', 'Lanzando…'], unconfirmed: ['orange', 'Sin confirmar'], launched: ['green', 'Publicado'],
  paused: ['', 'Pausado'], failed: ['red', 'No se publicó'],
};
const RECENT = 6;

const money = (amount, currency) => {
  try { return new Intl.NumberFormat(LOCALE, { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount); } catch { return String(amount); }
};

/** Autoriza la cuenta de anuncios de Meta sin pasar por la pantalla de Anuncios. */
async function connectMeta(e) {
  const button = e.currentTarget;
  button.disabled = true;
  const r = await run(() => api('POST', withAcct('/api/ads/connect'), { network: 'meta' }));
  if (r?.authUrl) { location.href = r.authUrl; return; }
  button.disabled = false;
  if (r?.kind === 'connected') render();
}

/** El botón de un paso (nada si solo lo puede resolver el administrador de la plataforma). */
function stepAction(step, primary) {
  if (!step.action) return null;
  const cls = primary ? 'primary' : 'small secondary';
  return step.connect ? h('button', { class: cls, onclick: connectMeta }, step.action) : h('a', { class: `btn ${cls}`, href: step.href }, step.action);
}

/** Un camino: qué es, lo que falta y un solo botón principal (empezar, o el paso que lo impide). */
function pathCard({ id, ico, title, about, steps, start }) {
  const p = progress(steps);
  const done = steps.length - p.pending.length;
  return h('section', { class: 'card campaign-path', 'aria-labelledby': id },
    h('h2', { id, class: 'with-icon' }, icon(ico, 20), title),
    h('p', { class: 'muted' }, about),
    p.pending.length ? [
      h('p', { class: 'small', style: 'margin-bottom:6px' }, h('strong', {}, p.ready ? 'Ya puedes empezar. Te conviene además:' : `Antes de empezar: ${done} de ${steps.length} pasos listos`)),
      h('ul', { class: 'checklist-items' }, (p.ready ? p.pending : steps).map((s) => h('li', { class: s.done ? 'done' : '' },
        h('span', { class: 'check' }, s.done ? icon('check', 14) : null),
        h('div', {}, h('strong', {}, s.title), s.done ? h('span', { class: 'sr-only' }, 'Listo') : null, s.done ? null : h('p', { class: 'small muted' }, s.hint)),
        // El paso que sigue va en el botón grande de abajo: aquí no se repite.
        s.done || (!p.ready && s === p.next) ? null : stepAction(s, false)))),
    ] : h('p', { class: 'small with-icon' }, icon('check', 14), 'Todo listo.'),
    h('div', { class: 'campaign-path-go' }, p.ready ? h('a', { class: 'btn primary', href: start.href }, icon('plus', 16), start.label) : stepAction(p.next, true)));
}

/** Campañas de redes y anuncios en una sola lista, lo más nuevo primero. Las horas van en la zona del negocio (`timezone`). */
function recentList(campaigns, ads, timezone) {
  const items = [
    ...campaigns.map((c) => ({
      at: c.created_at, ico: 'megaphone', name: c.name, href: `#/publicaciones/campana/${c.id}`,
      detail: c.next_at ? `Próxima publicación: ${fmtDate(c.next_at, timezone)}` : c.total === 1 ? '1 publicación' : `${c.total} publicaciones`,
      badge: c.failed ? ['red', 'Con error'] : c.scheduled ? ['green', 'En marcha'] : c.drafts ? ['orange', 'Por revisar'] : ['', 'Terminada'],
    })),
    ...ads.map((a) => ({
      at: a.created_at, ico: destinationOf(a).icon, name: a.name, href: '#/anuncios?tab=whatsapp', detail: a.daily_budget == null ? 'Anuncio pagado' : `Anuncio pagado · ${money(a.daily_budget, a.currency)} al día`, badge: AD[a.status] || ['', a.status],
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, RECENT);
  if (!items.length) return h('p', { class: 'muted' }, 'Aquí verás tus campañas y anuncios en cuanto armes el primero.');
  return h('ul', { class: 'activity-list' }, items.map((x) => h('li', { class: 'activity-item' },
    h('span', { class: 'activity-icon', 'aria-hidden': 'true' }, icon(x.ico, 18)),
    h('div', { class: 'activity-body' }, h('a', { href: x.href, translate: 'no' }, x.name), h('div', { class: 'small muted' }, x.detail)),
    h('span', { class: `badge ${x.badge[0]}` }, x.badge[1]))));
}

export async function viewCampaignsHome(root) {
  const [setup, social] = await Promise.all([api('GET', withAcct('/api/campaign-setup')), api('GET', withAcct('/api/social-campaigns'))]);
  if (!root.isConnected) return;
  const who = { superadmin: isSuper() };
  const recent = h('div', {});
  fill(recent, recentList(social.items, setup.ads, social.timezone));
  root.append(
    h('h1', {}, 'Campañas'),
    h('p', { class: 'muted' }, 'Elige cómo quieres atraer clientes. Nada se publica ni se cobra hasta que tú lo apruebas.'),
    h('div', { class: 'grid' },
      pathCard({
        id: 'camp-posts', ico: 'megaphone', title: 'Publicar en mis redes', steps: postSteps(setup, who),
        about: 'Dices qué quieres lograr y la IA escribe varias publicaciones con sus fechas. No le pagas a las redes.',
        start: { href: '#/publicaciones/campana/nueva', label: 'Crear campaña' },
      }),
      pathCard({
        id: 'camp-ads', ico: 'target', title: 'Anuncio pagado', steps: adSteps(setup, who),
        about: 'Un anuncio en Facebook e Instagram que abre tu WhatsApp, Messenger o Instagram, o lleva a tu página web. Tú pones el presupuesto y Meta lo cobra a tu tarjeta.',
        start: { href: '#/anuncios?tab=whatsapp&nuevo=1', label: 'Crear anuncio' },
      })),
    h('section', { 'aria-labelledby': 'camp-recent', style: 'margin-top:var(--gap)' },
      h('h2', { id: 'camp-recent' }, 'Lo más reciente'), recent,
      h('p', { class: 'small', style: 'margin-top:12px' },
        state.meta.zernio_enabled ? [h('a', { href: '#/publicaciones/campana' }, 'Todas las campañas de redes'), ' · ', h('a', { href: '#/anuncios' }, 'Todos los anuncios'), ' · '] : null,
        h('a', { href: '#/automation/campaigns' }, 'Escribirles a tus contactos por WhatsApp o correo'))));
}
