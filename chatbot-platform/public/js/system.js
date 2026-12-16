import { api, confirmAction, field, fill, fmtDate, h, run, state, toast } from './core.js';
import { okMark } from './icons.js';
import { render } from './main.js';
import { configSection, functionalSection } from './system-config.js';
import { securityCard } from './security-log.js';

/* ------------------------------ Sistema (superadmin) ------------------------------ */

const CHECK_BADGE = { ok: ['green', 'Bien'], warn: ['orange', 'Atención'], fail: ['red', 'Falla'], na: ['', '—'] };

export async function viewSystem(root) {
  const sys = await api('GET', '/api/system/status');
  const dur = (sec) => (sec > 86400 ? `${Math.floor(sec / 86400)} d ${Math.floor((sec % 86400) / 3600)} h` : sec > 3600 ? `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min` : `${Math.floor(sec / 60)} min`);
  const b = sys.backup;
  const sum = (rows, k) => rows.map((r) => `${r.n} ${r[k]}`).join(' · ') || '—';
  root.append(
    h('div', { class: 'row between' }, h('h1', {}, 'Sistema'), h('button', { onclick: () => render() }, '↻ Actualizar')),
    h('div', { class: `banner ${sys.status === 'fail' ? 'danger' : sys.status === 'warn' ? 'warn' : 'ok'}` },
      sys.status === 'ok' ? 'Todo funciona correctamente.' : sys.status === 'warn' ? 'Funciona, pero hay algo que revisar.' : 'Hay un problema que necesita atención ahora.'),
    attentionCard(sys),
    functionalSection(sys.functional),
    h('div', { class: 'grid' },
      h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Servidor'),
        h('p', { class: 'small' }, 'Versión: ', h('code', {}, sys.version)),
        h('p', { class: 'small' }, `Encendido hace ${dur(sys.uptime_seconds)} · memoria ${sys.memory_mb} MB`),
        h('p', { class: 'small' }, `Errores en 24 h: `, h('a', { href: '#/logs?level=error' }, String(sys.errors_24h))),
        h('p', { class: 'small muted' }, 'Para actualizar ejecuta ./riverrun update en el servidor.')),
      h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Clientes'),
        h('p', { class: 'small' }, 'Cuentas: ', sum(sys.accounts, 'status')),
        h('p', { class: 'small' }, 'WhatsApp: ', sum(sys.whatsapp, 'state')),
        h('p', { class: 'small' }, 'Suscripciones: ', sum(sys.subscriptions, 'status'))),
      h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Respaldos'),
        b ? [
          h('p', { class: 'small' }, b.ok ? h('span', { class: 'badge green' }, 'Último respaldo correcto') : h('span', { class: 'badge red' }, 'Falló el último intento'), ' ', b.verified ? h('span', { class: 'badge green' }, 'restauración probada') : null),
          h('p', { class: 'small' }, `Último correcto: ${b.last_success_at ? fmtDate(b.last_success_at) : 'nunca'} · ${b.size_bytes ? (b.size_bytes / 1048576).toFixed(1) + ' MB' : ''}`),
          h('p', { class: 'small' }, b.remote ? `Copia en la nube: ${b.remote_ok === false ? 'falló' : 'activa'}` : 'Solo hay copia en este servidor. Configura BACKUP_S3_* para guardarla fuera.'),
          b.error ? h('p', { class: 'small error' }, b.error) : null,
        ] : h('p', { class: 'small muted' }, 'Todavía no hay respaldos.')),
      h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Alertas'),
        h('p', { class: 'small' }, okMark(sys.alerts_configured.email), ' ', sys.alerts_configured.email ? 'Por correo (SUPERADMIN_EMAIL + SMTP)' : 'Por correo: falta SUPERADMIN_EMAIL o RESEND_API_KEY (o SMTP_URL)'),
        h('p', { class: 'small' }, okMark(sys.alerts_configured.webhook), ' ', sys.alerts_configured.webhook ? 'Por webhook (Slack, Discord, ntfy…)' : '– Por webhook: opcional (ALERT_WEBHOOK_URL)'),
        h('p', { class: 'small' }, okMark(sys.alerts_configured.heartbeat), ' ', sys.alerts_configured.heartbeat ? 'Latido externo (HEARTBEAT_URL): si el servidor cae, el servicio externo avisa' : 'Latido externo: falta HEARTBEAT_URL (por ejemplo healthchecks.io); sin él nadie avisa si el servidor completo se cae'),
        !sys.alerts_configured.email && !sys.alerts_configured.webhook ? h('p', { class: 'banner danger', role: 'alert' }, 'Ninguna alerta sale del panel: si algo falla de noche, nadie se entera. Configura RESEND_API_KEY (o SMTP_URL) o ALERT_WEBHOOK_URL.') : null)));
  // Lo que se configura va antes que la bitácora; la bitácora de seguridad (larga) queda plegada al final.
  root.insertBefore(await configSection(), root.querySelector(':scope > .grid'));
  root.append(await mailCard(), await zernioCard(), await adsLaunchCard(),
    h('details', { class: 'card system-security' }, h('summary', {}, h('strong', {}, 'Seguridad: accesos y cambios'), h('span', { class: 'small muted' }, ' · entradas, verificación en dos pasos, descargas y avisos de detección')),
      securityCard({ superadmin: true })));
}

