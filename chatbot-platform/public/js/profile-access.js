import { api, confirmAction, dialog, field, fill, fmtDate, h, run, select, text, toast } from './core.js';
import { t } from './i18n.js';
import { ROLE_LABEL } from './session.js';

/*
 * Quién entra a cada perfil (solo la cuenta maestra): la ventana «Accesos» de Perfiles. Cada persona tiene su propio
 * usuario y pertenece a un solo perfil; el servidor no le deja ver otro (src/access.ts).
 */

/** El correo de la invitación no salió (p. ej. sin SMTP): quedó guardada y se puede reenviar. */
const MAIL_NOT_SENT = 'La invitación quedó guardada, pero no se pudo mandar el correo: revisa la configuración de correo (SMTP).';

/**
 * El correo no salió y la cuenta maestra recibió el enlace: lo copia o lo manda por WhatsApp. Se ve una sola vez (el
 * servidor solo guarda su huella); con «Reenviar» sale uno nuevo.
 */
async function shareInvite({ email, link }, account) {
  // Sin dominio, el panel vive en la dirección interna del servidor: ese enlace no abre en el teléfono del cliente.
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(link).hostname);
  const input = h('input', { value: link, readonly: true, onfocus: (e) => e.target.select() });
  const message = t(`Hola, este es tu acceso a la cuenta de ${account}. Abre el enlace y elige tu contraseña (vence en 7 días):`);
  await dialog('Mándale su enlace de acceso', h('div', { class: 'stack' },
    h('p', {}, `El correo no salió, así que mándale tú este enlace a ${email}. Con él elige su contraseña y entra solo a «${account}».`),
    local ? h('p', { class: 'banner danger', role: 'alert' }, 'Este enlace solo abre en el propio servidor. Antes de mandarlo, ponle una dirección pública a tu Riverrun (un dominio o nip.io) y crea uno nuevo.') : null,
    field('Enlace de acceso', input, 'Es personal y sirve una sola vez. Vence en 7 días.'),
    h('div', { class: 'row' },
      h('button', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(link); toast('Enlace copiado'); } catch { input.select(); } } }, 'Copiar enlace'),
      local ? null : h('a', { class: 'btn', href: `https://wa.me/?text=${encodeURIComponent(`${message}\n${link}`)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Mandar por WhatsApp'))),
  'Listo', () => true, null);
}

/** Dice cómo quedó una invitación: el enlace para mandarla si el correo no salió, o el aviso de siempre. */
export async function inviteResult(r, account, sent) {
  if (r.link) return shareInvite(r, account);
  toast(r.mail_sent === false ? MAIL_NOT_SENT : sent, r.mail_sent === false);
}

/** Lo que se va con la baja de alguien (sus llaves, webhooks e invitaciones abiertas), o '' si no hay nada. */
export async function goneWith(u) {
  const s = await api('GET', `/api/users/${u.id}/offboarding`).catch(() => null);
  if (!s || !(s.api_keys || s.webhooks || s.invitations)) return '';
  return `Se revocan ${s.api_keys} llaves de API y ${s.invitations} invitaciones, y se pausan ${s.webhooks} webhooks que creó.`;
}

const ROLES = [['admin', 'Administrador · ve y maneja todo este cliente'], ['agent', 'Operador · solo las conversaciones que le asignen y la agenda']];

/**
 * Ventana «Accesos» de un perfil: las personas que entran, las invitaciones sin usar y el formulario para dar acceso a
 * otra. `onChange` vuelve a dibujar la pantalla de atrás si algo cambió.
 */
let opening = false;
export async function openAccess(account, onChange = () => {}) {
  if (opening) return; // dos clics seguidos: una sola ventana
  opening = true;
  try { await accessDialog(account, onChange); } finally { opening = false; }
}

async function accessDialog(account, onChange) {
  const q = `?account_id=${encodeURIComponent(account.id)}`;
  const body = h('div', { class: 'stack access-dialog' });
  const inv = { name: '', email: '', role: '' }; // lo que se va escribiendo: sigue ahí aunque se redibuje la lista
  let changed = false;
  let busy = null;

  const load = () => Promise.all([api('GET', `/api/users${q}`), api('GET', `/api/invitations${q}`)]);
  /**
   * Hace algo y, si salió bien, vuelve a leer la lista (el foco regresa a su título: el botón usado ya no existe).
   * Mientras tanto no se acepta otro cambio: dos clics mandarían dos invitaciones. El aviso (`done`) va al final, con la
   * lista ya al día: al cerrar el enlace, lo que se apriete enseguida cuenta. Si la lista no cargó, el aviso sale igual.
   */
  const act = (fn, done) => {
    if (busy) return busy;
    body.setAttribute('aria-busy', 'true');
    busy = (async () => {
      const r = await run(fn);
      if (!r) return;
      changed = true;
      const fresh = await run(load);
      if (fresh) {
        draw(...fresh);
        body.querySelector('h3').focus();
      }
      await done?.(r);
    })().finally(() => { busy = null; body.removeAttribute('aria-busy'); });
    return busy;
  };

  const person = (u) => h('li', { class: 'row access-row' },
    h('div', {},
      h('strong', {}, u.name || u.email), u.is_owner ? h('span', { class: 'badge green' }, 'Dueño') : null, u.active ? null : h('span', { class: 'badge orange' }, 'sin acceso'),
      h('div', { class: 'small muted' }, `${u.email} · `, h('span', {}, ROLE_LABEL[u.role])),
      h('div', { class: 'small muted' }, u.last_login_at ? `Última entrada: ${fmtDate(u.last_login_at)}` : 'Todavía no entra')),
    // Al dueño no se le quita el acceso: antes se pasa la cuenta a otro administrador (en Usuarios).
    u.is_owner ? null : u.active
      ? h('button', { type: 'button', class: 'small danger', 'aria-label': `Quitar acceso a ${u.email}`, onclick: async () => {
        const gone = await goneWith(u);
        const question = `¿Quitarle el acceso a ${u.name || u.email}? Sale del panel en este momento y ya no puede entrar. Puedes devolvérselo después.`;
        if (await dialog('Quitar acceso', h('div', {}, h('p', {}, question), gone ? h('p', {}, gone) : null), 'Quitar acceso')) await act(() => api('PUT', `/api/users/${u.id}`, { active: false }), () => toast('Acceso quitado'));
      } }, 'Quitar acceso')
      : h('button', { type: 'button', class: 'small', 'aria-label': `Devolver acceso a ${u.email}`, onclick: () => act(() => api('PUT', `/api/users/${u.id}`, { active: true }), () => toast('Acceso devuelto')) }, 'Devolver acceso'));

  const pending = (i) => h('li', { class: 'row access-row' },
    h('div', {}, h('strong', {}, i.name || i.email), h('span', { class: 'badge orange' }, i.expired ? 'enlace vencido' : 'sin aceptar'),
      h('div', { class: 'small muted' }, `${i.email} · `, h('span', {}, ROLE_LABEL[i.role]))),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'small', 'aria-label': `Nuevo enlace para ${i.email}`, onclick: async () => {
        if (await confirmAction(`¿Crear un enlace nuevo para ${i.email}? El anterior deja de servir.`, 'Crear enlace')) await act(() => api('POST', `/api/invitations/${i.id}/resend${q}`), (r) => inviteResult(r, account.name, 'Invitación reenviada'));
      } }, 'Nuevo enlace'),
      h('button', { type: 'button', class: 'small danger', 'aria-label': `Cancelar invitación a ${i.email}`, onclick: async () => {
        if (await confirmAction(`¿Cancelar la invitación a ${i.email}?`, 'Cancelar invitación')) await act(() => api('DELETE', `/api/invitations/${i.id}${q}`), () => toast('Invitación cancelada'));
      } }, 'Cancelar')));

  function draw(people, invites) {
    // Sin nadie que lo maneje, la primera persona suele ser el cliente: administrador, y queda como dueño.
    const first = ![...people.filter((u) => u.active), ...invites.filter((i) => !i.expired)].some((x) => x.role === 'admin');
    inv.role ||= first ? 'admin' : 'agent';
    const submit = (e) => {
      e.preventDefault();
      const sent = `Invitación enviada a ${inv.email}`;
      return act(async () => {
        const r = await api('POST', `/api/invitations${q}`, inv);
        Object.assign(inv, { name: '', email: '', role: '' });
        return r;
      }, (r) => inviteResult(r, account.name, sent));
    };
    fill(body,
      h('p', { class: 'muted' }, 'Cada persona entra con su propio usuario y solo ve este cliente. Tú lo sigues viendo todo con la cuenta maestra.'),
      h('h3', { tabindex: '-1' }, 'Quién tiene acceso'),
      people.length || invites.length
        ? h('ul', { class: 'plain access-list' }, people.map(person), invites.map(pending))
        : h('p', { class: 'small muted' }, 'Nadie todavía: solo entras tú.'),
      h('h3', {}, 'Dar acceso a otra persona'),
      h('form', { onsubmit: submit },
        field('Nombre', text(inv, 'name', { autocomplete: 'off' })),
        field('Correo', text(inv, 'email', { type: 'email', required: true, autocomplete: 'off', placeholder: 'persona@cliente.com' }), 'Con él entra al panel y recupera su contraseña: revisa que esté bien escrito. No puede ser uno que ya tenga usuario aquí.'),
        field('Qué puede hacer', select(inv, 'role', ROLES), first ? 'El primer administrador que acepte queda como dueño.' : null),
        h('button', { type: 'submit', class: 'primary' }, 'Crear acceso')));
  }

  const data = await run(load);
  if (!data) return;
  draw(...data);
  await dialog(`Accesos de ${account.name}`, body, 'Listo', () => true, null);
  await busy; // se cerró mientras guardaba: la pantalla de atrás espera el resultado
  if (!changed) return;
  await onChange();
  // La pantalla se volvió a dibujar: el foco regresa al botón «Accesos» de este perfil.
  document.querySelector(`[data-access="${account.id}"]`)?.focus();
}
