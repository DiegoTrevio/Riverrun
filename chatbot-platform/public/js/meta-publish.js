import { api, check, h, run, state, toast } from './core.js';
import { render } from './main.js';
import { isSuper, withAcct } from './session.js';

/**
 * Publicar directo en Facebook e Instagram, sin Zernio (solo el administrador de la plataforma, con su propia app de
 * Meta): el botón para conectar y, al volver de Facebook, elegir las páginas.
 */

const ERRORS = {
  cancelado: 'Se canceló la conexión con Facebook o no se aceptaron los permisos.',
  navegador: 'Abre la conexión desde el mismo navegador donde pulsaste «Conectar directo con Facebook».',
  vencido: 'La conexión venció o ya se usó. Vuelve a pulsar «Conectar directo con Facebook».',
  fallo: 'Facebook no completó la conexión. Vuelve a intentarlo y acepta todos los permisos.',
};

export const metaPublishAvailable = () => isSuper() && !!state.meta.meta_publish_enabled;

export async function connectMetaPublish() {
  const r = await run(() => api('POST', withAcct('/api/meta-publish/connect')));
  if (r?.url) location.href = r.url;
}

/** La tarjeta de Conexiones. `params`: lo que trae la dirección al volver de Facebook. */
export async function metaPublishCard(params) {
  if (!metaPublishAvailable()) return null;
  const code = params.get('directo_error');
  const session = params.get('directo');
  const title = h('h2', { style: 'margin-top:0' }, 'Publicar directo con tu app de Meta');
  const button = h('button', { onclick: connectMetaPublish }, 'Conectar directo con Facebook');
  if (session) {
    const accountId = params.get('account_id') || state.accountId;
    const found = await run(() => api('GET', `/api/meta-publish/sessions/${encodeURIComponent(session)}?account_id=${encodeURIComponent(accountId)}`));
    // Solo una conexión de verdad cambia de negocio: el enlace lo puede armar cualquiera.
    if (found) state.accountId = accountId;
    if (found) return h('div', { class: 'card' }, title, found.pages.length ? picker(session, found.pages) : h('div', {},
      h('p', {}, 'Facebook no devolvió ninguna página. Necesitas ser administrador de la página; para Instagram, la cuenta debe ser profesional y estar vinculada a esa página.'), button));
  }
  return h('div', { class: 'card' }, title,
    code ? h('p', { class: 'banner warn', role: 'alert' }, ERRORS[code] ?? ERRORS.fallo) : null,
    h('p', { class: 'muted' }, 'Para las páginas de Facebook y cuentas de Instagram de tu propia empresa. Solo publica: los mensajes, comentarios y estadísticas siguen por la conexión normal.'),
    button);
}

function picker(session, pages) {
  const picks = pages.map((p) => ({ page_id: p.id, facebook: false, instagram: false }));
  const save = h('button', { class: 'primary', onclick: async () => {
    const chosen = picks.filter((p) => p.facebook || p.instagram);
    if (!chosen.length) return toast('Elige al menos una página o un Instagram.', true);
    save.disabled = true;
    const r = await run(() => api('POST', withAcct(`/api/meta-publish/sessions/${encodeURIComponent(session)}/apply`), { pages: chosen }), 'Conectado');
    save.disabled = false;
    if (!r) return;
    history.replaceState(null, '', '#/conexiones');
    render();
  } }, 'Conectar lo elegido');
  return h('div', {},
    h('p', { class: 'muted' }, 'Elige solo las cuentas de tu empresa donde quieres publicar.'),
    pages.map((p, i) => h('fieldset', { class: 'field' },
      h('legend', { translate: 'no' }, p.name),
      check(picks[i], 'facebook', 'Página de Facebook'),
      p.instagram
        ? check(picks[i], 'instagram', `Instagram @${p.instagram.username || p.instagram.id}`)
        : h('p', { class: 'help' }, 'Esta página no tiene una cuenta profesional de Instagram vinculada.'))),
    save);
}