/**
 * Lo primero de Sistema: lo que falla o hay que revisar, en una sola lista y con su detalle. Si todo está bien, no se
 * muestra (el aviso verde de arriba ya lo dice). El detalle completo de cada servicio sigue en «Estado operativo».
 */
function attentionCard(sys) {
  const items = sys.checks.filter((c) => c.status === 'fail' || c.status === 'warn')
    .sort((a, b) => (a.status === b.status ? 0 : a.status === 'fail' ? -1 : 1))
    .map((c) => ({ status: c.status, label: c.label, detail: c.detail }));
  if (!sys.alerts_configured.email && !sys.alerts_configured.webhook) items.push({ status: 'fail', label: 'Alertas', detail: 'Ninguna alerta sale del panel: configura RESEND_API_KEY (o SMTP_URL) o ALERT_WEBHOOK_URL.' });
  if (!sys.alerts_configured.heartbeat) items.push({ status: 'warn', label: 'Latido externo', detail: 'Sin HEARTBEAT_URL nadie avisa si el servidor completo se cae (healthchecks.io es gratis).' });
  if (!items.length) return null;
  return h('section', { class: 'card system-attention', 'aria-labelledby': 'system-attention-title' },
    h('h2', { id: 'system-attention-title', style: 'margin-top:0' }, items.length === 1 ? '1 cosa por revisar' : `${items.length} cosas por revisar`),
    h('ul', { class: 'system-attention-list' }, items.map((i) => h('li', {},
      h('span', { class: `badge ${CHECK_BADGE[i.status][0]}` }, CHECK_BADGE[i.status][1]),
      h('div', {}, h('strong', {}, i.label), h('p', { class: 'small muted', style: 'margin:2px 0 0' }, i.detail))))),
    h('p', { class: 'small muted', style: 'margin-bottom:0' }, 'Abajo, en «Configuración», está cómo corregir cada variable del servidor.'));
}

const DNS_BADGE = { true: ['green', 'Bien'], false: ['red', 'Falta'], null: ['', 'Sin revisar'] };
const RESEND_BADGE = { verified: 'green', pending: 'orange', failed: 'red', not_found: 'red', unknown: '' };

/** Correo saliente: con qué sale, si el dominio del remitente tiene SPF/DKIM/DMARC y un botón para mandarse una prueba. */
async function mailCard() {
  const card = h('div', { class: 'card', id: 'correo-saliente' });
  const title = h('h2', { style: 'margin:0' }, 'Correo saliente');
  const draw = (m) => fill(card,
    h('div', { class: 'row between' }, title,
      h('span', { class: `badge ${m.enabled ? (m.bad_from ? 'orange' : 'green') : 'orange'}` }, m.enabled ? (m.provider === 'resend' ? 'Resend' : 'SMTP') : 'Apagado')),
    !m.enabled ? h('p', { class: 'small' }, 'No sale ningún correo (solo quedan en la bitácora). Crea una llave en resend.com → API Keys y ponla como RESEND_API_KEY en el .env del servidor; luego reinicia.') : null,
    h('p', { class: 'small' }, 'Remitente: ', h('code', {}, m.from)),
    m.bad_from ? h('p', { class: 'banner warn', role: 'alert' }, 'MAIL_FROM no es de un dominio tuyo: los correos irán a spam o serán rechazados. Ponlo como «Tu Marca <no-responder@tudominio.com>».') : null,
    m.resend ? h('p', { class: 'small' }, h('span', { class: `badge ${RESEND_BADGE[m.resend.status] ?? ''}` }, m.resend.status === 'verified' ? 'Dominio verificado' : 'Dominio sin verificar'), ' ', m.resend.detail) : null,
    m.dns.length ? h('table', {}, h('tbody', {}, m.dns.map((d) => h('tr', {},
      h('td', {}, h('strong', {}, d.label)),
      h('td', {}, h('span', { class: `badge ${DNS_BADGE[String(d.ok)][0]}` }, DNS_BADGE[String(d.ok)][1])),
      h('td', { class: 'small' }, h('code', {}, d.host)),
      h('td', { class: 'small muted' }, d.detail))))) : null,
    h('div', { class: 'row' },
      m.enabled ? h('button', { class: 'primary', onclick: async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        try { const r = await run(() => api('POST', '/api/system/mail/test')); if (r?.to) toast(`Correo de prueba enviado a ${r.to}`); } finally { b.disabled = false; }
      } }, 'Mandarme un correo de prueba') : null,
      h('button', { onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { const m = await run(() => api('GET', '/api/system/mail')); if (m?.dns) draw(m); } finally { b.disabled = false; } } }, 'Revisar el dominio otra vez')));
  try { draw(await api('GET', '/api/system/mail')); } catch (e) { fill(card, title, h('p', { class: 'error' }, e.message)); }
  return card;
}

