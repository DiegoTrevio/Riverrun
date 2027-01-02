import { api, confirmAction, field, fill, fmtDate, h, run, state, toast } from './core.js';
import { okMark } from './icons.js';
import { render } from './main.js';

/** Dónde se crea la llave. El panel no nombra al proveedor; el enlace lleva a la cuenta maestra al lugar correcto. */
const SERVICE_URL = 'https://zernio.com';

/** Una sola llave de conexión para todas las cuentas: se pega aquí, se prueba y queda activa sin reiniciar. */
export async function connectionKeyCard() {
  const card = h('div', { class: 'card', id: 'llave-conexion' });
  // Al activar o quitar la llave cambian el menú y las redes de esta misma pantalla: se vuelve a dibujar completa.
  const applied = async (s) => {
    if (s.enabled === !!state.meta?.zernio_enabled) return draw(s);
    state.meta = await api('GET', '/api/meta');
    return render();
  };
  const draw = (s) => {
    const form = { api_key: '' };
    const input = h('input', { type: 'password', autocomplete: 'off', placeholder: s.source === 'panel' ? 'Pega una llave nueva para reemplazarla' : 'sk_…', oninput: (e) => (form.api_key = e.target.value) });
    const busy = async (button, fn) => { button.disabled = true; try { const r = await fn(); if (r) await applied(r); } finally { button.disabled = false; } };
    fill(card,
      h('div', { class: 'row between' }, h('h2', { style: 'margin:0' }, 'Llave de conexión'),
        h('span', { class: `badge ${s.enabled ? 'green' : 'orange'}` }, s.enabled ? 'Activa' : 'Sin llave')),
      h('p', { class: 'small muted' }, 'Una sola llave para toda la plataforma: cada negocio conecta sus redes desde su panel, con su propio perfil, sin ver nunca la llave.'),
      s.source === 'env' ? h('p', { class: 'small' }, `Definida en el servidor, termina en …${s.hint}. Se administra en el .env.`)
        : s.source === 'panel' ? h('p', { class: 'small' }, `Guardada en el panel (cifrada), termina en …${s.hint}`, s.updated_at ? ` · ${fmtDate(s.updated_at)}` : '', '.')
          : h('p', { class: 'small' }, 'Es la llave del servicio que une a la plataforma con las redes sociales (empieza con sk_). ', h('a', { href: SERVICE_URL, target: '_blank', rel: 'noopener noreferrer' }, 'Abrir el servicio para crearla'), ': entra con tu cuenta, ve a Settings → API Keys, crea una y pégala aquí.'),
      s.enabled ? h('p', { class: 'small' }, `Negocios con perfil de conexión: ${s.accounts_with_profile} de ${s.accounts_total} (se crea al conectar su primera red)`, s.checking_profiles ? ` · revisando ${s.checking_profiles} perfiles…` : '', ` · redes conectadas: ${s.connected_channels}`) : null,
      // Si la app de Meta sigue activa, Facebook e Instagram contestan mensajes por ella y no por esta conexión.
      state.meta?.meta_connect_enabled ? h('p', { class: 'banner warn', role: 'note' }, 'META_APP_ID está activo: los mensajes de Facebook e Instagram pasan por la app de Meta, no por esta conexión. Para que todo pase por aquí, quita META_APP_ID y META_APP_SECRET del .env, reinicia y que cada negocio conecte Facebook e Instagram desde Conexiones.') : null,
      s.webhook ? h('p', { class: `small ${s.webhook.ok ? '' : 'error'}` }, okMark(s.webhook.ok), ' ', s.webhook.ok ? 'Webhook registrado: los mensajes de las redes llegan aquí.' : 'No se pudo registrar el webhook: ', s.webhook.ok ? null : s.webhook.error) : null,
      s.source !== 'env' ? h('div', { class: 'row', style: 'align-items:flex-end' },
        field(s.source === 'panel' ? 'Reemplazar llave' : 'Llave', input),
        h('button', { class: 'primary', onclick: (e) => busy(e.currentTarget, () => {
          if (!form.api_key.trim()) { input.focus(); return null; }
          const save = (confirm_workspace_change) => api('PUT', '/api/system/zernio', { api_key: form.api_key.trim(), ...(confirm_workspace_change ? { confirm_workspace_change } : {}) });
          return run(async () => {
            try {
              return await save(false);
            } catch (e) {
              // Llave de otra cuenta del servicio: se pide confirmar (los negocios tendrán que reconectar sus redes).
              if (e.status !== 409 || !e.issues?.includes('confirm_workspace_change')) throw e;
              return (await confirmAction(e.message.replace(/: confirm_workspace_change$/, ''))) ? save(true) : null;
            }
          }).then((r) => {
            if (r) toast(r.webhook?.ok === false ? `Llave guardada, pero no se pudo registrar el webhook: ${r.webhook.error}` : 'Llave guardada y verificada', r.webhook?.ok === false);
            return r;
          });
        }) }, 'Guardar y probar')) : null,
      h('div', { class: 'row' },
        s.enabled ? h('a', { class: 'btn primary', href: '#/conexiones/negocios' }, 'Negocios, enlaces y webhook') : null,
        s.enabled ? h('button', { onclick: (e) => busy(e.currentTarget, () => run(() => api('POST', '/api/system/zernio/check'), 'Llave y webhook verificados')) }, 'Probar y reparar') : null,
        s.source === 'panel' ? h('button', { class: 'danger', onclick: (e) => busy(e.currentTarget, async () =>
          (await confirmAction('¿Quitar la llave de conexión? Las redes sociales de todas las cuentas dejarán de recibir y enviar mensajes.')) ? run(() => api('DELETE', '/api/system/zernio'), 'Llave quitada') : null) }, 'Quitar llave') : null));
  };
  try { draw(await api('GET', '/api/system/zernio')); } catch (e) { fill(card, h('h2', { style: 'margin-top:0' }, 'Llave de conexión'), h('p', { class: 'error' }, e.message)); }
  return card;
}