/** Una sola llave de Zernio para todas las cuentas: se pega aquí, se prueba y queda activa sin reiniciar. */
/**
 * Publicar anuncios a WhatsApp (gasta dinero de verdad): se enciende aquí si el .env no lo define. Encenderlo no gasta:
 * cada anuncio se revisa en Meta y se lanza a mano desde Anuncios, con código y escribiendo su presupuesto.
 */
async function adsLaunchCard() {
  const card = h('div', { class: 'card', id: 'ads-launch' });
  const draw = (s) => {
    const form = { enabled: s.enabled, max_daily_budget: s.max_daily_budget };
    const save = async (button) => {
      if (form.enabled && !s.enabled
        && !(await confirmAction('¿Dejar publicar anuncios? Los negocios podrán lanzar en Meta anuncios que gastan dinero de verdad (cada uno a mano, con código y escribiendo su presupuesto).'))) return;
      button.disabled = true;
      try {
        const r = await run(() => api('PUT', '/api/system/ads-launch', { enabled: form.enabled, max_daily_budget: Number(form.max_daily_budget) }),
          form.enabled ? 'Publicar anuncios encendido' : 'Publicar anuncios apagado');
        if (r) draw(r);
      } finally { button.disabled = false; }
    };
    fill(card,
      h('div', { class: 'row between' }, h('h2', { style: 'margin:0' }, 'Publicar anuncios'),
        h('span', { class: `badge ${s.enabled ? 'green' : 'orange'}` }, s.enabled ? 'Encendido' : 'Apagado')),
      h('p', { class: 'small muted' }, 'Deja que los negocios publiquen en Meta los anuncios que abren WhatsApp. Encenderlo no gasta nada: cada anuncio se revisa en Meta y se publica a mano desde Anuncios, con código y escribiendo su presupuesto.'),
      s.source === 'env'
        ? h('p', { class: 'small' }, `Definido en el servidor (ADS_LAUNCH_ENABLED). Tope diario por anuncio: ${s.max_daily_budget}. Se administra en el .env.`)
        : [
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.enabled, 'aria-label': 'Publicar anuncios', onchange: (e) => (form.enabled = e.target.checked) }), ' Dejar publicar anuncios'),
          h('div', { class: 'row', style: 'align-items:flex-end' },
            field('Tope diario por anuncio', h('input', { type: 'number', min: 1, step: 1, max: s.budget_ceiling ?? undefined, value: String(s.max_daily_budget), oninput: (e) => (form.max_daily_budget = e.target.value) }),
              s.budget_ceiling ? `En la moneda de cada cuenta publicitaria. El servidor no deja pasar de ${s.budget_ceiling}.` : 'En la moneda de cada cuenta publicitaria.'),
            h('button', { class: 'primary', onclick: (e) => save(e.currentTarget) }, 'Guardar')),
          s.updated_at ? h('p', { class: 'small muted' }, `Último cambio: ${fmtDate(s.updated_at)}`) : null,
        ]);
  };
  try { draw(await api('GET', '/api/system/ads-launch')); } catch (e) { fill(card, h('h2', { style: 'margin-top:0' }, 'Publicar anuncios'), h('p', { class: 'error' }, e.message)); }
  return card;
}

async function zernioCard() {
  const card = h('div', { class: 'card', id: 'zernio-key' });
  const draw = (s) => {
    const form = { api_key: '' };
    const input = h('input', { type: 'password', autocomplete: 'off', placeholder: s.source === 'panel' ? 'Pega una llave nueva para reemplazarla' : 'sk_…', oninput: (e) => (form.api_key = e.target.value) });
    const busy = async (button, fn) => { button.disabled = true; try { const r = await fn(); if (r) draw(r); } finally { button.disabled = false; } };
    fill(card,
      h('div', { class: 'row between' }, h('h2', { style: 'margin:0' }, 'Redes sociales (Zernio)'),
        h('span', { class: `badge ${s.enabled ? 'green' : 'orange'}` }, s.enabled ? 'Activa' : 'Sin llave')),
      h('p', { class: 'small muted' }, 'Una sola llave para toda la plataforma: cada negocio conecta sus redes desde su panel, con su propio perfil de Zernio, sin ver nunca la llave.'),
      s.source === 'env' ? h('p', { class: 'small' }, `Definida en el servidor (ZERNIO_API_KEY), termina en …${s.hint}. Se administra en el .env.`)
        : s.source === 'panel' ? h('p', { class: 'small' }, `Guardada en el panel (cifrada), termina en …${s.hint}`, s.updated_at ? ` · ${fmtDate(s.updated_at)}` : '', '.')
          : h('p', { class: 'small' }, 'Crea una llave en zernio.com → Settings → API Keys y pégala aquí.'),
      s.enabled ? h('p', { class: 'small' }, `Negocios con perfil de Zernio: ${s.accounts_with_profile} de ${s.accounts_total} (se crea al conectar su primera red)`, s.checking_profiles ? ` · revisando ${s.checking_profiles} perfiles…` : '', ` · redes conectadas: ${s.connected_channels}`) : null,
      // Todo pasa por Zernio: si la app de Meta sigue activa, Facebook e Instagram contestan mensajes por ella y no por Zernio.
      state.meta?.meta_connect_enabled ? h('p', { class: 'banner warn', role: 'note' }, 'META_APP_ID está activo: los mensajes de Facebook e Instagram pasan por la app de Meta, no por Zernio. Para que todo pase por Zernio, quita META_APP_ID y META_APP_SECRET del .env, reinicia y que cada negocio conecte Facebook e Instagram desde Redes sociales.') : null,
      s.webhook ? h('p', { class: `small ${s.webhook.ok ? '' : 'error'}` }, okMark(s.webhook.ok), ' ', s.webhook.ok ? 'Webhook registrado en Zernio: ' : 'No se pudo registrar el webhook: ', s.webhook.ok ? h('code', {}, s.webhook_url) : s.webhook.error) : null,
      s.source !== 'env' ? h('div', { class: 'row', style: 'align-items:flex-end' },
        field(s.source === 'panel' ? 'Reemplazar llave' : 'Llave de Zernio', input),
        h('button', { class: 'primary', onclick: (e) => busy(e.currentTarget, () => {
          if (!form.api_key.trim()) { input.focus(); return null; }
          const save = (confirm_workspace_change) => api('PUT', '/api/system/zernio', { api_key: form.api_key.trim(), ...(confirm_workspace_change ? { confirm_workspace_change } : {}) });
          return run(async () => {
            try {
              return await save(false);
            } catch (e) {
              // Llave de otra cuenta de Zernio: se pide confirmar (los negocios tendrán que reconectar sus redes).
              if (e.status !== 409 || !/otra cuenta de Zernio/.test(e.message)) throw e;
              return (await confirmAction(e.message)) ? save(true) : null;
            }
          }).then((r) => {
            if (r) toast(r.webhook?.ok === false ? `Llave guardada, pero no se pudo registrar el webhook: ${r.webhook.error}` : 'Llave guardada y verificada', r.webhook?.ok === false);
            return r;
          });
        }) }, 'Guardar y probar')) : null,
      h('div', { class: 'row' },
        s.enabled ? h('a', { class: 'btn primary', href: '#/sistema/zernio' }, 'Negocios, enlaces y webhook') : null,
        s.enabled ? h('button', { onclick: (e) => busy(e.currentTarget, () => run(() => api('POST', '/api/system/zernio/check'), 'Llave y webhook verificados')) }, 'Probar y reparar') : null,
        s.source === 'panel' ? h('button', { class: 'danger', onclick: (e) => busy(e.currentTarget, async () =>
          (await confirmAction('¿Quitar la llave de Zernio? Las redes sociales de todas las cuentas dejarán de recibir y enviar mensajes.')) ? run(() => api('DELETE', '/api/system/zernio'), 'Llave quitada') : null) }, 'Quitar llave') : null));
  };
  try { draw(await api('GET', '/api/system/zernio')); } catch (e) { fill(card, h('h2', { style: 'margin-top:0' }, 'Redes sociales (Zernio)'), h('p', { class: 'error' }, e.message)); }
  return card;
}
